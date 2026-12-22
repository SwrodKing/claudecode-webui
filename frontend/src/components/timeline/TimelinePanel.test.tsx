import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TimelinePanel } from "./TimelinePanel";
import { TimelineDock } from "./TimelineDock";
import { TimelineTaskBody } from "../tools/TimelineCard";
import { OpenTimelineContext } from "../chat/openTimeline";
import { useAppStore } from "../../store/useAppStore";
import { useTimelineStore } from "../../store/useTimelineStore";
import type { TimelineTree } from "../../transport/types";
import type { ToolItem } from "../../lib/model";
import { TIMELINE_TOOLS } from "../../lib/timeline";

vi.mock("../../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runtime")>();
  return { ...actual, apiFetch: vi.fn() };
});
const { apiFetch } = await import("../../lib/runtime");

const tree: TimelineTree = {
  id: "tree-1",
  title: "发布评审",
  description: "上线前检查",
  status: "active",
  progress: 0.75,
  parts: { done: 0.5, active: 0.25, pending: 0.25, blocked: 0 },
  counts: { total: 2, done: 1, active: 1, pending: 0, blocked: 0, paused: 0 },
  created_at: 1,
  tasks: [
    {
      id: "review",
      title: "评审",
      status: "active",
      done: [0, 1],
      weight: 1,
      progress: 0.75,
      parts: { done: 0.5, active: 0.25, pending: 0.25, blocked: 0 },
      group: true,
    },
    {
      id: "check",
      parent: "review",
      title: "检查变更",
      status: "done",
      done: [1, 1],
      weight: 1,
      note: "已检查",
      progress: 1,
      parts: { done: 1, active: 0, pending: 0, blocked: 0 },
    },
    {
      id: "verify",
      parent: "review",
      title: "运行验证",
      status: "active",
      done: [1, 2],
      weight: 1,
      note: "进行中",
      progress: 0.5,
      parts: { done: 0.5, active: 0.5, pending: 0, blocked: 0 },
    },
  ],
};

function setup(overrides: Partial<TimelineTree>[] = []) {
  vi.mocked(apiFetch).mockResolvedValue({
    enabled: true,
    conversation_id: "s1",
    trees: overrides.length > 0 ? overrides : [tree],
    active_tree_id: "tree-1",
  });
  useAppStore.setState({
    activeId: "s1",
    items: { s1: [] },
    settings: { timeline_enabled: true, timeline_active: true } as never,
  });
  useTimelineStore.setState({ entries: {} });
}

beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
});

