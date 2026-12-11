// 选中正文后浮出的「引用文本」（对齐 dsh 的 `@deepseek-ai/dsh-message-quotes`）。
//
// 做什么：在对话正文里选中一段文字 → 选区旁边浮出一枚胶囊按钮 → 点它把选中文字
// 作为一段引用挂到输入框上（`QuoteChip`，发出去时展开成 Markdown 引用块）。
// **不是复制**：复制是系统手势（Ctrl+C / 长按），这里补的是「把模型刚才说的话拉回来
// 当上下文」这条路——以前只能自己拖选、再手动敲 `> ` 去引。
//
// 为什么自己算位置而不是用 `common/Menu`：那个是「贴住某个元素展开」的菜单（用它的
// `getBoundingClientRect`），而这里要贴的是**选区**，位置来自 `Range.getClientRects()`
// （可能横跨多行、也可能是反方向拖出来的）。dsh 的 `useTextInteraction` 做的是同一件事
// （选区矩形 → 裁剪到滚动容器与视口 → 避开输入框），这里按我们自己的布局简化：
// 用 `position: fixed` + 视口坐标，只夹到视口内、并在上方放不下时翻到选区下面。
//
// 几条必须成立的边界（每一条都是「不做就会报 bug」）：
//
// - **只在对话正文里触发**：`selectionchange` 发生在输入框里、侧栏里、审批卡里时都
//   不该冒按钮。判据是「锚点与焦点都在 `scope` 这个容器内」。
// - **拖选过程中不冒**：`mousedown` 到 `mouseup` 之间先收起，松手且偏移 > 0 才出现；
//   否则按钮会在拖选中途贴着光标乱跳，还会被 `getSelection()` 的中间态带着走。
// - **点按钮不能清掉选区**：`onPointerDown` 里 `preventDefault()`，否则浏览器先把
//   选区清掉，点击时读到的正文已经是空的（dsh 的按钮也是这么写的）。
// - **触屏也要出**（这里与 dsh 不同）：手机上长按选择虽然有系统菜单，但那个菜单只给
//   复制/查询，没有「引用到输入框」。两条路都要能走通——长按拖选之后松开，浮层出现在
//   选区上方；系统菜单可能与它重叠，所以触屏下把浮层放在**选区下方**（系统的
//   「拷贝/查询」条在选区的上方），避免两个浮层打架。判据是 `pointer: coarse`。
// - **流式输出时不冒**：正文每来一帧都在变，浮层的锚点跟着漂。这一条不是必须的，
//   但流式期间用户正在读的内容本来就不适合引用（还没写完）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../lib/i18n";
import { PORTAL_ATTR, useDismiss } from "../common/Menu";
import { hasTouchPointer } from "../../lib/pointer";
import { useTouchTap } from "../../lib/touchTap";
import { QuoteMarkIcon } from "./QuoteChip";

/** 浮层与选区之间的缝隙。 */
const GAP = 8;
/** 与视口边缘保留的最小距离。 */
const MARGIN = 8;
/** 少于这么多字符不算「引用」：选一个标点符号冒出一枚按钮只会挡视线。 */
const MIN_CHARS = 2;
/**
 * 可以引用的正文容器的标记。**加在回答气泡与用户气泡的正文上**（`AssistantBubble` /
 * `UserBubble` 的正文 div），不加在工具卡片、审批面板、代码块上。
 *
 * 对齐 dsh 的 `data-text-interaction-source`：哪些 DOM 是「作者说的话」由渲染方声明，
 * 浮层只认这个标记，不靠「不在卡片里」这类反向排除——反向排除每加一种卡片就得改一次。
 */
export const QUOTE_SOURCE_SELECTOR = "[data-quote-source]";

interface Anchor {
  /** 选区第一个可见矩形（`position: fixed` 的视口坐标）。 */
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** 选中正文（已按 `formatQuoteText` 之前的原始形态保存）。 */
  text: string;
}

