// WebSocket 传输层：与 Go 后端的一个会话端点对接。
//
// 上行是 ClientCommand（JSON），下行是 WireEvent。
//
// 断线自动重连：快速重试 → 慢速无限重试 + 心跳探活 + 页面重新可见 / 网络恢复时
// 立刻**探活**（不是只看 socket 是否 OPEN）。关闭由调用方发起（close()）时不再重连。
//
// **会话通道不再「用尽即放弃」**（对齐 DSH 的 `ConnectionController`：无限次、指数
// 退避、顶到上限就不再涨）。旧策略是 3 次、不到 4 秒后进 `failed` 停住，而 `failed`
// 的红色横幅后来被删掉了——于是「锁屏回来连不上」变成一件**界面上完全看不见**的事：
// 计时器一直走、输入框一直不可用，没有任何东西会再试一次。真正该做的不是「停下来
// 把结论交给用户」，而是继续慢慢试，同时由 store 用 HTTP（`/api/sessions`、
// `/api/conversations`）核对「这条对话到底还在不在」——WS 连不上不等于那一轮还在跑。
//
// 退避形状：`500ms × 第几次`，第 3 次之后涨到上限 10 秒并停在那里（`reconnectDelay`）。
// 于是「切网络 / 进程重启」这类短暂断开在 1 秒级就恢复，长期离线时每 10 秒一次、
// 不会打满 NAS。

import { wsUrl } from "../lib/runtime";
import type { ClientCommand, WireEvent } from "./types";

/**
 * `connecting` / `reconnecting` 是**进行中**的自动重连，界面不为它出任何横幅——
 * 握手通常只有几十毫秒。`failed` / `closed` 都表示「这条 socket 没有了」：
 * `closed` 是「连接已被主动关闭（进程结束 / 用户切走）」，`failed` 只在调用方给了
 * 有限策略时才会出现（系统通道与会话通道现在都是无限重试，见下面的常量）。
 *
 * **两者都不该被界面画成一条常驻错误条**：`closed` 是「这条对话的进程没在跑」，
 * 那是正常状态（用户只是打开看历史），要跑就发一条消息。
 */
export type ConnStatus = "connecting" | "open" | "reconnecting" | "failed" | "closed";

export interface StatusDetail {
  /** 第几次重连尝试（从 1 开始）。**界面不显示它**（自动重连期间不出横幅），只留给排障。 */
  attempt?: number;
  /** 下一次重试的等待时间。**界面不再显示秒数**（自动重连期间不出横幅），留给排障。 */
  delayMs?: number;
  /** 断开原因，仅用于排障。 */
  reason?: string;
}

export interface ClientHandlers {
  onEvent: (ev: WireEvent) => void;
  onStatus?: (status: ConnStatus, detail?: StatusDetail) => void;
}

export interface RetryPolicy {
  /** 最多自动重连几次（不含最初那次连接）。 */
  maxAttempts: number;
  /** 单次等待的上限。 */
  maxDelayMs: number;
}

/**
 * 会话通道：**不限次数**，退避 `500ms × 第几次`，第 3 次起顶到 10 秒。
 *
 * 旧值是「最多 3 次、合计不到 4 秒」，理由是「真连不上多等也没用，把结论交给用户」。
 * 那条理由的前提是「用尽之后界面上有一条红条 + 重连按钮」——那个横幅后来因为
 * 「打开一条已停止的对话不是错误」被删掉了，于是前提没了，剩下的只有「永远不再
 * 重试」。手机锁屏 / 切网之后回来就卡在那一步：计时器照走、输入框不可用、
 * 没有任何东西会再试一次（用户报的就是这个）。
 *
 * 现在与系统通道同一条策略：短期抖动（进程重启 / 前置网关抖动 / 切换网络）在
 * 一秒级恢复，长期离线时每 10 秒一次。**界面的正确性不依赖这条连接**：
 * 「这一轮还在不在跑」由 store 用 HTTP 核对（`reconcileLive`），WS 只是实时流。
 */
