// CLI 内置工具（非 MCP）的卡片数据解析：唤醒 / 脚本定时任务 / 后台任务与监视 /
// 工作流 / 发消息 / 工作树 / 审查结论上报（纯函数）。
//
// 形状全部来自本机 2.1.346 的真实流（`claude -p --output-format stream-json`）：
// 每条的 `tool_use_result`（前端落到 `ToolItem.structured`）与结果文案都实测过，
// 解析时**结构化字段优先、文案兜底、认不出返回空/原文**（与 `lib/webTools` 同口径：
// 后端改一句措辞不能让卡片变空白）。
//
// **这些不是 MCP 工具**（`lib/officeTools` / `lib/webTools` 那些是本项目自己的服务）：
// 它们的名字是 CLI 的私有约定，所以解析只服务卡片，不进 `toolSummary` 的字段挑选表
// （那里按工具名挑摘要，已经单列在 `lib/tools.ts`）。
import type { ToolItem } from "./model";

/** 双语取词函数（`useT()` 给的那个签名）；纯函数里的 `t` 可直接传。 */
type T = (zh: string, en?: string) => string;

/** 内置工具全名（与 `lib/tools.TOOL_LABELS` 同一批；注册表按全名登记）。 */
export const CLI_TOOL_NAMES = {
  scheduleWakeup: "ScheduleWakeup",
  cronCreate: "CronCreate",
  cronDelete: "CronDelete",
  cronList: "CronList",
  monitor: "Monitor",
  taskStop: "TaskStop",
  workflow: "Workflow",
  sendMessage: "SendMessage",
  pushNotification: "PushNotification",
  enterWorktree: "EnterWorktree",
  exitWorktree: "ExitWorktree",
  reportFindings: "ReportFindings",
} as const;

function rec(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function bool(v: unknown, fallback = false): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/* ------------------------------------------------------------- ScheduleWakeup */

export interface WakeInfo {
  /** `stop: true`：结束动态循环（不是安排下一次）。 */
  stop: boolean;
  /** `noop: true`：这一趟什么都没变（界面上折成一条状态，不另算一次唤醒）。 */
  noop: boolean;
  /** 入参请求的秒数（`stop` 时可能没有）。 */
  delaySeconds: number;
  /** 运行时实际夹住的秒数（`structured.clampedDelaySeconds`）。 */
  clampedDelaySeconds?: number;
  wasClamped: boolean;
  /** 下一次唤醒的绝对时刻（epoch ms；`structured.scheduledFor`）。 */
  scheduledFor?: number;
  /** `stop: true` 时被取消掉的待唤醒数（`structured.cancelledWakeups`）。 */
  cancelledWakeups?: number;
  /** 为什么选这个间隔（一句话）。 */
  reason: string;
  /** 到点要重放的那句 /loop 输入。 */
  prompt: string;
}

/**
 * `ScheduleWakeup` 的入参 + `tool_use_result`（实测）：
 *   input: `{delaySeconds?, reason?, prompt?, stop?, noop?}`
 *   structured: `{scheduledFor, clampedDelaySeconds, wasClamped}`；
 *               `stop: true` 时 `{scheduledFor: 0, clampedDelaySeconds: 0, pulled...,
 *               stopped: true, cancelledWakeups: 0}`
 */
export function wakeOf(item: ToolItem): WakeInfo {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured) ?? {};
  const stop = bool(input.stop) || bool(structured.stopped);
  const scheduledFor = num(structured.scheduledFor);
  return {
    stop,
    noop: bool(input.noop),
    delaySeconds: num(input.delaySeconds) ?? 0,
    ...(num(structured.clampedDelaySeconds) !== undefined
      ? { clampedDelaySeconds: num(structured.clampedDelaySeconds) }
      : {}),
    wasClamped: bool(structured.wasClamped),
    ...(scheduledFor !== undefined && scheduledFor > 0 ? { scheduledFor } : {}),
    ...(num(structured.cancelledWakeups) !== undefined
      ? { cancelledWakeups: num(structured.cancelledWakeups) }
      : {}),
    reason: str(input.reason),
    prompt: str(input.prompt),
  };
}

