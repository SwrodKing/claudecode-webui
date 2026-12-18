// 「本轮改动了哪些文件」：从一轮里的文件工具调用汇总出那张卡片的数据。
//
// 口径对齐 DSH 的改动文件卡片（`dsh-client-ui-deliverables` 的 `ChangedFiles`）：
// 一张卡片写「已编辑 N 个文件」+ 总增删行，下面是逐文件的路径与增删行，超过四行折叠。
//
// 这是**工具推导**那一路：主数据源是后端按轮拍的 git 基线 + 文件工具捕获
// （`gateway/turn_changes.go` / `turn_capture.go`，经 `lib/gitTurnChanges` 合并），
// 它把 Bash / 格式化器 / 子代理 / 忽略文件 / 仓库外文件都算进来，同一文件按净 diff。
// 这里只在后端不可用（非仓库且无捕获、没有基线、老对话）或请求失败时兜底：
//   - Write / Edit / MultiEdit / NotebookEdit 的入参，以及 tool_result 里带的
//     `structuredPatch`（`lib/diff.fileToolDiff`，按入参形状判、不看工具名）；
//   - Bash / MCP 工具留下的文件改动**不在里面**——它们没有 diff 入参；
//   - 同一个文件改了多次按各次增删**相加**，不是 git 那样的净 diff；覆盖式 Write
//     把整份内容算新增（旧内容算不算删除我们看不到）。
//
// 只统计**已返回且没报错**的调用：还在跑的工具不该在结算卡里先记一笔，失败的调用
// 什么都没改。
import { fileToolDiff, type DiffResult } from "./diff";
import { absolutePath, relativeToWorkspace, toolPathOf } from "./filePath";
import type { Item, ToolItem } from "./model";

/** 本轮改动的一个文件。 */
export interface ChangedFile {
  /** 工具入参给的原始路径（模型通常给绝对路径）；点开时按它再折一次。 */
  path: string;
  /** 卡片上显示的写法：工作区内折成相对路径，工作区外保持原样（那是「它不在这里」）。 */
  display: string;
  /** 本轮所有写到这个文件的调用加起来的新增行数。 */
  added: number;
  /** 同上，删除行数。 */
  removed: number;
  /**
   * 这个文件是**本轮新建**的（写它之前不存在）。
   *
   * 判据是 `tool_use_result.type === "create"`（git 侧由 `Created` 给出：未跟踪 /
   * 新增条目）。只有它靠得住——`removed === 0` 说明不了什么（纯插入的 Edit 同样是
   * 0 删除），工具名也不行（`Write` 既能新建也能覆盖）。
   *
   * 拿不到结构化结果时（老版本 CLI、或这条结果被裁剪过）保持 `undefined`：
   * 标错比不标更糟，用户会以为那是一个刚建的文件。
   */
  created?: boolean;
  /**
   * 二进制文件（git 报 binary 或内容开头有 NUL）：没有可读文本差异，卡片显示
   * 「二进制」而不是 `+0 −0`（与 DSH 的 WorkspaceChangedFile.binary 同口径）。
   */
  binary?: boolean;
  /** 超过对比上限（2MB）：没有保存内容差异，卡片显示「过大」。 */
  oversized?: boolean;
}

/**
 * 在本轮改动汇总里按路径找文件。
 *
 * `ReviewPanel` 按路径选文件与 `MessageList` 给改文件工具配「本轮改动」路由共用这一份，
 * 两处各写一套比较必然在「相对 / 绝对 / 软链别名」上漂移。模型给的路径与后端算出的
 * `path` 可能一个相对一个绝对：先比原样与 `display`，再按 `cwd` 归成绝对路径比较。
 */
export function findChangedFile(
  changes: TurnChanges | null | undefined,
  path: string,
  cwd: string,
): ChangedFile | undefined {
  if (!changes) return undefined;
  const wanted = path.trim();
  if (!wanted) return undefined;
  const target = cwd ? absolutePath(wanted, cwd) || wanted : wanted;
  return changes.files.find((f) => {
    if (f.path === wanted || f.display === wanted) return true;
    if (!cwd) return false;
    return (absolutePath(f.path, cwd) || f.path) === target;
  });
}

