import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import {
  SHORTCUTS,
  detectPlatform,
  keyboardHint,
  keysOf,
  resolveShortcut,
  shortcutDomContext,
  shortcutKeys,
  shortcutLabel,
  type ShortcutContext,
  type ShortcutEventLike,
} from "./shortcuts";

/** 一次「⌘⌥ + 某键」的 keydown；默认就是没被任何局部处理拦下的干净状态。 */
function ev(code: string, overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return { code, ctrlKey: false, metaKey: true, altKey: true, shiftKey: false, repeat: false, ...overrides };
}

/** 一次 Ctrl+Alt+按键（Windows / Linux 的对应写法）。 */
function ctrlEv(code: string, overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return { code, ctrlKey: true, metaKey: false, altKey: true, shiftKey: false, repeat: false, ...overrides };
}

function ctx(overrides: Partial<ShortcutContext> = {}): ShortcutContext {
  return { inTerminal: false, blocked: false, desktop: true, helpOpen: false, busy: false, ...overrides };
}

describe("resolveShortcut 命中", () => {
  it("每个登记的命令都能在自己的键位与平台上命中", () => {
    for (const def of SHORTCUTS) {
      expect(resolveShortcut(ev(def.code), ctx({ busy: true }), "macos")).toBe(def.id);
      expect(resolveShortcut(ctrlEv(def.code), ctx({ busy: true }), "other")).toBe(def.id);
    }
  });

  // 「中断本轮」只在跑着的时候成立：空闲时按下去什么都不该发生，
  // 而不是给一个「本轮已结束」的提示——那颗键不是在那种情况下被按的。
  it("中断本轮需要这一轮真的在跑", () => {
    expect(resolveShortcut(ev("Period"), ctx({ busy: false }), "macos")).toBeNull();
    expect(resolveShortcut(ev("Period"), ctx({ busy: true }), "macos")).toBe("interrupt");
  });

  // 移动端两个侧栏是抽屉 / 全屏浮层，没有「折叠」这个形态可言。
  it("侧栏那两条只在桌面宽度成立", () => {
    expect(resolveShortcut(ev("KeyB"), ctx({ desktop: false }), "macos")).toBeNull();
    expect(resolveShortcut(ev("KeyS"), ctx({ desktop: false }), "macos")).toBeNull();
    expect(resolveShortcut(ev("KeyB"), ctx(), "macos")).toBe("toggleSidebar");
    expect(resolveShortcut(ev("KeyS"), ctx(), "macos")).toBe("toggleRight");
  });

  it("聚焦输入框与新建对话在窄屏同样可用", () => {
    expect(resolveShortcut(ev("KeyE"), ctx({ desktop: false }), "macos")).toBe("focusComposer");
    expect(resolveShortcut(ev("KeyN"), ctx({ desktop: false }), "macos")).toBe("newChat");
  });
});

describe("resolveShortcut 拒绝", () => {
  it("缺一个修饰键就不算", () => {
    expect(resolveShortcut(ev("KeyN", { altKey: false }), ctx(), "macos")).toBeNull();
    expect(resolveShortcut(ev("KeyN", { metaKey: false }), ctx(), "macos")).toBeNull();
    expect(resolveShortcut(ev("KeyN", { shiftKey: true }), ctx(), "macos")).toBeNull();
  });

  // 平台认错方向会造出一个「速查表里查不到」的触发方式：
  // mac 上按 ⌃⌥N、其他平台上按 ⌘⌥N 都不该被当成同一个命令。
  it("另一个平台的 Mod 按下时不算", () => {
    expect(resolveShortcut(ev("KeyN", { ctrlKey: true }), ctx(), "macos")).toBeNull();
    expect(resolveShortcut(ctrlEv("KeyN", { metaKey: true }), ctx(), "other")).toBeNull();
  });

  it("没登记的键返回 null", () => {
    expect(resolveShortcut(ev("KeyZ"), ctx(), "macos")).toBeNull();
    expect(resolveShortcut(ev("Digit1"), ctx(), "macos")).toBeNull();
  });

  // 按住不放连发：建对话 / 改字号都会被打成一串请求。
  it("按住重复（repeat）不触发", () => {
    expect(resolveShortcut(ev("KeyN", { repeat: true }), ctx(), "macos")).toBeNull();
  });

  // 中文输入法按 Shift 选字时 `isComposing` 为真；此时 Mod+Alt 组合不该被吃掉。
  it("输入法组合期不触发", () => {
    expect(resolveShortcut(ev("KeyN", { isComposing: true }), ctx(), "macos")).toBeNull();
  });

  // Windows 上 AltGr 就是 Ctrl+Alt，正是这一族键位；欧洲布局不挡就是「一边输入
  // 带音标字母、一边被抢走」。
  it("AltGraph（AltGr）不触发", () => {
    const withAltGraph = ev("KeyN", { getModifierState: (key: string) => key === "AltGraph" });
    expect(resolveShortcut(withAltGraph, ctx(), "macos")).toBeNull();
  });

  // 终端里 `.xterm` 收所有键，`Mod+Alt+` 在 shell 里常被当成转义前缀。
  it("焦点在终端里一律放行给 PTY", () => {
    expect(resolveShortcut(ev("KeyN"), ctx({ inTerminal: true }), "macos")).toBeNull();
  });

  it("有浮层挡着时不触发", () => {
    expect(resolveShortcut(ev("KeyN"), ctx({ blocked: true }), "macos")).toBeNull();
    expect(resolveShortcut(ev("KeyE"), ctx({ blocked: true }), "macos")).toBeNull();
  });

  // 速查面板自己就是一个浮层：不认这一个例外，再按一次 `Mod+/` 关不掉它。
  it("速查开着时只有 Mod+/ 仍然生效（用它自己关掉）", () => {
    expect(resolveShortcut(ev("Slash"), ctx({ blocked: true, helpOpen: true }), "macos")).toBe("help");
    expect(resolveShortcut(ev("KeyN"), ctx({ blocked: true, helpOpen: true }), "macos")).toBeNull();
  });
});

