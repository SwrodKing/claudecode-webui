import { describe, it, expect } from "vitest";
import { applyAssistant } from "./assistant";
import type { Item } from "../model";

/**
 * 精简版 CLI 对流式回答连发多个「累积快照」assistant 帧：
 * 同一 message.id，正文逐次增长。修复前每帧追加一条，界面显示多遍；
 * 修复后同 id 应就地替换，只留最终一条。
 */
describe("applyAssistant 累积快照归并", () => {
  const frame = (id: string, text: string) => ({
    type: "assistant",
    message: { id, role: "assistant", model: "auto", content: [{ type: "text", text }] },
  });

  it("同一 message.id 的三次累积快照只留最终一条", () => {
    let items: Item[] = [];
    items = applyAssistant(items, frame("msg_x", "你好"), 1);
    items = applyAssistant(items, frame("msg_x", "你好！"), 2);
    items = applyAssistant(items, frame("msg_x", "你好！有什么可以帮你的吗？"), 3);
    const texts = items.filter((i) => i.kind === "assistant").map((i) => (i as { text: string }).text);
    expect(texts).toEqual(["你好！有什么可以帮你的吗？"]);
  });

  it("不同 message.id 的消息各自保留", () => {
    let items: Item[] = [];
    items = applyAssistant(items, frame("msg_a", "第一句"), 1);
    items = applyAssistant(items, frame("msg_b", "第二句"), 2);
    const texts = items.filter((i) => i.kind === "assistant").map((i) => (i as { text: string }).text);
    expect(texts).toEqual(["第一句", "第二句"]);
  });
});
