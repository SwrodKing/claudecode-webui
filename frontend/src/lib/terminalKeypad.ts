/**
 * 触屏辅助键栏的键码与修饰键折算（纯函数 + 常量，组件只负责渲染）。
 *
 * 参考 sibling 项目 `terminal`（`frontend/src/components/KeypadBar.vue`）的两页键栏，
 * 按右侧栏的宽度收成同一套口径。要搬过来的不是样式，而是下面这几条结论：
 *
 * 1. **键面文字与发出的字节必须始终一致**。Shift 锁定时符号键发的是上档字符
 *    （`.` → `<`），键面也换成上档字符并变色；只改颜色或只改文字都会让人按错。
 * 2. **方向键的 Shift 形态跟真实键盘一致**：←→ Home/End，↑↓ PageUp/PageDown
 *    （`CSI H` / `CSI F` / `CSI 5~` / `CSI 6~`）。键面放不下长单词，显示两字母缩写。
 * 3. **Ctrl / Alt 是「一次性」修饰键，Shift 是「上档锁定」**：Ctrl、Alt 在发出
 *    下一个字符后复位；Shift 一直有效到再点一次（软键盘自己的 Shift 另算，不经过这里）。
 * 4. **Ctrl 只折算字母**：`c` → `\x03`（码位减 96），`C` → `\x01`（减 64）；其它
 *    字符原样发出，但修饰键照样算用掉了——否则它会悄悄留在那儿，等下一个字符踩雷。
 *
 * 字节口径与 xterm 真实键盘完全一致（`\x1b[D` 这类），所以这里不需要知道前端怎么
 * 发：组件统一走 `term.input()`，与终端自己的输入同一条路。
 */

/** 一次性修饰键（发一个字符就复位）与上档锁定键。 */
export type KeyModifier = "ctrl" | "alt" | "shift";

export interface KeyModifiers {
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

export const NO_MODIFIERS: KeyModifiers = { ctrl: false, alt: false, shift: false };

/** 方向键的基础字形（同时是脚本/测试的定位依据，上档后字会变）。 */
export type CursorKey = "left" | "up" | "down" | "right";

export const CURSOR_GLYPH: Record<CursorKey, string> = { left: "←", up: "↑", down: "↓", right: "→" };

/** 方向键：与 xterm 真实键盘同一组序列。 */
export const CURSOR_SEQUENCE: Record<CursorKey, string> = {
  left: "\x1b[D",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
};

/**
 * Shift 锁定时的方向键：←→ Home/End、↑↓ PageUp/PageDown。
 *
 * 不是「顺手换个键」：手机软键盘上没有 Home/End/PageUp/PageDown，而在 `less` /
 * `tmux` / `vim` 里翻页与跳首尾全靠它们——方向键上档是触屏上唯一拿得到这四颗键的路。
 */
export const CURSOR_SEQUENCE_SHIFTED: Record<CursorKey, string> = {
  left: "\x1b[H", // Home
  up: "\x1b[5~", // PageUp
  down: "\x1b[6~", // PageDown
  right: "\x1b[F", // End
};

/** 上档方向键的键面缩写（HM / PU / PD / ED），窄栏也放得下。 */
export const CURSOR_LABEL_SHIFTED: Record<CursorKey, string> = {
  left: "HM",
  up: "PU",
  down: "PD",
  right: "ED",
};

export const KEY_ESC = "\x1b";
export const KEY_TAB = "\t";

/** 第一页第二行符号，顺序即显示顺序（`.` 在 `"` 右侧，与参考项目一致）。 */
export const SYMBOL_ROW: readonly string[] = ["/", "-", "=", '"', "."];

/** 第二页：常见标点，每行 8 个。 */
export const PUNCT_ROWS: readonly (readonly string[])[] = [
  ["!", "@", "#", "$", "%", "^", "&", "*"],
  [",", ";", "[", "]", "\\", "`", "(", ")"],
];

/**
 * Shift 上档映射（键面文字与发出的字符一起换）。
 *
 * `!@#$%^&*` 本来就只有上档形态（没有对应的下档键），所以不在表里——它们不参与上档、
 * 也不变色。反引号在表里（`` ` `` → `~`）：它在第二页第二行。
 */
export const SHIFT_MAP: Record<string, string> = {
  ".": "<",
  ",": ">",
  "/": "?",
  ";": ":",
  '"': "'",
  "[": "{",
  "]": "}",
  "\\": "|",
  "-": "_",
  "=": "+",
  "`": "~",
};

export function cursorSequence(key: CursorKey, shift: boolean): string {
  return shift ? CURSOR_SEQUENCE_SHIFTED[key] : CURSOR_SEQUENCE[key];
}

export function cursorLabel(key: CursorKey, shift: boolean): string {
  return shift ? CURSOR_LABEL_SHIFTED[key] : CURSOR_GLYPH[key];
}

/** 符号/标点键要发的字符：上档锁定且有上档形态时换上档字符。 */
export function symbolChar(ch: string, shift: boolean): string {
  return shift ? (SHIFT_MAP[ch] ?? ch) : ch;
}

/** 这颗键现在是否处于「已上档」状态（组件据此变色）。 */
export function isShiftedSymbol(ch: string, shift: boolean): boolean {
  return shift && SHIFT_MAP[ch] !== undefined;
}

/**
 * 软键盘（或键栏本身）送来的输入 + 一次性修饰键 → 真正要发给 PTY 的字节。
 *
 * `consumed` 表示这一拍有没有把 Ctrl / Alt 用掉：无论字符有没有被改写，只要修饰键
 * 挂着就算用掉。调用方拿它决定是否复位——**别改成「字符变了才复位」**，那样
 * Ctrl + 空格之类会留下一个永远挂着的 Ctrl。
 */
export function applyOneShotModifiers(
  data: string,
  modifiers: KeyModifiers,
): { data: string; consumed: boolean } {
  const consumed = modifiers.ctrl || modifiers.alt;
  if (!consumed || data.length !== 1) return { data, consumed };

  if (modifiers.ctrl) {
    const code = data.charCodeAt(0);
    if (code >= 97 && code <= 122) return { data: String.fromCharCode(code - 96), consumed };
    if (code >= 65 && code <= 90) return { data: String.fromCharCode(code - 64), consumed };
    return { data, consumed };
  }
  // Alt：ESC 前缀（与 xterm 的 Meta 口径一致）。
  return { data: `\x1b${data}`, consumed };
}
