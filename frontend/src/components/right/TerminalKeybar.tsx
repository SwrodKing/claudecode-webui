/**
 * 右侧栏终端的**触屏辅助键栏**（只在触屏布局下渲染，判据见 `lib/touchLayout`）。
 *
 * 为什么需要：手机 / 平板上只有一块软键盘，ESC、Tab、Ctrl、方向键一个都没有——
 * 而这几样正是 shell 与 `vim` / `less` / `tmux` 里最常见的操作。没有键栏时，
 * 移动端打开右侧栏终端只能敲字母和回车。
 *
 * 布局照搬 sibling 项目 `terminal` 的 `KeypadBar.vue`：两页、两侧竖长条切页。
 *
 *   第一页  行一：ESC ↑ Tab Ctrl Alt Shift      行二：← ↓ → / - = " .
 *   第二页  行一：! @ # $ % ^ & *               行二：, ; [ ] \ ` ( )
 *
 * 三条与参考项目一致的取舍，改之前先想清楚：
 *
 * 1. **不按视口宽度决定显隐**（这里由 `useTouchLayout()` 判触屏，见那个文件）：
 *    iPad 的宽度 ≥ md 断点，按宽度收起来就是「大屏触屏上没有任何辅助键」。
 * 2. **不并排显示两页**：参考项目 ≥768px 时两页并排，那是因为它的终端占满整个视口。
 *    这里的键栏活在右侧栏里（默认 380px，分栏时每栏约 280px），两页并排每颗键只剩
 *    23px 宽，按不准。永远单页 + 切页。
 * 3. **Shift 是「上档锁定」，Ctrl / Alt 是「一次性」**：见 `lib/terminalKeypad`。
 *
 * 事件路径全部挂在 `pointerdown` 上（不是 `click`）：
 * - 触屏上按键要**立刻**出字节，跟真实键盘一样；等兼容 `click` 在 WebView 里可能
 *   根本不派发（同 `lib/touchTap` 的起因）；
 * - `preventDefault()` 是**必须**的：不挡的话焦点从 xterm 的隐藏 textarea 移到按钮上，
 *   软键盘当场收起来，用户点一下 ESC 就得再点一次终端才能接着打字。
 *   键盘 / 读屏 / 脚本走 `click`，靠一个时间窗去重（见 `KeyButton`），不会发两遍。
 */
import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { useT } from "../../lib/i18n";
import {
  CURSOR_GLYPH,
  KEY_ESC,
  KEY_TAB,
  PUNCT_ROWS,
  SYMBOL_ROW,
  cursorLabel,
  cursorSequence,
  isShiftedSymbol,
  symbolChar,
  type CursorKey,
  type KeyModifier,
  type KeyModifiers,
} from "../../lib/terminalKeypad";

/** 长按连发的间隔（与参考项目同一档：100ms 已是系统键盘的重复速率量级）。 */
const REPEAT_MS = 100;

/**
 * 「按下已发、随后那次兼容 click 要吞掉」的窗口。
 *
 * 兼容 `click` 紧跟抬手，实测几十毫秒；取 500ms 是为了照顾老内核的 300ms 判定，
 * 又短到不会挡住用户真正「再点一下」的第二次点按。
 */
const CLICK_GUARD_MS = 500;

/** 两行的横排：键区（两行叠在一起）夹在左右竖条之间，竖条 `self-stretch` 撑满两行。 */
const OUTER_CLS = "flex items-stretch gap-1";
const ROW_CLS = "flex min-w-0 flex-1 items-stretch gap-1";
const KEY_BASE =
  "min-w-0 flex-1 basis-0 rounded-md px-1 py-2 text-center text-[11px] font-medium leading-none transition";

/**
 * 键的底色 / 字色按语义各给一份**完整**类名。
 *
 * **不要写成「基础类 + 覆盖类」**：Tailwind 的 utilities 之间没有「后写的赢」这回事，
 * 生效顺序由样式表里的位置决定，实测 `bg-panel-strong` 排在 `bg-brand` 之后——两份叠在
 * 一起时品牌色一点都出不来（Ctrl 按下后只有字变白、底还是灰的，截图复现过）。
 */
