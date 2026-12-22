import { describe, expect, it } from "vitest";
import type { Item, ToolItem } from "./model";
import { taskCounts, taskDisplayEntries, taskEntries, taskStatus } from "./tasks";

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "TaskCreate",
    input: {},
    ...over,
  };
}

let seq = 0;
function t(over: Partial<ToolItem> = {}): ToolItem {
  seq += 1;
  return tool({ id: `i${seq}`, seq, toolUseId: `tu${seq}`, ...over });
}

describe("taskEntries", () => {
  it("TaskCreate 从结果文本里取 id，未返回结果的不显示", () => {
    const items: Item[] = [
      t({ input: { subject: "写后端 fsapi" }, result: "Task #1 created successfully: 写后端 fsapi" }),
      t({ input: { subject: "还没建好" } }),
    ];
    expect(taskEntries(items)).toEqual([
      { id: "1", subject: "写后端 fsapi", status: "pending", activeForm: undefined, blockedBy: [] },
    ]);
  });

  it("tool_use_result 的结构化字段优先于结果文案", () => {
    const items: Item[] = [
      t({ input: { subject: "写后端" }, structured: { success: true, taskId: "7" }, result: "Task #7 created successfully" }),
    ];
    expect(taskEntries(items)[0].id).toBe("7");
  });

  it("TaskUpdate 改状态与标题，deleted 就移除", () => {
    const items: Item[] = [
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({ input: { subject: "写前端" }, result: "Task #2 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "in_progress" }, result: "Updated task #1 status" }),
      t({ name: "TaskUpdate", input: { taskId: "2", status: "deleted" }, structured: { success: true, taskId: "2" } }),
    ];
    expect(taskEntries(items)).toEqual([
      { id: "1", subject: "写后端", status: "in_progress", activeForm: undefined, blockedBy: [] },
    ]);
  });

  it("TaskList 里已删的 id 不会被写回来", () => {
    // 实测转录（2.1.337）：删除与 TaskList 是同一批并发发出的，快照可能是删除前那一刻
    // 拍的；逐行 upsert 会把刚删掉的条目复活，面板上一直挂着一条早就没了的任务。
    const items: Item[] = [
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "deleted" }, result: "Updated task #1 deleted" }),
      t({ name: "TaskList", result: "#1 [pending] 写后端" }),
    ];
    expect(taskEntries(items)).toEqual([]);
  });

  it("删除之后迟到的 TaskCreate 也不会复活条目", () => {
    const items: Item[] = [
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "deleted" }, result: "Updated task #1 deleted" }),
      t({ input: { subject: "迟到的重复帧" }, result: "Task #1 created successfully" }),
    ];
    expect(taskEntries(items)).toEqual([]);
  });

  it("墓碑只挡删除之后的写入，删前建的任务照常显示", () => {
    const items: Item[] = [
      t({ name: "TaskUpdate", input: { taskId: "9", status: "deleted" }, result: "Updated task #9 deleted" }),
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
    ];
    expect(taskEntries(items).map((e) => [e.id, e.subject])).toEqual([["1", "写后端"]]);
  });

  it("statusChange 兜底：入参没写状态时取结构化结果里的新值", () => {
    const items: Item[] = [
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({
        name: "TaskUpdate",
        input: { taskId: "1" },
        structured: { success: true, taskId: "1", statusChange: { from: "pending", to: "completed" } },
      }),
    ];
    expect(taskEntries(items)[0].status).toBe("completed");
  });

  it("TaskList 的结果是快照视图，按行合并", () => {
    const items: Item[] = [
      t({ name: "TaskList", result: "#1 [in_progress] 写后端\n#2 [pending] 写前端 [blocked by #1]" }),
    ];
    expect(taskEntries(items)).toEqual([
      { id: "1", subject: "写后端", status: "in_progress", blockedBy: [] },
      { id: "2", subject: "写前端", status: "pending", blockedBy: ["1"] },
    ]);
  });

  it("TodoWrite 是整份快照：替换列表并按序号生成 id", () => {
    const items: Item[] = [
      t({ input: { subject: "旧任务" }, result: "Task #1 created successfully" }),
      t({
        name: "TodoWrite",
        input: {
          todos: [
            { content: "读代码", status: "completed", activeForm: "读代码" },
            { content: "改实现", status: "in_progress", activeForm: "改实现" },
            { content: "跑测试", status: "pending", activeForm: "跑测试" },
          ],
        },
      }),
    ];
    expect(taskEntries(items).map((e) => [e.id, e.subject, e.status])).toEqual([
      ["todo-0", "读代码", "completed"],
      ["todo-1", "改实现", "in_progress"],
      ["todo-2", "跑测试", "pending"],
    ]);
  });

  // 模型收尾时会用一条 `todos: []` 的 TodoWrite 把列表清空：空数组是有效快照，
  // 当成无效输入的话，任务早就做完了面板上还挂着旧清单。
  it("TodoWrite 的空快照会清空列表", () => {
    const items: Item[] = [
      t({
        name: "TodoWrite",
        input: { todos: [{ content: "读代码", status: "in_progress" }] },
      }),
      t({ name: "TodoWrite", input: { todos: [] } }),
    ];
    expect(taskEntries(items)).toEqual([]);
  });

  it("mcp__ccweb__todo_write 与 TodoWrite 同一套整份快照语义", () => {
    const items: Item[] = [
      t({ input: { subject: "旧任务" }, result: "Task #1 created successfully" }),
      t({
        name: "mcp__ccweb__todo_write",
        input: {
          todos: [
            { content: "读代码", status: "completed" },
            { content: "改实现", status: "in_progress", activeForm: "正在改实现" },
          ],
        },
      }),
    ];
    expect(taskEntries(items)).toEqual([
      { id: "todo-0", subject: "读代码", status: "completed", activeForm: undefined, blockedBy: [] },
      { id: "todo-1", subject: "改实现", status: "in_progress", activeForm: "正在改实现", blockedBy: [] },
    ]);
    expect(
      taskEntries([
        t({ name: "mcp__ccweb__todo_write", input: { todos: [{ content: "读代码", status: "in_progress" }] } }),
        t({ name: "mcp__ccweb__todo_write", input: { todos: [] } }),
      ]),
    ).toEqual([]);
  });

  it("幂等：同一条消息重复到达不会多出条目", () => {
    const one = t({ input: { subject: "只建一次" }, result: "Task #3 created successfully" });
    expect(taskEntries([one, one, one])).toHaveLength(1);
  });

  it("认不出的工具与坏入参一律跳过", () => {
    const items: Item[] = [
      t({ name: "Bash", input: { command: "ls" } }),
      t({ input: null }),
      t({ input: { subject: "  " } }),
      t({ name: "TaskUpdate", input: { status: "completed" } }),
    ];
    expect(taskEntries(items)).toEqual([]);
  });
});

