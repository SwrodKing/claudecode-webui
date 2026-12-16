// 飞牛路由授权（openAppAuth）在「发起方页面」这一侧的收尾：等回调页把结果送回来。
//
// 背景：宿主外（独立浏览器 / 通过飞牛网关访问）拿不到宿主桥接，官方做法是用
// openAppAuth 打开飞牛的系统授权页；用户确认后系统跳回 redirectUri——也就是我们
// 自己的 /callback 页（AuthCallbackPage）。那一页只做两件事：解析 query、把结果
// postMessage 给 window.opener。这里就是 opener 这一侧：按 state 登记一个等待中的
// Promise，收到同源且 state 一致的消息时兑现它。
//
// **state 的比对就在这里做**（等待表以发起时生成的随机串为键）：回调页拿不到那串
// 随机值，它只转交；少了这一步，任意页面编一条 ?status=success 就能冒充一次授权。
//
// 用户把授权窗口关掉（没确认）不会产生任何回调——所以要盯窗口句柄（win.closed）：
// 关掉之后再等一小会儿（回调页是先 postMessage 再 close，投递是异步的），没有结果
// 就按「窗口被关掉」收尾，不能让界面一直挂着「授权中…」等满整个超时。
//
// 注册顺序不能反：**先登记等待，再打开窗口**。反过来会有一个很窄的窗口期——授权页
// 在本地网关上一跳就回来了，postMessage 可能早于我们挂上监听，结果被丢掉、只能等满
// 5 分钟超时。窗口句柄是打开之后才有的，所以用 `watch(win)` 补挂。

import { AUTH_MESSAGE, type AuthResult } from "./fnosAuth";

/** 默认等待上限：用户可能在授权页上翻目录、确认，给足时间。 */
export const ROUTE_AUTH_TIMEOUT_MS = 5 * 60_000;
/** 轮询授权窗口是否已关闭的间隔。 */
const CLOSE_POLL_MS = 400;
/** 窗口关掉之后再等一会儿：回调页是先 postMessage 再 close。 */
const CLOSE_GRACE_MS = 800;

/** 等回调的结局：拿到结果 / 窗口被关 / 超时 / 调用方取消。 */
export type RouteAuthWaitResult =
  | { status: "result"; result: AuthResult }
  | { status: "closed" }
  | { status: "timeout" }
  | { status: "cancelled" };

interface Waiter {
  resolve: (result: RouteAuthWaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
  poll: ReturnType<typeof setInterval> | null;
  grace: ReturnType<typeof setTimeout> | null;
}

const waiters = new Map<string, Waiter>();
let listening = false;

/**
 * 从回调消息里取结果；不是我们发的那种消息返回 null。
 *
 * 两道门：同源（origin 必须就是本页 origin）与消息形状（type 是 AUTH_MESSAGE、
 * 带 result）。state 的核对交给等待表（`settleRouteAuth` 按 state 查表）。
 */
export function readAuthMessage(data: unknown, origin: string, expectedOrigin: string): AuthResult | null {
  if (origin !== expectedOrigin) return null;
  if (!data || typeof data !== "object") return null;
  const msg = data as { type?: unknown; result?: AuthResult };
  if (msg.type !== AUTH_MESSAGE || !msg.result) return null;
  return msg.result;
}

function installListener(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("message", (event) => {
    const result = readAuthMessage(event.data, event.origin, window.location.origin);
    if (!result) return;
    settleRouteAuth(result.state ?? "", result);
  });
}

function finish(state: string, waiter: Waiter, result: RouteAuthWaitResult): void {
  waiters.delete(state);
  clearTimeout(waiter.timer);
  if (waiter.poll !== null) clearInterval(waiter.poll);
  if (waiter.grace !== null) clearTimeout(waiter.grace);
  waiter.resolve(result);
}

/** 兑现某个 state 的等待（回调页的消息到达时用）；没有等待者时返回 false。 */
export function settleRouteAuth(state: string, result: AuthResult): boolean {
  const waiter = waiters.get(state);
  if (!waiter) return false;
  finish(state, waiter, { status: "result", result });
  return true;
}

export interface RouteAuthWait {
  /** 等待的结局（见 `RouteAuthWaitResult`）。 */
  result: Promise<RouteAuthWaitResult>;
  /** 放弃这次等待（例如打开窗口失败 / 弹窗被拦且没有兜底链接）。 */
  cancel: () => void;
  /**
   * 挂上授权窗口的句柄，开始盯它是否被用户关掉。
   *
   * 必须在打开窗口**之后**调（句柄那时才存在）；等待本身在 `awaitRouteAuth` 里已经
   * 登记好，所以中间不存在「消息先到、监听后挂」的窗口期。
   */
  watch: (win: Window | null) => void;
}

/**
 * 登记一次「等回调」。
 *
 * @param state - 发起时生成的一次性随机串（`newAuthState()`），按它查表。
 * @param opts.timeoutMs - 等待上限，默认 `ROUTE_AUTH_TIMEOUT_MS`。
 */
export function awaitRouteAuth(state: string, opts: { timeoutMs?: number } = {}): RouteAuthWait {
  installListener();
  let resolve!: (result: RouteAuthWaitResult) => void;
  const result = new Promise<RouteAuthWaitResult>((res) => {
    resolve = res;
  });
  const timer = setTimeout(
    () => {
      const w = waiters.get(state);
      if (w) finish(state, w, { status: "timeout" });
    },
    opts.timeoutMs ?? ROUTE_AUTH_TIMEOUT_MS,
  );
  const waiter: Waiter = { resolve, timer, poll: null, grace: null };
  waiters.set(state, waiter);
  return {
    result,
    cancel: () => {
      const w = waiters.get(state);
      if (w) finish(state, w, { status: "cancelled" });
    },
    watch: (win) => {
      if (!win) return;
      waiter.poll = setInterval(() => {
        if (!win.closed || waiter.grace !== null) return;
        // 窗口已经关掉：再等一小会儿，回调页的 postMessage 可能还在路上。
        waiter.grace = setTimeout(() => {
          const w = waiters.get(state);
          if (w) finish(state, w, { status: "closed" });
        }, CLOSE_GRACE_MS);
      }, CLOSE_POLL_MS);
    },
  };
}

/** 测试用：清空所有等待者（模块级表跨用例共享）。 */
export function resetRouteAuthForTests(): void {
  for (const [state, waiter] of [...waiters]) finish(state, waiter, { status: "cancelled" });
}