function keyClass(tone?: "mod" | "shift"): string {
  // 修饰键已按下：实心品牌色（与参考项目的 modOn 一致）。
  if (tone === "mod") return `${KEY_BASE} bg-brand text-white active:bg-brand-hover`;
  // 符号已上档：淡品牌底 + 品牌色字，区别于「已按下」的实心。
  if (tone === "shift") return `${KEY_BASE} bg-brand-soft text-brand active:bg-brand-soft`;
  return `${KEY_BASE} bg-panel-strong text-ink-2 active:bg-line-strong`;
}

/** 切页的竖长条：与两行按键等高、宽 16px。 */
const NAV_CLS =
  "flex w-4 shrink-0 self-stretch items-center justify-center rounded-md bg-panel-strong text-[13px] leading-none text-muted active:bg-line-strong";

interface KeyButtonProps {
  /** 键面文字。上档时由调用方换成上档字符——键面与发出的字节必须一致。 */
  label: string;
  /** 这一拍要做的事（发字节 / 切修饰键 / 切页）。长按连发每一拍都重新取，
   *  按住期间 Shift 被切换时发出的是切换后的序列。 */
  action: () => void;
  /** 方向键：按住连发（其它键一发即止）。 */
  repeat?: boolean;
  /** `mod` = 修饰键已按下；`shift` = 符号已上档。 */
  tone?: "mod" | "shift";
  /** 修饰键的按下态（`aria-pressed`，读屏与测试都靠它）。 */
  pressed?: boolean;
  /** 切页竖条：换成窄条样式（不参与 `flex-1` 分宽度）。 */
  nav?: boolean;
  /** 定位依据（基础字形 / 基础字符），上档后不跟着变，方便测试与脚本。 */
  dataKey?: string;
  hint?: string;
}

/**
 * 一颗键。
 *
 * 触发只走 `pointerdown`；`click` 只服务键盘（Enter / 空格）与 `element.click()`，
 * 并用 `firedAt` 吞掉同一次手势里迟到的兼容 click。
 */