/* -------------------------------------------------------------- Cron（会话内） */

/** 一条会话内的 cron 定时任务（CLI 自己的，与本项目 `schedule_*` 的自动化任务无关）。 */
export interface CronJobInfo {
  id: string;
  /** 原始 5 字段 cron 表达式（`7 * * * *`）。 */
  cron: string;
  /** CLI 自己给的人话时间（`Every hour at :07`）；没给时是空串。 */
  humanSchedule: string;
  prompt: string;
  recurring: boolean;
  durable: boolean;
  /** 下次触发时刻（epoch ms）。 */
  nextFireAt?: number;
}

function jobOf(v: unknown): CronJobInfo | null {
  const j = rec(v);
  if (!j) return null;
  const id = str(j.id);
  if (id === "") return null;
  return {
    id,
    cron: str(j.cron),
    humanSchedule: str(j.humanSchedule),
    prompt: str(j.prompt),
    recurring: bool(j.recurring, true),
    durable: bool(j.durable),
    ...(num(j.nextFireAt) !== undefined ? { nextFireAt: num(j.nextFireAt) } : {}),
  };
}

const CRON_CREATE_RE = /^Scheduled\s+(?:recurring job|one-shot task)\s+(\S+)/m;
const CRON_DELETE_RE = /^Cancelled job\s+(\S+?)\.?\s*$/m;
// 列表一行一条（实测）：
//   `fcc85d07 — Every hour at :07 (recurring) [session-only], next run Dec 15 3:37am: 检查构建状态`
// `next run …` 也可能整段不在（没有下次时间的任务）；prompt 里的冒号不能吃掉——
// 先按 `, next run ` 切，再在尾部按 `: ` 切出 prompt。
const CRON_LIST_RE = /^(\S+)\s+—\s+(.*)$/;
const CRON_NEXT_RE = /,\s*next run\s+(.*)$/;

function jobFromResultLine(line: string): CronJobInfo | null {
  const m = CRON_LIST_RE.exec(line.trim());
  if (!m) return null;
  const id = m[1] ?? "";
  let rest = m[2] ?? "";
  // 先切出 `, next run <时刻>: <prompt>`（prompt 里的冒号不动它）。
  let prompt = "";
  const next = CRON_NEXT_RE.exec(rest);
  if (next) {
    const tail = next[1] ?? "";
    const cut = tail.indexOf(": ");
    if (cut >= 0) {
      prompt = tail.slice(cut + 2).trim();
      rest = rest.slice(0, next.index);
    } else {
      rest = rest.slice(0, next.index);
    }
  }
  // 剩下的 `humanSchedule (recurring) [session-only]`：括号与方括号都是可选段。
  let recurring = true;
  const rec = /\s*\((recurring|one-shot)\)/.exec(rest);
  if (rec) {
    recurring = rec[1] === "recurring";
    rest = rest.replace(rec[0], "");
  }
  rest = rest.replace(/\s*\[[^\]]*\]/g, "").trim();
  return { id, cron: "", humanSchedule: rest, prompt, recurring, durable: false };
}

/** `CronCreate` 建出来的那条任务（结构化优先，文案兜底；认不出返回 null）。 */
export function cronCreateOf(item: ToolItem): CronJobInfo | null {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured);
  const id = str(structured?.id) || (item.result ?? "").match(CRON_CREATE_RE)?.[1] || "";
  if (id === "") return null;
  return {
    id,
    cron: str(input.cron),
    humanSchedule: str(structured?.humanSchedule),
    prompt: str(input.prompt),
    recurring: bool(input.recurring, true),
    durable: bool(input.durable) || bool(structured?.durable),
    ...(num(structured?.nextFireAt) !== undefined ? { nextFireAt: num(structured?.nextFireAt) } : {}),
  };
}

