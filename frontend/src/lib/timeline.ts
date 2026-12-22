import type { Item, ToolItem } from "./model";
import type {
  TimelineCounts,
  TimelineParts,
  TimelineStatus,
  TimelineTask,
  TimelineTree,
} from "../transport/types";

/** 时间线 MCP 的五个工具名（与后端 `TimelineMCPServer` 对齐）。 */
export const TIMELINE_TOOLS = {
  tree: "mcp__ccweb-timeline__timeline_tree",
  tasks: "mcp__ccweb-timeline__timeline_tasks",
  pull: "mcp__ccweb-timeline__timeline_pull",
  read: "mcp__ccweb-timeline__timeline_read",
  reply: "mcp__ccweb-timeline__timeline_reply",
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

/* ------------------------------------------------- 其它三个时间线工具的结果解析 */

type RawRecord = Record<string, unknown>;

function recordOf(value: unknown): RawRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RawRecord) : null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberOr(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function statusOr(value: unknown): TimelineStatus {
  switch (value) {
    case "pending":
    case "active":
    case "paused":
    case "blocked":
    case "done":
    case "retired":
      return value;
    default:
      return "pending";
  }
}

function countsOr(value: unknown): TimelineCounts {
  const raw = recordOf(value) ?? {};
  return {
    total: numberOr(raw.total),
    done: numberOr(raw.done),
    active: numberOr(raw.active),
    pending: numberOr(raw.pending),
    blocked: numberOr(raw.blocked),
    paused: numberOr(raw.paused),
  };
}

/** 工具结果里的树信息：既可能是 TreeSummary（无任务），也可能是 TreeView（带 tasks/parts）。 */
export interface TimelineToolTree {
  id: string;
  title: string;
  progress: number;
  status: TimelineStatus;
  counts: TimelineCounts;
  description?: string;
  parts?: TimelineParts;
  tasks?: TimelineTask[];
}

function toolTreeOf(value: unknown): TimelineToolTree | null {
  const raw = recordOf(value);
  if (!raw) return null;
  const id = textOf(raw.id);
  const title = textOf(raw.title);
  if (id === "" && title === "") return null;
  const partsRaw = recordOf(raw.parts);
  let tasks: TimelineTask[] | undefined;
  if (Array.isArray(raw.tasks)) {
    tasks = raw.tasks
      .map(toolTaskOf)
      .filter((task): task is TimelineTask => task !== null);
  }
  return {
    id,
    title,
    progress: numberOr(raw.progress),
    status: statusOr(raw.status),
    counts: countsOr(raw.counts),
    ...(textOf(raw.description) !== "" ? { description: textOf(raw.description) } : {}),
    ...(partsRaw ? { parts: timelinePartsOf(partsRaw) } : {}),
    ...(tasks ? { tasks } : {}),
  };
}

function toolTreeListOf(value: unknown): TimelineToolTree[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(toolTreeOf)
    .filter((tree): tree is TimelineToolTree => tree !== null);
}

function toolTaskOf(value: unknown): TimelineTask | null {
  const raw = recordOf(value);
  if (!raw) return null;
  const id = textOf(raw.id);
  if (id === "") return null;
  const doneRaw = Array.isArray(raw.done) ? raw.done : [];
  const partsRaw = recordOf(raw.parts) ?? {};
  return {
    id,
    parent: typeof raw.parent === "string" ? raw.parent : null,
    title: textOf(raw.title),
    status: statusOr(raw.status),
    done: [numberOr(doneRaw[0]), numberOr(doneRaw[1])],
    weight: numberOr(raw.weight, 1),
    progress: numberOr(raw.progress),
    parts: timelinePartsOf(partsRaw),
    group: raw.group === true,
    ...(textOf(raw.description) !== "" ? { description: textOf(raw.description) } : {}),
    ...(textOf(raw.note) !== "" ? { note: textOf(raw.note) } : {}),
    ...(textOf(raw.details) !== "" ? { details: textOf(raw.details) } : {}),
    ...(typeof raw.updated_at === "number" ? { updated_at: raw.updated_at } : {}),
  };
}

function toolTaskListOf(value: unknown): TimelineTask[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(toolTaskOf)
    .filter((task): task is TimelineTask => task !== null);
}

export interface TimelineTreeResult {
  activeTreeId: string;
  tree: TimelineToolTree | null;
  trees: TimelineToolTree[];
}

/** 解析 `timeline_tree` 的结果（start / select）。认不出返回 null。 */
export function parseTimelineTreeResult(result: string | undefined): TimelineTreeResult | null {
  const parsed = parseTimelineToolResult(result);
  if (!parsed) return null;
  const raw = parsed as RawRecord;
  if (!("active_tree_id" in raw) && !("trees" in raw) && !("tree" in raw)) return null;
  return {
    activeTreeId: textOf(raw.active_tree_id),
    tree: toolTreeOf(raw.tree),
    trees: toolTreeListOf(raw.trees),
  };
}

export type TimelineReadResult =
  | { kind: "full"; activeTreeId: string; tree: TimelineToolTree | null; trees: TimelineToolTree[] }
  | { kind: "task"; tree: TimelineToolTree | null; task: TimelineTask }
  | { kind: "filter"; tree: TimelineToolTree | null; tasks: TimelineTask[]; total: number; hasMore: boolean };

/** 解析 `timeline_read` 的三种结果形态：整棵树 / 单个任务详情 / 按状态过滤。 */
export function parseTimelineReadResult(result: string | undefined): TimelineReadResult | null {
  const parsed = parseTimelineToolResult(result);
  if (!parsed) return null;
  const raw = parsed as RawRecord;
  if ("task" in raw) {
    const task = toolTaskOf(raw.task);
    if (!task) return null;
    return { kind: "task", tree: toolTreeOf(raw.tree), task };
  }
  if ("tasks" in raw) {
    if (!Array.isArray(raw.tasks)) return null;
    const tasks = toolTaskListOf(raw.tasks);
    return {
      kind: "filter",
      tree: toolTreeOf(raw.tree),
      tasks,
      total: numberOr(raw.total, tasks.length),
      hasMore: raw.has_more === true,
    };
  }
  if ("active_tree_id" in raw || "trees" in raw || "tree" in raw) {
    return {
      kind: "full",
      activeTreeId: textOf(raw.active_tree_id),
      tree: toolTreeOf(raw.tree),
      trees: toolTreeListOf(raw.trees),
    };
  }
  return null;
}

export interface TimelinePullTask {
  id: string;
  title: string;
  status: TimelineStatus;
  progress: number;
  done: [number, number];
  note?: string;
}

export interface TimelinePullResult {
  tree: TimelineToolTree | null;
  next: string;
  counts: TimelineCounts;
  tasks: TimelinePullTask[];
  total: number;
  hasMore: boolean;
}

function pullTaskOf(value: unknown): TimelinePullTask | null {
  const task = toolTaskOf(value);
  if (!task) return null;
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    progress: task.progress,
    done: task.done,
    ...(task.note ? { note: task.note } : {}),
  };
}

