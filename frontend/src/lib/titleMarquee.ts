/**
 * 侧栏标题的「悬停滚到尾部」。
 *
 * 为什么要有：标题来自首条用户消息（`conversationTitle` 截到 48 字），而行是单行
 * `truncate`，实际只放得下二十来个字。可是**能区分两条对话的信息常在尾部**——
 * 分叉追加的编号 `（1）`、一句话问题最后限定条件的那半句。DSH 的做法是悬停这一行
 * 时把标题滚到尾部（`Rows.tsx` 的 `useTitleMarquee`），这里取同一思路。
 *
 * **速度必须与标题长短无关**（用户明确要求「不要因为标题长短变速度」）：所以时长
 * 严格按 `距离 / 速度` 算，**不设时长上限**。设上限等于把长标题快进——同样是匀速，
 * 眼睛感受到的却是「有的一闪而过、有的慢悠悠」。宁可让最长的标题多滚几秒，
 * 也不要两种速度并存。
 *
 * 也不能用 CSS 的 `scroll-behavior: smooth`：它的时长由浏览器定（实测固定在
 * 300～500ms，与距离无关），短标题慢、长标题飞快，正好是和这里相反的毛病。
 */

/**
 * 溢出小于这个值就不滚。
 *
 * 只差几个像素时滚动看起来不是「露出尾部」，而是这一行在抖一下（DSH 用同一个
 * 阈值 8px，见其 `MIN_TITLE_REVEAL_PX`）。
 */
export const MIN_TITLE_REVEAL_PX = 8;

/**
 * 滚动速度：像素 / 毫秒（70px/s）。
 *
 * **这是唯一的速度参数**，调它就是调所有标题的快慢（不区分长短）。
 * 与 DSH 的 `TITLE_MARQUEE_PX_PER_MS` 同一思路（它取 30px/s，慢到逐字可读）。
 */
export const TITLE_SCROLL_PX_PER_MS = 0.07;

/**
 * 该滚到哪个偏移；不值得滚时返回 0。
 *
 * @param scrollWidth 标题的完整宽度（含被剪掉的部分）
 * @param clientWidth 标题实际占的宽度
 */
export function revealOffset(scrollWidth: number, clientWidth: number): number {
  const range = scrollWidth - clientWidth;
  // NaN / 负数都可能出现（元素还没布局、或者字体还没加载完），一律当成「不用滚」，
  // 否则会赋一个非法 scrollLeft 把整行推出可视区。
  if (!Number.isFinite(range) || range <= MIN_TITLE_REVEAL_PX) return 0;
  return range;
}

/**
 * 滚完这段距离要多久（毫秒）；不值得滚时返回 0。
 *
 * **严格按「距离 ÷ 速度」算，不封顶**，见文件头那条：封顶就等于让长标题变速。
 */
export function revealDuration(range: number): number {
  if (!Number.isFinite(range) || range <= 0) return 0;
  return range / TITLE_SCROLL_PX_PER_MS;
}

/**
 * 挂在元素上的「正在滚」标记。
 *
 * 存 rAF 句柄是为了在指针离开、或行被重渲染时能取消：不取消的话，一条还在爬的
 * 标题会在归零之后继续被推回尾部，表现为「鼠标走了标题自己又跑过去」。
 */
const running = new WeakMap<HTMLElement, number>();

/** 取消这个标题上正在进行的滚动。 */
export function cancelTitleScroll(el: HTMLElement): void {
  const handle = running.get(el);
  if (handle !== undefined) {
    cancelAnimationFrame(handle);
    running.delete(el);
  }
}

/**
 * 从当前位置匀速滚到 `range`（标题的尾部），到达后停住。
 *
 * 用 rAF 逐帧推进而不是 `scrollTo({ behavior: "smooth" })`：后者的时长由浏览器定，
 * 与距离无关——短标题慢吞吞、长标题一闪而过，两种速度并存（用户报过「滚太快了」）。
 * 这里速度恒定，见 `TITLE_SCROLL_PX_PER_MS`。
 * `prefers-reduced-motion` 下直接跳到尾部——要的是「能读到」，不是动画。
 *
 * @param el 标题元素（`overflow: hidden`，`white-space: nowrap`）
 * @param range 最长滚动偏移（`revealOffset` 的返回值）
 */
export function startTitleScroll(el: HTMLElement, range: number): void {
  cancelTitleScroll(el);
  const reduced = typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) {
    el.scrollLeft = range;
    return;
  }
  const from = el.scrollLeft;
  const distance = range - from;
  if (distance === 0) return;
  // 时长按**还要走多远**算，不是按整段距离：上一次没滚完就被重新触发时，
  // 用整段距离计时会让剩下的那一截突然变慢。
  const duration = revealDuration(Math.abs(distance));
  if (duration <= 0) {
    el.scrollLeft = range;
    return;
  }
  const started = performance.now();
  const step = (now: number): void => {
    const progress = Math.min(1, (now - started) / duration);
    el.scrollLeft = from + distance * progress;
    if (progress < 1) running.set(el, requestAnimationFrame(step));
    else running.delete(el);
  };
  running.set(el, requestAnimationFrame(step));
}
