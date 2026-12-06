// 「本轮改动了哪些文件」：从一轮里的文件工具调用汇总出那张卡片的数据。
//
// 口径对齐 DSH 的改动文件卡片（`dsh-client-ui-deliverables` 的 `ChangedFiles`）：
// 一张卡片写「已编辑 N 个文件」+ 总增删行，下面是逐文件的路径与增删行，超过四行折叠。
//
// **数据来源不同，这一点必须写在注释里**：DSH 的 Host 按轮记录 git 摘要（所以 Bash、
// 格式化器改的文件都算，同一文件多次编辑算净 diff）。我们只拿得到模型自己的工具调用：
//   - Write / Edit / MultiEdit / NotebookEdit 的入参，以及 tool_result 里带的
//     `structuredPatch`（`lib/diff.fileToolDiff`，按入参形状判、不看工具名）；
//   - Bash / MCP 工具留下的文件改动**不在里面**——它们没有 diff 入参；
//   - 同一个文件改了多次按各次增删**相加**，不是 git 那样的净 diff；覆盖式 Write
//     把整份内容算新增（旧内容算不算删除我们看不到）。
//
// 为什么不在后端按轮存 git 快照：转录里没有这份记录，做出来的卡片在「打开历史对话」
// 时永远不出现（要改转录格式与持久化，代价大得多）。前端推导则在回放里同样成立。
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
}

/** 一张「本轮文件变动」卡片要的全部数据。 */
export interface TurnChanges {
  /** 按首次出现的先后排列，同一个文件只出现一次。 */
  files: ChangedFile[];
  /** 文件数（= `files.length`；单文件卡片据此切成「已编辑 <文件名>」）。 */
  total: number;
  added: number;
  removed: number;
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
    // 归并键用绝对路径：`a.ts` 与 `/w/a.ts` 是同一个文件，显示写法却取决于模型怎么给。
    const key = absolutePath(path, cwd) || path;
    const prev = byPath.get(key);
    if (prev) {
      prev.added += diff.added;
      prev.removed += diff.removed;
    } else {
      byPath.set(key, {
        path,
        display: relativeToWorkspace(path, cwd),
        added: diff.added,
        removed: diff.removed,
      });
    }
    added += diff.added;
    removed += diff.removed;
  }
  if (byPath.size === 0) return null;
  return { files: [...byPath.values()], total: byPath.size, added, removed, cwd };
}
