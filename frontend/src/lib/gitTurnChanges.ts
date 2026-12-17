// 轮末改动卡的 git 侧数据合并：后端按「轮初基线 → 当前工作区」算出的改动，
// 与前端的工具调用推导结果合在一起。
//
// 为什么要这层合并：`lib/turnChanges` 只看得到 Write / Edit 这类工具入参，
// 模型用 Bash（`sed -i`、python 脚本、`gofmt`、`mv`）、子代理或 MCP 改出来的
// 文件它一个都看不见，所以「已编辑 N 个文件」总比 git 里少。后端现在在每轮
// prompt 前拍一份仓库快照，轮末可以回答「这一轮相对基线改了什么」。
//
// 口径：
//   - 后端可用（`available: true`）时，**仓库内**以 git 为准（多文件、净行数、
//     新建标记都按 git）；工具推导只保留**仓库外**的文件（/tmp 产物、另一个
//     目录里的临时脚本），那些 git 根本看不到；
//   - 会话 cwd 不是仓库、下面挂着多个仓库时（工作区根开会话），后端会把每个
//     仓库的净改动合并回来并给出 `roots`：**任一仓库内**的工具推导都算已覆盖，
//     避免同一个文件被报两遍；
//   - 后端不可用（不是仓库、进程重启后没有基线、老对话）时退回纯工具推导。
import { absolutePath, relativeToWorkspace } from "./filePath";
import type { ChangedFile, TurnChanges } from "./turnChanges";

/** 后端 `GET /api/session/turn-changes?id=…` 的响应。 */
export interface GitTurnChangesResponse {
  /** 有没有可用的基线（false = 退回工具推导）。 */
  available: boolean;
  /** 仓库根目录（绝对路径）：单仓库时等于 `roots[0]`；多仓库时为空串。 */
  root?: string;
  /** 本轮跟踪的全部仓库根（绝对路径）：判断工具推出来的文件在不在仓库里。 */
  roots?: string[];
  /** 本轮净改动；没有改动时后端仍返回结构（total = 0）。 */
  changes?: TurnChanges | null;
}

/** 路径是否落在仓库根下面（纯字符串比较，保留路径的写法）。 */
function withinRoot(path: string, root: string): boolean {
  if (!root) return false;
  const r = root.replace(/\/+$/, "") || "/";
  if (r === "/") return path.startsWith("/");
  const p = path.replace(/\/+$/, "");
  return p === r || p.startsWith(`${r}/`);
}

/**
 * 合并 git 改动与工具推导改动。
 *
 * @param git - 后端回答；null 表示还没问到 / 请求失败。
 * @param tools - `lib/turnChanges` 的结果（可能为 null）。
 * @param cwd - 会话工作区根目录。
 * @returns 卡片要用的汇总；没有改动时返回 null。
 */
export function mergeTurnChanges(
  git: GitTurnChangesResponse | null,
  tools: TurnChanges | null,
  cwd: string,
): TurnChanges | null {
  if (!git || git.available !== true) return tools;

  const byPath = new Map<string, ChangedFile>();
  const gitFiles = Array.isArray(git.changes?.files) ? git.changes.files : [];
  for (const f of gitFiles) {
    const key = absolutePath(f.path, cwd) || f.path;
    byPath.set(key, {
      path: f.path,
      display: f.display || relativeToWorkspace(f.path, cwd),
      added: f.added ?? 0,
      removed: f.removed ?? 0,
      ...(f.created === true ? { created: true } : {}),
      ...(f.binary === true ? { binary: true } : {}),
      ...(f.oversized === true ? { oversized: true } : {}),
    });
  }

  // 仓库外（/tmp 等）的文件 git 不会报，继续保留工具推导的那一份。
  // 后端可能跟踪多个仓库（工作区根开会话）：只要落在任一仓库里就算已覆盖；
  // 两个字段都没有时无法判断归属，宁可保留（fail-open）也不藏掉模型的改动。
  if (tools) {
    const roots: string[] = [];
    if (Array.isArray(git.roots)) {
      for (const r of git.roots) {
        if (typeof r === "string" && r.trim() !== "") roots.push(r);
      }
    }
    if (roots.length === 0 && git.root) roots.push(git.root);
    for (const f of tools.files) {
      const key = absolutePath(f.path, cwd) || f.path;
      if (byPath.has(key)) continue;
      if (roots.some((r) => withinRoot(key, r))) continue;
      byPath.set(key, f);
    }
  }

  if (byPath.size === 0) return null;
  const files = [...byPath.values()];
  return {
    files,
    total: files.length,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
    created: files.filter((f) => f.created === true).length,
    cwd: cwd || git.changes?.cwd || "",
  };
}
