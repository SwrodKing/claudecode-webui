// 任务清单系列卡片：Tasks API 四条（`TaskCreate` / `TaskUpdate` / `TaskGet` / `TaskList`）
// 与整份快照工具（`TodoWrite` / `mcp__ccweb__todo_write`）。
//
// 为什么要有专属卡片：兜底卡片会把入参摊成小块、结果整段塞进 `<pre>`——
//   - `TaskCreate` 的 `{subject, description, activeForm}` 里真正要看的是「建了哪条」；
//   - `TaskUpdate` 的 `status` 是 `pending` / `in_progress` / `completed` / `deleted`，
//     读者得自己在脑子里把 `statusChange: {from, to}` 翻成「从待完成改成进行中」；
//   - `TaskList` 的结果（`#1 [in_progress] 任务A`）是 CLI 的排版文本，中文界面上
//     把 `in_progress` 原样摆出来像一串日志；
//   - `todo_write` 的入参是一整份 `todos` JSON，按原始 JSON 摆出来等于把列表藏进代码块。
// 卡片共用一份 `lib/taskTools` 的解析（纯函数、带单测）——它们的状态词表与结果
// 形状都来自实测（2.1.346），两侧对不上时退回原文、不猜。
import type { ToolItem } from "../../lib/model";
import {
  taskCreateOf,
  taskGetOf,
  taskListOf,
  taskUpdateOf,
  todoWriteOf,
  type TaskView,
  type TodoView,
} from "../../lib/taskTools";
import type { TaskStatus } from "../../lib/tasks";
import { useT } from "../../lib/i18n";
import { IconChecklist } from "../common/Icons";
import { StateDot } from "../common/StateDot";
import { Collapsible } from "../common/Collapsible";
import { ToolResultBlock } from "./McpBody";
import { ToolShell, type ToolStatus } from "./ToolShell";

type T = (zh: string, en?: string) => string;

/** 任务状态的人话（与任务面板 `TaskPanel` 同一套措辞）。 */
function statusLabel(status: TaskStatus, t: T): string {
  return t(
    { completed: "已完成", in_progress: "进行中", pending: "待完成" }[status],
    { completed: "done", in_progress: "in progress", pending: "to do" }[status],
  );
}

/** 状态色（与任务面板同一套：进行中转圈、完成绿点、待完成灰点）。 */
function statusDot(status: TaskStatus) {
  return status === "in_progress" ? "ongoing" : status === "completed" ? "done" : "off";
}

/** 一条任务的行：`● #id 标题 … 等待 #n · 状态`。四张卡共用。 */
function TaskRow({ task, status }: { task: TaskView; status?: TaskStatus }) {
  const t = useT();
  const st = status ?? task.status;
  return (
    <div className="flex min-w-0 items-start gap-2 chat-secondary leading-snug">
      <span className="mt-[3px] flex shrink-0" aria-hidden="true">
        <StateDot state={statusDot(st)} size={st === "in_progress" ? 12 : 10} />
      </span>
      <span className="shrink-0 font-mono chat-caption text-faint">#{task.id}</span>
      {task.subject !== "" && (
        <span
          className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${
            st === "completed" ? "text-faint" : st === "in_progress" ? "text-ink" : "text-muted"
          }`}
        >
          {task.subject}
        </span>
      )}
      {task.subject === "" && <span className="min-w-0 flex-1" />}
      {task.blockedBy.length > 0 && st !== "completed" && (
        <span className="shrink-0 chat-caption text-faint">
          {t(`等待 #${task.blockedBy.join(", #")}`, `waiting on #${task.blockedBy.join(", #")}`)}
        </span>
      )}
      <span className={`shrink-0 chat-caption ${st === "in_progress" ? "text-brand" : "text-faint"}`}>
        {statusLabel(st, t)}
      </span>
    </div>
  );
}

/** `statusChange.from` 那一档的旧状态文案（`待完成 → 进行中`）。 */
function changeOf(task: TaskView, t: T): string {
  if (task.deleted) return t("已删除", "Deleted");
  if (task.from && task.status && task.from !== task.status) {
    return `${statusLabel(task.from, t)} → ${statusLabel(task.status, t)}`;
  }
  if (task.changed && task.changed.includes("blockedBy")) {
    const ids = task.blockedBy.map((id) => `#${id}`).join(", ");
    return ids !== "" ? t(`等待 #${task.blockedBy.join(", #")}`, `waiting on #${ids}`) : t("改依赖", "Changed deps");
  }
  return task.status ? statusLabel(task.status, t) : "";
}

/* ----------------------------------------------------------------- TaskCreate */

export function taskCreateTitle(item: ToolItem, t: T): string {
  const task = taskCreateOf(item);
  return task ? `${t("新建任务", "New task")} #${task.id} ${task.subject}` : t("新建任务", "New task");
}