/** `CronDelete` 删的是哪条（入参 `id` 优先，结果文案兜底）。 */
export function cronDeleteIdOf(item: ToolItem): string {
  const input = rec(item.input) ?? {};
  return str(input.id) || str(rec(item.structured)?.id) || (item.result ?? "").match(CRON_DELETE_RE)?.[1] || "";
}

/** `CronList` 列出来的任务（`structured.jobs` 优先，逐行文案兜底）。 */
export function cronListOf(item: ToolItem): CronJobInfo[] {
  const structured = rec(item.structured);
  if (Array.isArray(structured?.jobs)) {
    const out: CronJobInfo[] = [];
    for (const entry of structured.jobs) {
      const job = jobOf(entry);
      if (job) out.push(job);
    }
    return out;
  }
  const out: CronJobInfo[] = [];
  for (const line of (item.result ?? "").split("\n")) {
    const job = jobFromResultLine(line);
    if (job) out.push(job);
  }
  return out;
}

/* --------------------------------------------------------------- Monitor / 后台 */

/** `Monitor` 的一次监视调用（实测：`structured = {taskId, timeoutMs, persistent}`）。 */
export interface MonitorInfo {
  description: string;
  command: string;
  /** 监视的 WebSocket 地址（与 `command` 互斥）。 */
  wsUrl: string;
  timeoutMs?: number;
  /** 起起来的后台任务 id（`structured.taskId`，拿不到时看 `item.subagent.taskId`）。 */
  taskId: string;
}

export function monitorOf(item: ToolItem): MonitorInfo {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured) ?? {};
  return {
    description: str(input.description),
    command: str(input.command),
    wsUrl: str(rec(input.ws)?.url),
    ...(num(input.timeout_ms) !== undefined ? { timeoutMs: num(input.timeout_ms) } : {}),
    taskId: str(structured.taskId) || str(item.subagent?.taskId),
  };
}

/** `TaskStop` 停止后台任务（实测：`structured = {message, task_id, task_type, command}`）。 */
export interface TaskStopInfo {
  taskId: string;
  taskType: string;
  /** 后台命令的原文（`local_bash` 才有）。 */
  command: string;
  /** 结果里那句话（成功时是 `Successfully stopped task: …`；失败时是报错原文）。 */
  message: string;
  /** 这次调用算不算「停了」：没有报错、且没拿到结构化结果时也按成功算。 */
  stopped: boolean;
  /** 后台任务类型的显示名（`local_bash` → 后台命令；缺省为空串）。 */
  taskTypeLabel: string;
}

/**
 * `task_type` 的人话（实测：`local_bash` 是后台命令、`local_agent` 是子代理、
 * `mcp_task` 是 MCP 调用被挪到后台、`local_workflow` 是工作流）。
 *
 * 只认这四种确定见过的取值；别的原样留着（不猜）。
 */
function taskTypeText(type: string, t: T): string {
  switch (type) {
    case "local_bash":
      return t("后台命令", "Background command");
    case "local_agent":
      return t("子代理", "Subagent");
    case "mcp_task":
      return t("MCP 调用", "MCP call");
    case "local_workflow":
      return t("工作流", "Workflow");
    default:
      return type;
  }
}

/**
 * CLI 的 `<tool_use_error>…</tool_use_error>` 包裹会出现在工具结果文本里（实测）：
 * `is_error: true` 时多数工具把原因包在这一层。剥掉它才是一句人话——不剥的话
 * 卡片正文里就是一个 XML 标签（和 `Error: ` 前缀一样，那是 `tool_use_result`
 * 字符串里的另一层壳，这个函数不处理）。
 */
export function unwrapToolError(text: string): string {
  const m = /^\s*<tool_use_error>([\s\S]*?)<\/tool_use_error>\s*$/.exec(text);
  return m ? (m[1] ?? "").trim() : text.trim();
}

