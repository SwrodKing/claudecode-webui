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
import type { BotBinding, BotDefaults, BotInfo, BotsPayload } from "../transport/types";

const EMPTY: BotsPayload = { bots: [], platforms: [] };

/** 后端保证返回数组，异常响应也不能把界面打白。 */
export function normalizeBots(p: BotsPayload | null): BotsPayload {
  if (!p) return EMPTY;
  return {
    bots: Array.isArray(p.bots)
      ? p.bots.map((b) => ({
          ...b,
          defaults: b.defaults ?? {},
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
}

/** 覆盖某个聊天的工作区（其余仍跟机器人默认走）。 */
export interface BindInput {
  chat_id: string;
  kind: string;
  title: string;
  workspace: string;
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

  setError: (msg) => set({ error: msg }),
}));
