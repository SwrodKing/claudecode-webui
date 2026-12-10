// WebSocket 传输层：与 Go 后端的一个会话端点对接。
//
// 上行是 ClientCommand（JSON），下行是 WireEvent。
//
// 断线自动重连：少量快速重试 + 心跳探活 + 浏览器 online / 页面重新可见时立即重试。
// 关闭由调用方发起（close()）时不再重连。
//
// **重试是有限的**：会话通道最多自动重连 3 次、总耗时不到 4 秒（见 `SESSION_RETRY`）。
// 无限退避重连的代价是「界面一直转、用户永远不知道它是不是真的连不上」：界面既不能
// 发消息，也没有任何可操作的东西。现在连不上就明确停下（`failed`），由界面给一条
// 红色横幅 + 重试按钮。

import { wsUrl } from "../lib/runtime";
import type { ClientCommand, WireEvent } from "./types";

/**
 * `connecting` / `reconnecting` 是**进行中**的自动重连，界面不为它出任何横幅——
 * 握手通常只有几十毫秒，重连最多 4 秒，中间插一条黄条只会让对话区上下抖动。
 * `failed` 是「自动重连用尽」，`closed` 是「连接已被主动关闭（会话进程结束）」，
 * 两者都需要用户动手，才出红色横幅。
 */
export type ConnStatus = "connecting" | "open" | "reconnecting" | "failed" | "closed";

export interface StatusDetail {
  /** 第几次重连尝试（从 1 开始）。界面用它说「重试 N 次仍未成功」。 */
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
 * 会话通道：3 次重试，等待 0.5s / 1s / 1.5s（加少量抖动），合计不到 4 秒。
 *
 * 这几次只用来跨过「进程重启 / 前置网关抖动 / 手机切网络」这类短暂断开；
 * 真连不上（服务没起来、断网）多等 30 秒也不会变好，早一点把结论和重试按钮交给用户。
 */
export const SESSION_RETRY: RetryPolicy = { maxAttempts: 3, maxDelayMs: 1_500 };

/**
 * 系统通道（claude 更新、对话列表变化、git 订阅）：**不设次数上限**。
 *
 * 它跟对话无关，不能因为「这条对话连不上」就放弃——没有打开任何对话时也要能收到
 * 更新提示。所以只把退避放到 10 秒一次，长期离线时不会每 1.5 秒打一次服务。
 */
export const SYSTEM_RETRY: RetryPolicy = { maxAttempts: Number.POSITIVE_INFINITY, maxDelayMs: 10_000 };

/**
 * RFC 6455 的 readyState 常量。
 *
 * 不读 `WebSocket.OPEN` / `WebSocket.CONNECTING`：那是构造函数上的静态属性，被替换
 * 成替身时（测试里的 FakeWS、少数 polyfill）可能不存在——那样 `readyState` 与常量
 * 同时是 undefined，`undefined === undefined` 成立，一条从没连上的 socket 会被判成
 * 「已就绪 / 正在连接」，症状是消息静默丢失或重连永远不启动。
 */
const WS_OPEN = 1;
const WS_CONNECTING = 0;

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
      // 自动重连用尽：停下并把结论交给用户（红色横幅 + 重试按钮）。
      // **不能一直退避重试**：界面会永远停在「正在重连」，既发不出消息、
      // 也没有任何可操作的东西。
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
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WS_OPEN) return;
      if (Date.now() - this.lastMessageAt > HEARTBEAT_STALE_MS) {
        // 半开连接不会触发 onclose；主动关掉，让 onclose 走重连。
        try {
          this.ws.close(4000, "heartbeat timeout");
        } catch {
          /* 忽略：下一轮重连会兜底 */
        }
        return;
      }
      this.send({ kind: "ping" });
    }, HEARTBEAT_INTERVAL_MS);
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

  /** 立即重试（页面重新可见 / 网络恢复 / 用户点「重试」）。 */
  retryNow(): void {
    if (this.closedByUs) return;
    if (this.ws && (this.ws.readyState === WS_OPEN || this.ws.readyState === WS_CONNECTING)) {
      return;
    }
    // 放弃之后又有了新的触发（用户点重试、网络恢复、回到前台）：重新给满一轮预算。
    // 没放弃时不清零——否则每次切前台都把「最多 3 次」偷偷续上，那条上限形同虚设。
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
    if (this.ws && this.ws.readyState === WS_OPEN) {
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
    return this.ws?.readyState === WS_OPEN;
  }

  get status(): ConnStatus {
    if (this.closedByUs) return "closed";
    if (this.ws?.readyState === WS_OPEN) return "open";
    if (this.gaveUp) return "failed";
    return this.attempts > 0 ? "reconnecting" : "connecting";
  }
}
