import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import TerminalKeybar from "./TerminalKeybar";
import { NO_MODIFIERS, type KeyModifiers } from "../../lib/terminalKeypad";

const mods = (patch: Partial<KeyModifiers> = {}): KeyModifiers => ({ ...NO_MODIFIERS, ...patch });

function key(label: string): HTMLElement {
  return screen.getByRole("button", { name: label });
}

/** 触屏主路径：`pointerdown` 就该出字节，不等兼容 click。 */
function press(el: HTMLElement): void {
  fireEvent.pointerDown(el, { pointerType: "touch", button: 0 });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TerminalKeybar 第一页", () => {
  it("ESC / Tab / 方向键 / 常用符号各自发出与真实键盘同形的字节", () => {
    const onKey = vi.fn();
    render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={onKey} onToggle={() => {}} />);

    press(key("ESC"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b");
    press(key("Tab"));
    expect(onKey).toHaveBeenLastCalledWith("\t");
    press(key("←"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b[D");
    press(key("↑"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b[A");
    press(key("↓"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b[B");
    press(key("→"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b[C");
    press(key("/"));
    expect(onKey).toHaveBeenLastCalledWith("/");
  });

  it("修饰键点一次只切一次状态（pointerdown 与随后的兼容 click 不各算一遍）", () => {
    const onToggle = vi.fn();
    render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={() => {}} onToggle={onToggle} />);

    press(key("Ctrl"));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("ctrl");
  });

  it("鼠标左键同样在 pointerdown 上生效；右键不动", () => {
    const onKey = vi.fn();
    render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={onKey} onToggle={() => {}} />);

    fireEvent.pointerDown(key("ESC"), { pointerType: "mouse", button: 2 });
    expect(onKey).not.toHaveBeenCalled();
    fireEvent.pointerDown(key("ESC"), { pointerType: "mouse", button: 0 });
    expect(onKey).toHaveBeenCalledWith("\x1b");
  });

  it("键盘（Enter / 空格）与脚本的 click 仍然生效——那一拍没有 pointerdown", () => {
    const onKey = vi.fn();
    render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={onKey} onToggle={() => {}} />);

    fireEvent.click(key("ESC"));
    expect(onKey).toHaveBeenCalledWith("\x1b");
  });

  it("方向键长按连发，抬手就停", () => {
    vi.useFakeTimers();
    const onKey = vi.fn();
    render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={onKey} onToggle={() => {}} />);

    press(key("↑"));
    expect(onKey).toHaveBeenCalledTimes(1); // 按下即发第一拍
    vi.advanceTimersByTime(300);
    expect(onKey.mock.calls.length).toBeGreaterThan(1);
    const sent = onKey.mock.calls.length;

    fireEvent.pointerUp(key("↑"));
    vi.advanceTimersByTime(500);
    expect(onKey).toHaveBeenCalledTimes(sent);
  });

  it("卸载时停掉连发定时器（切标签 / 关终端时手指可能还按着）", () => {
    vi.useFakeTimers();
    const onKey = vi.fn();
    const { unmount } = render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={onKey} onToggle={() => {}} />);

    press(key("→"));
    unmount();
    const sent = onKey.mock.calls.length;
    vi.advanceTimersByTime(1000);
    // 定时器没清的话它会一直往已销毁的终端里发键（参考项目踩过）。
    expect(onKey).toHaveBeenCalledTimes(sent);
  });
});

describe("TerminalKeybar 切页", () => {
  it("第一页只有「下一页」，第二页只有「上一页」——结构上不会循环", () => {
    render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={() => {}} onToggle={() => {}} />);

    expect(screen.getByRole("button", { name: "下一页按键" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "上一页按键" })).toBeNull();
    expect(screen.queryByRole("button", { name: "!" })).toBeNull();

    press(screen.getByRole("button", { name: "下一页按键" }));
    expect(screen.getByRole("button", { name: "!" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "\\" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "下一页按键" })).toBeNull();
    expect(screen.queryByRole("button", { name: "ESC" })).toBeNull();

    press(screen.getByRole("button", { name: "上一页按键" }));
    expect(screen.getByRole("button", { name: "ESC" })).toBeTruthy();
  });

  it("第二页的标点照原样发出", () => {
    const onKey = vi.fn();
    render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={onKey} onToggle={() => {}} />);

    press(screen.getByRole("button", { name: "下一页按键" }));
    press(key("!"));
    expect(onKey).toHaveBeenLastCalledWith("!");
    press(key("\\"));
    expect(onKey).toHaveBeenLastCalledWith("\\");
  });
});

describe("TerminalKeybar 上档锁定", () => {
  it("Shift 按住时符号键面与发出的字符一起换成上档形态", () => {
    const onKey = vi.fn();
    const { rerender } = render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={onKey} onToggle={() => {}} />);
    expect(screen.getByRole("button", { name: "/" })).toBeTruthy();

    rerender(<TerminalKeybar modifiers={mods({ shift: true })} onKey={onKey} onToggle={() => {}} />);
    // 只改颜色不改键面同样会按错，所以两样都要换。
    press(key("?"));
    expect(onKey).toHaveBeenLastCalledWith("?");
    // 方向键上档成 Home / PageUp / PageDown / End，键面是两字母缩写。
    press(key("HM"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b[H");
    press(key("PU"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b[5~");
    press(key("PD"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b[6~");
    press(key("ED"));
    expect(onKey).toHaveBeenLastCalledWith("\x1b[F");
  });

  it("修饰键的按下态反映在键面与 aria-pressed 上", () => {
    render(<TerminalKeybar modifiers={mods({ ctrl: true })} onKey={() => {}} onToggle={() => {}} />);
    const ctrl = key("Ctrl");
    expect(ctrl.className).toContain("bg-brand");
    expect(ctrl.getAttribute("aria-pressed")).toBe("true");
    expect(key("Alt").getAttribute("aria-pressed")).toBe("false");
  });
});

describe("TerminalKeybar 不夺焦（否则软键盘当场收起）", () => {
  it("根节点挡掉 touchstart 的默认行为", () => {
    // React 把 touchstart 挂成 passive，`onTouchStart={e => e.preventDefault()}` 只会打警告；
    // 这里必须是组件自己挂的原生非 passive 监听。挡住之后浏览器不会把手势转成兼容鼠标
    // 事件、也不会把焦点从 xterm 的隐藏 textarea 挪到按钮上。
    const { container } = render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={() => {}} onToggle={() => {}} />);
    const bar = container.querySelector("[data-terminal-keybar]")!;
    const event = new Event("touchstart", { cancelable: true, bubbles: true });
    bar.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("按键的 mousedown 也挡掉（桌面 / 没有 Pointer Events 的内核走这条）", () => {
    render(<TerminalKeybar modifiers={NO_MODIFIERS} onKey={() => {}} onToggle={() => {}} />);
    const event = new MouseEvent("mousedown", { cancelable: true, bubbles: true });
    key("ESC").dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});
