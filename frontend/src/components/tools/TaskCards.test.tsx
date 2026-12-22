import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import type { ToolItem } from "../../lib/model";
import { ToolCwdContext } from "./ToolFileRow";
import { useAppStore } from "../../store/useAppStore";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", async () => {
  const actual = await vi.importActual<typeof import("../../lib/runtime")>("../../lib/runtime");
  return { ...actual, apiFetch: (path: string) => apiFetch(path) };
});

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async () => {
    throw new Error("not found");
  });
  useAppStore.setState({ activeId: null, items: {} });
});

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

const CWD = "/vol1/ws/project";

describe("TaskCreate 卡片", () => {
  it("标题是「新建任务 #id 标题」，正文给说明", () => {
    render(
      <ToolCardHost
        item={tool({
          input: { subject: "任务A", description: "用于验证任务清单流程的第一条任务" },
          result: "Task #1 created successfully: 任务A",
          structured: { task: { id: "1", subject: "任务A", description: "用于验证任务清单流程的第一条任务" } },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("新建任务 #1 任务A")).toBeInTheDocument();
    expect(screen.getByText("已创建")).toBeInTheDocument();
    expect(screen.getByText("用于验证任务清单流程的第一条任务")).toBeInTheDocument();
  });

  it("紧凑行标题同样带 id 与标题，摘要不重复", () => {
    render(
      <ToolCardHost
        dense
        item={tool({
          input: { subject: "任务A", description: "说明" },
          result: "Task #1 created successfully: 任务A",
          structured: { task: { id: "1", subject: "任务A" } },
          doneAt: 1,
        })}
      />,
    );
    const row = screen.getByRole("button", { expanded: false });
    expect(row.textContent).toContain("新建任务 #1 任务A");
    // 摘要就是标题后半截，不再挂第二遍。
    expect(row.textContent).toBe("新建任务 #1 任务A");
  });

  it("认不出结构化与文案时退回结果原文", () => {
    render(<ToolCardHost item={tool({ input: { subject: "x" }, result: "boom", isError: true, doneAt: 1 })} />);
    expect(screen.getByText("失败")).toBeInTheDocument();
    expect(screen.getByText("boom")).toBeInTheDocument();
  });
});

describe("TaskUpdate 卡片", () => {
  it("标题写出状态变化（旧状态 → 新状态）", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "TaskUpdate",
          input: { taskId: "1", status: "in_progress" },
          result: "Updated task #1 status",
          structured: { success: true, taskId: "1", updatedFields: ["status"], statusChange: { from: "pending", to: "in_progress" } },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("更新任务 #1 · 待完成 → 进行中")).toBeInTheDocument();
    expect(screen.getByText("已更新")).toBeInTheDocument();
    // 变更字段说人话（「状态」而非 `status`）。
    expect(screen.getByText("本次变更：状态")).toBeInTheDocument();
  });

  it("删除：标题与状态写「已删除」，不画状态行", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "TaskUpdate",
          input: { taskId: "3", subject: "旧任务", status: "deleted" },
          result: "Updated task #3 status",
          structured: { success: true, taskId: "3" },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("更新任务 #3 · 已删除")).toBeInTheDocument();
    expect(screen.getByText("已删除")).toBeInTheDocument();
    expect(screen.getByText("旧任务")).toBeInTheDocument();
  });
});

describe("TaskGet 卡片", () => {
  it("标题带 #id 与标题，正文可展开说明", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "TaskGet",
          input: { taskId: "1" },
          result: "Task #1: 验证依赖\nStatus: completed\nDescription: 创建一条用于验证依赖的任务。",
          structured: {
            task: { id: "1", subject: "验证依赖", description: "创建一条用于验证依赖的任务。", status: "completed", blocks: [], blockedBy: [] },
          },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("查看任务 #1 验证依赖")).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    // 说明进折叠块（长文本不直接铺开）。
    expect(screen.getByText("说明")).toBeInTheDocument();
  });
});

describe("TaskList 卡片", () => {
  it("逐条列出任务，状态说人话", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "TaskList",
          input: {},
          result: "#1 [in_progress] 任务A\n#2 [pending] 任务B [blocked by #1]",
          structured: {
            tasks: [
              { id: "1", subject: "任务A", status: "in_progress", blockedBy: [] },
              { id: "2", subject: "任务B", status: "pending", blockedBy: ["1"] },
            ],
          },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("任务清单 · 2 条")).toBeInTheDocument();
    expect(screen.getByText("任务A")).toBeInTheDocument();
    expect(screen.getByText("任务B")).toBeInTheDocument();
    // 状态是中文（不是 `in_progress` / `pending`）。
    expect(screen.getByText("进行中")).toBeInTheDocument();
    expect(screen.getByText("待完成")).toBeInTheDocument();
    expect(screen.getByText("等待 #1")).toBeInTheDocument();
  });

  it("空清单写「没有任务」", () => {
    render(<ToolCardHost item={tool({ name: "TaskList", input: {}, result: "No tasks found", structured: { tasks: [] }, doneAt: 1 })} />);
    expect(screen.getByText("任务清单 · 没有")).toBeInTheDocument();
    expect(screen.getByText("当前没有任务。")).toBeInTheDocument();
  });
});

