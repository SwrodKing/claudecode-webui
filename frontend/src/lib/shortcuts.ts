// 应用级快捷键（A 档：固定键位，不可自定义）。
//
// 为什么不做可配置：真正高频的只有下面这几个动作，其余动作的状态还卡在组件局部
// （右侧栏分栏 / 全屏、侧栏搜索、消息区滚动），要绑定就得先抬升成命令总线，
// 而那条路上每一步都碰着「侧栏只隐藏不卸载」「PTY 不能被重挂」这些硬约定。
// 换来的是约 3 倍代码量与一处新的配置迁移面，收益却只有「换个键位」。
//
// 键位选型的一条硬性约束：**不能用 `Mod+字母` / `Mod+数字` / `Mod+Shift+字母`**
// ——浏览器和宿主（飞牛桌面 iframe）把它们占掉太多（N/T/W/R/P/S/1-9…），
// 页面根本收不到。所以统一收进 `Mod+Alt+` 一族（`Mod`：macOS 是 ⌘，其余平台是 Ctrl），
// 与 DSH 在 Web 端的避让约定一致。唯一的例外是速查本身用 `Mod+/`。
//
// **表里没有「中断本轮」以外任何破坏性动作**：归档 / 关闭对话保留点两下。
import type { Locale } from "./i18n";

/** 可绑定的应用命令。顺序即速查面板里的展示顺序。 */
export type ShortcutId =
  | "help"
  | "newChat"
  | "toggleSidebar"
  | "toggleRight"
  | "focusComposer"
  | "settings"
  | "interrupt"
  | "fontUp"
  | "fontDown";

export interface ShortcutDef {
  id: ShortcutId;
  /** 物理键（`KeyboardEvent.code`）。**不用 `key`**：中文/俄文布局下它会变。 */
  code: string;
  /** 键帽上显示的字（非 macOS）。 */
  key: string;
  /** 键帽上显示的字（macOS）。 */
  keyMac: string;
  zh: string;
  en: string;
  /** 只在有活动对话且在跑时可用（「中断本轮」）。 */
  needsBusy?: boolean;
  /** 只在桌面宽度可用（`md` 以上）。移动端那两个入口是抽屉，快捷键无从谈起。 */
  desktopOnly?: boolean;
}

/**
 * 全部绑定。
 *
 * 顺序有讲究：速查在最前（它是这张表的入口），其后按使用频率排，
 * 「中断本轮」放在设置之后——它是唯一一个会打断正在跑的工作的键，
 * 摆得太靠前容易在速查面板里被顺手按到。
 */
export const SHORTCUTS: readonly ShortcutDef[] = [
  { id: "help", code: "Slash", key: "/", keyMac: "/", zh: "打开快捷键速查", en: "Open keyboard shortcuts" },
  { id: "newChat", code: "KeyN", key: "N", keyMac: "N", zh: "新建对话", en: "New conversation" },
  {
    id: "toggleSidebar",
    code: "KeyB",
    key: "B",
    keyMac: "B",
    zh: "收起或展开左侧栏",
    en: "Collapse or expand the left sidebar",
    desktopOnly: true,
  },
  {
    id: "toggleRight",
    code: "KeyS",
    key: "S",
    keyMac: "S",
    zh: "打开或收起右侧栏",
    en: "Open or close the right sidebar",
    desktopOnly: true,
  },
  { id: "focusComposer", code: "KeyE", key: "E", keyMac: "E", zh: "聚焦输入框", en: "Focus the composer" },
  { id: "settings", code: "Comma", key: ",", keyMac: ",", zh: "打开设置", en: "Open settings" },
  {
    id: "interrupt",
    code: "Period",
    key: ".",
    keyMac: ".",
    zh: "中断本轮",
    en: "Stop this turn",
    needsBusy: true,
  },
  { id: "fontUp", code: "Equal", key: "=", keyMac: "=", zh: "增大字号", en: "Increase font size" },
  { id: "fontDown", code: "Minus", key: "-", keyMac: "-", zh: "减小字号", en: "Decrease font size" },
];

const BY_CODE = new Map(SHORTCUTS.map((def) => [def.code, def]));

export type ShortcutPlatform = "macos" | "other";

/**
 * 判定接收输入的设备平台。
 *
 * 用 `navigator.platform` 再看 UA：iPad/iPhone 的 Safari 在「请求桌面网站」时
 * `platform` 会报 `MacIntel`，两者都认才不至于在一个触屏设备上显示 ⌘ 键帽。
 * 只看客户端，**不看服务端操作系统**——NAS 跑的是 Linux，用户可能在 mac 上。
 */
export function detectPlatform(
  nav: { platform?: string; userAgent?: string } | undefined = typeof navigator === "undefined" ? undefined : navigator,
): ShortcutPlatform {
  const probe = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  return /darwin|mac|iphone|ipad|ipod/i.test(probe) ? "macos" : "other";
}

