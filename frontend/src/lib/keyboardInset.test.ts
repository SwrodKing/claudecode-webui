import { afterEach, describe, expect, it, vi } from "vitest";
import {
  advanceKeyboardInset,
  applyKeyboardInset,
  initialKeyboardInsetState,
  installKeyboardSafeArea,
  isEditableElement,
  KEYBOARD_CLOSE_DROP,
  KEYBOARD_CLOSE_RISE,
  KEYBOARD_OPEN_DROP,
  readViewportReading,
  type KeyboardInsetState,
  type ViewportReading,
} from "./keyboardInset";

function reading(height: number, editableFocused: boolean, width = 390): ViewportReading {
  return { height, width, editableFocused };
}

describe("isEditableElement", () => {
  it("text / password / search 等文本类 input 与 textarea 会弹软键盘", () => {
    for (const type of ["text", "search", "email", "number", "password", "tel", "url"]) {
      const el = document.createElement("input");
      el.type = type;
      expect(isEditableElement(el)).toBe(true);
    }
    expect(isEditableElement(document.createElement("textarea"))).toBe(true);
    // 没写 type 的 input 按 text 算
    expect(isEditableElement(document.createElement("input"))).toBe(true);
  });

  it("按钮 / 勾选 / 文件选择等不弹软键盘的控件不算", () => {
    for (const type of ["button", "submit", "checkbox", "radio", "file", "range", "color", "hidden"]) {
      const el = document.createElement("input");
      el.type = type;
      expect(isEditableElement(el)).toBe(false);
    }
    expect(isEditableElement(document.createElement("select"))).toBe(false);
    expect(isEditableElement(document.createElement("div"))).toBe(false);
    expect(isEditableElement(null)).toBe(false);
  });

  it("contenteditable 编辑器（Lexical / 输入框）算", () => {
    const div = document.createElement("div");
    div.setAttribute("contenteditable", "true");
    expect(isEditableElement(div)).toBe(true);
    const plain = document.createElement("div");
    plain.setAttribute("contenteditable", "plaintext-only");
    expect(isEditableElement(plain)).toBe(true);
    const empty = document.createElement("div");
    empty.setAttribute("contenteditable", "");
    expect(isEditableElement(empty)).toBe(true);
    const off = document.createElement("div");
    off.setAttribute("contenteditable", "false");
    expect(isEditableElement(off)).toBe(false);
  });
});

describe("advanceKeyboardInset", () => {
  const rested = (height = 800): KeyboardInsetState =>
    advanceKeyboardInset(initialKeyboardInsetState(), reading(height, false));

  it("没有焦点时跟随视口高度更新基线", () => {
    const s = rested(800);
    expect(s.restingHeight).toBe(800);
    const next = advanceKeyboardInset(s, reading(760, false));
    expect(next.restingHeight).toBe(760);
    expect(next.open).toBe(false);
  });

  it("可输入控件聚焦且视口矮过阈值才判定弹起键盘", () => {
    const s = rested(800);
    // 小抖动（浏览器工具栏）不触发
    expect(advanceKeyboardInset(s, reading(800 - KEYBOARD_OPEN_DROP + 1, true)).open).toBe(false);
    expect(advanceKeyboardInset(s, reading(800 - KEYBOARD_OPEN_DROP, true)).open).toBe(true);
    expect(advanceKeyboardInset(s, reading(500, true)).open).toBe(true);
  });

  it("键盘弹起后视口回升到距基线足够近才算收起（滞回）", () => {
    let s = advanceKeyboardInset(rested(800), reading(500, true));
    expect(s.open).toBe(true);
    // 工具条轻微伸缩（回升 < 阈值）仍保持弹起
    s = advanceKeyboardInset(s, reading(560, true));
    expect(s.open).toBe(true);
    // 回到接近基线就收起
    s = advanceKeyboardInset(s, reading(800 - KEYBOARD_CLOSE_DROP, true));
    expect(s.open).toBe(false);
    expect(s.restingHeight).toBe(800 - KEYBOARD_CLOSE_DROP);
  });

  it("弹起后视口比最低点回升超过阈值就收起，不受工具栏伸缩挪动基线的影响", () => {
    // 打开前工具栏隐藏，基线比「键盘收起后工具栏回来」的高度高 90px
    let s = advanceKeyboardInset(rested(800), reading(500, true));
    expect(s.open).toBe(true);
    // 键盘收起、工具栏回来：高度 710 仍比基线矮 90（> CLOSE_DROP），但比最低点 500 高 210
    s = advanceKeyboardInset(s, reading(710, true));
    expect(s.open).toBe(false);
    expect(s.restingHeight).toBe(710);
  });

  it("键盘弹起中工具栏轻微伸缩不会误判收起", () => {
    let s = advanceKeyboardInset(rested(800), reading(500, true));
    s = advanceKeyboardInset(s, reading(500 + KEYBOARD_CLOSE_RISE - 1, true));
    expect(s.open).toBe(true);
    s = advanceKeyboardInset(s, reading(500 + KEYBOARD_CLOSE_RISE, true));
    expect(s.open).toBe(false);
  });

  it("焦点在两个输入框之间切换（中间失焦瞬间仍矮）不会把基线挪到矮高度", () => {
    let s = advanceKeyboardInset(rested(800), reading(500, true));
    expect(s.open).toBe(true);
    // 失焦：键盘还在收回动画里，高度仍是 500
    s = advanceKeyboardInset(s, reading(500, false));
    expect(s.open).toBe(false);
    expect(s.restingHeight).toBe(800);
    // 又聚焦到另一个输入框：仍应认出键盘
    s = advanceKeyboardInset(s, reading(500, true));
    expect(s.open).toBe(true);
  });

  it("横竖屏 / 分屏改了宽度：基线按当前高度重来", () => {
    let s = advanceKeyboardInset(rested(800), reading(500, true));
    expect(s.open).toBe(true);
    s = advanceKeyboardInset(s, { height: 390, width: 800, editableFocused: true });
    expect(s.open).toBe(false);
    expect(s.restingHeight).toBe(390);
    expect(s.width).toBe(800);
  });

  it("键盘收起后基线与当前高度对齐", () => {
    let s = advanceKeyboardInset(rested(800), reading(500, true));
    s = advanceKeyboardInset(s, reading(800, true));
    expect(s.open).toBe(false);
    expect(s.restingHeight).toBe(800);
  });
});

