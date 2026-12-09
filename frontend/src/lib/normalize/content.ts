// 内容块 → 文本 / 图片：`textOfContent`、`imagesOfContent`，以及 system 层的
// `isTurnResult` / `commandsChanged`。工具结果里的 base64 图片在这里被换成占位文本，
// 图片本体走 `ToolItem.images`（见 AGENTS「tool_result 里的图片不能当文本渲染」）。

import type { CommandInfo } from "../../transport/types";

import type { ToolImage } from "../model";

import { type Raw, asRecord } from "./raw";

/** 内联 JSON 兜底的上限：未知块里可能藏着 base64，整段塞进 DOM 会把页面拖死。 */
const MAX_INLINE_JSON = 4000;

function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 非文本块（图片/文档）的占位说明：base64 绝不能当正文渲染。 */
function describeBlock(block: Raw): string | undefined {
  if (block.type !== "image" && block.type !== "document") return undefined;
  const src = asRecord(block.source);
  const mediaType = typeof src?.media_type === "string" ? src.media_type : "";
  const data = typeof src?.data === "string" ? src.data : "";
  // base64 长度 ≈ 字节数 * 4/3，估算够用了，别真去解码。
  const size = data ? humanBytes(Math.floor((data.length * 3) / 4)) : "";
  const kind = block.type === "image" ? "图片" : "文档";
  return `[${kind}${mediaType ? ` ${mediaType}` : ""}${size ? `，约 ${size}` : ""}]`;
}

function jsonPreview(v: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
  return s.length > MAX_INLINE_JSON ? `${s.slice(0, MAX_INLINE_JSON)}…（共 ${s.length} 字符，已省略）` : s;
}

/** 把 tool_result 的 content（字符串或内容块数组）压成纯文本。 */
export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (typeof b === "string") {
        parts.push(b);
        continue;
      }
      const block = asRecord(b);
      if (!block) continue;
      if (typeof block.text === "string") {
        parts.push(block.text);
        continue;
      }
      const placeholder = describeBlock(block);
      if (placeholder) parts.push(placeholder);
    }
    if (parts.length > 0) return parts.join("\n");
    return jsonPreview(content);
  }
  if (content == null) return "";
  return jsonPreview(content);
}

const IMAGE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const MAX_TOOL_IMAGES = 8;

const MAX_TOOL_IMAGE_BYTES = 4 << 20;

/**
 * 抽出 tool_result 里的图片，交给卡片渲染缩略图（文本侧只留占位符）。
 *
 * **两种形态**：本地实时流里是内联 base64；转录回放时后端把 `data` 清空、补了
 * `ccweb_sha256`（见 backend `history/images.go`），图片本体走 `/api/history/image`。
 * 判据是「有 data 或 有 ref」——只认 data 的话，刷新之后所有工具卡片里的图
 * 都会消失（而实时流里看得见，属于「刷新就没了」那一类）。
 */
export function imagesOfContent(content: unknown): ToolImage[] {
  if (!Array.isArray(content)) return [];
  const out: ToolImage[] = [];
  for (const b of content) {
    if (out.length >= MAX_TOOL_IMAGES) break;
    const block = asRecord(b);
    if (!block || block.type !== "image") continue;
    const src = asRecord(block.source);
    const mediaType = typeof src?.media_type === "string" ? src.media_type : "";
    const data = typeof src?.data === "string" ? src.data : "";
    const ref = typeof src?.ccweb_sha256 === "string" ? src.ccweb_sha256 : "";
    if (!IMAGE_MEDIA_TYPES.has(mediaType) || (data === "" && ref === "")) continue;
    // 超限的图不往前端塞，避免一条工具结果把标签页内存撑爆。外置的不占内存
    // （浏览器自己管缓存），所以只对内联那份判。
    if (data !== "" && data.length * 0.75 > MAX_TOOL_IMAGE_BYTES) continue;
    const image: ToolImage = { mediaType, data };
    if (ref !== "") image.ref = ref;
    out.push(image);
  }
  return out;
}

/** 这条 CLI 消息是不是「一轮结束」（成功、被中断、报错都会发 result）。 */
export function isTurnResult(msg: unknown): boolean {
  return asRecord(msg)?.type === "result";
}

/**
 * 这条 `result` 之后 CLI 还要接着跑（它手上还压着用户的消息）。
 *
 * 实测（2.1.337）`queued_turn_count` 是**唯一**能把「插话打断本轮」和「用户按 Esc」
 * 区分开的字段：前者的 result 与后者逐字相同（`is_error:true` +
 * `error_during_execution` + `terminal_reason:"aborted_streaming"` + 同一条
 * `[ede_diagnostic]` 诊断），只有这一个数不为 0。
 *
 * 所以凡是「这一轮是不是真结束了」的判定都要让一步：`lib/process.handoffResult`
 * （收起行）、`lib/queue.shouldFlushAfter`（待发送队列）、store 的完成标记。
 * 各自只看自己需要的那一面，但判据必须是这一个。
 */
export function moreTurnsQueued(msg: unknown): boolean {
  const n = asRecord(msg)?.queued_turn_count;
  return typeof n === "number" && n > 0;
}

/**
 * 这条 CLI 消息是不是「一轮开始」（`system/init`）。
 *
 * 它不只在进程启动时出现：回合进行中写进 stdin 的用户消息（插话）如果没赶上本轮，
 * CLI 会在 `result` 之后再发一条 init，把那条消息当成新的一轮跑。后端
 * `session.handleLine` 也认这一条（`protocol.IsTurnInit`），**但不是同一个信号**：
 * 那边只管状态机（`ready → busy`），这里管的是「该开始等注入落盘了」——注意 init
 * 到达时注入**还没**落盘（实测早约 90ms），所以是起一个轮询而不是就地读一次。
 *
 * 两条 init 之间字段几乎完全相同（实测 2.1.337：只有 `uuid` 与 `written_at` 变），
 * 所以**不要**拿 init 去回答「这一轮注入了什么」——它回答的是「这条会话有哪些能力」。
 * 注入只有磁盘上有（见 `InjectItem`）。
 */
export function isTurnInit(msg: unknown): boolean {
  const m = asRecord(msg);
  return m?.type === "system" && m.subtype === "init";
}

/**
 * `system/commands_changed` 的斜杠命令列表；不是这条消息就返回 undefined。
 *
 * CLI 的语义是**替换**整份缓存列表（会话中途发现新技能、加载了插件都会推它）。
 * 不进消息流：它只影响 `/` 菜单，渲染成一条系统提示只是噪音。
 */
export function commandsChanged(msg: unknown): CommandInfo[] | undefined {
  const m = asRecord(msg);
  if (!m || m.type !== "system" || m.subtype !== "commands_changed") return undefined;
  if (!Array.isArray(m.commands)) return undefined;
  return m.commands
    .map((c) => asRecord(c))
    .filter((c): c is Raw => !!c && typeof c.name === "string" && c.name !== "")
    .map((c) => ({
      name: c.name as string,
      ...(typeof c.description === "string" ? { description: c.description } : {}),
      ...(typeof c.argumentHint === "string" ? { argumentHint: c.argumentHint } : {}),
      ...(typeof c.builtin === "boolean" ? { builtin: c.builtin } : {}),
    }));
}
