// 引用文本：选中的正文 ↔ 输入框里的引用 chip ↔ 发送时的 Markdown 引用块。
//
// 对齐 dsh 的 `@deepseek-ai/dsh-message-quotes`（选区块的 `QuoteSelection` +
// `input/editor` 的 QuoteNode + `quote-text.ts` 的识别 + `quote-rule.ts` 的展示），
// 但**只借语义、不借实现**：那边是 Lexical 的行内 atom 节点，我们这里是 textarea +
// 输入卡里一排 chip。
//
// 为什么引用**不是** textarea 里的一段 `> ` 文本：
//
// - textarea 只能有一个颜色。引用要主题色，正文要正文色——同一个 textarea 做不到；
//   要做得靠「背后一层对齐的渲染层」，那等于把输入框换成富文本编辑器，代价远大于收益。
// - 引用要能**一键删掉**（dsh 的 chip 有删除键）。一段 `> ` 文本只能一段段删，
//   还容易删掉半个引用标记。
// - 引用要能**悬停看全文**。`> ` 文本在 textarea 里没有独立的 hover 区。
//
// 所以：引用在界面上是一枚 chip（`QuoteChip`），正文仍在 textarea 里；两者分开存
// （`lib/drafts` 的 `DraftContent`），**发送那一刻**才拼成 Markdown 引用块
// （`serializeDraft`）。模型看到的东西与以前一字不差。
//
// 三条纯函数在这里，渲染在 `components/chat/QuoteChip.tsx`：
//   - `formatQuoteText`：选中正文 → Markdown 引用块（每行 `> `）；
//   - `quoteSummary`：chip 上那一行折行摘要（去掉换行、压空格、截断）；
//   - `serializeDraft`：正文 + 引用 → 真正发出去的 prompt。
//   - `splitQuotes`：已发送的用户消息里把引用块再认回来（单独排版）。
import type { DraftContent } from "./drafts";

/**
 * 把一段正文折成 Markdown 引用块：每行一个 `> ` 前缀。
 *
 * - 行尾统一成 `\n`（DOM 选区在 Windows 上可能带 `\r\n`）；
 * - 末尾的空白与空行去掉：选区常常拖到段落末尾，留着就是引用块底下多出几个空 `>`；
 * - 空行写成 `>`（不带尾随空格）——`> ` 会留一串行尾空白，diff 里很难看，而
 *   Markdown 的 `>` 本身就表示一个空引用行。
 */
export function formatQuoteText(text: string): string {
  const trimmed = text.replace(/\r\n?/gu, "\n").replace(/\s+$/u, "");
  if (trimmed === "") return "";
  return trimmed
    .split("\n")
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
    .join("\n");
}

/** chip 上显示的最大字数（超出的部分在悬停浮层里，不在 chip 上）。 */
export const QUOTE_SUMMARY_CHARS = 32;

/**
 * chip 上的摘要：把多行压成一行（换行变空格）、压掉连续空白，再按字数截断。
 *
 * 截断在 `QUOTE_SUMMARY_CHARS` 之后补省略号。**不按字节**：中文一个字就是一个字符，
 * 32 个中文字大约两行 chip 的宽度，正好。全角/半角混排也不额外处理——chip 自己有
 * `truncate` 兜底，这里只是让它短到不至于把删除按钮挤出去。
 */
