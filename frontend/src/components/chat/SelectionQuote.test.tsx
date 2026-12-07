import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { SelectionQuote } from "./SelectionQuote";

/** 一段带 `data-quote-source` 的正文（回答气泡的形状）。 */
function Scope({ onMount }: { onMount: (el: HTMLDivElement | null) => void }) {
  return (
    <div ref={onMount}>
      <div data-quote-source data-testid="answer">
        卡片对工作区外文件退化成纯文本，单文件标题才可点。
      </div>
      <div data-testid="tool-card">这不是正文，是一张工具卡片。</div>
    </div>
  );
}

function setup(onQuote = vi.fn()) {
  const ref = createRef<HTMLDivElement>();
  const utils = render(
    <>
      <Scope onMount={(el) => { ref.current = el; }} />
      <SelectionQuote scope={ref} onQuote={onQuote} />
    </>,
  );
  return { ...utils, onQuote, ref };
}

/** 选中某个元素里的全部文字（真实浏览器里由拖选产生，这里直接造 Range）。 */
function selectAll(node: Element) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

describe("SelectionQuote", () => {
  beforeEach(() => {
    window.getSelection()?.removeAllRanges();
  });

  it("选中回答正文后浮出「引用文本」", () => {
    setup();
    selectAll(screen.getByTestId("answer"));
    expect(screen.getByRole("button", { name: "引用文本" })).toBeInTheDocument();
  });

  it("选中工具卡片里的文字不浮出（不是作者说的话）", () => {
    setup();
    selectAll(screen.getByTestId("tool-card"));
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
  });

  it("选区跨出正文容器时不浮出", () => {
    const { ref } = setup();
    const range = document.createRange();
    range.setStart(screen.getByTestId("answer").firstChild!, 0);
    range.setEnd(screen.getByTestId("tool-card").firstChild!, 2);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(ref.current).not.toBeNull();
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
  });

  it("点按钮把选中正文交给调用方，并收起浮层", () => {
    const { onQuote } = setup();
    selectAll(screen.getByTestId("answer"));
    fireEvent.click(screen.getByRole("button", { name: "引用文本" }));
    expect(onQuote).toHaveBeenCalledWith("卡片对工作区外文件退化成纯文本，单文件标题才可点。");
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
  });

  it("选区被清掉（点别处）后浮层消失", () => {
    setup();
    selectAll(screen.getByTestId("answer"));
    expect(screen.getByRole("button", { name: "引用文本" })).toBeInTheDocument();
    act(() => {
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
  });

  it("太短的选区（一个字符）不浮出", () => {
    setup();
    const range = document.createRange();
    const text = screen.getByTestId("answer").firstChild!;
    range.setStart(text, 0);
    range.setEnd(text, 1);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
  });

  it("disabled 时不浮出", () => {
    const ref = createRef<HTMLDivElement>();
    render(
      <>
        <Scope onMount={(el) => { ref.current = el; }} />
        <SelectionQuote scope={ref} disabled onQuote={() => {}} />
      </>,
    );
    selectAll(screen.getByTestId("answer"));
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
  });

  it("触屏照样浮出（只是改摆位：避开系统的选择菜单）", () => {
    // `(pointer: fine)` 不匹配 = 粗指针（手机/平板）。
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      setup();
      selectAll(screen.getByTestId("answer"));
      expect(screen.getByRole("button", { name: "引用文本" })).toBeInTheDocument();
    } finally {
      window.matchMedia = original;
    }
  });
});