export function taskCreateStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("创建中…", "Creating…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  return { label: t("已创建", "Created"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function TaskCreateBody({ item }: { item: ToolItem }) {
  const t = useT();
  const task = taskCreateOf(item);
  if (!task) {
    return (
      <div className="space-y-2 px-3 py-2.5">
        <ToolResultBlock item={item} text={item.result ?? ""} />
      </div>
    );
  }
  return (
    <div className="space-y-2 px-3 py-2.5">
      <TaskRow task={task} />
      {task.description && task.description !== task.subject && (
        <p className="chat-secondary leading-relaxed text-ink-2">{task.description}</p>
      )}
      {task.activeForm && task.activeForm !== task.subject && (
        <div className="chat-caption text-faint">{t(`进行中显示：${task.activeForm}`, `Shown while in progress: ${task.activeForm}`)}</div>
      )}
    </div>
  );
}

export function TaskCreateCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconChecklist size={14} />}
      title={taskCreateTitle(item, t)}
      status={taskCreateStatus(item, t)}
    >
      <TaskCreateBody item={item} />
    </ToolShell>
  );
}

/* ----------------------------------------------------------------- TaskUpdate */

export function taskUpdateTitle(item: ToolItem, t: T): string {
  const task = taskUpdateOf(item);
  if (!task) return t("更新任务", "Update task");
  const change = changeOf(task, t);
  return change !== "" ? `${t("更新任务", "Update task")} #${task.id} · ${change}` : `${t("更新任务", "Update task")} #${task.id}`;
}

export function taskUpdateStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("更新中…", "Updating…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  const task = taskUpdateOf(item);
  if (task?.deleted) return { label: t("已删除", "Deleted"), className: "bg-panel-strong text-muted", tone: "ok" };
  return { label: t("已更新", "Updated"), className: "bg-panel-strong text-muted", tone: "ok" };
}

/** `TaskUpdate` 的 `updatedFields` → 人话字段名。认不出的原样摆字段名（不猜）。 */
function changedLabel(field: string, t: T): string {
  switch (field) {
    case "status":
      return t("状态", "status");
    case "subject":
      return t("标题", "subject");
    case "description":
      return t("说明", "description");
    case "activeForm":
      return t("进行中文案", "activeForm");
    case "blockedBy":
      return t("依赖", "blockedBy");
    default:
      return field;
  }
}

export function TaskUpdateBody({ item }: { item: ToolItem }) {
  const t = useT();
  const task = taskUpdateOf(item);
  if (!task) {
    return (
      <div className="space-y-2 px-3 py-2.5">
        <ToolResultBlock item={item} text={item.result ?? ""} />
      </div>
    );
  }
  if (task.deleted) {
    return (
      <div className="space-y-2 px-3 py-2.5">
        <div className="flex min-w-0 items-baseline gap-2 chat-secondary">
          <span className="shrink-0 font-mono chat-caption text-faint">#{task.id}</span>
          <span className="min-w-0 [overflow-wrap:anywhere] text-muted">{task.subject || t("（这条任务已删除）", "(this task was deleted)")}</span>
        </div>
      </div>
    );
  }
  const fields = task.changed && task.changed.length > 0 ? task.changed : ["status"];
  return (
    <div className="space-y-2 px-3 py-2.5">
      <TaskRow task={task} status={task.status} />
      <div className="chat-caption text-faint">
        {t("本次变更：", "Changed: ")}
        {fields.map((k) => changedLabel(k, t)).join(t("、", ", "))}
      </div>
      {task.description && (
        <Collapsible title={t("新的说明", "New description")} summary={task.description.split("\n")[0] ?? ""}>
          <pre className="-mr-3 max-h-60 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary leading-relaxed text-ink-2">
            {task.description}
          </pre>
        </Collapsible>
      )}
    </div>
  );
}

export function TaskUpdateCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconChecklist size={14} />}
      title={taskUpdateTitle(item, t)}
      status={taskUpdateStatus(item, t)}
    >
      <TaskUpdateBody item={item} />
    </ToolShell>
  );
}

/* -------------------------------------------------------------------- TaskGet */

export function taskGetTitle(item: ToolItem, t: T): string {
  const task = taskGetOf(item);
  return task ? `${t("查看任务", "Task")} #${task.id} ${task.subject}` : t("查看任务", "View task");
}

export function taskGetStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("读取中…", "Loading…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  return { label: t("已读取", "Loaded"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function TaskGetBody({ item }: { item: ToolItem }) {
  const t = useT();
  const task = taskGetOf(item);
  if (!task) {
    return (
      <div className="space-y-2 px-3 py-2.5">
        <ToolResultBlock item={item} text={item.result ?? ""} />
      </div>
    );
  }
  return (
    <div className="space-y-2 px-3 py-2.5">
      <TaskRow task={task} />
      {task.description && (
        <Collapsible title={t("说明", "Description")} summary={task.description.split("\n")[0] ?? ""}>
          <pre className="-mr-3 max-h-60 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary leading-relaxed text-ink-2">
            {task.description}
          </pre>
        </Collapsible>
      )}
    </div>
  );
}

export function TaskGetCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconChecklist size={14} />}
      title={taskGetTitle(item, t)}
      status={taskGetStatus(item, t)}
    >
      <TaskGetBody item={item} />
    </ToolShell>
  );
}

