// 「对话里的链接怎么打开」偏好：右侧栏的浏览器标签，还是系统浏览器。
//
// 为什么要有这一条：默认走右侧栏的「浏览器」标签（对话不离开当前页面，手机上也
// 不会被丢去系统浏览器再找回对话）。但那条路有几个已知限制——站点拒绝被嵌入时是
// 空白页、跨域下地址栏跟不上重定向、登录态页面在 iframe 里用不了。有人就是想
// 「点链接＝开系统浏览器」，所以给一档开关，默认仍是我们推荐的那条。
//
// 只存本机（和主题、过程展示、繁忙时的发送行为同一类偏好）：这是点链接的手感，
// 不进 `settings.json`，换台设备各调各的。
import { useSyncExternalStore } from "react";

const KEY = "ccweb-link-open";

/** `tab` = 右侧栏的浏览器标签（默认）；`browser` = 浏览器新标签页（改造之前的行为）。 */
export type LinkOpenTarget = "tab" | "browser";

/**
 * 两档的顺序就是下拉菜单里的顺序（默认档在前）。
 *
 * 用切片而不是枚举：`GeneralSettings` 要按它渲染下拉项，多一档时只改这里。
 */
export const LINK_TARGETS = ["tab", "browser"] as const satisfies readonly LinkOpenTarget[];

export const DEFAULT_LINK_OPEN: LinkOpenTarget = "tab";

/** localStorage 是不可信输入：不认识的值一律折回默认档。 */
export function parseLinkOpen(raw: string | null | undefined): LinkOpenTarget {
  return raw === "browser" || raw === "tab" ? raw : DEFAULT_LINK_OPEN;
}

/** 这条链接要不要交给右侧栏的浏览器标签（纯函数，方便在测试里钉住规则）。 */
export function opensInBrowserTab(target: LinkOpenTarget): boolean {
  return target === "tab";
}

let cached: LinkOpenTarget | null = null;
const listeners = new Set<() => void>();
// 跨标签页同步用**一份**模块级监听：每个订阅者各造一个 onStorage 并在自己的卸载里
// removeEventListener 会让「先挂的卸载了、后挂的还活着」时移除错函数、首个监听永久残留。
let storageBound = false;
function onStorage(event: StorageEvent) {
  if (event.key !== KEY) return;
  cached = null; // 让下一次读取重新解析盘上的值
  for (const fn of [...listeners]) fn();
}
function bindStorage() {
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  window.addEventListener("storage", onStorage);
}
function unbindStorage() {
  if (!storageBound || typeof window === "undefined" || listeners.size > 0) return;
  storageBound = false;
  window.removeEventListener("storage", onStorage);
}

export function linkOpen(): LinkOpenTarget {
  if (cached !== null) return cached;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    raw = null; // 隐私模式 / 配额异常：当没设置过
  }
  cached = parseLinkOpen(raw);
  return cached;
}

export function setLinkOpen(next: LinkOpenTarget): void {
  const value = parseLinkOpen(next);
  cached = value;
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // 写不进去只影响「下次打开」，当前会话照常生效
  }
  for (const fn of listeners) fn();
}

export function subscribeLinkOpen(fn: () => void): () => void {
  listeners.add(fn);
  bindStorage();
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) unbindStorage();
  };
}

export function useLinkOpen(): LinkOpenTarget {
  return useSyncExternalStore(subscribeLinkOpen, linkOpen, linkOpen);
}

/** 仅测试用：清掉模块缓存（`localStorage.clear()` 之后必须调它才读得到新值）。 */
export function resetLinkOpenCache(): void {
  cached = null;
}