/** 解析 `timeline_pull` 的结果（下一步建议 + 待办叶子任务）。认不出返回 null。 */
export function parseTimelinePullResult(result: string | undefined): TimelinePullResult | null {
  const parsed = parseTimelineToolResult(result);
  if (!parsed) return null;
  const raw = parsed as RawRecord;
  if (typeof raw.next !== "string") return null;
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.map(pullTaskOf).filter((task): task is TimelinePullTask => task !== null)
    : [];
  return {
    tree: toolTreeOf(raw.tree),
    next: raw.next,
    counts: countsOr(raw.counts),
    tasks,
    total: numberOr(raw.total, tasks.length),
    hasMore: raw.has_more === true,
  };
}

/** 时间线工具的入参读取（只取展示需要的标量字段，其余字段仍由 InputBody 兜底）。 */
export interface TimelineReplyResult {
  annotation: string;
  resolved: boolean;
  replied?: boolean;
  planState?: string;
}

/** 解析 `timeline_reply` 的结果：{annotation, resolved?, replied?, planState?}。认不出返回 null。 */
export function parseTimelineReplyResult(result: string | undefined): TimelineReplyResult | null {
  const parsed = parseTimelineToolResult(result);
  if (!parsed) return null;
  const raw = parsed as RawRecord;
  const annotation = textOf(raw.annotation).trim();
  if (!annotation) return null;
  return {
    annotation,
    resolved: raw.resolved === true,
    ...(raw.replied === true ? { replied: true } : {}),
    ...(typeof raw.planState === "string" && raw.planState !== "" ? { planState: raw.planState } : {}),
  };
}


/**
 * 时间线讨论 / 暂停继续请求是作为一条用户消息投进对话的：模型需要「目标 / 回复引用 /
 * 请求 / 内容 / 处理指引」全部上下文，但气泡里只该显示用户真正写的那段「内容」。
 * 这里从包装文本里摘出内容；不是时间线包装消息时返回 null（调用方原样显示）。
 */
const TIMELINE_PROMPT_HEADER = "时间线 · 用户留言";
const TIMELINE_PROMPT_CONTENT = "\n内容：";
const TIMELINE_PROMPT_TAIL = "\n请在安全节点处理这条用户留言：";

export function timelinePromptContent(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(TIMELINE_PROMPT_HEADER)) return null;
  const start = trimmed.indexOf(TIMELINE_PROMPT_CONTENT);
  if (start < 0) return null;
  const rest = trimmed.slice(start + TIMELINE_PROMPT_CONTENT.length);
  const end = rest.indexOf(TIMELINE_PROMPT_TAIL);
  const content = (end >= 0 ? rest.slice(0, end) : rest).trim();
  return content;
}

export function timelineInputText(input: unknown, key: string): string {
  const raw = recordOf(input);
  return raw ? textOf(raw[key]).trim() : "";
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