describe("taskCounts", () => {
  it("按状态计数", () => {
    const items: Item[] = [
      t({ name: "TaskList", result: "#1 [in_progress] a\n#2 [pending] b\n#3 [pending] c\n#4 [completed] d" }),
    ];
    expect(taskCounts(taskEntries(items))).toEqual({ total: 4, inProgress: 1, pending: 2, completed: 1 });
  });

  it("空列表全是 0", () => {
    expect(taskCounts([])).toEqual({ total: 0, inProgress: 0, pending: 0, completed: 0 });
  });
});

describe("taskStatus", () => {
  it("只认三个已知状态，deleted 返回 undefined", () => {
    expect(taskStatus("pending")).toBe("pending");
    expect(taskStatus("in_progress")).toBe("in_progress");
    expect(taskStatus("completed")).toBe("completed");
    expect(taskStatus("deleted")).toBeUndefined();
    expect(taskStatus(undefined)).toBeUndefined();
  });
});

/** 用户亲手发的一条（`isTurnHead` 认它是一轮的开头）。 */
function ask(id: string, seq: number): Item {
  return { id, seq, ts: 0, kind: "user", text: "继续" };
}

// 生命周期对齐 DSH 的 `todos` 投影（dsh-tool-todo/src/index.ts 的 `turn/start` 清空）：
// 刚做完的这一轮留着看结果，下一轮开始就清场；未完成的项一直留着。
describe("已完成项的收场（对齐 DSH 的 turn/start）", () => {
  it("本轮完成的照常显示", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "completed" }, result: "Updated task #1 status" }),
    ];
    expect(taskEntries(items).map((e) => [e.id, e.status])).toEqual([["1", "completed"]]);
  });

  it("下一轮开始后，上一轮完成的项不再进面板", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "completed" }, result: "Updated task #1 status" }),
      ask("u2", 9),
    ];
    expect(taskEntries(items)).toEqual([]);
  });

  it("未完成的项跨轮保留（长期任务的全部价值）", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      ask("u2", 5),
      ask("u3", 9),
    ];
    expect(taskEntries(items).map((e) => [e.id, e.subject])).toEqual([["1", "写后端"]]);
  });

  it("上一轮完成 + 本轮新开：只显示本轮那些，已完成的老任务不累积", () => {
    // 这是实测暴露的那个问题：Tasks API 的 id 跨轮自增、永不清理，做了两轮之后标题
    // 会变成「9 已完成 · 1 进行中」，那个数字不再有信息量。
    const items: Item[] = [
      ask("u1", 0),
      t({ input: { subject: "老任务" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "completed" }, result: "Updated task #1 status" }),
      ask("u2", 5),
      t({ input: { subject: "新任务" }, result: "Task #2 created successfully" }),
    ];
    expect(taskEntries(items).map((e) => [e.id, e.subject, e.status])).toEqual([["2", "新任务", "pending"]]);
  });

  it("同一条任务「完成 → 又退回未完成 → 再完成」跟着最后一轮的轮次走", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "completed" }, result: "Updated task #1 status" }),
      ask("u2", 5),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "in_progress" }, result: "Updated task #1 status" }),
    ];
    // 回到 in_progress 就回到「未完成」，跨轮继续显示。
    expect(taskEntries(items).map((e) => [e.id, e.status])).toEqual([["1", "in_progress"]]);
  });

  it("插话不开新一轮，不会把刚做完的清单提前收掉", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "completed" }, result: "Updated task #1 status" }),
      { id: "u2", seq: 5, ts: 0, kind: "user", text: "顺便", interjected: true } as Item,
    ];
    expect(taskEntries(items).map((e) => e.id)).toEqual(["1"]);
  });

  it("TodoWrite 的整份快照不受这条过滤影响（它自己就是完整列表）", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({ name: "TodoWrite", input: { todos: [{ content: "读代码", status: "completed" }] } }),
      ask("u2", 9),
      t({ name: "TodoWrite", input: { todos: [{ content: "改实现", status: "in_progress" }] } }),
    ];
    expect(taskEntries(items).map((e) => [e.subject, e.status])).toEqual([["改实现", "in_progress"]]);
  });
});