/** DOM 侧上下文：只在有 `document` 时算得出来。 */
export interface ShortcutDomContext {
  /** 焦点在终端里：全部放行给 PTY。 */
  inTerminal: boolean;
  /** 有对话框 / 菜单 / 补全候选挡在前面。 */
  blocked: boolean;
  /** 桌面宽度（Tailwind `md`）。 */
  desktop: boolean;
}

/** 解析一次按键所需的全部上下文。 */
export interface ShortcutContext extends ShortcutDomContext {
  /** 速查面板此刻是否开着（它自己也算 `blocked`，否则 `Mod+/` 关不掉它）。 */
  helpOpen: boolean;
  /** 当前对话是否正在跑（「中断本轮」的前提）。 */
  busy: boolean;
}

/** 决定「现在有哪些键该响」的 DOM 事实。纯读取，不改任何状态。 */
export function shortcutDomContext(target: Element | null): ShortcutDomContext {
  const doc = target?.ownerDocument ?? (typeof document === "undefined" ? undefined : document);
  const inTerminal = Boolean(target && typeof target.closest === "function" && target.closest(".ccweb-term"));
  if (!doc) return { inTerminal, blocked: false, desktop: false };
  // 浮层判定用 role 而不是某个 class：`Dialog` / `Menu` / `Select` / `UsageStats`
  // 与输入框的补全候选全都带 role，一处规则覆盖全部，也不用为了它去改 `Dialog`
  // 导出一个「栈非空吗」。**补全菜单必须算在内**：`@` / `/` 候选开着时按
  // `Mod+Alt+N`，用户想要的是关掉候选，不是把对话切走。
  const blocked = doc.querySelector('[role="dialog"], [role="menu"], [role="listbox"]') !== null;
  const desktop = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(min-width: 768px)").matches
    : true;
  return { inTerminal, blocked, desktop };
}

/** 一次 keydown 里与判定有关的那几个字段（测试里手搓事件用得上）。 */
export interface ShortcutEventLike {
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing?: boolean;
  getModifierState?: (key: string) => boolean;
}

/**
 * 把一次 keydown 解析成命令 id；不匹配返回 `null`。
 *
 * 拒绝的几类，每一条都是踩过或必然踩到的：
 * - `repeat`：按住不放会连发，建对话 / 改字号都会被打成一串请求；
 * - `isComposing` + `AltGraph`：输入法组合与 Windows/欧洲布局的 AltGr——
 *   **在 Windows 上 AltGr 就是 Ctrl+Alt**，正是我们这一族键位，不挡的话
 *   波兰语布局下 AltGr+N 会一边输入 `ń` 一边被我们抢走；
 * - 焦点在终端里：`.xterm` 拿所有键，`Mod+Alt+` 在 shell 里常被当转义前缀；
 * - 有浮层挡着：除了「速查自己开着时的 `Mod+/`」（否则再按一次关不掉它）。
 */
export function resolveShortcut(
  event: ShortcutEventLike,
  ctx: ShortcutContext,
  platform: ShortcutPlatform = "macos",
): ShortcutId | null {
  if (event.repeat) return null;
  if (event.isComposing) return null;
  if (event.getModifierState?.("AltGraph")) return null;
  // 平台无关的「另一种 Mod」也必须没按下：`⌘⌃⌥N` 与 `Ctrl+Meta+Alt+N`
  // 不是我们声明的组合，认了就会出现一个速查表里查不到的触发方式。
  const mod = platform === "macos" ? event.metaKey : event.ctrlKey;
  const foreignMod = platform === "macos" ? event.ctrlKey : event.metaKey;
  if (!mod || !event.altKey || event.shiftKey || foreignMod) return null;
  if (ctx.inTerminal) return null;
  if (ctx.blocked && !(ctx.helpOpen && event.code === "Slash")) return null;

  const def = BY_CODE.get(event.code);
  if (!def) return null;
  if (def.needsBusy && !ctx.busy) return null;
  if (def.desktopOnly && !ctx.desktop) return null;
  return def.id;
}

/** 一枚键帽的文案：macOS 用符号，其余平台用词组。 */
export function shortcutKeys(def: ShortcutDef, platform: ShortcutPlatform): string[] {
  return platform === "macos" ? ["⌘", "⌥", def.keyMac] : ["Ctrl", "Alt", def.key];
}

/** 某个命令当前该显示成什么键；用在设置页那颗按钮的悬停说明上。 */
export function keysOf(id: ShortcutId, platform: ShortcutPlatform): string[] {
  const def = SHORTCUTS.find((row) => row.id === id);
  return def ? shortcutKeys(def, platform) : [];
}

/** 命令名的本地化文案。 */
export function shortcutLabel(def: ShortcutDef, locale: Locale | string | undefined): string {
  return locale === "en" ? def.en : def.zh;
}

/**
 * 把键帽拼成一行可读文本（悬停提示 / `aria-keyshortcuts` 用）。
 *
 * `aria-keyshortcuts` 要的是 W3C 写法（不接受 `Control+Alt+KeyN`，得是
 * `Control+Alt+n`），这里用 `+` 连接、修饰键用全名、主键用小写单字符，
 * 两种用途都能吃。
 */
export function keyboardHint(keys: readonly string[]): string {
  return keys.join("+");
}