export function taskStopOf(item: ToolItem, t: T = (zh) => zh): TaskStopInfo {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured);
  const plain = typeof item.structured === "string" ? item.structured : "";
  const raw = str(structured?.message) || plain || unwrapToolError(item.result ?? "");
  // `tool_use_result` 失败时是一句 `Error: <原因>`（实测）：剥掉那层前缀，与
  // `<tool_use_error>` 包裹一起归一成「原因本身」。
  const reason = raw.replace(/^Error:\s*/, "").trim();
  const taskType = str(structured?.task_type);
  return {
    // `task_id` 优先，`shell_id` 是已废弃的旧名（仍在 schema 里）。
    taskId: str(input.task_id) || str(input.shell_id) || str(structured?.task_id),
    taskType,
    taskTypeLabel: taskType === "" ? "" : taskTypeText(taskType, t),
    command: str(structured?.command),
    message: reason,
    stopped: item.result !== undefined && !item.isError,
  };
}

/* ------------------------------------------------------------------ Workflow */

export interface WorkflowInfo {
  /** 工作流名（`structured.workflowName`，入参的 `name` 兜底）。 */
  workflowName: string;
  /** 一句话说明（`structured.summary`；那是 `meta.description`）。 */
  summary: string;
  runId: string;
  taskId: string;
  scriptPath: string;
  transcriptDir: string;
  /** 入参里带的内联脚本（可能很长，卡片按代码块给）。 */
  script: string;
  /** 入参 `name`（内置 / `.claude/workflows/` 里已有的工作流）。 */
  preset: string;
  /** 入参 `args`（原样，卡片按 JSON 或值形状摊）。 */
  args: unknown;
  /** 是否是「续跑」（`resumeFromRunId`）。 */
  resumed: boolean;
}

const WF_TASK_RE = /Task ID:\s*(\S+)/;
const WF_SUMMARY_RE = /^Summary:\s*(.*)$/m;
const WF_SCRIPT_RE = /^Script file:\s*(.*)$/m;

export function workflowOf(item: ToolItem): WorkflowInfo {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured) ?? {};
  const result = item.result ?? "";
  return {
    workflowName: str(structured.workflowName) || str(input.name),
    summary: str(structured.summary) || (WF_SUMMARY_RE.exec(result)?.[1] ?? "").trim(),
    runId: str(structured.runId),
    taskId: str(structured.taskId) || (WF_TASK_RE.exec(result)?.[1] ?? ""),
    scriptPath: str(structured.scriptPath) || str(input.scriptPath) || (WF_SCRIPT_RE.exec(result)?.[1] ?? "").trim(),
    transcriptDir: str(structured.transcriptDir),
    script: str(input.script),
    preset: str(input.name),
    args: input.args,
    resumed: str(input.resumeFromRunId) !== "",
  };
}

/* --------------------------------------------------------------- SendMessage */

export type MessageOutcome = "pending" | "resumed" | "queued" | "sent" | "failed";

export interface MessageInfo {
  /** 收件人（`to`；子代理 id / 名字 / 对等会话名）。 */
  to: string;
  /** 一行摘要（`summary`，模型自己写的「这条在做什么」）。 */
  summary: string;
  /** 正文（`message`）。 */
  body: string;
  outcome: MessageOutcome;
  /** 结果里那句话（成功 / 排队 / 恢复 / 失败的原因）。 */
  detail: string;
  /** `pin.ref`（6 位展示 ref）；没有时为空串。 */
  ref: string;
}

/**
 * `SendMessage`（实测形状）：
 *   input: `{to, message, summary?, type?, recipient?, recipient_kind?, content?}`
 *   structured 成功：`{success: true, message, resumedAgentId?, revivedAgentId?, queuedForAgent?, pin:{id,name,ref}}`
 *   structured 失败：`{success: false, message, display?}`（`is_error` 仍可能是 false）
 */