export const SESSION_RETRY: RetryPolicy = { maxAttempts: Number.POSITIVE_INFINITY, maxDelayMs: 10_000 };

/**
 * 系统通道（claude 更新、对话列表变化、git 订阅）：**不设次数上限**。
 *
 * 它跟对话无关，不能因为「这条对话连不上」就放弃——没有打开任何对话时也要能收到
 * 更新提示。所以只把退避放到 10 秒一次，长期离线时不会每 1.5 秒打一次服务。
 */
export const SYSTEM_RETRY: RetryPolicy = { maxAttempts: Number.POSITIVE_INFINITY, maxDelayMs: 10_000 };

const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_STALE_MS = 55_000;

/** 线性退避：`500ms × 第几次`，夹在 `maxDelayMs` 内；加一点抖动避免多标签页同时重连。 */
export function reconnectDelay(attempt: number, maxDelayMs = SESSION_RETRY.maxDelayMs): number {
  const base = Math.min(maxDelayMs, 500 * Math.max(attempt, 1));
  return base + Math.floor(Math.random() * 150);
}

export class ClaudeClient {
  private ws: WebSocket | null = null;
  private closedByUs = false;
  private gaveUp = false;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastMessageAt = 0;
  private listenersBound = false;

  constructor(
    private readonly sessionId: string,
    private readonly token: string,
    private readonly handlers: ClientHandlers,
    private readonly policy: RetryPolicy = SESSION_RETRY,
  ) {}

  connect(): void {
    if (this.ws) return;
    this.closedByUs = false;
    this.bindBrowserEvents();
    this.openSocket();
  }

  private openSocket(): void {
    this.clearRetry();
    if (this.closedByUs) return;
    this.gaveUp = false;

    this.handlers.onStatus?.(this.attempts > 0 ? "reconnecting" : "connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl(this.sessionId, this.token));
    } catch {
      this.scheduleRetry("无法创建 WebSocket");
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.attempts = 0;
      this.lastMessageAt = Date.now();
      this.handlers.onStatus?.("open");
      this.startHeartbeat();
    };

    ws.onmessage = (e: MessageEvent<string>) => {
      this.lastMessageAt = Date.now();
      let parsed: WireEvent;
      try {
        parsed = JSON.parse(e.data) as WireEvent;
      } catch {
        return;
      }
      // 心跳回包只用于探活，不进入业务渲染。
      if (parsed.kind === "pong") return;
      this.handlers.onEvent(parsed);
    };

    ws.onclose = (e) => {
      // 只有**当前**那条 socket 的 onclose 才驱动重连：重连之前那条迟到的 onclose
      // 会在新连接已经 open 之后到达，那时再生一轮的话，`openSocket` 会直接把
      // 活着的 socket 覆盖掉（泄漏一条连接、心跳也跟着停掉）。
      const current = this.ws === ws;
      if (current) {
        this.ws = null;
        this.stopHeartbeat();
      }
      if (!current || this.closedByUs) return;
      this.scheduleRetry(`连接已断开（${e.code}）`);
    };

    ws.onerror = () => {
      // 具体原因由 onclose 统一处理，这里不重复上报。
    };
  }

