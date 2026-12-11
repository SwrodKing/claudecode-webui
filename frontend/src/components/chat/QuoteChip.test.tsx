import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QuoteChip, popoverPosition } from "./QuoteChip";

const LONG = "第一行\n第二行\n第三行";

describe("popoverPosition（全文浮层摆在哪）", () => {
  const viewport = { width: 1280, height: 800 };

  it("chip 在屏幕底部时向上展开，容器底边贴住 chip 顶边——不是贴到视口顶端", () => {
    // 实测 bug ①：向上展开写成了 `top = 8`，浮层被甩到整页上方去。
    const pos = popoverPosition({ top: 720, bottom: 748, left: 40 }, viewport);
    // 容器底边 = 视口高 - bottom = chip 顶边（缝隙由桥那段透明内边距补，不靠坐标）
    expect(viewport.height - (pos.bottom ?? 0)).toBe(720);
    // **绝不**同时给 top：两个都写会把元素纵向拉满整列。
    expect(pos.top).toBeUndefined();
    // 桥补在下面那一侧（chip 与浮层之间）
    expect(pos.bridge).toBe("bottom");
  });

  it("chip 在上半屏（上方放不下）时翻到下面展开", () => {
    const pos = popoverPosition({ top: 100, bottom: 128, left: 40 }, { width: 1280, height: 400 });
    expect(pos.top).toBe(128);
    expect(pos.bottom).toBeUndefined();
    expect(pos.bridge).toBe("top");
  });

  it("横向夹在视口内：贴右边缘的 chip 不会把浮层顶出去", () => {
    const pos = popoverPosition({ top: 700, bottom: 728, left: 1260 }, viewport);
    expect(pos.left).toBeLessThanOrEqual(viewport.width - pos.width - 8);
    expect(pos.left).toBeGreaterThanOrEqual(8);
  });

  it("窄视口下宽度跟着收窄", () => {
    const pos = popoverPosition({ top: 700, bottom: 728, left: 10 }, { width: 320, height: 600 });
    expect(pos.width).toBeLessThanOrEqual(320 - 16);
  });

  it("高度上限夹住：引用一段长代码时不会占满整屏", () => {
    const pos = popoverPosition({ top: 780, bottom: 800, left: 10 }, { width: 1280, height: 800 });
    expect(pos.maxHeight).toBeLessThanOrEqual(320);
    expect(pos.maxHeight).toBeGreaterThan(0);
  });
});

