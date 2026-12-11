import { describe, expect, it } from "vitest";
import {
  CURSOR_SEQUENCE,
  CURSOR_SEQUENCE_SHIFTED,
  KEY_ESC,
  KEY_TAB,
  NO_MODIFIERS,
  applyOneShotModifiers,
  cursorLabel,
  cursorSequence,
  isShiftedSymbol,
  symbolChar,
  type KeyModifiers,
} from "./terminalKeypad";

const mods = (patch: Partial<KeyModifiers> = {}): KeyModifiers => ({ ...NO_MODIFIERS, ...patch });

describe("方向键序列", () => {
  it("基础形态与 xterm 真实键盘一致", () => {
    expect(CURSOR_SEQUENCE).toEqual({ left: "\x1b[D", up: "\x1b[A", down: "\x1b[B", right: "\x1b[C" });
  });

  it("Shift 锁定时换成 Home / PageUp / PageDown / End", () => {
    // 软键盘上没有这四颗键，而 less / tmux / vim 全靠它们——方向键上档是触屏上
    // 唯一拿得到它们的方式，序列必须与真实键盘同形。
    expect(CURSOR_SEQUENCE_SHIFTED).toEqual({ left: "\x1b[H", up: "\x1b[5~", down: "\x1b[6~", right: "\x1b[F" });
    expect(cursorSequence("left", false)).toBe("\x1b[D");
    expect(cursorSequence("left", true)).toBe("\x1b[H");
    expect(cursorSequence("up", true)).toBe("\x1b[5~");
    expect(cursorSequence("down", true)).toBe("\x1b[6~");
    expect(cursorSequence("right", true)).toBe("\x1b[F");
  });

  it("键面在 Shift 时换成两字母缩写（键面与发出的字节一起换，不只换颜色）", () => {
    expect(cursorLabel("left", false)).toBe("←");
    expect(cursorLabel("left", true)).toBe("HM");
    expect(cursorLabel("up", true)).toBe("PU");
    expect(cursorLabel("down", true)).toBe("PD");
    expect(cursorLabel("right", true)).toBe("ED");
  });

  it("ESC / Tab 是单字节控制符", () => {
    expect(KEY_ESC).toBe("\x1b");
    expect(KEY_TAB).toBe("\t");
  });
});

describe("符号上档", () => {
  it("Shift 锁定时发上档字符，键面文字也跟着换", () => {
    expect(symbolChar("/", true)).toBe("?");
    expect(symbolChar(".", true)).toBe("<");
    expect(symbolChar("-", true)).toBe("_");
    expect(symbolChar('"', true)).toBe("'");
    expect(symbolChar("\\", true)).toBe("|");
    expect(symbolChar("`", true)).toBe("~");
    expect(symbolChar(",", true)).toBe(">");
    expect(symbolChar(";", true)).toBe(":");
    expect(symbolChar("[", true)).toBe("{");
    expect(symbolChar("]", true)).toBe("}");
    expect(symbolChar("=", true)).toBe("+");
  });

  it("没有上档形态的键原样发出（!@#$%^&* 本来就只有上档形态）", () => {
    for (const ch of ["!", "@", "#", "$", "%", "^", "&", "*", "("]) {
      expect(symbolChar(ch, true)).toBe(ch);
      expect(isShiftedSymbol(ch, true)).toBe(false);
    }
    expect(symbolChar("/", false)).toBe("/");
    expect(isShiftedSymbol("/", false)).toBe(false);
    expect(isShiftedSymbol("/", true)).toBe(true);
  });
});

describe("一次性修饰键（软键盘输入）", () => {
  it("没有修饰键时原样通过，且不算消耗", () => {
    expect(applyOneShotModifiers("ls", NO_MODIFIERS)).toEqual({ data: "ls", consumed: false });
  });

  it("Ctrl + 小写字母 → 控制符", () => {
    expect(applyOneShotModifiers("c", mods({ ctrl: true }))).toEqual({ data: "\x03", consumed: true });
    expect(applyOneShotModifiers("d", mods({ ctrl: true }))).toEqual({ data: "\x04", consumed: true });
    expect(applyOneShotModifiers("l", mods({ ctrl: true }))).toEqual({ data: "\x0c", consumed: true });
  });

  it("Ctrl + 大写字母 → 码位减 64", () => {
    expect(applyOneShotModifiers("C", mods({ ctrl: true }))).toEqual({ data: "\x03", consumed: true });
  });

  it("Ctrl + 非字母照原样发，但修饰键照样算用掉", () => {
    // 「字符变了才复位」会让 Ctrl + 空格 之后 Ctrl 永远挂着，下一个字符踩雷。
    expect(applyOneShotModifiers(" ", mods({ ctrl: true }))).toEqual({ data: " ", consumed: true });
    expect(applyOneShotModifiers("/", mods({ ctrl: true }))).toEqual({ data: "/", consumed: true });
  });

  it("Alt 走 ESC 前缀", () => {
    expect(applyOneShotModifiers("b", mods({ alt: true }))).toEqual({ data: "\x1bb", consumed: true });
    // 中文字符也是单字符：一样加前缀（xterm 的 Meta 口径）。
    expect(applyOneShotModifiers("你", mods({ alt: true }))).toEqual({ data: "\x1b你", consumed: true });
  });

  it("两个都挂着时 Ctrl 优先（Alt 不叠加）", () => {
    expect(applyOneShotModifiers("c", mods({ ctrl: true, alt: true }))).toEqual({ data: "\x03", consumed: true });
  });

  it("多字符输入（粘贴 / 组合提交）不折算，但修饰键算用掉", () => {
    expect(applyOneShotModifiers("\x1b[200~hi\x1b[201~", mods({ ctrl: true }))).toEqual({
      data: "\x1b[200~hi\x1b[201~",
      consumed: true,
    });
  });

  it("Shift 不参与折算（它由软键盘与键栏自己的上档表负责）", () => {
    expect(applyOneShotModifiers("C", mods({ shift: true }))).toEqual({ data: "C", consumed: false });
  });
});
