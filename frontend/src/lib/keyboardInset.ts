// 软键盘与底部安全区：键盘弹起时把 `--ccweb-safe-bottom` 归零。
//
// 为什么需要它：iPhone 上 `env(safe-area-inset-bottom)` 是给 Home Indicator 的
// 留白（34px）。软键盘弹起后 Home Indicator 已经被键盘盖住，可 WebKit 仍然把
// 这个值报成 34px（iOS Safari 与飞牛 App 的 WKWebView 实测都是这样），于是
// 输入框下方与键盘顶边之间凭空多出一条白带。只靠 CSS 改不掉：`env()` 是运行期
// 取值、没法覆盖，只能像顶部那一档（`lib/fnos.collapseTopInset`）一样由 JS 判定，
// 再在 `<html>` 上写 `data-keyboard-open="true"`，由 `styles.css` 把一个自定义属性
// 归零；所有底部横栏统一读 `var(--ccweb-safe-bottom)`。
//
// 判定口径：
//   - 只有**可输入控件获得焦点**时才考虑键盘（textarea / 文本类 input /
//     contenteditable）；按钮、复选框、下拉选择器不弹软键盘，变了高度也不是键盘。
//   - 视口高度比「未弹键盘时的基线」矮了 `KEYBOARD_OPEN_DROP` 才算弹起；收起看
//     两条：回到距基线 `KEYBOARD_CLOSE_DROP` 以内，或比弹起期间的最低点回升了
//     `KEYBOARD_CLOSE_RISE`（滞回避开工具栏伸缩，回升那条也不依赖基线）。
//   - 高度取 `visualViewport.height * scale` 与 `window.innerHeight` 的较小值：
//     前者在 iOS / Android 浏览器里随键盘缩小，后者在宿主直接把 WebView 的 frame
//     缩到键盘上方时跟着缩小；乘 `scale` 是为了不把用户捏合缩放当成键盘。
//   - 收起不能只看 `focusout`：Android 的返回键能在输入框仍聚焦时直接收键盘（高度
//     会回升，但焦点还在）；反过来，焦点在输入框之间切换时 `focusout` 紧接着
//     `focusin`，基线不能被中间那一瞬挪走。

/** 视口至少矮这么多（CSS px）才判定为软键盘弹起：手机键盘远高于它，工具栏伸缩通常 < 90px。 */
export const KEYBOARD_OPEN_DROP = 120;
/** 视口回升到距基线这么多以内算键盘已收起。 */
export const KEYBOARD_CLOSE_DROP = 60;
/** 弹起后比「最低点」回升这么多也算收起：不依赖基线——浏览器工具栏伸缩能把闭合高度挪动几十像素。 */
export const KEYBOARD_CLOSE_RISE = 100;
/** 失焦时高度仍比基线矮这么多，才保留基线（焦点在两个输入框之间切换的瞬间不能丢）。 */
export const KEYBOARD_BASELINE_KEEP_DROP = 160;

/** 文本类 input 之外的 type 不弹软键盘（选中/勾选/文件选择等）。 */
const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "file",
  "range",
  "color",
  "hidden",
  "image",
]);

export interface ViewportReading {
  /** 可见视口高度（CSS px，已抵消捏合缩放）。 */
  height: number;
  /** 视口宽度（CSS px）：旋转 / 分屏会变，用来判断基线是否还可比。 */
  width: number;
  /** 当前焦点是否落在会弹软键盘的可输入控件上。 */
  editableFocused: boolean;
}

export interface KeyboardInsetState {
  /** 最近一次「没有键盘」时的视口高度；null 表示还没采到。 */
  restingHeight: number | null;
  /** 上次采样的视口宽度；变化时说明旋转或分屏，基线要重来。 */
  width: number | null;
  focused: boolean;
  open: boolean;
  /** 本次弹起到目前为止的最低视口高度（收起动画 / 工具栏伸缩都不该把它抬高）。 */
  openMinHeight: number | null;
}

export function initialKeyboardInsetState(): KeyboardInsetState {
  return { restingHeight: null, width: null, focused: false, open: false, openMinHeight: null };
}

/**
 * 焦点元素会不会弹出软键盘。纯 DOM 属性判断，不碰任何全局状态。
 *
 * contenteditable 同时看 `isContentEditable` 与 `contenteditable` 属性：
 * 部分 WebView（以及 jsdom）里前者拿不到，只看它会把 Lexical 编辑框漏掉。
 */
