import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

// jsdom 没有 ResizeObserver（组件用它跟着容器尺寸重排终端）。
class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", StubResizeObserver);

// xterm 在 jsdom 里建不起来（canvas 尺寸测量、DOM 层都要真浏览器），这里只验证
// 外壳与底栏的布局契约，终端实例本身用空壳顶掉。
const terminals: Array<Record<string, unknown>> = [];
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    // 与真 xterm 一样把传入的 options 收下：主题断言要读它（`options.theme`）。
    options: Record<string, unknown>;
    buffer = { active: { type: "normal" } };
    modes = { applicationCursorKeysMode: false };
    scrollLines = vi.fn();
    input = vi.fn();
    constructor(options: Record<string, unknown> = {}) {
      this.options = options;
      terminals.push(this as unknown as Record<string, unknown>);
    }
    open() {}
    focus() {}
    write() {}
    dispose() {}
    loadAddon() {}
    onData() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("../../transport/terminal", () => ({
  TerminalConnection: class {
    connect() {}
    close() {}
    resize() {}
    sendInput() {}
  },
}));

import TerminalView from "./TerminalView";

describe("TerminalView 底栏", () => {
  it("移动端底栏留出底部安全区，桌面端回落成普通内边距", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);

    // 底栏是屏幕最下面那一行：不留安全区，iPhone 的 Home Indicator 会盖在
    // 「已连接 / shell / 目录」这行字上（截图复现过）。
    const bar = screen.getByText("连接中…").closest("div.shrink-0")!;
    expect(bar.className).toContain("pb-[calc(env(safe-area-inset-bottom,0px)+4px)]");
    expect(bar.className).toContain("md:pb-1");
  });
});

describe("TerminalView 主题", () => {
  it("滚动条滑块用全站那组灰，不落到 xterm 的「前景色 20%」兜底", () => {
    // 不设这三项时 xterm 用 `foreground` 的 20% 透明兜底，与旁边面板的
    // `--c-scroll` 对不上（浅色下几乎看不见，深色下偏白）。宽度与靠右在
    // styles.css 里（`.ccweb-term .xterm-scrollable-element > .scrollbar…`）。
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = terminals.at(-1)! as unknown as { options: Record<string, unknown> };
    const theme = term.options.theme as Record<string, string>;
    expect(theme.scrollbarSliderBackground).toBe("#d6d6da");
    expect(theme.scrollbarSliderHoverBackground).toBe("#b9b9bf");
    expect(theme.scrollbarSliderActiveBackground).toBe("#b9b9bf");
  });
});

describe("TerminalView 触摸滚动", () => {
  it("单指纵向拖动会滚到终端上，卸载后不再接管", () => {
    const { container, unmount } = render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = terminals.at(-1)! as unknown as { scrollLines: ReturnType<typeof vi.fn> };
    // 宿主是那个 `.ccweb-term`（xterm 的根元素由 `open()` 塞进去，jsdom 里没有）。
    const host = container.querySelector(".ccweb-term")!;

    const touch = (type: string, ys: number[]) => {
      const event = new Event(type, { cancelable: true });
      Object.defineProperty(event, "touches", { value: ys.map((clientY) => ({ clientY })) });
      host.dispatchEvent(event);
    };
    // 量不到 `.xterm-rows`，按 18px 的兜底格高折行。
    touch("touchstart", [200]);
    touch("touchmove", [200 - 36]);
    expect(term.scrollLines).toHaveBeenCalledWith(2);

    unmount();
    term.scrollLines.mockClear();
    touch("touchstart", [200]);
    touch("touchmove", [200 - 36]);
    expect(term.scrollLines).not.toHaveBeenCalled();
  });
});
