import type { Item, ToolItem } from "./model";
import type {
  TimelineCounts,
  TimelineParts,
  TimelineStatus,
  TimelineTask,
  TimelineTree,
} from "../transport/types";

/** 时间线 MCP 的四个工具名（与后端 `TimelineMCPServer` 对齐）。 */
export const TIMELINE_TOOLS = {
  tree: "mcp__ccweb-timeline__timeline_tree",
  tasks: "mcp__ccweb-timeline__timeline_tasks",
  pull: "mcp__ccweb-timeline__timeline_pull",
  read: "mcp__ccweb-timeline__timeline_read",
} as const;

export const TIMELINE_PREFIX = "mcp__ccweb-timeline__";

const STATUS_LABELS: Record<TimelineStatus, { zh: string; en: string }> = {
  pending: { zh: "待开始", en: "To do" },
  active: { zh: "进行中", en: "In progress" },
  paused: { zh: "已暂停", en: "Paused" },
  blocked: { zh: "已阻塞", en: "Blocked" },
  done: { zh: "已完成", en: "Done" },
  retired: { zh: "已移出计划", en: "Retired" },
};

export function timelineStatusLabel(status: string, t: (zh: string, en?: string) => string): string {
  const item = STATUS_LABELS[status as TimelineStatus];
  return item ? t(item.zh, item.en) : status;
}

/** 与 DSH 一致：未完成时按小数位把 100% 卡在 100% − 1 个最小单位，避免“未完成却 100%”。 */
export function formatTimelineProgress(value: number, decimals = 2): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const percent = clamped * 100;
  const capped = clamped < 1 ? Math.min(percent, 100 - 10 ** -decimals) : 100;
  return String(Number(capped.toFixed(decimals)));
}

export function formatTimelineWeight(weight: number): string {
  if (!Number.isFinite(weight)) return "1";
  return String(Number(weight.toFixed(2)));
}

export function emptyTimelineParts(): TimelineParts {
  return { done: 0, active: 0, pending: 0, blocked: 0 };
}

export function emptyTimelineCounts(): TimelineCounts {
  return { total: 0, done: 0, active: 0, pending: 0, blocked: 0, paused: 0 };
}

export interface TimelineTaskNode {
  task: TimelineTask;
  children: TimelineTaskNode[];
}

/** 把后端返回的扁平任务列表按 parent 装回树，保持原顺序（已 retired 的不显示）。 */
export function buildTimelineTree(tasks: readonly TimelineTask[]): TimelineTaskNode[] {
  const visible = tasks.filter((task) => task.status !== "retired");
  const nodes = new Map<string, TimelineTaskNode>();
  for (const task of visible) nodes.set(task.id, { task, children: [] });
  const roots: TimelineTaskNode[] = [];
  for (const task of visible) {
    const node = nodes.get(task.id)!;
    const parent = task.parent ? nodes.get(task.parent) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** 任务树进度条 / 侧栏需要的总占比（缺字段的老数据按 0 兜底）。 */
export function timelinePartsOf(value: Partial<TimelineParts> | undefined): TimelineParts {
  return {
    done: value?.done ?? 0,
    active: value?.active ?? 0,
    pending: value?.pending ?? 0,
    blocked: value?.blocked ?? 0,
  };
}

export interface TimelineToolResult {
  tree?: {
    id?: string;
    title?: string;
    progress?: number;
    status?: TimelineStatus;
    counts?: Partial<TimelineCounts>;
  };
  receipt?: TimelineReceipt | null;
  [key: string]: unknown;
}

export interface TimelineReceiptTask {
  id: string;
  title: string;
  note?: string;
  status: TimelineStatus;
  before: number;
  after: number;
}

export interface TimelineReceipt {
  version: number;
  tree_id: string;
  tree_title: string;
  at: number;
  previous_at?: number;
  before: number;
  after: number;
  total: number;
  tasks: TimelineReceiptTask[];
}

/** 解析 timeline_* 工具结果里的 JSON；认不出时返回 null（卡片退回原文）。 */
export function parseTimelineToolResult(result: string | undefined): TimelineToolResult | null {
  if (!result) return null;
  try {
    const parsed = JSON.parse(result) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as TimelineToolResult;
  } catch {
    return null;
  }
}

export function timelineReceiptOf(item: ToolItem): TimelineReceipt | null {
  const parsed = parseTimelineToolResult(item.result);
  const receipt = parsed?.receipt;
  if (!receipt || typeof receipt !== "object") return null;
  if (typeof receipt.before !== "number" || typeof receipt.after !== "number") return null;
  if (!Array.isArray(receipt.tasks)) return null;
  return receipt;
}

/**
 * 当前对话里时间线工具调用的「结果版本」签名。
 *
 * 后端没有额外推时间线变更事件：工具结果本来就会作为消息帧同步到所有设备，
 * 前端看到签名变化后重新拉一次 `/api/timeline` 即可（打开对话时也会拉一份）。
 */
export function timelineToolSignal(items: readonly Item[] | undefined): string {
  if (!items || items.length === 0) return "";
  // 从后往前找最近一次 timeline 工具调用：新结果到达一定发生在最近的那一条上，
  // 找到就停，避免长对话里每个流式帧都扫完整份 items。
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind !== "tool" || !item.name.startsWith(TIMELINE_PREFIX)) continue;
    return `${item.toolUseId}:${item.doneAt ?? 0}:${item.result?.length ?? 0}:${item.isError ? 1 : 0}`;
  }
  return "";
}

/** 侧栏 / 进度条按 active_tree_id 取树，找不到时回落到第一棵。 */
export function activeTimelineTree(
  trees: readonly TimelineTree[] | undefined,
  activeTreeId: string | undefined,
): TimelineTree | null {
  if (!trees || trees.length === 0) return null;
  return trees.find((tree) => tree.id === activeTreeId) ?? trees[0] ?? null;
}
