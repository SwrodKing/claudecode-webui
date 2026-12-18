// BOT 页的数据层：/api/bots 的读写都收敛在这里。
//
// 与 useMcpStore / useSkillsStore 同一条分层规矩：组件不直接 fetch，
// 页面只消费这里的状态。
//
// 语义：机器人在平台上被拉进群 / 有人私聊它之后，**消息直接就能用**——chat id
// 由平台事件带进来，工作区、权限、模型全部取机器人配置里的默认值。用户不需要
// 填任何 openid，也不需要为每个群建绑定。
import { create } from "zustand";
import { apiFetch } from "../lib/runtime";
import { errText } from "../lib/errors";
import type { BotAccess, BotBinding, BotDefaults, BotInfo, BotsPayload } from "../transport/types";

const EMPTY: BotsPayload = { bots: [], platforms: [] };

/** 后端保证返回数组，异常响应也不能把界面打白。 */
export function normalizeBots(p: BotsPayload | null): BotsPayload {
  if (!p) return EMPTY;
  return {
    bots: Array.isArray(p.bots)
      ? p.bots.map((b) => ({
          ...b,
          defaults: b.defaults ?? {},
          access: b.access ?? {},
          bindings: Array.isArray(b.bindings) ? b.bindings : [],
        }))
      : [],
    platforms: Array.isArray(p.platforms) ? p.platforms : [],
  };
}

export interface BotDraft {
  platform: string;
  label: string;
  app_id: string;
  secret: string;
  /** 只对飞书有意义：feishu / lark。 */
  domain?: string;
  enabled: boolean;
  defaults: BotDefaults;
  access?: BotAccess;
}

/** 覆盖某个聊天的工作区（其余仍跟机器人默认走）。 */
export interface BindInput {
  chat_id: string;
  kind: string;
  title: string;
  workspace: string;
}

/** 扫码绑定 / 登录的一次轮询结果（四个平台形状一致，字段各自用到一部分）。 */
export interface ScanBindStatus {
  status: string;
  done: boolean;
  message: string;
  /** expired 刷新 / 首次发起时给的新二维码链接。 */
  qrcode_url?: string;
  /** confirmed 之后才有：写回的 ilink_bot_id / bot_appid / client_id。 */
  bot_id?: string;
  app_id?: string;
  connected?: boolean;
  /** 服务端建议的轮询间隔（秒）：QQ / 钉钉 / 飞书是短轮询，微信是长轮询（无此字段）。 */
  interval?: number;
}

/** 扫码协议的三种形状：微信（长轮询）、QQ（2 秒短轮询）、钉钉/飞书（设备流短轮询）。 */
export type ScanBindKind = "weixin" | "qq" | "dingtalk" | "lark";

/** 扫码接口的路径（start 用 POST，poll 用 GET + query）。 */
export function scanBindPath(kind: ScanBindKind): string {
  switch (kind) {
    case "weixin":
      return "/api/bots/weixin/login";
    case "qq":
      return "/api/bots/qq/bind";
    case "dingtalk":
      return "/api/bots/dingtalk/bind";
    case "lark":
      return "/api/bots/lark/bind";
  }
}

/** 轮询间隔（毫秒）：微信是长轮询（服务端 hold 35 秒，回来就接着打），其余按间隔等。 */
export function scanBindIntervalMs(kind: ScanBindKind, intervalSeconds?: number): number {
  if (kind === "weixin") return 0; // 长轮询：不等
  // 服务端会给建议间隔（QQ 2 / 钉钉 2 / 飞书 5，飞书 slow_down 之后更大）；
  // 没给时按 2 秒兜底。
  return (intervalSeconds && intervalSeconds > 0 ? intervalSeconds : 2) * 1000;
}

/** 飞书用户身份授权（智能体代发）的一次轮询结果。 */
export interface LarkUserAuthStatus {
  status: string;
  done: boolean;
  message: string;
  /** 服务端建议的轮询间隔（秒）。 */
  interval?: number;
  /** 授权成功并已写回机器人。 */
  authorized?: boolean;
  enabled?: boolean;
  user_name?: string;
}

interface BotsState {
  data: BotsPayload;
  error: string | null;
  busy: boolean;

  load: () => Promise<void>;
  create: (draft: BotDraft) => Promise<boolean>;
  /** secret 留空 / 等于脱敏串时后端不会覆盖已存的密钥。 */
  update: (id: string, draft: BotDraft) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  /** 给某个聊天单独指定工作区（覆盖机器人默认）。 */
  bind: (botID: string, input: BindInput) => Promise<BotBinding | null>;
  unbind: (botID: string, bindingID: string) => Promise<boolean>;
  /** 发起扫码绑定 / 登录（四个平台共用），返回 session_id 与二维码链接。 */
  scanBindStart: (kind: ScanBindKind, botID: string) => Promise<{ session_id: string; qrcode_url: string } | null>;
  /** 轮询一次扫码状态；完成时后端会把凭据写回 botID 并重连。 */
  scanBindPoll: (kind: ScanBindKind, sessionID: string, botID: string) => Promise<ScanBindStatus | null>;
  /** 发起飞书用户身份授权（设备流），返回二维码链接。 */
  larkUserAuthStart: (botID: string) => Promise<{ session_id: string; qrcode_url: string; user_code?: string; interval?: number } | null>;
  /** 轮询一次飞书用户身份授权；成功时 token 已写回机器人。 */
  larkUserAuthPoll: (botID: string, sessionID: string) => Promise<LarkUserAuthStatus | null>;
  /** 开关「回答用授权用户身份发送（智能体代发）」。 */
  setLarkUserEnabled: (botID: string, enabled: boolean) => Promise<boolean>;
  /** 取消飞书用户身份授权（清掉 token）。 */
  clearLarkUserAuth: (botID: string) => Promise<boolean>;
  setError: (msg: string | null) => void;
}