export function isEditableElement(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = (el.getAttribute("type") || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  if ((el as HTMLElement).isContentEditable === true) return true;
  const ce = el.getAttribute("contenteditable");
  return ce === "" || ce === "true" || ce === "plaintext-only";
}

/** 读一次当前视口与焦点状态（`visualViewport` 缺席时退回 `window.innerHeight`）。 */
export function readViewportReading(win: Window = window, doc: Document = document): ViewportReading {
  const vv = win.visualViewport;
  const scale = vv && Number.isFinite(vv.scale) && vv.scale > 0 ? vv.scale : 1;
  let height = win.innerHeight;
  if (vv) height = Math.min(height, vv.height * scale);
  return {
    height,
    width: win.innerWidth,
    editableFocused: isEditableElement(doc.activeElement),
  };
}

/** 纯状态迁移：吃一次视口采样，吐出下一次状态（可单测）。 */
export function advanceKeyboardInset(
  state: KeyboardInsetState,
  reading: ViewportReading,
): KeyboardInsetState {
  const { height, width, editableFocused } = reading;
  // 旋转 / 分屏改了宽度：旧基线不可比，按当前高度重来，先当作没有键盘。
  if (state.width !== null && Math.abs(width - state.width) > 1) {
    return { restingHeight: height, width, focused: editableFocused, open: false, openMinHeight: null };
  }
  if (!editableFocused) {
    // 键盘正在收回（高度仍明显低于基线）时保留原基线：焦点在两个输入框之间切换
    // 会先失焦再聚焦，若此刻把矮高度记成新基线，第二次聚焦就认不出键盘了。
    const keepBaseline =
      state.restingHeight !== null && state.restingHeight - height > KEYBOARD_BASELINE_KEEP_DROP;
    return {
      restingHeight: keepBaseline ? state.restingHeight : height,
      width,
      focused: false,
      open: false,
      openMinHeight: null,
    };
  }
  if (state.restingHeight === null) {
    return { restingHeight: height, width, focused: true, open: false, openMinHeight: null };
  }
  const drop = state.restingHeight - height;
  if (state.open) {
    const minHeight = Math.min(state.openMinHeight ?? height, height);
    if (drop <= KEYBOARD_CLOSE_DROP || height - minHeight >= KEYBOARD_CLOSE_RISE) {
      return { restingHeight: height, width, focused: true, open: false, openMinHeight: null };
    }
    return { ...state, width, focused: true, open: true, openMinHeight: minHeight };
  }
  if (drop >= KEYBOARD_OPEN_DROP) {
    return { restingHeight: state.restingHeight, width, focused: true, open: true, openMinHeight: height };
  }
  // 没弹键盘时基线不动：聚焦期间工具栏收起会让高度变大，记成新基线反而会让
  // 「键盘收起后工具栏回来」的闭合高度被当成还在弹起。
  return { restingHeight: state.restingHeight, width, focused: true, open: false, openMinHeight: null };
}

/** 把结果写到 `<html>` 上，由 `styles.css` 消费（见文件头）。 */
export function applyKeyboardInset(open: boolean, root: HTMLElement = document.documentElement): void {
  if (open) root.dataset.keyboardOpen = "true";
  else delete root.dataset.keyboardOpen;
}

/**
 * 安装全局监听：视口变化、焦点进出时重新判定，必要时切换 `data-keyboard-open`。
 * @returns 摘掉所有监听与定时器的函数。
 */
export function installKeyboardSafeArea(win: Window = window, doc: Document = document): () => void {
  let state = initialKeyboardInsetState();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const sync = () => {
    if (disposed) return;
    const next = advanceKeyboardInset(state, readViewportReading(win, doc));
    const changed = next.open !== state.open;
    state = next;
    if (changed) applyKeyboardInset(next.open, doc.documentElement);
  };

  // `focusin` / `focusout` 那一刻 `document.activeElement` 可能还是旧元素，补跑一拍。
  const onFocusChange = () => {
    sync();
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      sync();
    }, 0);
  };

  // 首次采样总要把属性落一次：避免 HMR / 重新挂载时残留旧的 data-keyboard-open。
  state = advanceKeyboardInset(state, readViewportReading(win, doc));
  applyKeyboardInset(state.open, doc.documentElement);

  const vv = win.visualViewport;
  const onResize = () => sync();
  const onOrientation = () => {
    onFocusChange();
  };
  vv?.addEventListener("resize", onResize);
  win.addEventListener("resize", onResize);
  win.addEventListener("orientationchange", onOrientation);
  win.addEventListener("pageshow", onResize);
  doc.addEventListener("visibilitychange", onResize);
  doc.addEventListener("focusin", onFocusChange);
  doc.addEventListener("focusout", onFocusChange);

  return () => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    vv?.removeEventListener("resize", onResize);
    win.removeEventListener("resize", onResize);
    win.removeEventListener("orientationchange", onOrientation);
    win.removeEventListener("pageshow", onResize);
    doc.removeEventListener("visibilitychange", onResize);
    doc.removeEventListener("focusin", onFocusChange);
    doc.removeEventListener("focusout", onFocusChange);
  };
}
