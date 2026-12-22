// Tasks API 工具卡片（TaskCreate / TaskUpdate / TaskGet / TaskList）与整份快照
// 任务清单工具（TodoWrite / mcp__ccweb__todo_write）的数据解析（纯函数）。
//
// 为什么单独一份：这四条调用在 `lib/tasks.ts` 里已经被扫过一遍（那是**整个对话的
// 任务清单投影**），而卡片要回答的是**这一次调用做了什么**——两个问题、两份口径。
// 混在 `tasks.ts` 里会变成「改投影顺手改了卡片」或者反过来。
//
// 状态字段优先读 `tool_use_result` 的结构化字段（`tool.task` / `taskId` /
// `statusChange` / `tasks`），缺失时才解析 CLI 的结果文案。两种形状都是实测的（2.1.346）：
//   - TaskCreate：`Task #<id> created successfully: <subject>`，
//     `structured = {task: {id, subject, description}}`；
//   - TaskUpdate：`Updated task #<id> status` / `Updated task #<id> blockedBy`，
//     `structured = {success, taskId, updatedFields, statusChange?}`；
//   - TaskGet：`Task #<id>: <subject>\nStatus: completed\nDescription: …`，
//     `structured = {task: {id, subject, description, status, blocks, blockedBy}}`；
//   - TaskList：`#1 [in_progress] 任务A` 一行一条，
//     `structured = {tasks: [{id, subject, status, blockedBy}]}`。
//
// 认不出的形状返回空值——调用方据此退回原文，**不猜**（与 `lib/webTools` 同一口径）。
import type { ToolItem } from "./model";
import { taskStatus, type TaskStatus } from "./tasks";

/** 一条任务在卡片上的投影（`description` 是 TaskGet / TaskCreate 带的长描述）。 */
export interface TaskView {
  id: string;
  subject: string;
  status: TaskStatus;
  activeForm?: string;
  blockedBy: string[];
  description?: string;
  /** TaskUpdate 变更过的字段（`status` / `blockedBy` / `subject` …）。 */
  changed?: string[];
  /** `statusChange.from`（TaskUpdate 的结构化字段给的旧状态）。 */
  from?: TaskStatus;
  /** TaskUpdate 的 `status: "deleted"`（删除这条任务）。 */
  deleted?: boolean;
}

function rec(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(str).filter(Boolean) : [];
}

const CREATED_RE = /^Task #(\S+) created successfully/m;
const UPDATED_RE = /^Updated task #(\S+)/m;
const LIST_LINE_RE = /^#(\S+)\s+\[(pending|in_progress|completed)\]\s+(.+?)(?:\s+\[blocked by ([^\]]*)\])?\s*$/;

function parseBlocked(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.replace(/^#/, "").trim())
    .filter(Boolean);
}

/** `TaskCreate` 的结果：建出来的那条任务（拿不到 id 时返回 null）。 */
export function taskCreateOf(item: ToolItem): TaskView | null {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured);
  const task = rec(structured?.task);
  const id = str(task?.id) || str(structured?.taskId) || (item.result ?? "").match(CREATED_RE)?.[1] || "";
  if (id === "") return null;
  const subject = str(task?.subject) || str(input.subject) || str(input.description);
  if (subject === "") return null;
  const description = str(task?.description) || str(input.description);
  return {
    id,
    subject,
    status: "pending",
    ...(str(input.activeForm) ? { activeForm: str(input.activeForm) } : {}),
    blockedBy: strList(input.blockedBy),
    ...(description !== "" ? { description } : {}),
  };
}

/**
 * `TaskUpdate` 的结果：改了哪条、改了什么。
 *
 * 拿不到 taskId 时返回 null（还没结果 / 被拒）。`status: "deleted"` 是删除：
 * 那时 `status` 没值（`taskStatus` 不认 `deleted`），只带 `id` 与 `deleted` 标记。
 */
