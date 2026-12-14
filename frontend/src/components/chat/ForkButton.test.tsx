import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ForkButton, forkPointOf } from "./ForkButton";
import { AssistantBubble } from "./AssistantBubble";

describe("ForkButton", () => {
  it("点击回调", () => {
    const onFork = vi.fn();
    render(<ForkButton onFork={onFork} label="从这条回复分叉" />);
    fireEvent.click(screen.getByRole("button", { name: "从这条回复分叉" }));
    expect(onFork).toHaveBeenCalledTimes(1);
  });

  // 置灰态（对齐 DSH 的 `branchUnavailable`）：按钮**照画**、点不动、给出原因。
  // 藏掉的话用户只会以为「这条回答没有分叉入口」，不知道是这一轮的性质决定的。
  it("置灰时仍然画出来，但点不动", () => {
    const onFork = vi.fn();
    render(<ForkButton onFork={onFork} label="从这条回复分叉" unavailable />);
    const button = screen.getByRole("button", { name: "从这条回复分叉" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button.className).toContain("opacity-40");
    fireEvent.click(button);
    expect(onFork).not.toHaveBeenCalled();
  });

  // 不用原生 `disabled`：那样按钮脱离 Tab 序列、也不派发 hover/focus，
  // 于是那句原因（title / 读屏）永远没人看得到。
  it("置灰时仍然可聚焦（不用原生 disabled）", () => {
    render(<ForkButton onFork={() => {}} label="从这条回复分叉" unavailable />);
    const button = screen.getByRole("button", { name: "从这条回复分叉" });
    expect(button).not.toBeDisabled();
    expect(button.getAttribute("tabindex")).not.toBe("-1");
  });

  it("置灰时给出原因，默认对齐 DSH 的文案", () => {
    render(<ForkButton onFork={() => {}} label="从这条回复分叉" unavailable />);
    expect(screen.getByRole("button", { name: "从这条回复分叉" }).getAttribute("title")).toBe(
      "仅可从已完成轮次的最后一条消息分支",
    );
  });

  it("置灰的原因可以覆盖", () => {
    render(<ForkButton onFork={() => {}} label="从这条回复分叉" unavailable unavailableLabel="这一轮被中断了" />);
    expect(screen.getByRole("button", { name: "从这条回复分叉" }).getAttribute("title")).toBe("这一轮被中断了");
  });

  it("可点时 title 就是标签本身", () => {
    render(<ForkButton onFork={() => {}} label="从这条回复分叉" />);
    const button = screen.getByRole("button", { name: "从这条回复分叉" });
    expect(button.getAttribute("title")).toBe("从这条回复分叉");
    expect(button).not.toHaveAttribute("aria-disabled");
  });
});

describe("forkPointOf", () => {
  // 实时跑出来的回答没有 row（还没落盘）：不给分叉点，否则点下去只能截到
  // 转录最后一条完整行，与「整份复制」没区别，还会让人以为分叉点很精确。
  it("没有行号时没有分叉点", () => {
    expect(forkPointOf({}, true)).toBeUndefined();
    expect(forkPointOf({ row: undefined }, true)).toBeUndefined();
  });

  it("有行号时返回行号", () => {
    expect(forkPointOf({ row: 7 }, true)).toBe(7);
    expect(forkPointOf({ row: 0 }, true)).toBe(0);
  });

  it("不允许分叉时一律没有", () => {
    expect(forkPointOf({ row: 7 }, false)).toBeUndefined();
  });
});

describe("AssistantBubble 的分叉入口", () => {
  // 位置在复制按钮**右侧**（用户要求的顺序）：两个按钮并排、尺寸一致。
  it("复制按钮右侧出现分叉按钮", () => {
    const onFork = vi.fn();
    render(
      <AssistantBubble text="回答正文" streaming={false} turn={undefined} copyText="回答正文" onFork={onFork} />,
    );
    const copy = screen.getByRole("button", { name: "复制回复" });
    const fork = screen.getByRole("button", { name: "从这条回复分叉" });
    // 分叉按钮在 DOM 里排在复制之后（视觉上即右侧）。
    expect(copy.compareDocumentPosition(fork) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(fork);
    expect(onFork).toHaveBeenCalledTimes(1);
  });

  // 没传 onFork（子代理面板 / 过渡正文）时不该有这颗按钮。
  it("没有 onFork 时不渲染分叉按钮", () => {
    render(<AssistantBubble text="回答正文" streaming={false} copyText="回答正文" />);
    expect(screen.queryByRole("button", { name: "从这条回复分叉" })).toBeNull();
  });

  // 流式过程中不给：回答还没说完，分叉点没有意义。
  it("流式中不渲染分叉按钮", () => {
    const onFork = vi.fn();
    render(<AssistantBubble text="回答" streaming copyText="回答" onFork={onFork} />);
    expect(screen.queryByRole("button", { name: "从这条回复分叉" })).toBeNull();
  });
});
