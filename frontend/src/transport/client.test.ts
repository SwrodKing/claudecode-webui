import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeClient, reconnectDelay, SESSION_RETRY, SYSTEM_RETRY, type ConnStatus } from "./client";

describe("reconnectDelay", () => {
  it("线性增长并夹在策略上限内", () => {
    for (const attempt of [1, 2, 3, 10]) {
      const delay = reconnectDelay(attempt);
      expect(delay).toBeGreaterThanOrEqual(500);
      expect(delay).toBeLessThanOrEqual(SESSION_RETRY.maxDelayMs + 150);
    }
    expect(reconnectDelay(2)).toBeGreaterThan(reconnectDelay(1) - 300);
    expect(reconnectDelay(3)).toBeGreaterThan(reconnectDelay(2) - 300);
  });

  it("退避顶到上限就不再涨（长期离线时每 10 秒一次）", () => {
    expect(reconnectDelay(30, SESSION_RETRY.maxDelayMs)).toBeGreaterThan(9_000);
    expect(reconnectDelay(300, SESSION_RETRY.maxDelayMs)).toBeLessThanOrEqual(SESSION_RETRY.maxDelayMs + 150);
    expect(reconnectDelay(30, SYSTEM_RETRY.maxDelayMs)).toBeGreaterThan(9_000);
  });

  it("两个通道都不限次数", () => {
    // 旧策略是会话通道 3 次后进 `failed` 停住，而 `failed` 的横幅后来被删掉了：
    // 于是「锁屏回来连不上」是一件界面上完全看不见、也永远不会自己恢复的事。
    expect(SESSION_RETRY.maxAttempts).toBe(Number.POSITIVE_INFINITY);
    expect(SYSTEM_RETRY.maxAttempts).toBe(Number.POSITIVE_INFINITY);
  });
});

/**
 * 会话通道**永不放弃**：断开之后一直按退避重试，切回前台/网络恢复会立刻再试一次。
 *
 * 这是「锁屏十几分钟回来界面还停在上一轮」的直接修复点：以前 3 次用尽之后
 * 客户端就再也不建连接了，而界面上没有任何入口能把它叫醒。
 */
describe("ClaudeClient 无限重连", () => {
  /** 每次 `new WebSocket` 都记一笔；`mode` 控制建连结果。 */
  const opened: FakeWS[] = [];
  let mode: "ok" | "fail" = "fail";

  class FakeWS {
    /**
     * 与浏览器同一套 readyState 常量。
     *
     * **不能省**：`ClaudeClient` 判活用的是 `readyState === WebSocket.OPEN`，
     * 桩上缺了它就是 `undefined === undefined`，恒真——「半开连接」这条用例会
     * 变成永远判不出死连接（改之前还以为客户端没问题）。
     */
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    binaryType = "";
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((e: { code: number }) => void) | null = null;
    sent: string[] = [];
    constructor(public url: string) {
      opened.push(this);
      setTimeout(() => {
        if (mode === "ok") {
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
      // 真实的 WebSocket 关掉之后一定会走 onclose；这里也补上，才验得到重连。
      if (this.readyState === FakeWS.CLOSED) return;
      this.readyState = FakeWS.CLOSED;
      setTimeout(() => this.onclose?.({ code: 1000 }), 0);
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

  it("连不上就一直按退避重试，半小时之后仍在试（不再进 failed）", async () => {
    const seen: ConnStatus[] = [];
    const client = makeClient(seen);
    client.connect();
    // 头 5 秒：0.5 / 1 / 1.5 / 2 / 2.5… 秒各一次。
    await vi.advanceTimersByTimeAsync(5_000);
    const early = opened.length;
    expect(early).toBeGreaterThan(3);
    // 再等半小时：退避顶到 10 秒，所以大约每 10 秒一条，总数有限但一直在涨。
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(opened.length).toBeGreaterThan(early);
    expect(opened.length).toBeLessThan(200); // 不能变成「每秒打一次」
    expect(seen).not.toContain("failed");
    expect(client.status).toBe("reconnecting");
  });

  it("页面重新可见（retryNow）会立刻再试一次，不必等退避", async () => {
    const seen: ConnStatus[] = [];
    const client = makeClient(seen);
    client.connect();
    await vi.advanceTimersByTimeAsync(60_000);
    const before = opened.length;
    client.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened.length).toBe(before + 1);
  });

  it("连上之后次数清零：下一次断开又是从 0.5 秒起", async () => {
    const seen: ConnStatus[] = [];
    mode = "ok";
    const client = makeClient(seen);
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen[seen.length - 1]).toBe("open");

    mode = "fail";
    const first = opened[0];
    first.onclose?.({ code: 1006 });
    // 第一次退避是 500ms + 最多 150ms 抖动，给足 700ms 才不含随机性。
    await vi.advanceTimersByTimeAsync(700);
    expect(opened).toHaveLength(2);
  });

  /**
   * 半开连接：`readyState` 一直是 OPEN，但一个字节都不过（手机锁屏 / 切网络最常见）。
   * 这种连接**不会触发 onclose**，`retryNow` 若只看 readyState 就直接 return——
   * 用户切回前台看到的是一行还在走的计时器，而实际上这条连接早就死了。
   */
  it("半开连接：回到前台会立刻判死并重连，不用等下一轮心跳", async () => {
    mode = "ok";
    const client = makeClient([]);
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(1);

    // 模拟「锁屏 10 分钟，一个字节都没进来」。
    vi.setSystemTime(Date.now() + 10 * 60 * 1000);
    client.retryNow();
    await vi.advanceTimersByTimeAsync(0);

    // 旧那条被主动关掉（onclose 随之到来），新的立刻建起来。
    expect(opened[0].readyState).toBe(FakeWS.CLOSED);
    // 这一轮不算「第 N 次连不上」：退避从头开始，所以 1 秒内就重连上了
    // （500ms + 最多 150ms 抖动，留足余量才不 flaky）。
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened.length).toBeGreaterThanOrEqual(2);
  });

  it("心跳超时同样把半开连接判死并重连", async () => {
    mode = "ok";
    const client = makeClient([]);
    client.connect();
    await vi.advanceTimersByTimeAsync(0);

    vi.setSystemTime(Date.now() + 60_000);
    // 20 秒一次的 tick：到点时发现 55 秒没有字节 → 主动关掉。
    await vi.advanceTimersByTimeAsync(20_000);
    expect(opened[0].readyState).toBe(FakeWS.CLOSED);
    // 第一次退避是 500ms + 最多 150ms 抖动，给足 1 秒。
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened.length).toBeGreaterThanOrEqual(2);
  });

  // store 用 `alive` 做豁免（「这条会话有权威快照，别判它陈旧」）。半开的连接
  // 不能算活着，否则「锁屏期间进程没了」那条正好被它挡掉。
  it("alive 把半开连接判成不活（ready 仍是 true）", async () => {
    mode = "ok";
    const client = makeClient([]);
    client.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.alive).toBe(true);

    // 锁屏 2 分钟：一个字节都没进来（心跳 tick 被系统挂起）。
    vi.setSystemTime(Date.now() + 120_000);
    expect(client.ready).toBe(true);
    expect(client.alive).toBe(false);
  });

  it("close() 之后不再重连", async () => {
    const seen: ConnStatus[] = [];
    const client = makeClient(seen);
    client.connect();
    await vi.advanceTimersByTimeAsync(5_000);
    const before = opened.length;
    client.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(opened.length).toBe(before);
    expect(seen[seen.length - 1]).toBe("closed");
    expect(client.status).toBe("closed");
  });
});
