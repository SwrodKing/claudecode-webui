import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useT } from "../../lib/i18n";
import {
  activeTimelineTree,
  buildTimelineTree,
  formatTimelineProgress,
  formatTimelineWeight,
  type TimelineTaskNode,
} from "../../lib/timeline";
import { annotateTimeline, controlTimeline, setTimelinePriority } from "../../lib/timelineApi";
import { useAppStore } from "../../store/useAppStore";
import { useTimelineView } from "../../store/useTimelineView";
import { useTimelineStore, type TimelineEntry } from "../../store/useTimelineStore";
import type {
  TimelineAnnotation,
  TimelineAnnotationTarget,
  TimelineReport,
  TimelineRevision,
  TimelineStatus,
  TimelineTask,
  TimelineTree,
} from "../../transport/types";
import { IconChevronDown, IconChevronLeft, IconChevronRight, IconCheck, IconTimeline } from "../common/Icons";
import { TimelineProgress } from "./TimelineProgress";
import { TimelineStatusPill } from "./TimelineStatusPill";

const STATUS_DOT: Record<TimelineStatus, string> = {
  pending: "bg-line-strong",
  active: "bg-brand",
  paused: "bg-warn",
  blocked: "bg-danger",
  done: "bg-ok",
  retired: "bg-line-strong",
};

const PRIORITY_OPTIONS: { value: string; zh: string; en: string }[] = [
  { value: "", zh: "无", en: "None" },
  { value: "P0", zh: "P0 · 紧急", en: "P0 · Urgent" },
  { value: "P1", zh: "P1 · 高", en: "P1 · High" },
  { value: "P2", zh: "P2 · 中", en: "P2 · Medium" },
  { value: "P3", zh: "P3 · 低", en: "P3 · Low" },
];

const LEVEL_LABEL: Record<number, { zh: string; en: string }> = {
  0: { zh: "15 分钟", en: "15 min" },
  1: { zh: "1 小时", en: "1 hour" },
  2: { zh: "4 小时", en: "4 hours" },
};

const TAB_CLASS = (active: boolean) =>
  `flex-1 rounded-lg px-2 py-1 chat-caption font-medium transition ${
    active ? "bg-canvas text-ink shadow-sm dark:bg-line-strong" : "text-muted hover:text-ink"
  }`;

