import type { ReactNode } from "react";
import { useT } from "../../lib/i18n";
import {
  activeTimelineTree,
  formatTimelineProgress,
  timelineStatusLabel,
} from "../../lib/timeline";
import { useAppStore } from "../../store/useAppStore";
import { useTimelineView } from "../../store/useTimelineView";
import { IconChevronRight, IconTimeline } from "../common/Icons";
import { TimelineProgress } from "./TimelineProgress";

/** 输入框上方的当前任务树进度条（对齐 DSH 的 TaskDock）。 */
export function TimelineDock({
  sessionId,
  onOpen,
}: {
  sessionId: string;
  onOpen: () => void;
}): ReactNode {
  const t = useT();
  const enabled = useAppStore((s) => Boolean(s.settings?.timeline_active));
  const entry = useTimelineView(sessionId, enabled);
  if (!enabled) return null;
  const tree = activeTimelineTree(entry?.trees, entry?.activeTreeId);
  if (!tree) return null;
  const percent = formatTimelineProgress(tree.progress);
  const counts = tree.counts;
  const percentLabel = `${percent}%`;
  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={onOpen}
        className="group flex w-full items-center gap-2 rounded-xl border border-line bg-panel/60 px-3 py-1.5 text-left transition hover:border-line-strong hover:bg-panel-strong/60"
        aria-label={t("打开时间线任务树", "Open timeline task tree")}
        title={t("打开时间线任务树", "Open timeline task tree")}
      >
        <IconTimeline size={14} className="shrink-0 text-brand" />
        <span className="max-w-[35%] shrink-0 truncate chat-secondary font-medium text-ink">{tree.title}</span>
        <span className="min-w-0 flex-1">
          <TimelineProgress value={tree.progress} parts={tree.parts} label={t("任务进度", "Task progress")} />
        </span>
        <span className="shrink-0 chat-caption tabular-nums text-muted">{percentLabel}</span>
        <span className="hidden shrink-0 chat-caption text-faint sm:inline">
          {t(
            `${counts.done}/${counts.total} 项 · ${timelineStatusLabel(tree.status, t)}`,
            `${counts.done}/${counts.total} done · ${timelineStatusLabel(tree.status, t)}`,
          )}
        </span>
        <IconChevronRight size={13} className="shrink-0 text-faint transition group-hover:text-muted" />
      </button>
    </div>
  );
}
