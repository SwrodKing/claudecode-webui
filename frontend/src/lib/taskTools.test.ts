import { describe, expect, it } from "vitest";
import type { ToolItem } from "./model";
import { taskCreateOf, taskGetOf, taskListOf, taskUpdateOf, todoWriteOf } from "./taskTools";

/**
 * 夹具全部是实测的 `tool_use_result` + 结果文案（claude 2.1.346，隔离 HOME 下的
 * `-p --output-format stream-json` 探针）。
 */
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

describe("taskCreateOf", () => {
  it("结构化任务优先（id / subject / description）", () => {
    const out = taskCreateOf(
      tool({
        input: { subject: "任务A", description: "用于验证任务清单流程的第一条任务" },
        result: "Task #1 created successfully: 任务A",
        structured: { task: { id: "1", subject: "任务A", description: "用于验证任务清单流程的第一条任务" } },
      }),
    );
    expect(out).toEqual({
      id: "1",
      subject: "任务A",
      status: "pending",
      blockedBy: [],
      description: "用于验证任务清单流程的第一条任务",
    });
  });

  // 老转录 / 结果被裁剪时结构化的那份不在：文案兜底（`Task #<id> created`）。
  it("结构化缺失时从结果文案取 id", () => {
    const out = taskCreateOf(tool({ input: { subject: "任务A" }, result: "Task #7 created successfully: 任务A" }));
    expect(out).toMatchObject({ id: "7", subject: "任务A", status: "pending" });
  });

  it("还有结果 / 认不出 id 时返回 null", () => {
    expect(taskCreateOf(tool({ input: { subject: "任务A" } }))).toBeNull();
    expect(taskCreateOf(tool({ input: { subject: "任务A" }, result: "boom" }))).toBeNull();
  });
});

describe("taskUpdateOf", () => {
  it("状态变更：旧状态 → 新状态 + 变更字段", () => {
    const out = taskUpdateOf(
      tool({
        name: "TaskUpdate",
        input: { taskId: "1", status: "in_progress" },
        result: "Updated task #1 status",
        structured: { success: true, taskId: "1", updatedFields: ["status"], statusChange: { from: "pending", to: "in_progress" } },
      }),
    );
    expect(out).toMatchObject({ id: "1", status: "in_progress", from: "pending", changed: ["status"] });
  });

  // 实测：`addBlockedBy` 那次响应只有 `{success, taskId, updatedFields: ["blockedBy"]}`，
  // 没有 `statusChange`——状态未知时按 pending（卡片里标题写「等待 #1」）。
  it("加依赖：没给状态时按 pending，changed 带 blockedBy", () => {
    const out = taskUpdateOf(
      tool({
        name: "TaskUpdate",
        input: { taskId: "2", addBlockedBy: ["1"] },
        result: "Updated task #2 blockedBy",
        structured: { success: true, taskId: "2", updatedFields: ["blockedBy"] },
      }),
    );
    expect(out).toMatchObject({ id: "2", status: "pending", blockedBy: ["1"], changed: ["blockedBy"] });
  });

  it("删除：`status: deleted` 只带 id 与 deleted 标记", () => {
    const out = taskUpdateOf(
      tool({
        name: "TaskUpdate",
        input: { taskId: "3", status: "deleted" },
        result: "Updated task #3 status",
        structured: { success: true, taskId: "3" },
      }),
    );
    expect(out).toMatchObject({ id: "3", deleted: true });
  });

  // 只剩 id（结果被裁、入参只有一个 taskId）：不猜它改了什么。
  it("只有 taskId 时返回 null", () => {
    expect(taskUpdateOf(tool({ name: "TaskUpdate", input: { taskId: "1" }, result: "Updated task #1 status" }))).toBeNull();
  });

  // 还没结果时**卡片照样能画**：入参里的状态是模型要求的目标状态（文案与
  // `statusChange` 还没来，`from` 自然是 undefined）。
  it("还没结果时也能从入参读出目标状态", () => {
    expect(taskUpdateOf(tool({ name: "TaskUpdate", input: { taskId: "1", status: "completed" } }))).toMatchObject({
      id: "1",
      status: "completed",
    });
  });
});

