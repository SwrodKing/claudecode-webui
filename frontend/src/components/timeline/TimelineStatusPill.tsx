import type { TimelineStatus } from "../../transport/types";
import { useT } from "../../lib/i18n";
import { timelineStatusLabel } from "../../lib/timeline";

const STATUS_PILL: Record<TimelineStatus, string> = {
  pending: "bg-panel-strong text-muted",
  active: "bg-brand-soft text-brand",
  paused: "bg-amber-50 text-warn dark:bg-amber-950/30",
  blocked: "bg-rose-50 text-danger dark:bg-rose-950/30",
  done: "bg-ok/10 text-ok",
  retired: "bg-panel-strong text-faint",
};

/** 任务 / 任务树状态胶囊：右侧栏面板与工具卡片共用同一套配色与文案。 */
export function TimelineStatusPill({ status }: { status: TimelineStatus }) {
  const t = useT();
  return (
    <span className={`shrink-0 rounded-md px-1.5 py-0.5 chat-caption font-medium ${STATUS_PILL[status] ?? STATUS_PILL.pending}`}>
      {timelineStatusLabel(status, t)}
    </span>
  );
}