describe("TodoWrite / mcp__ccweb__todo_write 快照卡片", () => {
  const snapshot = {
    todos: [
      { content: "读代码", status: "completed" },
      { content: "改实现", status: "in_progress", activeForm: "正在改实现" },
      { content: "跑测试", status: "pending" },
    ],
  };

  for (const name of ["TodoWrite", "mcp__ccweb__todo_write"]) {
    it(`${name} 按任务行渲染，不摊 JSON`, () => {
      render(
        <ToolCardHost
          item={tool({
            name,
            input: snapshot,
            result: "任务清单已更新（共 3 项：1 已完成 · 1 进行中 · 1 待完成）。",
            doneAt: 1,
          })}
        />,
      );
      expect(screen.getByText("更新任务清单 · 3 项")).toBeInTheDocument();
      expect(screen.getByText("已更新")).toBeInTheDocument();
      expect(screen.getByText("1 已完成 · 1 进行中 · 1 待完成")).toBeInTheDocument();
      expect(screen.getByText("读代码")).toBeInTheDocument();
      expect(screen.getByText("正在改实现")).toBeInTheDocument();
      expect(screen.getByText("跑测试")).toBeInTheDocument();
      expect(screen.getByText("进行中")).toBeInTheDocument();
      expect(document.body.textContent).not.toContain('"content"');
    });
  }

  it("清空快照：标题写清空、正文给一句提示", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "mcp__ccweb__todo_write",
          input: { todos: [] },
          result: "任务清单已清空。",
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("清空任务清单")).toBeInTheDocument();
    expect(screen.getByText("已清空")).toBeInTheDocument();
    expect(screen.getByText("任务清单已清空。", { selector: "p" })).toBeInTheDocument();
  });

  it("失败时显示后端返回的原因", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "mcp__ccweb__todo_write",
          input: { todos: [{ content: "做", status: "weird" }] },
          result: "任务清单未更新：第 1 项 status 非法",
          isError: true,
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("失败")).toBeInTheDocument();
    expect(screen.getByText(/任务清单未更新/)).toBeInTheDocument();
  });

  it("紧凑行显示标题，不重复挂 [N] 摘要", () => {
    render(
      <ToolCardHost
        dense
        item={tool({
          name: "mcp__ccweb__todo_write",
          input: snapshot,
          result: "ok",
          doneAt: 1,
        })}
      />,
    );
    const row = screen.getByRole("button", { expanded: false });
    expect(row.textContent).toContain("更新任务清单 · 3 项");
    expect(row.textContent).not.toContain("[3]");
  });
});

describe("兜底卡片的入参渲染（按形状）", () => {
  it("未知工具不再摊 JSON：路径可点、字段按值形状摆", () => {
    render(
      <ToolCwdContext.Provider value={CWD}>
        <ToolCardHost
          item={tool({
            name: "SomeFutureTool",
            input: { file_path: `${CWD}/a.md`, note: "看看这个", count: 3, verbose: true },
            doneAt: 1,
          })}
        />
      </ToolCwdContext.Provider>,
    );
    const container = document.body;
    expect(screen.getByText("调用工具 SomeFutureTool")).toBeInTheDocument();
    // `file_path` 是文件行（工作区内折相对路径），不再是一串 JSON。
    expect(container.textContent).toContain("a.md");
    expect(container.textContent).toContain("看看这个");
    // 字段名 + 值的结构化呈现。
    expect(container.textContent).not.toContain('"note"');
  });

  it("未知工具的 description 不吞（兜底卡片要把它当普通字段摊开）", () => {
    render(
      <ToolCardHost
        item={tool({ name: "some__mcp_tool", input: { description: "一句话说明", value: 1 }, doneAt: 1 })}
      />,
    );
    expect(screen.getByText("一句话说明")).toBeInTheDocument();
  });

  it("结果仍在，短结果包框、长结果进折叠块", () => {
    const long = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n");
    render(<ToolCardHost item={tool({ name: "SomeFutureTool", input: {}, result: long, doneAt: 1 })} />);
    expect(screen.getByText("8 行")).toBeInTheDocument();
  });
});