describe("readViewportReading", () => {
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const originalVV = Object.getOwnPropertyDescriptor(window, "visualViewport");

  afterEach(() => {
    if (originalInnerHeight) Object.defineProperty(window, "innerHeight", originalInnerHeight);
    if (originalInnerWidth) Object.defineProperty(window, "innerWidth", originalInnerWidth);
    if (originalVV) Object.defineProperty(window, "visualViewport", originalVV);
    else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
  });

  it("取 innerHeight 与 visualViewport.height × scale 的较小值，捏合缩放不算键盘", () => {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    const vv = Object.assign(new EventTarget(), { height: 400, scale: 2 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    expect(readViewportReading(window, document).height).toBe(800);
  });

  it("visualViewport 缺席时退回 window.innerHeight", () => {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 780 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: null });
    expect(readViewportReading(window, document)).toEqual({ height: 780, width: 390, editableFocused: false });
  });
});

describe("applyKeyboardInset", () => {
  afterEach(() => {
    delete document.documentElement.dataset.keyboardOpen;
  });

  it("按开关写 / 删 data-keyboard-open", () => {
    applyKeyboardInset(true);
    expect(document.documentElement.dataset.keyboardOpen).toBe("true");
    applyKeyboardInset(false);
    expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();
  });
});

describe("installKeyboardSafeArea", () => {
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const originalVV = Object.getOwnPropertyDescriptor(window, "visualViewport");
  let dispose: (() => void) | null = null;

  afterEach(() => {
    dispose?.();
    dispose = null;
    if (originalInnerHeight) Object.defineProperty(window, "innerHeight", originalInnerHeight);
    if (originalInnerWidth) Object.defineProperty(window, "innerWidth", originalInnerWidth);
    if (originalVV) Object.defineProperty(window, "visualViewport", originalVV);
    else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    document.body.innerHTML = "";
    delete document.documentElement.dataset.keyboardOpen;
  });

  it("聚焦输入框 + 视口变矮写属性，视口恢复后删属性", () => {
    let innerHeight = 800;
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => innerHeight });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    const vv = Object.assign(new EventTarget(), { height: 800, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });

    const input = document.createElement("input");
    document.body.appendChild(input);
    dispose = installKeyboardSafeArea(window, document);
    expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();

    input.focus();
    vv.height = 500;
    innerHeight = 500;
    vv.dispatchEvent(new Event("resize"));
    expect(document.documentElement.dataset.keyboardOpen).toBe("true");

    vv.height = 800;
    innerHeight = 800;
    vv.dispatchEvent(new Event("resize"));
    expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();
  });

  it("不聚焦可输入控件时视口变矮不写属性", () => {
    let innerHeight = 800;
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => innerHeight });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    const vv = Object.assign(new EventTarget(), { height: 800, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });

    dispose = installKeyboardSafeArea(window, document);
    vv.height = 400;
    innerHeight = 400;
    vv.dispatchEvent(new Event("resize"));
    expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();
  });

  it("focusout 后（键盘收起的下一拍）删除属性", async () => {
    let innerHeight = 800;
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => innerHeight });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    const vv = Object.assign(new EventTarget(), { height: 800, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });

    const input = document.createElement("input");
    document.body.appendChild(input);
    dispose = installKeyboardSafeArea(window, document);
    input.focus();
    vv.height = 500;
    innerHeight = 500;
    vv.dispatchEvent(new Event("resize"));
    expect(document.documentElement.dataset.keyboardOpen).toBe("true");

    input.blur();
    await vi.waitFor(() => {
      expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();
    });
  });
});