describe("shortcutDomContext", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    cleanup();
  });

  it("焦点在终端里（`.ccweb-term` 内）时标记出来", () => {
    const term = document.createElement("div");
    term.className = "ccweb-term";
    const inner = document.createElement("textarea");
    term.appendChild(inner);
    document.body.appendChild(term);
    expect(shortcutDomContext(inner).inTerminal).toBe(true);
    expect(shortcutDomContext(document.body).inTerminal).toBe(false);
  });

  // 浮层判定按 role 走：`Dialog` / `Menu` / `Select` / `UsageStats` 与两个补全
  // 候选全都带 role，一处规则覆盖全部。断掉任何一个都会让「弹窗开着时按
  // Mod+Alt+N 在背后新建对话」重新可复现。
  it("任意一种浮层都算挡住", () => {
    for (const role of ["dialog", "menu", "listbox"]) {
      document.body.innerHTML = "";
      expect(shortcutDomContext(document.body).blocked).toBe(false);
      const node = document.createElement("div");
      node.setAttribute("role", role);
      document.body.appendChild(node);
      expect(shortcutDomContext(document.body).blocked).toBe(true);
    }
  });

  it("没有目标元素时也不炸（事件目标可能是 window）", () => {
    expect(() => shortcutDomContext(null)).not.toThrow();
  });
});

describe("detectPlatform", () => {  it("认 mac 与 iPad（桌面网站模式下 platform 报 MacIntel）", () => {
    expect(detectPlatform({ platform: "MacIntel", userAgent: "Macintosh" })).toBe("macos");
    expect(detectPlatform({ platform: "MacIntel", userAgent: "(iPad; CPU OS 17_0 like Mac OS X)" })).toBe("macos");
    expect(detectPlatform({ platform: "iPhone", userAgent: "" })).toBe("macos");
  });

  it("其余一律按非 mac 处理（用 Ctrl 那一套键帽）", () => {
    expect(detectPlatform({ platform: "Win32", userAgent: "Windows NT 10.0" })).toBe("other");
    expect(detectPlatform({ platform: "Linux x86_64", userAgent: "X11; Linux" })).toBe("other");
    expect(detectPlatform(undefined)).toBe("other");
  });
});

describe("键帽文案", () => {
  const newChat = SHORTCUTS.find((def) => def.id === "newChat")!;

  it("macOS 用符号，其余平台用词组", () => {
    expect(shortcutKeys(newChat, "macos")).toEqual(["⌘", "⌥", "N"]);
    expect(shortcutKeys(newChat, "other")).toEqual(["Ctrl", "Alt", "N"]);
  });

  // 设置页那颗按钮的悬停说明按这条取，[code](lib/shortcuts.ts) 里没有对应项时给空数组。
  it("keysOf 按 id 取，未知 id 给空", () => {
    expect(keysOf("help", "macos")).toEqual(["⌘", "⌥", "/"]);
    expect(keysOf("nope" as never, "macos")).toEqual([]);
  });

  it("标签跟随界面语言", () => {
    expect(shortcutLabel(newChat, "zh")).toBe("新建对话");
    expect(shortcutLabel(newChat, "en")).toBe("New conversation");
  });

  // `aria-keyshortcuts` 与悬停提示共用这一份拼接；逗号那个键要原样出现，
  // 不能被拆成两个修饰键之外的东西。
  it("keyboardHint 用 + 连接", () => {
    expect(keyboardHint(["⌘", "⌥", "N"])).toBe("⌘+⌥+N");
    const settings = SHORTCUTS.find((def) => def.id === "settings")!;
    expect(keyboardHint(shortcutKeys(settings, "other"))).toBe("Ctrl+Alt+,");
  });
});

