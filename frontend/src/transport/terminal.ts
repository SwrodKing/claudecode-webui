// 内置终端的服务端会话与 WebSocket 客户端。
//
// 协议见 backend/internal/gateway/terminal_ws.go：
//   - HTTP：POST /api/terminals 创建；GET /api/terminals 列出；GET/DELETE /api/terminals/<id> 读/关；
//   - WebSocket：/ws/terminal?id=<终端 id>&token=... 附着到已有终端；
//   - 上行文本 JSON：input / resize / takeover / ping；
//   - 下行文本 JSON：ready / snapshot / state / exit / error / pong；
//   - 下行二进制：PTY 原始字节（含 ANSI），由 TextDecoder 流式解码后喂给 xterm。
//
// 断开 WS 只解除附着；终端进程留在服务端，刷新/断线重连时按 id 重新附着并先
// 收到服务端重放的输出。关闭标签页才调用 deleteTerminal 显式结束进程。
// 组件只与这个类交互，不直接 new WebSocket。

import { ApiError, apiFetch, terminalWsUrl } from "../lib/runtime";

export type TerminalPhase =
  | "connecting"
  | "reconnecting"
  | "open"
  | "exited"
  | "missing"
  | "closed"
  | "error"
  | "unsupported";

export interface TerminalStatusDetail {
  phase: TerminalPhase;
  /** 退出码，仅 exited 时有意义。 */
  code?: number;
  message?: string;
  shell?: string;
  terminalId?: string;
  writable?: boolean;
  cwd?: string;
  cols?: number;
  rows?: number;
  state?: string;
  exitCode?: number | null;
  pid?: number;
  title?: string;
  /** 创建者：user / agent。 */
  origin?: string;
  /** 当前输入控制者：user / agent。 */
  control?: string;
  /** 沙箱档位：workspace-write / read-only；无沙箱时为空串。 */
  sandboxMode?: string;
  /** agent 是否已放弃（关闭）该终端。 */
  agentReleased?: boolean;
}

export interface TerminalHandlers {
  onOutput: (data: string) => void;
  onStatus: (detail: TerminalStatusDetail) => void;
  /** 收到服务端重放快照前清空本地屏幕（重连时避免旧画面与新内容叠加）。 */
  onReset?: () => void;
}

export interface TerminalInfo {
  id: string;
  title?: string;
  cwd: string;
  shell: string;
  pid: number;
  cols: number;
  rows: number;
  state: "running" | "exited" | "failed";
  exit_code?: number | null;
  created_at?: string;
  conversation?: string;
  origin?: string;
  control?: string;
  sandbox_mode?: string;
  agent_released?: boolean;
}

export type TerminalHandBackOutcome = "returned" | "needs-confirmation" | "unavailable";

export interface TerminalConnectionOptions {
  /** 已有终端 id（刷新后恢复标签时直接附着）；省略表示创建新终端。 */
  terminalId?: string;
  /** 新终端创建时写进服务端的显示名（与右侧栏标签一致，供关闭标签后菜单识别）。 */
  title?: string;
  /** 终端所属对话 id（新对话页草稿态为空）。 */
  conversationId?: string;
  /** 新终端创建成功后回调，供右侧栏把 terminalId 写回标签存档。 */
  onTerminalId?: (id: string) => void;
}

/** 连续这么久没收到任何帧（含 pong）就判连接已死，主动断开后重连。 */
const TERMINAL_STALE_MS = 70_000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 5_000;

/** `/api/terminal/slots` 的响应。 */
interface TerminalSlots {
  used: number;
  limit: number;
  full: boolean;
}

/** 创建一个服务端持有的终端。 */
export async function createTerminal(req: {
  cwd: string;
  cols: number;
  rows: number;
  conversation?: string;
  title?: string;
}): Promise<TerminalInfo> {
  const info = await apiFetch<TerminalInfo>("/api/terminals", {
    method: "POST",
    body: JSON.stringify(req),
  });
  if (!info || typeof info.id !== "string" || !info.id) {
    throw new Error("后端没有返回终端 id");
  }
  return info;
}