/** 右侧栏的「时间线」面板：任务树 + 详情/讨论/控制，以及定时报告列表。 */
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
  const [tab, setTab] = useState<"tasks" | "reports">("tasks");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [treeNoteOpen, setTreeNoteOpen] = useState(false);

  useEffect(() => {
    setSelectedTreeId(null);
    setCollapsed({});
    setSelectedTaskId(null);
    setSelectedReportId(null);
    setTreeNoteOpen(false);
    setTab("tasks");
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
  const annotations = entry?.annotations ?? [];
  const reports = entry?.reports ?? [];
  const selectedTask = tree && selectedTaskId ? tree.tasks.find((task) => task.id === selectedTaskId) ?? null : null;
  const taskAnnotations = selectedTask
    ? annotations.filter(
        (ann) =>
          ann.target.kind === "task" &&
          ann.target.tree === tree?.id &&
          ann.target.task === selectedTask.id,
      )
    : [];
  const treeAnnotations = tree
    ? annotations.filter((ann) => ann.target.kind === "tree" && ann.target.tree === tree.id)
    : [];

  const refresh = () => useTimelineStore.getState().load(sessionId);

  const changePriority = async (taskId: string, value: string) => {
    try {
      await setTimelinePriority(sessionId, tree?.id ?? "", taskId, value === "" ? null : value);
      refresh();
    } catch (reason) {
      useAppStore.getState().showToast(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const onSelectTask = (id: string) => {
    setSelectedTaskId((current) => (current === id ? null : id));
  };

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
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 gap-1 border-b border-line p-2">
          <button type="button" className={TAB_CLASS(tab === "tasks")} onClick={() => setTab("tasks")}>
            {t("任务树", "Tasks")}
          </button>
          <button type="button" className={TAB_CLASS(tab === "reports")} onClick={() => setTab("reports")}>
            {t("报告", "Reports")}
            {reports.length > 0 ? <span className="ml-1 text-faint">{reports.length}</span> : null}
          </button>
        </div>
        {tab === "reports" ? (
          <ReportsView
            sessionId={sessionId}
            entry={entry}
            selectedReportId={selectedReportId}
            setSelectedReportId={setSelectedReportId}
            annotations={annotations}
            refresh={refresh}
          />
        ) : (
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
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 gap-1 border-b border-line p-2">
        <button type="button" className={TAB_CLASS(tab === "tasks")} onClick={() => setTab("tasks")}>
          {t("任务树", "Tasks")}
        </button>
        <button type="button" className={TAB_CLASS(tab === "reports")} onClick={() => setTab("reports")}>
          {t("报告", "Reports")}
          {reports.length > 0 ? <span className="ml-1 text-faint">{reports.length}</span> : null}
        </button>
      </div>
      {tab === "reports" ? (
        <ReportsView
          sessionId={sessionId}
          entry={entry}
          selectedReportId={selectedReportId}
          setSelectedReportId={setSelectedReportId}
          annotations={annotations}
          refresh={refresh}
        />
      ) : tree ? (
        <div className="thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-3">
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
              <TimelineStatusPill status={tree.status} />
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
            <PlanControls
              sessionId={sessionId}
              tree={tree}
              annotations={treeAnnotations}
              refresh={refresh}
              noteOpen={treeNoteOpen}
              setNoteOpen={setTreeNoteOpen}
            />
          </section>

          {tree.tasks.length === 0 ? (
            <p className="px-2 py-4 chat-caption text-muted">
              {t("任务树还是空的，智能体开始拆分任务后会出现在这里。", "The tree is empty; tasks will appear once the agent splits the work.")}
            </p>
          ) : (
            <TaskRows
              tree={tree}
              collapsed={collapsed}
              onToggle={(id) => setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))}
              selectedTaskId={selectedTaskId}
              onSelectTask={onSelectTask}
              annotations={annotations.filter(
                (ann) => ann.target.kind !== "report" && ann.target.tree === tree.id,
              )}
              refresh={refresh}
              onChangePriority={changePriority}
            />
          )}

          {selectedTask ? (
            <TaskDetail
              sessionId={sessionId}
              tree={tree}
              task={selectedTask}
              annotations={taskAnnotations}
              refresh={refresh}
              onClose={() => setSelectedTaskId(null)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function formatTime(ms: number, locale: string): string {
  return new Date(ms).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function annotationStatus(ann: TimelineAnnotation, t: (zh: string, en?: string) => string): string {
  if (!ann.control) return ann.reply ? t("已回复", "Replied") : t("待回复", "Open");
  const outcome = ann.control.outcome?.status;
  switch (outcome) {
    case "applied":
      return t("计划已更新", "Plan updated");
    case "completed":
      return t("已完成", "Completed");
    case "answered":
      return t("已回复，状态未变", "Replied, unchanged");
    case "superseded":
      return t("已被新请求替代", "Superseded");
    case "unavailable":
      return t("任务已不在计划中", "Unavailable");
    default:
      if (ann.control.delivery === "unknown") return t("未确认送达", "Delivery unknown");
      return ann.control.action === "pause" ? t("等待暂停确认", "Waiting to pause") : t("等待继续确认", "Waiting to resume");
  }
}

function AnnotationList({
  annotations,
  locale,
  t,
}: {
  annotations: TimelineAnnotation[];
  locale: string;
  t: (zh: string, en?: string) => string;
}) {
  if (annotations.length === 0) return null;
  return (
    <ul className="mt-1.5 space-y-1.5">
      {annotations.map((ann) => (
        <li key={ann.id} className="rounded-lg border border-line bg-canvas px-2 py-1.5">
          <div className="flex items-center justify-between gap-2 chat-caption text-faint">
            <span>{formatTime(ann.created_at, locale)}</span>
            <span>{annotationStatus(ann, t)}</span>
          </div>
          <p className="mt-0.5 chat-caption leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{ann.text}</p>
          {ann.reply ? (
            <div className="mt-1 border-l-2 border-brand/40 pl-2">
              <div className="flex items-center justify-between gap-2 chat-caption text-faint">
                <span>{t("智能体回复", "Agent reply")}</span>
                <span>{formatTime(ann.reply.created_at, locale)}</span>
              </div>
              <p className="mt-0.5 chat-caption leading-relaxed text-muted [overflow-wrap:anywhere]">{ann.reply.text}</p>
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function DiscussionComposer({
  sessionId,
  target,
  refresh,
}: {
  sessionId: string;
  target: TimelineAnnotationTarget;
  refresh: () => void;
}) {
  const t = useT();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await annotateTimeline(sessionId, target, value);
      setText("");
      refresh();
      if (!result.notified) setError(t("讨论已保存，但未能确认消息已发送", "Saved, but delivery was not confirmed"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1.5">
      <textarea
        value={text}
        onChange={(event) => setText(event.currentTarget.value)}
        rows={2}
        placeholder={t("对这项任务留言或提问…", "Ask or comment on this task…")}
        className="w-full resize-none rounded-lg border border-line-strong bg-canvas px-2 py-1.5 chat-caption text-ink outline-none placeholder:text-faint focus:border-brand/60"
      />
      <div className="mt-1 flex items-center justify-between gap-2">
        <span className="min-w-0 truncate chat-caption text-danger">{error}</span>
        <button
          type="button"
          disabled={busy || !text.trim()}
          onClick={() => void submit()}
          className="shrink-0 rounded-lg bg-brand px-2.5 py-1 chat-caption font-medium text-white transition hover:bg-brand-hover disabled:opacity-40"
        >
          {t("发送给智能体", "Send to agent")}
        </button>
      </div>
    </div>
  );
}

function PlanControls({
  sessionId,
  tree,
  annotations,
  refresh,
  noteOpen,
  setNoteOpen,
}: {
  sessionId: string;
  tree: TimelineTree;
  annotations: TimelineAnnotation[];
  refresh: () => void;
  noteOpen: boolean;
  setNoteOpen: (open: boolean) => void;
}) {
  const t = useT();
  const locale = useLocaleLocale();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestControl = async (action: "pause" | "resume") => {
    if (busy) return;
    setBusy(true);
    setError("");
    const text =
      action === "pause"
        ? t(
            "请在安全节点暂停此范围内进行中或待开始的任务，并记录原因。保留已保存的进度和现有阻塞状态。",
            "Please pause active or pending tasks in this scope at a safe checkpoint and record the reason. Keep saved progress and existing blockers.",
          )
        : t(
            "继续所选范围内的任务，保留进度。先检查阻塞依赖，再将可执行叶任务设为进行中。",
            "Resume tasks in this scope, preserving progress. Recheck blocked dependencies, then mark runnable leaf tasks active.",
          );
    try {
      const result = await controlTimeline(sessionId, { kind: "tree", tree: tree.id }, action, text);
      refresh();
      if (!result.notified) setError(t("请求已保存，但未能确认消息送达", "Request saved, but delivery was not confirmed"));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2 border-t border-line/70 pt-2">
      <div className="flex items-center gap-1.5">
        {tree.status !== "done" ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void requestControl(tree.status === "active" ? "pause" : "resume")}
            className="rounded-md border border-line px-2 py-0.5 chat-caption text-muted transition hover:border-line-strong hover:text-ink disabled:opacity-40"
          >
            {tree.status === "active" ? t("请求暂停此任务树", "Pause plan") : t("请求继续此任务树", "Resume plan")}
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => setNoteOpen(!noteOpen)}
          className="rounded-md border border-line px-2 py-0.5 chat-caption text-muted transition hover:border-line-strong hover:text-ink"
        >
          {t("讨论计划", "Discuss plan")}
        </button>
        {error ? <span className="min-w-0 truncate chat-caption text-danger">{error}</span> : null}
      </div>
      <AnnotationList annotations={annotations} locale={locale} t={t} />
      {noteOpen ? <DiscussionComposer sessionId={sessionId} target={{ kind: "tree", tree: tree.id }} refresh={refresh} /> : null}
    </div>
  );
}

function useLocaleLocale(): string {
  // used only for date formatting; keep it simple and follow document language.
  return typeof document !== "undefined" && document.documentElement.lang ? document.documentElement.lang : "zh-CN";
}

function PrioritySelect({
  value,
  effective,
  label,
  onChange,
}: {
  value: string;
  effective?: string;
  label: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const inherited = value === "" && effective ? effective : "";
  return (
    <select
      aria-label={label}
      title={t("优先级", "Priority")}
      value={value}
      onClick={(event) => event.stopPropagation()}
      onChange={(event) => onChange(event.currentTarget.value)}
      className="shrink-0 rounded-md border border-line bg-canvas px-1 py-0.5 chat-caption text-muted outline-none focus:border-brand/60"
    >
      {PRIORITY_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>
          {option.value === "" && inherited
            ? t(`继承 (${inherited})`, `Inherit (${inherited})`)
            : t(option.zh, option.en)}
        </option>
      ))}
    </select>
  );
}

function TaskDetail({
  sessionId,
  tree,
  task,
  annotations,
  refresh,
  onClose,
}: {
  sessionId: string;
  tree: TimelineTree;
  task: TimelineTask;
  annotations: TimelineAnnotation[];
  refresh: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocaleLocale();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const changePriority = (value: string) => {
    void run(() => setTimelinePriority(sessionId, tree.id, task.id, value === "" ? null : value));
  };
  const requestControl = (action: "pause" | "resume") => {
    const text =
      action === "pause"
        ? t(
            "请在安全节点暂停这项任务，并记录原因。保留已保存的进度和现有阻塞状态。",
            "Please pause this task at a safe checkpoint and record the reason. Keep saved progress and existing blockers.",
          )
        : t(
            "继续这项任务，保留进度。先检查阻塞依赖，再将其设为进行中。",
            "Resume this task, preserving progress. Recheck blockers, then mark it active.",
          );
    void run(async () => {
      const result = await controlTimeline(
        sessionId,
        { kind: "task", tree: tree.id, task: task.id },
        action,
        text,
      );
      if (!result.notified) setError(t("请求已保存，但未能确认消息送达", "Request saved, but delivery was not confirmed"));
    });
  };
  const history = (task.history ?? []).slice(-10).reverse();
  return (
    <section className="mt-3 rounded-xl border border-brand/30 bg-brand-soft/20 px-3 py-2.5" aria-label={t("任务详情", "Task details")}>
      <div className="flex items-center gap-2">
        <strong className="min-w-0 flex-1 truncate chat-secondary font-semibold text-ink">{task.title}</strong>
        <button type="button" onClick={onClose} className="shrink-0 rounded px-1 chat-caption text-muted hover:text-ink">
          {t("收起", "Close")}
        </button>
      </div>
      {task.description ? <p className="mt-1 chat-caption leading-relaxed text-muted">{task.description}</p> : null}
      {task.details ? (
        <p className="mt-1 whitespace-pre-wrap chat-caption leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
          {task.details}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2 chat-caption text-muted">
        <label className="flex items-center gap-1">
          <span>{t("优先级", "Priority")}</span>
          <PrioritySelect
            value={task.priority ?? ""}
            effective={task.effective_priority}
            label={t("优先级", "Priority")}
            onChange={changePriority}
          />
        </label>
        <span>{t("权重", "Weight")} {formatTimelineWeight(task.weight)}</span>
        {!task.group ? (
          <span>
            {t("完成步数", "Units")} {task.done[0]}/{task.done[1]}
          </span>
        ) : null}
        {task.effective_priority && task.effective_priority !== task.priority ? (
          <span>{t("继承优先级", "Inherited")} {task.effective_priority}</span>
        ) : null}
      </div>
      {task.status !== "done" && task.status !== "retired" ? (
        <div className="mt-2 flex items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => requestControl(task.status === "active" ? "pause" : "resume")}
            className="rounded-md border border-line px-2 py-0.5 chat-caption text-muted transition hover:border-line-strong hover:text-ink disabled:opacity-40"
          >
            {task.status === "active" ? t("请求暂停", "Pause task") : t("请求继续", "Resume task")}
          </button>
          {error ? <span className="min-w-0 truncate chat-caption text-danger">{error}</span> : null}
        </div>
      ) : error ? (
        <p className="mt-1 chat-caption text-danger">{error}</p>
      ) : null}
      {history.length > 0 ? (
        <details className="mt-2">
          <summary className="cursor-pointer chat-caption text-faint hover:text-muted">
            {t("更改记录", "Change history")} ({history.length})
          </summary>
          <ul className="mt-1 space-y-1">
            {history.map((rev, index) => (
              <RevisionRow key={`${rev.at}-${index}`} rev={rev} locale={locale} />
            ))}
          </ul>
        </details>
      ) : null}
      <div className="mt-2">
        <div className="chat-caption text-faint">{t("讨论", "Discussion")}</div>
        <AnnotationList annotations={annotations} locale={locale} t={t} />
        <DiscussionComposer sessionId={sessionId} target={{ kind: "task", tree: tree.id, task: task.id }} refresh={refresh} />
      </div>
    </section>
  );
}

function RevisionRow({
  rev,
  locale,
}: {
  rev: TimelineRevision;
  locale: string;
}) {
  const progress =
    rev.previous_progress !== undefined && formatTimelineProgress(rev.previous_progress) !== formatTimelineProgress(rev.progress)
      ? `${formatTimelineProgress(rev.previous_progress)}% → ${formatTimelineProgress(rev.progress)}%`
      : `${formatTimelineProgress(rev.progress)}%`;
  return (
    <li className="rounded-md bg-panel/40 px-2 py-1 chat-caption text-muted">
      <div className="flex items-center justify-between gap-2 text-faint">
        <span>{formatTime(rev.at, locale)}</span>
        <span>{progress}</span>
      </div>
      {rev.note ? <p className="mt-0.5 text-ink-2 [overflow-wrap:anywhere]">{rev.note}</p> : null}
      {rev.details_preview ? (
        <p className="mt-0.5 text-faint [overflow-wrap:anywhere]">{rev.details_preview}</p>
      ) : null}
    </li>
  );
}

function ReportsView({
  sessionId,
  entry,
  selectedReportId,
  setSelectedReportId,
  annotations,
  refresh,
}: {
  sessionId: string;
  entry: TimelineEntry | undefined;
  selectedReportId: string | null;
  setSelectedReportId: (id: string | null) => void;
  annotations: TimelineAnnotation[];
  refresh: () => void;
}) {
  const t = useT();
  const locale = useLocaleLocale();
  const reports = entry?.reports ?? [];
  const selected = selectedReportId ? reports.find((report) => report.id === selectedReportId) ?? null : null;
  if (selected) {
    return (
      <ReportDetail
        sessionId={sessionId}
        report={selected}
        reports={reports}
        annotations={annotations.filter(
          (ann) => ann.target.kind === "report" && ann.target.report === selected.id,
        )}
        setSelectedReportId={setSelectedReportId}
        refresh={refresh}
        locale={locale}
        t={t}
      />
    );
  }
  if (reports.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <p className="chat-secondary text-muted">{t("还没有报告", "No reports yet")}</p>
        <p className="chat-caption leading-relaxed text-faint">
          {entry?.reportsEnabled
            ? t("智能体工作时会按周期生成定时报告。", "Timed reports are generated while the agent works.")
            : t("定时报告默认关闭，可在「设置 → CLI」中开启。", "Timed reports are off by default; enable them in Settings → CLI.")}
        </p>
        {entry?.lastError ? <p className="chat-caption text-danger">{entry.lastError}</p> : null}
      </div>
    );
  }
  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2.5">
      {entry?.lastError ? <p className="mb-2 chat-caption text-danger">{entry.lastError}</p> : null}
      <ul className="space-y-1.5">
        {reports.map((report) => (
          <li key={report.id}>
            <button
              type="button"
              onClick={() => setSelectedReportId(report.id)}
              className="w-full rounded-xl border border-line bg-panel/40 px-3 py-2 text-left transition hover:border-line-strong hover:bg-panel-strong/50"
            >
              <div className="flex items-center gap-2 chat-caption text-faint">
                <span className="rounded bg-panel-strong px-1.5 py-0.5 text-muted">
                  {t(LEVEL_LABEL[report.level]?.zh ?? `层级 ${report.level + 1}`, LEVEL_LABEL[report.level]?.en ?? `Level ${report.level + 1}`)}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {formatTime(report.start, locale)} – {formatTime(report.end, locale)}
                </span>
                <IconChevronRight size={12} />
              </div>
              <p className="mt-1 line-clamp-2 chat-caption leading-relaxed text-ink-2">
                {report.summary.progress[0] ?? t("（空报告）", "(empty report)")}
              </p>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ReportDetail({
  sessionId,
  report,
  reports,
  annotations,
  setSelectedReportId,
  refresh,
  locale,
  t,
}: {
  sessionId: string;
  report: TimelineReport;
  reports: TimelineReport[];
  annotations: TimelineAnnotation[];
  setSelectedReportId: (id: string | null) => void;
  refresh: () => void;
  locale: string;
  t: (zh: string, en?: string) => string;
}) {
  const [noteOpen, setNoteOpen] = useState(false);
  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2.5">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setSelectedReportId(null)}
          className="flex items-center gap-0.5 rounded px-1 py-0.5 chat-caption text-muted hover:text-ink"
        >
          <IconChevronLeft size={13} />
          {t("报告", "Reports")}
        </button>
        <span className="rounded bg-panel-strong px-1.5 py-0.5 chat-caption text-muted">
          {t(LEVEL_LABEL[report.level]?.zh ?? `层级 ${report.level + 1}`, LEVEL_LABEL[report.level]?.en ?? `Level ${report.level + 1}`)}
        </span>
      </div>
      <p className="mt-1 chat-caption text-faint">
        {formatTime(report.start, locale)} – {formatTime(report.end, locale)}
        {typeof report.tool_count === "number" ? ` · ${report.tool_count} ${t("次工具调用", "tool calls")}` : ""}
      </p>
      <ReportSection title={t("进展", "Progress")} items={report.summary.progress} />
      <ReportSection title={t("待定事项", "Open questions")} items={report.summary.uncertainties} />
      <ReportSection title={t("你可以做的事", "Things you can do")} items={report.summary.user_actions} />
      {report.children && report.children.length > 0 ? (
        <div className="mt-2">
          <div className="chat-caption font-medium text-muted">{t("包含的报告", "Included reports")}</div>
          <ul className="mt-1 space-y-1">
            {report.children.map((id) => {
              const child = reports.find((item) => item.id === id);
              if (!child) return null;
              return (
                <li key={id}>
                  <button
                    type="button"
                    onClick={() => setSelectedReportId(id)}
                    className="flex w-full items-center gap-1.5 rounded-lg border border-line px-2 py-1 text-left chat-caption text-ink-2 hover:bg-panel/60"
                  >
                    <span className="min-w-0 flex-1 truncate">{child.summary.progress[0] ?? id}</span>
                    <IconChevronRight size={11} className="shrink-0 text-faint" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      <div className="mt-3 border-t border-line/70 pt-2">
        <button
          type="button"
          onClick={() => setNoteOpen(!noteOpen)}
          className="rounded-md border border-line px-2 py-0.5 chat-caption text-muted hover:border-line-strong hover:text-ink"
        >
          {t("讨论报告", "Discuss report")}
        </button>
        <AnnotationList annotations={annotations} locale={locale} t={t} />
        {noteOpen ? (
          <DiscussionComposer
            sessionId={sessionId}
            target={{ kind: "report", report: report.id }}
            refresh={refresh}
          />
        ) : null}
      </div>
    </div>
  );
}

function ReportSection({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <section className="mt-2">
      <h4 className="chat-caption font-medium text-muted">{title}</h4>
      <ul className="mt-1 space-y-1">
        {items.map((item) => (
          <li key={item} className="chat-caption leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
            {item}
          </li>
        ))}
      </ul>
    </section>
  );
}

function TaskRows({
  tree,
  collapsed,
  onToggle,
  selectedTaskId,
  onSelectTask,
  annotations,
  refresh,
  onChangePriority,
}: {
  tree: TimelineTree;
  collapsed: Record<string, boolean>;
  onToggle: (id: string) => void;
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
  annotations: TimelineAnnotation[];
  refresh: () => void;
  onChangePriority: (taskId: string, priority: string) => void;
}) {
  const roots = useMemo(() => buildTimelineTree(tree.tasks), [tree.tasks]);
  return (
    <ul className="space-y-0.5">
      {roots.map((node) => (
        <TaskRow
          key={node.task.id}
          node={node}
          depth={0}
          collapsed={collapsed}
          onToggle={onToggle}
          selectedTaskId={selectedTaskId}
          onSelectTask={onSelectTask}
          annotations={annotations}
          refresh={refresh}
          onChangePriority={onChangePriority}
        />
      ))}
    </ul>
  );
}

function TaskRow({
  node,
  depth,
  collapsed,
  onToggle,
  selectedTaskId,
  onSelectTask,
  annotations,
  refresh,
  onChangePriority,
}: {
  node: TimelineTaskNode;
  depth: number;
  collapsed: Record<string, boolean>;
  onToggle: (id: string) => void;
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
  annotations: TimelineAnnotation[];
  refresh: () => void;
  onChangePriority: (taskId: string, priority: string) => void;
}) {
  const t = useT();
  const task = node.task;
  const nested = node.children.length > 0;
  const closed = collapsed[task.id] === true;
  const selected = selectedTaskId === task.id;
  const openCount = annotations.filter(
    (ann) =>
      ann.reply === null &&
      ann.target.kind === "task" &&
      ann.target.task === task.id,
  ).length;
  return (
    <li>
      <div
        className={`rounded-lg px-2 py-1.5 transition ${selected ? "bg-brand-soft/30" : "hover:bg-panel/50"}`}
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
              <button
                type="button"
                onClick={() => onSelectTask(task.id)}
                className={`min-w-0 text-left chat-secondary leading-snug [overflow-wrap:anywhere] ${
                  task.status === "done" ? "text-faint" : task.status === "active" ? "text-ink" : "text-ink-2"
                } hover:underline`}
                aria-expanded={selected}
              >
                {task.title}
              </button>
              <TimelineStatusPill status={task.status} />
              <span className="inline-flex shrink-0 items-center gap-1">
                <span className="chat-caption text-faint">{t("优先级", "Priority")}</span>
                <PrioritySelect
                  value={task.priority ?? ""}
                  effective={task.effective_priority}
                  label={t(`${task.title} 优先级`, `${task.title} priority`)}
                  onChange={(value) => onChangePriority(task.id, value)}
                />
              </span>
              {openCount > 0 ? (
                <span className="shrink-0 chat-caption text-brand">{t(`${openCount} 条讨论`, `${openCount} notes`)}</span>
              ) : null}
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
          </div>
        </div>
      </div>
      {nested && !closed ? (
        <ul className="ml-3 border-l border-line/80 pl-1">
          {node.children.map((child) => (
            <TaskRow
              key={child.task.id}
              node={child}
              depth={depth + 1}
              collapsed={collapsed}
              onToggle={onToggle}
              selectedTaskId={selectedTaskId}
              onSelectTask={onSelectTask}
              annotations={annotations}
              refresh={refresh}
              onChangePriority={onChangePriority}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