describe("taskGetOf", () => {
  it("结构化 task 优先（含说明与依赖）", () => {
    const out = taskGetOf(
      tool({
        name: "TaskGet",
        input: { taskId: "1" },
        result: "Task #1: 验证依赖\nStatus: completed\nDescription: 创建一条用于验证依赖的任务。",
        structured: {
          task: {
            id: "1",
            subject: "验证依赖",
            description: "创建一条用于验证依赖的任务。",
            status: "completed",
            blocks: [],
            blockedBy: [],
          },
        },
      }),
    );
    expect(out).toEqual({
      id: "1",
      subject: "验证依赖",
      status: "completed",
      blockedBy: [],
      description: "创建一条用于验证依赖的任务。",
    });
  });

  // 结构化被裁时从文案解析：`Task #1: 验证依赖\nStatus: completed\nDescription: …`。
  it("从文案解析标题 / 状态 / 说明", () => {
    const out = taskGetOf(
      tool({
        name: "TaskGet",
        result: "Task #1: 验证依赖\nStatus: completed\nDescription: 创建一条用于验证依赖的任务。",
      }),
    );
    expect(out).toEqual({
      id: "1",
      subject: "验证依赖",
      status: "completed",
      blockedBy: [],
      description: "创建一条用于验证依赖的任务。",
    });
  });

  it("认不出时返回 null", () => {
    expect(taskGetOf(tool({ name: "TaskGet", result: "No task found with ID: 9" }))).toBeNull();
  });
});

describe("taskListOf", () => {
  it("结构化 tasks 优先", () => {
    const out = taskListOf(
      tool({
        name: "TaskList",
        result: "#1 [in_progress] 任务A\n#2 [pending] 任务B",
        structured: {
          tasks: [
            { id: "1", subject: "任务A", status: "in_progress", blockedBy: [] },
            { id: "2", subject: "任务B", status: "pending", blockedBy: [] },
          ],
        },
      }),
    );
    expect(out).toEqual([
      { id: "1", subject: "任务A", status: "in_progress", blockedBy: [] },
      { id: "2", subject: "任务B", status: "pending", blockedBy: [] },
    ]);
  });

  it("结构化缺失时逐行解析（含 [blocked by]）", () => {
    const out = taskListOf(tool({ name: "TaskList", result: "#1 [pending] 依赖A\n#2 [pending] 依赖B [blocked by #1]" }));
    expect(out).toEqual([
      { id: "1", subject: "依赖A", status: "pending", blockedBy: [] },
      { id: "2", subject: "依赖B", status: "pending", blockedBy: ["1"] },
    ]);
  });

  it("空清单（`No tasks found` / `tasks: []`）给空数组", () => {
    expect(taskListOf(tool({ name: "TaskList", result: "No tasks found", structured: { tasks: [] } }))).toEqual([]);
    expect(taskListOf(tool({ name: "TaskList", result: "No tasks found" }))).toEqual([]);
  });
});

describe("todoWriteOf", () => {
  it("解析整份快照（TodoWrite 与 mcp__ccweb__todo_write 同一形状）", () => {
    const input = {
      todos: [
        { content: "读代码", status: "completed" },
        { content: "改实现", status: "in_progress", activeForm: "正在改实现" },
        { content: "跑测试", status: "pending" },
      ],
    };
    for (const name of ["TodoWrite", "mcp__ccweb__todo_write"]) {
      expect(todoWriteOf(tool({ name, input }))).toEqual([
        { content: "读代码", status: "completed" },
        { content: "改实现", status: "in_progress", activeForm: "正在改实现" },
        { content: "跑测试", status: "pending" },
      ]);
    }
  });

  it("空数组是合法的清空；todos 不是数组返回 null", () => {
    expect(todoWriteOf(tool({ name: "mcp__ccweb__todo_write", input: { todos: [] } }))).toEqual([]);
    expect(todoWriteOf(tool({ name: "mcp__ccweb__todo_write", input: {} }))).toBeNull();
    expect(todoWriteOf(tool({ name: "mcp__ccweb__todo_write", input: { todos: "bad" } }))).toBeNull();
  });

  it("坏条目跳过，未知状态按 pending", () => {
    expect(
      todoWriteOf(
        tool({
          name: "mcp__ccweb__todo_write",
          input: { todos: [{ content: " " }, { content: "做", status: "weird" }, null] },
        }),
      ),
    ).toEqual([{ content: "做", status: "pending" }]);
  });
});
