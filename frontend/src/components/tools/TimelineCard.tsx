import { useContext, useMemo } from "react";
import type { ToolItem } from "../../lib/model";
import { useLocale, useT } from "../../lib/i18n";
import {
  buildTimelineTree,
  formatTimelineProgress,
  formatTimelineWeight,
  parseTimelinePullResult,
  parseTimelineReadResult,
  parseTimelineReplyResult,
  parseTimelineTreeResult,
  timelineInputText,
  timelineReceiptOf,
  timelineStatusLabel,
  type TimelinePullTask,
  type TimelineToolTree,
  type TimelineTaskNode,
} from "../../lib/timeline";
import { describeToolInput } from "../../lib/toolInput";
import { toolLabel } from "../../lib/tools";
import type { TimelineTask } from "../../transport/types";
import { IconChevronRight, IconTimeline } from "../common/Icons";
import { InputBody } from "../permission/InputBody";
import { TimelineProgress } from "../timeline/TimelineProgress";
import { TimelineStatusPill } from "../timeline/TimelineStatusPill";
import { PANEL_BOX, ToolResultBlock } from "./McpBody";
import { ToolShell, type ToolStatus } from "./ToolShell";
import { OpenTimelineContext } from "../chat/openTimeline";

type T = (zh: string, en?: string) => string;

