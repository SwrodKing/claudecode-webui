import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useT } from "../../lib/i18n";
import {
  activeTimelineTree,
  buildTimelineTree,
  formatTimelineProgress,
  formatTimelineWeight,
  timelineStatusLabel,
  type TimelineTaskNode,
} from "../../lib/timeline";
import { useAppStore } from "../../store/useAppStore";
import { useTimelineView } from "../../store/useTimelineView";
import type { TimelineStatus, TimelineTree } from "../../transport/types";
import { IconChevronDown, IconChevronRight, IconCheck, IconTimeline } from "../common/Icons";
import { TimelineProgress } from "./TimelineProgress";

const STATUS_PILL: Record<TimelineStatus, string> = {
  pending: "bg-panel-strong text-muted",
  active: "bg-brand-soft text-brand",
  paused: "bg-amber-50 text-warn dark:bg-amber-950/30",
  blocked: "bg-rose-50 text-danger dark:bg-rose-950/30",
  done: "bg-ok/10 text-ok",
  retired: "bg-panel-strong text-faint",
};

const STATUS_DOT: Record<TimelineStatus, string> = {
  pending: "bg-line-strong",
  active: "bg-brand",
  paused: "bg-warn",
  blocked: "bg-danger",
  done: "bg-ok",
  retired: "bg-line-strong",
};

function StatusPill({ status }: { status: TimelineStatus }) {
  const t = useT();
  return (
    <span className={`shrink-0 rounded-md px-1.5 py-0.5 chat-caption font-medium ${STATUS_PILL[status] ?? STATUS_PILL.pending}`}>
      {timelineStatusLabel(status, t)}
    </span>
  );
}

/** 右侧栏的「时间线」面板：任务树 + 实时进度（对齐 DSH 的任务树页签）。 */
export function TimelinePanel({
  sessionId,
  active,
}: {
  sessionId: string | null;
  active: boolean;
}): ReactNode {
  const t = useT();
  const enabled = useAppStore((s) => Boolean(s.settings?.timeline_active));
  const entry = useTimelineView(enabled ? sessionId : null, enabled, active);
  const [selectedTreeId, setSelectedTreeId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setSelectedTreeId(null);
    setCollapsed({});
  }, [sessionId]);

  const trees = entry?.trees ?? [];
  const tree = useMemo(() => {
    if (selectedTreeId) {
      const picked = trees.find((item) => item.id === selectedTreeId);
      if (picked) return picked;
    }
    return activeTimelineTree(trees, entry?.activeTreeId);
  }, [trees, selectedTreeId, entry?.activeTreeId]);

  if (!enabled) return null;
  if (!sessionId) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center chat-secondary text-muted">
        {t("先打开一条对话，这里会显示它的任务树进度。", "Open a conversation first; its task tree progress shows here.")}
      </div>
    );
  }
  if (!tree) {
    if (entry?.error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-rose-50 text-danger dark:bg-rose-950/30">
            <IconTimeline size={20} />
          </span>
          <p className="chat-secondary text-danger">{entry.error}</p>
        </div>
      );
    }
    if (!entry?.loaded) {
      return (
        <div className="flex h-full items-center justify-center px-6 text-center chat-secondary text-muted">
          {t("正在加载时间线…", "Loading timeline…")}
        </div>
      );
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-panel-strong text-muted">
          <IconTimeline size={20} />
        </span>
        <div>
          <p className="chat-secondary font-medium text-ink">{t("还没有任务树", "No task tree yet")}</p>
          <p className="mt-1 chat-caption leading-relaxed text-muted">
            {t(
              "让智能体处理需要多步完成的任务，它会在这里维护任务树与进度；简单回复不会建树。",
              "Ask the agent to handle multi-step work and it will maintain a task tree here. Simple replies do not create one.",
            )}
          </p>
        </div>
      </div>
    );
  }
  return (
    <div className="thin-scroll flex h-full flex-col overflow-y-auto px-3 py-3">
      <header className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <IconTimeline size={14} className="shrink-0 text-brand" />
            <strong className="truncate text-[13px] font-semibold text-ink">{tree.title}</strong>
          </div>
          {tree.description ? (
            <p className="mt-1 chat-caption leading-relaxed text-muted">{tree.description}</p>
          ) : null}
        </div>
        {trees.length > 1 ? (
          <select
            aria-label={t("选择任务树", "Select task tree")}
            value={tree.id}
            onChange={(event) => setSelectedTreeId(event.currentTarget.value)}
            className="max-w-[9rem] shrink-0 rounded-lg border border-line bg-canvas px-2 py-1 chat-caption text-ink outline-none focus:border-brand/60"
          >
            {trees.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        ) : null}
      </header>

      <section className="mb-3 rounded-xl border border-line bg-panel/40 px-3 py-2.5" aria-label={t("总体进度", "Overall progress")}>
        <div className="flex items-center justify-between gap-2">
          <StatusPill status={tree.status} />
          <strong className="chat-secondary tabular-nums text-ink">{formatTimelineProgress(tree.progress)}%</strong>
        </div>
        <div className="mt-2">
          <TimelineProgress
            value={tree.progress}
            status={tree.status}
            parts={tree.parts}
            label={t("任务树进度", "Task tree progress")}
            height="h-2"
          />
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2 chat-caption text-muted">
          <span>
            {t(
              `${tree.counts.done}/${tree.counts.total} 项任务已完成`,
              `${tree.counts.done}/${tree.counts.total} tasks done`,
            )}
          </span>
          {tree.counts.blocked > 0 ? (
            <span className="text-danger">
              {t(`${tree.counts.blocked} 项阻塞`, `${tree.counts.blocked} blocked`)}
            </span>
          ) : null}
        </div>
      </section>

      {tree.tasks.length === 0 ? (
        <p className="px-2 py-4 chat-caption text-muted">
          {t("任务树还是空的，智能体开始拆分任务后会出现在这里。", "The tree is empty; tasks will appear once the agent splits the work.")}
        </p>
      ) : (
        <TaskRows tree={tree} collapsed={collapsed} onToggle={(id) => setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))} />
      )}
    </div>
  );
}

