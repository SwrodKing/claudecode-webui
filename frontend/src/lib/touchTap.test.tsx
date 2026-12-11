import { describe, expect, it, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { CANCEL_SETTLE_MS, COMPAT_CLICK_WINDOW_MS, TAP_SLOP_PX, useTouchTap } from "./touchTap";

/** 一颗挂了全部处理器的按钮，`action` 由用例给。 */
function Button({
  action,
  swallowTrailingClick,
}: {
  action: () => void;
  swallowTrailingClick?: boolean;
}) {
  const tap = useTouchTap(action, { swallowTrailingClick });
  return (
    <button
      type="button"
      onPointerDown={tap.onPointerDown}
      onPointerMove={tap.onPointerMove}
      onPointerUp={tap.onPointerUp}
      onPointerCancel={tap.onPointerCancel}
      onTouchStart={tap.onTouchStart}
      onTouchMove={tap.onTouchMove}
      onTouchEnd={tap.onTouchEnd}
      onTouchCancel={tap.onTouchCancel}
      onClick={tap.onClick}
    >
      引用文本
    </button>
  );
}

/** 一次触屏点按的完整派发顺序（Chromium Android：pointer → touch → 兼容 click）。 */
function touchTapAt(el: Element, x = 40, y = 40, { withClick = true } = {}) {
  fireEvent.pointerDown(el, { pointerType: "touch", pointerId: 1, clientX: x, clientY: y });
  fireEvent.touchStart(el, { changedTouches: [{ identifier: 1, clientX: x, clientY: y }] });
  fireEvent.pointerUp(el, { pointerType: "touch", pointerId: 1, clientX: x, clientY: y });
  fireEvent.touchEnd(el, { changedTouches: [{ identifier: 1, clientX: x, clientY: y }] });
  if (withClick) fireEvent.click(el);
}

describe("useTouchTap", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("触屏抬手就执行，不等兼容 click", () => {
    // 用户报的「飞牛 App 里要连点两下」：第一下到了页面上，WebView 却不派发 click。
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    touchTapAt(btn, 40, 40, { withClick: false });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("兼容 click 随后到也只执行一次", () => {
    const action = vi.fn();
    render(<Button action={action} />);
    touchTapAt(screen.getByRole("button", { name: "引用文本" }));
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("pointer 事件被 WebView 吞掉时，touch 那一路照样执行一次", () => {
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.touchStart(btn, { changedTouches: [{ identifier: 7, clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(btn, { changedTouches: [{ identifier: 7, clientX: 10, clientY: 10 }] });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("鼠标仍只认 click：抬手不执行（按住拖走取消的语义要留着）", () => {
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "mouse", pointerId: 1, clientX: 10, clientY: 10, button: 0 });
    fireEvent.pointerUp(btn, { pointerType: "mouse", pointerId: 1, clientX: 10, clientY: 10, button: 0 });
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(btn);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("pointercancel 之后如果手指没动过，抬手仍算一次点按（输入框里的删除键）", () => {
    // 踩过（用户报的）：输入框里的「删除引用」要按两下，而且**间隔点也行**（不是
    // 双击判定）。那一下被 WebView 拿去「放光标 / 重建选区」，手势被原生接管、
    // `pointercancel` 之后不再派发 `click`。取消不能当作「这次点按没发生」。
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerCancel(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    // 被原生接管后可能只剩 touchend 这一个收尾信号。
    fireEvent.touchEnd(btn, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 }] });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("但滚动手势（cancel + 位移）仍然不算点按", () => {
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 + TAP_SLOP_PX + 6 });
    fireEvent.pointerCancel(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 + TAP_SLOP_PX + 6 });
    fireEvent.touchEnd(btn, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 + TAP_SLOP_PX + 6 }] });
    expect(action).not.toHaveBeenCalled();
  });

  it("pointerdown 之后 pointerup 永远不来（iOS WKWebView）：touchend 仍能结算", () => {
    // 用户实测环境是 **iOS WKWebView**（不是 Android）。那一侧的 `pointerup` 经常
    // 不派发，而旧实现里 `onTouchStart` 有一条「pointer 路已记录就不记自己」，
    // 于是 touchend 那一路也被挡掉，整次手势永远结算不了——「点了没反应」。
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    // 注意：**没有** pointerup，也**没有** touchstart（iOS 上可能只给 pointer 给 touch
    // 或反过来）。抬手只有 touchend。
    fireEvent.touchEnd(btn, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 }] });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("两路都完整派发也只执行一次", () => {
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.touchStart(btn, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 }] });
    fireEvent.pointerUp(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.touchEnd(btn, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 }] });
    fireEvent.click(btn);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("pointer 只来了 down、up 被吞：touch 那一路仍能结算这一次点按", () => {
    // 有的 WebView 给了 `pointerdown` 却不给 `pointerup`。两路 id 是两套编号
    // （`pointerId` vs `Touch.identifier`），按「同路同 id」严格配对的话，这次点按
    // 永远结算不了、`press` 一直挂着。
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 3, clientX: 10, clientY: 10 });
    fireEvent.touchEnd(btn, { changedTouches: [{ identifier: 9, clientX: 10, clientY: 10 }] });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("位移超过 slop 算滚动/拖选，不执行", () => {
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 + TAP_SLOP_PX + 4 });
    fireEvent.pointerUp(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 + TAP_SLOP_PX + 4 });
    fireEvent.touchEnd(btn, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 + TAP_SLOP_PX + 4 }] });
    expect(action).not.toHaveBeenCalled();
  });

  it("抬手时才发现划走了（慢速划动，move 没派发到）也不执行", () => {
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.touchStart(btn, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 }] });
    fireEvent.touchEnd(btn, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 10 + TAP_SLOP_PX + 4 }] });
    expect(action).not.toHaveBeenCalled();
  });

  it("被原生接管（cancel）但手指没动过：抬手仍执行——取消不等于「这次点按没发生」", () => {
    // 改前这条断言的是「cancel 之后抬手不再执行」，那正是输入框里删除键要按两下的
    // 根因：可编辑区里的按钮，第一下被拿去放光标、手势被没收，取消被当成作废。
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerCancel(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("取消后连抬手都等不到（都被原生手势吃掉）：兜底仍按一次点按结算", () => {
    // 可编辑区里的按钮就是这一档：`pointercancel` 来了，`pointerup`/`touchend`
    // 却都不来。干等就永远结算不了。
    vi.useFakeTimers();
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    fireEvent.pointerDown(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerCancel(btn, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    expect(action).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(CANCEL_SETTLE_MS + 10);
    });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("swallowTrailingClick：这次点按之后的 click 不再落到别处", () => {
    // 动作把按钮摘掉之后，抬指那次 click 会按落点命中下面的元素——对话区里常是
    // 「已完成」收起行（手机上必现的「点引用，思维链自己展开了」）。
    const action = vi.fn();
    const under = vi.fn();
    render(
      <>
        <Button action={action} swallowTrailingClick />
        <button type="button" onClick={under}>
          已完成
        </button>
      </>,
    );
    const btn = screen.getByRole("button", { name: "引用文本" });
    touchTapAt(btn, 40, 40, { withClick: false });
    expect(action).toHaveBeenCalledTimes(1);
    // 同一次手势的兼容 click：被挡在 document 捕获阶段，React 的委托收不到。
    fireEvent.click(screen.getByRole("button", { name: "已完成" }));
    expect(under).not.toHaveBeenCalled();
  });

  it("挡点击不会一直生效：窗口过后正常点击照旧", () => {
    vi.useFakeTimers();
    const action = vi.fn();
    const under = vi.fn();
    render(
      <>
        <Button action={action} swallowTrailingClick />
        <button type="button" onClick={under}>
          已完成
        </button>
      </>,
    );
    touchTapAt(screen.getByRole("button", { name: "引用文本" }), 40, 40, { withClick: false });
    act(() => {
      vi.advanceTimersByTime(COMPAT_CLICK_WINDOW_MS + 10);
    });
    fireEvent.click(screen.getByRole("button", { name: "已完成" }));
    expect(under).toHaveBeenCalledTimes(1);
  });

  it("挡点击不会吞掉「下另一次手势」的点击", () => {
    // 这条挡的是「刚刚那一下的兼容 click」。用户删完立刻在别处按下，那是**另一次**
    // 手势——它产生的 click 与刚才无关，一并吞掉就会表现成「某个按钮突然不好使」。
    const action = vi.fn();
    const under = vi.fn();
    render(
      <>
        <Button action={action} swallowTrailingClick />
        <button type="button" onClick={under}>
          已完成
        </button>
      </>,
    );
    touchTapAt(screen.getByRole("button", { name: "引用文本" }), 40, 40, { withClick: false });
    const other = screen.getByRole("button", { name: "已完成" });
    // 用户的下一次按下（窗口还没过）。
    fireEvent.pointerDown(other, { pointerType: "touch", pointerId: 2, clientX: 80, clientY: 80 });
    fireEvent.pointerUp(other, { pointerType: "touch", pointerId: 2, clientX: 80, clientY: 80 });
    fireEvent.click(other);
    expect(under).toHaveBeenCalledTimes(1);
  });

  it("去重不会一直生效：窗口过后的鼠标点击仍执行", () => {
    // 用布尔量记「刚点过」的话，事件万一不来就永久吞掉下一次点击——「用一阵子就失效」。
    vi.useFakeTimers();
    const action = vi.fn();
    render(<Button action={action} />);
    const btn = screen.getByRole("button", { name: "引用文本" });
    touchTapAt(btn, 40, 40, { withClick: false });
    act(() => {
      vi.advanceTimersByTime(COMPAT_CLICK_WINDOW_MS + 10);
    });
    fireEvent.click(btn);
    expect(action).toHaveBeenCalledTimes(2);
  });
});