describe("TimelinePanel", () => {
  it("展示任务树、整体进度、叶任务与备注", async () => {
    setup();
    render(<TimelinePanel sessionId="s1" active />);
    await waitFor(() => expect(screen.getByText("发布评审")).toBeInTheDocument());
    expect(screen.getByText("上线前检查")).toBeInTheDocument();
    expect(screen.getAllByText("75%").length).toBeGreaterThan(0);
    expect(screen.getByText("1/2 项任务已完成")).toBeInTheDocument();
    expect(screen.getByText("检查变更")).toBeInTheDocument();
    expect(screen.getByText("运行验证")).toBeInTheDocument();
    expect(screen.getByText("已检查")).toBeInTheDocument();
    expect(screen.getAllByText("进行中").length).toBeGreaterThan(0);
    expect(apiFetch).toHaveBeenCalledWith("/api/timeline?conversation=s1");
  });

  it("分组可以折叠 / 展开子任务", async () => {
    setup();
    render(<TimelinePanel sessionId="s1" active />);
    await waitFor(() => expect(screen.getByText("检查变更")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "收起子任务" }));
    expect(screen.queryByText("检查变更")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开子任务" }));
    expect(screen.getByText("检查变更")).toBeInTheDocument();
  });

  it("没有任务树时显示空状态", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ enabled: true, conversation_id: "s1", trees: [] });
    useAppStore.setState({ activeId: "s1", items: { s1: [] }, settings: { timeline_enabled: true, timeline_active: true } as never });
    useTimelineStore.setState({ entries: {} });
    render(<TimelinePanel sessionId="s1" active />);
    await waitFor(() => expect(screen.getByText("还没有任务树")).toBeInTheDocument());
  });

  it("功能关闭时不请求接口也不渲染", async () => {
    useAppStore.setState({ activeId: "s1", items: { s1: [] }, settings: { timeline_enabled: false, timeline_active: false } as never });
    useTimelineStore.setState({ entries: {} });
    const { container } = render(<TimelinePanel sessionId="s1" active />);
    expect(container.textContent).toBe("");
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("设置开着但内置 MCP 被停用（timeline_active=false）时回退，不显示时间线", async () => {
    useAppStore.setState({ activeId: "s1", items: { s1: [] }, settings: { timeline_enabled: true, timeline_active: false } as never });
    useTimelineStore.setState({ entries: {} });
    const { container } = render(<TimelinePanel sessionId="s1" active />);
    expect(container.textContent).toBe("");
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe("TimelineDock", () => {
  it("显示当前树进度并可点击打开侧栏", async () => {
    setup();
    const onOpen = vi.fn();
    render(<TimelineDock sessionId="s1" onOpen={onOpen} />);
    await waitFor(() => expect(screen.getByText("发布评审")).toBeInTheDocument());
    expect(screen.getByText("75%")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开时间线任务树" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe("TimelineTaskBody", () => {
  it("展示回执的进度变化与任务列表", () => {
    const item: ToolItem = {
      id: "t1",
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: "tu1",
      name: TIMELINE_TOOLS.tasks,
      input: {},
      result: JSON.stringify({
        tree: { id: "tree-1", title: "发布评审", progress: 0.75, status: "active" },
        receipt: {
          version: 1,
          tree_id: "tree-1",
          tree_title: "发布评审",
          at: 1000,
          before: 0.25,
          after: 0.75,
          total: 3,
          tasks: [
            { id: "a", title: "检查变更", status: "done", before: 0, after: 1 },
            { id: "b", title: "运行验证", status: "active", before: 0, after: 0.5, note: "进行中" },
          ],
        },
      }),
    };
    const open = vi.fn();
    render(
      <OpenTimelineContext.Provider value={open}>
        <TimelineTaskBody item={item} />
      </OpenTimelineContext.Provider>,
    );
    expect(screen.getByText("发布评审")).toBeInTheDocument();
    expect(screen.getByText("25% → 75%")).toBeInTheDocument();
    expect(screen.getByText(/检查变更/)).toBeInTheDocument();
    expect(screen.getByText("另有 1 项更新")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /打开/ }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("结果不是可解析的回执时退回原文", () => {
    const item: ToolItem = {
      id: "t2",
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: "tu2",
      name: TIMELINE_TOOLS.tasks,
      input: {},
      result: "plain failure",
      isError: true,
    };
    render(<TimelineTaskBody item={item} />);
    expect(screen.getByText("plain failure")).toBeInTheDocument();
  });
});

describe("TimelinePanel 任务详情 / 讨论 / 报告", () => {
  const withExtras = () => ({
    enabled: true,
    conversation_id: "s1",
    active_tree_id: "tree-1",
    trees: [tree],
    annotations: [
      {
        id: "note-1",
        target: { kind: "task", tree: "tree-1", task: "check" },
        text: "这里为什么要改？",
        created_at: 1000,
        reply: { text: "已确认原因", created_at: 2000 },
      },
    ],
    reports: [
      {
        id: "report-1",
        level: 1,
        start: 1000,
        end: 2000,
        source: "model",
        tool_count: 3,
        children: ["report-0"],
        summary: {
          progress: ["合并后的进展摘要"],
          uncertainties: ["待确认项"],
          user_actions: ["可以做的事"],
        },
      },
      {
        id: "report-0",
        level: 0,
        start: 0,
        end: 1000,
        source: "model",
        summary: { progress: ["原始进展"], uncertainties: [], user_actions: [] },
      },
    ],
    reports_enabled: true,
  });

  it("点任务标题展开详情：优先级、停顿按钮、讨论与更改记录", async () => {
    vi.mocked(apiFetch).mockResolvedValue(withExtras());
    useAppStore.setState({ activeId: "s1", items: { s1: [] }, settings: { timeline_enabled: true, timeline_active: true } as never });
    useTimelineStore.setState({ entries: {} });
    render(<TimelinePanel sessionId="s1" active />);
    await waitFor(() => expect(screen.getByText("检查变更")).toBeInTheDocument());
    fireEvent.click(screen.getByText("检查变更"));
    expect(screen.getByLabelText("优先级")).toBeInTheDocument();
    expect(screen.getByText("这里为什么要改？")).toBeInTheDocument();
    expect(screen.getByText("已确认原因")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("对这项任务留言或提问…")).toBeInTheDocument();
  });

  it("发送讨论会 POST /api/timeline/annotate", async () => {
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (url === "/api/timeline/annotate") return { notified: true };
      return withExtras();
    });
    useAppStore.setState({ activeId: "s1", items: { s1: [] }, settings: { timeline_enabled: true, timeline_active: true } as never });
    useTimelineStore.setState({ entries: {} });
    render(<TimelinePanel sessionId="s1" active />);
    await waitFor(() => expect(screen.getByText("检查变更")).toBeInTheDocument());
    fireEvent.click(screen.getByText("检查变更"));
    fireEvent.change(screen.getByPlaceholderText("对这项任务留言或提问…"), { target: { value: "补充一条留言" } });
    fireEvent.click(screen.getByRole("button", { name: "发送给智能体" }));
    await waitFor(() =>
      expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
        "/api/timeline/annotate",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("报告页签展示列表、详情与子报告链接", async () => {
    vi.mocked(apiFetch).mockResolvedValue(withExtras());
    useAppStore.setState({ activeId: "s1", items: { s1: [] }, settings: { timeline_enabled: true, timeline_active: true } as never });
    useTimelineStore.setState({ entries: {} });
    render(<TimelinePanel sessionId="s1" active />);
    await waitFor(() => expect(screen.getByText("发布评审")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /报告/ }));
    expect(screen.getByText("合并后的进展摘要")).toBeInTheDocument();
    fireEvent.click(screen.getByText("合并后的进展摘要"));
    expect(screen.getByText("待确认项")).toBeInTheDocument();
    expect(screen.getByText("可以做的事")).toBeInTheDocument();
    expect(screen.getByText("原始进展")).toBeInTheDocument();
  });
});

describe("TimelinePanel 任务行优先级", () => {
  it("任务行直接显示优先级下拉，修改会 POST /api/timeline/priority", async () => {
    vi.mocked(apiFetch).mockImplementation(async (url: string) => {
      if (url === "/api/timeline/priority") {
        return { enabled: true, conversation_id: "s1", trees: [tree], active_tree_id: "tree-1" };
      }
      return { enabled: true, conversation_id: "s1", trees: [tree], active_tree_id: "tree-1" };
    });
    useAppStore.setState({
      activeId: "s1",
      items: { s1: [] },
      settings: { timeline_enabled: true, timeline_active: true } as never,
    });
    useTimelineStore.setState({ entries: {} });
    render(<TimelinePanel sessionId="s1" active />);
    await waitFor(() => expect(screen.getByText("检查变更")).toBeInTheDocument());
    expect(document.querySelector("select")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "检查变更 优先级" }));
    fireEvent.click(screen.getByRole("option", { name: "P0 · 紧急" }));
    await waitFor(() =>
      expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
        "/api/timeline/priority",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ conversation: "s1", tree: "tree-1", task: "check", priority: "P0" }),
        }),
      ),
    );
  });

  it("任务树切换也使用自绘菜单", async () => {
    const second: TimelineTree = { ...tree, id: "tree-2", title: "第二棵树" };
    vi.mocked(apiFetch).mockResolvedValue({
      enabled: true,
      conversation_id: "s1",
      trees: [tree, second],
      active_tree_id: "tree-1",
    });
    useAppStore.setState({
      activeId: "s1",
      items: { s1: [] },
      settings: { timeline_enabled: true, timeline_active: true } as never,
    });
    useTimelineStore.setState({ entries: {} });
    render(<TimelinePanel sessionId="s1" active />);
    await waitFor(() => expect(screen.getByText("检查变更")).toBeInTheDocument());
    expect(document.querySelector("select")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "选择任务树" }));
    fireEvent.click(screen.getByRole("option", { name: "第二棵树" }));
    expect(screen.getByRole("button", { name: "选择任务树" })).toHaveTextContent("第二棵树");
  });
});
