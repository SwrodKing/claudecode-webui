// 轮末的动作行（复制 / 分叉 / 时间 · 轮末用量）。对齐 DSH 的
// `TurnTailNodeView` 那一行（`MessageIconActions` + `TurnUsagePanel`）。
//
// **为什么要有它**：DSH 的助手正文根本没有动作行——复制、分叉、时间与用量一律挂在
// `turn-tail` 上，也就是「这一轮」而不是「这条回复」。ccweb 过去把动作行挂在回答气泡
// 下面（`AssistantBubble` 的复制 / 分叉 / 用量），对**正常收尾**的轮没毛病：最后一条
// 回答就是结论。但**被中断 / 出错的轮没有结论**，最后那段正文是「按停止时写到哪」，
// 动作行留在它下面读起来就是「这段半截话是结论」（用户截图报过）。
//
// 所以这两种轮把动作行移到轮末：与「已中断 / 本轮出错」那条提示同一处，读起来是
// 「这一轮到此为止，它说了这些」。
//
// **分叉在轮末是置灰的**（对齐 DSH 的 `branchUnavailable`）：`atSeq` 指向被打断的
// 那半句，分叉出来是一段本来就截断的对话，不是可续的起点。按钮照画、点不动，悬停与
// 读屏给出原因——藏掉的话用户只会以为「这条回答没有分叉入口」。
import { CopyButton } from "./CopyButton";
import { ForkButton } from "./ForkButton";
import { TurnUsageLine } from "./AssistantBubble";
import { useT } from "../../lib/i18n";
import type { TurnUsage } from "../../lib/model";

export function TurnActions({
  copyText,
  onFork,
  showFork,
  forkUnavailable = false,
  turn,
  ts,
  className,
}: {
  /** 复制到剪贴板的文本（整轮正文输出，见 `lib/process.replyCopy`）；不传就不给复制。 */
  copyText?: string;
  /** 分叉入口；`undefined` 表示点不动（与 `forkUnavailable` 一起决定按钮的实际行为）。 */
  onFork?: () => void;
  /**
   * 画不画分叉按钮。默认「传了 `onFork` 就画」。
   *
   * **画不画和点不点得动是两件事**：中断 / 出错轮要画一颗**置灰**的分叉（对齐 DSH 的
   * `branchUnavailable`），而这一轮能不能算出分叉点（`row` 有没有落盘）不该决定按钮
   * 在不在——否则同一轮在实时与刷新后会有两种长相。
   */
  showFork?: boolean;
  /** 置灰态（中断 / 出错轮）：按钮照画，点不动。 */
  forkUnavailable?: boolean;
  /** 轮末用量（`lib/process.turnUsageOf`）；不传只画按钮。 */
  turn?: TurnUsage;
  /** 时间轴用的时刻（这一轮最后一段正文产生的时刻）。 */
  ts?: number;
  className?: string;
}) {
  const t = useT();
  const showCopy = copyText !== undefined && copyText.trim() !== "";
  const fork = showFork ?? onFork !== undefined;
  if (!showCopy && !fork && turn === undefined) return null;
  return (
    <div className={(className ? className + " " : "") + "flex items-center gap-1 chat-caption text-faint"}>
      {showCopy && <CopyButton text={copyText} label={t("复制回复", "Copy reply")} />}
      {fork && (
        <ForkButton onFork={onFork} label={t("从这条回复分叉", "Fork from this reply")} unavailable={forkUnavailable} />
      )}
      {turn !== undefined && <TurnUsageLine turn={turn} ts={ts} className="ml-0.5 min-w-0 truncate tabular-nums" />}
    </div>
  );
}