function errorOf(e: unknown): string {
  return errText(e);
}

export const useBotsStore = create<BotsState>((set, get) => ({
  data: EMPTY,
  error: null,
  busy: false,

  load: async () => {
    try {
      const p = await apiFetch<BotsPayload>("/api/bots");
      set({ data: normalizeBots(p), error: null });
    } catch (e) {
      set({ error: errorOf(e) });
    }
  },

  create: async (draft) => {
    set({ busy: true, error: null });
    try {
      await apiFetch<BotInfo>("/api/bots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      await get().load();
      return true;
    } catch (e) {
      set({ error: errorOf(e), busy: false });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  update: async (id, draft) => {
    set({ busy: true, error: null });
    try {
      await apiFetch<BotInfo>(`/api/bots?id=${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      await get().load();
      return true;
    } catch (e) {
      set({ error: errorOf(e), busy: false });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  remove: async (id) => {
    set({ busy: true, error: null });
    try {
      await apiFetch(`/api/bots?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      await get().load();
      return true;
    } catch (e) {
      set({ error: errorOf(e), busy: false });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  bind: async (botID, input) => {
    set({ busy: true, error: null });
    try {
      const b = await apiFetch<BotBinding>("/api/bots/bind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bot_id: botID, ...input }),
      });
      await get().load();
      return b;
    } catch (e) {
      set({ error: errorOf(e), busy: false });
      return null;
    } finally {
      set({ busy: false });
    }
  },

  unbind: async (botID, bindingID) => {
    set({ busy: true, error: null });
    try {
      await apiFetch(
        `/api/bots/bind?bot_id=${encodeURIComponent(botID)}&id=${encodeURIComponent(bindingID)}`,
        { method: "DELETE" },
      );
      await get().load();
      return true;
    } catch (e) {
      set({ error: errorOf(e), busy: false });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  scanBindStart: async (kind, botID) => {
    set({ error: null });
    try {
      // 飞书的 start 要带 bot_id（决定用哪个账号域：feishu / lark）。
      const path =
        kind === "lark"
          ? `${scanBindPath(kind)}?bot_id=${encodeURIComponent(botID)}`
          : scanBindPath(kind);
      return await apiFetch<{ session_id: string; qrcode_url: string }>(path, { method: "POST" });
    } catch (e) {
      set({ error: errorOf(e) });
      return null;
    }
  },

  scanBindPoll: async (kind, sessionID, botID) => {
    try {
      const st = await apiFetch<ScanBindStatus>(
        `${scanBindPath(kind)}?session_id=${encodeURIComponent(sessionID)}&bot_id=${encodeURIComponent(botID)}`,
      );
      if (st.connected) await get().load();
      return st;
    } catch (e) {
      set({ error: errorOf(e) });
      return null;
    }
  },

  larkUserAuthStart: async (botID) => {
    set({ error: null });
    try {
      return await apiFetch<{ session_id: string; qrcode_url: string; user_code?: string; interval?: number }>(
        `/api/bots/lark/user-auth?bot_id=${encodeURIComponent(botID)}`,
        { method: "POST" },
      );
    } catch (e) {
      set({ error: errorOf(e) });
      return null;
    }
  },

  larkUserAuthPoll: async (botID, sessionID) => {
    try {
      const st = await apiFetch<LarkUserAuthStatus>(
        `/api/bots/lark/user-auth?session_id=${encodeURIComponent(sessionID)}&bot_id=${encodeURIComponent(botID)}`,
      );
      if (st.authorized) await get().load();
      return st;
    } catch (e) {
      set({ error: errorOf(e) });
      return null;
    }
  },

  setLarkUserEnabled: async (botID, enabled) => {
    set({ busy: true, error: null });
    try {
      await apiFetch(`/api/bots/lark/user-auth?bot_id=${encodeURIComponent(botID)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      await get().load();
      return true;
    } catch (e) {
      set({ error: errorOf(e) });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  clearLarkUserAuth: async (botID) => {
    set({ busy: true, error: null });
    try {
      await apiFetch(`/api/bots/lark/user-auth?bot_id=${encodeURIComponent(botID)}`, { method: "DELETE" });
      await get().load();
      return true;
    } catch (e) {
      set({ error: errorOf(e) });
      return false;
    } finally {
      set({ busy: false });
    }
  },

  setError: (msg) => set({ error: msg }),
}));
