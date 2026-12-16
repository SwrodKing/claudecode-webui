// 输入卡里的引用 chip：主题色一行摘要 + 悬停看全文 + 一键删除。
//
// 对齐 dsh 的 `QuotePreview`（`@deepseek-ai/dsh-client-ui-primitives`，输入框里的
// QuoteNode 就画成它）：引号图标、品牌色、单行省略；悬停/聚焦弹一层浮层给全文；
// 输入框里那颗还带一个「移除引用」。区别只在实现——那边是 Lexical 的行内 atom，
// 这里是输入卡里独立的一块（见 `lib/selectionQuote` 顶部那段「为什么不是 `>` 文本」）。
//
// 三条交互约束：
//
// - **浮层用 hover + focus 两路**：触屏没有 hover，但 chip 里的删除按钮能被聚焦
//   （某些读屏/键盘场景），聚焦时也要看得到全文；另外点 chip 本身（不是删除键）也会
//   展开——手机上那一下就是「我想看看引的是什么」。
// - **浮层不能盖住输入框**：贴在 chip 上方展开；上方没位置时翻到下面。
// - **删除键的点击区域 ≥ 24px**：图标 12px，塞进 20px 的圆角方块里；再小手指点不中，
//   而它是「误点就丢内容」的按钮，面积太小反而更容易点错位置（点到 chip 上）。
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconClose } from "../common/Icons";
import { PORTAL_ATTR } from "../common/Menu";
import { quoteSummary } from "../../lib/selectionQuote";
import { useTouchTap } from "../../lib/touchTap";
import { useT } from "../../lib/i18n";

/** 浮层宽度上限：与 DSH 的引用 popover 同一档，够放两三行正文。 */
const POPOVER_WIDTH = 380;
/** 浮层高度上限（超过就在内部滚动）：引用一段长代码时不能把整屏占掉。 */
const POPOVER_MAX_HEIGHT = 320;
/** 与 chip 之间的缝隙，以及到视口边缘的最小距离。 */
const GAP = 6;
const MARGIN = 8;

/**
 * 浮层的视口坐标。
 *
 * **向上展开时必须用 `bottom` 锚定，不能用 `top`**：浮层高度要等内容渲染出来才知道，
 * 拿 `top = chip.top - 估算高度` 去摆，估高了就飘、估少了就压住 chip；而
 * `top = 8`（视口顶端）更是直接把浮层甩到整屏上方去——用户实测报的就是这个
 * （引用 chip 在输入卡里、屏幕最下方，浮层却出现在页面顶部）。
 * `bottom = 视口高 - chip.top` 让底边贴住 chip 上沿、向上自然长，高度未知也准。
 *
 * **两者之间那 6px 的空隙由「桥」补齐**（`bridge`）：浮层本身画在离 chip 6px 的地方，
 * 但它的外层容器一直铺到 chip 边上、那段是透明的。不补桥的话，鼠标从 chip 往浮层移
 * 的途中会离开 chip → `mouseleave` 触发 → 浮层收起，用户根本滚不到里面的正文
 * （实测就是这个：想滚全文，一往上移浮层就没了）。
 */
export interface Pos {
  left: number;
  width: number;
  /** 向下展开时的上边距（此时 `top` 是**容器**顶边 = chip 底边）。 */
  top?: number;
  /** 向上展开时的下边距（此时 `bottom` 是**容器**底边 = chip 顶边）。 */
  bottom?: number;
  /** 浮层内容自己的高度上限（滚动发生在这上面）。 */
  maxHeight: number;
  /** 透明桥补在哪一侧：和展开方向一致。 */
  bridge: "top" | "bottom";
}

/** 浮层与 chip 之间的视觉缝隙（由透明桥补上，不是空白）。 */
export const POPOVER_GAP = GAP;

