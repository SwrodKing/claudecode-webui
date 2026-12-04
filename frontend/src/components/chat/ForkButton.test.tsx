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