/** 一张「本轮文件变动」卡片要的全部数据。 */
export interface TurnChanges {
  /** 按首次出现的先后排列，同一个文件只出现一次。 */
  files: ChangedFile[];
  /** 文件数（= `files.length`；单文件卡片据此切成「已编辑 <文件名>」）。 */
  total: number;
  added: number;
  removed: number;
  /** 其中新建的文件数（标题上标「含 N 个新建」）。 */
  created: number;
  /** 汇总时用的工作区根目录：卡片据此判断「能不能在右侧栏打开这个文件」。 */
  cwd: string;
}

/**
 * 每条工具调用的增删结果：按 Item **对象身份**缓存。
 *
 * 流式输出时 `shown` 每来一帧就是新数组，而 `turnChanges` 要对每一轮重扫一遍；
 * `fileToolDiff` 会按行切 old/new（一次大补丁就是几百次 split），逐帧重算在长对话里
 * 是白付的。Item 是不可变的（`normalize` 改哪条就换哪条对象），所以按对象身份缓存
 * 不会读到旧值；WeakMap 也不挡回收。
 */
const diffCache = new WeakMap<ToolItem, DiffResult | null>();

function diffOf(item: ToolItem): DiffResult | null {
  const hit = diffCache.get(item);
  if (hit !== undefined) return hit;
  const diff = fileToolDiff(item);
  diffCache.set(item, diff);
  return diff;
}

/**
 * 这条调用的结果有没有说「这个文件是这次新建的」。
 *
 * CLI 的 `tool_use_result` 对文件写入会带 `type`：`create`（新建）或 `update`
 * （覆盖 / 改写，另带 `originalFile`）。**只有 `create` 算新建**——`removed === 0`
 * 的改动绝大多数是往已有文件里插行，工具名也分不出来（`Write` 两种都会）。
 */
function isCreatedResult(structured: unknown): boolean {
  if (!structured || typeof structured !== "object") return false;
  return (structured as Record<string, unknown>).type === "create";
}

/**
 * 汇总一轮里的文件改动。
 *
 * @param items - **一轮**的条目切片（`MessageList` 按 `TurnSpan` 切好再传）。
 * @param cwd - 会话工作区根目录：折相对路径、判断能不能在右栏打开都用它。
 * @returns 没有任何文件改动时返回 null（调用方据此不渲染卡片，而不是渲染一张空卡）。
 */
export function turnChanges(items: Item[], cwd: string): TurnChanges | null {
  const byPath = new Map<string, ChangedFile>();
  let added = 0;
  let removed = 0;
  for (const item of items) {
    if (item.kind !== "tool") continue;
    // 还在跑（没有 tool_result）或失败：都不算改动。工具被中断时 `result` 永远不来，
    // 这也正好把「没跑完的那一步」排除在外。
    if (item.result === undefined || item.isError === true) continue;
    const path = toolPathOf(item.input);
    if (path === "") continue;
    const diff = diffOf(item);
    // 入参认不出增删（Read / Grep / Bash / MCP……）→ 不是文件改动。
    if (diff === null) continue;
    const created = isCreatedResult(item.structured);
    // 归并键用绝对路径：`a.ts` 与 `/w/a.ts` 是同一个文件，显示写法却取决于模型怎么给。
    const key = absolutePath(path, cwd) || path;
    const prev = byPath.get(key);
    if (prev) {
      prev.added += diff.added;
      prev.removed += diff.removed;
      // 先建后改仍是新建（第一次调用就把它造出来了）；反过来改一个老文件再 Write
      // 也不会变新建。所以只在这里「或」一次，不覆盖成 false。
      if (created) prev.created = true;
    } else {
      byPath.set(key, {
        path,
        display: relativeToWorkspace(path, cwd),
        added: diff.added,
        removed: diff.removed,
        ...(created ? { created: true } : {}),
      });
    }
    added += diff.added;
    removed += diff.removed;
  }
  if (byPath.size === 0) return null;
  const files = [...byPath.values()];
  return {
    files,
    total: files.length,
    added,
    removed,
    created: files.filter((f) => f.created === true).length,
    cwd,
  };
}
