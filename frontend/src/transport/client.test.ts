import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeClient, reconnectDelay, SESSION_RETRY, SYSTEM_RETRY, type ConnStatus } from "./client";

describe("reconnectDelay", () => {
  // 线性退避：500ms × 第几次，夹在上限里。会话通道只有 3 次、合计不到 4 秒——
  // 真连不上（服务没起来 / 断网）多等 30 秒也不会变好，把结论交给用户更实在。
  it("线性增长并夹在策略上限内", () => {
    for (const attempt of [1, 2, 3, 10]) {
      const delay = reconnectDelay(attempt);
      expect(delay).toBeGreaterThanOrEqual(500);
      expect(delay).toBeLessThanOrEqual(SESSION_RETRY.maxDelayMs + 150);
    }
    expect(reconnectDelay(2)).toBeGreaterThan(reconnectDelay(1) - 300);
    expect(reconnectDelay(3)).toBeGreaterThan(reconnectDelay(2) - 300);
  });

  it("系统通道的退避放到 10 秒一次", () => {
    expect(reconnectDelay(30, SYSTEM_RETRY.maxDelayMs)).toBeGreaterThan(9_000);
  });

  it("会话通道最多自动重连 3 次", () => {
    expect(SESSION_RETRY.maxAttempts).toBe(3);
  });
});

/**
 * 自动重连用尽之后必须**停下**（`failed`），不能一直退避重试。
 *
 * 界面按这个状态决定：`failed` 出红条 + 重连按钮，`connecting` / `reconnecting`
 * 一条横幅都不画。客户端要是永远不给 `failed`，红条就永远不出现，用户看到的是
 * 一行永远在转的「正在重连…」和一个按不动的发送键。
 */
describe("ClaudeClient 自动重连的次数上限", () => {
  /** 每次 `new WebSocket` 都记一笔；`mode` 控制建连结果。 */
  const opened: FakeWS[] = [];
  let mode: "ok" | "fail" = "fail";

  class FakeWS {
    binaryType = "";
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((e: { code: number }) => void) | null = null;
    constructor(public url: string) {
      opened.push(this);
      setTimeout(() => {
        if (mode === "ok") {
          this.readyState = 1;
          this.onopen?.();
          return;
        }
        this.readyState = 3;
        this.onclose?.({ code: 1006 });
      }, 0);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    opened.length = 0;
    mode = "fail";
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function makeClient(seen: ConnStatus[]) {
    return new ClaudeClient("s1", "t", {
      onEvent: () => {},
      onStatus: (status) => seen.push(status),
    });
  }

  it("重试 3 次后停下并报 failed，不再继续连", async () => {
    const seen: ConnStatus[] = [];
    const client = makeClient(seen);
    client.connect();
    // 首次连接 + 3 次重试 = 4 条连接；0.5 + 1 + 1.5 秒（含抖动）足够走完。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opened).toHaveLength(1 + SESSION_RETRY.maxAttempts);
    expect(seen).toContain("reconnecting");
    expect(seen[seen.length - 1]).toBe("failed");

    // 用尽之后必须安静下来：再等半分钟也不能再发一条连接。
    await vi.advanceTimersByTimeAsync(30_000);
    expect(opened).toHaveLength(1 + SESSION_RETRY.maxAttempts);
    expect(seen[seen.length - 1]).toBe("failed");
  });

  it("用户点重连（retryNow）之后重新给满一轮预算", async () => {
    const seen: ConnStatus[] = [];
    const client = makeClient(seen);
    client.connect();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen[seen.length - 1]).toBe("failed");

    client.retryNow();
    expect(seen[seen.length - 1]).toBe("connecting");
    await vi.advanceTimersByTimeAsync(5_000);
    // 第二轮照样走满 3 次重试，而不是「用尽一次就永远不再试」。
    expect(opened).toHaveLength(2 * (1 + SESSION_RETRY.maxAttempts));
    expect(seen.filter((s) => s === "failed")).toHaveLength(2);
  });

  it("当前台切回来 / 网络恢复也会重开一轮 —— 但不能把上限偷偷续上", async () => {
    // 这条守的是反向的错法：`retryNow` 若在**没放弃**时也清零，浏览器每切一次前台
    // （`visibilitychange` 会调它）就把「最多 3 次」续上一次，上限形同虚设。
    const seen: ConnStatus[] = [];
    const client = makeClient(seen);
    client.connect();
    // 第一次重试的等待里插一次 retryNow（等价于用户在 0.6 秒时切回前台）。
    await vi.advanceTimersByTimeAsync(600);
    client.retryNow();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen[seen.length - 1]).toBe("failed");
    // 放弃之后不再自己连：总数受 retryNow 那一次多开的一条影响，但必须有限。
    expect(opened.length).toBeLessThanOrEqual(2 + SESSION_RETRY.maxAttempts);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(opened.length).toBeLessThanOrEqual(2 + SESSION_RETRY.maxAttempts);
  });

  it("连上之后次数清零：下一次断开又是一整套", async () => {
    const seen: ConnStatus[] = [];
    mode = "ok";
    const client = makeClient(seen);
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen[seen.length - 1]).toBe("open");

    // 网络就此断掉：这一条自己关，之后每次新建都失败。
    mode = "fail";
    const first = opened[0];
    first.readyState = 3;
    first.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen.filter((s) => s === "failed")).toHaveLength(1);
    // 原来那条（已 open）+ 这次走满的 3 次重试。
    expect(opened).toHaveLength(1 + SESSION_RETRY.maxAttempts);
  });
});
