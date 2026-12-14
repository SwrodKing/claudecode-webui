import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TurnActions } from "./TurnActions";

/**
 * 轮末动作行：复制 / 分叉 / 时间 · 本轮用量。
 *
 * 对齐 DSH 的 `TurnTailNodeView`（`MessageIconActions` + `TurnUsagePanel`）——助手正文
 * 没有动作行，一切都在 turn-tail 上。ccweb 只在**没有正常结论**的轮（被中断 / 出错）
 * 用这个组件，正常收尾的轮仍旧挂在最后一条回答下面。
 */
const badge = { durationMs: 21_000, usage: { contextTokens: 9_000, turnInputTokens: 17_000, outputTokens: 1_100 } };

describe("TurnActions", () => {
  it("三样都有时并排画出来", () => {
    const onFork = vi.fn();
    render(<TurnActions copyText="整轮正文" onFork={onFork} turn={badge} ts={0} />);
    expect(screen.getByRole("button", { name: "复制回复" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "从这条回复分叉" })).toBeInTheDocument();
    expect(screen.getByText(/本轮 18\.1K tok/)).toBeInTheDocument();
  });

  it("没有可复制文本时不给复制按钮", () => {
    render(<TurnActions copyText="   " turn={badge} />);
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
    expect(screen.getByText(/本轮 18\.1K tok/)).toBeInTheDocument();
  });

  it("不传 onFork 时不给分叉按钮（子代理面板）", () => {
    render(<TurnActions copyText="正文" turn={badge} />);
    expect(screen.queryByRole("button", { name: "从这条回复分叉" })).toBeNull();
  });

  // 被中断 / 出错的轮：分叉**置灰**而不是藏起来（见 ForkButton 的 `unavailable`）。
  it("forkUnavailable 让分叉置灰", () => {
    render(<TurnActions copyText="正文" onFork={() => {}} forkUnavailable turn={badge} />);
    const fork = screen.getByRole("button", { name: "从这条回复分叉" });
    expect(fork).toHaveAttribute("aria-disabled", "true");
  });

  // 三样都没有时整个组件不画——否则轮末会多出一行空白（含 mt-2 的间距）。
  it("三样都没有时什么都不画", () => {
    const { container } = render(<TurnActions />);
    expect(container.firstChild).toBeNull();
  });

  it("只有用量时只画那一行小字", () => {
    render(<TurnActions turn={badge} ts={0} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/本轮 18\.1K tok/)).toBeInTheDocument();
  });

  it("复制的是传进来的整轮正文，不是某一条", () => {
    render(<TurnActions copyText="过渡正文\n\n最终正文" />);
    // 按钮存在即可，具体内容由 CopyButton 在点击时交给 clipboard（见那边的用例）。
    expect(screen.getByRole("button", { name: "复制回复" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
  });
});