function runningOrFailed(
  item: ToolItem,
  t: T,
  runningZh: string,
  runningEn: string,
): ToolStatus | null {
  if (item.result === undefined) {
    return { label: t(runningZh, runningEn), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  return null;
}

/**
 * 时间线工具卡片的入参区。
 *
 * 仍走 `describeToolInput` 的按形状摊开，只为时间线字段补一套人话标签——
 * 这样 schema 以后加字段也会出现在这里，卡片不会吞参数。
 */
function TimelineParams({ item }: { item: ToolItem }) {
  const t = useT();
  const locale = useLocale();
  const parts = useMemo(
    () =>
      describeToolInput(item.input, t, locale, {
        keepDescription: true,
        labels: {
          action: t("动作", "Action"),
          title: t("标题", "Title"),
          description: t("说明", "Description"),
          id: t("ID", "ID"),
          tree: t("任务树", "Tree"),
          task: t("任务", "Task"),
          status: t("状态", "Status"),
          limit: t("数量上限", "Limit"),
          tasks: t("任务", "Tasks"),
        },
      }),
    [item.input, t, locale],
  );
  if (parts.length === 0) return null;
  return <InputBody parts={parts} tone="neutral" className="space-y-1.5" />;
}

function EmptyBox({ children }: { children: string }) {
  return <div className={`${PANEL_BOX} px-3 py-2 chat-caption text-muted`}>{children}</div>;
}

function TimelineTreeSummaryPanel({
  tree,
  showDescription = false,
}: {
  tree: TimelineToolTree;
  showDescription?: boolean;
}) {
  const t = useT();
  return (
    <div className={`${PANEL_BOX} space-y-2 px-3 py-2.5`}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate chat-secondary font-medium text-ink" title={tree.title || tree.id}>
          {tree.title || tree.id}
        </span>
        <TimelineStatusPill status={tree.status} />
        <span className="shrink-0 chat-caption tabular-nums text-muted">{formatTimelineProgress(tree.progress)}%</span>
      </div>
      {showDescription && tree.description ? (
        <p className="chat-caption leading-relaxed text-muted [overflow-wrap:anywhere]">{tree.description}</p>
      ) : null}
      <TimelineProgress
        value={tree.progress}
        status={tree.status}
        parts={tree.parts}
        label={t("任务树进度", "Task tree progress")}
      />
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 chat-caption text-muted">
        <span>
          {t(
            `${tree.counts.done}/${tree.counts.total} 项任务已完成`,
            `${tree.counts.done}/${tree.counts.total} tasks done`,
          )}
        </span>
        <span className="flex items-center gap-2">
          {tree.counts.blocked > 0 ? (
            <span className="text-danger">
              {t(`${tree.counts.blocked} 项阻塞`, `${tree.counts.blocked} blocked`)}
            </span>
          ) : null}
          {tree.counts.paused > 0 ? (
            <span className="text-warn">{t(`${tree.counts.paused} 项暂停`, `${tree.counts.paused} paused`)}</span>
          ) : null}
        </span>
      </div>
    </div>
  );
}

function TimelineTreeList({ trees, activeId }: { trees: TimelineToolTree[]; activeId: string }) {
  const t = useT();
  if (trees.length <= 1) return null;
  return (
    <div className={`${PANEL_BOX} px-3 py-2`}>
      <div className="chat-caption text-faint">
        {t(`全部任务树（${trees.length}）`, `All task trees (${trees.length})`)}
      </div>
      <ul className="mt-1 space-y-1">
        {trees.map((tree) => (
          <li key={tree.id || tree.title} className="flex min-w-0 items-center gap-2 chat-caption">
            <span className={`min-w-0 flex-1 truncate ${tree.id === activeId ? "text-ink" : "text-ink-2"}`}>
              {tree.title || tree.id}
            </span>
            {tree.id === activeId ? (
              <span className="shrink-0 rounded bg-brand-soft px-1 py-0.5 text-brand">{t("当前", "Active")}</span>
            ) : null}
            <TimelineStatusPill status={tree.status} />
            <span className="shrink-0 tabular-nums text-muted">{formatTimelineProgress(tree.progress)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TimelineTaskRow({ task, depth }: { task: TimelineTask; depth: number }) {
  const t = useT();
  return (
    <li style={{ paddingLeft: `${depth * 14}px` }}>
      <div className="flex min-w-0 items-start gap-1.5 chat-caption leading-snug">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-ink-2">
          {task.title || task.id}
          {task.note ? <span className="text-faint"> · {task.note}</span> : null}
        </span>
        {task.group ? <span className="shrink-0 text-faint">{t("分组", "Group")}</span> : null}
        {!task.group && task.done[1] > 0 ? (
          <span className="shrink-0 tabular-nums text-faint">
            {task.done[0]}/{task.done[1]}
          </span>
        ) : null}
        <TimelineStatusPill status={task.status} />
        <span className="shrink-0 tabular-nums text-muted">{formatTimelineProgress(task.progress)}%</span>
      </div>
    </li>
  );
}

function TimelineTaskTreeNode({ node, depth }: { node: TimelineTaskNode; depth: number }) {
  return (
    <>
      <TimelineTaskRow task={node.task} depth={depth} />
      {node.children.map((child) => (
        <TimelineTaskTreeNode key={child.task.id} node={child} depth={depth + 1} />
      ))}
    </>
  );
}

function TimelineTaskList({ tasks, empty }: { tasks: TimelineTask[]; empty: string }) {
  const roots = useMemo(() => buildTimelineTree(tasks), [tasks]);
  if (roots.length === 0) return <EmptyBox>{empty}</EmptyBox>;
  return (
    <div className={`${PANEL_BOX} px-3 py-2`}>
      <ul className="thin-scroll max-h-80 space-y-1 overflow-y-auto">
        {roots.map((node) => (
          <TimelineTaskTreeNode key={node.task.id} node={node} depth={0} />
        ))}
      </ul>
    </div>
  );
}

function PullTaskRow({ task }: { task: TimelinePullTask }) {
  return (
    <li className="flex min-w-0 items-start gap-1.5 chat-caption leading-snug">
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-ink-2">
        {task.title || task.id}
        {task.note ? <span className="text-faint"> · {task.note}</span> : null}
      </span>
      {task.done[1] > 0 ? (
        <span className="shrink-0 tabular-nums text-faint">
          {task.done[0]}/{task.done[1]}
        </span>
      ) : null}
      <TimelineStatusPill status={task.status} />
      <span className="shrink-0 tabular-nums text-muted">{formatTimelineProgress(task.progress)}%</span>
    </li>
  );
}

function TimelineTaskDetail({ task, tree }: { task: TimelineTask; tree: TimelineToolTree | null }) {
  const t = useT();
  return (
    <div className={`${PANEL_BOX} space-y-2 px-3 py-2.5`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1 chat-secondary font-medium text-ink [overflow-wrap:anywhere]">
          {task.title || task.id}
        </span>
        <TimelineStatusPill status={task.status} />
        <span className="shrink-0 chat-caption tabular-nums text-muted">
          {formatTimelineProgress(task.progress)}%
        </span>
      </div>
      <TimelineProgress value={task.progress} status={task.status} parts={task.parts} label={t("任务进度", "Task progress")} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 chat-caption text-faint">
        {tree ? <span>{tree.title || tree.id}</span> : null}
        <span className="font-mono">{task.id}</span>
        {task.done[1] > 0 ? (
          <span>{t(`完成 ${task.done[0]}/${task.done[1]} 步`, `${task.done[0]}/${task.done[1]} steps`)}</span>
        ) : null}
        {task.weight !== 1 ? (
          <span>{t(`权重 ×${formatTimelineWeight(task.weight)}`, `weight ×${formatTimelineWeight(task.weight)}`)}</span>
        ) : null}
        {task.group ? <span>{t("分组", "Group")}</span> : null}
      </div>
      {task.description ? (
        <p className="chat-caption leading-relaxed text-muted [overflow-wrap:anywhere]">{task.description}</p>
      ) : null}
      {task.note ? (
        <p className="chat-caption leading-relaxed text-muted [overflow-wrap:anywhere]">
          {t(`备注：${task.note}`, `Note: ${task.note}`)}
        </p>
      ) : null}
      {task.details ? (
        <details>
          <summary className="cursor-pointer chat-caption text-faint hover:text-muted">{t("详情", "Details")}</summary>
          <p className="mt-1 whitespace-pre-wrap chat-caption leading-relaxed text-muted [overflow-wrap:anywhere]">
            {task.details}
          </p>
        </details>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------- timeline_tree */

export function timelineTreeTitle(item: ToolItem, t: T): string {
  return toolLabel(item.name, t);
}

export function timelineTreeStatus(item: ToolItem, t: T): ToolStatus {
  const pending = runningOrFailed(item, t, "处理中…", "Updating…");
  if (pending) return pending;
  const action = timelineInputText(item.input, "action");
  if (action === "select") {
    return { label: t("已选择", "Selected"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  if (action === "start") {
    return { label: t("已创建", "Created"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  return { label: t("已完成", "Done"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function TimelineTreeBody({ item }: { item: ToolItem }) {
  const t = useT();
  const parsed = parseTimelineTreeResult(item.result);
  let content = null;
  if (item.result === undefined) {
    content = null;
  } else if (!parsed) {
    content = <ToolResultBlock item={item} text={item.result} />;
  } else if (!parsed.tree && parsed.trees.length === 0) {
    content = <EmptyBox>{t("还没有任务树。", "No task tree yet.")}</EmptyBox>;
  } else {
    const trees = parsed.trees.length > 0 ? parsed.trees : parsed.tree ? [parsed.tree] : [];
    content = (
      <>
        {parsed.tree ? <TimelineTreeSummaryPanel tree={parsed.tree} showDescription /> : null}
        <TimelineTreeList trees={trees} activeId={parsed.activeTreeId || parsed.tree?.id || ""} />
      </>
    );
  }
  return (
    <div className="space-y-2 px-3 py-2.5">
      <TimelineParams item={item} />
      {content}
    </div>
  );
}

export function TimelineTreeCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconTimeline size={14} />}
      title={timelineTreeTitle(item, t)}
      status={timelineTreeStatus(item, t)}
      titleHint={item.name}
    >
      <TimelineTreeBody item={item} />
    </ToolShell>
  );
}

/* ------------------------------------------------------- timeline_read */

export function timelineReadTitle(item: ToolItem, t: T): string {
  return toolLabel(item.name, t);
}

export function timelineReadStatus(item: ToolItem, t: T): ToolStatus {
  const pending = runningOrFailed(item, t, "读取中…", "Reading…");
  if (pending) return pending;
  return { label: t("已读取", "Read"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function TimelineReadBody({ item }: { item: ToolItem }) {
  const t = useT();
  const parsed = parseTimelineReadResult(item.result);
  let content = null;
  if (item.result === undefined) {
    content = null;
  } else if (!parsed) {
    content = <ToolResultBlock item={item} text={item.result} />;
  } else if (parsed.kind === "task") {
    content = <TimelineTaskDetail task={parsed.task} tree={parsed.tree} />;
  } else if (parsed.kind === "filter") {
    content = (
      <>
        {parsed.tree ? <TimelineTreeSummaryPanel tree={parsed.tree} /> : null}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 chat-caption text-faint">
          <span>{t(`匹配 ${parsed.total} 项任务`, `${parsed.total} tasks matched`)}</span>
          {parsed.hasMore ? (
            <span className="text-warn">
              {t(`仅显示前 ${parsed.tasks.length} 项`, `Showing first ${parsed.tasks.length}`)}
            </span>
          ) : null}
        </div>
        <TimelineTaskList
          tasks={parsed.tasks}
          empty={t("没有符合条件的任务。", "No matching tasks.")}
        />
      </>
    );
  } else {
    const trees = parsed.trees.length > 0 ? parsed.trees : parsed.tree ? [parsed.tree] : [];
    if (!parsed.tree && trees.length === 0) {
      content = <EmptyBox>{t("还没有任务树。", "No task tree yet.")}</EmptyBox>;
    } else {
      content = (
        <>
          {parsed.tree ? <TimelineTreeSummaryPanel tree={parsed.tree} showDescription /> : null}
          {parsed.tree ? (
            <TimelineTaskList
              tasks={parsed.tree.tasks ?? []}
              empty={t("任务树还是空的。", "The task tree is empty.")}
            />
          ) : null}
          <TimelineTreeList trees={trees} activeId={parsed.activeTreeId || parsed.tree?.id || ""} />
        </>
      );
    }
  }
  return (
    <div className="space-y-2 px-3 py-2.5">
      <TimelineParams item={item} />
      {content}
    </div>
  );
}

export function TimelineReadCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconTimeline size={14} />}
      title={timelineReadTitle(item, t)}
      status={timelineReadStatus(item, t)}
      titleHint={item.name}
    >
      <TimelineReadBody item={item} />
    </ToolShell>
  );
}

/* ------------------------------------------------------- timeline_pull */

export function timelinePullTitle(item: ToolItem, t: T): string {
  return toolLabel(item.name, t);
}

export function timelinePullStatus(item: ToolItem, t: T): ToolStatus {
  const pending = runningOrFailed(item, t, "检查中…", "Checking…");
  if (pending) return pending;
  return { label: t("已检查", "Checked"), className: "bg-panel-strong text-muted", tone: "ok" };
}

function pullNextLabel(next: string, t: T): string {
  switch (next) {
    case "work":
      return t("继续完成未完成任务", "Continue unfinished work");
    case "recheck-blocked":
      return t("检查阻塞的任务", "Recheck blocked tasks");
    case "paused":
      return t("还有暂停中的任务", "Paused tasks remain");
    case "done":
      return t("任务已全部完成", "All tasks are done");
    case "plan":
      return t("暂无任务可执行，先规划", "Nothing to run; plan first");
    default:
      return next;
  }
}

export function TimelinePullBody({ item }: { item: ToolItem }) {
  const t = useT();
  const parsed = parseTimelinePullResult(item.result);
  let content = null;
  if (item.result === undefined) {
    content = null;
  } else if (!parsed) {
    content = <ToolResultBlock item={item} text={item.result} />;
  } else if (!parsed.tree && parsed.tasks.length === 0) {
    content = <EmptyBox>{t("还没有任务树。", "No task tree yet.")}</EmptyBox>;
  } else {
    content = (
      <>
        {parsed.tree ? <TimelineTreeSummaryPanel tree={parsed.tree} /> : null}
        <div className={`${PANEL_BOX} space-y-1.5 px-3 py-2`}>
          <div className="flex min-w-0 items-center gap-2 chat-secondary">
            <span className="min-w-0 flex-1 text-ink [overflow-wrap:anywhere]">
              {pullNextLabel(parsed.next, t)}
            </span>
            {parsed.total > 0 ? (
              <span className="shrink-0 chat-caption text-muted">
                {t(`待办 ${parsed.total} 项`, `${parsed.total} to do`)}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 chat-caption text-faint">
            <span>
              {t(
                `${parsed.counts.done}/${parsed.counts.total} 项完成`,
                `${parsed.counts.done}/${parsed.counts.total} done`,
              )}
            </span>
            {parsed.counts.blocked > 0 ? (
              <span className="text-danger">
                {t(`${parsed.counts.blocked} 项阻塞`, `${parsed.counts.blocked} blocked`)}
              </span>
            ) : null}
            {parsed.counts.paused > 0 ? (
              <span className="text-warn">
                {t(`${parsed.counts.paused} 项暂停`, `${parsed.counts.paused} paused`)}
              </span>
            ) : null}
          </div>
        </div>
        {parsed.tasks.length > 0 ? (
          <div className={`${PANEL_BOX} px-3 py-2`}>
            <ul className="thin-scroll max-h-80 space-y-1 overflow-y-auto">
              {parsed.tasks.map((task) => (
                <PullTaskRow key={task.id} task={task} />
              ))}
            </ul>
            {parsed.hasMore ? (
              <p className="mt-1.5 chat-caption text-faint">
                {t(
                  `仅显示前 ${parsed.tasks.length} 项，共 ${parsed.total} 项`,
                  `Showing first ${parsed.tasks.length} of ${parsed.total}`,
                )}
              </p>
            ) : null}
          </div>
        ) : null}
      </>
    );
  }
  return (
    <div className="space-y-2 px-3 py-2.5">
      <TimelineParams item={item} />
      {content}
    </div>
  );
}

export function TimelinePullCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconTimeline size={14} />}
      title={timelinePullTitle(item, t)}
      status={timelinePullStatus(item, t)}
      titleHint={item.name}
    >
      <TimelinePullBody item={item} />
    </ToolShell>
  );
}

/* ------------------------------------------------------- timeline_tasks（自带修改回执） */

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

/* ------------------------------------------------------- timeline_reply */

export function timelineReplyTitle(item: ToolItem, t: T): string {
  return toolLabel(item.name, t);
}

export function timelineReplyStatus(item: ToolItem, t: T): ToolStatus {
  const pending = runningOrFailed(item, t, "回复中…", "Replying…");
  if (pending) return pending;
  const parsed = parseTimelineReplyResult(item.result);
  if (parsed?.planState) {
    return { label: t("已回复", "Replied"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  return { label: t("已保存", "Saved"), className: "bg-panel-strong text-muted", tone: "ok" };
}

function replyPlanStateLabel(state: string, t: T): string {
  switch (state) {
    case "applied":
      return t("计划已更新", "Plan updated");
    case "completed":
      return t("任务已完成", "Task completed");
    case "answered":
      return t("已回复，状态未变", "Replied, unchanged");
    case "superseded":
      return t("已被新请求替代", "Superseded");
    case "unavailable":
      return t("任务已不在计划中", "Task unavailable");
    default:
      return t("等待确认", "Awaiting confirmation");
  }
}

export function TimelineReplyBody({ item }: { item: ToolItem }) {
  const t = useT();
  const parsed = parseTimelineReplyResult(item.result);
  const id = timelineInputText(item.input, "id") || parsed?.annotation || "";
  const text = timelineInputText(item.input, "text");
  if (item.result !== undefined && (!parsed || item.isError)) {
    return (
      <div className="space-y-2 px-3 py-2.5">
        <TimelineParams item={item} />
        <ToolResultBlock item={item} text={item.result} />
      </div>
    );
  }
  return (
    <div className="space-y-2 px-3 py-2.5">
      <div className={`${PANEL_BOX} space-y-1.5 px-3 py-2`}>
        <div className="flex min-w-0 items-center gap-2 chat-caption text-faint">
          <span className="shrink-0">{t("回复引用", "Reply ref")}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-muted" title={id}>
            {id || "—"}
          </span>
          {parsed ? (
            <span className="shrink-0 rounded bg-panel-strong px-1.5 py-0.5 text-muted">
              {parsed.planState
                ? replyPlanStateLabel(parsed.planState, t)
                : t("已保存", "Saved")}
            </span>
          ) : (
            <span className="shrink-0 text-muted">{t("保存中…", "Saving…")}</span>
          )}
        </div>
        {text ? (
          <p className="chat-secondary leading-relaxed text-ink [overflow-wrap:anywhere]">{text}</p>
        ) : null}
      </div>
      {parsed?.planState ? (
        <p className="px-1 chat-caption text-faint">
          {t(
            "回复已保存；暂停 / 继续请求的状态由任务树更新自动推导。",
            "The reply is saved; pause/resume state is derived from the task tree.",
          )}
        </p>
      ) : null}
    </div>
  );
}

export function TimelineReplyCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconTimeline size={14} />}
      title={timelineReplyTitle(item, t)}
      status={timelineReplyStatus(item, t)}
      titleHint={item.name}
    >
      <TimelineReplyBody item={item} />
    </ToolShell>
  );
}
