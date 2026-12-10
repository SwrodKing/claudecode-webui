/**
 * 内置终端的触摸滚动（手指单指纵向拖动 → `term.scrollLines()`）。
 *
 * **为什么需要自己写**：xterm 6.0.0 把 viewport 换成了 VS Code 的
 * `ScrollableElement`（`src/browser/Viewport.ts`，PR #5096）。`.xterm-viewport`
 * 从此只是一个空壳 div：没有内容、`scrollHeight === clientHeight`，**不是**原生
 * 滚动容器，`scrollLines()` 直接写 Scrollable 的内部位置。而库里唯一的触摸实现
 * 是 `vs/base/browser/touch.ts` 的 `Gesture`（把手指拖动派发成
 * `-xterm-gesturechange` 自定义事件），它的注册入口 `Gesture.addTarget()` 在
 * **整个库里没有调用方**——所以 6.0.0 上「手指拖终端」什么都不会发生，滚轮与
 * 拖滚动条仍然正常。上游已确认是回归（xtermjs/xterm.js#5489），修复挂在
 * 7.0.0 里程碑（PR #5685，尚未发布）；升级之前只能自己接管。
 *
 * **DSH 没有可抄的做法**：`dsh-client-ui-sidebar-terminal` 也锁 `^6.0.0`，
 * 产物里同样是 `SmoothScrollableElement` + 无 `addTarget` 调用方，移动端一样
 * 滚不动。它只是没为这件事写代码，不是另有一套。
 *
 * 三条边界（改之前先读）：
 *
 * 1. **只有单指纵向拖动算滚动**。多指（捏合缩放）直接放手，不 `preventDefault`，
 *    浏览器照常处理。
 * 2. **有 slop（`TOUCH_SLOP_PX`）**：移动小于它的一律当点击——点终端要能聚焦
 *    唤出软键盘，把 tap 变成滚动等于把输入法弄没了。
 * 3. **备用屏（vim / tmux / less）不滚 scrollback，改成发方向键**。备用屏没有
 *    回滚缓冲，`scrollLines()` 是空操作；而 xterm 自己的滚轮在
 *    `!buffer.hasScrollback` 时也正是发 `ESC[A` / `ESC[B`（`CoreBrowserTerminal`
 *    的 wheel 分支）。这里跟它同一口径，否则「在 vim 里滑一下毫无反应」。
 *    **只在 `buffer.active.type === 'alternate'` 时这么做**：普通缓冲区里行数
 *    还没超过一屏时 `hasScrollback` 同样是 false，照抄那条判据会在 shell 提示符
 *    上把上箭头（历史）打进去。
 *
 * 还有一个前提在 CSS 里：`.ccweb-term` 必须 `touch-action: pinch-zoom`
 * （`styles.css`）。不设的话浏览器把单指纵向拖动当自己的 pan，我们的
 * `touchmove` 会被 `touchcancel` 收走，滚动与页面回弹（rubber-band）一起来。
 */

/** 移动小于这个像素数的手势仍然算点击（要能聚焦终端、唤出输入法）。 */
export const TOUCH_SLOP_PX = 8;

/** 量不到 `.xterm-rows` 时的兜底格高（与 12.5px 字号 × 1.25 行高同量级）。 */
const FALLBACK_CELL_HEIGHT_PX = 18;

/**
 * 这个模块需要的最小终端接口（`Terminal` 结构上满足，单测用普通对象顶）。
 *
 * 全部是**实时读取**的：备用屏 / 行数会在一次手势之内变（vim 退出、输出刷新），
 * 不能在挂载时拍快照。
 */
export interface TouchScrollTerminal {
  readonly rows: number;
  readonly element?: HTMLElement | undefined;
  readonly buffer: { readonly active: { readonly type: "normal" | "alternate" } };
  readonly modes: { readonly applicationCursorKeysMode: boolean };
  scrollLines(amount: number): void;
  /** `wasUserInput` 必须显式传 false，理由见 `onMove` 里那段。 */
  input(data: string, wasUserInput?: boolean): void;
}

interface TouchPoint {
  readonly clientY: number;
}

interface TouchEventLike extends Event {
  readonly touches: ArrayLike<TouchPoint>;
}

interface Gesture {
  /** 上一次采样的纵坐标。 */
  lastY: number;
  /** 累计但还没凑够一格的像素（正数 = 向下滚）。 */
  carryPx: number;
  /** 是否已经越过 slop、开始真的滚动。 */
  active: boolean;
  /** 这次手势的格高，手势开始时量一次（每帧重新量会被滚动中的行高变化干扰）。 */
  cellHeight: number;
}

const ESC_UP = "\x1b[A";
const ESC_DOWN = "\x1b[B";
/** 应用光标键模式（vim / tmux 常开）：方向键要发 SS3 形态，与 xterm 滚轮同一口径。 */
const SS3_UP = "\x1bOA";
const SS3_DOWN = "\x1bOB";

