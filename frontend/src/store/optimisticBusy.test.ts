import { beforeEach, describe, expect, it, vi } from "vitest";

// 发出 prompt 后立刻乐观标 busy：后端要等拍完轮初基线、写进 stdin 才推
// `session.state=busy`。那之前 `states[id]` 还停在 ready，新插入的用户消息会被
// `turnSpans` 判成「已结束」，轮末改动卡立刻去问 `/api/session/turn-changes`，
// 把轮初的空结果冻结成这一轮的最终结果——整轮结束后的卡片因此闪现一下又消失。
vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return { ...actual, apiFetch: vi.fn(async () => ({})) };
});

const { useAppStore, __putClientForTest } = await import("./useAppStore");

const conv = { id: "c1", cwd: "/w", title: "旧对话", messages: 2 };

function seed() {
  const sent: unknown[] = [];
  __putClientForTest("c1", {
    id: "c1",
    ready: true,
    alive: true,
    status: "open",
    send: (frame: unknown) => {
      sent.push(frame);
      return true;
    },
    close: () => undefined,
  });
  useAppStore.setState({
    activeId: "c1",
    conversations: [conv] as never,
    sessions: [{ id: "c1", cwd: "/w", state: "ready" }] as never,
    items: {},
    states: { c1: "ready" },
    error: null,
  } as never);
  return sent;
}

describe("sendPrompt 的乐观 busy", () => {
  let sent: unknown[] = [];
  beforeEach(() => {
    sent = seed();
  });

  it("帧发出去、气泡插入的同时就把 states 标成 busy（新轮不会先被当成已结束）", async () => {
    const ok = await useAppStore.getState().sendPrompt("改完再提交");
    expect(ok).toBe(true);
    expect(sent).toHaveLength(1);
    const st = useAppStore.getState();
    expect(st.items.c1?.map((it) => it.kind)).toEqual(["user"]);
    expect(st.states.c1).toBe("busy");
  });

  it("后端推回 ready 之后状态照常恢复（乐观值不会卡住）", async () => {
    await useAppStore.getState().sendPrompt("你好");
    useAppStore.getState().applyEvent("c1", { kind: "session.state", data: { state: "ready" } } as never);
    expect(useAppStore.getState().states.c1).toBe("ready");
  });
});