describe("QuoteChip 的悬停热区", () => {
  it("鼠标从 chip 移到浮层：中途离开 chip 不立刻收起", async () => {
    vi.useFakeTimers();
    try {
      render(<QuoteChip text={LONG} />);
      const chip = screen.getByTestId("quote-summary");
      fireEvent.mouseEnter(chip);
      expect(screen.getByRole("tooltip")).toBeInTheDocument();

      // 离开 chip：浮层还在（延迟关闭窗口内）
      fireEvent.mouseLeave(chip);
      expect(screen.getByRole("tooltip")).toBeInTheDocument();

      // 移进浮层：取消关闭
      const tip = screen.getByRole("tooltip");
      fireEvent.mouseEnter(tip);
      act(() => vi.advanceTimersByTime(400));
      expect(screen.getByRole("tooltip")).toBeInTheDocument();

      // 再移出浮层：这次才真的收
      fireEvent.mouseLeave(tip);
      act(() => vi.advanceTimersByTime(400));
      expect(screen.queryByRole("tooltip")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("桥：浮层容器一直铺到 chip 边，那段透明、不吃指针", () => {
    render(<QuoteChip text={LONG} />);
    fireEvent.mouseEnter(screen.getByTestId("quote-summary"));
    const tip = screen.getByRole("tooltip");
    // 热区层（带桥的内边距）
    const hot = tip as HTMLElement;
    expect(hot.className).toContain("pointer-events-auto");
    // 定位层不吃指针：从 chip 往上划应该滚对话
    expect(hot.parentElement?.className).toContain("pointer-events-none");
  });
});

describe("QuoteChip", () => {
  it("显示压成一行的摘要（不是原文的多行）", () => {
    render(<QuoteChip text={LONG} />);
    expect(screen.getByTestId("quote-summary").textContent).toBe("第一行 第二行 第三行");
  });

  it("超长摘要截断并补省略号", () => {
    const long = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十";
    render(<QuoteChip text={long} />);
    const label = screen.getByTestId("quote-summary").textContent ?? "";
    expect(label.endsWith("…")).toBe(true);
  });

  it("悬停弹全文（保留原始换行）", () => {
    render(<QuoteChip text={LONG} />);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseEnter(screen.getByTestId("quote-summary"));
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toBe(LONG);
    // 原文的换行是它的一部分（一段代码/列表），浮层里必须保留，不能压成一行。
    expect(tip.querySelector(".whitespace-pre-wrap")).not.toBeNull();
  });

  it("鼠标离开（不进入浮层）延时收起", () => {
    vi.useFakeTimers();
    try {
      render(<QuoteChip text={LONG} />);
      const chip = screen.getByTestId("quote-summary");
      fireEvent.mouseEnter(chip);
      expect(screen.getByRole("tooltip")).toBeInTheDocument();
      fireEvent.mouseLeave(chip);
      // 立刻还在（给指针跨过桥的时间）
      expect(screen.getByRole("tooltip")).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(400));
      expect(screen.queryByRole("tooltip")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("触屏没有 hover：点 chip 就地钉住 / 再点收起", () => {
    render(<QuoteChip text={LONG} />);
    const chip = screen.getByTestId("quote-summary");
    fireEvent.click(chip);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    // 钉住之后鼠标离开也不收（触屏没有离开事件，这里用 hover 离开验证「钉住」的语义）
    fireEvent.mouseLeave(chip);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    fireEvent.click(chip);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("Esc 收起", () => {
    render(<QuoteChip text={LONG} />);
    fireEvent.click(screen.getByTestId("quote-summary"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("有 onRemove 时给删除键，点了回调（并收起浮层）", () => {
    const onRemove = vi.fn();
    render(<QuoteChip text={LONG} onRemove={onRemove} />);
    fireEvent.click(screen.getByTestId("quote-summary"));
    fireEvent.click(screen.getByRole("button", { name: "移除引用" }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("触屏抬手就删，不等兼容 click", () => {
    // 触屏那一拍可能整个被「焦点 / 原生手势」用掉，`click` 不一定派发；只挂
    // `onClick` 会读成「点了没反应」。注意：iOS 上「要再点一次 chip 才消失」是另一个
    // 病（合成层，未解决，见坑库 conversation-flow 规则 35）——**本用例不覆盖它**。
    const onRemove = vi.fn();
    render(<QuoteChip text={LONG} onRemove={onRemove} />);
    const remove = screen.getByRole("button", { name: "移除引用" });
    fireEvent.pointerDown(remove, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(remove, { pointerType: "touch", pointerId: 1, clientX: 10, clientY: 10 });
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("删除键的 pointerdown 不把焦点从输入框带走，也不冒泡给编辑器", () => {
    // 芯片在 Lexical 的可编辑区里：按下就把焦点交给按钮的话，软键盘当场收起，
    // 而那次「焦点转移」正是吃掉第一下点击的东西。
    const onRemove = vi.fn();
    render(<QuoteChip text={LONG} onRemove={onRemove} />);
    const remove = screen.getByRole("button", { name: "移除引用" });
    expect(fireEvent.pointerDown(remove)).toBe(false);
  });

  it("不传 onRemove 就是只读的：没有删除键", () => {
    render(<QuoteChip text={LONG} />);
    expect(screen.queryByRole("button", { name: "移除引用" })).toBeNull();
  });

  it("摘要走品牌色（主题令牌，不是写死的色值）", () => {
    const { container } = render(<QuoteChip text={LONG} />);
    const root = container.firstElementChild!;
    expect(root.className).toContain("text-brand");
    expect(root.className).toContain("bg-brand-soft");
  });
});
