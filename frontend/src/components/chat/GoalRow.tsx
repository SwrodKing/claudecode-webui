import { IconTarget } from "../common/Icons";
import { useLocale, useT } from "../../lib/i18n";
import { goalLabel, type GoalItem } from "../../lib/model";

/**
 * `/goal` 的**判定结果**横条（形状对齐 `WakeRow`：图标 + 一句人话 + 右侧统计）。
 *
 * 为什么需要它：`/goal` 是会话级 Stop hook，每轮结束都由另一个小模型判定条件满足
 * 没有，那份结论只写在 `attachment/goal_status` 里——它**不对应任何一条用户消息**，
 * 不渲染的话「这一轮没达成 / 已经达成 / 不可能达成」在界面上一个痕迹都没有。
 *
 * **只画判定结果，不画回执**：`sentinel` 那条是「设 / 清目标」那一刻写的，条件原文
 * 已经在用户那条 `/goal …` 气泡里（`applyUser` 会把它从 `<command-name>` 包装里
 * 还原出来），再画一条就是同一句话说两遍——实测截图报的正是横幅与气泡并排重复。
 * 过滤在 `transcriptRows.goalRowWorthShowing`，CLI 自己的 TUI 也是
 * `if(a.sentinel){return null}`。
 *
 * **它只出现在回放里**：stream-json 不下发 attachment（实测见
 * `transcriptRows.goalStatusOf` 的注释），实时那一轮界面上只有 CLI 本地命令回显。
 *
 * 不折叠、不可点：条件原文通常是一句话，没有「点开看原文」的价值（与 `WakeRow` 里
 * 那一坨 `<task-notification>` XML 不同）。判定理由（`reason`）单独一行，因为它是
 * 「为什么没达成 / 为什么不可能」的唯一解释，折起来等于没有。
 */
export function GoalRow({ item }: { item: GoalItem }) {
  const t = useT();
  const locale = useLocale();
  // 进到这里的都是**判定结果**（快照行被 `goalRowWorthShowing` 挡在外面）：
  // 达成是主题色，无法达成是错误色，未达成保持中性（它只是「这一轮还没到」）。
  const done = item.met;
  const failed = item.failed;
  const tone = done
    ? "border-brand/40 bg-brand/[0.06] text-ink"
    : failed
      ? "border-rose-200 bg-rose-50/60 dark:border-rose-900/60 dark:bg-rose-950/20"
      : "border-line bg-panel/60";
  const labelTone = done ? "text-brand" : failed ? "text-danger" : "text-muted";
  // 统计只在终态那条上有（CLI 只给它写）。缺哪个就少显示哪个，不补 0。
  const stats = [
    item.iterations !== undefined ? t(`${item.iterations} 轮`, `${item.iterations} turns`) : "",
    item.tokens !== undefined ? `${item.tokens.toLocaleString()} tok` : "",
  ].filter(Boolean);

  return (
    <div className={`rounded-xl border px-3 py-2 chat-secondary ${tone}`}>
      <div className="flex items-center gap-2">
        <IconTarget size={13} className={`shrink-0 ${done ? "text-brand" : failed ? "text-danger" : ""}`} />
        <span className={`shrink-0 font-medium ${labelTone}`}>{goalLabel(item, locale)}</span>
        {/* 条件原文是这条横条的主体，长就截断——完整的在 `title` 里悬停可看。 */}
        <span className="min-w-0 flex-1 truncate [overflow-wrap:anywhere] text-ink-2" title={item.condition}>
          {item.condition}
        </span>
        {stats.length > 0 && (
          <span className="shrink-0 tabular-nums text-[10px] text-faint">{stats.join(" · ")}</span>
        )}
      </div>
      {item.reason && (
        <div className="mt-1 pl-[21px] chat-tertiary text-muted [overflow-wrap:anywhere]">
          {t("理由：", "Reason: ")}
          {item.reason}
        </div>
      )}
    </div>
  );
}
