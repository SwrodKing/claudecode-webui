// 「连接尚未就绪，请再发送一次重试」——重发一次到底会不会成功？
//
// 实测的失败形态：ccweb 重启 / 网关抖动让一条会话的 WS 在 4 秒预算内连不上，
// 客户端进入 `failed` 并停下（这是有意的，见 transport/client.ts 文件头）。但
// `clients` 这张表里**那条死客户端不会被摘掉**。
//
// 于是 `sendPrompt` 走进两个错判：
//   ① `if (!clients.get(id))` 看到表里有对象，以为「进程在跑」，跳过 `startSession`；
//   ② `waitForOpen` 看到 `status === "failed"`，立刻返回 false。
// 界面提示「请再发送一次重试」——可再发一次走的是**同一条路、同一个死对象**，
// 永远发不出去，只有整页刷新（重新建表）才能恢复。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const conv = { id: "c1", cwd: "/w", title: "旧对话", messages: 2 };

const h = vi.hoisted(() => ({
  calls: [] as string[],
  opened: [] as FakeWS[],
  mode: "fail" as "ok" | "fail",
  sessionAlive: true,
  spawnOk: true,
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string, init?: { method?: string }) => {
      h.calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path.startsWith("/api/history/transcript")) {
        const err = new Error("not found") as Error & { status?: number };
        err.status = 404;
        throw err;
      }
      if (path.startsWith("/api/conversations")) return { conversations: [conv] };
      if (path.startsWith("/api/sessions")) {
        return { sessions: h.sessionAlive ? [{ id: "c1", cwd: "/w", state: "ready" }] : [] };
      }
      if (path === "/api/session" && init?.method === "POST") {
        if (!h.spawnOk) {
          const err = new Error("起不来") as Error & { status?: number };
          err.status = 409;
          throw err;
        }
        // 起进程成功之后这条会话当然就出现在存活列表里——否则模拟的是
        // 「刚起好就又被回收」，`refreshSessions` 会立刻把它断开。
        h.sessionAlive = true;
        return { id: "c1", cwd: "/w", state: "ready" };
      }
      return {};
    }),
  };
});

/** 贴近真实 WebSocket 的替身：带 RFC 6455 静态常量（缺了会让「未连上」被判成「已就绪」）。 */
class FakeWS {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  binaryType = "";
  readyState = FakeWS.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) {
    h.opened.push(this);
    setTimeout(() => {
      if (h.mode === "ok") {
        this.readyState = FakeWS.OPEN;
        this.onopen?.();
        return;
      }
      this.readyState = FakeWS.CLOSED;
      this.onclose?.({ code: 1006 });
    }, 0);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeWS.CLOSED;
  }
}

const { useAppStore, __resetSyncState } = await import("./useAppStore");

function seed() {
  __resetSyncState();
  h.calls.length = 0;
  h.opened.length = 0;
  h.mode = "fail";
  h.sessionAlive = true;
  h.spawnOk = true;
  vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  useAppStore.setState({
    activeId: "c1",
    conversations: [conv] as never,
    workspaces: [],
    sessions: [{ id: "c1", cwd: "/w", state: "ready" }] as never,
    items: { c1: [{ id: "i1", kind: "user", text: "旧问题", ts: 0 }] } as never,
    blocked: {},
    error: null,
    starting: false,
  } as never);
}

/** 发送并推进假时钟（`waitForOpen` 用的是 window.setTimeout）。 */
async function sendAndDrain(text: string, ms = 8_000): Promise<boolean> {
  const sending = useAppStore.getState().sendPrompt(text);
  await vi.advanceTimersByTimeAsync(ms);
  return sending;
}

describe("自动重连用尽之后，重发消息必须能自愈", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    seed();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("死客户端不会被当成「进程在跑」：重发时重建连接并真的把消息发出去", async () => {
    // ① 第一次连接：网络抖动，4 秒内连不上（首次 + 3 次重试），客户端进入 failed。
    useAppStore.getState().connect("c1");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(h.opened.length).toBe(4);
    expect(useAppStore.getState().conns.c1?.state).toBe("failed");

    // ② 网络恢复（后端说这条会话仍活着），用户按提示「再发送一次」。
    h.mode = "ok";
    const sent = await sendAndDrain("接着聊");

    // 死客户端必须被换掉，并且消息真的写进新连接。
    expect(h.opened.length).toBe(5);
    expect(sent).toBe(true);
    expect(useAppStore.getState().error).toBeNull();
    expect(h.opened[4].sent.some((s) => s.includes("接着聊"))).toBe(true);
  });

  it("死客户端也不该让「起进程」被跳过：后端已回收时重发要重新 POST /api/session", async () => {
    useAppStore.getState().connect("c1");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(useAppStore.getState().conns.c1?.state).toBe("failed");

    // 进程在断线期间被空闲回收：列表里没有它了，必须重新拉起。
    h.sessionAlive = false;
    useAppStore.setState({ sessions: [] } as never);
    h.mode = "ok";
    const sent = await sendAndDrain("还在吗");

    expect(h.calls).toContain("POST /api/session");
    expect(sent).toBe(true);
  });

  it("真的连不上时如实报错，且重发不会再假装「再发一次就好」", async () => {
    useAppStore.getState().connect("c1");
    await vi.advanceTimersByTimeAsync(6_000);

    // 网络依旧不通、进程也起不来：这一句必须失败，理由落进 error。
    h.sessionAlive = false;
    h.spawnOk = false;
    useAppStore.setState({ sessions: [] } as never);
    const sent = await sendAndDrain("再试一次");

    expect(sent).toBe(false);
    expect(useAppStore.getState().error).toBeTruthy();
    expect(useAppStore.getState().error).not.toContain("请再发送一次重试");
  });
});
