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
