// CLI 内置工具（非 MCP）的几张卡片：唤醒 / 定时任务 / 后台任务与监视 / 工作流 /
// 发消息 / 工作树。数据解析全在 `lib/cliTools`（纯函数、带单测），这里只负责画。
//
// 为什么值得专属卡片：这几条原本全落兜底卡片，于是
//   - `ScheduleWakeup` 的 `{delaySeconds: 180, noop: true, prompt, reason}` 摊成一块
//     花括号 JSON，而读者要的只是「几分钟后唤醒」与那句 reason；
//   - `CronCreate` 的结果是 `Scheduled recurring job fcc85d07 (Every hour at :07). Next
//     run: Dec 15 3:37am.`——人话藏在英文段落里，卡片能把它摆成「名 + 规则 + 下次」；
//   - `Workflow` 的 `script` 是整份 JS（一段「花括号里塞了 200 行代码」），名字与
//     `meta` 说明才是「这一步在干什么」；
//   - `SendMessage` 的结果是 `{"success":true,"pin":{…}}` 一整块 JSON，读者要的是
//     收件人 + 结果（恢复 / 排队 / 失败原因）。
//
// **状态词都从实测结果来**（2.1.346）：没有结果时写「…中」，失败看 `isError`；结构化
// 字段报 `success: false` 而 `isError` 仍是 false（`SendMessage` 实测就是这样），
// 那一档按「失败」画。
import type { ToolItem } from "../../lib/model";
import {
  CLI_TOOL_NAMES,
  unwrapToolError,
  cronCreateOf,
  findingsOf,
  type FindingInfo,
  type FindingsInfo,
  cronDeleteIdOf,
  cronListOf,
  monitorOf,
  sendMessageOf,
  taskStopOf,
  wakeOf,
  workflowOf,
  worktreeOf,
  type CronJobInfo,
} from "../../lib/cliTools";
import { clockTime } from "../../lib/labels";
import { Collapsible } from "../common/Collapsible";
import { IconAlert, IconClock, IconGitBranch, IconMonitor, IconSend, IconStop, IconTarget } from "../common/Icons";
import { ToolFileRow } from "./ToolFileRow";
import { useLocale, useT } from "../../lib/i18n";
import { PANEL_BOX, ToolOptionRow, ToolResultBlock, ToolSourceBlock, ToolUnknownBlock } from "./McpBody";
import { ToolImages } from "./ToolImages";
import { ToolShell, type ToolStatus } from "./ToolShell";
import { useMemo } from "react";

type T = (zh: string, en?: string) => string;
type L = "zh" | "en";

/**
 * 结果文本（给 `ToolResultBlock` 用）。
 *
 * 失败结果在 CLI 那边通常包着 `<tool_use_error>…</tool_use_error>`，直接摆出来
 * 正文就是一句 XML；统一在这里剥掉。结果还没回来时给空串。
 */
function resultText(item: ToolItem): string {
  return item.result === undefined ? "" : unwrapToolError(item.result);
}

/* ------------------------------------------------------------- ScheduleWakeup */

export function wakeTitle(item: ToolItem, t: T): string {
  const w = wakeOf(item);
  if (w.stop) return t("结束动态循环", "Stop loop");
  return w.noop ? t("安排下次唤醒 · 无变化", "Next wakeup · no change") : t("安排下次唤醒", "Schedule wakeup");
}

/**
 * 紧凑行的摘要：模型自己写的那句 `reason`（为什么选这个间隔）。
 *
 * `ToolRegistration.summary` 不接 `t`（与 `browserSummary` / `webSummary` 同一档），
 * 所以这里不能拼中文词（`3 分后` 那种）——`reason` 恰恰是模型写好的自然语言，
 * 信息量最高。
 */
export function wakeSummary(item: ToolItem): string {
  const w = wakeOf(item);
  if (w.stop) return "";
  return w.reason;
}

