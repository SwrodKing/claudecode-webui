// 触屏上的「点一下就算数」：不等兼容 `click`。
//
// 起因（用户报的）：「飞牛 App 里引用文本按钮和删除引用按钮都要连点两下才有反应，
// 浏览器就没这个问题」。**「引用文本」那颗按钮确实就此修好了**（用户在 iOS 飞牛 App
// 上实测一次点按生效）；输入框里的「删除引用」**没有**——那条的真因是 iOS WKWebView
// 的合成层，不是事件没到（详见坑库 `conversation-flow.md` 规则 35 的「未解决」记录，
// 里面有完整真机日志与排除过程）。**不要把这条当成那个 bug 的解药。**
//
// 本模块解决的是它自己那一类：触屏那一下可能整个被「收拾页面状态」用掉（清长按选区、
// 收软键盘、放光标），兼容 `click` 不一定派发；只挂 `onClick` 就会读成「点了没反应」。
//
// 这与 `MessageList` 那颗「回到底部」是同一条规则（触屏惯性里的第一下被浏览器当
// 刹车吃掉、`click` 根本不派发），区别只在**在哪一拍执行**：
//
// - 那颗按钮必须 `pointerdown` 就跳——惯性里的写入要抢在下一帧之前（见坑库
//   scroll-streaming）；
// - 这里的按钮落在**抬手**：手指从按钮上划过去是在滚对话，滚动手势在下发方向时浏览
//   器发的是 `pointercancel` / `touchcancel`（没有 `pointerup`），所以「抬手 + 位移
//   小于 slop」才算一次真正的点按。按下即执行的话，从引用胶囊上起手滚动就会凭空插
//   一段引用。
//
// 五条边界：
// - **`pointer*` 与 `touch*` 两路各记各的**，先抬起的那一路结算、把两路一起清掉：
//   不同 WebView 丢掉的是不同的那一组（有的吞 `click`、有的连 pointer 也不给），
//   只挂一路、或者让两路共用一份记录，都会出现「某一次手势永远结算不了」。
// - **`pointercancel` / `touchcancel` 不作废这次按下**：它只说「浏览器接管了手势的后续
//   追踪」，不是「用户没点」。真正的判据只有一条——**手指有没有移动过**（`moved`）
//   与抬手落点是否偏移。接管之后 `pointerup` / `touchend` 可能都不来，所以取消时排
//   一个 `CANCEL_SETTLE_MS` 的兜底结算。
//   **不要再加「滚动位置变了就作废」之类的第二道判据**：试过，它在真机上会静默吞掉
//   整次删除（`scrollTopAt` 两路事件取到的元素未必相同，输入框自己也是滚动容器），
//   而失败模式恰好就是「点了没反应」。
// - **只把触屏这一路提前**：鼠标 / 笔 / 键盘（Enter、空格）仍走 `click`，否则「按住
//   再拖走取消」这类语义会被抹掉（`MessageList` 只给键鼠留 `onClick` 也是这个理由）。
// - **动作常把元素自己从 DOM 里摘掉**（引用插进输入框、chip 被删除），抬指那次
//   `click` 会按落点重新命中下面的元素——那一格常是「已完成」收起行，于是变成
//   「点引用，思维链自己展开了」（`MessageList` 的 `fabHeld` 修的就是这个，见坑库
//   scroll-streaming）。这类按钮要传 `swallowTrailingClick`。
//   另外**去重与挡点击都要自己过期**：用时间戳而不是布尔量。事件万一不来，布尔量会
//   永久为 true，之后第一次鼠标点击被当成同一手势的第二次派发吞掉——「用一阵子就失效」。
// - **挡点击必须能被下一次按下取消**：`swallowNextClick` 里挂了
//   `pointerdown` / `touchstart` 的取消监听。没有它，删完立刻点别处时那一次点击会被
//   静默吃掉（「某个按钮突然不好使」那一类）。
import { useCallback, useEffect, useRef } from "react";
import { flushSync } from "react-dom";

/**
 * 一次点按允许的位移（px）。超过它就算「划了一下」，当成滚动 / 拖选，不是点按。
 *
 * 与左侧栏长按拖动、右侧栏分隔线同一档（那里是 6–10px）：手指按下时的抖动有几像素。
 */
export const TAP_SLOP_PX = 10;

