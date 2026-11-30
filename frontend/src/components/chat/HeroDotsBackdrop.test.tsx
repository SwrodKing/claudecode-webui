import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { HERO_DOTS_LIFE, HeroDotsBackdrop } from "./HeroDotsBackdrop";

// 这个背景的全部行为就是「什么时候出现、什么时候消失」，所以用假定时器把
// 时间轴一段段推过去，断言每个阶段的 `data-phase` 与最终是否从 DOM 移除。

afterEach(() => {
  vi.useRealTimers();
});

describe("新对话页的人像点阵", () => {
  it("挂载后先等一会儿再渐入（不是立刻出现）", () => {
    vi.useFakeTimers();
    render(<HeroDotsBackdrop />);
    const svg = screen.getByTestId("hero-dots");
    // 刚挂载：已经在 DOM 里但完全透明（`wait`），输入框旁边不该有一张人像同时冒出来
    expect(svg).toHaveAttribute("data-phase", "wait");

    act(() => {
      vi.advanceTimersByTime(HERO_DOTS_LIFE.delay - 1);
    });
    expect(screen.getByTestId("hero-dots")).toHaveAttribute("data-phase", "wait");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId("hero-dots")).toHaveAttribute("data-phase", "shown");
  });

  it("停够时间后开始渐出，渐出结束就从 DOM 移除", () => {
    vi.useFakeTimers();
    render(<HeroDotsBackdrop />);

    const { delay, fadeIn, hold } = HERO_DOTS_LIFE;
    act(() => {
      vi.advanceTimersByTime(delay + fadeIn + hold - 1);
    });
    // 还在停留阶段：整幅保持可见
    expect(screen.getByTestId("hero-dots")).toHaveAttribute("data-phase", "shown");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId("hero-dots")).toHaveAttribute("data-phase", "leaving");

    act(() => {
      vi.advanceTimersByTime(HERO_DOTS_LIFE.fadeOut);
    });
    // 渐出之后**真的移除**：2959 个 circle 留在不可见的 SVG 里没有意义
    expect(screen.queryByTestId("hero-dots")).not.toBeInTheDocument();
  });

  it("渐入 / 渐出的时长经 CSS 变量下发，只有一份真源", () => {
    vi.useFakeTimers();
    render(<HeroDotsBackdrop />);
    const svg = screen.getByTestId("hero-dots");
    expect(svg.style.getPropertyValue("--hero-fade-in")).toBe(`${HERO_DOTS_LIFE.fadeIn}ms`);
    expect(svg.style.getPropertyValue("--hero-fade-out")).toBe(`${HERO_DOTS_LIFE.fadeOut}ms`);
  });

  it("卸载时清掉定时器（切对话后不该再排 phase 更新）", () => {
    vi.useFakeTimers();
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const { unmount } = render(<HeroDotsBackdrop />);
    unmount();
    expect(clear).toHaveBeenCalled();
    clear.mockRestore();
  });

  it("延迟可以被覆盖（测试与需要更快露出时用）", () => {
    vi.useFakeTimers();
    render(<HeroDotsBackdrop delay={100} />);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByTestId("hero-dots")).toHaveAttribute("data-phase", "shown");
  });
});
