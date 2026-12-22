import { useContext } from "react";
import type { ToolItem } from "../../lib/model";
import { useT } from "../../lib/i18n";
import {
  formatTimelineProgress,
  timelineReceiptOf,
  timelineStatusLabel,
} from "../../lib/timeline";
import { IconChevronRight, IconTimeline } from "../common/Icons";
import { ToolResultBlock } from "./McpBody";
import { ToolShell, type ToolStatus } from "./ToolShell";
import { OpenTimelineContext } from "../chat/openTimeline";

type T = (zh: string, en?: string) => string;

export function timelineTaskTitle(_item: ToolItem, t: T): string {
  return t("更新任务进度", "Update task progress");
}

export function timelineTaskStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("保存中…", "Saving…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  return { label: t("已更新", "Updated"), className: "bg-panel-strong text-muted", tone: "ok" };
}

function changeText(before: number, after: number): string {
  const a = `${formatTimelineProgress(before)}%`;
  const b = `${formatTimelineProgress(after)}%`;
  return a === b ? b : `${a} → ${b}`;
}

export function TimelineTaskBody({ item }: { item: ToolItem }) {
  const t = useT();
  const openTimeline = useContext(OpenTimelineContext);
  const receipt = timelineReceiptOf(item);
  if (!receipt) {
    return (
      <div className="space-y-2 px-3 py-2.5">
        <ToolResultBlock item={item} text={item.result ?? ""} />
      </div>
    );
  }
  return (
    <div className="space-y-2 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate chat-secondary font-medium text-ink">{receipt.tree_title}</span>
        <span className="shrink-0 chat-caption tabular-nums text-muted">
          {changeText(receipt.before, receipt.after)}
        </span>
        {openTimeline && (
          <button
            type="button"
            onClick={openTimeline}
            className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 chat-caption text-brand hover:bg-brand-soft"
            title={t("打开任务树", "Open task tree")}
          >
            {t("打开", "Open")}
            <IconChevronRight size={11} />
          </button>
        )}
      </div>
      <ul className="space-y-1">
        {receipt.tasks.map((task) => (
          <li key={task.id} className="flex min-w-0 items-start gap-2 chat-caption leading-snug">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-ink-2">
              {task.title}
              {task.note ? <span className="text-faint"> · {task.note}</span> : null}
            </span>
            <span className="shrink-0 text-faint">{timelineStatusLabel(task.status, t)}</span>
            <span className="shrink-0 tabular-nums text-muted">{changeText(task.before, task.after)}</span>
          </li>
        ))}
      </ul>
      {receipt.total > receipt.tasks.length ? (
        <p className="chat-caption text-faint">
          {t(`另有 ${receipt.total - receipt.tasks.length} 项更新`, `${receipt.total - receipt.tasks.length} more updates`)}
        </p>
      ) : null}
    </div>
  );
}

export function TimelineTaskCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconTimeline size={14} />}
      title={timelineTaskTitle(item, t)}
      status={timelineTaskStatus(item, t)}
      titleHint={item.name}
    >
      <TimelineTaskBody item={item} />
    </ToolShell>
  );
}
