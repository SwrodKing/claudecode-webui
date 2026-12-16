// 轮末改动卡的「文件还在不在」过滤：把本轮写过、但轮末已经不存在的文件剔掉。
//
// 为什么需要它：改动卡的数据是从**工具入参**推出来的（`lib/turnChanges`）——一次
// `Write` 就是一次「已编辑」，不管那个文件后来怎么了。而一轮里经常有「探针 / 过渡
// 文件」：写一个临时脚本跑一下、验证完就 `rm` 掉。卡片上留着它，点开是 404，用户
// 也会以为那一轮真的留下了这个文件。
//
// DSH 的口径是「轮初 → 轮末的净差异」（Host 拍 git 树快照），所以「写了又删」根本
// 不进摘要（见 `dsh-workspace-changes` 的 `diffTrees` / `sameCapture`）。我们没有按轮
// 快照，但卡片**只在尾轮、且 `span.finished` 之后**画（`MessageList` 的
// `isTurnOnly + span.finished`），那一刻磁盘状态就是「轮末状态」——一次 stat 就够。
//
// **只剔除「确认不存在」（404）**：403 / 网络失败 / 超时一律保留。宁可多留一行，也不能
// 因为一次抖动把真改过的文件藏掉。
//
// 工作区内走 `/api/fs/stat`（`cwd` + 相对路径，过工作区围栏），工作区外走
// `/api/fs/host-stat`（绝对路径、不做围栏，与 `/api/fs/host-read` 那组同一档）。
import { apiFetch, ApiError } from "./runtime";
import { absolutePath, relativeToWorkspace, withinWorkspace } from "./filePath";
import type { TurnChanges } from "./turnChanges";

/**
 * 一个路径「还在不在」：三态，不是布尔。
 *
 * `gone` 只认「后端明确说不存在」（404）；`unknown` 是问不到（403 / 500 / 断网 / 超时）。
 * 两者必须分开——合成一个布尔就会在断网时把所有文件都当成已删除。
 */
export type PathPresence = "present" | "gone" | "unknown";

/**
 * 一次查询的上限：一轮里 50 个文件不该同时打 50 个请求。
 *
 * 超过就先只查前 50 个（按汇总顺序）——那是「本轮改过的文件」里最靠前的那些，
 * 后面的宁可先留着（`unknown`），也不要把后端打满。
 */
export const PRESENCE_BATCH_LIMIT = 50;

/** 单次 stat 的超时（毫秒）：轮末卡片的延迟上限，超时按 `unknown` 处理。 */
export const PRESENCE_TIMEOUT_MS = 3000;

/** 查一个路径还在不在。**永不抛**：任何异常都折成 `unknown`（fail-open）。 */
async function checkOne(abs: string, cwd: string): Promise<PathPresence> {
  const inside = cwd !== "" && withinWorkspace(abs, cwd);
  const rel = inside ? relativeToWorkspace(abs, cwd) : "";
  // 工作区内但折不出合法相对路径（路径就是工作区根）：不查，按「还在」处理。
  if (inside && (rel === "" || rel.startsWith("/") || rel === ".")) return "present";
  const query = inside
    ? new URLSearchParams({ cwd, path: rel })
    : new URLSearchParams({ path: abs });
  const url = inside ? `/api/fs/stat?${query.toString()}` : `/api/fs/host-stat?${query.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PRESENCE_TIMEOUT_MS);
  try {
    await apiFetch<unknown>(url, { signal: controller.signal });
    return "present";
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return "gone";
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 批量问一批绝对路径还在不在（**同一个 key 只问一次**）。
 *
 * @param paths - 绝对路径（调用方保证已归一，见 `absolutePath`）。
 * @param cwd - 会话工作区根目录：决定走 `/api/fs/stat` 还是 `/api/fs/host-stat`。
 * @returns 绝对路径 → 三态；超过上限的那些不出现在结果里（调用方按 `unknown` 处理）。
 */
export async function checkPaths(
  paths: readonly string[],
  cwd: string,
): Promise<Map<string, PathPresence>> {
  const out = new Map<string, PathPresence>();
  const uniq: string[] = [];
  for (const raw of paths) {
    // 归一成绝对路径再查：调用方给的多半已经是绝对路径，但相对写法（`a.ts`）也要能
    // 去重、也能与 `omitGoneFiles` 里的归并键对上。
    const p = absolutePath(raw, cwd) || raw;
    if (p === "" || out.has(p)) continue;
    out.set(p, "unknown");
    uniq.push(p);
  }
  const batch = uniq.slice(0, PRESENCE_BATCH_LIMIT);
  await Promise.all(
    batch.map(async (p) => {
      out.set(p, await checkOne(p, cwd));
    }),
  );
  return out;
}

/**
 * 从汇总里剔除「确认已不存在」的文件，并**重算全部派生数字**。
 *
 * 只藏行不够：标题写着「已编辑 3 个文件」、下面只剩 1 行，用户会以为界面坏了。
 * `total` / `added` / `removed` / `created` 都要跟着重算，空了返回 `null`
 * （调用方据此整张卡不渲染，而不是渲染一张空卡）。
 *
 * @param changes - `turnChanges` 的汇总（可以为 null）。
 * @param presence - `checkPaths` 的结果，键是绝对路径；缺席的键按「还在」处理。
 * @returns 过滤后的汇总；全被剔掉时返回 null。
 */
export function omitGoneFiles(
  changes: TurnChanges | null,
  presence: ReadonlyMap<string, PathPresence>,
): TurnChanges | null {
  if (changes === null) return null;
  const cwd = changes.cwd;
  const kept = changes.files.filter((f) => {
    // 归并键与 `turnChanges` 里那一条完全一致：绝对路径，相对写法按 cwd 补全。
    const key = absolutePath(f.path, cwd) || f.path;
    return presence.get(key) !== "gone";
  });
  if (kept.length === changes.files.length) return changes;
  if (kept.length === 0) return null;
  return {
    files: kept,
    total: kept.length,
    added: kept.reduce((n, f) => n + f.added, 0),
    removed: kept.reduce((n, f) => n + f.removed, 0),
    created: kept.filter((f) => f.created === true).length,
    cwd,
  };
}