function TaskRows({
  tree,
  collapsed,
  onToggle,
}: {
  tree: TimelineTree;
  collapsed: Record<string, boolean>;
  onToggle: (id: string) => void;
}) {
  const roots = useMemo(() => buildTimelineTree(tree.tasks), [tree.tasks]);
  return (
    <ul className="space-y-0.5">
      {roots.map((node) => (
        <TaskRow key={node.task.id} node={node} depth={0} collapsed={collapsed} onToggle={onToggle} />
      ))}
    </ul>
  );
}

function TaskRow({
  node,
  depth,
  collapsed,
  onToggle,
}: {
  node: TimelineTaskNode;
  depth: number;
  collapsed: Record<string, boolean>;
  onToggle: (id: string) => void;
}) {
  const t = useT();
  const task = node.task;
  const nested = node.children.length > 0;
  const closed = collapsed[task.id] === true;
  return (
    <li>
      <div
        className="rounded-lg px-2 py-1.5 transition hover:bg-panel/50"
        style={{ paddingLeft: `${8 + depth * 14}px` }}
      >
        <div className="flex min-w-0 items-start gap-1.5">
          {nested ? (
            <button
              type="button"
              onClick={() => onToggle(task.id)}
              className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted hover:bg-black/5 hover:text-ink"
              aria-label={closed ? t("展开子任务", "Expand subtasks") : t("收起子任务", "Collapse subtasks")}
              aria-expanded={!closed}
            >
              {closed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
            </button>
          ) : (
            <span className="mt-1 flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
              {task.status === "done" ? (
                <IconCheck size={12} className="text-ok" />
              ) : (
                <span className={`h-2 w-2 rounded-full ${STATUS_DOT[task.status] ?? STATUS_DOT.pending}`} />
              )}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
              <span
                className={`min-w-0 chat-secondary leading-snug [overflow-wrap:anywhere] ${
                  task.status === "done" ? "text-faint" : task.status === "active" ? "text-ink" : "text-ink-2"
                }`}
              >
                {task.title}
              </span>
              <StatusPill status={task.status} />
              {task.weight !== 1 ? (
                <span className="shrink-0 chat-caption text-faint" title={t("权重", "Weight")}>
                  ×{formatTimelineWeight(task.weight)}
                </span>
              ) : null}
              <span className="ml-auto shrink-0 chat-caption tabular-nums text-muted">
                {formatTimelineProgress(task.progress)}%
              </span>
            </div>
            <div className="mt-1.5">
              <TimelineProgress
                value={task.progress}
                status={task.status}
                parts={task.parts}
                label={`${task.title} ${t("进度", "progress")}`}
                height="h-1"
              />
            </div>
            {task.note ? (
              <p className="mt-1 chat-caption leading-relaxed text-muted [overflow-wrap:anywhere]">{task.note}</p>
            ) : null}
            {task.description && task.description !== task.note ? (
              <p className="mt-0.5 chat-caption leading-relaxed text-faint [overflow-wrap:anywhere]">{task.description}</p>
            ) : null}
            {task.details ? (
              <details className="mt-1">
                <summary className="cursor-pointer chat-caption text-faint hover:text-muted">
                  {t("详情", "Details")}
                </summary>
                <p className="mt-1 whitespace-pre-wrap chat-caption leading-relaxed text-muted [overflow-wrap:anywhere]">
                  {task.details}
                </p>
              </details>
            ) : null}
          </div>
        </div>
      </div>
      {nested && !closed ? (
        <ul className="ml-3 border-l border-line/80 pl-1">
          {node.children.map((child) => (
            <TaskRow key={child.task.id} node={child} depth={depth + 1} collapsed={collapsed} onToggle={onToggle} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
