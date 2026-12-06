import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  /** 下一次 `DELETE /api/session` 抛什么（null = 成功）。 */
  failWith: null as null | unknown,
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string, init?: { method?: string }) => {
      if (init?.method === "DELETE" && path.startsWith("/api/session") && h.failWith) throw h.failWith;
      return { conversations: [], sessions: [] };
    }),
  };
});

const { useAppStore } = await import("./useAppStore");
const { ApiError } = await import("../lib/runtime");

describe("会话清理", () => {
  beforeEach(() => {
    h.failWith = null;
    useAppStore.setState({
      activeId: null,
      conversations: [],
      sessions: [],
      items: {},
      subagentItems: {},
      perms: {},
      states: {},
      inits: {},
      conns: {},
      usage: {},
      doneIds: {},
      error: null,
    });
  });

  it("删除对话后清掉按 id 存的所有桶（否则整份消息与审批会常驻内存）", async () => {
    useAppStore.setState({
      conversations: [{ id: "gone", cwd: "/w", title: "旧对话", messages: 3 }] as never,
      items: { gone: [{ id: "i1", seq: 1, ts: 1, kind: "user", text: "hi" }] } as never,
      subagentItems: { gone: { a1: [] } } as never,
      perms: { gone: [{ request_id: "p1" }] } as never,
      states: { gone: "busy" },
      inits: { gone: { commands: [] } } as never,
      conns: { gone: { state: "open" } } as never,
      usage: { gone: { inputTokens: 1 } } as never,
      doneIds: { gone: true },
    });

    await useAppStore.getState().deleteConversation("gone");

    const s = useAppStore.getState();
    expect(s.items.gone).toBeUndefined();
    expect(s.subagentItems.gone).toBeUndefined();
    expect(s.perms.gone).toBeUndefined();
    expect(s.states.gone).toBeUndefined();
    expect(s.inits.gone).toBeUndefined();
    expect(s.conns.gone).toBeUndefined();
    expect(s.usage.gone).toBeUndefined();
    expect(s.doneIds.gone).toBeUndefined();
  });

  it("结束会话后清空挂起审批并把状态标成 closed", async () => {
    useAppStore.setState({
      perms: { s1: [{ request_id: "p1" }] } as never,
      states: { s1: "busy" },
      conns: { s1: { state: "open" } } as never,
    });

    await useAppStore.getState().closeSession("s1");

    const s = useAppStore.getState();
    expect(s.perms.s1).toEqual([]);
    expect(s.states.s1).toBe("closed");
  });

  // 结束一个已经不存在的进程 = 它已经结束了。这条以前会把后端那句
  // `manager: 会话 … 不存在` 报成红条：`reclaim` 会点名从没起过进程的空壳，
  // 于是每点一次「新对话」都弹一次。
  it("进程本来就不在（404）不算失败，不报红条", async () => {
    h.failWith = new ApiError(404, "manager: 会话 ghost 不存在", {
      error: "manager: 会话 ghost 不存在",
    });

    await useAppStore.getState().closeSession("ghost");

    expect(useAppStore.getState().error).toBeNull();
    // 收尾照做：界面按「没在跑」对齐。
    expect(useAppStore.getState().states.ghost).toBe("closed");
  });

  it("真失败（500）照样报出来", async () => {
    h.failWith = new ApiError(500, "结束进程失败", { error: "结束进程失败" });

    await useAppStore.getState().closeSession("s2");

    expect(useAppStore.getState().error).toBe("结束进程失败");
  });
});

// 批量删除逐条串行走 `deleteConversation`，但**落点只算一次**：
// 逐条删时 `deleteConversation` 会在 activeId 被删掉时自己打开同工作区的下一条，
// 而那条可能也在这次名单里——于是它被打开又立刻删掉，界面上闪一下、还多起一个进程。
describe("批量删除", () => {
  it("先切走当前对话，再逐条删（落点不会选中同一批里的下一条）", async () => {
    // 真的 openConversation 会把 activeId 换过去，这里照做——否则「落点已经切走」
    // 这个前提不成立，后面每条 deleteConversation 都会再挑一次下一条。
    const openConversation = vi.fn(async (id: string) => {
      useAppStore.setState({ activeId: id });
      return true;
    });
    useAppStore.setState({
      activeId: "a",
      workspaces: [{ path: "/w", name: "w", last_used: "", exists: true }] as never,
      conversations: [
        { id: "a", cwd: "/w", title: "甲", messages: 1, archived: false, last_active: "2026-01-03T00:00:00Z" },
        { id: "b", cwd: "/w", title: "乙", messages: 1, archived: false, last_active: "2026-01-02T00:00:00Z" },
        { id: "c", cwd: "/w", title: "丙", messages: 1, archived: false, last_active: "2026-01-01T00:00:00Z" },
      ] as never,
      openConversation,
    });

    const done = await useAppStore.getState().deleteConversations(["a", "b"]);

    expect(done).toBe(2);
    // 落点先选好：只打开一次，而且选的是不在名单里的 c。
    expect(openConversation).toHaveBeenCalledTimes(1);
    expect(openConversation).toHaveBeenCalledWith("c");
    expect(useAppStore.getState().activeId).toBe("c");
  });

  it("名单里没有当前对话时不切走", async () => {
    const openConversation = vi.fn(async () => true);
    useAppStore.setState({
      activeId: "keep",
      conversations: [
        { id: "keep", cwd: "/w", title: "留着", messages: 1, archived: false, last_active: "2026-01-03T00:00:00Z" },
        { id: "x", cwd: "/w", title: "删掉", messages: 1, archived: false, last_active: "2026-01-02T00:00:00Z" },
      ] as never,
      openConversation,
    });

    await useAppStore.getState().deleteConversations(["x"]);

    expect(openConversation).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeId).toBe("keep");
  });

  it("整批只刷新一次列表（也意味着摘要缓存只整份回写一次）", async () => {
    const refreshConversations = vi.fn(async () => {});
    useAppStore.setState({
      activeId: null,
      conversations: [
        { id: "a", cwd: "/w", title: "甲", messages: 1, archived: false, last_active: "2026-01-03T00:00:00Z" },
        { id: "b", cwd: "/w", title: "乙", messages: 1, archived: false, last_active: "2026-01-02T00:00:00Z" },
        { id: "c", cwd: "/w", title: "丙", messages: 1, archived: false, last_active: "2026-01-01T00:00:00Z" },
      ] as never,
      refreshConversations,
    });

    await useAppStore.getState().deleteConversations(["a", "b"]);

    // 逐条刷新 = N 次 /api/conversations + N 次整份缓存回写，这里钉住只刷一次。
    expect(refreshConversations).toHaveBeenCalledTimes(1);
    // 循环期间靠本地摘行保持界面一致，不用等最后那次刷新。
    expect(useAppStore.getState().conversations.map((c) => c.id)).toEqual(["c"]);
  });

  it("空名单什么都不做（不会误删当前对话）", async () => {
    const openConversation = vi.fn(async () => true);
    useAppStore.setState({ activeId: "a", conversations: [{ id: "a", cwd: "/w", title: "甲", messages: 1 }] as never, openConversation });

    expect(await useAppStore.getState().deleteConversations([])).toBe(0);
    expect(openConversation).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeId).toBe("a");
  });
});
