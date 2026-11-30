// Edit 工具的展示逻辑：把协议里能拿到的两种形态统一成行级 diff。
//
// 形态一（首选）：tool_result 附带的结构化补丁 structuredPatch，hunk 内的 lines
//   已带前缀（"+"新增 / "-"删除 / " "上下文）。
// 形态二（兜底）：tool_use 的 input 里只有 old_string / new_string。
// 两者都没有时返回 null，由调用方降级到通用卡片。

export type DiffLineType = "add" | "del" | "ctx" | "hunk";

export interface DiffLine {
  type: DiffLineType;
  text: string;
}

export interface DiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
}

interface Hunk {
  oldStart?: number;
  oldLines?: number;
  newStart?: number;
  newLines?: number;
  lines?: string[];
}

function collectFromPatch(hunks: Hunk[]): DiffResult {
  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    if (typeof h.oldStart === "number") {
      lines.push({
        type: "hunk",
        text: `@@ -${h.oldStart},${h.oldLines ?? 0} +${h.newStart ?? 0},${h.newLines ?? 0} @@`,
      });
    }
    for (const raw of h.lines ?? []) {
      if (raw.startsWith("+")) {
        added += 1;
        lines.push({ type: "add", text: raw.slice(1) });
      } else if (raw.startsWith("-")) {
        removed += 1;
        lines.push({ type: "del", text: raw.slice(1) });
      } else {
        lines.push({ type: "ctx", text: raw.replace(/^ /, "") });
      }
    }
  }
  return { lines, added, removed };
}

function collectFromInput(input: unknown): DiffResult | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const oldStr = obj.old_string;
  const newStr = obj.new_string;
  if (typeof oldStr !== "string" || typeof newStr !== "string") return null;

  const lines: DiffLine[] = [];
  const olds = oldStr.split("\n");
  const news = newStr.split("\n");
  for (const l of olds) lines.push({ type: "del", text: l });
  for (const l of news) lines.push({ type: "add", text: l });
  return { lines, added: news.length, removed: olds.length };
}

/** Write 的输入是 file_path/content：整段内容都算新增。 */
export function writeDiff(input: unknown): DiffResult | null {
  if (!input || typeof input !== "object") return null;
  const content = (input as Record<string, unknown>).content;
  if (typeof content !== "string") return null;
  const lines = content.replace(/\n$/, "").split("\n");
  return { lines: lines.map((text) => ({ type: "add" as const, text })), added: lines.length, removed: 0 };
}

/** 构造 diff；无法构造时返回 null。 */
export function buildDiff(input: unknown, structured: unknown): DiffResult | null {
  if (structured && typeof structured === "object") {
    const patch = (structured as Record<string, unknown>).structuredPatch;
    if (Array.isArray(patch) && patch.length > 0) {
      return collectFromPatch(patch as Hunk[]);
    }
  }
  return collectFromInput(input);
}

/** 增删计数文案：为 0 的那一侧不出现（避免 `+9 −0`）。 */
export function countText(added: number, removed: number): string {
  const parts: string[] = [];
  if (added > 0) parts.push(`+${added}`);
  if (removed > 0) parts.push(`−${removed}`);
  return parts.join(" ");
}

/**
 * 任意文件类工具的增删统计（Edit / Write / MultiEdit / NotebookEdit 共用）。
 *
 * 为什么收在这里：卡片标题行（详细模式）与紧凑行（`ToolCardHost` 的 dense 分支）
 * 是**两处渲染**，各自的 `diff` 都要交给 `ToolFileRow`——两处各算一次必然漂移
 * （紧凑行漏传时，详细卡片有 `+14 −3`、收起后那一行只剩路径与体积）。
 *
 * 口径：
 *   - `Write` 的整份 `content` 全是新增行（没有 old_string）；
 *   - `Edit` 走 `buildDiff`（优先 `structuredPatch`，退回 old/new）；
 *   - `MultiEdit` 的 `edits[]` 把每段的 old/new 行数相加；
 *   - `NotebookEdit` 的真实入参是**单元格**（`new_source` + `cell_type` +
 *     `edit_mode`），没有 `edits[]`——它那一档按 `new_source` 的行数算新增
 *     （`insert` 是纯新增，`replace` 不知道旧内容，只能报新增；**不猜删除行数**）。
 *     认不出这些键时（老版本 / 别的形状）才退回 `edits[]`。
 *
 * 入参认不出来时返回 null（调用方据此不渲染增删行），不猜 0。
 */
export function fileToolDiff(item: { name: string; input: unknown; structured?: unknown }): DiffResult | null {
  switch (item.name) {
    case "Write":
      return writeDiff(item.input);
    case "Edit":
      return buildDiff(item.input, item.structured);
    case "NotebookEdit": {
      const rec = item.input && typeof item.input === "object" ? (item.input as Record<string, unknown>) : undefined;
      const source = rec?.new_source;
      if (typeof source === "string") {
        // 只报新增：`replace` 的旧内容不在入参里（`old_source` 只有部分 edit_mode 才带）。
        const added = source.replace(/\n$/, "").split("\n").length;
        return added > 0 ? { lines: [], added, removed: 0 } : null;
      }
      return editsDiff(rec);
    }
    case "MultiEdit":
      return editsDiff(item.input);
    default:
      return null;
  }
}

/** `edits: [{old_string, new_string}]` 的增删行数（MultiEdit，以及形状相同的别家入参）。 */
function editsDiff(input: unknown): DiffResult | null {
  const edits = (input as { edits?: unknown } | null | undefined)?.edits;
  if (!Array.isArray(edits)) return null;
  let added = 0;
  let removed = 0;
  for (const entry of edits) {
    if (!entry || typeof entry !== "object") continue;
    const { old_string: oldStr, new_string: newStr } = entry as Record<string, unknown>;
    if (typeof oldStr !== "string" || typeof newStr !== "string") continue;
    added += newStr.split("\n").length;
    removed += oldStr.split("\n").length;
  }
  return added + removed > 0 ? { lines: [], added, removed } : null;
}

/** Edit 的标题摘要：路径 + 增删行数。 */
export function editSummary(input: unknown, diff: DiffResult | null): string {
  const path =
    input && typeof input === "object" && typeof (input as Record<string, unknown>).file_path === "string"
      ? String((input as Record<string, unknown>).file_path)
      : "编辑文件";
  if (!diff) return path;
  const counts = countText(diff.added, diff.removed);
  return counts ? `${path}  ${counts}` : path;
}
