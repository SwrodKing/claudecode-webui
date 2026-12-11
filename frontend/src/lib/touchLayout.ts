/**
 * 触屏布局判定：右侧栏终端要不要摆辅助键栏。
 *
 * **不能按视口宽度判**（这一步参考 sibling 项目 `terminal` 的 `useMobileLayout`）：
 * iPad 的 CSS 宽度是 768 / 834 / 1024px，全部 ≥ Tailwind 的 `md` 断点，按宽度收起来
 * 就等于「大屏触屏上再也没有 ESC / Tab / Ctrl / 方向键」。屏幕大不等于有键盘。
 *
 * 三条判据，任一成立即按触屏布局渲染：
 *
 * ① 视口窄（<768px）：桌面浏览器的小窗口 / 窄窗口也摆上，与全站 `md` 断点互补
 *    （只影响右侧栏那一块，不影响别处）；
 * ② `(hover: none) and (pointer: coarse)`：手机 / 平板 / iPad 的常规状态；
 * ③ 触屏平台的 UA + `maxTouchPoints > 0` 兜底：iPad 接上妙控键盘 / 触控板后，
 *    WebKit 与 Blink 都会把**主**指针改报成 `(pointer: fine)` + `hover: hover`，
 *    ② 随即失效。真 Mac 的 UA 同样是 `Macintosh`，但 `maxTouchPoints` 为 0；
 *    Windows / Linux 触屏笔记本的 UA 不含这些平台标识，仍判成桌面布局
 *    （有物理键盘的机器上不摆一条占高度的键栏）。
 */
import { useEffect, useState } from "react";

/** 与 Tailwind `md` 断点互补：`md` 是 `(width >= 768px)`，这里取 `(max-width: 767px)`。 */
export const TOUCH_LAYOUT_QUERY = "(max-width: 767px), (hover: none) and (pointer: coarse)";

/** 移动 / 平板平台标识（iPadOS 的 Safari UA 是 `Macintosh; Intel Mac OS X`，只能靠 maxTouchPoints 配合）。 */
const TOUCH_PLATFORM_RE = /Android|iPhone|iPad|iPod|Macintosh/i;

function isTouchPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const points = navigator.maxTouchPoints ?? 0;
  return points > 0 && TOUCH_PLATFORM_RE.test(navigator.userAgent || "");
}

/**
 * 当前是否按触屏布局渲染（每次调用实时读，不缓存——测试与旋转屏幕都要能变）。
 *
 * `matchMedia` 缺席时（jsdom / 极老内核）只看 UA 兜底，取不到就当桌面。
 */
export function isTouchLayout(): boolean {
  const coarse =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(TOUCH_LAYOUT_QUERY).matches
      : false;
  return coarse || isTouchPlatform();
}

/**
 * React 版：跨过 768px（旋转 / 缩放窗口）或输入能力变化时跟着变。
 *
 * 只在挂载时算一次是不够的：iPad 竖屏 ↔ 横屏会跨过断点，`pointer` 也会因为插拔
 * 键盘/触控板而变。UA 那条是静态的，每次重算一遍即可（幂等）。
 */
export function useTouchLayout(): boolean {
  const [touch, setTouch] = useState(isTouchLayout);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(TOUCH_LAYOUT_QUERY);
    const sync = () => setTouch(isTouchLayout());
    // 老 Safari 只有 `addListener`（`addEventListener` 在 MediaQueryList 上缺席）。
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", sync);
      return () => query.removeEventListener("change", sync);
    }
    query.addListener(sync);
    return () => query.removeListener(sync);
  }, []);
  return touch;
}