/** 显式结束终端；404 表示已经不存在，按成功处理。 */
export async function deleteTerminal(id: string): Promise<void> {
  try {
    await apiFetch<unknown>(`/api/terminals/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  }
}

/** 把已接管的 agent 终端交还给 Agent；needs-confirmation 时需确认后再带 confirmed 重试。 */
export async function handBackTerminal(id: string, confirmed: boolean): Promise<TerminalHandBackOutcome> {
  const res = await apiFetch<{ outcome: TerminalHandBackOutcome }>(
    `/api/terminals/${encodeURIComponent(id)}/handback`,
    { method: "POST", body: JSON.stringify({ confirmed }) },
  );
  return res.outcome;
}

/** 列出当前对话（或当前工作区）仍在服务端保留的终端。 */
export async function listTerminals(opts: { conversation?: string; cwd?: string } = {}): Promise<TerminalInfo[]> {
  const query = new URLSearchParams();
  if (opts.conversation) query.set("conversation", opts.conversation);
  if (opts.cwd) query.set("cwd", opts.cwd);
  const qs = query.toString();
  const items = await apiFetch<TerminalInfo[]>(`/api/terminals${qs ? `?${qs}` : ""}`);
  return Array.isArray(items) ? items : [];
}

/** 把终端归属更新到另一条对话（新对话页落地 / `/clear` 迁移）。 */
export async function updateTerminalConversation(id: string, conversation: string): Promise<void> {
  await apiFetch<unknown>(`/api/terminals/${encodeURIComponent(id)}/conversation`, {
    method: "POST",
    body: JSON.stringify({ conversation }),
  });
}

/**
 * 建连前查一次名额，满了就直接报可读原因。
 *
 * 浏览器在 WebSocket 握手被拒（429/404）时拿不到响应体：`onerror` / `onclose`
 * 只有通用失败，界面上就是一句「终端错误」，没人知道是名额满了。所以先问这条
 * 普通 HTTP 接口——查不到（老后端 / 网络抖动）就放行，让创建与 WS 自己报错，
 * 不为这条辅助检查挡住正常的终端。
 */
async function terminalSlotsFull(): Promise<TerminalSlots | null> {
  try {
    const s = await apiFetch<TerminalSlots>("/api/terminal/slots");
    return s?.full ? s : null;
  } catch {
    return null;
  }
}

interface ControlMessage {
  type?: string;
  id?: string;
  title?: string;
  code?: number;
  message?: string;
  reason?: string;
  shell?: string;
  cwd?: string;
  pid?: number;
  cols?: number;
  rows?: number;
  state?: string;
  writable?: boolean;
  exit_code?: number | null;
  origin?: string;
  control?: string;
  sandbox_mode?: string;
  agent_released?: boolean;
}

export class TerminalConnection {
  private ws: WebSocket | null = null;
  private decoder = new TextDecoder();
  private closedByUs = false;
  private ended = false;
  private id: string | undefined;
  private writable = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = RECONNECT_MIN_MS;
  private lastMessageAt = 0;
  private creating = false;

  constructor(
    private readonly cwd: string,
    private cols: number,
    private rows: number,
    private readonly token: string,
    private readonly handlers: TerminalHandlers,
    private readonly options: TerminalConnectionOptions = {},
  ) {
    this.id = options.terminalId;
  }

  /** 当前绑定的终端 id；尚未创建或被重启清空时为空。 */
  getTerminalId(): string | undefined {
    return this.id;
  }

  private emit(detail: TerminalStatusDetail): void {
    this.handlers.onStatus(detail);
  }

  /** 开始创建并附着（或直接附着已有终端）。 */
  connect(): void {
    this.closedByUs = false;
    this.ended = false;
    this.emit({ phase: "connecting", terminalId: this.id });
    void this.start();
  }

  private async start(): Promise<void> {
    if (this.closedByUs || this.ended) return;
    if (this.id) {
      this.openSocket();
      return;
    }
    if (this.creating) return;
    this.creating = true;
    try {
      await this.createAndAttach();
    } finally {
      this.creating = false;
    }
  }

  private async createAndAttach(): Promise<void> {
    const full = await terminalSlotsFull();
    if (this.closedByUs || this.ended) return;
    if (full) {
      this.ended = true;
      this.emit({
        phase: "error",
        message: `内置终端已达上限（${full.limit} 个），请先关闭不再使用的终端`,
      });
      return;
    }
    let info: TerminalInfo;
    try {
      info = await createTerminal({
        cwd: this.cwd,
        cols: this.cols,
        rows: this.rows,
        ...(this.options.conversationId ? { conversation: this.options.conversationId } : {}),
        ...(this.options.title ? { title: this.options.title } : {}),
      });
    } catch (error) {
      if (this.closedByUs) return;
      this.ended = true;
      this.emit({ phase: "error", message: error instanceof Error ? error.message : String(error) });
      return;
    }
    // 创建请求在途时用户已经关掉这个标签：把刚建出来的终端收掉，别留孤儿。
    if (this.closedByUs) {
      void deleteTerminal(info.id).catch(() => {});
      return;
    }
    this.id = info.id;
    this.cols = info.cols || this.cols;
    this.rows = info.rows || this.rows;
    this.options.onTerminalId?.(info.id);
    this.openSocket();
  }

  private openSocket(): void {
    if (this.closedByUs || this.ended || !this.id) return;
    if (this.ws) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(terminalWsUrl(this.id, this.token));
    } catch (reason) {
      this.ended = true;
      this.emit({ phase: "error", message: reason instanceof Error ? reason.message : String(reason) });
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      this.startPing();
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      if (typeof event.data === "string") {
        this.handleControl(event.data);
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        this.handlers.onOutput(this.decoder.decode(new Uint8Array(event.data), { stream: true }));
      }
    };
    ws.onerror = () => {
      // onclose 会接着触发并走重连；这里不重复上报。
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      // 刷掉被切断的最后一个多字节字符，避免尾部乱码/丢字。
      const tail = this.decoder.decode();
      if (tail) this.handlers.onOutput(tail);
      if (this.closedByUs || this.ended) return;
      this.scheduleReconnect();
    };
  }

  private handleControl(raw: string): void {
    let msg: ControlMessage;
    try {
      msg = JSON.parse(raw) as ControlMessage;
    } catch {
      return;
    }
    if (msg.type === "ready") {
      if (typeof msg.id === "string" && msg.id) this.id = msg.id;
      this.writable = msg.writable === true;
      this.retryDelay = RECONNECT_MIN_MS;
      this.emit({
        phase: "open",
        terminalId: this.id,
        title: typeof msg.title === "string" ? msg.title : undefined,
        writable: this.writable,
        shell: typeof msg.shell === "string" ? msg.shell : undefined,
        cwd: typeof msg.cwd === "string" ? msg.cwd : undefined,
        pid: typeof msg.pid === "number" ? msg.pid : undefined,
        cols: typeof msg.cols === "number" ? msg.cols : undefined,
        rows: typeof msg.rows === "number" ? msg.rows : undefined,
        state: typeof msg.state === "string" ? msg.state : undefined,
        exitCode: typeof msg.exit_code === "number" ? msg.exit_code : null,
        origin: typeof msg.origin === "string" ? msg.origin : "",
        control: typeof msg.control === "string" ? msg.control : "",
        sandboxMode: typeof msg.sandbox_mode === "string" ? msg.sandbox_mode : "",
        agentReleased: msg.agent_released === true,
      });
      if (this.writable) this.resize(this.cols, this.rows);
      return;
    }
    if (msg.type === "snapshot") {
      // 服务端即将重放完整输出：重置 UTF-8 解码器与本地屏幕，避免断线残留叠加。
      this.decoder = new TextDecoder();
      this.handlers.onReset?.();
      return;
    }
    if (msg.type === "state") {
      this.writable = msg.writable === true;
      this.emit({
        phase: "open",
        terminalId: this.id,
        writable: this.writable,
        cols: typeof msg.cols === "number" ? msg.cols : undefined,
        rows: typeof msg.rows === "number" ? msg.rows : undefined,
        state: typeof msg.state === "string" ? msg.state : undefined,
        exitCode: typeof msg.exit_code === "number" ? msg.exit_code : null,
        origin: typeof msg.origin === "string" ? msg.origin : "",
        control: typeof msg.control === "string" ? msg.control : "",
        sandboxMode: typeof msg.sandbox_mode === "string" ? msg.sandbox_mode : "",
        agentReleased: msg.agent_released === true,
      });
      return;
    }
    if (msg.type === "exit") {
      // 关闭 socket 前刷掉解码器里残余的多字节字符：退出帧与输出可能粘在同一批里。
      const tail = this.decoder.decode();
      if (tail) this.handlers.onOutput(tail);
      this.ended = true;
      this.writable = false;
      this.stopPing();
      this.clearRetry();
      this.emit({
        phase: "exited",
        code: typeof msg.code === "number" ? msg.code : 0,
        terminalId: this.id,
        writable: false,
      });
      this.closeSocket();
      return;
    }
    if (msg.type === "error") {
      const tail = this.decoder.decode();
      if (tail) this.handlers.onOutput(tail);
      this.ended = true;
      this.writable = false;
      this.stopPing();
      this.clearRetry();
      const missing = msg.reason === "missing";
      this.emit({
        phase: missing ? "missing" : "error",
        message: msg.message ?? "终端错误",
        terminalId: this.id,
        writable: false,
      });
      this.closeSocket();
      return;
    }
  }

  private scheduleReconnect(): void {
    if (this.closedByUs || this.ended) return;
    this.clearRetry();
    this.emit({ phase: "reconnecting", terminalId: this.id, writable: false });
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, RECONNECT_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.closedByUs || this.ended || this.ws) return;
      this.openSocket();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private closeSocket(): void {
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, "client closed");
      } catch {
        /* 浏览器可能已经在关闭流程里 */
      }
    }
  }

  /** 当前连接请求接管输入权。 */
  takeover(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "takeover" }));
  }

  sendInput(data: string, typed = false): void {
    if (!data || !this.writable) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(typed ? { type: "input", data, typed: true } : { type: "input", data }));
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    if (!this.writable) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  private startPing(): void {
    this.stopPing();
    // 空闲终端没有输出，靠 ping 让中间层/浏览器保持连接活跃。
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState !== WebSocket.OPEN) return;
      // 只发 ping 不判活的话，半开连接（NAT 超时、手机丢网）不会触发 onclose：
      // 界面一直显示「已连接」，而 PTY 输出与输入两边都静默失效。
      if (Date.now() - this.lastMessageAt > TERMINAL_STALE_MS) {
        this.ws.close(4000, "heartbeat timeout");
        return;
      }
      this.ws.send(JSON.stringify({ type: "ping" }));
    }, 25_000);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  /** 解除附着（不结束服务端终端）；组件卸载时调用。 */
  close(): void {
    this.closedByUs = true;
    this.stopPing();
    this.clearRetry();
    this.closeSocket();
  }
}