function KeyButton({ label, action, repeat, tone, pressed, nav, dataKey, hint }: KeyButtonProps) {
  const actionRef = useRef(action);
  actionRef.current = action;
  const timer = useRef<number | null>(null);
  const firedAt = useRef(0);

  const fire = () => actionRef.current();
  const stop = () => {
    if (timer.current !== null) {
      window.clearInterval(timer.current);
      timer.current = null;
    }
  };

  // **卸载时必须停发**：切标签 / 关终端的时候手指可能正按着某颗键，100ms 的定时器
  // 不清掉会一直往已销毁的终端里发键（参考项目踩过这条）。
  useEffect(() => stop, []);

  // 手指滑到键外再抬起时元素的 `pointerup` 收不到，靠全局事件兜底停发。
  useEffect(() => {
    if (!repeat) return;
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [repeat]);

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    // 鼠标右键 / 中键不当作按键（pointerdown 比 click 更早，click 那道天然只有左键）。
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // 见文件头：不挡的话焦点离开 xterm 的 textarea，软键盘当场收起来。
    event.preventDefault();
    firedAt.current = Date.now();
    fire();
    if (repeat && timer.current === null) timer.current = window.setInterval(fire, REPEAT_MS);
  };

  const onClick = () => {
    if (Date.now() - firedAt.current < CLICK_GUARD_MS) return;
    fire();
  };

  return (
    <button
      type="button"
      data-key={dataKey}
      aria-label={hint ?? label}
      aria-pressed={pressed}
      title={hint ?? label}
      className={nav ? NAV_CLS : keyClass(tone)}
      onPointerDown={onPointerDown}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      // 鼠标（以及没有 Pointer Events 的老内核）走这条路：不挡 mousedown，焦点会从 xterm
      // 的隐藏 textarea 挪到按钮上，软键盘当场收起。
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

export interface TerminalKeybarProps {
  modifiers: KeyModifiers;
  /** 要发给 PTY 的字节（组件统一走 `term.input`，见 `TerminalView`）。 */
  onKey: (sequence: string) => void;
  onToggle: (modifier: KeyModifier) => void;
}

export default function TerminalKeybar({ modifiers, onKey, onToggle }: TerminalKeybarProps) {
  const t = useT();
  const [page, setPage] = useState(0);
  const { shift } = modifiers;
  const rootRef = useRef<HTMLDivElement>(null);

  // **触屏上「按键不夺焦」的最后一道保险，必须在根节点上、且必须是原生的非 passive 监听**：
  // React 把 `touchstart` 挂在根容器上时是 passive 的，`onTouchStart={e => e.preventDefault()}`
  // 在那里只会打一条警告、什么都挡不住。而 iPad / iOS WKWebView 上，`preventDefault` 在
  // `pointerdown` 里并不足以阻止浏览器把焦点挪到按钮上——那一下之后 xterm 的 textarea
  // 失焦，软键盘立刻收起（用户报的就是这个）。挡掉 touchstart 的默认行为，兼容鼠标事件
  // 与焦点转移就都不会发生；按键本身在 `pointerdown` 上已经发过了。
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof el.addEventListener !== "function") return;
    const stop = (event: Event) => {
      if (event.cancelable) event.preventDefault();
    };
    el.addEventListener("touchstart", stop, { passive: false });
    return () => el.removeEventListener("touchstart", stop);
  }, []);

  const modKey = (modifier: KeyModifier, label: string) => (
    <KeyButton
      label={label}
      tone={modifiers[modifier] ? "mod" : undefined}
      pressed={modifiers[modifier]}
      action={() => onToggle(modifier)}
    />
  );

  const cursor = (key: CursorKey) => (
    <KeyButton
      key={key}
      label={cursorLabel(key, shift)}
      dataKey={CURSOR_GLYPH[key]}
      tone={shift ? "shift" : undefined}
      repeat
      action={() => onKey(cursorSequence(key, shift))}
    />
  );

  const symbol = (ch: string) => (
    <KeyButton
      key={ch}
      label={symbolChar(ch, shift)}
      dataKey={ch}
      tone={isShiftedSymbol(ch, shift) ? "shift" : undefined}
      action={() => onKey(symbolChar(ch, shift))}
    />
  );

  // 切页竖条只在**需要的那一侧**出现（第一页只有「›」、第二页只有「‹」），
  // 所以结构上不存在循环，也不需要手势滑动。
  const navPrev = (key: string) => (
    <KeyButton
      key={key}
      nav
      label="‹"
      hint={t("上一页按键", "Previous keys")}
      action={() => setPage(0)}
    />
  );
  const navNext = (key: string) => (
    <KeyButton key={key} nav label="›" hint={t("下一页按键", "More keys")} action={() => setPage(1)} />
  );

  return (
    <div
      ref={rootRef}
      data-terminal-keybar
      className="flex shrink-0 select-none flex-col border-t border-line bg-panel px-1.5 pb-[calc(env(safe-area-inset-bottom,0px)+6px)] pt-1.5"
      // 触屏上不要 300ms 双击缩放判定，也不要让按键被当成页面滚动的一部分。
      style={{ touchAction: "manipulation" }}
    >
      <div className={OUTER_CLS}>
        {page === 1 && navPrev("prev-row1")}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className={ROW_CLS}>
            {page === 0 ? (
              <>
                <KeyButton label="ESC" action={() => onKey(KEY_ESC)} />
                {cursor("up")}
                <KeyButton label="Tab" action={() => onKey(KEY_TAB)} />
                {modKey("ctrl", "Ctrl")}
                {modKey("alt", "Alt")}
                {modKey("shift", "Shift")}
              </>
            ) : (
              PUNCT_ROWS[0].map(symbol)
            )}
          </div>
          <div className={ROW_CLS}>
            {page === 0 ? (
              <>
                {cursor("left")}
                {cursor("down")}
                {cursor("right")}
                {SYMBOL_ROW.map(symbol)}
              </>
            ) : (
              PUNCT_ROWS[1].map(symbol)
            )}
          </div>
        </div>
        {page === 0 && navNext("next")}
      </div>
    </div>
  );
}