/**
 * 算引用全文浮层的摆放位置（纯函数，给单测钉住「不飘到顶上」「热区和 chip 连续」）。
 *
 * @param rect    chip 在视口里的矩形（`getBoundingClientRect`）。
 * @param viewport 视口宽高（`window.innerWidth/innerHeight`）。
 * @returns 浮层容器的 `left/width/maxHeight`，以及**二者之一**：向上展开给 `bottom`、
 *          向下展开给 `top`。**永远不同时给**——同时给会把元素在纵向上拉满整列。
 *          容器那一侧还留 `POPOVER_GAP` 的透明内边距，让鼠标能从 chip 一路移进浮层。
 */
export function popoverPosition(
  rect: { top: number; bottom: number; left: number },
  viewport: { width: number; height: number },
): Pos {
  const width = Math.min(POPOVER_WIDTH, viewport.width - MARGIN * 2);
  const left = Math.min(Math.max(MARGIN, rect.left), viewport.width - width - MARGIN);
  const above = rect.top - GAP;
  const below = viewport.height - rect.bottom - GAP;
  // 上方放得下就向上展开。门槛取「浮层上限」与「四分之一屏」的小者：输入卡贴在屏幕
  // 底部时上方几乎总是够，而贴到屏幕中上部时上方只剩半屏、该翻到下面去。
  const preferAbove = above >= Math.min(POPOVER_MAX_HEIGHT, viewport.height / 4);
  if (preferAbove) {
    return {
      left,
      width,
      // 容器底边贴住 chip 顶边（缝隙靠 `bridge` 那段透明内边距），高度未知也准。
      bottom: viewport.height - rect.top,
      // 可用高度要扣掉桥那 6px：面板底部其实在 chip.top - GAP，不是 chip.top。
      maxHeight: Math.max(80, Math.min(POPOVER_MAX_HEIGHT, above - MARGIN)),
      bridge: "bottom",
    };
  }
  return {
    left,
    width,
    top: rect.bottom,
    maxHeight: Math.max(80, Math.min(POPOVER_MAX_HEIGHT, below - MARGIN)),
    bridge: "top",
  };
}

export function QuoteMarkIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden className="shrink-0">
      <g transform="translate(6.8 2.4)">
        <path
          d="M2.8125 0.583008L3.2002 1.16602C2.43912 1.6713 1.88491 2.41238 1.60547 3.25684H2.98926V6.70605H0V4.52148C1.96593e-05 2.70313 0.9109 1.00575 2.42578 0L2.8125 0.583008Z"
          fill="currentColor"
        />
        <path
          d="M7.50781 0.583008L7.89551 1.16602C7.13443 1.6713 6.58022 2.41238 6.30078 3.25684H7.68457V6.70605H4.69531V4.52148C4.69533 2.70313 5.60621 1.00575 7.12109 0L7.50781 0.583008Z"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}

/**
 * 引用 chip。
 *
 * `onRemove` 不传就是只读的（已发送消息里的引用，如果将来要在气泡里也用这个组件）；
 * 输入卡里必须传——没有删除键的引用只能靠清空整个输入框甩掉，那是灾难。
 *
 * `inline`：芯片是**编辑器里的行内 atom**（`QuoteNode`），要和前后文字待在同一行。
 * 这时外层从 `div`（块级，会另起一行）换成 `span` + `inline-flex` + 基线对齐——块级
 * 容器塞在段落中间会让前后文字各断一次行，混排就没了。浮层仍是 `position: fixed`
 * 的 portal，与形态无关，两种用法共用同一套定位。
 */
