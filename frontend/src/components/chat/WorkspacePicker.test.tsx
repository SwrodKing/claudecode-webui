import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ModePicker, WorkspacePicker } from "./WorkspacePicker";
import { resetSessionModeCache, sessionModePref, setSessionModePref } from "../../lib/sessionMode";
import { useAppStore } from "../../store/useAppStore";
import type { WorkspaceEntry } from "../../transport/types";

const ws = (path: string, name: string): WorkspaceEntry => ({
  path,
  name,
  last_used: "",
  exists: true,
});

const WORKSPACES = [ws("/vol1/1000/tmp", "tmp"), ws("/vol1/1000/workspace/app", "app")];

function setup(overrides: Partial<React.ComponentProps<typeof WorkspacePicker>> = {}) {
  const onPick = vi.fn();
  const onAdd = vi.fn();
  render(<WorkspacePicker workspaces={WORKSPACES} current="/vol1/1000/tmp" onPick={onPick} onAdd={onAdd} {...overrides} />);
  return { onPick, onAdd };
}

describe("WorkspacePicker", () => {
  it("触发器显示当前工作区的显示名", () => {
    setup();
    expect(screen.getByRole("button", { name: "工作区" })).toHaveTextContent("tmp");
  });

  it("展开后列出全部工作区，选中即回调该路径", () => {
    const { onPick } = setup();
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));

    const item = screen.getByRole("menuitem", { name: /app/ });
    fireEvent.click(item);
    expect(onPick).toHaveBeenCalledWith("/vol1/1000/workspace/app");
  });

  it("菜单里带「添加工作区…」入口", () => {
    const { onAdd } = setup();
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));

    fireEvent.click(screen.getByRole("menuitem", { name: /添加工作区/ }));
    expect(onAdd).toHaveBeenCalled();
  });

  it("一个目录都没授权时，点一下直接走「添加工作区」而不是弹空菜单", () => {
    const { onAdd } = setup({ workspaces: [], current: "" });

    fireEvent.click(screen.getByRole("button", { name: "工作区" }));

    expect(onAdd).toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("ModePicker", () => {
  beforeEach(() => {
    localStorage.clear();
    resetSessionModeCache();
    useAppStore.setState({ newChatMode: null });
  });

  it("默认标准模式", () => {
    render(<ModePicker />);
    expect(screen.getByRole("button", { name: "会话模式" })).toHaveTextContent("标准模式");
  });

  it("选极简之后只改这一次新建的档位，**不写本机偏好**", () => {
    render(<ModePicker />);
    fireEvent.click(screen.getByRole("button", { name: "会话模式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /极简模式/ }));

    // 这一档属于「这次新建」。
    expect(useAppStore.getState().newChatMode).toBe("minimal");
    // 设置页里的默认档不能被它顺手改掉（用户没有表达那个意思）。
    expect(sessionModePref()).toBe("standard");
    expect(localStorage.getItem("ccweb-session-mode")).toBeNull();
    expect(screen.getByRole("button", { name: "会话模式" })).toHaveTextContent("极简模式");
  });

  it("没临时选过时显示设置里的默认档", () => {
    setSessionModePref("minimal");
    render(<ModePicker />);
    expect(screen.getByRole("button", { name: "会话模式" })).toHaveTextContent("极简模式");
  });

  it("设置页改了默认档，正开着的新对话页立刻跟上（临时选择是 null）", () => {
    render(<ModePicker />);
    expect(screen.getByRole("button", { name: "会话模式" })).toHaveTextContent("标准模式");
    act(() => setSessionModePref("minimal"));
    expect(screen.getByRole("button", { name: "会话模式" })).toHaveTextContent("极简模式");
  });

  it("选中态按当前档位给", () => {
    useAppStore.setState({ newChatMode: "minimal" });
    render(<ModePicker />);
    fireEvent.click(screen.getByRole("button", { name: "会话模式" }));
    expect(screen.getByRole("menuitemradio", { name: /极简模式/ })).toHaveAttribute("aria-checked", "true");
  });

  it("菜单里有聊天模式这一档；选中后按钮与菜单跟着变，仍不写本机偏好", () => {
    render(<ModePicker />);
    fireEvent.click(screen.getByRole("button", { name: "会话模式" }));
    const chatItem = screen.getByRole("menuitemradio", { name: /聊天模式/ });
    // 菜单里要说清它砍掉了什么（只有联网搜索、不碰文件）。
    expect(chatItem).toHaveTextContent(/仅联网搜索/);
    fireEvent.click(chatItem);

    expect(useAppStore.getState().newChatMode).toBe("chat");
    expect(sessionModePref()).toBe("standard");
    expect(localStorage.getItem("ccweb-session-mode")).toBeNull();
    expect(screen.getByRole("button", { name: "会话模式" })).toHaveTextContent("聊天模式");

    fireEvent.click(screen.getByRole("button", { name: "会话模式" }));
    expect(screen.getByRole("menuitemradio", { name: /聊天模式/ })).toHaveAttribute("aria-checked", "true");
  });

  it("本机偏好设成聊天模式时显示聊天模式", () => {
    setSessionModePref("chat");
    render(<ModePicker />);
    expect(screen.getByRole("button", { name: "会话模式" })).toHaveTextContent("聊天模式");
  });

  it("disabled 时不响应点击", () => {
    render(<ModePicker disabled />);
    fireEvent.click(screen.getByRole("button", { name: "会话模式" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
