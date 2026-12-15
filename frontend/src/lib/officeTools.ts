// Office（`mcp__ccweb-office__*`）与自动化任务（`mcp__ccweb__schedule_*`）卡片的数据解析。
//
// **和后端文案的耦合关系写在这里，改文案的人要看到**：
//   - `office_*` 的结果是几段固定开头的中文（`已生成 docx：<路径>` / `已渲染 N 张图` /
//     `已转换：<源> → <格式>` / `已重算：…`），路径要么在正文里、要么在入参里；
//   - `schedule_create` / `schedule_edit` 的结果同样是一句话（`已创建自动化任务：…（id …）`）。
//
// 解析**只为了把路径变成可点的 `ToolFileRow`、把规则说成一句人话**；解析不出来时卡片
// 照常显示原文（`parsed === false`），不做任何猜测——这是与 `lib/toolSearch` 同一条口径。
//
// 入参一侧是结构化的（自己定的 schema），不依赖文案：`office_*` 的 `path`、
// `office_create` 的 `kind`/`path`、`schedule_*` 的 `rule` 都直接读字段。
import type { ToolItem } from "./model";
import type { ScheduleRule } from "../transport/types";
import { toolFields, toolOptions, toolText, unknownInputJson, type ToolOption } from "./toolArgs";

/** 五个 Office 工具的全名（后端 `mcpoffice.go`）。 */
export const OFFICE_TOOLS = {
  create: "mcp__ccweb-office__office_create",
  render: "mcp__ccweb-office__office_render",
  convert: "mcp__ccweb-office__office_convert",
  recalculate: "mcp__ccweb-office__office_recalculate",
  env: "mcp__ccweb-office__office_env",
} as const;

/** 三个自动化任务工具的全名（后端 `mcpccweb.go`，服务名是 `ccweb`）。 */
export const SCHEDULE_TOOLS = {
  create: "mcp__ccweb__schedule_create",
  list: "mcp__ccweb__schedule_list",
  edit: "mcp__ccweb__schedule_edit",
} as const;

export const OFFICE_INPUT_KEYS: Record<string, readonly string[]> = {
  [OFFICE_TOOLS.create]: ["kind", "path", "title", "author", "blocks", "sheets", "slides"],
  [OFFICE_TOOLS.render]: ["path", "pages", "sheet", "range", "dpi"],
  [OFFICE_TOOLS.convert]: ["path", "format", "sheet"],
  [OFFICE_TOOLS.recalculate]: ["path", "format"],
  [OFFICE_TOOLS.env]: [],
};

export const SCHEDULE_INPUT_KEYS: Record<string, readonly string[]> = {
  [SCHEDULE_TOOLS.create]: [
    "name",
    "prompt",
    "rule",
    "workspace",
    "target",
    "permission_mode",
    "provider",
    "model",
    "effort",
    "mode",
  ],
  [SCHEDULE_TOOLS.list]: [],
  [SCHEDULE_TOOLS.edit]: ["id", "action", "name", "prompt", "rule", "settings"],
};

/** 这是不是 Office / 自动化任务的工具（注册表按它分派，别按前缀猜服务名）。 */
export function isOfficeTool(name: string): boolean {
  return Object.values(OFFICE_TOOLS).includes(name as (typeof OFFICE_TOOLS)[keyof typeof OFFICE_TOOLS]);
}

export function isScheduleTool(name: string): boolean {
  return Object.values(SCHEDULE_TOOLS).includes(name as (typeof SCHEDULE_TOOLS)[keyof typeof SCHEDULE_TOOLS]);
}

/* ------------------------------------------------------------------ Office */

/** 产物 / 输入的文档路径（入参里的 `path`；相对路径原样保留）。 */
export function officePathOf(item: ToolItem): string {
  return toolText(toolFields(item).path);
}

/**
 * 这次的产物路径。
 *
 * `office_create` 写的是 `path`；`office_convert` / `office_recalculate` 的输出是
 * **后端返回的临时文件**（模型要自己 `cp` 出去），只能从结果文本里读——
 * `已转换：a.docx → pdf（12 KB）` 后面没有路径，`已重算：…输出为临时文件 "…"` 有。
 * 读不出就给空串，卡片退回只显示原文。
 */
export function officeOutputOf(item: ToolItem): string {
  const result = item.result ?? "";
  // 只有重算把临时文件路径写在结果里（带引号）。
  const m = /输出为临时文件 "([^"]+)"/.exec(result);
  return m ? (m[1] ?? "").trim() : "";
}

/** `office_create` 的产物类型（docx / xlsx / pptx）。 */
export function officeKindOf(item: ToolItem): string {
  return toolText(toolFields(item).kind);
}

/** `office_convert` / `office_recalculate` 的目标格式。 */
export function officeFormatOf(item: ToolItem): string {
  return toolText(toolFields(item).format);
}

/** 渲染出来的图有几张（结果头 `已渲染 N 张图`）。 */
export function officeRenderedCount(item: ToolItem): number {
  const m = /已渲染 (\d+) 张图/.exec(item.result ?? "");
  return m ? Number(m[1]) : 0;
}

/** 引擎 / Python 库是否都齐（`office_env` 的结论行）。 */
export type OfficeEnvVerdict = "ready" | "view-only" | "create-only" | "none" | "unknown";

export function officeEnvVerdictOf(item: ToolItem): OfficeEnvVerdict {
  const result = item.result ?? "";
  if (result.includes("生成 + 查看 + 转格式都能做")) return "ready";
  if (result.includes("能生成文档，但看不了效果")) return "create-only";
  if (result.includes("能看 / 转已有文档，但生成不了新文档")) return "view-only";
  if (result.includes("Office 能力全都没有装")) return "none";
  return "unknown";
}