describe("「完成于第几轮」只认变成那一刻", () => {
  // 审查时抓到的：`put` 当初「看见 completed 就记成当前轮」，于是第 3 轮随手查一次
  // TaskList（它会把第 1 轮做完的老任务原样再报一遍），老任务就翻回面板上了。
  it("之后某轮只是查了一次 TaskList，不会把早已完成的项翻回来", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({ input: { subject: "老任务" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "completed" }, result: "Updated task #1 status" }),
      ask("u2", 5),
      ask("u3", 9),
      t({ name: "TaskList", result: "#1 [completed] 老任务" }),
    ];
    expect(taskEntries(items)).toEqual([]);
  });

  it("本轮完成的项被 TaskList 再报一次时仍然是本轮的", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({ input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "completed" }, result: "Updated task #1 status" }),
      t({ name: "TaskList", result: "#1 [completed] 写后端" }),
    ];
    expect(taskEntries(items).map((e) => e.id)).toEqual(["1"]);
  });
});

// 空消息流是合法输入（新建对话、还没发过消息、回放结果为空），必须是空数组而不是
// undefined/null：面板那边直接拿返回值做 .length / .map，错了就是整块渲染崩。
describe("空消息流", () => {
  it("taskEntries([]) 返回空数组", () => {
    expect(taskEntries([])).toEqual([]);
  });
});

