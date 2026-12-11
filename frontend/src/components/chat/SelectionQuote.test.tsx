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

  it("容器晚于组件出现（空对话 → 发消息）之后仍然能触发", () => {
    // 踩过的坑：`SelectionQuote` 的挂载条件是 `activeId`，而承载 ref 的消息区 div
    // 还要 `!newChat`。打开空对话时组件先挂载、ref 是 null，旧实现当场 return、
    // 一个监听都没注册，之后永久失效——用户报的「引用文本无法触发，不知道怎么
    // 触发的」。
    //
    // **关键在组件「只挂载一次、之后常驻」**：`activeId` 不变它就永远不重挂
    // （`ChatPane` 里它挂在最外层），所以不能用 rerender 制造「重新挂载」，
    // 那样 effect 会重跑、测不出问题。这里用同一个组件实例，只让 ref 指向的元素
    // 后来才出现。
    const ref = createRef<HTMLDivElement>();
    function Host({ showScope }: { showScope: boolean }) {
      return (
        <>
          {showScope && <Scope onMount={(el) => { ref.current = el; }} />}
          <SelectionQuote scope={ref} onQuote={() => {}} />
        </>
      );
    }
    const { rerender } = render(<Host showScope={false} />);
    expect(ref.current).toBeNull();

    // 对话有了内容，消息区 div 出现（组件本身没重挂）
    rerender(<Host showScope />);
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

  it("松手信号丢了之后，鼠标一动就自愈（不用刷新页面）", () => {
    setup();
    const answer = screen.getByTestId("answer");
    // 按下，但从没收到配对的 mouseup（拖出窗口 / 右键菜单 / WebView 吞事件）：
    // `dragging` 就卡在 true 了。残留之后每一次拖选都被吞掉，按钮再也不出现。
    fireEvent.mouseDown(answer);
    // 用户随手晃一下鼠标：没按着却收到 pointermove = 上一次的松手丢了。
    // 派发到正文元素上（真实指针事件的目标就是它，冒泡到 document）。
    act(() => {
      fireEvent.pointerMove(answer, { buttons: 0, pointerType: "mouse" });
    });
    selectAll(answer);
    expect(screen.getByRole("button", { name: "引用文本" })).toBeInTheDocument();
  });

  it("真的在拖选（按着不放）时 pointermove 不会把浮层提前放出来", () => {
    setup();
    const answer = screen.getByTestId("answer");
    fireEvent.mouseDown(answer);
    act(() => {
      fireEvent.pointerMove(answer, { buttons: 1, pointerType: "mouse" });
    });
    selectAll(answer);
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
    // 松手才冒（拖选中途贴身跟着光标跳的正是这个）。
    act(() => {
      document.dispatchEvent(new Event("mouseup"));
    });
    expect(screen.getByRole("button", { name: "引用文本" })).toBeInTheDocument();
  });

  it("拖到窗口外松手（mouseup 落在 document 之外）之后仍能引用", () => {
    setup();
    const answer = screen.getByTestId("answer");
    fireEvent.mouseDown(answer);
    // 松手发生在窗口外：document 上没有 mouseup，但浏览器会派发一次 pointerup
    // 到 window（老 WebKit 只到 document）。这一次必须能把 dragging 收掉。
    act(() => {
      window.dispatchEvent(new Event("pointerup"));
    });
    selectAll(answer);
    expect(screen.getByRole("button", { name: "引用文本" })).toBeInTheDocument();
  });

  it("触屏长按选择：靠 touchend 收尾，pointercancel 不算松手", () => {
    setup();
    const answer = screen.getByTestId("answer");
    fireEvent.mouseDown(answer);
    // 长按选择手势一开始浏览器就发 `pointercancel`，此后手指还在屏幕上拖选范围。
    // 拿它当松手的话浮层会贴着手指乱跳（拖选中途不冒这条边界）。
    act(() => {
      window.dispatchEvent(new Event("pointercancel"));
    });
    selectAll(answer);
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
    // 手指真的离开屏幕（`touchend`）才冒。
    act(() => {
      window.dispatchEvent(new Event("touchend"));
    });
    expect(screen.getByRole("button", { name: "引用文本" })).toBeInTheDocument();
  });

  it("触屏抬手就引用，不等兼容 click", () => {
    // 用户报的：「飞牛 App 里引用文本按钮要连点两下才有反应，浏览器没这个问题」。
    // 那一下到了页面上，只是被「收拾页面状态」（清长按选区、收软键盘）用掉，
    // WebView 不派发 click。所以抬手就得执行。
    const { onQuote } = setup();
    selectAll(screen.getByTestId("answer"));
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "引用文本" })).toBeNull();
  });

  it("触屏从按钮上划走（滚动手势）不算点按", () => {
    const { onQuote } = setup();
    selectAll(screen.getByTestId("answer"));
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 40 });
    fireEvent.pointerUp(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 40 });
    expect(onQuote).not.toHaveBeenCalled();
  });

  it("触屏这一下不会把同一次手势的 click 算第二遍", () => {
    const { onQuote } = setup();
    selectAll(screen.getByTestId("answer"));
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.click(btn);
    expect(onQuote).toHaveBeenCalledTimes(1);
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
