import type { ReactNode } from "react";
import type { TimelineParts, TimelineStatus } from "../../transport/types";
import { useT } from "../../lib/i18n";
import { formatTimelineProgress, timelinePartsOf } from "../../lib/timeline";

const PART_COLORS = {
  done: "bg-ok",
  active: "bg-brand",
  pending: "bg-line-strong",
  blocked: "bg-danger",
} as const;

const PART_LABELS = {
  done: ["已完成", "Done"],
  active: ["进行中", "In progress"],
  pending: ["待开始", "To do"],
  blocked: ["已阻塞", "Blocked"],
} as const;

/**
 * 分段进度条（对齐 DSH）：已完成 / 进行中 / 待开始 / 已阻塞 四段按权重占宽。
 * 没有分段数据时退化成一条普通进度条；未完成时不会显示成 100%。
 */
export function TimelineProgress({
  value,
  parts,
  label,
  decimals = 2,
  height = "h-1.5",
  showTooltip = true,
}: {
  value: number;
  status?: TimelineStatus;
  parts?: Partial<TimelineParts> | undefined;
  label: string;
  decimals?: number;
  height?: string;
  showTooltip?: boolean;
}): ReactNode {
  const t = useT();
  const p = timelinePartsOf(parts);
  const hasParts = p.done + p.active + p.pending + p.blocked > 0;
  const text = `${formatTimelineProgress(value, decimals)}%`;
  const breakdown = hasParts
    ? (["done", "active", "pending", "blocked"] as const)
        .filter((key) => p[key] > 0)
        .map((key) => `${t(PART_LABELS[key][0], PART_LABELS[key][1])} ${formatTimelineProgress(p[key], decimals)}%`)
        .join(" · ")
    : text;
  const bar = (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Number(formatTimelineProgress(value, decimals))}
      aria-valuetext={breakdown}
      title={showTooltip ? breakdown : undefined}
      className={`relative flex w-full overflow-hidden rounded-full bg-panel-strong ${height}`}
    >
      {hasParts ? (
        (["done", "active", "pending", "blocked"] as const).map((key) =>
          p[key] > 0 ? (
            <span
              key={key}
              className={`h-full ${PART_COLORS[key]} transition-[width] duration-300`}
              style={{ width: `${Math.max(0, Math.min(1, p[key])) * 100}%` }}
            />
          ) : null,
        )
      ) : (
        <span
          className={`h-full rounded-full ${PART_COLORS.done} transition-[width] duration-300`}
          style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }}
        />
      )}
    </div>
  );
  return bar;
}
