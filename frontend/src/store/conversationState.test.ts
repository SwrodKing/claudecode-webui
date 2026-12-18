// 系统通道的 `conversation.state`：别的设备上一轮开始了 / 结束了，本机侧栏那一行
// 要跟着转圈或收掉，不必刷新页面。
//
// 回归的是这条报障：`conversations.changed` 只在「新建 / 回合结束 / 进程起落 /
// 改名归档」时推，所以**第二轮及以后**的回合开始时，没打开这条对话的设备一条通知
// 都收不到——侧栏停在 `ready`，转圈永远不出现。对齐 DSH 的 `api-session/status`。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationInfo } from "../transport/types";

/** 列表请求的假回包；`gate` 不 resolve 就等于「请求还在路上」。 */
let listReply: ConversationInfo[] = [];
let gate: Promise<void> | null = null;

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string) => {
      if (url === "/api/conversations") {
        if (gate) await gate;
        return { conversations: listReply };
      }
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
    last_active: "2026-01-01T00:00:00Z",
    messages: 1,
    archived: false,
    live: true,
    state: "ready",
    ...extra,
  };
}

describe("conversation.state", () => {
  beforeEach(() => {
    gate = null;
    listReply = [];
    useAppStore.setState({
      conversations: [conv("a"), conv("b")],
      states: {},
      sessions: [],
      items: {},
      conns: {},
      error: null,
    });
  });

  it("只改那一行的 live/state，别的对话不受影响", () => {
    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "a", live: true, state: "busy" },
    });
    const list = useAppStore.getState().conversations;
    expect(list.find((c) => c.id === "a")).toMatchObject({ live: true, state: "busy" });
    expect(list.find((c) => c.id === "b")).toMatchObject({ live: true, state: "ready" });
  });

  it("同时写 states：打开着的对话也据此显示「在跑」", () => {
    // MessageList / TracePanel 的「这一轮在不在跑」读的是 states[sid]，
    // 只改列表那一行的话打开着的对话仍然不知道它在跑。
    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "a", live: true, state: "busy" },
    });
    expect(useAppStore.getState().states.a).toBe("busy");
  });

  it("closed 让那一行变灰", () => {
    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "a", live: false, state: "closed" },
    });
    expect(useAppStore.getState().conversations.find((c) => c.id === "a")).toMatchObject({
      live: false,
      state: "closed",
    });
  });

  it("缺 id 或 state 的帧直接丢掉", () => {
    const before = useAppStore.getState().conversations;
    useAppStore.getState().applyEvent("", { kind: "conversation.state", data: { state: "busy" } });
    useAppStore.getState().applyEvent("", { kind: "conversation.state", data: { id: "a" } });
    expect(useAppStore.getState().conversations).toBe(before);
  });

  it("请求发出之后才到的推送比列表快照新，不能被盖回 ready", async () => {
    // 这条是「转圈闪一下就不见」的根因：列表接口在发出那一刻就算好了 live/state，
    // 而它在 NAS 上要重扫全部转录、慢到一两秒。
    listReply = [conv("a", { state: "ready" })];
    let release = () => {};
    gate = new Promise<void>((r) => {
      release = r;
    });
    const pendingRefresh = useAppStore.getState().refreshConversations();
    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "a", live: true, state: "busy" },
    });
    release();
    await pendingRefresh;
    expect(useAppStore.getState().conversations.find((c) => c.id === "a")).toMatchObject({
      state: "busy",
    });
  });
});

