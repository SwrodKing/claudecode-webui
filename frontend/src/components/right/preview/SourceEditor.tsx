// 右侧栏的纯文本编辑框：行号槽 + textarea，同一个滚动容器。
//
// 为什么不用现成编辑器：这一版只要「能改、能存、行号对得上」，引 CodeMirror
// 会给首屏再加一份几百 KB 的 chunk，而它带来的语法高亮在这个面板里并不是必需的
// （源码阅读已经有 shiki 那条路，编辑时看得清结构就够）。
//
// 三处必须与只读视图保持一致的口径：
//   · 行高：行号槽与正文都用 `18px`（`leading-[18px]`），差 1px 就会越滚越错位；
//   · 折行：与预览的「自动换行」开关共用同一个状态，关掉时两者一起横向滚动；
//   · 字号：11.5px，与源码视图相同。
//
// textarea 的高度按行数算出来（`field-sizing: content` 在旧 WebView 上不生效）：
// 外层是唯一的滚动容器，textarea 自己不滚——否则行号槽与正文会各滚各的。
//
// **这里不放「引用文本」**：编辑器的用途是直接改这份文件。能改就不必把一段原文
// 搬进对话——真要拿它当上下文，改完保存后说一句就够了。引用是**只读预览**的事
// （选中回答正文 → 引用到输入框，见 `components/chat/SelectionQuote.tsx`）。
import { useLayoutEffect, useRef } from "react";

const LINE_HEIGHT = 18;
const PADDING_Y = 4;

interface Props {
  value: string;
  onChange: (next: string) => void;
  /** 关掉时不折行：行与容器一起按最长行撑开（与只读视图同一条）。 */
  wrap: boolean;
  /** 保存中：只读，避免保存途中再改（写回的是哪一版就对不上了）。 */
  readOnly?: boolean;
  /** ⌘/Ctrl+S 交给上层（保存）。 */
  onSave?: () => void;
}

export function SourceEditor({ value, onChange, wrap, readOnly = false, onSave }: Props) {
  const area = useRef<HTMLTextAreaElement | null>(null);
  const gutter = useRef<HTMLDivElement | null>(null);
  const lineCount = Math.max(1, value.split("\n").length);

  // 换文件 / 从只读切回编辑时把光标放到开头：点进编辑模式后直接能敲，
  // 而不是还得先点一下正文。只依赖「是否只读」——内容流式变化时不该抢光标。
  useLayoutEffect(() => {
    if (readOnly) return;
    area.current?.focus({ preventScroll: true });
  }, [readOnly]);

  const syncGutter = () => {
    if (gutter.current && area.current) gutter.current.scrollTop = area.current.scrollTop;
  };

  return (
    // `relative flex min-w-max`：关掉折行时，行号槽与正文一起按最长行撑开。
    <div className="relative flex min-h-full min-w-max font-mono text-[11.5px] leading-[18px]">
      {/* 行号槽：`sticky left-0` 让它跟着横向滚动留在左边（关掉折行时）。
          它的滚动跟着 textarea 走，两边行高相同才不会越滚越偏。 */}
      <div
        ref={gutter}
        aria-hidden
        className="sticky left-0 z-10 shrink-0 select-none overflow-hidden bg-panel pr-2 text-right text-faint"
        style={{ paddingTop: PADDING_Y, height: lineCount * LINE_HEIGHT + PADDING_Y * 2 }}
      >
        {Array.from({ length: lineCount }, (_, i) => (
          <div key={i} className="w-10">
            {i + 1}
          </div>
        ))}
      </div>
      <textarea
        ref={area}
        value={value}
        readOnly={readOnly}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-label="编辑文件内容"
        onChange={(event) => onChange(event.target.value)}
        onScroll={syncGutter}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            onSave?.();
            return;
          }
          // Tab 插入两个空格而不是把焦点移走：这是代码，不是表单。
          if (event.key === "Tab" && !event.shiftKey) {
            event.preventDefault();
            const el = event.currentTarget;
            const { selectionStart: start, selectionEnd: end } = el;
            const next = `${value.slice(0, start)}  ${value.slice(end)}`;
            onChange(next);
            // 光标要落在插入的两个空格之后：等 React 把值刷进去再设回去。
            requestAnimationFrame(() => {
              el.selectionStart = el.selectionEnd = start + 2;
            });
          }
        }}
        className={`min-w-0 flex-1 resize-none bg-transparent py-1 pr-3 text-ink-2 caret-ink outline-none ${
          wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
        }`}
        style={{ height: lineCount * LINE_HEIGHT + PADDING_Y * 2 }}
      />
    </div>
  );
}