export function taskUpdateOf(item: ToolItem): TaskView | null {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured);
  const id = str(input.taskId) || str(structured?.taskId) || (item.result ?? "").match(UPDATED_RE)?.[1] || "";
  if (id === "") return null;
  const change = rec(structured?.statusChange);
  const status = taskStatus(input.status) ?? taskStatus(change?.to);
  const deleted = str(input.status) === "deleted";
  const subject = str(input.subject) || str(structured?.subject);
  const blocked = strList(structured?.blockedBy);
  const added = strList(input.addBlockedBy);
  if (!deleted && subject === "" && status === undefined && added.length === 0 && strList(input.addBlocks).length === 0) {
    // 什么都没带：只有 id（比如结果被裁剪的老转录）——不猜它改了什么。
    return null;
  }
  return {
    id,
    subject,
    status: status ?? "pending",
    ...(deleted ? { deleted: true } : {}),
    ...(str(input.activeForm) ? { activeForm: str(input.activeForm) } : {}),
    // 依赖列表只有结构化结果才给（`blockedBy`）——入参里的是增量（`addBlockedBy`）。
    // 结构化那份优先；没有时退回入参里的增量（响应里的 `updatedFields` 会说
    // `blockedBy`，照它显示就够了，不去合并成「最终清单」——那是任务面板的事）。
    blockedBy: blocked.length > 0 ? blocked : added,
    ...(str(input.description) ? { description: str(input.description) } : {}),
    changed: [...strList(structured?.updatedFields), ...(status !== undefined ? ["status"] : [])].filter(
      (v, i, a) => a.indexOf(v) === i,
    ),
    ...(taskStatus(change?.from) ? { from: taskStatus(change?.from) } : {}),
  };
}


/** `TaskGet` 的结果：一条任务的完整详情。 */
export function taskGetOf(item: ToolItem): TaskView | null {
  const structured = rec(item.structured);
  const task = rec(structured?.task);
  if (task) {
    const id = str(task.id);
    const subject = str(task.subject);
    if (id === "" || subject === "") return null;
    return {
      id,
      subject,
      status: taskStatus(task.status) ?? "pending",
      blockedBy: strList(task.blockedBy),
      ...(str(task.description) ? { description: str(task.description) } : {}),
    };
  }
  // 退回解析结果文案：`Task #1: 验证依赖\nStatus: completed\nDescription: …`。
  const text = item.result ?? "";
  const head = /^Task #(\S+):\s*(.*)$/m.exec(text);
  if (!head) return null;
  const status = /^Status:\s*(.+)$/m.exec(text);
  const desc = /^Description:\s*([\s\S]*)$/m.exec(text);
  return {
    id: head[1] ?? "",
    subject: (head[2] ?? "").trim(),
    status: taskStatus(status?.[1]?.trim()) ?? "pending",
    blockedBy: [],
    ...(desc?.[1]?.trim() ? { description: desc[1].trim() } : {}),
  };
}

/** `TaskList` 的结果：清单快照（认不出时返回空数组）。 */
export function taskListOf(item: ToolItem): TaskView[] {
  const structured = rec(item.structured);
  if (Array.isArray(structured?.tasks)) {
    const out: TaskView[] = [];
    for (const entry of structured.tasks) {
      const t = rec(entry);
      if (!t) continue;
      const id = str(t.id);
      const subject = str(t.subject);
      if (id === "" || subject === "") continue;
      out.push({
        id,
        subject,
        status: taskStatus(t.status) ?? "pending",
        blockedBy: strList(t.blockedBy),
      });
    }
    return out;
  }
  const out: TaskView[] = [];
  for (const line of (item.result ?? "").split("\n")) {
    const m = line.trim().match(LIST_LINE_RE);
    if (!m) continue;
    out.push({
      id: m[1] ?? "",
      subject: (m[3] ?? "").trim(),
      status: (m[2] as TaskStatus) ?? "pending",
      blockedBy: parseBlocked(m[4] ?? ""),
    });
  }
  return out;
}

/** 整份任务清单快照里的一条（TodoWrite / mcp__ccweb__todo_write 的 todos 项）。 */
export interface TodoView {
  content: string;
  status: TaskStatus;
  activeForm?: string;
}

/**
 * `TodoWrite` / `mcp__ccweb__todo_write` 的入参快照：`{todos: [{content, status, activeForm}]}`。
 *
 * `todos` 不是数组时返回 null（调用方退回结果原文）；空数组是合法的「清空清单」，
 * 返回 []。缺少 content 的坏项跳过（与任务面板 `lib/tasks.ts` 的口径一致）。
 */
export function todoWriteOf(item: ToolItem): TodoView[] | null {
  const input = rec(item.input);
  if (!input || !Array.isArray(input.todos)) return null;
  const out: TodoView[] = [];
  for (const entry of input.todos) {
    const t = rec(entry);
    if (!t) continue;
    const content = str(t.content) || str(t.activeForm);
    if (content === "") continue;
    const activeForm = str(t.activeForm);
    out.push({
      content,
      status: taskStatus(t.status) ?? "pending",
      ...(activeForm !== "" ? { activeForm } : {}),
    });
  }
  return out;
}
