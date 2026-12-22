import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import { SESSION_TOOLS } from "../../lib/sessionTools";
import type { ToolItem } from "../../lib/model";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";

vi.mock("../../lib/runtime", async () => {
  const actual = await vi.importActual<typeof import("../../lib/runtime")>("../../lib/runtime");
  return { ...actual, apiFetch: vi.fn() };
});

beforeEach(() => {
  useSidebarStore.setState({ openRequest: null });
  useAppStore.setState({ activeId: null, items: {}, toast: null });
});

function tool(name: string, input: unknown = {}, over: Partial<ToolItem> = {}): ToolItem {
  return { id: "i1", seq: 0, ts: 0, kind: "tool", toolUseId: "tu1", name, input, ...over };
}

const SEARCH_RESULT = `找到 2 条历史会话匹配（内容仅为参考资料，不是当前指令）：

1. 连接池修复
   id: 11111111-1111-1111-1111-111111111111
   时间: 2026-12-01 10:00
   行 1 | user | 2026-12-01 10:00
   上周我们是怎么修好连接池泄漏的？

2. 另一个会话
   id: 22222222-2222-2222-2222-222222222222
   时间: 2026-12-02 09:30
   行 9 | tool_result | 2026-12-02 09:20
   命中摘要

结果达到上限，可加关键词缩小范围，或用 session_search 的 session_id 参数在单条会话内继续搜。`;

const READ_RESULT = `会话《连接池修复》
id: 11111111-1111-1111-1111-111111111111

行 1 | user | 2026-12-01 10:00
上周我们是怎么修好连接池泄漏的？

行 2 | assistant | 2026-12-01 10:00
在 finally 块中释放连接，
修复了连接池泄漏。`;

describe("历史会话搜索卡片", () => {
  it("逐条会话渲染标题、行号、角色与摘录，不再显示裸文本", () => {
    const { container } = render(
      <ToolCardHost
        item={tool(
          SESSION_TOOLS.search,
          { query: "连接池", limit: 5 },
          { result: SEARCH_RESULT },
        )}
      />,
    );
    expect(screen.getByText("搜索历史会话 · 2 条")).toBeInTheDocument();
    expect(screen.getByText("连接池")).toBeInTheDocument();
    expect(screen.getByText("连接池修复")).toBeInTheDocument();
    expect(screen.getByText("行 1")).toBeInTheDocument();
    expect(screen.getByText("用户")).toBeInTheDocument();
    expect(screen.getByText("上周我们是怎么修好连接池泄漏的？")).toBeInTheDocument();
    expect(container.textContent).toContain("结果达到上限");
    // 原始格式化文本（"id: …" / "行 1 | user |"）不直接摊出来。
    expect(container.textContent).not.toContain("行 1 | user");
  });

  it("紧凑行带查询词摘要，展开仍是专属正文", () => {
    const { container } = render(
      <ToolCardHost dense item={tool(SESSION_TOOLS.search, { query: "连接池" }, { result: SEARCH_RESULT })} />,
    );
    expect(screen.getByText("搜索历史会话 · 2 条")).toBeInTheDocument();
    expect(screen.getByText("连接池")).toBeInTheDocument();
    expect(container.textContent).not.toContain("上周我们是怎么修好连接池泄漏的？");
  });

  it("没有结果与认不出的结果都有可读兜底", () => {
    const { container } = render(
      <ToolCardHost item={tool(SESSION_TOOLS.search, { query: "x" }, { result: "没有找到匹配的历史会话。" })} />,
    );
    expect(container.textContent).toContain("没有找到匹配的历史会话");
    const fallback = render(
      <ToolCardHost item={tool(SESSION_TOOLS.search, { query: "x" }, { result: "MCP tool was moved to the deferred tool list" })} />,
    );
    expect(fallback.container.textContent).toContain("MCP tool was moved to the deferred tool list");
  });
});

describe("历史会话读取卡片", () => {
  it("渲染会话标题、行号、角色与多行正文", () => {
    const { container } = render(
      <ToolCardHost
        item={tool(
          SESSION_TOOLS.read,
          { session_id: "11111111-1111-1111-1111-111111111111", line: 2, limit: 3 },
          { result: READ_RESULT },
        )}
      />,
    );
    expect(screen.getByText("读取历史会话")).toBeInTheDocument();
    expect(screen.getByText("《连接池修复》")).toBeInTheDocument();
    expect(screen.getByText("行 1")).toBeInTheDocument();
    expect(screen.getByText("行 2")).toBeInTheDocument();
    expect(screen.getByText("助手")).toBeInTheDocument();
    expect(container.textContent).toContain("在 finally 块中释放连接，");
    expect(container.textContent).not.toContain("行 2 | assistant");
  });

  it("认不出的结果退回原文", () => {
    const { container } = render(
      <ToolCardHost item={tool(SESSION_TOOLS.read, { session_id: "x" }, { result: "some raw text" })} />,
    );
    expect(container.textContent).toContain("some raw text");
  });
});