/**
 * 选中节点是否落在可以引用的地方。
 *
 * 两道判据：**两个端点都在 `scope`（消息区）内**，且**整段选区落在同一个
 * `[data-quote-source]` 里**。后一条对齐 dsh 的 `data-text-interaction-source`（只有
 * 能引用的正文才标）：工具卡片、审批面板、代码块里的选中不该冒出「引用文本」——
 * 引用一段终端输出再贴回对话里，除了把上下文撑大没有别的用处。
 */
function quotable(range: Range, scope: HTMLElement): boolean {
  if (!scope.contains(range.startContainer) || !scope.contains(range.endContainer)) return false;
  const start = range.startContainer.nodeType === Node.ELEMENT_NODE
    ? (range.startContainer as Element)
    : range.startContainer.parentElement;
  const end = range.endContainer.nodeType === Node.ELEMENT_NODE
    ? (range.endContainer as Element)
    : range.endContainer.parentElement;
  const from = start?.closest(QUOTE_SOURCE_SELECTOR) ?? null;
  if (from === null) return false;
  // 拖过两个气泡（从这条回答的尾巴拖到下一条的开头）不算：引用的是「一段话说」，
  // 跨容器的那一段在转录里没有对应物，插进输入框只会是一串拼起来的半句。
  return end !== null && from.contains(end);
}

/**
 * 第一次非空的可见矩形。
 *
 * `getClientRects()` 会返回若干段（跨行 / 跨段落时），其中可能有 0 宽度 0 高度的
 * 空盒（换行处）。取第一个真的有面积的：那个才是读者眼里「选区的开头」。
 *
 * 两种方法都**先探存在性**：老 WebKit 的 `Range` 没有 `getClientRects`，而 jsdom
 * 干脆两个里缺一个——直接调用会让一次选区变化抛异常，浮层再也出不来。取不到面积
 * 就退回 `{0,0}`：按钮仍然出现，只是贴在视口左上角（真机上不会走到这一步）。
 */
function firstRect(range: Range): { top: number; bottom: number; left: number; right: number } {
  const rects = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
  for (const rect of rects) {
    if (rect.width > 0 && rect.height > 0) return rect;
  }
  const box = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
  if (box !== null && box.width > 0 && box.height > 0) return box;
  return { top: 0, bottom: 0, left: 0, right: 0 };
}

/** 设备是触屏（没有精确指针）：系统自带的选择菜单会盖在选区上方，我们把浮层放下面。 */
function touchPointer(): boolean {
  return hasTouchPointer();
}

