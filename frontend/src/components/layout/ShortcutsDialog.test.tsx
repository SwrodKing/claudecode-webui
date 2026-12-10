// 速查面板：两条口径必须钉住——
// ① 只有真实登记的行才出现在面板里（面板与键位表不能各说各话）；
// ② 「中断本轮」在空闲时灰掉（按了不响，界面上要看得出来）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { I18nProvider } from "../../lib/i18n";
import { SHORTCUTS } from "../../lib/shortcuts";
import { resetBusyEnterCache } from "../../lib/busyEnter";
import { ShortcutsDialog } from "./ShortcutsDialog";

function open(busy = false, onClose = vi.fn()) {
  render(
    <I18nProvider locale="zh">
      <ShortcutsDialog open onClose={onClose} platform="macos" busy={busy} />
    </I18nProvider>,
  );
  return onClose;
}

afterEach(() => {
  cleanup();
  resetBusyEnterCache();
  localStorage.clear();
});

describe("ShortcutsDialog", () => {
  it("把键位表里的每一条都列出来", () => {
    open();
    for (const def of SHORTCUTS) {
      expect(screen.getByText(def.zh)).toBeTruthy();
    }
  });

  // 分组是面板的信息骨架：平铺成一堆行就说不出「这几颗要没浮层才响」。
  it("按生效场景分组", () => {
    open();
    expect(screen.getByText("应用操作")).toBeTruthy();
    expect(screen.getByText("消息输入")).toBeTruthy();
    expect(screen.getByText("菜单与弹层")).toBeTruthy();
  });

  // 这两句跟着「繁忙时的发送行为」设置走，写死就会与设置页说反。
  // 提示挂在行上（`title`），不是单独一行可见文字——所以按属性断言。
  it("Enter 与 Ctrl+Enter 的说法随设置变", () => {
    localStorage.setItem("ccweb2-busy-enter", "steer");
    resetBusyEnterCache();
    open();
    expect(screen.getByText("另一档发送行为")).toBeTruthy();
    // 「改为排队」是这一档下 Ctrl/⌘+Enter 的语义。
    expect(screen.getByText("另一档发送行为").closest("li")?.getAttribute("title")).toBe("改为排队");
  });

  it("默认那一档下 Ctrl+Enter 的说法是「改为立刻插话」", () => {
    open();
    expect(screen.getByText("另一档发送行为").closest("li")?.getAttribute("title")).toBe("改为立刻插话");
  });

  it("空闲时中断那一行灰掉", () => {
    open(false);
    const label = screen.getByText("中断本轮");
    expect(label.className).toContain("text-faint");
  });

  it("跑着的时候中断那一行是正常色", () => {
    open(true);
    const label = screen.getByText("中断本轮");
    expect(label.className).toContain("text-ink");
  });

  // 全部行不到二十条，一屏半读完；搜索框会把「看一眼有哪些键」变成
  // 「先想一个词」，还白占一行高度。
  it("没有搜索框", () => {
    open();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  // `.dsh-scroll` 的滚动条是覆盖式的（8px），键帽又贴在行尾：
  // 不留槽位时它正好压在 `Alt` 那枚键上（用户截图里被切掉一条）。
  it("滚动区右侧给滚动条留出槽位", () => {
    open();
    const scroller = document.querySelector('[role="dialog"] .dsh-scroll');
    expect(scroller).toBeTruthy();
    const padded = scroller!.querySelector("div");
    expect(padded?.className).toContain("pr-2");
  });
});