/* ------------------------------------------------------------------- TaskList */

/** 标题：列出来几条（0 条时明说「没有」）。 */
export function taskListTitle(item: ToolItem, t: T): string {
  if (item.result === undefined) return t("列出任务", "List tasks");
  const tasks = taskListOf(item);
  if (tasks.length === 0) return t("任务清单 · 没有", "Tasks · none");
  return t(`任务清单 · ${tasks.length} 条`, `Tasks · ${tasks.length}`);
}

export function taskListStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("读取中…", "Loading…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  return { label: t("已读取", "Loaded"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function TaskListBody({ item }: { item: ToolItem }) {
  const t = useT();
  const tasks = taskListOf(item);
  if (tasks.length === 0) {
    if (item.result === undefined) return <ToolResultBlock item={item} text="" />;
    return <p className="px-3 py-2.5 chat-secondary text-muted">{t("当前没有任务。", "No tasks.")}</p>;
  }
  return (
    <ul className="divide-y divide-line/60 px-3 py-2">
      {tasks.map((task) => (
        <li key={task.id} className="py-1.5">
          <TaskRow task={task} />
        </li>
      ))}
    </ul>
  );
}

export function TaskListCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconChecklist size={14} />}
      title={taskListTitle(item, t)}
      status={taskListStatus(item, t)}
    >
      <TaskListBody item={item} />
    </ToolShell>
  );
}

/* --------------------------------------------------- TodoWrite / todo_write */

/** 一条快照任务的行（没有 id，不画 `#n`）。 */
function TodoRow({ todo }: { todo: TodoView }) {
  const t = useT();
  const done = todo.status === "completed";
  const label = todo.status === "in_progress" && todo.activeForm ? todo.activeForm : todo.content;
  return (
    <div className="flex min-w-0 items-start gap-2 chat-secondary leading-snug">
      <span className="mt-[3px] flex shrink-0" aria-hidden="true">
        <StateDot state={statusDot(todo.status)} size={todo.status === "in_progress" ? 12 : 10} />
      </span>
      <span
        className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${
          done ? "text-faint" : todo.status === "in_progress" ? "text-ink" : "text-muted"
        }`}
        title={label !== todo.content ? todo.content : undefined}
      >
        {label}
      </span>
      <span className={`shrink-0 chat-caption ${todo.status === "in_progress" ? "text-brand" : "text-faint"}`}>
        {statusLabel(todo.status, t)}
      </span>
    </div>
  );
}

function todoCounts(todos: TodoView[]): { completed: number; inProgress: number; pending: number } {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  for (const todo of todos) {
    if (todo.status === "completed") completed += 1;
    else if (todo.status === "in_progress") inProgress += 1;
    else pending += 1;
  }
  return { completed, inProgress, pending };
}

export function todoWriteTitle(item: ToolItem, t: T): string {
  const todos = todoWriteOf(item);
  if (todos === null) return t("更新任务清单", "Update tasks");
  if (todos.length === 0) return t("清空任务清单", "Clear tasks");
  return t(`更新任务清单 · ${todos.length} 项`, `Update tasks · ${todos.length}`);
}

export function todoWriteStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("更新中…", "Updating…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  const todos = todoWriteOf(item);
  if (todos !== null && todos.length === 0) {
    return { label: t("已清空", "Cleared"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  return { label: t("已更新", "Updated"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function TodoWriteBody({ item }: { item: ToolItem }) {
  const t = useT();
  const todos = todoWriteOf(item);
  if (item.isError && item.result) {
    return (
      <div className="space-y-2 px-3 py-2.5">
        <ToolResultBlock item={item} text={item.result} />
      </div>
    );
  }
  if (todos === null) {
    return (
      <div className="space-y-2 px-3 py-2.5">
        <ToolResultBlock item={item} text={item.result ?? ""} />
      </div>
    );
  }
  if (todos.length === 0) {
    if (item.result === undefined) return <ToolResultBlock item={item} text="" />;
    return <p className="px-3 py-2.5 chat-secondary text-muted">{t("任务清单已清空。", "Task list cleared.")}</p>;
  }
  const counts = todoCounts(todos);
  const parts: string[] = [];
  if (counts.completed > 0) parts.push(t(`${counts.completed} 已完成`, `${counts.completed} done`));
  if (counts.inProgress > 0) parts.push(t(`${counts.inProgress} 进行中`, `${counts.inProgress} in progress`));
  if (counts.pending > 0) parts.push(t(`${counts.pending} 待完成`, `${counts.pending} to do`));
  return (
    <div className="space-y-2 px-3 py-2.5">
      {parts.length > 0 && <div className="chat-caption text-faint">{parts.join(" · ")}</div>}
      <ul className="thin-scroll max-h-60 space-y-1.5 overflow-y-auto">
        {todos.map((todo, index) => (
          <li key={index}>
            <TodoRow todo={todo} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TodoWriteCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconChecklist size={14} />}
      title={todoWriteTitle(item, t)}
      status={todoWriteStatus(item, t)}
    >
      <TodoWriteBody item={item} />
    </ToolShell>
  );
}