export function SelectionQuote({
  scope,
  disabled,
  onQuote,
}: {
  /**
   * 只在**这个**容器里发生的选区才算数（对话消息区）。
   *
   * **不要假设它挂载时就非 null**：调用方的挂载条件与本组件的挂载条件并不一致
   * （`activeId` 就挂本组件，消息区 div 还要 `!newChat`），空对话/新建对话时它
   * 先出现、容器后出现。所以 `scope.current` 一律在事件里现读，不缓存、也不拿它
   * 做「要不要注册监听」的判断（见下面那个 effect 的说明）。
   */
  scope: React.RefObject<HTMLElement | null>;
  /** 当前不能往输入框插东西（别的对话在审批、输入框禁用等），浮层不出。 */
  disabled?: boolean;
  /** 用户点了「引用文本」：把选中的正文交给调用方（挂成输入卡里的一枚引用 chip）。 */
  onQuote: (text: string) => void;
}) {
  const t = useT();
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  // 正在拖选（mousedown 之后、mouseup 之前）：这期间不更新浮层。
  const dragging = useRef(false);
  // 触屏判定的结果按挂载算一次：`matchMedia` 在部分 webview 里每次调用都有开销，
  // 而指针精度不随会话变化。它只影响**摆位**（触屏放选区下方，避开系统选择菜单）。
  const touch = useRef<boolean | null>(null);
  if (touch.current === null) touch.current = touchPointer();

  const dismiss = useCallback(() => setAnchor(null), []);
  // 点浮层外面 / 按 Esc 收起。**anchor 传 null**：这里没有「触发元素」，浮层自己
  // 就是全部（浮层内的点击由 `useDismiss` 的 `layer.contains` 放行）。
  useDismiss(anchor !== null, surface, null, dismiss);

  /**
   * 点「引用文本」：把选中正文交给调用方。
   *
   * **触屏不等兼容 `click`**（`useTouchTap`），抬手就执行：WebView 里那一拍可能整个
   * 被「收拾页面状态」（清长按选区、收软键盘）用掉，`click` 不一定派发。鼠标 / 笔 /
   * 键盘仍走 `click`。
   *
   * `swallowTrailingClick`：这次动作会把浮层从 DOM 里摘掉（`dismiss`），手指抬起时
   * 那次 `click` 会按落点命中下面那一格——对话区里常是「已完成」收起行，看上去就是
   * 「点引用，思维链自己展开了」（与 `MessageList` 的 `fabHeld` 同一个坑）。
   *
   * 用户在飞牛 App（iOS）实测这颗胶囊**已经一次点按就生效**。
   */
  const quoteTap = useTouchTap(
    () => {
      if (anchor === null) return;
      const text = anchor.text;
      dismiss();
      window.getSelection()?.removeAllRanges();
      onQuote(text);
    },
    { swallowTrailingClick: true },
  );

  /**
   * 按当前 DOM 选区重算浮层。
   *
   * 收起态（没有选区 / 选区不在 `scope` 内 / 太短）一律 `setAnchor(null)`：
   * 浮层靠 anchor 的有无挂载，没有「隐藏但保留」这种中间态。
   */
  const sync = useCallback(() => {
    if (disabled) {
      setAnchor(null);
      return;
    }
    const root = scope.current;
    if (!root) {
      setAnchor(null);
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setAnchor(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!quotable(range, root)) {
      setAnchor(null);
      return;
    }
    const text = selection.toString();
    if (text.trim().length < MIN_CHARS) {
      setAnchor(null);
      return;
    }
    const rect = firstRect(range);
    setAnchor({ top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, text });
  }, [disabled, scope]);

  useEffect(() => {
    /**
     * **不要在这里读 `scope.current` 做判断，更不要因为它是 null 就 return。**
     *
     * 踩过（用户报第二次「引用文本又没法触发了，不知道怎么触发的」）：本组件的
     * 挂载条件是 `activeId`，而承载 ref 的那个消息区 div 的条件是
     * `activeId && !newChat`。于是「打开一条空对话 / 新建对话」时本组件先挂载、
     * `scope.current` 还是 null，effect 当场 return —— **监听一个都没注册**。
     * 之后用户发了消息、`newChat` 变 false、div 出现了，但本组件并没有重挂
     * （它挂在 `ChatPane` 上，切对话都不重挂），effect 依赖也没变，于是**永久失效**，
     * 只有刷新页面才恢复。
     *
     * 所以监听一律注册好，作用域在**每次事件里现读** `scope.current`。
     * （dsh 的做法也是把监听交给宿主容器、组件只负责渲染——职责分开就不会有
     * 「组件活了但容器还没出现」这种时序缺口。我们没有插槽体系，但可以照抄这条
     * 职责划分：这里只借 DOM 事件，容器缺席时自然什么都不匹配。）
     */
    const onSelectionChange = () => {
      if (dragging.current) return;
      sync();
    };
    const onPointerDown = (event: MouseEvent) => {
      // 点在浮层自己身上不算「开始新的选区」：这里不挡住的话，按钮的 mousedown 会先把
      // 浮层收起来，随后的 click 落在一个已经卸载的节点上——按钮永远点不动（实测）。
      if (surface.current?.contains(event.target as Node)) return;
      // 只认主键：右键在正文上开上下文菜单、中键滚动都不该进入「拖选中」这一态。
      // 判 `button` 不判 `buttons`：多键同时按下时 `buttons` 已经有值，而拖选是主键。
      if (event.button !== 0) return;
      dragging.current = true;
      dismiss();
    };
    /**
     * 松手：**任意一个真的「手势结束」信号**都要把 `dragging` 收掉。
     *
     * 这里踩过一个「用一阵子就再也不触发」的故障：以前只听 `mouseup`，而它并不总会来
     * ——拖出窗口再松手、右键菜单/系统菜单抢走手势、WebView 吞事件。漏一次 `dragging`
     * 就永久为 true，之后每次 `selectionchange` 都在第一行返回：按钮再也不会出现，
     * 只有刷新页面才恢复（组件挂在常驻的 `ChatPane` 上，切对话都不重挂）。
     *
     * 所以按 `MessageList` / `Sidebar` 那套既有规则补齐：鼠标/笔认 `pointerup` 与
     * `mouseup`，触屏认 `touchend` / `touchcancel`，窗口被打断（`blur`）一律收。
     * 多收一次无害——`sync()` 只是按当前 DOM 选区重算一遍。
     *
     * **`pointercancel` 不算松手**（与坑库 `scroll-streaming.md` 那条同一个结论）：浏览器
     * 在**触摸滚动一开始**、以及**长按选择手势刚开始**时就发它，此后手指还在屏幕上拖选。
     * 拿它当松手，浮层会在拖选中途冒出来跟着手指漂——正是 `dragging` 要防的那件事。
     * 触屏真正的松手是 `touchend`。
     */
    const onRelease = () => {
      if (!dragging.current) return;
      dragging.current = false;
      sync();
    };
    /**
     * `pointermove` 的兜底：**没按着还收到 move = 上一次的松手信号丢了**。
     *
     * 与 `Sidebar` 的工作区拖拽、`RightSidebar` 的分隔线同一条规则。鼠标的
     * `pointerId` 恒定，残留的 `dragging` 会让之后每一次拖选都不再冒按钮，而且
     * 没有任何可见症状提示用户「刷新一下就好」。
     *
     * **触屏排除在外**：触摸没有 hover 这一态（没按着时不会收到 move），而 WebView
     * 合成的鼠标事件里 `buttons` 常是 0——按这条判可能在真实拖选的过程中就把
     * `dragging` 清掉。触屏交给 `touchend` / `touchcancel`。
     */
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (event.buttons === 0) onRelease();
    };
    const onBlur = () => {
      onRelease();
      dismiss();
    };
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("mouseup", onRelease);
    // 拖出窗口再松手时 `mouseup` 不落到 document 上，`pointerup` 却会派发到 window。
    window.addEventListener("pointerup", onRelease);
    // 触屏的松手信号：`touchend` 是手指真的离开屏幕，`touchcancel` 是系统收走手势
    // （来电、边缘手势）——后者也不会再补 `touchend`。
    window.addEventListener("touchend", onRelease);
    window.addEventListener("touchcancel", onRelease);
    document.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("blur", onBlur);
    /**
     * 滚动与改窗口尺寸就收起。
     *
     * 浮层是 `position: fixed` 的视口坐标，而选区会跟着内容滚走——不收起的话它会
     * 停在原地，指着一段已经不在那儿的话。流式输出时对话区一直在自动贴底，这条
     * 尤其常触发。滚动事件不冒泡，所以用捕获阶段挂在 document 上。
     */
    document.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    // 键盘选择（Shift+方向键）也走 selectionchange，不必单独挂 keyup。
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("mouseup", onRelease);
      window.removeEventListener("pointerup", onRelease);
      window.removeEventListener("touchend", onRelease);
      window.removeEventListener("touchcancel", onRelease);
      document.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [dismiss, scope, sync]);

  // 变得不可用（切到别的对话、输入框被禁用）：立刻收起。`setAnchor(null)` 在已经
  // 收起时是同一个值，React 直接跳过重渲染，不需要先判一遍。
  useEffect(() => {
    if (disabled) dismiss();
  }, [disabled, dismiss]);

  // 位置在**绘制前**算：浮层先按估算渲染、再量一次自己的尺寸夹回视口里，避免
  // 贴到右/下边缘时被裁掉一半（`visibility` 只在量到之前藏一下，不留一帧错位）。
  useLayoutEffect(() => {
    const el = button.current;
    if (!el || anchor === null) return;
    const box = el.getBoundingClientRect();
    const maxLeft = Math.max(MARGIN, window.innerWidth - box.width - MARGIN);
    // 桌面优先摆在选区上方（读者的视线在选区末尾，按钮压在文字上会挡住刚选的内容），
    // 上方放不下才翻到下面。**触屏反过来**：长按选择时系统的「拷贝/查询」条挂在选区
    // 上方，我们再插一枚就会和它重叠（甚至点不到）——触屏一律放到选区下方。
    const above = anchor.top - GAP - box.height;
    const below = Math.min(anchor.bottom + GAP, window.innerHeight - box.height - MARGIN);
    const top = touch.current === true ? below : above >= MARGIN ? above : below;
    const left = Math.min(Math.max(MARGIN, (anchor.left + anchor.right) / 2 - box.width / 2), maxLeft);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.visibility = "visible";
  }, [anchor]);

  if (anchor === null) return null;

  return createPortal(
    // 浮层挂 body：对话区是 `overflow-y-auto`，挂在里面会被裁掉。
    // `data-dsh-portal` 让 `Dialog` 的「点在外面」判定放行（审批 / 提问面板打开时
    // 这一层不会把整个弹窗关掉）。
    <div ref={surface} {...{ [PORTAL_ATTR]: "" }}>
      <button
        ref={button}
        type="button"
        data-selection-quote
        // 视觉上先藏起来，`useLayoutEffect` 量完尺寸再显示（避免边缘处闪一帧）。
        style={{ position: "fixed", left: -9999, top: -9999, visibility: "hidden" }}
        // 选区是**浏览器**的状态，不是 React 的：`pointerdown` 里不阻止默认行为的话，
        // 浏览器会在 click 之前先把选区清掉，读到的正文就空了。
        // 触屏同样要阻止：选区是浏览器的状态，不挡的话浏览器会先清选区 / 移动光标，
        // 而这一下本来就不该让浏览器去动它。
        onPointerDown={(e) => {
          e.preventDefault();
          quoteTap.onPointerDown(e);
        }}
        onMouseDown={(e) => e.preventDefault()}
        onPointerMove={quoteTap.onPointerMove}
        onPointerUp={quoteTap.onPointerUp}
        onPointerCancel={quoteTap.onPointerCancel}
        onTouchStart={quoteTap.onTouchStart}
        onTouchMove={quoteTap.onTouchMove}
        onTouchEnd={quoteTap.onTouchEnd}
        onTouchCancel={quoteTap.onTouchCancel}
        onClick={quoteTap.onClick}
        className="z-[70] flex items-center gap-1 rounded-full border border-line bg-canvas px-2.5 py-1 chat-secondary text-ink shadow-soft hover:bg-panel-strong"
        aria-label={t("引用文本", "Quote text")}
        title={t("引用文本", "Quote text")}
      >
        {/* 引号用品牌色：与输入卡里那枚引用 chip 同一个记号，用户能把「引了什么」
            和「浮层里的按钮」联系起来。 */}
        <span className="text-brand">
          <QuoteMarkIcon />
        </span>
        {t("引用文本", "Quote text")}
      </button>
    </div>,
    document.body,
  );
}
