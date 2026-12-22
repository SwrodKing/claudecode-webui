// 时间线视图的数据层：按对话缓存 GET /api/timeline 的结果。
//
// 刷新时机有两条：打开/切换对话时拉一次；当前对话里出现新的 timeline_* 工具结果时
// 重新拉一次（工具结果本来就会同步到所有设备，不需要后端再推一条时间线事件）。
// 同一条对话的并发请求共享在途 Promise；但期间如果又来了新的刷新请求，会记一次
// pending reload，等当前请求结束后补拉一次——否则新的工具结果恰好落在旧请求
// 还没结束时，这次刷新会被吞掉，界面停在旧任务树。
import { create } from "zustand";
import { apiFetch } from "../lib/runtime";
import type {
  TimelineAnnotation,
  TimelineReport,
  TimelineResponse,
  TimelineTree,
} from "../transport/types";

export interface TimelineEntry {
  enabled: boolean;
  trees: TimelineTree[];
  annotations: TimelineAnnotation[];
  reports: TimelineReport[];
  reportsEnabled: boolean;
  lastError: string;
  activeTreeId: string;
  updatedAt?: number;
  loading: boolean;
  error: string;
  loaded: boolean;
}

interface TimelineState {
  entries: Record<string, TimelineEntry | undefined>;
  load: (sessionId: string) => Promise<void>;
}

const inflight = new Map<string, Promise<void>>();
const pendingReload = new Set<string>();
const seqs = new Map<string, number>();

function emptyEntry(): TimelineEntry {
  return {
    enabled: false,
    trees: [],
    annotations: [],
    reports: [],
    reportsEnabled: false,
    lastError: "",
    activeTreeId: "",
    loading: false,
    error: "",
    loaded: false,
  };
}

export const useTimelineStore = create<TimelineState>((set, get) => ({
  entries: {},
  load: (sessionId) => {
    if (!sessionId) return Promise.resolve();
    const existing = inflight.get(sessionId);
    if (existing) {
      // 旧请求还在路上：标记一次补拉，等它结束（成功或失败）后重新拉一次。
      pendingReload.add(sessionId);
      return existing;
    }
    const seq = (seqs.get(sessionId) ?? 0) + 1;
    seqs.set(sessionId, seq);
    set((state) => ({
      entries: {
        ...state.entries,
        [sessionId]: {
          ...(state.entries[sessionId] ?? emptyEntry()),
          loading: true,
          error: "",
        },
      },
    }));
    const run = (async () => {
      try {
        const res = await apiFetch<TimelineResponse>(
          `/api/timeline?conversation=${encodeURIComponent(sessionId)}`,
        );
        if (seqs.get(sessionId) !== seq) return;
        set((state) => ({
          entries: {
            ...state.entries,
            [sessionId]: {
              enabled: Boolean(res.enabled),
              trees: Array.isArray(res.trees) ? res.trees : [],
              annotations: Array.isArray(res.annotations) ? res.annotations : [],
              reports: Array.isArray(res.reports) ? res.reports : [],
              reportsEnabled: Boolean(res.reports_enabled),
              lastError: res.last_error ?? "",
              activeTreeId: res.active_tree_id ?? "",
              updatedAt: res.updated_at,
              loading: false,
              error: "",
              loaded: true,
            },
          },
        }));
      } catch (reason) {
        if (seqs.get(sessionId) !== seq) return;
        const message = reason instanceof Error ? reason.message : String(reason);
        set((state) => ({
          entries: {
            ...state.entries,
            [sessionId]: {
              ...(state.entries[sessionId] ?? emptyEntry()),
              loading: false,
              error: message,
              loaded: true,
            },
          },
        }));
      }
    })();
    inflight.set(sessionId, run);
    void run.finally(() => {
      if (inflight.get(sessionId) === run) inflight.delete(sessionId);
      if (pendingReload.delete(sessionId)) void get().load(sessionId);
    });
    return run;
  },
}));

/** 删除对话时清掉对应的时间线缓存（避免旧会话条目一直留在内存里）。 */
export function dropTimelineEntry(sessionId: string): void {
  useTimelineStore.setState((state) => {
    if (!state.entries[sessionId]) return state;
    const entries = { ...state.entries };
    delete entries[sessionId];
    return { entries };
  });
}

/** `/clear` 换会话 id 时把缓存条目一起搬走。 */
export function rekeyTimelineEntry(from: string, to: string): void {
  if (!from || !to || from === to) return;
  useTimelineStore.setState((state) => {
    const entry = state.entries[from];
    if (!entry) return state;
    const entries = { ...state.entries };
    delete entries[from];
    entries[to] = entry;
    return { entries };
  });
}
