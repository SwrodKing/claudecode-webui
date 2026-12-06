import { describe, expect, it } from "vitest";
import { waitingConversations, waitingNotice, waitingNoticeParts } from "./attention";
import type { ConversationInfo } from "../transport/types";

function conv(over: Partial<ConversationInfo> & { id: string }): ConversationInfo {
  return {
    cwd: "/w",
    title: "",
    created_at: "2026-01-01T00:00:00Z",
    last_active: "2026-01-01T00:00:00Z",
    messages: 1,
    archived: false,
    live: true,
    ...over,
  };
}

describe("waitingConversations", () => {
  it("排除当前打开的那条、归档的、以及没有挂起审批的", () => {
    const list = [
      conv({ id: "a", title: "A", last_active: "2026-01-03T00:00:00Z" }),
      conv({ id: "b", title: "B", last_active: "2026-01-02T00:00:00Z" }),
      conv({ id: "c", title: "C", archived: true }),
      conv({ id: "d", title: "D" }),
    ];
    const got = waitingConversations({
      conversations: list,
      activeId: "a",
      perms: { a: [{}] },
      attention: { b: 2, c: 1 },
    });
    expect(got).toEqual([{ id: "b", count: 2, title: "B" }]);
  });

  it("按最近活跃倒序，两个来源取较大值（本地卡片与后端推送短暂不一致时不藏起来）", () => {
    // 排序走 `conversationTime()` = `max(created_at, last_message_at)`，**不看
    // `last_active`**：这两条都有消息，所以给 `last_message_at`。
    const list = [
      conv({ id: "a", title: "A", last_message_at: "2026-01-02T00:00:00Z" }),
      conv({ id: "b", title: "B", last_message_at: "2026-01-03T00:00:00Z" }),
    ];
    const got = waitingConversations({
      conversations: list,
      activeId: null,
      perms: { a: [{}, {}], b: [{}] },
      attention: { a: 1, b: 3 },
    });
    expect(got.map((x) => [x.id, x.count])).toEqual([
      ["b", 3],
      ["a", 2],
    ]);
  });

  // 横幅上的名字要能和侧栏那一行对得上：有消息但转录里没有可命名的正文（只发了
  // 图片 / PDF）显示「未命名」；一条消息都没有的才是「新对话」。
  it("没有标题时按有没有消息回落「未命名 / 新对话」，不会给出一行空名字", () => {
    const got = waitingConversations({
      conversations: [conv({ id: "a", messages: 0 })],
      activeId: null,
      perms: { a: [{}] },
      attention: {},
      locale: "zh",
    });
    expect(got[0].title).toBe("新对话");

    const imagesOnly = waitingConversations({
      conversations: [conv({ id: "a", messages: 2 })],
      activeId: null,
      perms: { a: [{}] },
      attention: {},
      locale: "zh",
    });
    expect(imagesOnly[0].title).toBe("未命名");
  });
});

describe("waitingNotice", () => {
  it("一条时点名，多条只说数量和最近的那条", () => {
    expect(waitingNotice([], "zh")).toBe("");
    expect(waitingNotice([{ id: "a", count: 1, title: "A" }], "zh")).toBe("「A」等待确认");
    expect(waitingNotice([{ id: "a", count: 3, title: "A" }], "zh")).toBe("「A」有 3 条待确认");
    expect(
      waitingNotice(
        [
          { id: "b", count: 1, title: "B" },
          { id: "a", count: 1, title: "A" },
        ],
        "zh",
      ),
    ).toBe("2 个对话待确认 · 「B」");
  });

  it("英文同样点名", () => {
    expect(waitingNotice([{ id: "a", count: 1, title: "A" }], "en")).toBe('"A" is waiting');
  });
});

describe("waitingNoticeParts", () => {
  it("标题单独一段，固定文案在前后两段（横幅只让标题截断）", () => {
    expect(waitingNoticeParts([], "zh")).toBeNull();
    expect(waitingNoticeParts([{ id: "a", count: 1, title: "很长很长的一段标题" }], "zh")).toEqual({
      lead: "「",
      title: "很长很长的一段标题",
      trail: "」等待确认",
    });
    expect(waitingNoticeParts([{ id: "a", count: 2, title: "A" }], "zh")).toEqual({
      lead: "「",
      title: "A",
      trail: "」有 2 条待确认",
    });
    expect(
      waitingNoticeParts(
        [
          { id: "b", count: 1, title: "B" },
          { id: "a", count: 1, title: "A" },
        ],
        "zh",
      ),
    ).toEqual({ lead: "2 个对话待确认 · 「", title: "B", trail: "」" });
  });
});