/** 正文里其余的调参（不含路径与原文段）。 */
export function officeOptionsOf(item: ToolItem): ToolOption[] {
  const keys = OFFICE_INPUT_KEYS[item.name] ?? [];
  return toolOptions(item, keys, ["path", "kind", "title", "author", "blocks", "sheets", "slides"]);
}

export function officeUnknownOf(item: ToolItem): string {
  return unknownInputJson(item, OFFICE_INPUT_KEYS[item.name] ?? []);
}

/* ------------------------------------------------------------- 自动化任务 */

/** 规则对象（入参里的 `rule`）；不是对象时给 null。 */
export function scheduleRuleOf(item: ToolItem): ScheduleRule | null {
  const raw = toolFields(item).rule;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rule = raw as Record<string, unknown>;
  const kind = toolText(rule.kind);
  if (kind === "") return null;
  return raw as ScheduleRule;
}

/** 任务名（`schedule_create` / `schedule_edit`）。 */
export function scheduleNameOf(item: ToolItem): string {
  return toolText(toolFields(item).name);
}

/** 操作（`schedule_edit` 的 `action`：pause / resume / delete，空表示只改字段）。 */
export function scheduleActionOf(item: ToolItem): string {
  return toolText(toolFields(item).action);
}

/** 任务 id（`schedule_edit`）。 */
export function scheduleIdOf(item: ToolItem): string {
  return toolText(toolFields(item).id);
}

/**
 * `schedule_list` 的行。
 *
 * 后端格式（`scheduleList`）：`共 N 条自动化任务：` 之后每条一行
 * `- id <id>｜<名称>｜<状态>｜<规则>｜下次 <时间>[｜模型 …][｜权限 …][｜极简|聊天][｜上次投递失败：…]`。
 * 用 `｜` 切段而不是逐字段正则：名称里可能出现任何字符。
 */
export interface ScheduledRow {
  id: string;
  name: string;
  status: string;
  rule: string;
  next: string;
  /** 其余段（模型 / 权限 / 极简或聊天 / 上次失败）。 */
  rest: string[];
}

export function parseScheduleList(result: string | undefined): ScheduledRow[] {
  const text = (result ?? "").trim();
  if (text === "") return [];
  const rows: ScheduledRow[] = [];
  for (const line of text.split("\n")) {
    // `id` 后面紧跟分隔符 `｜`，所以不能用 `\S+`：它会把 `s-1｜每日巡检｜…` 整段吞掉
    // （`｜` 不是空白）。取「非空白、非分隔符」的那一段。
    const m = /^-\s*id\s+([^｜\s]+)\s*｜(.*)$/.exec(line.trim());
    if (!m) continue;
    const parts = (m[2] ?? "").split("｜");
    rows.push({
      id: m[1] ?? "",
      name: (parts[0] ?? "").trim(),
      status: (parts[1] ?? "").trim(),
      rule: (parts[2] ?? "").trim(),
      next: (parts[3] ?? "").trim().replace(/^下次\s*/, ""),
      rest: parts.slice(4).map((p) => p.trim()).filter((p) => p !== ""),
    });
  }
  return rows;
}

/** `schedule_list` 的条数（`共 N 条自动化任务`）；读不出时用解析到的行数。 */
export function scheduleCountOf(item: ToolItem): number {
  const m = /共 (\d+) 条自动化任务/.exec(item.result ?? "");
  return m ? Number(m[1]) : parseScheduleList(item.result).length;
}

/**
 * 规则的一句话摘要。
 *
 * **不复用 `lib/scheduleRule.ruleSummary`**：那个函数吃的是界面「自动化任务」页的
 * 完整规则（含时区、星期文案），而这里入参里的规则常常只给了 `kind` + 一两个字段
 * （模型按需给）。两处口径也不同：这里写的是模型**提交的东西**，页面那边写的是
 * **保存后的任务**。硬套会让一处字段缺失时拼出「每天 」这种残句。
 */
export function describeScheduleRule(rule: ScheduleRule | null): string {
  if (!rule) return "";
  switch (rule.kind) {
    case "once":
      return rule.at ? `仅一次 ${rule.at}` : "仅一次";
    case "minutes":
      return `每 ${rule.interval ?? 1} 分钟`;
    case "hours":
      return `每 ${rule.interval ?? 1} 小时`;
    case "daily":
      return `每天 ${rule.time ?? ""}`.trim();
    case "weekdays":
      return `周一至周五 ${rule.time ?? ""}`.trim();
    case "weekly":
      return `每周 ${(rule.weekdays ?? []).join(",") || "—"} ${rule.time ?? ""}`.trim();
    case "monthly":
      return `每月 ${rule.day ?? 1} 日 ${rule.time ?? ""}`.trim();
    case "cron":
      return `自定义 ${rule.cron ?? ""}`.trim();
    default:
      return "";
  }
}

/** `schedule_*` 正文里其余的字段（不含已经摆到标题行上的那些）。 */
export function scheduleOptionsOf(item: ToolItem): ToolOption[] {
  const keys = SCHEDULE_INPUT_KEYS[item.name] ?? [];
  return toolOptions(item, keys, ["name", "rule", "prompt", "id", "action"]);
}

/** 要投递给模型的那句指令原文（`schedule_create` / `schedule_edit`）。 */
export function schedulePromptOf(item: ToolItem): string {
  return toolText(toolFields(item).prompt);
}

export function scheduleUnknownOf(item: ToolItem): string {
  return unknownInputJson(item, SCHEDULE_INPUT_KEYS[item.name] ?? []);
}