export function QuoteChip({
  text,
  onRemove,
  inline = false,
}: {
  text: string;
  onRemove?: () => void;
  inline?: boolean;
}) {
  const t = useT();
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<Pos | null>(null);
  // 点开（触屏）与 hover（桌面）共用一个「要不要显示」；鼠标离开时只关 hover 那一路。
  const [pinned, setPinned] = useState(false);

  // 位置在浮层挂载后量一次：宽度受视口限制（窄屏），高度也要夹住。`open` 变 false
  // 时清掉，下次重新算——引用块跟着输入卡长高长矮，旧坐标会飘。
  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const el = anchor.current;
    if (!el) return;
    setPos(popoverPosition(el.getBoundingClientRect(), {
      width: window.innerWidth,
      height: window.innerHeight,
    }));
  }, [open]);

  // Esc 收起：浮层是纯展示，不需要点外部关闭（鼠标离开就收）。
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setPinned(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const summary = quoteSummary(text);

  /**
   * 收起浮层，**留一个短延迟**。
   *
   * 鼠标从 chip 移向浮层的途中一定会离开 chip（两者之间隔着 6px 的缝）。没有这个
   * 延迟，`mouseleave` 当场把浮层卸掉，用户的手指还没到浮层上它就没了——「想滚动
   * 全文，一往上移就消失」正是这个。延迟期间移进浮层会取消它（`cancelClose`）。
   *
   * 120ms 是「指针跨过 6px」的量级：慢速移动、斜着移动都够；再长（>300ms）会让
   * 「移开就收」变得黏。**`pinned`（触屏点开）不参与**——那种不该自己收。
   */
  const closeTimer = useRef<number | null>(null);
  const cancelClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const scheduleClose = () => {
    if (pinned) return;
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, 120);
  };
  // 卸载时撤掉待执行的关闭，别让它在组件没了之后 setState。
  useEffect(() => cancelClose, []);

  /**
   * 删除键**不等兼容 `click`**（`lib/touchTap`），抬手就执行。
   *
   * 触屏（尤其 WebView）里那一拍可能整个被「焦点 / 原生手势」用掉，兼容 `click`
   * 不一定派发；只挂 `onClick` 就会读成「点了没反应」。鼠标 / 笔 / 键盘仍走 `click`。
   *
   * 带 `swallowTrailingClick`：删完这枚 chip 就从 DOM 里没了，抬指那一刻的
   * `click` 会按落点命中它让开的那一格（输入卡里的正文/引用），凭空多插一个光标或
   * 触发别的按钮——与 `SelectionQuote` / `MessageList` 的同一条规则。
   */
  const removeTap = useTouchTap(
    () => {
      cancelClose();
      setOpen(false);
      setPinned(false);
      onRemove?.();
    },
    { swallowTrailingClick: true },
  );

  return (
    <span
      ref={anchor}
      className={`max-w-full items-center gap-1 rounded-lg border border-brand/25 bg-brand-soft px-2 py-0.5 chat-secondary text-brand ${
        // 行内形态：`inline-flex` + `align-middle` 让它贴着文字基线排在一行中间。
        // 不能用 `align-baseline`：芯片比文字高，基线对齐会把它往下拽半截。
        inline ? "inline-flex align-middle" : "relative flex py-1"
      }`}
      // hover 与 focus-within 都展开：桌面移过来就看，键盘/读屏聚焦也能看。
      onMouseEnter={() => {
        cancelClose();
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
      onFocus={() => setOpen(true)}
      onBlur={(e) => {
        // 焦点移到删除键（同一个 chip 内）时不算离开。
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) scheduleClose();
      }}
    >
      {/* 摘要本身是**静态文本**，不是 `<button>`（对齐 dsh `QuotePreview` 的
          `<span className="source">`）：芯片住在 contentEditable 里，正文再包一颗
          `<button>` 等于在可编辑区内嵌一个可聚焦控件，语义与无障碍上都不对（整枚 chip
          只该有「删除」这一颗真按钮）。点摘要看全文由这个 span 的 `onClick` 承担，
          触屏照样能用。 */}
      <span
        onClick={() => {
          setPinned((prev) => {
            setOpen(!prev);
            return !prev;
          });
        }}
        className="flex min-w-0 flex-1 items-center gap-1 text-left"
        data-testid="quote-summary"
        title={t(`引用：${summary}`, `Quote: ${summary}`)}
        aria-hidden="true"
      >
        <QuoteMarkIcon />
        <span className="min-w-0 truncate">{summary}</span>
      </span>
      {onRemove && (
        <button
          type="button"
          onPointerDown={(e) => {
            // 别让这一下把焦点从输入框带走：芯片是编辑器里的行内 atom，焦点一走
            // 软键盘就收起来，第二次点按才轮到按钮（与 dsh 的 `QuotePreview` 一致，
            // 它那颗删除键也是 `preventDefault` + `stopPropagation`）。
            // `stopPropagation` 还挡住了 Lexical 挂在根元素上的那一套选区处理。
            e.preventDefault();
            e.stopPropagation();
            removeTap.onPointerDown(e);
          }}
          onPointerMove={removeTap.onPointerMove}
          onPointerUp={removeTap.onPointerUp}
          onPointerCancel={removeTap.onPointerCancel}
          onTouchStart={removeTap.onTouchStart}
          onTouchMove={removeTap.onTouchMove}
          onTouchEnd={removeTap.onTouchEnd}
          onTouchCancel={removeTap.onTouchCancel}
          onClick={removeTap.onClick}
          // 20px 的圆 + 12px 图标：再小点不中；`shrink-0` 防止长摘要把它挤扁。
          // 圆形 + 透明底（不是方块 + 边框）：与 dsh 的 `.remove` 同一档，
          // 在混排的文字里不显眼。
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-transparent text-brand/70 hover:bg-brand/15 hover:text-brand"
          aria-label={t("移除引用", "Remove quote")}
          title={t("移除引用", "Remove quote")}
        >
          <IconClose size={12} />
        </button>
      )}

      {open && pos !== null &&
        createPortal(
          /**
           * 三层，各有各的活：
           *
           * 1. **定位层**（`fixed` + 坐标，`pointer-events-none`）：铺在 chip 与浮层之间
           *    那一段，但它自己不吃指针——从 chip 往上划应该滚对话，不是点浮层。
           * 2. **热区层**（`pointer-events-auto` + 展开方向那段透明内边距）：这段就是
           *    「桥」，鼠标从 chip 移到浮层的过程中一直落在它里面，`mouseleave` 不触发。
           * 3. **面板层**：真正的边框/底色/滚动。
           *
           * 拆成三层是为了让「桥透明且不挡指针」与「面板收指针且能滚」能同时成立。
           */
          <div
            {...{ [PORTAL_ATTR]: "" }}
            style={{
              left: pos.left,
              width: pos.width,
              ...(pos.bottom === undefined ? { top: pos.top } : { bottom: pos.bottom }),
            }}
            className="pointer-events-none fixed z-[80]"
            onMouseLeave={scheduleClose}
          >
            <div
              role="tooltip"
              // 桥：展开方向上多出 `POPOVER_GAP` 的透明内边距，把热区连成一片。
              style={{
                paddingTop: pos.bridge === "bottom" ? POPOVER_GAP : undefined,
                paddingBottom: pos.bridge === "top" ? POPOVER_GAP : undefined,
              }}
              className="pointer-events-auto"
              onMouseEnter={cancelClose}
            >
              <div
                // 浮层自己的皮肤（不用 `POPUP_PANEL`：那个自带 `fixed`，和这里的静态
                // 排版打架，Tailwind 的 `static` 与 `fixed` 谁赢取决于生成顺序）。
                style={{ maxHeight: pos.maxHeight }}
                className="thin-scroll overflow-y-auto rounded-xl border border-line bg-canvas px-3 py-2 chat-secondary leading-relaxed text-ink shadow-soft"
              >
                {/* `whitespace-pre-wrap`：引用的是原文，行内换行是它的一部分（一段代码、
                    一段列表），压成一行反而更难核对。 */}
                <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}

