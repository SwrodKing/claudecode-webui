// 输入框编辑器的内容模型：草稿结构 ↔ Lexical 节点树 ↔ 发出去的 prompt。
//
// 为什么要单独一层：这三者的形状不一样，而「混排」让它们的关系比以前绕。
//
//   - **草稿**（`lib/drafts` 的 `DraftContent`）：一个 **块序列**，每块要么是一段正文，
//     要么是一段引用。引用带位置，所以刷新 / 切对话回来还能还原成混排。
//   - **编辑器**：Lexical 的节点树。引用是行内 `QuoteNode`（与文字同段），正文是
//     `TextNode`；空行是空段落。
//   - **prompt**：纯文本。引用展开成 Markdown 引用块（`> `），正文原样，顺序就是
//     用户排的顺序。
//
// 之所以不做「三个各自转换」而是统一走 `getTextContent()`：引用节点自己知道该展开成
// 什么（见 `QuoteNode.getTextContent`），位置又天然正确。发送路径因此不需要像旧实现
// 那样「先把 chips 拼到正文前面」（`serializeDraft`）——那是位置固定在顶部时的补救。
import type { ComposerBlock, DraftContent } from "./drafts";
import { formatQuoteText } from "./selectionQuote";

/**
 * 混排内容的一块。
 *
 * 类型本体在 `lib/drafts`（草稿是它的第一持有者，而本文件已经依赖 drafts；
 * 反过来定义就是循环依赖）。这里转出去，让调用方只认 `lib/composerValue` 这一处。
 */
export type { ComposerBlock };

/** 草稿里的混排内容：按从上到下、从左到右的顺序。 */
export interface ComposerValue {
  blocks: ComposerBlock[];
}

/** 空草稿。 */
export const EMPTY_COMPOSER_VALUE: ComposerValue = { blocks: [] };

/**
 * 草稿 → 混排内容。
 *
 * **旧草稿的引用直接丢弃**（用户明确选择）：升级后旧数据里那排顶部 chip 不再有对应
 * 位置，硬塞进正文开头会让用户在不知情的情况下多引用一段话。正文原样保留。
 */
export function fromDraftContent(draft: Pick<DraftContent, "text">): ComposerValue {
  const blocks = textToBlocks(draft.text);
  return { blocks };
}

/**
 * 纯正文（无引用）→ 块序列。
 *
 * 空行分隔段落；连续的空行**保留**（用户在正文里敲的空行是他排版的一部分，压掉就
 * 等于改了他说的话）。首尾的空行去掉：那是输入框的空白，不是内容。
 */
export function textToBlocks(text: string): ComposerBlock[] {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: ComposerBlock[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length === 0) return;
    blocks.push({ kind: "text", text: buffer.join("\n") });
    buffer = [];
  };
  for (const line of lines) {
    if (line.trim() === "") flush();
    else buffer.push(line);
  }
  flush();
  return blocks;
}

/**
 * 混排内容 → 纯正文（**不含**引用展开）。
 *
 * 只用于「正文空不空」「草稿要不要留」这类判定，不用于发送——发送走
 * `blocksToPrompt`。
 */
export function plainTextOf(value: ComposerValue): string {
  return value.blocks
    .filter((b): b is { kind: "text"; text: string } => b.kind === "text")
    .map((b) => b.text)
    .join("\n\n");
}

/**
 * 混排内容 → 发出去的 prompt。
 *
 * 引用展开成 Markdown 引用块，正文原样，顺序照用户排的顺序，块之间空一行。
 * 混排的语义因此与「用户自己手写 `> `」完全一致——模型那一侧看不出区别。
 *
 * **没有引用时返回正文原样**（不 trim、不加空行）：绝大多数消息走这条路，任何
 * 「顺手规范化」都会让它们的换行开始漂（与旧 `serializeDraft` 同一条口径）。
 */
export function blocksToPrompt(value: ComposerValue): string {
  const hasQuote = value.blocks.some((b) => b.kind === "quote");
  const parts = value.blocks
    .map((b) => (b.kind === "quote" ? formatQuoteText(b.text) : b.text))
    .filter((s) => s.trim() !== "");
  if (!hasQuote) {
    // 没有引用：**正文原样**（不 trim、不加空行）。绝大多数消息走这条路，任何
    // 「顺手规范化」都会让它们的换行与行首缩进开始漂。
    return parts.join("\n\n");
  }
  // 有引用：块首尾的空白对块本身没有意义，块与块之间本来就用 `\n\n` 连接。用户
  // 为了把问题写在引用下方多敲的空行，在输入框里由段落间距表达，不该在 prompt 里
  // 变成连续空行（实测：引用后接正文，模型收到 `> 引用\n\n\n\n正文`）。块**内部**
  // 的换行与缩进仍保持原样。
  return parts
    .map((s) => s.replace(/^\s+|\s+$/gu, ""))
    .filter((s) => s !== "")
    .join("\n\n");
}

/** 混排内容里有没有东西（正文非空或至少有引用）。 */
export function hasContent(value: ComposerValue): boolean {
  return value.blocks.some((b) => (b.kind === "quote" && b.text.trim() !== "") || (b.kind === "text" && b.text.trim() !== ""));
}

/**
 * 混排内容 → 「给纯文本路径看的投影」。
 *
 * 只取正文块、**不含引用展开**：`@` 补全的 token 检测（`mentionAt`）与「正文空不空」
 * 这类判断都只需要用户打出来的字。引用块在这里被跳过，所以 `@` token 的下标不会
 * 因为引用占了位置而算错。
 */
export function blocksText(value: ComposerValue): string {
  return plainTextOf(value);
}

/**
 * 混排内容 → 草稿里那份「原始引用段」。
 *
 * 落盘时除了 `> ` 展开后的正文，还要留下引用原文：还原成行内 atom 时不必再解析
 * Markdown（解析会与用户手打的 `>` 混淆，`splitQuotes` 已经为气泡渲染做了一次那种
 * 识别，不该用在编辑器的还原上）。
 */
export function quoteTextsOf(value: ComposerValue): string[] {
  return value.blocks.filter((b): b is { kind: "quote"; text: string } => b.kind === "quote").map((b) => b.text);
}

/**
 * 草稿 → 混排内容（**编辑器用**）。
 *
 * 三条路径，优先级从高到低：
 * 1. **有 `blocks`**（本次改造之后写下的草稿）：按位置原样还原——引用夹在两段正文
 *    中间也保得住。这是混排的唯一权威来源。
 * 2. **有 `quotes` 但没 `blocks`**（升级前就存在的草稿）：按用户明确的选择**丢弃
 *    旧引用**，只保留正文（`fromDraftContent`）。旧顶排 chip 没有位置信息，硬塞进
 *    正文开头会让用户在不知情时多引用一段话。
 * 3. 两者都没有：只有正文。
 *
 * 曾经这里走的是「把旧 quotes 还原成引用块、摆在正文前面」——那既违背用户的选择，
 * 又让**每次刷新都把混排顺序打乱**（存了 `blocks` 也没用，因为读的时候根本不看它）。
 */
export function fromDraftForEditor(draft: { text: string; quotes?: string[]; blocks?: ComposerBlock[] }): ComposerValue {
  if (draft.blocks !== undefined && draft.blocks.length > 0) {
    return { blocks: draft.blocks };
  }
  return fromDraftContent(draft);
}
