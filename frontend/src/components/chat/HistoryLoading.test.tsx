import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { HistoryLoading, HISTORY_LOADING_DELAY_MS } from "./HistoryLoading";

/**
 * 这条占位提示的全部价值在**时机**上：它必须迟到、且必须自己说明在等什么。
 * 两条都是回归点——早显示就是每次打开闪一下，不显示就是「点了没反应」。
 */
describe("HistoryLoading", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("刚挂载时不显示（快过阈值的回放不该闪一下）", () => {
    render(<HistoryLoading />);
    expect(screen.queryByTestId("history-loading")).toBeNull();
  });

  it("阈值之后才出现，并说明在等历史", () => {
    render(<HistoryLoading />);
    act(() => {
      vi.advanceTimersByTime(HISTORY_LOADING_DELAY_MS - 1);
    });
    expect(screen.queryByTestId("history-loading")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    const box = screen.getByTestId("history-loading");
    expect(box).toBeInTheDocument();
    expect(box).toHaveTextContent("正在加载历史消息");
    // 三颗点跟着文字走，不是单独一行。
    expect(screen.getByTestId("loading-dots")).toBeInTheDocument();
  });

  it("是 status 提示而不是错误（读屏会念，但不抢焦点）", () => {
    render(<HistoryLoading />);
    act(() => {
      vi.advanceTimersByTime(HISTORY_LOADING_DELAY_MS);
    });
    const box = screen.getByTestId("history-loading");
    expect(box).toHaveAttribute("role", "status");
    expect(box).toHaveAttribute("aria-live", "polite");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("卸载后不再排一次 setState（定时器被清掉）", () => {
    const { unmount } = render(<HistoryLoading />);
    unmount();
    // 没有清理的话这里会报「在已卸载组件上 setState」。
    expect(() =>
      act(() => {
        vi.advanceTimersByTime(HISTORY_LOADING_DELAY_MS * 2);
      }),
    ).not.toThrow();
  });
});
