import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handBackTerminal, listTerminals, TerminalConnection, type TerminalStatusDetail } from "./terminal";

/** 记录所有 onStatus 回调与屏幕重置次数。 */
function recorder() {
  const seen: TerminalStatusDetail[] = [];
  let resets = 0;
  const output: string[] = [];
  return {
    seen,
    output,
    get resets() {
      return resets;
    },
    onStatus: (d: TerminalStatusDetail) => {
      seen.push(d);
    },
    onOutput: (data: string) => {
      output.push(data);
    },
    onReset: () => {
      resets += 1;
    },
  };
}

interface FakeSocket {
  url: string;
  binaryType: string;
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  sent: string[];
  closed: boolean;
  send(data: string): void;
  close(): void;
  open(): void;
  message(data: unknown): void;
  drop(): void;
}

describe("TerminalConnection", () => {
  const opened: FakeSocket[] = [];
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    opened.length = 0;
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    class WS implements FakeSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      binaryType = "";
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];
      closed = false;
      constructor(public url: string) {
        opened.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
      open() {
        this.readyState = 1;
        this.onopen?.();
      }
      message(data: unknown) {
        this.onmessage?.({ data });
      }
      drop() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", WS as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

  it("名额已满时不开 WebSocket，也不创建终端", async () => {
    fetchMock.mockImplementation(async () => json({ used: 32, limit: 32, full: true }));
    const rec = recorder();
    const conn = new TerminalConnection("/w", 80, 24, "t", rec);
    conn.connect();
    await vi.waitFor(() => expect(rec.seen.some((d) => d.phase === "error")).toBe(true));
    const err = rec.seen.find((d) => d.phase === "error");
    expect(err?.message).toContain("32");
    expect(opened).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("创建终端后按 id 附着，并处理 ready / snapshot / state / 输入", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/terminal/slots")) return json({ used: 0, limit: 32, full: false });
      if (url.endsWith("/api/terminals") && init?.method === "POST") {
        return json({ id: "t-created", cwd: "/w", shell: "/bin/bash", pid: 9, cols: 100, rows: 30, state: "running" });
      }
      throw new Error("unexpected fetch " + url);
    });
    const rec = recorder();
    const ids: string[] = [];
    const conn = new TerminalConnection("/w", 80, 24, "tok", rec, {
      conversationId: "conv-1",
      title: "bash 2",
      onTerminalId: (id) => ids.push(id),
    });
    conn.connect();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(ids).toEqual(["t-created"]);
    expect(opened[0].url).toContain("/ws/terminal?id=t-created");
    expect(opened[0].url).toContain("token=tok");
    // 创建请求带上对话归属与标签名（服务端标题与标签一致）。
    const createCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/api/terminals"));
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({
      cwd: "/w",
      conversation: "conv-1",
      title: "bash 2",
    });

    opened[0].open();
    opened[0].message(
      JSON.stringify({
        type: "ready",
        id: "t-created",
        cwd: "/w",
        shell: "/bin/bash",
        pid: 9,
        cols: 100,
        rows: 30,
        state: "running",
        writable: true,
      }),
    );
    expect(rec.seen.at(-1)).toMatchObject({
      phase: "open",
      writable: true,
      shell: "/bin/bash",
      terminalId: "t-created",
      origin: "",
      control: "",
      sandboxMode: "",
      agentReleased: false,
    });

    opened[0].message(JSON.stringify({ type: "snapshot" }));
    expect(rec.resets).toBe(1);
    opened[0].message(new Uint8Array([104, 105]).buffer);
    expect(rec.output.join("")).toBe("hi");

    conn.sendInput("pwd\r");
    expect(opened[0].sent.at(-1)).toBe(JSON.stringify({ type: "input", data: "pwd\r" }));
    conn.sendInput("x", true);
    expect(opened[0].sent.at(-1)).toBe(JSON.stringify({ type: "input", data: "x", typed: true }));
    conn.takeover();
    expect(opened[0].sent.at(-1)).toBe(JSON.stringify({ type: "takeover" }));

    // 变成只读：输入被丢弃，resize 也不再上报。
    opened[0].message(JSON.stringify({ type: "state", writable: false, cols: 100, rows: 30, state: "running" }));
    expect(rec.seen.at(-1)).toMatchObject({ phase: "open", writable: false });
    const before = opened[0].sent.length;
    conn.sendInput("x");
    conn.resize(120, 40);
    expect(opened[0].sent).toHaveLength(before);
  });

  it("已有 terminalId 时直接附着，不创建新终端", async () => {
    const rec = recorder();
    const conn = new TerminalConnection("/w", 80, 24, "t", rec, { terminalId: "t-existing" });
    conn.connect();
    expect(opened).toHaveLength(1);
    expect(opened[0].url).toContain("id=t-existing");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("服务端报 missing 时进入 missing 阶段并关闭连接", async () => {
    const rec = recorder();
    const conn = new TerminalConnection("/w", 80, 24, "t", rec, { terminalId: "t-gone" });
    conn.connect();
    opened[0].open();
    opened[0].message(JSON.stringify({ type: "error", reason: "missing", message: "此终端已不存在" }));
    expect(rec.seen.at(-1)).toMatchObject({ phase: "missing", message: "此终端已不存在" });
    expect(opened[0].closed).toBe(true);
  });

  it("收到 exit 后标记 exited 并停止重连", async () => {
    const rec = recorder();
    const conn = new TerminalConnection("/w", 80, 24, "t", rec, { terminalId: "t-1" });
    conn.connect();
    opened[0].open();
    opened[0].message(JSON.stringify({ type: "exit", code: 3 }));
    expect(rec.seen.at(-1)).toMatchObject({ phase: "exited", code: 3 });
    opened[0].drop();
    expect(rec.seen.some((d) => d.phase === "reconnecting")).toBe(false);
    expect(opened).toHaveLength(1);
    void conn;
  });

  it("意外断线后进入 reconnecting 并按退避重连同一个终端", async () => {
    vi.useFakeTimers();
    const rec = recorder();
    const conn = new TerminalConnection("/w", 80, 24, "t", rec, { terminalId: "t-1" });
    conn.connect();
    expect(opened).toHaveLength(1);
    opened[0].open();
    opened[0].message(JSON.stringify({ type: "ready", id: "t-1", cwd: "/w", shell: "bash", state: "running", writable: true }));
    opened[0].drop();
    expect(rec.seen.some((d) => d.phase === "reconnecting")).toBe(true);
    vi.advanceTimersByTime(600);
    expect(opened).toHaveLength(2);
    expect(opened[1].url).toContain("id=t-1");
    conn.close();
  });
});

describe("handBackTerminal", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("把 confirmed 发到 handback 接口并返回 outcome", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(JSON.stringify({ outcome: "needs-confirmation" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const outcome = await handBackTerminal("t-1", false);
    expect(outcome).toBe("needs-confirmation");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/terminals/t-1/handback");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ confirmed: false });
  });
});

describe("listTerminals", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("按对话查询服务端保留的终端", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(JSON.stringify([{ id: "t-1", cwd: "/w", shell: "/bin/bash", pid: 1, state: "running" }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const list = await listTerminals({ conversation: "conv-1" });
    expect(list).toHaveLength(1);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain("/api/terminals?conversation=conv-1");
  });
});
