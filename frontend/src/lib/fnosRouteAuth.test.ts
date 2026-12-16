import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitRouteAuth,
  readAuthMessage,
  resetRouteAuthForTests,
  settleRouteAuth,
  ROUTE_AUTH_TIMEOUT_MS,
} from "./fnosRouteAuth";
import { AUTH_MESSAGE, type AuthResult } from "./fnosAuth";

/** 一条合法的回调结果。 */
const RESULT: AuthResult = { status: "success", state: "st-1", method: "pickUserFile", paths: ["/vol1/1000/demo"] };

/** 可开关的假窗口句柄：`closed` 在 `Window` 上是只读的，测试里要能改它。 */
function fakeWindow(): { closed: boolean } & Window {
  return { closed: false } as unknown as { closed: boolean } & Window;
}

beforeEach(() => {
  resetRouteAuthForTests();
});

afterEach(() => {
  vi.useRealTimers();
  resetRouteAuthForTests();
});

describe("readAuthMessage", () => {
  it("同源 + 正确的消息类型才认", () => {
    expect(readAuthMessage({ type: AUTH_MESSAGE, result: RESULT }, "http://nas", "http://nas")).toEqual(RESULT);
  });

  it("跨源、别的类型、缺 result 都不认", () => {
    expect(readAuthMessage({ type: AUTH_MESSAGE, result: RESULT }, "http://evil", "http://nas")).toBeNull();
    expect(readAuthMessage({ type: "other", result: RESULT }, "http://nas", "http://nas")).toBeNull();
    expect(readAuthMessage({ type: AUTH_MESSAGE }, "http://nas", "http://nas")).toBeNull();
    expect(readAuthMessage(null, "http://nas", "http://nas")).toBeNull();
    expect(readAuthMessage("str", "http://nas", "http://nas")).toBeNull();
  });
});

describe("awaitRouteAuth", () => {
  it("postMessage 回来且 state 一致时兑现", async () => {
    const wait = awaitRouteAuth("st-1");
    settleRouteAuth("st-1", RESULT);
    await expect(wait.result).resolves.toEqual({ status: "result", result: RESULT });
  });

  // state 是发起方内存里的一次性随机串：别的 state 的消息不能兑现这次等待。
  it("state 不一致时不兑现", async () => {
    const wait = awaitRouteAuth("st-1");
    expect(settleRouteAuth("other", { ...RESULT, state: "other" })).toBe(false);
    wait.cancel();
    await expect(wait.result).resolves.toEqual({ status: "cancelled" });
  });

  it("cancel 立刻以 cancelled 收尾", async () => {
    const wait = awaitRouteAuth("st-1");
    wait.cancel();
    await expect(wait.result).resolves.toEqual({ status: "cancelled" });
    // 收尾之后表里就没有它了，迟到的消息落空。
    expect(settleRouteAuth("st-1", RESULT)).toBe(false);
  });

  it("超时收尾（默认 5 分钟）", async () => {
    vi.useFakeTimers();
    const wait = awaitRouteAuth("st-1");
    vi.advanceTimersByTime(ROUTE_AUTH_TIMEOUT_MS - 1);
    let done = false;
    void wait.result.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(wait.result).resolves.toEqual({ status: "timeout" });
  });

  // 用户把授权窗口关掉不会产生任何回调：不盯窗口句柄就会一直挂到超时。
  it("窗口被关掉时以 closed 收尾（先等一小会儿投递）", async () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    const wait = awaitRouteAuth("st-1");
    wait.watch(win);
    vi.advanceTimersByTime(1000);
    win.closed = true;
    vi.advanceTimersByTime(500);
    // 还在宽限期里：postMessage 可能刚到。
    let done = false;
    void wait.result.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    vi.advanceTimersByTime(2000);
    await expect(wait.result).resolves.toEqual({ status: "closed" });
  });

  it("窗口关掉之前先收到结果：按结果收尾，不再等宽限", async () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    const wait = awaitRouteAuth("st-1");
    wait.watch(win);
    settleRouteAuth("st-1", RESULT);
    await expect(wait.result).resolves.toEqual({ status: "result", result: RESULT });
    win.closed = true;
    vi.advanceTimersByTime(2000);
  });
});