export function sendMessageOf(item: ToolItem): MessageInfo {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured);
  const failed = item.result !== undefined && (item.isError || (structured !== undefined && structured.success === false));
  let outcome: MessageOutcome = "pending";
  if (item.result !== undefined) {
    if (failed) outcome = "failed";
    else if (structured && str(structured.resumedAgentId) !== "") outcome = "resumed";
    else if (structured && structured.queuedForAgent === true) outcome = "queued";
    else outcome = "sent";
  }
  const detail =
    str(structured?.display) ||
    str(structured?.message) ||
    (failed ? (typeof item.structured === "string" ? item.structured : "") : "") ||
    (item.result ?? "").trim();
  return {
    to: str(input.to) || str(input.recipient),
    summary: str(input.summary),
    body: str(input.message) || str(input.content),
    outcome,
    detail,
    ref: str(rec(structured?.pin)?.ref),
  };
}

/* ------------------------------------------------------- Enter/ExitWorktree */

export interface WorktreeInfo {
  action: "enter" | "exit";
  /** 展示名：进入时是 `name` 或路径末段。 */
  name: string;
  worktreePath: string;
  branch: string;
  /** 退出后回到的目录（`structured.restoredCwd`）。 */
  restoredCwd: string;
  quoted: string;
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export function worktreeOf(item: ToolItem): WorktreeInfo {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured) ?? {};
  const exit = item.name === CLI_TOOL_NAMES.exitWorktree;
  const worktreePath = str(structured.worktreePath) || str(input.path);
  return {
    action: exit ? "exit" : "enter",
    name: str(input.name) || baseName(worktreePath),
    worktreePath,
    branch: str(structured.worktreeBranch),
    restoredCwd: str(structured.restoredCwd),
    quoted: str(structured.message),
  };
}

/* -------------------------------------------------------------- ReportFindings */

export type FindingSeverity = "important" | "pre_existing" | "nit";
export type FindingVerdict = "CONFIRMED" | "PLAUSIBLE";
export type FindingOutcome = "fixed" | "skipped" | "no_change_needed";

/** 一条审查结论（实测 schema 的字段：`file/line/summary/failure_scenario` 必填）。 */
export interface FindingInfo {
  file: string;
  line?: number;
  summary: string;
  shortSummary: string;
  failureScenario: string;
  category: string;
  severity?: FindingSeverity;
  verdict?: FindingVerdict;
  outcome?: FindingOutcome;
}

export interface FindingsInfo {
  /** `level`（这次审查跑的档位：low / medium / high / xhigh / max），可缺。 */
  level: string;
  findings: FindingInfo[];
  /** 结果里报出的条数（`structured.count`）；没有时用 `findings.length`。 */
  count: number;
}

const SEVERITIES = new Set<string>(["important", "pre_existing", "nit"]);
const VERDICTS = new Set<string>(["CONFIRMED", "PLAUSIBLE"]);
const OUTCOMES = new Set<string>(["fixed", "skipped", "no_change_needed"]);

function findingOf(v: unknown): FindingInfo | null {
  const f = rec(v);
  if (!f) return null;
  const file = str(f.file);
  const summary = str(f.summary);
  const failureScenario = str(f.failure_scenario);
  // 必填字段一个都没有时跳过这一条（不猜）。
  if (file === "" && summary === "" && failureScenario === "") return null;
  const severity = str(f.severity);
  const verdict = str(f.verdict);
  const outcome = str(f.outcome);
  const line = num(f.line);
  return {
    file,
    ...(line !== undefined && Number.isInteger(line) ? { line } : {}),
    summary,
    shortSummary: str(f.short_summary),
    failureScenario,
    category: str(f.category),
    ...(SEVERITIES.has(severity) ? { severity: severity as FindingSeverity } : {}),
    ...(VERDICTS.has(verdict) ? { verdict: verdict as FindingVerdict } : {}),
    ...(OUTCOMES.has(outcome) ? { outcome: outcome as FindingOutcome } : {}),
  };
}

