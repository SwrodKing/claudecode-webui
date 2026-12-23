// 持久终端（`mcp__ccweb-terminal__*`）工具卡片的字段解析（纯函数）。
//
// 工具 schema 由 `backend/cmd/ccweb/mcpterminal.go` 定义，这里只做展示用的轻量解析：
// 认不出的输入/结果一律保留原文（另几张 MCP 卡片同一口径）。
import type { ToolItem } from "./model";
import { mcpShortName } from "./tools";

export const TERMINAL_TOOL_PREFIX = "mcp__ccweb-terminal__";
export const TERMINAL_TOOLS = [
  "terminal_open",
  "terminal_send",
  "terminal_read",
  "terminal_list",
  "terminal_close",
] as const;

/** 是否是本项目自己的持久终端工具（别的服务同名工具不算）。 */
export function isTerminalTool(name: string): boolean {
  return name.startsWith(TERMINAL_TOOL_PREFIX) && (TERMINAL_TOOLS as readonly string[]).includes(mcpShortName(name));
}

interface TerminalInput {
  sessionId?: string;
  text?: string;
  submit?: boolean;
  cwd?: string;
  name?: string;
  offset?: number;
  count?: number;
}

function inputObject(item: ToolItem): TerminalInput {
  const raw = item.input;
  if (!raw || typeof raw !== "object") return {};
  return raw as TerminalInput;
}

export function terminalSessionId(item: ToolItem): string {
  const id = inputObject(item).sessionId;
  return typeof id === "string" ? id.trim() : "";
}

export function terminalSendText(item: ToolItem): string {
  const text = inputObject(item).text;
  return typeof text === "string" ? text : "";
}

/** 紧凑行摘要：说明这一步作用在哪个终端 / 执行什么。 */
export function terminalSummary(item: ToolItem): string {
  const input = inputObject(item);
  const short = mcpShortName(item.name);
  if (short === "terminal_send") {
    const text = typeof input.text === "string" ? input.text.replace(/\r?\n/g, " ⏎ ").trim() : "";
    if (text !== "") return text.length > 60 ? `${text.slice(0, 59)}…` : text;
    return typeof input.sessionId === "string" ? input.sessionId : "";
  }
  if (short === "terminal_open") {
    return typeof input.name === "string" && input.name.trim() !== ""
      ? input.name.trim()
      : typeof input.cwd === "string"
        ? input.cwd
        : "";
  }
  return typeof input.sessionId === "string" ? input.sessionId : "";
}

/** 正文里的入参行（sessionId / cwd / name / submit / offset / count）。 */
export function terminalOptions(item: ToolItem): Array<{ key: string; value: string }> {
  const input = inputObject(item);
  const out: Array<{ key: string; value: string }> = [];
  if (typeof input.sessionId === "string" && input.sessionId) out.push({ key: "sessionId", value: input.sessionId });
  if (typeof input.cwd === "string" && input.cwd) out.push({ key: "cwd", value: input.cwd });
  if (typeof input.name === "string" && input.name) out.push({ key: "name", value: input.name });
  if (typeof input.submit === "boolean") out.push({ key: "submit", value: String(input.submit) });
  if (typeof input.offset === "number") out.push({ key: "offset", value: String(input.offset) });
  if (typeof input.count === "number") out.push({ key: "count", value: String(input.count) });
  return out;
}
