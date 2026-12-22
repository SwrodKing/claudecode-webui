import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import { TIMELINE_TOOLS } from "../../lib/timeline";
import type { ToolItem } from "../../lib/model";

function tool(name: string, input: unknown, result?: string, over: Partial<ToolItem> = {}): ToolItem {
  return { id: "i1", seq: 0, ts: 0, kind: "tool", toolUseId: "tu1", name, input, result, ...over };
}

const TREE_RESULT = JSON.stringify({
  active_tree_id: "tree-1",
  tree: {
    id: "tree-1",
    title: "时间线能力端到端审查",
    progress: 0.25,
    status: "active",
    counts: { total: 4, done: 1, active: 0, pending: 3, blocked: 0, paused: 0 },
  },
  trees: [
    {
      id: "tree-1",
      title: "时间线能力端到端审查",
      progress: 0.25,
      status: "active",
      counts: { total: 4, done: 1, active: 0, pending: 3, blocked: 0, paused: 0 },
    },
    {
      id: "tree-0",
      title: "旧任务树",
      progress: 1,
      status: "done",
      counts: { total: 2, done: 2, active: 0, pending: 0, blocked: 0, paused: 0 },
    },
  ],
});

describe("时间线工具卡片", () => {
  it("timeline_tree 渲染入参标签与任务树摘要，不再摊裸 JSON", () => {
    const { container } = render(
      <ToolCardHost
        item={tool(
          TIMELINE_TOOLS.tree,
          { action: "start", title: "时间线能力端到端审查", description: "审查持久任务树能力" },
          TREE_RESULT,
        )}
      />,
    );
    expect(screen.getByText("创建或选择任务树")).toBeInTheDocument();
    expect(screen.getByText("动作")).toBeInTheDocument();
    expect(screen.getByText("start")).toBeInTheDocument();
    expect(screen.getByText("说明")).toBeInTheDocument();
    expect(screen.getByText("审查持久任务树能力")).toBeInTheDocument();
    expect(screen.getByText("标题")).toBeInTheDocument();
    expect(screen.getAllByText("时间线能力端到端审查").length).toBeGreaterThan(0);
    expect(screen.getByText("1/4 项任务已完成")).toBeInTheDocument();
    expect(screen.getAllByText("25%").length).toBeGreaterThan(0);
    expect(screen.getByText("全部任务树（2）")).toBeInTheDocument();
    expect(container.textContent).not.toContain("active_tree_id");
  });

  it("timeline_read 整棵树：展示树摘要、进度与层级任务", () => {
    const result = JSON.stringify({
      active_tree_id: "tree-1",
      tree: {
        id: "tree-1",
        title: "端到端审查",
        description: "审查持久任务树能力",
        progress: 0.5,
        status: "active",
        parts: { done: 0.5, active: 0, pending: 0.5, blocked: 0 },
        counts: { total: 2, done: 1, active: 0, pending: 1, blocked: 0, paused: 0 },
        tasks: [
          { id: "g", title: "后端", status: "pending", group: true, done: [0, 0], weight: 1, progress: 0.5, parts: {} },
          { id: "a", parent: "g", title: "存储审计", status: "done", done: [2, 2], weight: 1, progress: 1, parts: {} },
          { id: "b", parent: "g", title: "接口测试", status: "pending", done: [0, 2], weight: 1, progress: 0, parts: {}, note: "待开始" },
        ],
      },
      trees: [],
    });
    const { container } = render(
      <ToolCardHost item={tool(TIMELINE_TOOLS.read, {}, result)} />,
    );
    expect(screen.getByText("读取任务树")).toBeInTheDocument();
    expect(screen.getByText("端到端审查")).toBeInTheDocument();
    expect(screen.getByText("审查持久任务树能力")).toBeInTheDocument();
    expect(screen.getByText("1/2 项任务已完成")).toBeInTheDocument();
    expect(screen.getByText("存储审计")).toBeInTheDocument();
    expect(screen.getByText("接口测试")).toBeInTheDocument();
    expect(container.textContent).toContain("待开始");
    expect(container.textContent).not.toContain('"active_tree_id"');
  });

  it("timeline_read 按状态过滤 / 单任务详情都有结构化展示", () => {
    const filtered = JSON.stringify({
      tree: { id: "t1", title: "发布", status: "active", progress: 0.25, counts: {} },
      tasks: [{ id: "b", title: "验证", status: "pending", done: [0, 1], progress: 0, parts: {} }],
      total: 3,
      has_more: true,
    });
    const { container } = render(
      <ToolCardHost
        item={tool(TIMELINE_TOOLS.read, { status: "unfinished", limit: 1 }, filtered)}
      />,
    );
    expect(screen.getByText("状态")).toBeInTheDocument();
    expect(screen.getByText("unfinished")).toBeInTheDocument();
    expect(screen.getByText("匹配 3 项任务")).toBeInTheDocument();
    expect(screen.getByText("验证")).toBeInTheDocument();
    expect(container.textContent).toContain("仅显示前 1 项");

    const detail = JSON.stringify({
      tree: { id: "t1", title: "发布", status: "active", progress: 0.25, counts: {} },
      task: {
        id: "a",
        title: "实现",
        status: "active",
        done: [1, 2],
        weight: 2,
        progress: 0.5,
        parts: { done: 0.5, active: 0, pending: 0.5, blocked: 0 },
        description: "补齐卡片",
        note: "进行中",
      },
    });
    render(<ToolCardHost item={tool(TIMELINE_TOOLS.read, { task: "a" }, detail)} />);
    expect(screen.getAllByText("实现").length).toBeGreaterThan(0);
    expect(screen.getByText("完成 1/2 步")).toBeInTheDocument();
    expect(screen.getByText("权重 ×2")).toBeInTheDocument();
    expect(screen.getByText("补齐卡片")).toBeInTheDocument();
    expect(screen.getByText("备注：进行中")).toBeInTheDocument();
  });

  it("timeline_read 空任务树给出可读空态", () => {
    render(
      <ToolCardHost
        item={tool(TIMELINE_TOOLS.read, {}, JSON.stringify({ active_tree_id: "", tree: null, trees: [] }))}
      />,
    );
    expect(screen.getByText("还没有任务树。")).toBeInTheDocument();
  });

  it("timeline_pull 展示下一步建议、计数与待办任务", () => {
    const result = JSON.stringify({
      tree: { id: "t1", title: "发布", status: "active", progress: 0.5, counts: { total: 3, done: 1, active: 1, pending: 1 } },
      next: "work",
      counts: { total: 3, done: 1, active: 1, pending: 1, blocked: 0, paused: 0 },
      tasks: [
        { id: "a", title: "实现", status: "active", done: [1, 2], progress: 0.5, note: "正在做" },
        { id: "b", title: "验证", status: "pending", done: [0, 1], progress: 0 },
      ],
      total: 4,
      has_more: true,
    });
    const { container } = render(
      <ToolCardHost item={tool(TIMELINE_TOOLS.pull, { tree: "t1", limit: 2 }, result)} />,
    );
    expect(screen.getByText("检查剩余任务")).toBeInTheDocument();
    expect(screen.getByText("继续完成未完成任务")).toBeInTheDocument();
    expect(screen.getByText("待办 4 项")).toBeInTheDocument();
    expect(screen.getByText("实现")).toBeInTheDocument();
    expect(screen.getByText("验证")).toBeInTheDocument();
    expect(container.textContent).toContain("正在做");
    expect(container.textContent).toContain("仅显示前 2 项，共 4 项");
    expect(container.textContent).not.toContain('"next"');
  });

  it("timeline_reply 渲染回复引用、回复正文与计划状态，不再摊裸 JSON", () => {
    const result = JSON.stringify({ annotation: "note-1", replied: true, planState: "applied" });
    const { container } = render(
      <ToolCardHost
        item={tool(
          TIMELINE_TOOLS.reply,
          { id: "note-1", text: "已按要求暂停任务" },
          result,
        )}
      />,
    );
    expect(screen.getByText("回复时间线讨论")).toBeInTheDocument();
    expect(screen.getByText("note-1")).toBeInTheDocument();
    expect(screen.getByText("已按要求暂停任务")).toBeInTheDocument();
    expect(screen.getByText("计划已更新")).toBeInTheDocument();
    expect(screen.getByText("已回复")).toBeInTheDocument();
    expect(container.textContent).not.toContain('"planState"');
  });

  it("认不出的结果退回原始文本", () => {
    const { container } = render(
      <ToolCardHost item={tool(TIMELINE_TOOLS.tree, { action: "start" }, "plain failure", { isError: true })} />,
    );
    expect(container.textContent).toContain("plain failure");
    expect(screen.getByText("失败")).toBeInTheDocument();
  });
});
