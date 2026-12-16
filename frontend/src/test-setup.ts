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
 * 语法高亮在测试里**默认关掉**（`highlightLines` 直接返回 `undefined`，组件渲染纯文本）。
 *
 * 为什么不关就会偶发：shiki 是懒加载的（`highlightLines` 首次调用时发起 `import()`），
 * 引擎到位后 `useSyncExternalStore` 触发重渲染，代码被拆成一堆 `<span>` token。若 chunk
 * 恰好在某条纯文本断言（`getByText("ls -la")`）之前/之中完成，整棵子树换掉、断言翻红；
 * 全量跑与单文件跑的 chunk 到位时机还不一样。
 *
 * 需要测高亮本身的用例（`highlight.test.tsx`、`ToolCardHost` 的「命令名被分词着色」、
 * `PermissionPanel` 的「命令带语法着色」）把开关关掉并 `await loadHighlighter()`。
 * 与 `__ccwebNoScrollEnd` 同一条模式：真实浏览器里可信，测试里必须走确定性的那条路。
 */
(globalThis as { __ccwebNoHighlight?: boolean }).__ccwebNoHighlight = true;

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