// 用户报的「跨轮的任务清单还在转圈」：模型把任务设成 in_progress 之后常常**不回来**
// 改成 completed，而 in_progress 原本没有任何收场条件（completed 才有轮次过滤），
// 于是那两行永远写着「进行中」、圆点一直转。
// DSH 不会出现这个状态，是因为它走整表快照（turn/start 整份置 null）；
// 我们走增量 upsert 保住长期任务，就得自己补这个收场条件。
describe("跨轮卡住的 in_progress 降级成待完成（只影响展示）", () => {
  const created = () => t({ input: { subject: "写后端" }, result: "Task #1 created successfully" });

  it("本轮设的 in_progress 照常转圈", () => {
    const items: Item[] = [
      ask("u1", 0),
      created(),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "in_progress" }, result: "Updated task #1 status" }),
    ];
    expect(taskDisplayEntries(items).map((e) => e.status)).toEqual(["in_progress"]);
  });

  it("上一轮设的 in_progress、本轮没再动过 → 降级为待完成", () => {
    const items: Item[] = [
      ask("u1", 0),
      created(),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "in_progress" }, result: "Updated task #1 status" }),
      ask("u2", 9), // 下一轮开始，模型没回来收尾
    ];
    // 忠实投影仍然是 in_progress（taskEntries 不改数据）
    expect(taskEntries(items).map((e) => e.status)).toEqual(["in_progress"]);
    // 但面板不该继续转圈
    expect(taskDisplayEntries(items).map((e) => e.status)).toEqual(["pending"]);
    expect(taskCounts(taskDisplayEntries(items)).inProgress).toBe(0);
  });

  it("本轮又被认领一次（TaskUpdate / TaskGet）→ 恢复转圈", () => {
    const items: Item[] = [
      ask("u1", 0),
      created(),
      t({ name: "TaskUpdate", input: { taskId: "1", status: "in_progress" }, result: "Updated task #1 status" }),
      ask("u2", 9),
      t({ name: "TaskGet", input: { taskId: "1" }, result: "Task #1: 写后端" }),
    ];
    expect(taskDisplayEntries(items).map((e) => e.status)).toEqual(["in_progress"]);
  });

  it("mcp__ccweb__todo_write 的快照也算本轮认领，不会把进行中降级", () => {
    const items: Item[] = [
      ask("u1", 0),
      t({
        name: "mcp__ccweb__todo_write",
        input: { todos: [{ content: "写后端", status: "in_progress" }] },
      }),
      ask("u2", 9),
      t({
        name: "mcp__ccweb__todo_write",
        input: { todos: [{ content: "写后端", status: "in_progress" }] },
      }),
    ];
    expect(taskDisplayEntries(items).map((e) => e.status)).toEqual(["in_progress"]);
  });

  it("pending / completed 不受这条影响", () => {
    const items: Item[] = [
      ask("u1", 0),
      created(),
      t({ input: { subject: "写前端" }, result: "Task #2 created successfully" }),
      ask("u2", 9),
    ];
    const shown = taskDisplayEntries(items);
    expect(shown.map((e) => [e.id, e.status])).toEqual([
      ["1", "pending"],
      ["2", "pending"],
    ]);
  });

  it("空消息流返回空数组（面板直接 .map，不能是 undefined）", () => {
    expect(taskDisplayEntries([])).toEqual([]);
  });
});
