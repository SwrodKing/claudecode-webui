// 流式增量（`--include-partial-messages` 的 `stream_event`）与它的收尾。
//
// 关键约定：流式阶段只维护**一个**气泡，完整消息到达时「摘掉流式、按内容块重建」，
// 绝不在完整消息之后继续追加（那样每句话都会显示两遍）。

import type { Item } from "../model";

import { type Raw, asRecord, nextId, seqOf } from "./raw";

/**
 * 回合结束或连接断开时，把还挂着的流式气泡收尾。
 *
 * 只有完整 assistant 消息到达才会摘掉 `streaming`；一旦这一轮没有完整消息
 * （用户中断、进程崩溃、结果里只有错误），气泡会一直显示流式光标，看起来像还在写。
 *
 * **思考气泡同样要收**：`thinking_delta` 走的是同一套流式标记，不一起收的话，
 * 一轮被中断时那个思考块会永远显示「还在写」。
 */
export function settleStreaming(items: Item[]): Item[] {
  let changed = false;
  const out = items.map((it) => {
    if ((it.kind !== "assistant" && it.kind !== "thinking") || !it.streaming) return it;
    changed = true;
    return { ...it, streaming: false };
  });
  return changed ? out : items;
}

export function applyStreamEvent(items: Item[], m: Raw, at: number): Item[] {
  const ev = asRecord(m.event);
  if (!ev || ev.type !== "content_block_delta") return items;
  const delta = asRecord(ev.delta);
  if (!delta) return items;

  // 思考的逐字增量。**必须单独处理**：只认 text_delta 时，模型长时间思考（几十秒
  // 到几分钟）界面上完全静止，要等完整 assistant 消息到齐思考块才出现——用户会
  // 以为会话卡死。思考与正文是两种块，各自维护自己的流式气泡。
  if (delta.type === "thinking_delta") {
    const piece = typeof delta.thinking === "string" ? delta.thinking : "";
    if (!piece) return items;
    const last = items[items.length - 1];
    const open = last && last.kind === "thinking" && last.streaming ? last : null;
    // 纯空白的增量**不能自己开一个气泡**：上游在工具调用之间会发 `" "`/`"\n"`，
    // 开出来就是一行「思考过程 · 0 字」，点开是个空格（截图复现过）。
    // 已经有气泡时照常追加——那是思考中间的换行/缩进，丢了会把段落粘在一起。
    if (!open && !piece.trim()) return items;
    if (open) {
      return [...items.slice(0, -1), { ...open, text: open.text + piece }];
    }
    return [
      ...items,
      { id: nextId(), seq: seqOf(items), ts: at, kind: "thinking", text: piece, streaming: true },
    ];
  }

  if (delta.type !== "text_delta" || typeof delta.text !== "string") return items;

  const last = items[items.length - 1];
  if (last && last.kind === "assistant" && last.streaming) {
    return [...items.slice(0, -1), { ...last, text: last.text + delta.text }];
  }
  return [
    ...items,
    {
      id: nextId(),
      seq: seqOf(items),
      ts: at,
      kind: "assistant",
      text: delta.text,
      streaming: true,
    },
  ];
}

/**
 * 摘掉列表里所有「还在流」的思考气泡，返回新列表与它们拼起来的文字。
 *
 * 完整 assistant 消息到达时，思考的**完整内容**在它自己的 thinking 块里；留着流式
 * 那一份会让同一段思考出现两遍。与正文流式气泡的处理同理，只是两者各管各的。
 */
export function takeStreamingThoughts(items: Item[]): { rest: Item[]; leftover: string; at: number } {
  const rest: Item[] = [];
  let leftover = "";
  let at = -1;
  for (const it of items) {
    if (it.kind === "thinking" && it.streaming) {
      if (at < 0) at = rest.length;
      leftover += it.text;
      continue;
    }
    rest.push(it);
  }
  return { rest, leftover, at };
}
