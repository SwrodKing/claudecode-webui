import { Markdown } from "../common/Markdown";
import { CopyButton } from "./CopyButton";
import { ForkButton } from "./ForkButton";
import { useLocale, useT } from "../../lib/i18n";
import { clockTime } from "../../lib/labels";
import { formatTokens } from "../../lib/usage";
import type { Locale } from "../../lib/i18n";
import type { TurnUsage } from "../../lib/model";

/**
 * 本回合的用量文案：「14:23 · 本轮 1.1M tok」。
 *
 * - 前半是**这条回答产生的时刻**（`item.ts`），固定 24 小时制、时区跟随浏览器
 *   （见 `labels.clockTime`）。实时流里它是完整 assistant 消息到达的时刻，转录回放里
 *   是 CLI 写盘那一刻——两者都贴近「模型说完这句话」的时间，差的是传输与落盘的那点
 *   延迟，不值得为此再造一个字段。**不再报「这一轮跑了多久」**：那是过程的信息，
 *   收起来的过程行（`TurnCollapse` 的「已完成，用时 3 分 15 秒」）已经说了，
 *   在结论下面再报一遍，读者得先分辨「04:53」是几点还是多久。
 * - 那个数是**这一轮一共吃掉的 token**（输入含缓存 + 输出），不是「输出 tok」：
 *   一轮几十次工具调用里，输入侧占了绝大多数，只报输出会让人以为几乎没花钱。
 * - **不报 tok/s**：速度是「窗口加权」的估算（`lib/usage.throughput`），同一轮里会随
 *   工具循环上下跳，摆在结论下面读起来像个精确指标。要看速度去底栏那个用量弹层，
 *   那里有上下文与速度的完整口径（见 AGENTS.md 的用量行那条）。
 */
function turnParts(turn: TurnUsage, ts: number | undefined, t: (zh: string, en?: string) => string, locale: Locale): string[] {
  const parts: string[] = [];
  // `ts <= 0` 是「不知道」的占位（单测、还没盖时间戳的条目）。照渲染会写出
  // 「1970年1月1日 08:00」——一个比空白更糟的假时刻。
  if (ts !== undefined && ts > 0) parts.push(clockTime(ts, locale));
  const usage = turn.usage;
  const total = (usage?.turnInputTokens ?? 0) + (usage?.outputTokens ?? 0);
  if (total > 0) parts.push(`${t("本轮 ", "turn ")}${formatTokens(total)} tok`);
  return parts;
}

export function AssistantBubble({
  text,
  streaming,
  ts,
  turn,
  showCopy = true,
  copyText,
  onFork,
}: {
  text: string;
  streaming: boolean;
  /**
   * 这条回答产生的时刻（unix 毫秒）。实时流里是完整消息到达的时刻、转录回放里是
   * CLI 写盘那一刻，下面那行小字用它报「这条回答是什么时候出来的」。
   */
  ts?: number;
  /** 回合结束时 normalize 回填的用量（只挂在该回合最后一条回答上）。 */
  turn?: TurnUsage;
  /**
   * 是否给复制入口。
   *
   * 一轮里模型会写好几段过渡正文（夹在思考与工具调用之间），它们各自挂一个复制按钮
   * 只是噪音：**只有这一轮的最终回答给**（`MessageList` 按「是不是本轮最后一条回答」
   * 判断）。复制的内容也不是这一条，见 `copyText`。
   */
  showCopy?: boolean;
  /**
   * 复制到剪贴板的文本，默认就是本条正文。
   *
   * 最终回答传的是**整轮的正文输出**（过渡正文 + 最终回答，按顺序拼接）：用户要的是
   * 「这一轮说了什么」，而不是最后那一段；而过渡正文在收起态下多半是看不见的，
   * 不带上就等于复制不到。思考过程（thinking）不进来——它是推理，不是输出。
   */
  copyText?: string;
  /**
   * 「从这条回复分叉」的入口；不传就不渲染那颗按钮。
   *
   * 只有主对话区的**最终回答**会传（与 `showCopy` 同一口径）：过渡正文处的分叉点
   * 落在一个回合中间，语义上等于「把这一轮从半截切开」，那不是用户想要的。
   */
  onFork?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const parts = turn && !streaming ? turnParts(turn, ts, t, locale) : [];
  const canCopy = showCopy && text.trim() !== "";
  const canFork = Boolean(onFork) && !streaming && text.trim() !== "";
  return (
    <div className="relative">
      {/* `data-quote-source`：这段是「模型说的话」，选中它才该出现「引用文本」
          （见 `SelectionQuote` 的说明）。工具卡片、代码块不带这个标记。 */}
      <div className="text-ink" data-quote-source>
        <Markdown text={text} />
        {streaming && <span className="ml-0.5 inline-block h-3.5 w-1.5 translate-y-0.5 rounded-sm bg-brand opacity-80" />}
      </div>
      {/* 复制、分叉与本轮用量常驻可见，不再只靠 group-hover：触屏没有 hover，
          手机上等于没有入口。这行始终占高度，出现与否不会让消息上下跳。 */}
      {!streaming && (canCopy || canFork || parts.length > 0) && (
        <div className="mt-1 flex items-center gap-1 chat-caption text-faint">
          {canCopy && <CopyButton text={copyText ?? text} label={t("复制回复", "Copy reply")} />}
          {canFork && onFork && <ForkButton onFork={onFork} label={t("从这条回复分叉", "Fork from this reply")} />}
          {parts.length > 0 && (
            <span
              className="ml-0.5 min-w-0 truncate tabular-nums"
              title={t("回答时间 · 本轮消耗的 token", "Time · tokens spent this turn")}
            >
              {parts.join(" · ")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
