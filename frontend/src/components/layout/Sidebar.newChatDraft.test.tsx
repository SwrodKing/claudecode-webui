import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { Sidebar } from "./Sidebar";
import { useAppStore } from "../../store/useAppStore";
import { resetExpandedCache } from "../../lib/workspaceExpand";
import { resetHiddenFeaturesCache } from "../../lib/sidebarFeatures";

// 「草稿态新对话页」在侧栏要有一行，否则点「+」之后工作区里什么都没有、像没生效。
// 这一行**不是**后端列表里的对话（没有进程、没有 id，见 store.createSession），
// 所以它是渲染出来的虚拟行：不可拖拽、没有管理菜单、钉在当前工作区那组的最前。
const cwd = "/w/demo";
const other = "/w/other";

function seed(convLen: number) {
  localStorage.clear();
  resetHiddenFeaturesCache();
  resetExpandedCache();
  useAppStore.setState({
    workspaces: [
      { path: cwd, name: "demo", last_used: "", exists: true },
      { path: other, name: "other", last_used: "", exists: true },
    ],
    currentWorkspace: cwd,
    activeId: null,
    newChatDraft: true,
    items: {},
    starting: false,
    conversations: Array.from({ length: convLen }, (_, i) => ({
      id: `c${i}`,
      cwd,
      title: `对话 ${i}`,
      created_at: "",
      last_active: "2026-01-02T00:00:00Z",
      messages: 2,
      archived: false,
      live: false,
    })),
  } as never);
}

function renderSidebar(over: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  return render(
    <Sidebar
      onToggleCollapse={() => {}}
      onOpenSettings={() => {}}
      onAddWorkspace={() => {}}
      onOpenFeature={() => {}}
      {...over}
    />,
  );
}

describe("侧栏的草稿态「新对话」行", () => {
  beforeEach(() => seed(2));

  it("草稿态开着时显示一行「新对话」", () => {
    const { container } = renderSidebar();
    expect(container.querySelector("[data-new-chat-draft]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "新对话（尚未发送）" })).toBeInTheDocument();
  });

  it("它不可拖拽、也没有管理菜单（那些都需要对话 id）", () => {
    const { container } = renderSidebar();
    const row = container.querySelector("[data-new-chat-draft]") as HTMLElement;
    expect(row.getAttribute("draggable")).not.toBe("true");
    // 行内只有那一个「回到对话区」的按钮，没有归档 / 置顶 / 更多。
    expect(row.querySelectorAll("button")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /管理对话 新对话/ })).toBeNull();
  });

  it("点它只是回到对话区（activeId 已经是空，不需要再建会话）", () => {
    const calls: string[] = [];
    renderSidebar({ onOpenChat: () => calls.push("open") });
    fireEvent.click(screen.getByRole("button", { name: "新对话（尚未发送）" }));
    expect(calls).toEqual(["open"]);
    // 关键：没有顺手 CREATE 任何东西。
    expect(useAppStore.getState().activeId).toBeNull();
  });

  it("不在草稿态时不显示（真实对话列表不该多一行）", () => {
    useAppStore.setState({ newChatDraft: false } as never);
    const { container } = renderSidebar();
    expect(container.querySelector("[data-new-chat-draft]")).toBeNull();
  });

  it("工作区一条对话都没有时，草稿行仍然在（不是「暂无对话」）", () => {
    seed(0);
    const { container } = renderSidebar();
    expect(container.querySelector("[data-new-chat-draft]")).not.toBeNull();
    expect(screen.queryByText("暂无对话")).toBeNull();
  });

  it("搜索时不摆：混在结果里会让人以为它一直在", async () => {
    const { container } = renderSidebar();
    // 搜索框在页头，默认是收起的：先展开再输入。
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    });
    const input = screen.getByPlaceholderText("搜索工作区或对话");
    await act(async () => {
      fireEvent.change(input, { target: { value: "对话 1" } });
    });
    expect(container.querySelector("[data-new-chat-draft]")).toBeNull();
  });
});

describe("草稿态行与真实空壳行的区别", () => {
  beforeEach(() => {
    // 真实空壳：有 id、有进程（旧版本建的），标题也回落成「新对话」。
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      currentWorkspace: cwd,
      activeId: "blank-real",
      newChatDraft: false,
      items: {},
      starting: false,
      conversations: [
        {
          id: "blank-real",
          cwd,
          title: "",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 0,
          archived: false,
          live: true,
        },
      ],
    } as never);
  });

  // 两者标题都是「新对话」，但真实空壳有「删除」入口（清掉它），草稿行没有对象可删。
  it("真实空壳有更多按钮，草稿行没有；两者不会同时出现", () => {
    const { container } = renderSidebar();
    expect(container.querySelector("[data-new-chat-draft]")).toBeNull();
    expect(screen.getByRole("button", { name: "管理对话 新对话" })).toBeInTheDocument();
  });
});
