import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ConversationPicker, filterConversations, pickableConversations } from "./ConversationPicker";
import { useAppStore } from "../../store/useAppStore";
import type { ConversationInfo } from "../../transport/types";

function conv(over: Partial<ConversationInfo> & { id: string }): ConversationInfo {
  return {
    cwd: "/w/demo",
    title: "",
    created_at: "2026-01-01T00:00:00Z",
    last_active: "2026-01-01T00:00:00Z",
    messages: 1,
    archived: false,
    live: false,
    ...over,
  };
}

describe("pickableConversations", () => {
  it("滤掉归档的，按最近更新排序", () => {
    const list = [
      conv({ id: "old", title: "旧的", last_message_at: "2026-01-02T00:00:00Z" }),
      conv({ id: "new", title: "新的", last_message_at: "2026-03-01T00:00:00Z" }),
      conv({ id: "arch", title: "归档的", archived: true, last_message_at: "2026-04-01T00:00:00Z" }),
    ];
    expect(pickableConversations(list).map((c) => c.id)).toEqual(["new", "old"]);
  });

  // 排序走 `conversationTime()` = `max(created_at, last_message_at)`，**不看
  // `last_active`**：那是打开时间，点开一条老对话就会把它顶到最前（见坑库
  // conversations-sync）。这条用例钉的是「打开过但没说话的对话不会因为被打开而靠前」。
  it("不看 last_active", () => {
    const list = [
      conv({ id: "a", last_message_at: "2026-01-01T00:00:00Z", last_active: "2026-12-01T00:00:00Z" }),
      conv({ id: "b", last_message_at: "2026-06-01T00:00:00Z", last_active: "2026-06-01T00:00:00Z" }),
    ];
    expect(pickableConversations(list).map((c) => c.id)).toEqual(["b", "a"]);
  });
});

describe("filterConversations", () => {
  const titleOf = (c: ConversationInfo) => c.title || "新对话";
  const list = [
    conv({ id: "1", title: "部署脚本" }),
    conv({ id: "2", title: "写周报", cwd: "/w/notes" }),
  ];

  it("空查询返回原样", () => {
    expect(filterConversations(list, "   ", titleOf)).toHaveLength(2);
  });

  it("标题与工作目录都能搜", () => {
    expect(filterConversations(list, "周报", titleOf).map((c) => c.id)).toEqual(["2"]);
    expect(filterConversations(list, "notes", titleOf).map((c) => c.id)).toEqual(["2"]);
    expect(filterConversations(list, "DEMO", titleOf).map((c) => c.id)).toEqual(["1"]);
  });
});

describe("ConversationPicker", () => {
  beforeEach(() => {
    useAppStore.setState({
      conversations: [
        conv({ id: "c1", title: "部署脚本", last_message_at: "2026-03-01T00:00:00Z" }),
        conv({ id: "c2", title: "写周报", last_message_at: "2026-02-01T00:00:00Z" }),
        conv({ id: "c3", title: "归档的", archived: true, last_message_at: "2026-04-01T00:00:00Z" }),
      ],
      workspaces: [{ path: "/w/demo", name: "演示项目", last_used: "", exists: true }],
      // 打开弹窗会拉一次列表；测试里不发请求。
      refreshConversations: async () => {},
    });
  });

  // 行上**只显示工作区名**，不显示绝对路径；完整路径挂 `title` 供悬浮查看。
  // 搜索仍要能按路径与工作区名命中（用户照着屏幕上那个名字打）。
  it("行上显示工作区名而不是完整路径", () => {
    render(<ConversationPicker open onClose={() => {}} onPick={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "选择对话" });
    // 两条未归档的对话都在 /w/demo 里，所以名字出现两次。
    const names = within(dialog).getAllByText("演示项目");
    expect(names).toHaveLength(2);
    expect(names[0].getAttribute("title")).toBe("/w/demo");
    expect(within(dialog).queryByText("/w/demo")).toBeNull();

    // 按显示名搜能命中；按路径搜也能命中。
    fireEvent.change(within(dialog).getByRole("textbox", { name: "搜索对话" }), { target: { value: "演示" } });
    expect(within(dialog).getByText("部署脚本")).toBeTruthy();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "搜索对话" }), { target: { value: "/w/demo" } });
    expect(within(dialog).getByText("部署脚本")).toBeTruthy();
  });

  it("只列未归档的，搜索能过滤，点一行就回调并关闭", () => {
    const picked: string[] = [];
    let closed = false;
    render(
      <ConversationPicker
        open
        onClose={() => {
          closed = true;
        }}
        onPick={(c) => picked.push(c.id)}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "选择对话" });
    expect(within(dialog).getByText("部署脚本")).toBeTruthy();
    expect(within(dialog).queryByText("归档的")).toBeNull();

    fireEvent.change(within(dialog).getByRole("textbox", { name: "搜索对话" }), { target: { value: "周报" } });
    expect(within(dialog).queryByText("部署脚本")).toBeNull();

    fireEvent.click(within(dialog).getByText("写周报"));
    expect(picked).toEqual(["c2"]);
    expect(closed).toBe(true);
  });

  it("搜不到时给一句空态", () => {
    render(<ConversationPicker open onClose={() => {}} onPick={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "选择对话" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "搜索对话" }), { target: { value: "不存在" } });
    expect(within(dialog).getByText("没有匹配的对话。")).toBeTruthy();
  });
});