function looksLikeFinding(v: unknown): boolean {
  const f = rec(v);
  if (!f) return false;
  // 审查结论的必填框：有 file，且 summary / failure_scenario 至少一个非空。
  return str(f.file) !== "" && (str(f.summary) !== "" || str(f.failure_scenario) !== "");
}

/**
 * 一段已经解析成对象的 JSON 是不是审查结论（`findings[]` 或 `{findings:[...]}`）。
 *
 * 给「裸 JSON 渲染成卡片」用：模型常直接吐 findings 数组（code-review 技能实测就是
 * 这样，还没写 ```json 围栏）；只有**每条都长得像 finding** 时才接管，普通 JSON
 * 数组 / 对象照旧走代码块，不猜。
 */
export function parseFindingsValue(value: unknown): FindingsInfo | undefined {
  const obj = rec(value);
  const entries: unknown[] | undefined = Array.isArray(value)
    ? value
    : Array.isArray(obj?.findings)
      ? (obj!.findings as unknown[])
      : undefined;
  if (!entries || entries.length === 0) return undefined;
  if (!entries.every(looksLikeFinding)) return undefined;
  const findings: FindingInfo[] = [];
  for (const entry of entries) {
    const f = findingOf(entry);
    if (f) findings.push(f);
  }
  if (findings.length === 0) return undefined;
  return {
    level: str(obj?.level),
    findings,
    count: num(obj?.count) ?? findings.length,
  };
}

function stripJsonFence(text: string): string {
  const t = text.trim();
  const m = /^```[\w+-]*\s*\n([\s\S]*?)\n?```$/.exec(t);
  return m ? m[1].trim() : t;
}

/**
 * 从一段工具结果 / 回答正文里认出审查结论 JSON。
 *
 * 两处来源：子代理最终回答是一整段裸 JSON；`Skill`（context: fork）的 tool_result
 * 外面包着 `Skill "code-review" completed (forked execution).\n\nResult:\n[...]`。
 * 两处都接受（也接受 ```json 围栏）。认不出返回 undefined，调用方按普通文本渲染。
 */
export function findingsFromResultText(text: string | undefined): FindingsInfo | undefined {
  if (!text) return undefined;
  const raw = text.trim();
  if (raw === "") return undefined;
  const candidates = [raw];
  const marker = "Result:";
  const idx = raw.lastIndexOf(marker);
  if (idx >= 0) {
    const rest = raw.slice(idx + marker.length).trim();
    if (rest !== "") candidates.push(rest);
  }
  for (const candidate of candidates) {
    for (const source of [candidate, stripJsonFence(candidate)]) {
      try {
        const parsed: unknown = JSON.parse(source);
        const info = parseFindingsValue(parsed);
        if (info) return info;
      } catch {
        // 不是 JSON：试下一个形态。
      }
    }
  }
  return undefined;
}

/**
 * `ReportFindings` 的入参 + `tool_use_result`（实测）：
 *   input: `{level?, findings: [{file, line?, summary, short_summary?, failure_scenario,
 *           category?, severity?, verdict?, outcome?}]}`
 *   structured: `{count, level, findings: [...]}`；
 *   结果文案：`1 finding reported.` / `2 findings reported.` / （无发现时）`No findings reported.`
 */
export function findingsOf(item: ToolItem): FindingsInfo {
  const input = rec(item.input) ?? {};
  const structured = rec(item.structured);
  const source: unknown = Array.isArray(structured?.findings) ? structured.findings : input.findings;
  const findings: FindingInfo[] = [];
  if (Array.isArray(source)) {
    for (const entry of source) {
      const f = findingOf(entry);
      if (f) findings.push(f);
    }
  }
  return {
    level: str(structured?.level) || str(input.level),
    findings,
    count: num(structured?.count) ?? findings.length,
  };
}