/**
 * 同一个手势的兼容 `click` 到得多晚还算「同一次」。也是挡点击那条兜底监听的存活时间。
 *
 * 兼容鼠标事件紧跟抬手派发，实测都在几十毫秒内。取 300ms 是为了照顾仍带双击缩放判定
 * 的老内核，又短到不会挡住用户真正「再点一下」的第二只手。
 */
export const COMPAT_CLICK_WINDOW_MS = 300;

/**
 * 手势被原生接管后，等多久按「一次点按」结算。
 *
 * 接管之后 `pointerup` / `touchend` 可能都不来（都被那套原生手势吃掉了）。这个值要
 * **大于一次正常点按的抬起时间**（实测 60–150ms，长按才更久），又不能长到让用户以为
 * 没反应。
 *
 * 取 100ms：实测 200ms 读起来像「点了没反应，点了别处才删掉」——用户报的就是这个
 * （删除其实已经发生了，只是那 200ms 太显眼）。**压短之后滚动误判的风险由 `cancel`
 * 里那条「窗口内滚过就作废」的监听兜住**，不是靠这个数字本身。
 */
export const CANCEL_SETTLE_MS = 100;

/**
 * 挡掉**随后那一次** `click`（只挡一次，窗口过后自己摘掉）。
 *
 * 挂 `document` 捕获阶段：React 的事件委托挂在根容器上，捕获从 `document` 往下走，
 * 这里 `stopPropagation` 之后 React 一次都收不到；挂到冒泡阶段就晚了。
 *
 * **必须能被「新手势」取消**：这次挡的是「刚刚那一下的兼容 click」，用户如果在
 * 窗口内又按下了（`pointerdown` / `touchstart`），那说明这是**另一次**手势，它
 * 产生的 click 与刚才那一下无关，绝不能一并吞掉。没有这条取消的话，删完立刻点
 * 别处，那一次点击会静默失效——「用一阵子就某个按钮不好使」那一类。
 */
export function swallowNextClick(windowMs = COMPAT_CLICK_WINDOW_MS): void {
  if (typeof document === "undefined") return;
  const stop = () => {
    document.removeEventListener("click", swallow, true);
    document.removeEventListener("pointerdown", cancel, true);
    document.removeEventListener("touchstart", cancel, true);
  };
  const swallow = (event: Event) => {
    stop();
    event.stopPropagation();
    event.preventDefault();
  };
  // 新的一次按下：上次那一下的兼容 click 已经错过了，别再来吞这一次。
  const cancel = () => stop();
  document.addEventListener("click", swallow, true);
  document.addEventListener("pointerdown", cancel, true);
  document.addEventListener("touchstart", cancel, true);
  window.setTimeout(stop, windowMs);
}

export interface TapHandlers {
  /** 挂到按钮上：记下按下点。 */
  onPointerDown: (event: React.PointerEvent) => void;
  onPointerMove: (event: React.PointerEvent) => void;
  /** 挂到按钮上：触屏在这一拍执行。 */
  onPointerUp: (event: React.PointerEvent) => void;
  /** 挂到按钮上：滚动手势收走这一拍（没有 `pointerup`）。 */
  onPointerCancel: (event: React.PointerEvent) => void;
  /** 同上三个的 touch 版：pointer 事件被吞的 WebView 里靠它兜底。 */
  onTouchStart: (event: React.TouchEvent) => void;
  onTouchMove: (event: React.TouchEvent) => void;
  onTouchEnd: (event: React.TouchEvent) => void;
  onTouchCancel: (event: React.TouchEvent) => void;
  /** 挂到同一颗按钮上：鼠标 / 笔 / 键盘（Enter、空格）激活走这条。 */
  onClick: () => void;
}

export interface TapOptions {
  /**
   * 这次动作会把这个元素从 DOM 里摘掉时传 true：抬指时那次 `click` 会穿透到下面
   * 那一格上，必须挡掉（见文件头第三条）。
   */
  swallowTrailingClick?: boolean;
}

/**
 * 还没结算的那一次触摸按下。
 *
 * 只有 `pointerup` / `touchend` 会把它清掉，**`pointercancel` / `touchcancel` 不清**：
 * 手势被原生接管不代表这一下不是点按（见 `cancel`）。
 */
interface Press {
  /** 这次手势由哪一路先到：抬手时只让**同一路**结算，避免一次点按执行两遍。 */
  from: "pointer" | "touch";
  /** pointer 的 `pointerId`；touch 路用 `touchId`。 */
  id: number;
  x: number;
  y: number;
  moved: boolean;
}


