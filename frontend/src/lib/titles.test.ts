import { describe, expect, it } from "vitest";
import { conversationSignatures, contentItemCount, hasConversationContent, sigFirstUser, sigHasItems, sigItemCount } from "./titles";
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

describe("只有运行时提示不算「有内容」", () => {
  /**
   * 「新对话会堆积」的根因（用户截图）：空对话上出现过一条 `error` 之后，
   * 按「items 非空即有内容」算的话它不再是空对话——`isNewChat` 判 false、
   * 「新对话」复用不到它，于是每点一次就多堆一条同名空壳。
   */
  it("只有一条 error 的会话仍算空对话", () => {
    const items = {
      c1: [{ id: "e1", seq: 0, ts: 1, kind: "error", text: "保存权限档位失败: conversation: 对话不存在" } as Item],
    };
    const sigs = conversationSignatures([{ id: "c1" }], items);
    expect(sigHasItems(sigs.c1)).toBe(false);
    expect(sigItemCount(sigs.c1)).toBe(0);
    expect(hasConversationContent(items.c1)).toBe(false);
    expect(contentItemCount(items.c1)).toBe(0);
  });

  it("error 之后真发了一句话就又算有内容", () => {
    const items = {
      c1: [
        { id: "e1", seq: 0, ts: 1, kind: "error", text: "连接已断开" } as Item,
        user("你好", "u1"),
      ],
    };
    const sigs = conversationSignatures([{ id: "c1" }], items);
    expect(sigItemCount(sigs.c1)).toBe(1);
    expect(sigFirstUser(sigs.c1)).toBe("你好");
    expect(contentItemCount(items.c1)).toBe(1);
  });

  it("只有系统提示同样不算有内容", () => {
    const items = {
      c1: [
        { id: "s1", seq: 0, ts: 1, kind: "system", text: "上下文已手动压缩" } as Item,
        { id: "e1", seq: 1, ts: 2, kind: "error", text: "连接已断开" } as Item,
      ],
    };
    expect(hasConversationContent(items.c1)).toBe(false);
    expect(contentItemCount(items.c1)).toBe(0);
  });

  // 唤醒条虽然是 CLI 注入的，但它意味着这一轮确实跑起来了，不能当提示丢掉。
  it("wake / interrupt 这类仍然算有内容", () => {
    const wake = { id: "w1", seq: 0, ts: 1, kind: "wake", text: "" } as Item;
    const interrupt = { id: "i1", seq: 0, ts: 1, kind: "interrupt", reason: "user" } as Item;
    expect(hasConversationContent([wake])).toBe(true);
    expect(hasConversationContent([interrupt])).toBe(true);
  });

  it("没有 items 照样算空对话", () => {
    expect(hasConversationContent(undefined)).toBe(false);
    expect(contentItemCount([])).toBe(0);
  });
});
