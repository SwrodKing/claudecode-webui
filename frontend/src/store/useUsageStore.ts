// 「用量」页的数据层：/api/usage 的读写都收敛在这里。
//
// 与 useScheduleStore 同一套形状：组件不直接 fetch，页面的 loading / error 都由
// 这个 store 管。**不做轮询**——用量是离线统计（后端每 5 分钟扫一次转录），
// 页面打开时拉一次，用户点「立即统计」再拉一次就够；定时轮询只是让 NAS 每几秒
// 序列化一遍同样的 JSON。
import { create } from "zustand";
import { apiFetch } from "../lib/runtime";
import { errText } from "../lib/errors";

/** 一组 token 用量。字段名与后端 `usagestat.Usage` 的 JSON 一致（省一层映射）。 */
export interface UsageTotals {
  in: number;
  cr: number;
  cw: number;
  out: number;
  /** 思考 token（是 `out` 的子集，不是额外消耗）。 */
  think?: number;
  /** 计入的请求数（按 message.id 去重之后）。 */
  req: number;
}

export interface UsageModelRow {
  model: string;
  usage: UsageTotals;
}

export interface UsageHourRow {
  /** UTC 整点键 `2026030114`。 */
  hour: string;
  model?: string;
  usage: UsageTotals;
}

/** 一组工具调用（同工具 / 来源 / 模型等）的合计。 */
export interface ToolUsageGroup {
  tool: string;
  source: string;
  /** DeepSeek 搜索那一路：official（官方默认地址）或 relay（自建 / 中转）。 */
  endpoint?: string;
  model?: string;
  provider?: string;
  calls: number;
  images?: number;
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  /** 其中带上游上报 usage 的调用次数（0 = 上游未上报 token）。 */
  usage_calls?: number;
}

/** 内置 MCP 工具自己调上游 API 的统计（与对话 token 合计分开）。 */
export interface ToolUsage {
  calls: number;
  images?: number;
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  usage_calls?: number;
  groups?: ToolUsageGroup[] | null;
}

export interface UsageScanStatus {
  at?: string;
  files?: number;
  messages?: number;
  running?: boolean;
  error?: string;
}

export interface UsagePayload {
  from: string;
  to: string;
  enabled: boolean;
  total: UsageTotals;
  models: UsageModelRow[] | null;
  tools?: ToolUsage | null;
  hours?: UsageHourRow[] | null;
  earliest?: string;
  scan: UsageScanStatus;
}

export interface UsageSettings {
  enabled: boolean;
  tracking_since?: string;
  scan: UsageScanStatus;
  dir?: string;
}

/** 输入侧合计（含缓存读写）——「消耗」的口径。 */
export function inputOf(u: UsageTotals | undefined): number {
  if (!u) return 0;
  return (u.in ?? 0) + (u.cr ?? 0) + (u.cw ?? 0);
}

/** 输入侧 + 输出。 */
export function totalOf(u: UsageTotals | undefined): number {
  return inputOf(u) + (u?.out ?? 0);
}

/** 后端保证返回数组，但异常响应不能把界面打白。 */
function normalizeModels(p: UsagePayload | null): UsageModelRow[] {
  return Array.isArray(p?.models) ? p!.models : [];
}

interface UsageState {
  /** 当前查询结果（null = 还没查过）。 */
  data: UsagePayload | null;
  settings: UsageSettings | null;
  loading: boolean;
  error: string | null;

  load: (query: { from: number; to: number; groupHour?: boolean }) => Promise<void>;
  loadSettings: () => Promise<void>;
  setEnabled: (on: boolean) => Promise<boolean>;
  rescan: () => Promise<void>;
  /** 等后台扫描跑完（轮询 scan.running）。 */
  waitForScan: (timeoutMs?: number) => Promise<void>;
  setError: (msg: string | null) => void;
}

export const useUsageStore = create<UsageState>((set, get) => ({
  data: null,
  settings: null,
  loading: false,
  error: null,

  load: async ({ from, to, groupHour }) => {
    set({ loading: true });
    try {
      const q = new URLSearchParams({
        from: String(Math.floor(from)),
        to: String(Math.floor(to)),
      });
      if (groupHour) q.set("group", "hour");
      const data = await apiFetch<UsagePayload>(`/api/usage?${q.toString()}`);
      set({
        data: { ...data, models: normalizeModels(data) },
        error: null,
      });
    } catch (e) {
      set({ error: errText(e) });
    } finally {
      set({ loading: false });
    }
  },

  loadSettings: async () => {
    try {
      const settings = await apiFetch<UsageSettings>("/api/usage/settings");
      set({ settings });
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  setEnabled: async (on) => {
    try {
      const settings = await apiFetch<UsageSettings>("/api/usage/settings", {
        method: "POST",
        body: JSON.stringify({ enabled: on }),
      });
      set({ settings, error: null });
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    }
  },

  rescan: async () => {
    try {
      const scan = await apiFetch<UsageScanStatus>("/api/usage/rescan", { method: "POST" });
      const s = get().settings;
      if (s) set({ settings: { ...s, scan } });
      set({ error: null });
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  /**
   * 等后台扫描跑完（轮询 `/api/usage/settings` 的 `scan.running`）。
   *
   * **必须等**：`/api/usage/rescan` 只是把任务丢进 goroutine 就返回（`running: true`），
   * 而首次全扫要几秒。不等的话前端立刻重查 `/api/usage`，读到的是**扫描前**的账本——
   * 用户点完「开启统计」看到的还是空页面，以为没生效，得自己再点一次刷新
   * （实测踩过）。这里等它收尾，再由调用方重查用量。
   *
   * 超时兜底 60 秒：真的卡住时不要把界面一直挂在 loading 上（按钮已禁用），
   * 宁可让用户看到「上次统计」还是旧时刻、再点一次。
   */
  waitForScan: async (timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    // 先给后端一点时间把 running 置起来：rescan 刚返回时那一帧可能还没落。
    await new Promise((r) => setTimeout(r, 150));
    while (Date.now() < deadline) {
      const settings = await apiFetch<UsageSettings>("/api/usage/settings").catch(() => null);
      if (!settings) return;
      set({ settings });
      if (!settings.scan.running) return;
      await new Promise((r) => setTimeout(r, 400));
    }
  },

  setError: (msg) => set({ error: msg }),
}));
