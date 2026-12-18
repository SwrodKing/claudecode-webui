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

/**
 * 一次改文件调用里的一段补丁（MultiEdit 的每条 edit 是一段；其余工具只有一段）。
 *
 * 与 `DiffResult` 同形，但**一定带可渲染的 `lines`**——`fileToolDiff` 对 `edits[]` /
 * `new_source` 只给计数（旧行为，别改），而右侧栏「编辑改动」面板与展开的卡片正文
 * 要看到真实的行。两处都从 `toolDiffSections` 取，避免「卡片展开有、右栏没有」。
 */
export type DiffSection = DiffResult;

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
  const lines = addedLines(content);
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

/** `content` / `new_source` 这类整份文本：按行拆成全是新增的补丁。 */
function addedLines(content: string): string[] {
  return content.replace(/\n$/, "").split("\n");
}

/** `edits: [{old_string, new_string}]` → 每段一条 del/add 补丁（与 MultiEdit 正文同口径）。 */
function editsSections(input: unknown): DiffSection[] | null {
  const edits = (input as { edits?: unknown } | null | undefined)?.edits;
  if (!Array.isArray(edits)) return null;
  const out: DiffSection[] = [];
  for (const entry of edits) {
    if (!entry || typeof entry !== "object") continue;
    const { old_string: oldStr, new_string: newStr } = entry as Record<string, unknown>;
    if (typeof oldStr !== "string" || typeof newStr !== "string") continue;
    const oldLines = oldStr.split("\n");
    const newLines = newStr.split("\n");
    out.push({
      lines: [
        ...oldLines.map((text) => ({ type: "del" as const, text })),
        ...newLines.map((text) => ({ type: "add" as const, text })),
      ],
      added: newLines.length,
      removed: oldLines.length,
    });
  }
  return out.length > 0 ? out : null;
}

/**
 * 把一次文件工具调用拆成可渲染的补丁段；认不出入参时返回 null。
 *
 * 形状优先级与 `fileToolDiff` 逐条一致（`structuredPatch` / old-new → `new_source`
 * → `edits[]` → `content`），只是每段都带 `lines`。右侧栏「编辑改动」与展开卡片
 * （Edit / Write / MultiEdit / NotebookEdit）共用这一份，别再各自解析入参。
 */
export function toolDiffSections(item: { input: unknown; structured?: unknown }): DiffSection[] | null {
  const rec =
    item.input && typeof item.input === "object" && !Array.isArray(item.input)
      ? (item.input as Record<string, unknown>)
      : undefined;
  if (!rec) return null;
  const fromPatch = buildDiff(item.input, item.structured);
  if (fromPatch) return [fromPatch];
  if (typeof rec.new_source === "string") {
    const lines = addedLines(rec.new_source);
    return [{ lines: lines.map((text) => ({ type: "add" as const, text })), added: lines.length, removed: 0 }];
  }
  const fromEdits = editsSections(rec);
  if (fromEdits) return fromEdits;
  const fromWrite = writeDiff(rec);
  if (fromWrite) return [fromWrite];
  return null;
}

/** 增删计数文案：为 0 的那一侧不出现（避免 `+9 −0`）。 */
export function countText(added: number, removed: number): string {
  const parts: string[] = [];
  if (added > 0) parts.push(`+${added}`);
  if (removed > 0) parts.push(`−${removed}`);
  return parts.join(" ");
}

/**
 * 任意文件类工具的增删统计（Edit / Write / MultiEdit / NotebookEdit / 一切同类入参）。
 *
 * 为什么收在这里：卡片标题行（详细模式）与紧凑行（`ToolCardHost` 的 dense 分支）
 * 是**两处渲染**，各自的 `diff` 都要交给 `ToolFileRow`——两处各算一次必然漂移
 * （紧凑行漏传时，详细卡片有 `+14 −3`、收起后那一行只剩路径与体积）。
 *
 * 口径（**按入参形状，不按工具名**，理由见函数体）：
 *   - 有 `structuredPatch` 就用它（最可信，与工具名无关）；
 *   - `new_source`（笔记本单元格）按整份内容算新增；
 *   - `edits: [{old_string,new_string}]` 把每段的 old/new 行数相加；
 *   - `new_source` 的 `replace` 不知道旧内容，只能报新增，**不猜删除行数**；
 *   - 只有 `content`（`Write`）时整份都算新增。
 *
 * 入参认不出来时返回 null（调用方据此不渲染增删行），不猜 0。
 */
export function fileToolDiff(item: { name?: string; input: unknown; structured?: unknown }): DiffResult | null {
  // **按入参形状判，不按工具名**：工具名是 CLI 的私有约定，会随版本漂移（`Write` 拆
  // `NotebookEdit`、`Edit` 合 `MultiEdit`），而「这次调用改了文件的哪些行」永远只由
  // 入参的形状决定。审批卡根本不带工具名以外的元数据，也不该再复制一份名单：
  // 一份按名字的 `switch` 就是「来一个工具补一个分支」，漏掉的那个在审批卡上只剩
  // 一块 JSON。`name` 只留在签名里兼容既有调用点（各张卡片都还在传），判定不看它。
  // 形状的优先级固定如下，与原来的 `switch` 分支顺序一致。
  const rec = item.input && typeof item.input === "object" && !Array.isArray(item.input)
    ? (item.input as Record<string, unknown>)
    : undefined;
  if (!rec) return null;
  // 结构化补丁最可信：有了它就不再猜入参。
  const fromPatch = buildDiff(item.input, item.structured);
  if (fromPatch) return fromPatch;
  // 笔记本单元格：`new_source` 是这次写进去的整份内容。
  if (typeof rec.new_source === "string") {
    const added = rec.new_source.replace(/\n$/, "").split("\n").length;
    return added > 0 ? { lines: [], added, removed: 0 } : null;
  }
  // 批量编辑：每段 old/new 相加。
  const fromEdits = editsDiff(rec);
  if (fromEdits) return fromEdits;
  // 新建文件：整份 `content` 全是新增（`Write`；`Edit` 没有 `content`）。
  return writeDiff(rec);
}

/** `edits: [{old_string, new_string}]` 的增删行数（MultiEdit，以及形状相同的别家入参）。 */
function editsDiff(input: unknown): DiffResult | null {
  const sections = editsSections(input);
  if (!sections) return null;
  let added = 0;
  let removed = 0;
  for (const sec of sections) {
    added += sec.added;
    removed += sec.removed;
  }
  return { lines: [], added, removed };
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