export function quoteSummary(text: string, max: number = QUOTE_SUMMARY_CHARS): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max)}…`;
}

/**
 * 正文 + 引用 → 真正发出去的 prompt。
 *
 * 顺序是**引用在前、正文在后**：引用的语义是「看一下这段，然后回答我下面的问题」，
 * 反过来（问题在前、引文在后）模型经常把引文当成答案的开头。dsh 也是这个顺序
 * （`serializeDraftPrompt` 把 quotes 拼在 draft 文本之前）。
 *
 * 引用块之间空一行；引用块与正文之间也空一行。没有引用时**返回正文原样**（不 trim、
 * 不加换行）——绝大多数消息走这条路，任何「顺手规范化」都会让它们的换行开始漂。
 */
export function serializeDraft(draft: DraftContent): string {
  const text = draft.text;
  const quotes = draft.quotes.map(formatQuoteText).filter((q) => q !== "");
  if (quotes.length === 0) return text;
  const head = quotes.join("\n\n");
  const body = text.trim() === "" ? "" : text.replace(/^\s+/u, "");
  return body === "" ? head : `${head}\n\n${body}`;
}

/** 用户消息里的一段：普通正文，或一段引用块（`text` 已去掉 `>` 前缀）。 */
export type QuoteSegment = { kind: "text" | "quote"; text: string };

/** 引用行：最多三个前导空格 + `>` + 可选一个空格，与 CommonMark 的块引用一致。 */
const QUOTE_LINE_RE = /^ {0,3}>[ \t]?(.*)$/;
/** 围栏行：引用识别要跳过代码块——`> echo hi` 在 shell 代码里是重定向，不是引用。 */
const FENCE_LINE_RE = /^ {0,3}(?:```|~~~)/;

/** 去掉一行的引用标记；不是引用行时返回 `undefined`。 */
function quoteLineOf(line: string): string | undefined {
  const m = QUOTE_LINE_RE.exec(line);
  return m === null ? undefined : (m[1] ?? "");
}

/**
 * 把用户消息切成「正文 / 引用块」交替的段，用于渲染。
 *
 * - 连续的引用行合成一段；中间那些空引用行（`>`）保留，末尾的去掉（否则每段引用
 *   下面都多一截空白）；
 * - 整段都是空引用行（`>`）的不算引用，按正文原样显示——那是用户在打字，不是引用；
 * - **围栏里的 `>` 不算引用**：用户粘一段 shell / Markdown 代码进输入框是常事，
 *   `> out.txt` 会被当成引用块排版、`>` 前缀还会被吃掉，等于改了用户写的内容。
 *   dsh 那份识别不看围栏（它只处理纯正文），这一步是我们自己加的保护。
 * - 没有引用时返回**一整段原文**（不切、不 trim），纯文本消息的渲染与以前一模一样。
 */
export function splitQuotes(text: string): QuoteSegment[] {
  const source = text.replace(/\r\n?/gu, "\n");
  const lines = source.split("\n");
  const out: QuoteSegment[] = [];
  let buffer: string[] = [];
  let fenced = false;

  const flushText = () => {
    if (buffer.length === 0) return;
    // 首尾的空行去掉：引用块前后那个空行是排版用的分隔，摆进 `whitespace-pre-wrap`
    // 里就是多出来的一个空行，而引用块自己已经有外边距了。只影响**显示**，
    // 复制走的仍是气泡原始 `text`。
    let from = 0;
    let to = buffer.length;
    while (from < to && (buffer[from] ?? "").trim() === "") from += 1;
    while (to > from && (buffer[to - 1] ?? "").trim() === "") to -= 1;
    if (to > from) out.push({ kind: "text", text: buffer.slice(from, to).join("\n") });
    buffer = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (FENCE_LINE_RE.test(line)) {
      fenced = !fenced;
      buffer.push(line);
      i += 1;
      continue;
    }
    const quoted = fenced ? undefined : quoteLineOf(line);
    if (quoted === undefined) {
      buffer.push(line);
      i += 1;
      continue;
    }
    // 收集连续引用行。
    const start = i;
    const body: string[] = [];
    while (i < lines.length) {
      const next = quoteLineOf(lines[i] ?? "");
      if (next === undefined) break;
      body.push(next);
      i += 1;
    }
    // 末尾空引用行丢掉：`>` 收尾只是分隔，不是内容。
    while (body.length > 0 && (body[body.length - 1] ?? "").trim() === "") body.pop();
    if (body.some((l) => l.trim() !== "")) {
      flushText();
      out.push({ kind: "quote", text: body.join("\n") });
    } else {
      // 全是空引用行：原样还回正文（连同它那几个 `>`），不当引用。
      buffer.push(...lines.slice(start, i));
    }
  }
  flushText();
  return out;
}