describe("conversation.activity", () => {
  beforeEach(() => {
    gate = null;
    listReply = [];
    useAppStore.setState({
      conversations: [
        conv("a", { last_message_at: "2026-01-02T00:00:00Z" }),
        conv("b", { last_message_at: "2026-01-01T00:00:00Z" }),
      ],
      states: {},
      sessions: [],
      items: {},
      conns: {},
      error: null,
    });
  });

  // 别的设备 / IM 机器人 / 定时任务往已有对话里发消息：侧栏那一行的时间要立刻
  // 推进（分组按它重排，折叠在「展开其余」里也会跳到顶部），不必等本轮结束。
  it("只改那一行的 last_message_at，别的对话不受影响", () => {
    useAppStore.getState().applyEvent("", {
      kind: "conversation.activity",
      data: { id: "b", last_message_at: "2026-01-03T00:00:00Z" },
    });
    const list = useAppStore.getState().conversations;
    expect(list.find((c) => c.id === "b")?.last_message_at).toBe("2026-01-03T00:00:00Z");
    expect(list.find((c) => c.id === "a")?.last_message_at).toBe("2026-01-02T00:00:00Z");
  });

  it("缺 id 或时间、以及比本机更旧的时间都不动列表（不把本机乐观时间往回拨）", () => {
    const before = useAppStore.getState().conversations;
    useAppStore.getState().applyEvent("", {
      kind: "conversation.activity",
      data: { last_message_at: "2026-01-03T00:00:00Z" },
    });
    useAppStore.getState().applyEvent("", { kind: "conversation.activity", data: { id: "b" } });
    useAppStore.getState().applyEvent("", {
      kind: "conversation.activity",
      data: { id: "a", last_message_at: "2026-01-01T00:00:00Z" },
    });
    expect(useAppStore.getState().conversations).toBe(before);
  });

  it("请求发出之后才到的推送不能被列表快照盖回旧时间", async () => {
    // 与 `conversation.state` / `conversation.agents` 同一个坑：列表快照在发出那一刻
    // 就算好了，回来时会把刚推进的时间盖回旧值——侧栏那一行跳上去又掉回去。
    listReply = [conv("a", { last_message_at: "2026-01-02T00:00:00Z" })];
    let release = () => {};
    gate = new Promise<void>((r) => {
      release = r;
    });
    const pendingRefresh = useAppStore.getState().refreshConversations();
    useAppStore.getState().applyEvent("", {
      kind: "conversation.activity",
      data: { id: "a", last_message_at: "2026-01-03T00:00:00Z" },
    });
    release();
    await pendingRefresh;
    expect(useAppStore.getState().conversations.find((c) => c.id === "a")?.last_message_at).toBe(
      "2026-01-03T00:00:00Z",
    );
  });
});

describe("conversation.agents", () => {
  beforeEach(() => {
    gate = null;
    listReply = [];
    useAppStore.setState({
      conversations: [conv("a"), conv("b")],
      states: { a: "ready", b: "ready" },
      sessions: [],
      items: {},
      conns: {},
      error: null,
    });
  });

  // 用户报的「主对话已停止，子代理还在跑，左边的转圈没有出现」：主任务收尾之后
  // `state` 是 ready，只有这件事能说明「还有活在跑」。
  it("只改那一行的 agents/jobs，别的对话不受影响", () => {
    useAppStore.getState().applyEvent("", {
      kind: "conversation.agents",
      data: { id: "a", agents: 2, jobs: 0 },
    });
    const list = useAppStore.getState().conversations;
    expect(list.find((c) => c.id === "a")).toMatchObject({ agents: 2, jobs: 0 });
    expect(list.find((c) => c.id === "b")?.agents ?? 0).toBe(0);
    // 状态没被动过：这条只回答「还有几个后台活在跑」，不是状态机。
    expect(useAppStore.getState().states.a).toBe("ready");
  });

  it("缺 id 的帧直接丢掉；缺计数按 0 算（「都跑完了」）", () => {
    const before = useAppStore.getState().conversations;
    useAppStore.getState().applyEvent("", { kind: "conversation.agents", data: { agents: 1 } });
    expect(useAppStore.getState().conversations).toBe(before);

    useAppStore.getState().applyEvent("", {
      kind: "conversation.agents",
      data: { id: "a", agents: 1 },
    });
    useAppStore.getState().applyEvent("", { kind: "conversation.agents", data: { id: "a" } });
    expect(useAppStore.getState().conversations.find((c) => c.id === "a")).toMatchObject({
      agents: 0,
      jobs: 0,
    });
  });

  it("请求发出之后才到的推送不能被列表快照盖回 0", async () => {
    // 与 `conversation.state` 同一个坑：列表在发出那一刻就算好了，回来时会把刚点上的
    // 转圈抹掉——那一行于是显示「空闲」，而子代理还在干活。
    listReply = [conv("a", { agents: 0 })];
    let release = () => {};
    gate = new Promise<void>((r) => {
      release = r;
    });
    const pendingRefresh = useAppStore.getState().refreshConversations();
    useAppStore.getState().applyEvent("", {
      kind: "conversation.agents",
      data: { id: "a", agents: 1, jobs: 0 },
    });
    release();
    await pendingRefresh;
    expect(useAppStore.getState().conversations.find((c) => c.id === "a")).toMatchObject({ agents: 1 });
  });
});
