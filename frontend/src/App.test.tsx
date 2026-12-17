import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import App, { restoreRightOpen } from "./App";
import { useAppStore } from "./store/useAppStore";

// 首屏加载态（`info` 还没回来）只有一句话 + 三颗点。
//
// 那句「正在连接服务」必须**只按文字**居中：三颗点要是在文字流里，居中的就是
// 「文字 + 点」这个整体，文字本身偏左十几像素——加载页上看得出的歪（截图复现过）。
// 所以点在文字右沿之外绝对定位，不占流宽。
describe("首屏加载态", () => {
  beforeEach(() => {
    // bootstrap 会拉 /api/info 等；这里让它永远挂着，界面就停在加载态。
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    useAppStore.setState({ info: null, settings: null, loading: true, error: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("三颗点绝对定位在文字之外，居中的只有文字", () => {
    render(<App />);

    const text = screen.getByText("正在连接服务");
    // 文字单独包一层，这一层才是被居中的那个盒子（`<p>` 里只有它一个）。
    const box = text as HTMLElement;
    expect(box.tagName).toBe("SPAN");
    expect(box.className.split(/\s+/)).toContain("relative");
    expect(box.className.split(/\s+/)).toContain("inline-block");
    expect(box.parentElement?.tagName).toBe("P");

    const dots = box.querySelector(".loading-dots") as HTMLElement;
    expect(dots).not.toBeNull();
    const dotClasses = dots.className.split(/\s+/);
    // 不在文字流里：绝对定位到右沿之外（`left-full`），流里就不占宽度了。
    expect(dotClasses).toContain("absolute");
    expect(dotClasses).toContain("left-full");
    // 与文字垂直居中对齐。
    expect(dotClasses).toContain("inset-y-0");
  });
});

// 右侧栏上次开着时，重进前端只在停靠态（≥ DOCK_MIN）恢复：移动端/平板/窄窗口
// 那一栏是浮层（手机还是全屏），自动弹开会把对话盖住；与左侧栏抽屉、设置页同一口径。
describe("右侧栏重进前端的恢复", () => {
  it("停靠态且上次开着才恢复", () => {
    expect(restoreRightOpen(1000, "1")).toBe(true);
    expect(restoreRightOpen(1440, "1")).toBe(true);
  });

  it("浮层态一律不恢复（手机竖屏 / 横屏 / 平板与窄窗口）", () => {
    for (const width of [390, 844, 999]) {
      expect(restoreRightOpen(width, "1")).toBe(false);
    }
  });

  it("没存过或上次是关着的不恢复", () => {
    expect(restoreRightOpen(1440, "0")).toBe(false);
    expect(restoreRightOpen(1440, null)).toBe(false);
  });
});
