// 会话里的任务列表：从消息流现算，不额外存状态（同 lib/subagents.ts 的口径）。
//
// 为什么从 tool_use / tool_result 算、而不是去读 claude 的 ~/.claude/tasks/*.json：
// 面板要回答的是「这条对话在做什么」，回放转录时拿到的也是同一批 tool 消息，
// 不需要给前端再加一条读磁盘的接口（那条路还会把别的对话留下的任务一起翻出来）。
//
// 来源：
//   - Tasks API：TaskCreate / TaskUpdate / TaskList，任务落盘、带 blockedBy 依赖；
//   - TodoWrite / mcp__ccweb__todo_write：整份快照 todos: [{ content, status, activeForm }]。
//     `mcp__ccweb__todo_write` 是时间线关闭时内置增强 MCP 提供的替代工具（同一份入参形状）。
//
// 结果文案是 CLI 自己的格式，界面解析它俩当兜底（tool_use_result 里的结构化字段优先）：
//   `Task #<id> created successfully: <subject>`
//   `Updated task #<id> updated fields`
//   TaskList 一行一条：`#1 [pending] 写后端 fsapi [blocked by #1, #2]`
import type { Item } from "./model";
import { isTurnHead } from "./model";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskEntry {
  /** claude 的任务 id（TodoWrite 没 id，用 `todo-<序号>`）。 */
  id: string;
  subject: string;
  status: TaskStatus;
  /** 进行中的展示文案（claude 的 activeForm，例如「正在写后端 fsapi」）。 */
  activeForm?: string;
  /** 依赖的任务 id；界面上只标「等待 #1」，不重排顺序。 */
  blockedBy: string[];
}

export interface TaskCounts {
  total: number;
  inProgress: number;
  pending: number;
  completed: number;
}

function rec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

const STATUSES: TaskStatus[] = ["pending", "in_progress", "completed"];

/** 归一化状态；不认识的（含 TaskUpdate 的 deleted）一律返回 undefined。 */
export function taskStatus(v: unknown): TaskStatus | undefined {
  return STATUSES.includes(v as TaskStatus) ? (v as TaskStatus) : undefined;
}

const CREATED_ID = /^Task #(\S+) created successfully/m;
const UPDATED_ID = /^Updated task #(\S+)/m;
const LIST_LINE = /^#(\S+)\s+\[(pending|in_progress|completed)\]\s+(.+?)(?:\s+\[blocked by ([^\]]*)\])?\s*$/;

