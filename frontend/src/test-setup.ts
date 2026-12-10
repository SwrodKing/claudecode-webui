import "@testing-library/jest-dom/vitest";

/**
 * jsdom **声称**支持 `scrollend`（`'onscrollend' in window` 为 true），却从不派发它。
 *
 * 不关掉的话，`MessageList` 会以为可以用原生事件收尾、于是不再设置 150ms 定时器，
 * 而 `scrollend` 又永远不会来——「滚动停手后刷新锚点」这条路径在测试里就彻底断了
 * （表现为「收起一段内容后读者位置没被钉住」的用例失败）。
 *
 * 真实浏览器里这个属性是可信的；测试里必须走「不支持」那条退化路径。
 * 需要测原生 `scrollend` 的用例自己 `delete` 这个开关、再手动派发事件。
 */
(globalThis as { __ccwebNoScrollEnd?: boolean }).__ccwebNoScrollEnd = true;

/**
 * jsdom 的 `Range` 没有 `getBoundingClientRect` / `getClientRects`，而 Lexical 在
 * 同步 DOM 选区时会调它们（`getCaretRect` → `range.getBoundingClientRect()`）。
 *
 * 不补的话，任何一次「设置选区」的编辑器更新都会抛
 * `range.getBoundingClientRect is not a function`，表现为 `@` 补全那批用例整片失败。
 * 真实浏览器里这两个方法一定存在，所以这是**测试环境**的补齐，不是产品代码的兜底。
 *
 * 返回全 0 的矩形：测试不关心浮层落在哪，只关心不抛错、选区本身生效。
 */
if (typeof Range !== "undefined" && !Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () => ({
    x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0,
    toJSON: () => ({}),
  }) as DOMRect;
}
if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}
