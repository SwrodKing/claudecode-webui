// 代码块：主题化的底色 + 语法高亮 + 语言标记与复制入口。
//
// 以前消息里的代码块写死 `bg-[#0f1115] text-[#e5e7eb]`，浅色主题下就是一块突兀的
// 黑板。参照 dsh 的 `CodeBlock`（`@deepseek-ai/dsh-client-ui-primitives`）：
//
// - **底色/前景走主题令牌**（`bg-code` / `text-code-ink`），浅色是浅灰、深色是近黑，
//   同一份产物两种主题下都读得下去；
// - **顶部一条语言带**：左边是围栏里的语言标记，右边是复制按钮。代码一长，读者需要
//   知道「这是什么」以及「怎么复制」，这两个动作不该要人先滚到顶部再长按选中；
// - **颜色来自 `--shiki-token-*` 自定义属性**（`lib/highlight.ts` 的 CSS 变量主题），
//   组件本身不认识「浅色/深色」，切主题只是换一组变量。
//
// 高亮拿不到时（没标语言、语言不在白名单、语法还在懒加载、代码块过大）退回纯文本，
// **不改变布局与颜色**——仍然等宽、仍然用同一套前景色，只是没有着色。
import { Fragment, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { grammarLoadCount, highlightLines, subscribeGrammarLoaded, type HighlightLine } from "../../lib/highlight";
import { useT } from "../../lib/i18n";
import { CopyCodeButton } from "../tools/CopyCodeButton";

/**
 * 高亮结果（带 React 侧的重渲染订阅）。
 *
 * 某种语法第一次出现时它还没加载完，这一帧只能给 `undefined`（纯文本）；语法到位后
 * `grammarLoadCount` 变化，`useSyncExternalStore` 触发重渲染，同一段代码就带上了颜色。
 */
export function useHighlighted(code: string, lang: string | undefined, streaming = false): HighlightLine[] | undefined {
  const loadVersion = useSyncExternalStore(subscribeGrammarLoaded, grammarLoadCount, grammarLoadCount);
  return useMemo(() => highlightLines(code, lang, streaming), [code, lang, streaming, loadVersion]);
}

/**
 * 把「每行若干个同色片段」摊成 `<code>` 的内容。
 *
 * 行与行之间用**文本换行符**连接，而不是每行一个块级 `<span>`：外层是 `pre`
 * （`white-space: pre`），换行符本身就够。
 *
 * 导出是给命令区用的（`BashCard` / `TopBar` 的后台命令预览）：那两处的布局是
 * `flex`（可滚的 `pre` + 独立的复制按钮），把自己塞进 `CodeBlock` 的 div 里会打乱
 * 兄弟关系，所以它们只要这一份「渲染分词结果」的逻辑。
 */
export function HighlightedBody({ lines }: { lines: HighlightLine[] }) {
  return (
    <>
      {lines.map((runs, i) => (
        <Fragment key={i}>
          {i > 0 ? "\n" : null}
          {runs.map((run, j) => (
            // 颜色是 `var(--shiki-token-*)`：主题切换由 CSS 变量接管，这里不用重渲染。
            <span key={j} style={{ color: run.color }}>
              {run.text}
            </span>
          ))}
        </Fragment>
      ))}
    </>
  );
}

interface Props {
  /** 代码原文（结尾那个换行会被去掉，避免代码框底部多出一行空行）。 */
  code: string;
  /** 围栏标记或按扩展名推断出来的语言；认不出时只影响着色与标签。 */
  lang?: string | undefined;
  /** 流式光标：必须落在 `<code>` 内部，收在最后一行末尾。 */
  trailing?: ReactNode;
  /** 额外的容器样式。 */
  className?: string;
  /** `pre` 的额外样式（限高 / 压字号）。 */
  preClassName?: string;
  /**
   * 关掉顶部语言带（只有代码、没有复制）。
   *
   * 默认值按「有没有语言标记」定：标了语言给语言带，没标不给。要让**没标语言**的
   * 围栏也带复制入口（正文里那种一大段贴进去就能用的提示词 / 清单），显式传 `true`。
   */
  banner?: boolean;
  /**
   * 是否画外框（圆角 / 边框 / 底色）。
   *
   * `frame: false` 用于已经待在自己外框里的场合（折叠块正文、工具卡片）：那里再套一层
   * 浅灰底 + 圆角就是「盒子里的盒子」。**不要靠 `preClassName` 传 `border-0
   * bg-transparent` 去盖**——Tailwind 的 `border` 与 `border-0` 谁赢取决生成顺序，
   * 换个版本就翻车；这里是显式分支。
   */
  frame?: boolean;
}

/**
 * 一个完整的代码块。
 *
 * `banner` 默认开：语言标记 + 复制。**没有语言标记时仍然给复制按钮**——从对话里
 * 复制一段命令，比「先长按再拖选」省事得多。
 *
 * 唯一的例外是「没有语言标记、又只有一两行」：那是正文里随手写的一行 ` ``` `
 * 跟着两行示意文字，摆一条只有复制图标的空带子只是噪音。判断在 `Markdown` 那边
 * （`fenceBanner`），这里只认结果。
 */
export function CodeBlock({ code, lang, trailing, className = "", preClassName = "", banner = true, frame = true }: Props) {
  const t = useT();
  const body = code.replace(/\n$/, "");
  // `trailing` 在就是流式（只有 `Markdown` 的流式光标会传它）：那时高亮预算要压低，
  // 否则每来一小段增量都整块重算一遍，长代码块在手机上会拖成幻灯片。
  const lines = useHighlighted(body, lang, trailing !== undefined);

  // 高亮结果或纯文本，二选一。trailing（流式光标）永远在 `<code>` 内部——
  // 挂在 `pre` 外面就成了 `space-y-3` 纵向流里的一块，光标会掉到代码框下面单独一行。
  const content = (
    <>
      {lines ? <HighlightedBody lines={lines} /> : body}
      {trailing}
    </>
  );

  const skin = frame
    ? "rounded-xl border border-line bg-code p-3"
    : "rounded-none border-0 bg-transparent p-0";
  /**
   * **纵向滚轮必须放行**：这一块只开了 `overflow-x`，而按 CSS 规则，
   * `overflow-x: none|scroll|auto` 时另一轴的 `visible` 会被算成 `auto`；但这里
   * **不限高**，`clientHeight` 恒等于 `scrollHeight`，所以它在纵轴上永远没有可滚的
   * 余量，滚轮会沿滚动链交给对话区。这是读者在长对话里翻页的主路径，代码块经常占
   * 大半屏——它要是吞掉滚轮，鼠标停在上面就再也滚不动。
   *
   * **不要写 `overflow-y-visible`**：`overflow-x: auto` 会把它算回 `auto`（实测
   * Chromium 三种写法算出来都是 `auto`），那个类是纯噪音。纵轴能放行靠的是
   * 「不限高 + `.code-scroll` 只写 `overscroll-behavior-x`」，不是靠这个类。
   *
   * **更不要再挂「纵向滚轮换算成横向」那一套**：一旦换算就得 `preventDefault`，
   * 纵向滚动跟着一起没了。代码块本来就既可能很宽、又可能很高，两个方向都得留给
   * 浏览器原生处理——横向用 Shift+滚轮或那条滚动条，纵向直接滚。
   */
  const scroller = "code-scroll max-w-full overflow-x-auto";
  const preCls = `chat-code ${scroller} text-code-ink leading-relaxed ${skin} ${preClassName}`;

  if (!banner) {
    return (
      <div className={`max-w-full ${className}`}>
        <pre className={preCls}>
          <code>{content}</code>
        </pre>
      </div>
    );
  }

  return (
    <div className={`max-w-full overflow-hidden rounded-xl border border-line bg-code ${className}`}>
      <div className="flex items-center gap-2 border-b border-line/70 bg-code-banner px-3 py-1.5">
        {/* 没写语言标记时左边不能留空：一条只有右侧一个图标的空带子看起来像渲染坏了。
            参照 dsh 的 `CodeToolbar`（`supportsHighlighting(lang) ? lang : labels.codeLabel`），
            这里给一个「文本」，复制按钮的可访问名也跟着从「复制代码」换成「复制文本」——
            那一块内容本来就不是代码。 */}
        <span className="min-w-0 flex-1 truncate font-mono chat-sub text-muted" title={lang ?? ""}>
          {lang ?? t("文本", "Text")}
        </span>
        <CopyCodeButton text={body} label={lang ? t("复制代码", "Copy code") : t("复制文本", "Copy text")} />
      </div>
      {/* 外层已经给圆角与边框，`pre` 只负责滚动。 */}
      <pre className={`chat-code ${scroller} rounded-none border-0 bg-code p-3 text-code-ink leading-relaxed ${preClassName}`}>
        <code>{content}</code>
      </pre>
    </div>
  );
}