export function wakeStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("安排中…", "Scheduling…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  return { label: wakeOf(item).stop ? t("已结束", "Stopped") : t("已安排", "Scheduled"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function WakeBody({ item }: { item: ToolItem }) {
  const t = useT();
  const locale: L = useLocale() === "en" ? "en" : "zh";
  const w = wakeOf(item);
  return (
    <div className="space-y-2 px-3 py-2.5">
      {w.stop ? (
        <div className={`${PANEL_BOX} px-3 py-2 chat-secondary text-ink-2`}>
          {w.cancelledWakeups !== undefined && w.cancelledWakeups > 0
            ? t(`取消了 ${w.cancelledWakeups} 个待唤醒。`, `Cancelled ${w.cancelledWakeups} pending wakeups.`)
            : t("动态循环已结束。固定间隔的 /loop 要靠 CronDelete 取消。", "The dynamic loop is stopped. A fixed-interval /loop needs CronDelete.")}
        </div>
      ) : (
        <>
          <div className={`${PANEL_BOX} flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2`}>
            {w.scheduledFor !== undefined && (
              <span className="chat-secondary text-ink-2">
                {t(`唤醒于 ${clockTime(w.scheduledFor, locale)}`, `Wakes at ${clockTime(w.scheduledFor, locale)}`)}
              </span>
            )}
            {w.wasClamped && w.clampedDelaySeconds !== undefined && (
              <span className="chat-caption text-warn">
                {t(`请求 ${w.delaySeconds}s，实际夹到 ${w.clampedDelaySeconds}s`, `Requested ${w.delaySeconds}s, clamped to ${w.clampedDelaySeconds}s`)}
              </span>
            )}
          </div>
          {w.reason !== "" && <p className="chat-secondary leading-relaxed text-ink-2">{w.reason}</p>}
          {w.prompt !== "" && <ToolSourceBlock label={t("到点重放的输入", "Prompt replayed on wake")} code={w.prompt} />}
        </>
      )}
      {item.result !== undefined && item.isError && <ToolResultBlock item={item} text={resultText(item)} />}
    </div>
  );
}

export function WakeCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconClock size={14} />}
      title={wakeTitle(item, t)}
      subtitle={wakeSummary(item) || undefined}
      status={wakeStatus(item, t)}
      titleHint={item.name}
    >
      <WakeBody item={item} />
    </ToolShell>
  );
}

/* ------------------------------------------- 会话内定时任务（Cron*，不是 schedule_*） */

function cronRow(job: CronJobInfo, t: T, locale: L) {
  const rule = job.humanSchedule || job.cron;
  return (
    <li key={job.id} className={`${PANEL_BOX} px-3 py-2`}>
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="min-w-0 truncate chat-reading font-medium text-ink">{job.prompt || t("（空 prompt）", "(empty prompt)")}</span>
        <span className="ml-auto shrink-0 chat-caption text-faint">{job.recurring ? t("重复", "Recurring") : t("一次性", "One-shot")}</span>
      </div>
      <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 chat-caption text-faint">
        <span>{rule}</span>
        {job.nextFireAt !== undefined && <span>{t(`下次 ${clockTime(job.nextFireAt, locale)}`, `Next ${clockTime(job.nextFireAt, locale)}`)}</span>}
        <span className="font-mono">{job.id}</span>
      </div>
    </li>
  );
}

/** 标题：`新建定时任务 检查构建状态` / `列出定时任务 · 2 条` / `删除定时任务 fcc85d07`。 */
export function cronTitle(item: ToolItem, t: T): string {
  if (item.name === CLI_TOOL_NAMES.cronCreate) {
    const job = cronCreateOf(item);
    const rule = job?.humanSchedule || job?.cron || "";
    return rule !== "" ? `${t("新建定时任务", "New cron job")} · ${rule}` : t("新建定时任务", "New cron job");
  }
  if (item.name === CLI_TOOL_NAMES.cronList) {
    const jobs = cronListOf(item);
    return jobs.length > 0 ? t(`定时任务 · ${jobs.length} 条`, `Cron jobs · ${jobs.length}`) : t("列出定时任务", "List cron jobs");
  }
  const id = cronDeleteIdOf(item);
  return id !== "" ? `${t("删除定时任务", "Delete cron job")} ${id}` : t("删除定时任务", "Delete cron job");
}

/** 摘要：新建写那句 prompt（上面规则进标题了）。 */
export function cronSummary(item: ToolItem): string {
  if (item.name !== CLI_TOOL_NAMES.cronCreate) return "";
  const job = cronCreateOf(item);
  return job?.prompt ?? "";
}

