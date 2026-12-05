// 被 `/clear` 取代的旧历史：侧栏那份列表里没有它，历史记录页那份里有。
//
// 实测来历：误触一次 `/clear` 之后，后端给旧 id 打了 `superseded_by` 墓碑，
// 旧转录完完整整躺在磁盘上，可侧栏与历史页都把入口挡掉了——用户看到的只有
// 「对话没了」。所以列表接口加了 `include_superseded`，store 把回包按标记拆两路。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationInfo } from "../transport/types";

/** 每次列表请求的 URL 都记下来：断言「侧栏那一份不许带 include_superseded」。 */
const asked: string[] = [];
let reply: ConversationInfo[] = [];

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string) => {
      asked.push(url);
      // 后端行为照抄：不带参数时**服务端**就不回被取代的那些（前端不在渲染层
      // 再过滤一遍——同一个规则写两处必然漂移）。
      if (url === "/api/conversations") {
        return { conversations: reply.filter((c) => !c.superseded_by) };
      }
      if (url === "/api/conversations?include_superseded=1") return { conversations: reply };
      return { ok: true };
    }),
  };
});

const { useAppStore } = await import("./useAppStore");

function conv(id: string, extra: Partial<ConversationInfo> = {}): ConversationInfo {
  return {
    id,
    cwd: "/w",
    title: id,
    created_at: "2026-01-01T00:00:00Z",
    last_active: "2026-01-02T00:00:00Z",
    messages: 3,
    archived: false,
    live: false,
    ...extra,
  };
}

describe("refreshConversations 的两种视图", () => {
  beforeEach(() => {
    asked.length = 0;
    reply = [conv("new"), conv("old", { superseded_by: "new" })];
    useAppStore.setState({ conversations: [], supersededConversations: [], attention: {} });
  });

  // 侧栏不是「顺手也带上」：清空前那条仍在磁盘上、标题也还在，混进侧栏就是
  // 两条同名对话并列（这正是当初加墓碑要挡的画面）。
  it("侧栏那份不带被取代的旧历史，也不带查询参数", async () => {
    await useAppStore.getState().refreshConversations(false);
    expect(asked).toEqual(["/api/conversations"]);
    expect(useAppStore.getState().conversations.map((c) => c.id)).toEqual(["new"]);
    // 没要过就不留残值：上一次历史页留下的旧条目不能凭这份回包活下来。
    expect(useAppStore.getState().supersededConversations).toEqual([]);
  });

  // 历史记录页要它：只有这一个入口能翻回清空前的转录。
  it("历史页那份带 include_superseded，并把旧历史单独收进 supersededConversations", async () => {
    await useAppStore.getState().refreshConversations(true);
    expect(asked).toEqual(["/api/conversations?include_superseded=1"]);
    // 两份是**分开存**的：侧栏读 conversations 的地方不该被迫各写一遍过滤。
    expect(useAppStore.getState().conversations.map((c) => c.id)).toEqual(["new"]);
    expect(useAppStore.getState().supersededConversations.map((c) => c.id)).toEqual(["old"]);
    expect(useAppStore.getState().supersededConversations[0].superseded_by).toBe("new");
  });

  // 先开历史页（两条都在）再关掉：历史页卸载时显式传 false 切回侧栏视图，
  // 旧条目必须从 store 里消失——否则侧栏的分组/搜索还会拿它当一条正常对话用。
  it("历史页卸载后切回侧栏视图，旧条目从 store 里清掉", async () => {
    await useAppStore.getState().refreshConversations(true);
    expect(useAppStore.getState().supersededConversations).toHaveLength(1);

    await useAppStore.getState().refreshConversations(false);
    expect(asked.at(-1)).toBe("/api/conversations");
    expect(useAppStore.getState().supersededConversations).toEqual([]);
  });

  // 用户在历史页上时来一条 `conversations.changed` 推送 / WS 重连（都**无参**调用）：
  // 不能因为「没传参数」就按侧栏视图去拉，把那几行从他眼皮底下抹掉。
  it("历史页开着时，无参的推送刷新仍按历史视图拉", async () => {
    await useAppStore.getState().refreshConversations(true);
    asked.length = 0;

    await useAppStore.getState().refreshConversations();

    expect(asked).toEqual(["/api/conversations?include_superseded=1"]);
    expect(useAppStore.getState().supersededConversations.map((c) => c.id)).toEqual(["old"]);
  });
});
