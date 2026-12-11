/**
 * 输入法（中文）补发 + 组合期键盘守卫。
 *
 * ## 为什么需要「补发」
 *
 * xterm 6 的 `CompositionHelper` 在 `compositionend` 之后用 `setTimeout(0)` 读
 * `<textarea>.value.substring(start)` 当作提交文本。部分输入法在提交那一拍已经把 textarea
 * 的内容删掉 / 换掉了（iOS 第三方键盘、部分 Android WebView 上的 GBoard，参考项目
 * `terminal` 的 `installImeFallback` 也是为这件事写的），于是 xterm 读到空串——
 * **中文一个字节都发不出去**，而英文/数字走 `keydown` / `keypress` 另一条路，完全正常。
 * 用户看到的就是「终端不支持输入中文」。
 *
 * **这不是 unicode11 addon 能解决的事**：那个 addon 换的是**字符宽度表**（实测默认
 * Unicode 6 与它相比，`中` 都是 2 格、`A` 都是 1 格，只有 `😀` 从 1 格变 2 格），
 * 与输入通道无关。宽度表我们已经加载（见 `TerminalView`），但中文的收发要靠这里。
 *
 * ## 做法
 *
 * `compositionend` 时记下权威提交文本，等一个补发窗口让 xterm 自己的投递落地；若这段
 * 文本没出现在「窗口内已发出的内容」里，就补发一次。
 *
 * ### 四条边界，改之前先读
 *
 * 1. **提交文本优先 `compositionend.data`**：桌面端某些输入法最后一次 `compositionupdate`
 *    带的是拼音预编辑串（`jiayou`），拿它去补发就会在正确的中文后面多出一串拼音。
 *    只有 `compositionend.data` 为空串时才退回候选文本（iOS 第三方键盘上它常为空）。
 * 2. **判重必须按「窗口内已发内容的拼接」比对**，不能逐条 `includes`：桌面端 xterm 的
 *    keypress 路线可能逐字投递（`加`、`油` 两条），逐条比对会判成「没发过」→ 整段再发
 *    一次 → 重复。
 * 3. **补发窗口必须晚于 xterm 的 `setTimeout(0)`**（取 50ms：足够它落地，又短到无感）。
 * 4. 这个模块**不管** xterm「同一次提交投递两遍」的另一个缺陷（桌面端会看到
 *    `加油加油`）——那是反向问题，去重窗口会误伤连打，需要单独的口径。
 *
 * ## 为什么还需要「组合期键盘守卫」
 *
 * iOS 第三方键盘输入「、」「。」这类标点时，会发一个非 229 的 `keydown`（替代码如 `\`）。
 * xterm 的 `CompositionHelper` 看到它就 `_finalizeComposition(false)` 结束组合，再由
 * `_keyDown` 把**原始键码**当普通键发出去——PTY 收到 `\` 而不是「、」，组合态也被破坏
 * （原生键盘没有这个问题）。组合文本仍会经 `compositionend` 正常提交，所以组合期间让
 * xterm 忽略物理键盘事件即可（microsoft/vscode#320525 与参考项目同一结论）。
 */

/** 补发窗口：必须晚于 xterm 的 `setTimeout(0)`，又不能让人感到延迟。 */
export const IME_FLUSH_DELAY_MS = 50;

/** 补发所需的窗口状态，由调用方（`TerminalView`）提供。 */
export interface ImeFallbackSession {
  /** 把补发的文本交给终端（与终端自己的输入同一条路）。 */
  send: (text: string) => void;
  /** 当前「已发出去的条数」，作为窗口起点。 */
  mark: () => number;
  /** 从 `mark` 之后发出的内容的**拼接**（判重靠它，理由见文件头第 2 条）。 */
  sentSince: (mark: number) => string;
}

/**
 * 在 xterm 的隐藏 textarea 上接管组合事件，缺的文本补发出去。
 *
 * @param schedule 注入定时器只为测试可控；生产走 `setTimeout`。
 * @returns 卸载函数（`TerminalView` 的 effect 清理里必须调用）。
 */
export function attachTerminalIme(
  textarea: HTMLTextAreaElement,
  session: ImeFallbackSession,
  schedule: (run: () => void, delayMs: number) => void = (run, delayMs) => {
    window.setTimeout(run, delayMs);
  },
): () => void {
  /** 最近一次 `compositionupdate` 的候选文本（iOS 提交后唯一可靠的来源）。 */
  let candidate = "";

  const onStart = () => {
    candidate = "";
  };

  const onUpdate = (event: CompositionEvent) => {
    if (event.data) candidate = event.data;
  };

  const onEnd = (event: CompositionEvent) => {
    const endData = event.data || "";
    const text = endData || candidate;
    // 两者不一致时都要拿来判重：xterm 发出去的可能是其中任何一个。
    const candidates = endData && candidate && endData !== candidate ? [endData, candidate] : [text];
    candidate = "";
    if (!text) return;

    const mark = session.mark();
    schedule(() => {
      const delivered = session.sentSince(mark);
      if (candidates.some((item) => delivered.includes(item))) return; // xterm 已发出
      session.send(text);
    }, IME_FLUSH_DELAY_MS);
  };

  textarea.addEventListener("compositionstart", onStart, true);
  textarea.addEventListener("compositionupdate", onUpdate, true);
  textarea.addEventListener("compositionend", onEnd, true);
  return () => {
    textarea.removeEventListener("compositionstart", onStart, true);
    textarea.removeEventListener("compositionupdate", onUpdate, true);
    textarea.removeEventListener("compositionend", onEnd, true);
  };
}

/** 组合期间（含 `isComposing` 兜底）要拦掉的键盘事件类型。 */
export function isCompositionKeyEvent(composing: boolean, event: KeyboardEvent): boolean {
  if (event.type !== "keydown" && event.type !== "keyup" && event.type !== "keypress") return false;
  return composing || event.isComposing;
}

/** `installCompositionKeyGuard` 需要的最小终端接口（`Terminal` 结构上满足）。 */
export interface CompositionGuardTerminal {
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void;
}

/**
 * 组合期间让 xterm 忽略物理键盘事件。
 *
 * 判据用自维护的 `composing` 标志而不是只读 `KeyboardEvent.isComposing`：后者在 iOS
 * 第三方键盘上并不可靠。`compositionend` 之后延后一拍再放行——浏览器可能在同一组合里
 * 再派发一帧键盘事件。
 *
 * @returns 卸载函数（只摘监听；`attachCustomKeyEventHandler` 本身不可撤销，它随终端销毁）。
 */
export function installCompositionKeyGuard(
  term: CompositionGuardTerminal,
  textarea: HTMLTextAreaElement,
): () => void {
  let composing = false;
  const start = () => {
    composing = true;
  };
  const end = () => {
    window.setTimeout(() => {
      composing = false;
    }, 0);
  };
  textarea.addEventListener("compositionstart", start, true);
  textarea.addEventListener("compositionend", end, true);
  term.attachCustomKeyEventHandler((event) => !isCompositionKeyEvent(composing, event));
  return () => {
    textarea.removeEventListener("compositionstart", start, true);
    textarea.removeEventListener("compositionend", end, true);
    composing = false;
  };
}
