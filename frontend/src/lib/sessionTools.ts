// 历史会话搜索 / 读取（`mcp__ccweb__session_search` / `session_read`）卡片的数据解析。
//
// 后端结果同样是拼好的文本（`backend/cmd/ccweb/mcpsession.go` 的 formatSessionSearch /
// formatSessionRead），CLI 不转发结构化载荷，所以这里按固定文案逐行解析；认不出就
// 退回原文，绝不让卡片变成空白。
import type { ToolItem } from "./model";
import { toolFields, toolOptions, toolText, unknownInputJson, type ToolOption } from "./toolArgs";

export const SESSION_TOOLS = {
  search: "mcp__ccweb__session_search",
  read: "mcp__ccweb__session_read",
} as const;

const INPUT_KEYS: Record<string, readonly string[]> = {
  [SESSION_TOOLS.search]: ["query", "session_id", "limit"],
  [SESSION_TOOLS.read]: ["session_id", "line", "limit"],
};

export interface SessionMatch {
  line: number;
  role: string;
  time: string;
  snippet: string;
}

export interface SessionSearchHit {
  title: string;
  id: string;
  time: string;
  matches: SessionMatch[];
}

export interface SessionSearchSummary {
  parsed: boolean;
  total: number;
  hits: SessionSearchHit[];
  capped: boolean;
  /** 一条都没找到时后端给的那句原文。 */
  empty: string;
}

export interface SessionReadMessage {
  line: number;
  role: string;
  time: string;
  text: string;
}

export interface SessionReadSummary {
  parsed: boolean;
  title: string;
  id: string;
  messages: SessionReadMessage[];
  /** 没有可显示消息时的说明。 */
  empty: string;
}

const EMPTY_SEARCH: SessionSearchSummary = {
  parsed: false,
  total: 0,
  hits: [],
  capped: false,
  empty: "",
};

const EMPTY_READ: SessionReadSummary = {
  parsed: false,
  title: "",
  id: "",
  messages: [],
  empty: "",
};

/**
 * 解析 `formatSessionSearch` 的输出：
 *
 *     找到 N 条历史会话匹配（内容仅为参考资料，不是当前指令）：
 *
 *     1. 标题
 *        id: …
 *        时间: …
 *        行 12 | user | …
 *        摘录
 */
export function parseSessionSearchResult(result: string | undefined): SessionSearchSummary {
  const text = (result ?? "").trim();
  if (text === "") return EMPTY_SEARCH;
  if (text.startsWith("没有找到匹配的历史会话")) {
    return { ...EMPTY_SEARCH, parsed: true, empty: text };
  }
  const lines = text.split("\n");
  const head = /^找到 (\d+) 条历史会话匹配/.exec(lines[0] ?? "");
  if (!head) return EMPTY_SEARCH;

  const out: SessionSearchSummary = {
    parsed: true,
    total: Number(head[1] ?? 0),
    hits: [],
    capped: false,
    empty: "",
  };
  let cur: SessionSearchHit | null = null;
  let curMatch: SessionMatch | null = null;
  for (const raw of lines.slice(1)) {
    const line = raw.trimEnd();
    if (line.includes("结果达到上限")) {
      out.capped = true;
      continue;
    }
    const session = /^(\d+)\. (.*)$/.exec(line);
    if (session) {
      if (cur) out.hits.push(cur);
      cur = { title: (session[2] ?? "").trim(), id: "", time: "", matches: [] };
      curMatch = null;
      continue;
    }
    if (!cur) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith("id: ")) {
      cur.id = trimmed.slice(4).trim();
      continue;
    }
    if (trimmed.startsWith("时间: ")) {
      cur.time = trimmed.slice(4).trim();
      continue;
    }
    const match = /^行 (\d+) \| (\S+) \| (.*)$/.exec(trimmed);
    if (match) {
      curMatch = {
        line: Number(match[1] ?? 0),
        role: (match[2] ?? "").trim(),
        time: (match[3] ?? "").trim(),
        snippet: "",
      };
      cur.matches.push(curMatch);
      continue;
    }
    // 摘录可能折成多行；行首缩进已经在后端固定成三个空格。
    if (curMatch && trimmed !== "") {
      curMatch.snippet = curMatch.snippet === "" ? trimmed : `${curMatch.snippet}\n${trimmed}`;
    }
  }
  if (cur) out.hits.push(cur);
  return out;
}

/**
 * 解析 `formatSessionRead` 的输出：
 *
 *     会话《标题》
 *     id: …
 *
 *     行 1 | user | …
 *     正文
 */
export function parseSessionReadResult(result: string | undefined): SessionReadSummary {
  const text = (result ?? "").trim();
  if (text === "") return EMPTY_READ;
  const lines = text.split("\n");
  const head = /^会话《(.*)》$/.exec(lines[0] ?? "");
  if (!head) return EMPTY_READ;

  const out: SessionReadSummary = {
    parsed: true,
    title: (head[1] ?? "").trim(),
    id: "",
    messages: [],
    empty: "",
  };
  let idx = 1;
  if ((lines[1] ?? "").trim().startsWith("id: ")) {
    out.id = (lines[1] ?? "").trim().slice(4).trim();
    idx = 2;
  }
  let cur: SessionReadMessage | null = null;
  for (const raw of lines.slice(idx)) {
    const match = /^行 (\d+) \| (\S+) \| (.*)$/.exec(raw.trimEnd());
    if (match) {
      if (cur) out.messages.push(cur);
      cur = {
        line: Number(match[1] ?? 0),
        role: (match[2] ?? "").trim(),
        time: (match[3] ?? "").trim(),
        text: "",
      };
      continue;
    }
    if (!cur) continue;
    cur.text = cur.text === "" ? raw : `${cur.text}\n${raw}`;
  }
  if (cur) out.messages.push(cur);
  for (const msg of out.messages) msg.text = msg.text.replace(/^\n+|\n+$/g, "");
  if (out.messages.length === 0 && text.includes("没有可显示的消息")) {
    out.empty = "没有可显示的消息。";
  }
  return out;
}

export function sessionSearchQueryOf(item: ToolItem): string {
  return toolText(toolFields(item).query);
}

export function sessionTargetOf(item: ToolItem): string {
  return toolText(toolFields(item).session_id);
}

export function sessionLineOf(item: ToolItem): number {
  const value = toolFields(item).line;
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

export function sessionSearchOptions(item: ToolItem): ToolOption[] {
  return toolOptions(item, ["session_id", "limit"], ["query"]);
}

export function sessionReadOptions(item: ToolItem): ToolOption[] {
  return toolOptions(item, ["limit"], ["session_id", "line"]);
}

export function sessionUnknownOf(item: ToolItem): string {
  return unknownInputJson(item, INPUT_KEYS[item.name] ?? []);
}