/**
 * 手势是否落在滚动条上。
 *
 * **必须排除**：xterm 6 的滑块自己有 `pointerdown` → `GlobalPointerMoveMonitor` 的
 * 拖拽逻辑（`abstractScrollbar._sliderPointerDown`），而触摸也会产生 pointer 事件。
 * 不排除的话一次「按在滑块上拖」会同时被两边处理——滑块被拖走的同时我们又按位移
 * 发 `scrollLines()`，两次写入互相抢位置，表现为「一拖就跳一下」。
 */
function isOnScrollbar(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".xterm-scrollable-element > .scrollbar") !== null;
}

/** 量一格多高：优先 `.xterm-rows` 的实测高度，量不到用兜底值。 */
function cellHeightOf(term: TouchScrollTerminal): number {
  const rows = term.element?.querySelector<HTMLElement>(".xterm-rows");
  const height = rows?.clientHeight ?? 0;
  if (!rows || height <= 0 || term.rows <= 0) return FALLBACK_CELL_HEIGHT_PX;
  return height / term.rows;
}

/**
 * 在终端宿主上接管单指纵向拖动。
 *
 * @param host 终端宿主（`.ccweb-term` 那个 div，xterm 的根元素在它里面）。
 * @param term 已 `open()` 的终端实例（`element` 已就位）。
 * @returns 卸载函数，组件清理时必须调用（否则关掉的终端还在收 document 级 touch）。
 */
export function attachTerminalTouchScroll(host: HTMLElement, term: TouchScrollTerminal): () => void {
  let gesture: Gesture | null = null;

  const reset = () => {
    gesture = null;
  };

  const onStart = (event: Event) => {
    // 按在滚动条上：交给 xterm 自己的滑块拖拽（见 `isOnScrollbar`）。
    if (isOnScrollbar(event.target)) {
      reset();
      return;
    }
    const touches = (event as TouchEventLike).touches;
    // 多指（捏合缩放）不是滚动：整段手势都不碰，浏览器自己处理。
    if (!touches || touches.length !== 1) {
      reset();
      return;
    }
    gesture = { lastY: touches[0].clientY, carryPx: 0, active: false, cellHeight: 0 };
  };

  const onMove = (event: Event) => {
    if (!gesture) return;
    const touches = (event as TouchEventLike).touches;
    if (!touches || touches.length !== 1) {
      reset();
      return;
    }
    const y = touches[0].clientY;
    // 手指上移 = 内容上移 = 向下滚（与滚轮的 deltaY > 0 同向）。
    const dy = gesture.lastY - y;
    if (!gesture.active) {
      if (Math.abs(dy) < TOUCH_SLOP_PX) return;
      gesture.active = true;
      gesture.cellHeight = cellHeightOf(term);
      // 越过 slop 的这一段要整段算进去，否则每次滑动开头都会丢 8px。
      gesture.lastY = y;
      gesture.carryPx = dy;
    } else {
      gesture.lastY = y;
      gesture.carryPx += dy;
    }

    const lines = Math.trunc(gesture.carryPx / gesture.cellHeight);
    if (lines === 0) {
      // 还没凑够一格，但已经算滚动：仍然要挡住浏览器的页面回弹。
      if (event.cancelable) event.preventDefault();
      return;
    }
    gesture.carryPx -= lines * gesture.cellHeight;

    if (term.buffer.active.type === "alternate") {
      // 备用屏没有回滚缓冲：跟 xterm 滚轮同一口径，发方向键（一「行」一个键）。
      // 应用光标键模式下用 SS3 形态，否则 vim 这类会认不出来。
      //
      // **`wasUserInput = false` 不能省**（`input()` 的第二个参数默认是 true）：
      // 置真会让 xterm 把它当成读者在打字——`scrollOnUserInput` 会把视口拽回底部
      // （`options.scrollOnUserInput` 默认 true），`_writeBuffer.handleUserInput()`
      // 也会重排写入队列。滚动手势不是输入，与滚轮产生的方向键同一口径
      // （xterm 自己的 wheel 分支走的正是 `triggerDataEvent(…, true)` 那条非用户输入的路）。
      const cursorKeys = term.modes.applicationCursorKeysMode;
      const key = lines > 0 ? (cursorKeys ? SS3_DOWN : ESC_DOWN) : cursorKeys ? SS3_UP : ESC_UP;
      for (let i = 0; i < Math.abs(lines); i++) term.input(key, false);
    } else {
      term.scrollLines(lines);
    }

    // 拖动期间必须挡住页面回弹 / 下拉刷新（需要 passive: false 的监听）。
    if (event.cancelable) event.preventDefault();
  };

  host.addEventListener("touchstart", onStart, { passive: true });
  host.addEventListener("touchmove", onMove, { passive: false });
  host.addEventListener("touchend", reset, { passive: true });
  host.addEventListener("touchcancel", reset, { passive: true });

  return () => {
    host.removeEventListener("touchstart", onStart);
    host.removeEventListener("touchmove", onMove);
    host.removeEventListener("touchend", reset);
    host.removeEventListener("touchcancel", reset);
  };
}