export function cronStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("处理中…", "Working…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  if (item.name === CLI_TOOL_NAMES.cronCreate) {
    return { label: t("已创建", "Created"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  if (item.name === CLI_TOOL_NAMES.cronDelete) {
    return { label: t("已取消", "Cancelled"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  return { label: t("已读取", "Loaded"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function CronBody({ item }: { item: ToolItem }) {
  const t = useT();
  const locale: L = useLocale() === "en" ? "en" : "zh";
  if (item.name === CLI_TOOL_NAMES.cronCreate) {
    const job = cronCreateOf(item);
    if (!job) return <div className="px-3 py-2.5"><ToolResultBlock item={item} text={resultText(item)} /></div>;
    return (
      <div className="space-y-2 px-3 py-2.5">
        {job.prompt !== "" && <ToolSourceBlock label={t("到点发给模型", "Prompt on fire")} code={job.prompt} />}
        <ToolResultBlock item={item} text={resultText(item)} />
      </div>
    );
  }
  if (item.name === CLI_TOOL_NAMES.cronList) {
    const jobs = cronListOf(item);
    if (jobs.length === 0) {
      return <div className="px-3 py-2.5"><ToolResultBlock item={item} text={resultText(item)} /></div>;
    }
    return <ul className="space-y-1.5 px-3 py-2.5">{jobs.map((job) => cronRow(job, t, locale))}</ul>;
  }
  // CronDelete：只有一行结果（`Cancelled job fcc85d07.`）
  return <div className="px-3 py-2.5"><ToolResultBlock item={item} text={resultText(item)} /></div>;
}

export function CronCard({ item }: { item: ToolItem }) {
  const t = useT();
  const rule = item.name === CLI_TOOL_NAMES.cronCreate ? (cronCreateOf(item)?.humanSchedule ?? "") : "";
  const hasSubtitle = rule !== "" && cronSummary(item) !== "";
  return (
    <ToolShell
      item={item}
      icon={<IconClock size={14} />}
      title={cronTitle(item, t)}
      subtitle={hasSubtitle ? cronSummary(item) : undefined}
      status={cronStatus(item, t)}
      titleHint={item.name}
    >
      <CronBody item={item} />
    </ToolShell>
  );
}

/* ---------------------------------------------------------------- Monitor */

/** 标题：`监视「测试监视」`。 */
export function monitorTitle(item: ToolItem, t: T): string {
  const m = monitorOf(item);
  return m.description !== "" ? `${t("监视", "Monitor")}「${m.description}」` : t("监视后台输出", "Monitor output");
}

export function monitorSummary(item: ToolItem): string {
  const m = monitorOf(item);
  return m.taskId !== "" ? `task ${m.taskId}` : "";
}

export function monitorStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("启动中…", "Starting…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  return { label: t("已启动", "Started"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function MonitorBody({ item }: { item: ToolItem }) {
  const t = useT();
  const m = monitorOf(item);
  const options = [
    ...(m.timeoutMs !== undefined ? [{ key: "timeout_ms", value: String(m.timeoutMs) }] : []),
    ...(m.taskId !== "" ? [{ key: "task", value: m.taskId }] : []),
  ];
  return (
    <div className="space-y-2 px-3 py-2.5">
      {m.command !== "" && <ToolSourceBlock label={t("监视命令", "Watched command")} code={m.command} lang="bash" />}
      {m.wsUrl !== "" && (
        <div className={`${PANEL_BOX} px-3 py-2 font-mono chat-caption text-muted break-all`}>{m.wsUrl}</div>
      )}
      <ToolOptionRow options={options} />
      <ToolResultBlock item={item} text={resultText(item)} />
    </div>
  );
}

export function MonitorCard({ item }: { item: ToolItem }) {
  const t = useT();
  const sub = monitorSummary(item);
  return (
    <ToolShell
      item={item}
      icon={<IconMonitor size={14} />}
      title={monitorTitle(item, t)}
      subtitle={sub !== "" ? sub : undefined}
      status={monitorStatus(item, t)}
      titleHint={item.name}
    >
      <MonitorBody item={item} />
    </ToolShell>
  );
}

/* ---------------------------------------------------------------- TaskStop */

export function taskStopTitle(item: ToolItem, t: T): string {
  const info = taskStopOf(item, t);
  const id = info.taskId;
  if (item.result === undefined) return t("结束任务", "Stop task");
  if (!info.stopped) return t("结束任务 · 失败", "Stop task · failed");
  return id !== "" ? `${t("结束任务", "Stop task")} ${id}` : t("结束任务", "Stop task");
}

export function taskStopSummary(item: ToolItem): string {
  const info = taskStopOf(item);
  return info.command.split("\n").find((l) => l.trim())?.trim() ?? info.taskType;
}

export function taskStopStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("停止中…", "Stopping…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  const info = taskStopOf(item, t);
  if (!info.stopped) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  return { label: t("已停止", "Stopped"), className: "bg-panel-strong text-muted", tone: "ok" };
}

/**
 * `TaskStop` 的正文。
 *
 * 结果不是一整块 JSON：`{message, task_id, task_type, command}` 四个字段各有去处——
 * 命令原文（`command`）已经在上面那一块里、任务类型（`task_type`）是「停的是什么」、
 * `message` 是结果那句话。**`task_id` 不另起一行**：标题里已经写了。
 */
export function TaskStopBody({ item }: { item: ToolItem }) {
  const t = useT();
  const info = taskStopOf(item, t);
  const rows = [
    ...(info.taskTypeLabel !== "" ? [{ key: "type", value: info.taskTypeLabel }] : []),
    ...(info.taskId !== "" ? [{ key: "task", value: info.taskId }] : []),
  ];
  return (
    <div className="space-y-2 px-3 py-2.5">
      {info.command !== "" && <ToolSourceBlock label={t("被停止的命令", "Stopped command")} code={info.command} lang="bash" />}
      {rows.length > 0 && <ToolOptionRow options={rows} />}
      {info.message !== "" && (
        <div
          className={`${PANEL_BOX} px-3 py-2 chat-secondary leading-relaxed ${
            info.stopped ? "text-ink-2" : "text-danger"
          }`}
        >
          {info.message}
        </div>
      )}
    </div>
  );
}

export function TaskStopCard({ item }: { item: ToolItem }) {
  const t = useT();
  const sub = taskStopSummary(item);
  return (
    <ToolShell
      item={item}
      icon={<IconStop size={14} />}
      title={taskStopTitle(item, t)}
      subtitle={sub !== "" ? sub : undefined}
      status={taskStopStatus(item, t)}
      titleHint={item.name}
    >
      <TaskStopBody item={item} />
    </ToolShell>
  );
}

/* ---------------------------------------------------------------- Workflow */

export function workflowTitle(item: ToolItem, t: T): string {
  const w = workflowOf(item);
  const base = t("运行工作流", "Run workflow");
  return w.workflowName !== "" ? `${base} ${w.workflowName}` : base;
}

export function workflowSummary(item: ToolItem): string {
  return workflowOf(item).summary;
}

export function workflowStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("启动中…", "Starting…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  return { label: t("已启动", "Started"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function WorkflowBody({ item }: { item: ToolItem }) {
  const t = useT();
  const w = workflowOf(item);
  const args = useMemo(() => (w.args === undefined ? "" : JSON.stringify(w.args, null, 2) ?? ""), [w.args]);
  return (
    <div className="space-y-2 px-3 py-2.5">
      {w.script !== "" && <ToolSourceBlock label={t("工作流脚本", "Workflow script")} code={w.script} lang="javascript" />}
      {args !== "" && (
        <div className={`${PANEL_BOX} px-3 py-2`}>
          <div className="chat-caption text-faint">{t("参数", "Arguments")}</div>
          <pre className="-mr-3 mt-1 max-h-40 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-caption text-muted">{args}</pre>
        </div>
      )}
      {(w.taskId !== "" || w.runId !== "") && (
        <ToolOptionRow
          options={[
            ...(w.taskId !== "" ? [{ key: "task", value: w.taskId }] : []),
            ...(w.runId !== "" ? [{ key: "run", value: w.runId }] : []),
            ...(w.resumed ? [{ key: "resume", value: "true" }] : []),
          ]}
        />
      )}
      {w.scriptPath !== "" && (
        <div className={`${PANEL_BOX} flex min-w-0 items-center gap-2 px-3 py-2`}>
          <span className="shrink-0 chat-caption text-faint">{t("脚本文件", "Script file")}</span>
          <ToolFileRow path={w.scriptPath} settled={item.doneAt !== undefined} />
        </div>
      )}
      {item.result !== undefined && <ToolResultBlock item={item} text={resultText(item)} />}
      {item.images && item.images.length > 0 && <ToolImages item={item} />}
      <ToolUnknownBlock json={workflowUnknown(item)} />
    </div>
  );
}

const WORKFLOW_KEYS = ["script", "name", "title", "description", "args", "scriptPath", "resumeFromRunId"];

function workflowUnknown(item: ToolItem): string {
  const input = (item.input ?? {}) as Record<string, unknown>;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (WORKFLOW_KEYS.includes(k) || v === undefined || v === null || v === "" || v === false || v === 0) continue;
    rest[k] = v;
  }
  return Object.keys(rest).length === 0 ? "" : (JSON.stringify(rest, null, 2) ?? "");
}

export function WorkflowCard({ item }: { item: ToolItem }) {
  const t = useT();
  const sub = workflowSummary(item);
  return (
    <ToolShell
      item={item}
      icon={<IconTarget size={14} />}
      title={workflowTitle(item, t)}
      subtitle={sub !== "" ? sub : undefined}
      status={workflowStatus(item, t)}
      titleHint={item.name}
    >
      <WorkflowBody item={item} />
    </ToolShell>
  );
}

/* -------------------------------------------------------------- SendMessage */

export function sendMessageTitle(item: ToolItem, t: T): string {
  const info = sendMessageOf(item);
  const base = t("发送消息", "Send message");
  if (info.outcome === "failed") return `${base} · ${t("失败", "failed")}`;
  return info.to !== "" ? `${base} → ${info.to}` : base;
}

/** 摘要：模型写的 `summary`（一句「这条在做什么」）；没有时取正文首行。 */
export function sendMessageSummary(item: ToolItem): string {
  const info = sendMessageOf(item);
  return info.summary || (info.body.split("\n").find((l) => l.trim()) ?? "").trim();
}

export function sendMessageStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("发送中…", "Sending…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  const { outcome } = sendMessageOf(item);
  if (outcome === "failed") return { label: t("未送达", "Not sent"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  if (outcome === "resumed") return { label: t("已恢复投递", "Resumed"), className: "bg-panel-strong text-muted", tone: "ok" };
  if (outcome === "queued") return { label: t("已排队", "Queued"), className: "bg-amber-50 text-warn dark:bg-amber-950/30", tone: "warn" };
  return { label: t("已发送", "Sent"), className: "bg-panel-strong text-muted", tone: "ok" };
}

const OUTCOME_TEXT: Record<string, [string, string]> = {
  resumed: ["已恢复该会话", "Resumed the agent"],
  queued: ["已排队，等它下个工具轮次投递", "Queued for its next tool round"],
  sent: ["已发送", "Sent"],
  failed: ["未送达", "Not sent"],
};

export function SendMessageBody({ item }: { item: ToolItem }) {
  const t = useT();
  const info = sendMessageOf(item);
  const outcome = OUTCOME_TEXT[info.outcome];
  return (
    <div className="space-y-2 px-3 py-2.5">
      {outcome && (
        <div className={`${PANEL_BOX} px-3 py-2 chat-secondary ${info.outcome === "failed" ? "text-danger" : "text-ink-2"}`}>
          {t(outcome[0], outcome[1])}
          {info.ref !== "" && <span className="ml-2 font-mono chat-caption text-faint">[{info.ref}]</span>}
        </div>
      )}
      {info.body !== "" && (
        <Collapsible title={t("消息正文", "Message")} summary={(info.body.split("\n").find((l) => l.trim()) ?? "").slice(0, 60)} defaultOpen={info.body.length <= 400}>
          <pre className="-mr-3 max-h-80 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary leading-relaxed text-ink-2">
            {info.body}
          </pre>
        </Collapsible>
      )}
      {info.outcome === "failed" && info.detail !== "" && (
        <div className="chat-caption text-danger">{info.detail}</div>
      )}
      {item.result !== undefined && item.isError && <ToolResultBlock item={item} text={resultText(item)} />}
    </div>
  );
}

export function SendMessageCard({ item }: { item: ToolItem }) {
  const t = useT();
  const sub = sendMessageSummary(item);
  return (
    <ToolShell
      item={item}
      icon={<IconSend size={14} />}
      title={sendMessageTitle(item, t)}
      subtitle={sub !== "" ? sub : undefined}
      status={sendMessageStatus(item, t)}
      titleHint={item.name}
    >
      <SendMessageBody item={item} />
    </ToolShell>
  );
}

/* --------------------------------------------------------- Enter/ExitWorktree */

export function worktreeTitle(item: ToolItem, t: T): string {
  const info = worktreeOf(item);
  const base = info.action === "exit" ? t("退出工作树", "Exit worktree") : t("进入工作树", "Enter worktree");
  return info.name !== "" ? `${base} ${info.name}` : base;
}

export function worktreeSummary(item: ToolItem): string {
  return worktreeOf(item).branch;
}

export function worktreeStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("处理中…", "Working…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  const info = worktreeOf(item);
  return {
    label: info.action === "exit" ? t("已退出", "Exited") : t("已进入", "Entered"),
    className: "bg-panel-strong text-muted",
    tone: "ok",
  };
}

export function WorktreeBody({ item }: { item: ToolItem }) {
  const t = useT();
  const info = worktreeOf(item);
  const options = [
    ...(info.action === "exit" ? [{ key: "action", value: String((item.input as { action?: unknown } | null)?.action ?? "") }] : []),
    ...(info.branch !== "" ? [{ key: "branch", value: info.branch }] : []),
    ...(info.restoredCwd !== "" ? [{ key: "cwd", value: info.restoredCwd }] : []),
  ].filter((o) => o.value !== "");
  return (
    <div className="space-y-2 px-3 py-2.5">
      {info.worktreePath !== "" && (
        <div className={`${PANEL_BOX} flex min-w-0 items-center gap-2 px-3 py-2`}>
          <span className="shrink-0 chat-caption text-faint">{t("工作树", "Worktree")}</span>
          <ToolFileRow path={info.worktreePath} settled={item.doneAt !== undefined} />
        </div>
      )}
      <ToolOptionRow options={options} />
      <ToolResultBlock item={item} text={unwrapToolError(info.quoted || item.result || "")} />
    </div>
  );
}

export function WorktreeCard({ item }: { item: ToolItem }) {
  const t = useT();
  const sub = worktreeSummary(item);
  return (
    <ToolShell
      item={item}
      icon={<IconGitBranch size={14} />}
      title={worktreeTitle(item, t)}
      subtitle={sub !== "" ? sub : undefined}
      status={worktreeStatus(item, t)}
      titleHint={item.name}
    >
      <WorktreeBody item={item} />
    </ToolShell>
  );
}

/* ------------------------------------------------------------- ReportFindings */

/** 状态词 → 人话（`important` / `pre_existing` / `nit` 三档，与 CLI 的文案一致）。 */
function severityLabel(s: FindingInfo["severity"], t: T): { text: string; className: string } {
  switch (s) {
    case "important":
      return { text: t("重要", "Important"), className: "bg-rose-50 text-danger dark:bg-rose-950/30" };
    case "pre_existing":
      return { text: t("既有问题", "Pre-existing"), className: "bg-amber-50 text-warn dark:bg-amber-950/30" };
    case "nit":
      return { text: t("小问题", "Nit"), className: "bg-panel-strong text-muted" };
    default:
      return { text: "", className: "" };
  }
}

function verdictText(v: FindingInfo["verdict"], t: T): string {
  switch (v) {
    case "CONFIRMED":
      return t("已确认", "Confirmed");
    case "PLAUSIBLE":
      return t("疑似", "Plausible");
    default:
      return "";
  }
}

function outcomeText(o: FindingInfo["outcome"], t: T): string {
  switch (o) {
    case "fixed":
      return t("已修", "Fixed");
    case "skipped":
      return t("跳过", "Skipped");
    case "no_change_needed":
      return t("无需改动", "No change needed");
    default:
      return "";
  }
}

/** 标题：`报告审查结果 · 2 条` / `审查结论 · 无发现`。 */
export function reportFindingsTitle(item: ToolItem, t: T): string {
  if (item.result === undefined) return t("报告审查结果", "Report findings");
  const info = findingsOf(item);
  if (info.count === 0) return t("审查结论 · 无发现", "Review · no findings");
  return t(`报告审查结果 · ${info.count} 条`, `Report findings · ${info.count}`);
}

export function reportFindingsStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("上报中…", "Reporting…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  const info = findingsOf(item);
  if (info.count === 0) return { label: t("无发现", "No findings"), className: "bg-panel-strong text-muted", tone: "ok" };
  return { label: t("已上报", "Reported"), className: "bg-panel-strong text-muted", tone: "ok" };
}

function FindingRow({ finding }: { finding: FindingInfo }) {
  const t = useT();
  const sev = severityLabel(finding.severity, t);
  const verdict = verdictText(finding.verdict, t);
  const outcome = outcomeText(finding.outcome, t);
  return (
    <li className={`${PANEL_BOX} px-3 py-2`}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        {sev.text !== "" && <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] ${sev.className}`}>{sev.text}</span>}
        {finding.category !== "" && (
          <span className="shrink-0 font-mono chat-caption text-faint">{finding.category}</span>
        )}
        {verdict !== "" && <span className="shrink-0 chat-caption text-faint">{verdict}</span>}
        {outcome !== "" && <span className="ml-auto shrink-0 chat-caption text-ok">{outcome}</span>}
      </div>
      {finding.file !== "" && (
        <div className="mt-1.5 flex min-w-0 items-center gap-2">
          <ToolFileRow path={finding.file} settled />
          {finding.line !== undefined && <span className="shrink-0 font-mono chat-caption text-faint">:{finding.line}</span>}
        </div>
      )}
      {finding.shortSummary !== "" && (
        <div className="mt-1 min-w-0 [overflow-wrap:anywhere] chat-reading font-medium text-ink">{finding.shortSummary}</div>
      )}
      {finding.summary !== "" && (
        <p className="mt-1 chat-secondary leading-relaxed text-ink-2">{finding.summary}</p>
      )}
      {finding.failureScenario !== "" && (
        <Collapsible title={t("触发场景", "Failure scenario")} summary={finding.failureScenario.split("\n")[0] ?? ""}>
          <pre className="-mr-3 max-h-60 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary leading-relaxed text-ink-2">
            {finding.failureScenario}
          </pre>
        </Collapsible>
      )}
    </li>
  );
}

export function ReportFindingsBody({ item }: { item: ToolItem }) {
  const t = useT();
  const info: FindingsInfo = findingsOf(item);
  if (info.findings.length === 0) {
    if (item.result === undefined) return <ToolResultBlock item={item} text="" />;
    if (item.isError) {
      return (
        <div className="space-y-2 px-3 py-2.5">
          <ToolResultBlock item={item} text={resultText(item)} />
        </div>
      );
    }
    return <p className="px-3 py-2.5 chat-secondary text-muted">{t("这次审查没有发现需要报告的问题。", "No findings to report.")}</p>;
  }
  return (
    <div className="space-y-2 px-3 py-2.5">
      {info.level !== "" && (
        <div className="flex flex-wrap items-center gap-2 chat-caption text-faint">
          <span>{t(`审查档位：${info.level}`, `Review level: ${info.level}`)}</span>
        </div>
      )}
      <ul className="space-y-1.5">
        {info.findings.map((f, i) => (
          <FindingRow key={`${f.file}-${f.line ?? 0}-${i}`} finding={f} />
        ))}
      </ul>
      {/* 条数比解析出来的多（CLI 的 `count` 与数组长度对不上）：说清楚，别静默丢。 */}
      {info.count > info.findings.length && (
        <div className="chat-caption text-warn">
          {t(`共报 ${info.count} 条，这里能读出 ${info.findings.length} 条`, `${info.count} reported, ${info.findings.length} readable here`)}
        </div>
      )}
    </div>
  );
}

export function ReportFindingsCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconAlert size={14} />}
      title={reportFindingsTitle(item, t)}
      status={reportFindingsStatus(item, t)}
      titleHint={item.name}
    >
      <ReportFindingsBody item={item} />
    </ToolShell>
  );
}
