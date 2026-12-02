import { describe, expect, it } from "vitest";
import { conversationSignatures, sigFirstUser, sigHasItems, sigItemCount } from "./titles";
import type { Item } from "./model";

function user(text: string, id = "u1"): Item {
  return { id, seq: 0, ts: 1, kind: "user", text };
}

function assistant(text: string, id = "a1", streaming = false): Item {
  return { id, seq: 1, ts: 2, kind: "assistant", text, streaming };
}

describe("conversationSignatures", () => {
  it("没有消息的会话给空串（isNewChat 判空对话要用它）", () => {
    const sigs = conversationSignatures([{ id: "c1" }], { c1: [] });
    expect(sigs.c1).toBe("");
    expect(sigHasItems(sigs.c1)).toBe(false);
    expect(sigItemCount(sigs.c1)).toBe(0);
    expect(sigFirstUser(sigs.c1)).toBe("");
  });

  it("items 里根本没有这条会话时与「没有消息」同义", () => {
    const sigs = conversationSignatures([{ id: "c1" }], {});
    expect(sigs.c1).toBe("");
    expect(sigItemCount(sigs.c1)).toBe(0);
  });

  it("首条用户消息的正文是标题来源", () => {
    const sigs = conversationSignatures([{ id: "c1" }], {
      c1: [user("帮我看看这个文件"), assistant("好的")],
    });
    expect(sigHasItems(sigs.c1)).toBe(true);
    expect(sigItemCount(sigs.c1)).toBe(1);
    expect(sigFirstUser(sigs.c1)).toBe("帮我看看这个文件");
  });

  it("只有回答、还没有用户消息时也算「有消息」", () => {
    const sigs = conversationSignatures([{ id: "c1" }], { c1: [assistant("先说一句")] });
    expect(sigHasItems(sigs.c1)).toBe(true);
    expect(sigFirstUser(sigs.c1)).toBe("");
  });

  /**
   * 这条是这个模块存在的**全部理由**：流式增量每帧都在改 `items` 里的某一条，
   * 但投影必须一个字节都不变——否则侧栏照样每帧重渲染，等于没做。
   */
  it("流式追加正文不改签名", () => {
    const before = conversationSignatures([{ id: "c1" }], {
      c1: [user("问题"), assistant("答", "a1", true)],
    });
    const after = conversationSignatures([{ id: "c1" }], {
      c1: [user("问题"), assistant("答，又长了一点", "a1", true)],
    });
    expect(after).toEqual(before);
  });

  it("别的会话追加回答时，两条的签名都不变（标题只看首条用户消息）", () => {
    const items = { c1: [user("a")], c2: [user("b")] };
    const before = conversationSignatures([{ id: "c1" }, { id: "c2" }], items);
    const after = conversationSignatures([{ id: "c1" }, { id: "c2" }], {
      ...items,
      c2: [user("b"), assistant("新回答")],
    });
    expect(after).toEqual(before);
  });

  it("别的会话有了第一条用户消息时，只有那一条变", () => {
    const before = conversationSignatures([{ id: "c1" }, { id: "c2" }], { c1: [user("a")], c2: [] });
    const after = conversationSignatures([{ id: "c1" }, { id: "c2" }], {
      c1: [user("a")],
      c2: [user("新问题")],
    });
    expect(after.c1).toBe(before.c1);
    expect(after.c2).not.toBe(before.c2);
  });

  it("首条用户消息出现时签名才变（空对话 → 有了标题）", () => {
    const empty = conversationSignatures([{ id: "c1" }], { c1: [] });
    const filled = conversationSignatures([{ id: "c1" }], { c1: [user("第一句")] });
    expect(filled.c1).not.toBe(empty.c1);
    expect(sigItemCount(empty.c1)).toBe(0);
    expect(sigItemCount(filled.c1)).toBe(1);
  });

  /**
   * 用户正文里带分隔符（`\u0001`）时只按**第一个**切：切错的话后半段会把
   * 「有没有消息」那个标记也吞进标题里，标题会以一个看不见的控制字符开头。
   */
  it("正文里带分隔符也只按第一个切", () => {
    const sigs = conversationSignatures([{ id: "c1" }], { c1: [user("a\u0001b")] });
    expect(sigFirstUser(sigs.c1)).toBe("a\u0001b");
  });
});