  private scheduleRetry(reason: string): void {
    if (this.closedByUs || this.retryTimer || this.gaveUp) return;
    if (this.attempts >= this.policy.maxAttempts) {
      // 只有调用方显式给了有限策略时才会走到这里（当前两个通道都是无限）。
      // 给 `failed` 只是把事实说出来，界面不为它画横幅——见 ConnStatus 的注释。
      this.gaveUp = true;
      this.handlers.onStatus?.("failed", { attempt: this.attempts, reason });
      return;
    }
    this.attempts += 1;
    const delayMs = reconnectDelay(this.attempts, this.policy.maxDelayMs);
    this.handlers.onStatus?.("reconnecting", { attempt: this.attempts, delayMs, reason });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.openSocket();
    }, delayMs);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => this.checkAlive(), HEARTBEAT_INTERVAL_MS);
  }

  /**
   * 探一次活：**半开的 socket 不会触发 onclose**（手机锁屏、切网络、前置网关静默
   * 丢掉上行连接都是这一类），`readyState` 一直是 OPEN，`send` 也照样返回 true。
   * 唯一的判据是「这么久一个字节都没进来」。
   *
   * 判死就主动 close：`readyState` 进入 CLOSING/CLOSED，`onclose` 随之到来，走常规
   * 重连。**顺带把 `attempts` 清零**：这不是「连不上」的第 N 次（那条退避已经涨到
   * 10 秒），而是「连接刚刚才坏掉」，应当立刻重试——否则用户切回前台要白等 10 秒。
   */
  private checkAlive(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastMessageAt > HEARTBEAT_STALE_MS) {
      this.attempts = 0;
      try {
        ws.close(4000, "heartbeat timeout");
      } catch {
        /* 忽略：下一轮重连会兜底 */
      }
      return;
    }
    this.send({ kind: "ping" });
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * 立即重试（页面重新可见 / 网络恢复 / 用户点「重试」）。
   *
   * **连着的 socket 也要探一次活**：锁屏回来最常见的情形不是 onclose，而是半开的
   * OPEN——旧写法在这里直接 return，于是「回到前台」什么都没发生，要等最多 20 秒
   * 之后的那一轮心跳才判死（用户看到的就是「切回来半天不动」）。
   */
  retryNow(): void {
    if (this.closedByUs) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.checkAlive();
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) return;
    // 放弃之后又有了新的触发（网络恢复 / 回到前台）：重新给满一轮预算。
    if (this.gaveUp) this.attempts = 0;
    this.clearRetry();
    this.openSocket();
  }

  private bindBrowserEvents(): void {
    if (this.listenersBound || typeof window === "undefined") return;
    this.listenersBound = true;
    window.addEventListener("online", this.onOnline);
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  private unbindBrowserEvents(): void {
    if (!this.listenersBound || typeof window === "undefined") return;
    this.listenersBound = false;
    window.removeEventListener("online", this.onOnline);
    document.removeEventListener("visibilitychange", this.onVisibility);
  }

  private onOnline = (): void => {
    this.retryNow();
  };

  private onVisibility = (): void => {
    if (document.visibilityState === "visible") this.retryNow();
  };

  send(cmd: ClientCommand): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(cmd));
      return true;
    }
    return false;
  }

  close(): void {
    this.closedByUs = true;
    this.clearRetry();
    this.stopHeartbeat();
    this.unbindBrowserEvents();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, "client close");
      } catch {
        /* 忽略：连接可能已经结束 */
      }
    }
    this.handlers.onStatus?.("closed");
  }

  get ready(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * 「这条连接此刻**真的**是活的」：socket 打开、并且最近有过呼吸。
   *
   * 与 `ready` 的区别只在半开连接上——`readyState` 仍是 OPEN、`send` 也返回 true，
   * 但一个字节都不过（锁屏 / 切网 / 前置网关静默丢弃）。心跳每 20 秒一个来回，
   * 所以健康连接的这个差值永远在 20 秒出头；超过 55 秒就是死的。
   *
   * store 的核对用它做豁免（`reconcileLiveStates` 的 `connected`）：半开连接不能算
   * 「有权威快照」，否则「本机以为在跑、后端其实没了」这条正好被它挡掉——
   * 而那恰恰是锁屏回来最常见的形态。
   */
  get alive(): boolean {
    return this.ready && Date.now() - this.lastMessageAt <= HEARTBEAT_STALE_MS;
  }

  /**
   * 这条连接挂在哪条会话上（系统通道是空串）。
   *
   * store 要用它算「哪些会话此刻有权威的实时连接」——那些不参与
   * `reconcileLiveStates` 的陈旧判定（快照就是后端此刻的状态）。
   */
  get id(): string {
    return this.sessionId;
  }

  get status(): ConnStatus {
    if (this.closedByUs) return "closed";
    if (this.ws?.readyState === WebSocket.OPEN) return "open";
    if (this.gaveUp) return "failed";
    return this.attempts > 0 ? "reconnecting" : "connecting";
  }
}