function blockedIds(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.replace(/^#/, "").trim())
    .filter(Boolean);
}

function upsert(list: TaskEntry[], next: TaskEntry): void {
  const i = list.findIndex((e) => e.id === next.id);
  if (i >= 0) list[i] = { ...list[i], ...next };
  else list.push(next);
}

/** 把一条 TaskCreate 变成任务条目；拿不到 id（还没结果 / 被拒）时返回 null。 */
function createdEntry(it: Extract<Item, { kind: "tool" }>): TaskEntry | null {
  const input = rec(it.input) ?? {};
  const subject = str(input.subject) || str(input.description);
  if (!subject) return null;
  const id = str(rec(it.structured)?.taskId) || (it.result ?? "").match(CREATED_ID)?.[1] || "";
  if (!id) return null;
  const blockedBy = Array.isArray(input.blockedBy) ? input.blockedBy.map((v) => str(v)).filter(Boolean) : [];
  return {
    id,
    subject,
    status: "pending",
    activeForm: str(input.activeForm) || undefined,
    blockedBy,
  };
}

/** 整份任务清单快照的工具名：CLI 自带 TodoWrite 与 ccweb MCP 的替代工具。 */
function isTodoSnapshotTool(name: string): boolean {
  return name === "TodoWrite" || name === "mcp__ccweb__todo_write";
}

/** TodoWrite 是整份快照：直接替换列表（它没有 id，位置就是身份）。 */
function todoEntries(it: Extract<Item, { kind: "tool" }>): TaskEntry[] | null {
  const todos = rec(it.input)?.todos;
  if (!Array.isArray(todos)) return null;
  const out: TaskEntry[] = [];
  todos.forEach((todo, i) => {
    const t = rec(todo);
    if (!t) return;
    const subject = str(t.content) || str(t.activeForm);
    if (!subject) return;
    out.push({
      id: `todo-${i}`,
      subject,
      status: taskStatus(t.status) ?? "pending",
      activeForm: str(t.activeForm) || undefined,
      blockedBy: [],
    });
  });
  return out;
}

/**
 * 按消息顺序重放，得到这份对话**该显示**的任务列表。
 *
 * 幂等：同一条消息重复到达（重连回放、CLI 重试）不会多出条目。
 * 删除走 TaskUpdate 的 `status: "deleted"`，不是自己发明的状态。
 *
 * **已完成项只保留本轮刚完成的**——生命周期对齐 DSH 的 `todos` 投影
 * （`dsh-tool-todo/src/index.ts`：`turn/start` 一到就把整份投影置 null），
 * 也就是「刚做完的这一轮留着看结果，下一轮开始就清场」。DSH 靠整表快照做到这件事，
 * 这里靠函数末尾那条过滤，效果相同。
 *
 * **未完成的项不受这条影响**，一直留着：坑库把这份清单定位成长期任务（午休回来还得
 * 看到还剩什么）。DSH 那边未完成的也会被 `turn/start` 清掉，但那是它整表快照的必然
 * 结果（模型下一轮会用新的完整列表重建）；我们没有那个重建动作，照搬会直接丢任务。
 */
export function taskEntries(items: Item[]): TaskEntry[] {
  let list: TaskEntry[] = [];
  // 已删 id 的墓碑：模型常把 TaskUpdate 与 TaskList 放在同一批 tool_use 里并发发出，
  // 于是**先于删除执行**的那次 TaskList 快照仍带着这个任务、结果却可能后到，
  // 逐行 upsert 就会把刚删掉的条目复活（实测转录里 #4 就是这样一直挂在面板上）。
  // 不能改成「按 TaskList 快照剪枝」：并发建出的任务可能晚于快照执行，
  // 那样会反过来误删。墓碑只挡「同一 id 再被写回来」，与删除的先后无关。
  const deleted = new Set<string>();
  // 每条任务**是在第几轮变成 completed 的**。面板只保留「本轮完成的」，见函数末尾。
  const doneTurn = new Map<string, number>();
  // `turns` = 到目前为止开过几轮。轮数只数 `isTurnHead`（插话并进当前回合，拿它算一轮
  // 会让面板在多设备插话时提前收场）。
  let turns = 0;

  /**
   * 写一条进去，并记下「它在第几轮变成 completed」。
   *
   * **只在「变成」的那一刻记，不是看见 completed 就记**：`TaskList` / `TaskGet` 会把
   * 一条早就完成的任务原样再报一遍，按当前轮号覆盖的话，第 3 轮随手查一次清单就能把
   * 第 1 轮做完的老任务翻回面板上（实测踩过）。状态退回未完成则把记录撤掉，
   * 之后再次完成会重新记成那一刻的轮次。
   */
  const put = (entry: TaskEntry): void => {
    upsert(list, entry);
    if (entry.status !== "completed") doneTurn.delete(entry.id);
    else if (!doneTurn.has(entry.id)) doneTurn.set(entry.id, turns);
  };

  for (const it of items) {
    if (isTurnHead(it)) {
      turns += 1;
      continue;
    }
    if (it.kind !== "tool") continue;
    if (isTodoSnapshotTool(it.name)) {
      // 整份快照，空数组也是有效输入：模型收尾时就是用它把列表清空的，
      // 把 [] 当无效会让旧任务一直挂在面板上（任务早就做完了）。
      const snapshot = todoEntries(it);
      if (!snapshot) continue;
      list = snapshot;
      doneTurn.clear();
      for (const e of snapshot) if (e.status === "completed") doneTurn.set(e.id, turns);
      continue;
    }
    if (it.name === "TaskCreate") {
      const entry = createdEntry(it);
      // 已删 id 不再复活：CLI 的任务 id 是自增的，不会复用，同一 id 再出现只可能是
      // 一条迟到的旧消息（重连回放重放了删除之前的那段）。
      if (entry && !deleted.has(entry.id)) put(entry);
      continue;
    }

    if (it.name === "TaskUpdate") {
      const input = rec(it.input) ?? {};
      const id = str(input.taskId) || str(rec(it.structured)?.taskId) || (it.result ?? "").match(UPDATED_ID)?.[1] || "";
      if (!id) continue;
      if (str(input.status) === "deleted") {
        deleted.add(id);
        list = list.filter((e) => e.id !== id);
        continue;
      }
      if (deleted.has(id)) continue;
      const existing = list.find((e) => e.id === id);
      const status = taskStatus(input.status) ?? taskStatus(rec(rec(it.structured)?.statusChange)?.to);
      const subject = str(input.subject) || existing?.subject || "";
      if (!subject) continue;
      put({
        id,
        subject,
        status: status ?? existing?.status ?? "pending",
        activeForm: str(input.activeForm) || existing?.activeForm,
        blockedBy: existing?.blockedBy ?? [],
      });
      continue;
    }

    if (it.name === "TaskList") {
      // TaskList 是快照视图：逐行 upsert，不删本地多出来的（可能是别的列表 id），
      // 但**已删的 id 不许写回来**——快照可能是删除之前那一刻拍的（见上面 deleted）。
      for (const line of (it.result ?? "").split("\n")) {
        const m = line.trim().match(LIST_LINE);
        if (!m) continue;
        if (deleted.has(m[1])) continue;
        put({
          id: m[1],
          subject: m[3].trim(),
          status: m[2] as TaskStatus,
          blockedBy: blockedIds(m[4] ?? ""),
        });
      }
    }
  }
  // 上一轮及更早完成的项不再进面板（对齐 DSH 的 `turn/start` 清空语义）。
  // Tasks API 没有整表快照，`TaskCreate` 只增不减，所以「清空」只能在这里按完成轮次过滤：
  // 不滤的话做了几轮之后标题就是「9 已完成 · 1 进行中」，那个数字不再有信息量。
  return list.filter((e) => e.status !== "completed" || doneTurn.get(e.id) === turns);
}

export function taskCounts(entries: TaskEntry[]): TaskCounts {
  let inProgress = 0;
  let pending = 0;
  let completed = 0;
  for (const e of entries) {
    if (e.status === "in_progress") inProgress += 1;
    else if (e.status === "completed") completed += 1;
    else pending += 1;
  }
  return { total: entries.length, inProgress, pending, completed };
}

/**
 * 任务面板的**展示用**列表：把「跨轮卡住的 `in_progress`」降级成待完成。
 *
 * 为什么需要这一步：模型把任务设成 `in_progress` 之后，**很多情况下不会**再回来把它
 * 改成 `completed`。实测本仓库自己那一轮：#1 / #3 在第 1、2 轮设成 in_progress，
 * 之后整整 14 轮没动过，面板于是永远写着「2 进行中」、两行圆点一直转圈——而那一轮
 * 早就结束了（用户报的就是这个）。
 *
 * **只影响展示，不改数据**：`taskEntries` 仍然如实给出模型最后说过的状态（那是忠实
 * 投影，别在这一层撒谎）；这里只回答「现在还要不要画成『正在跑』」。判据是
 * 「最后一次被 task 工具写到之后，又开过轮没有」——开过，就说明那一轮收了尾却没更新
 * 状态，降级成静止的待完成。
 *
 * **DSH 那边不会出现这个状态**，不是它做得更好，是它走了另一条数据模型：`todos`
 * 是**整表快照**投影（`@deepseek-ai/dsh-tool-todo/lib/index.js` 的
 * `sessionProjections.register`）：
 *
 * ```js
 * apply: (state, event) => {
 *   if (event.type === "todo/write") return event.data.todos;
 *   if (event.type === "turn/start") return null;   // 开轮即清空
 *   return state;
 * }
 * ```
 *
 * 而 `todo_write` 的入参说明是「The COMPLETE task list, replacing any previous list」，
 * 模型每轮必须重写整张表。所以「上一轮没收尾的 in_progress」在下一轮开头就整体消失了。
 * 我们为了保住「未完成的长期任务」（坑库的定位）走了增量 upsert，就得自己补上这个
 * 收场条件——**别改成照搬 turn/start 整份置空**：`TaskCreate` 只增不减、也不会被重发，
 * 整份清空等于把用户剩下的任务直接删掉。
 */
export function taskDisplayEntries(items: Item[]): TaskEntry[] {
  const entries = taskEntries(items);
  // 与 `taskEntries` 内的轮计数同一口径（都数 `isTurnHead`）：插话并进当前回合，
  // 拿它算一轮会让面板提前收场。
  let turns = 0;
  for (const it of items) if (isTurnHead(it)) turns += 1;
  const touched = lastTouchedTurn(items);
  return entries.map((e) => {
    if (e.status !== "in_progress") return e;
    const at = touched.get(e.id);
    // 拿不到记录（TaskList 快照补出来的、或老数据）时不动它：宁可继续转圈，
    // 也不要把一条真的在跑的任务画成没在跑。
    if (at === undefined || at >= turns) return e;
    return { ...e, status: "pending" as TaskStatus };
  });
}

/**
 * 每条任务**最后一次被 task 工具写到**是第几轮（`taskDisplayEntries` 用）。
 *
 * 与 `taskEntries` 里的 `doneTurn` 不同：那个只记「变成 completed 的那一刻」（防的是
 * `TaskList` 把老任务翻回来），这里记「最后任何一次写到」，因为判的是
 * 「这一轮之后它还有没有被认领过」。
 *
 * `TaskGet` 也算「写到」：模型去看一眼某条任务，说明它还在处理那份清单。
 */
function lastTouchedTurn(items: Item[]): Map<string, number> {
  const out = new Map<string, number>();
  let turns = 0;
  const touch = (id: string) => {
    if (id) out.set(id, turns);
  };
  for (const it of items) {
    if (isTurnHead(it)) {
      turns += 1;
      continue;
    }
    if (it.kind !== "tool") continue;
    const input = rec(it.input) ?? {};
    if (isTodoSnapshotTool(it.name)) {
      // 整份快照：位置即身份，每一条都算被这一轮写到过（与 `todoEntries` 同一套 id）。
      const todos = input.todos;
      if (Array.isArray(todos)) todos.forEach((_, i) => touch(`todo-${i}`));
      continue;
    }
    if (it.name !== "TaskCreate" && it.name !== "TaskUpdate" && it.name !== "TaskGet") continue;
    touch(
      str(input.taskId) ||
        str(rec(it.structured)?.taskId) ||
        (it.result ?? "").match(CREATED_ID)?.[1] ||
        (it.result ?? "").match(UPDATED_ID)?.[1] ||
        "",
    );
  }
  return out;
}
