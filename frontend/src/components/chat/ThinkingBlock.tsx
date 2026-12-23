import { useEffect, useRef, useState } from "react";
import { Collapsible } from "../common/Collapsible";
import { Button } from "../common/Button";
import { LoadingDots } from "../common/LoadingDots";
import { IconSpark } from "../common/Icons";
import { Markdown, plainText } from "../common/Markdown";
import { useT } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import { useToolSessionId } from "../tools/ToolFileRow";
import {
  DEFAULT_THINKING_TRANSLATION_MAX_CHARS,
  ThinkingTranslation,
  translateThinking,
  type TranslationState,
} from "../../lib/thinkingTranslation";

/**
 * 流式摘要取「**最后一个已完成段落的首行**」（对齐 DSH `ReasoningRow` 的
 * `latestCompletedParagraphFirstLine`）。
 *
 * 以前取的是「最后一行的末尾 200 字」：那一行永远在变（模型正在写它），而且常常
 * 截在词/句中间，读起来是半截话；更糟的是它每帧都改文本，界面上跟着抖。
 * 段落是模型自己划定的语义单元——空行分段落，一个段落的首行是**稳定**的标题，
 * 写完就不再动。流式期间还没写完第一段时退回已收到的首行，不至于一片空白。
 */
function latestParagraphFirstLine(text: string): string {
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  while (true) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd =
      nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf("\n");
    const newline = text.indexOf("\n", paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== "") summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}

/** 思考正文的 Markdown 渲染（原文与译文共用同一套排版）。 */
function ThinkingMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  return (
    <Markdown
      text={text}
      // 根节点上覆盖排版：`chat-text` 把正文字号写在根节点自己身上，光在外层套
      // 一个字号类压不住（Tailwind utilities 层在同元素上才盖得过 components）。
      // `chat-reading` 一处收掉整条阶梯——它同时把 `.chat-code` 与 `.chat-heading-*`
      // 读的变量压到正文附近（见 styles.css）。以前是六个 `[&_h1]:text-[…]`
      // 任意变体，字号设置一改就全漂了。
      // **`text-ink-2` 得留着**：那是颜色不是字号，`chat-reading` 只管字号；
      // 标题在推理正文里是「提到的东西」而不是结论，跟正文同色会抢戏。
      className="chat-reading leading-relaxed text-muted [&_strong]:text-ink-2 [&_h1]:text-ink-2 [&_h2]:text-ink-2 [&_h3]:text-ink-2"
      trailing={
        streaming ? (
          <span className="ml-0.5 inline-block h-3 w-1.5 translate-y-0.5 rounded-sm bg-brand opacity-80" />
        ) : undefined
      }
    />
  );
}

/**
 * 展开后的思考正文：按设置翻译，并在本块工具栏提供「查看原文 / 查看译文」。
 *
 * 只在思考展开时挂载（`Collapsible` 关闭时不渲染 children）：折叠即卸载并
 * abort 在途请求。失败时保留原文、给重试；译文从不改写原 item。
 */