/**
 * 把一次点击动作包成「触屏不再等 `click`」的一组事件处理。
 *
 * @param action 真正要做的事。可以是每次渲染都新建的箭头函数——内部走 ref 取最新
 *               那一个，不会读到上一帧的闭包。
 */
export function useTouchTap(action: () => void, options: TapOptions = {}): TapHandlers {
  const { swallowTrailingClick = false } = options;
  const latest = useRef(action);
  useEffect(() => {
    latest.current = action;
  });

  /**
   * 两路**各记各的**（`pointer` 与 `touch`），不再是「一个共享 press」。
   *
   * 踩过（iOS WKWebView 上实测「引用后直接点删除要再点一次」的唯一解释）：iOS 的
   * `pointerdown` 与 `touchstart` 派发顺序/是否派发并不稳定，而旧实现里
   * `onTouchStart` 有一条 `if (press.current !== null) return`——于是只要 `pointerdown`
   * 先到且 `pointerup` 没跟来，那次手势就**永远结算不了**（`press` 一直挂在 pointer 路，
   * 而 `touchend` 那一路又被上面那句挡掉了）。表现就是「点了没反应」，而第二下之所以
   * 灵只是因为在另一次手势里恰好走通。
   *
   * 现在两路独立：先抬起的那一路结算、把两路一起清掉；另一路随后到达时是 no-op。
   */
  const pointerPress = useRef<Press | null>(null);
  const touchPress = useRef<Press | null>(null);
  /** 触屏这一路执行完的时刻：随后的兼容 `click` 靠它认出来是同一个手势。 */
  const firedAt = useRef(0);
  /** 取消之后那一次「迟迟等不到抬手」的兜底计时器。 */
  const settleTimer = useRef<number | null>(null);

  const clearSettle = () => {
    if (settleTimer.current !== null) {
      window.clearTimeout(settleTimer.current);
      settleTimer.current = null;
    }
  };
  // 卸载时撤掉待执行的兜底，别让它在组件没了之后结算。
  useEffect(() => clearSettle, []);

  /**
   * 执行动作，**并且确保它引起的渲染当场落地**。
   *
   * 用户实测把最后一块拼图给出来了：三种情况（①直接删 ②聚焦不打字再删 ③打字后删）
   * 里「失焦 / 塌回底部」都修好了，但**①②仍然要再点一次**，③ 却是好的。差别只在
   * **执行时机**：
   * - ③ 走 `pointerup` / `touchend` —— 那是 React 事件，`setState` 由 React 自己
   *   同步冲刷；
   * - ①② 走下面 `cancel` 里的**兜底定时器** —— `setTimeout` 不是 React 事件，
   *   `setState` 只会排到下一个任务。而 WebView 在一次触摸手势期间**不会刷新渲染帧**，
   *   于是那一次更新一直悬着，直到用户点了别处才被捎带提交——看起来就是「点别处才
   *   删掉」，而 `node.remove()` 其实早就执行完了（输入框高度都回弹了）。
   *
   * `flushSync` 把这一次渲染强制同步掉，两种时机就一致了。它只包住**动作本身**
   * （一次 `setState` + 一次编辑器 update），不包调用方的事件处理，所以不会破坏
   * React 自己的批处理。
   *
   * 用 `react-dom` 的 `flushSync` 而不是等 React 19 的自动批处理：这里的问题不是
   * 「批处理太多」而是「这一帧根本没打算刷」。
   */
  const fire = useCallback(() => {
    firedAt.current = Date.now();
    flushSync(() => {
      latest.current();
    });
    if (swallowTrailingClick) swallowNextClick();
  }, [swallowTrailingClick]);

  /** 抬手结算：位移超了算划动，不执行。两路共用，清掉两边的记录。 */
  const release = useCallback(
    (x: number, y: number) => {
      clearSettle();
      const p = pointerPress.current ?? touchPress.current;
      pointerPress.current = null;
      touchPress.current = null;
      if (!p || p.moved) return;
      // 抬手点再判一次位移：慢速划动时 `pointermove` / `touchmove` 可能被合成器按帧
      // 合并，落在按钮上的最后一次移动没派发过来。
      const drifted = Math.abs(x - p.x) > TAP_SLOP_PX || Math.abs(y - p.y) > TAP_SLOP_PX;
      if (drifted) return;
      fire();
    },
    [fire],
  );

  /** 两路共用的位移追踪：任一路移动超 slop 就把自己那一份标成「划动」。 */
  const track = useCallback((p: Press | null, x: number, y: number) => {
    if (!p) return;
    if (Math.abs(x - p.x) > TAP_SLOP_PX || Math.abs(y - p.y) > TAP_SLOP_PX) p.moved = true;
  }, []);

  const onPointerDown = useCallback((event: React.PointerEvent) => {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") {
      // 鼠标：不接管，`click` 该由它自己来。
      firedAt.current = 0;
      pointerPress.current = null;
      return;
    }
    // （鼠标/笔走 `click`，不接管）
    pointerPress.current = { from: "pointer", id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  }, []);

  const onPointerMove = useCallback(
    (event: React.PointerEvent) => track(pointerPress.current, event.clientX, event.clientY),
    [track],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
      release(event.clientX, event.clientY);
    },
    [release],
  );

  const onTouchStart = useCallback((event: React.TouchEvent) => {
    // **不因为 pointer 那路已记录就放弃记录自己**（见 `pointerPress` 的注释：
    // iOS WKWebView 上 `pointerup` 常常不来，那时只认 pointer 路就永远结算不了）。
    const touch = event.changedTouches[0];
    if (!touch) return;
    touchPress.current = { from: "touch", id: touch.identifier, x: touch.clientX, y: touch.clientY, moved: false };
  }, []);

  const onTouchMove = useCallback(
    (event: React.TouchEvent) => {
      const p = touchPress.current;
      const touch = p ? Array.from(event.changedTouches).find((t) => t.identifier === p.id) : undefined;
      if (touch) track(p, touch.clientX, touch.clientY);
    },
    [track],
  );

  const onTouchEnd = useCallback(
    (event: React.TouchEvent) => {
      const p = touchPress.current;
      const touch = p ? Array.from(event.changedTouches).find((t) => t.identifier === p.id) : undefined;
      if (touch) release(touch.clientX, touch.clientY);
      else if (pointerPress.current !== null) {
        // 认不出是哪根手指（`identifier` 对不上）但确实有一次按下在等结算：
        // 用点的位置交差，宁可多结算一次（`press` 已清空，重复到达是 no-op）。
        const t0 = event.changedTouches[0];
        if (t0) release(t0.clientX, t0.clientY);
      }
    },
    [release],
  );

  /**
   * 手势被原生接管（`pointercancel` / `touchcancel`）：**不判成「没点」，只补一个兜底**。
   *
   * 用户报的「输入框里删除引用还要点两下，而且不是快速连点，间隔点两下也能删」：
   * 手指落在 contentEditable 里的一个 `contenteditable="false"` 按钮上时，WebView 把
   * 这一下当成「放光标 / 重新建选区」，拿走手势并发 `pointercancel`，此后不派发
   * `click`。所以与双击判定无关（那才是 300ms 窗口的事）——隔多久点第二下都能删。
   *
   * 改前这里 `press.current = null`，等于判「这次点按没发生」，正是那个 bug。取消只是
   * 说「浏览器接管了手势的**后续追踪**」，不是「用户没点」。
   *
   * 正常情况下 `touchend` 或 `pointerup` 会来，`release` 当场结算，这个定时器随即被
   * 撤掉。只有两路都不来时（都被那套原生手势吃掉）才靠它，所以它取一个**几乎没有
   * 感知延迟**的值。
   *
   * **兜底路径必须自己把渲染冲掉**（`flushSync`）——见 `fire` 的说明。
   */
  const cancel = useCallback(() => {
    const p = pointerPress.current ?? touchPress.current;
    if (!p || settleTimer.current !== null) return;
    settleTimer.current = window.setTimeout(() => {
      settleTimer.current = null;
      const current = pointerPress.current ?? touchPress.current;
      pointerPress.current = null;
      touchPress.current = null;
      if (!current || current.moved) return;
      // 只有「手指没移动过」这一条判据：滚动/拖选一定会先派发 pointermove /
      // touchmove，它们会把 `moved` 置位。曾经还有一条「滚动位置变了就作废」，
      // 已删——它的失败模式是静默吞掉整次删除（见上面注释）。
      fire();
    }, CANCEL_SETTLE_MS);
  }, [fire]);

  const onClick = useCallback(() => {
    if (Date.now() - firedAt.current < COMPAT_CLICK_WINDOW_MS) {
      firedAt.current = 0; // 同一个手势的第二次派发：已经做过了
      return;
    }
    latest.current();
  }, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: cancel,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel: cancel,
    onClick,
  };
}