function TranslatedThinkingBody({
  text,
  streaming,
  sessionId,
  maxTextChars,
}: {
  text: string;
  streaming: boolean;
  sessionId: string;
  maxTextChars: number;
}) {
  const t = useT();
  const [state, setState] = useState<TranslationState>({ text, pending: false, failed: false });
  const [original, setOriginal] = useState(false);
  const controllerRef = useRef<ThinkingTranslation | null>(null);

  useEffect(() => {
    const controller = new ThinkingTranslation(
      maxTextChars,
      (fragment, signal) => translateThinking(sessionId, fragment, signal),
      setState,
    );
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, [sessionId, maxTextChars]);

  useEffect(() => {
    controllerRef.current?.update(text, streaming);
  }, [text, streaming]);

  const showOriginal = original || state.failed;
  return (
    <div
      data-thinking-translation="true"
      data-translation-state={state.failed ? "failed" : state.pending ? "pending" : "ready"}
      data-translation-view={showOriginal ? "original" : "translated"}
    >
      <div className="mb-1 flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="ghost"
          disabled={state.failed}
          onClick={() => setOriginal(!showOriginal)}
        >
          {t(showOriginal ? "查看译文" : "查看原文", showOriginal ? "View translation" : "View original")}
        </Button>
        {state.pending && (
          <span
            role="status"
            aria-label={t("正在翻译思考内容", "Translating reasoning")}
            className="inline-flex items-center gap-1 chat-caption text-faint"
          >
            {t("翻译中", "Translating")}
            <LoadingDots size={3} />
          </span>
        )}
        {state.failed && (
          <>
            <span role="status" className="chat-caption text-faint">
              {t("翻译暂不可用，已显示原文", "Translation failed. Showing the original.")}
            </span>
            <Button size="sm" variant="ghost" onClick={() => controllerRef.current?.retry()}>
              {t("重试", "Retry")}
            </Button>
          </>
        )}
      </div>
      <ThinkingMarkdown text={showOriginal ? text : state.text} streaming={streaming} />
    </div>
  );
}

/**
 * 思考块：一行摘要（思考首行）＋ 点开看全文，默认收起。
 *
 * **正文走 Markdown 渲染，但不是斜体**：模型在思考里照样写 `` `路径` ``、`**重点**`、
 * 列表、代码块——按纯文本摊开时这些标记原样出现在界面上（读者得自己脑补格式），
 * 而思考经常就是在罗列文件与结论，恰好是 Markdown 用得最多的那几处。所以正文交给
 * 同一个 `common/Markdown`（不另写一套渲染），**字号压到 12px、颜色用 `text-muted`**
 * ——那是「这是推理，不是结论」的全部表达。**不要用 `italic`**：思考常常几十段，
 * 整片斜体在中文下几乎没有可读性（中文没有真正的斜体字形，浏览器只会把字机械地
 * 倾斜过去，笔画糊在一起），而且 Markdown 里的 `*强调*` 本来就该是斜体的地方，
 * 全篇斜体之后那个强调也就没意义了。
 *
 * **它自己不管收起时机**：整轮过程什么时候收进轮首那一行，是 `TurnCollapse` 的事。
 * 以前这里还有个 `live` 参数，回答一出现就把块重挂回收起态；改成轮级收起之后，
 * 那属于重复折叠，已经删掉。
 *
 * 摘要是**最后一段的首行正文**，正文全是空白时才退回字数。`normalize` 已经把纯空白的
 * thinking 挡在外面（上游会在工具调用之间发一个 `" "`），这里再兜一层：摘要退回字数时
 * 点开只会看到一个空格，那种行不该长得像「有内容」。
 *
 * **流式期间摘要跟着最后一个已完成段落走**（`summaryStreaming`）：单行 nowrap，
 * 溢出的处理全交给 CSS（见 `Collapsible` 的 `SummaryTail`），**不写 `scrollLeft`**
 * ——那会每帧读一次几何，拖累滚动。已结束的块退回**首行**：那是这一段思考的标题，
 * 读它的开头（与 DSH 的 `running ? 最后段落首行 : 首行` 同一口径）。
 * **不加闪烁/呼吸动画**（前端规范只允许 StateDot 的进度环是循环动画）。
 */
export function ThinkingBlock({
  text,
  dense = false,
  streaming = false,
}: {
  text: string;
  dense?: boolean;
  streaming?: boolean;
}) {
  const t = useT();
  const translation = useAppStore((s) => s.settings?.thinking_translation);
  const locale = useAppStore((s) => s.settings?.locale ?? "zh");
  const maxTextChars = useAppStore(
    (s) => s.info?.thinking_translation_max_chars ?? DEFAULT_THINKING_TRANSLATION_MAX_CHARS,
  );
  const sessionId = useToolSessionId();
  // 正文全空白就不画这一行：`normalize` 已经挡掉纯空白的 thinking 块（上游在工具调用
  // 之间会发 `" "`），这里再兜一层是为了「摘要退回字数」那条分支——它能显示出
  // 「思考过程 · 0 字」这种既没信息又点不动的行（截图复现过）。宁可少一行，也不要
  // 留一个空壳。
  if (!text.trim()) return null;
  const lines = text.split("\n");
  const firstLine = lines.find((line) => line.trim())?.trim() ?? "";
  const chars = t(`${text.trim().length} 字`, `${text.trim().length} chars`);
  /**
   * 流式取「最后一个已完成段落的首行」——显示的是**进展**；结束态取**首行**——那是这段
   * 思考的标题，读它的开头（与 DSH 的 `running ? latestCompletedParagraphFirstLine(text) : firstLine(text)` 同一口径）。
   *
   * 两者都可能在思考刚开头时为空（还没写完第一行 / 还没出现空行），退回另一个，
   * 最后才退到字数。
   *
   * 摘要再剥掉 Markdown 标记（`plainText`）：正文已经按 Markdown 渲染了，
   * 收起时再把 `` ` `` 与 `**` 原样摆出来，同一句话读起来像两段不同的文本。
   */
  const summary = plainText(
    (streaming ? latestParagraphFirstLine(text) : firstLine) || firstLine || chars,
  );
  // 标题只有两个字（思考 / 流式时同一句「思考」）：这一行后面紧跟着摘要，标题占的
  // 每一像素都是从摘要里扣的；「思考过程」「正在思考」比「思考」多两个字的宽度，
  // 读起来也没有多出任何信息（`BookLoader` 那一行才是「还在跑」的表达）。
  const title = t("思考", "Thinking");
  const mode = translation?.mode ?? "off";
  const canTranslate = mode !== "off" && sessionId !== "" && text.trim() !== "";
  const translationKey = `${mode}|${translation?.provider ?? ""}|${translation?.model ?? ""}|${locale}|${sessionId}|${maxTextChars}`;

  return (
    <Collapsible
      title={title}
      summary={summary}
      summaryTail
      summaryStreaming={streaming}
      tone="muted"
      dense={dense}
      // 两档都给图标：思考块在**每一档**里都是同一类东西（模型在推理），给它一个
      // 固定的图形，扫一屏时能一眼分出「这段是想的」和「这段是说的」。以前只有
      // 简洁档给，标准/详细档那几行光秃秃的和正文挤在一起。
      icon={<IconSpark size={dense ? 12 : 13} />}
    >
      {canTranslate ? (
        <TranslatedThinkingBody
          key={translationKey}
          text={text}
          streaming={streaming}
          sessionId={sessionId}
          maxTextChars={maxTextChars}
        />
      ) : (
        <ThinkingMarkdown text={text} streaming={streaming} />
      )}
    </Collapsible>
  );
}
