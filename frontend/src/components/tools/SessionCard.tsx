// 历史会话搜索 / 读取（`mcp__ccweb__session_search` / `session_read`）的专属卡片。
//
// 兜底卡片会把结果整段塞进等宽文本：命中会话、行号、角色与摘录混在一起，读不出
// 「搜了什么、命中哪几条」。这里按后端固定文案解析成会话列表 / 消息列表，认不出
// 就退回原文（与联网搜索卡片同一条兜底口径）。
import type { ToolItem } from "../../lib/model";
import { useT } from "../../lib/i18n";
import { toolLabel } from "../../lib/tools";
import {
  parseSessionReadResult,
  parseSessionSearchResult,
  sessionLineOf,
  sessionReadOptions,
  sessionSearchOptions,
  sessionSearchQueryOf,
  sessionTargetOf,
  sessionUnknownOf,
  type SessionMatch,
  type SessionReadMessage,
} from "../../lib/sessionTools";
import { IconHistory, IconSearch } from "../common/Icons";
import { PANEL_BOX, ToolOptionRow, ToolResultBlock, ToolUnknownBlock } from "./McpBody";
import { ToolShell, type ToolStatus } from "./ToolShell";

type T = (zh: string, en?: string) => string;

function roleLabel(role: string, t: T): string {
  switch (role) {
    case "user":
      return t("用户", "User");
    case "assistant":
      return t("助手", "Assistant");
    case "tool_use":
      return t("工具调用", "Tool call");
    case "tool_result":
      return t("工具结果", "Tool result");
    default:
      return role;
  }
}

function shortID(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function sessionSearchTitle(item: ToolItem, t: T): string {
  const base = toolLabel(item.name, t);
  const parsed = parseSessionSearchResult(item.result);
  if (parsed.parsed && parsed.total > 0) {
    return t(`${base} · ${parsed.total} 条`, `${base} · ${parsed.total}`);
  }
  return base;
}

export function sessionSearchStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("搜索中…", "Searching…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  const parsed = parseSessionSearchResult(item.result);
  if (parsed.parsed && parsed.total === 0) {
    return { label: t("无结果", "No matches"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  return { label: t("已搜索", "Searched"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function sessionSearchSummary(item: ToolItem): string {
  return sessionSearchQueryOf(item);
}

export function sessionReadTitle(item: ToolItem, t: T): string {
  return toolLabel(item.name, t);
}

export function sessionReadStatus(item: ToolItem, t: T): ToolStatus {
  if (item.result === undefined) {
    return { label: t("读取中…", "Reading…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  const parsed = parseSessionReadResult(item.result);
  if (parsed.parsed && parsed.messages.length === 0) {
    return { label: t("无消息", "No messages"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  return { label: t("已读取", "Read"), className: "bg-panel-strong text-muted", tone: "ok" };
}

export function sessionReadSummary(item: ToolItem): string {
  const id = sessionTargetOf(item);
  const line = sessionLineOf(item);
  const parts: string[] = [];
  if (id !== "") parts.push(shortID(id));
  if (line > 0) parts.push(`行 ${line}`);
  return parts.join(" · ");
}

function SearchMatchRow({ match, t }: { match: SessionMatch; t: T }) {
  return (
    <div className="mt-1.5">
      <div className="flex items-center gap-1.5 chat-caption text-faint">
        <span className="rounded bg-panel-strong px-1.5 py-0.5 font-mono">行 {match.line}</span>
        <span>{roleLabel(match.role, t)}</span>
        {match.time !== "" && <span className="ml-auto shrink-0">{match.time}</span>}
      </div>
      {match.snippet !== "" && (
        <p className="mt-0.5 chat-secondary leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{match.snippet}</p>
      )}
    </div>
  );
}

function SessionSearchContent({ item }: { item: ToolItem }) {
  const t = useT();
  const parsed = parseSessionSearchResult(item.result);
  if (!parsed.parsed) return <ToolResultBlock item={item} text={item.result ?? ""} />;
  if (parsed.empty !== "") {
    return (
      <div className={`${PANEL_BOX} px-3 py-2`}>
        <p className="chat-secondary leading-relaxed text-ink-2">{parsed.empty}</p>
      </div>
    );
  }
  return (
    <div className={`${PANEL_BOX} overflow-hidden`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2 chat-caption text-faint">
        <span>{t(`命中 ${parsed.total} 条会话`, `${parsed.total} sessions matched`)}</span>
        {parsed.capped && <span className="text-warn">{t("结果达到上限，可缩小查询范围", "Result cap reached; narrow the query")}</span>}
      </div>
      <ul className="thin-scroll max-h-80 divide-y divide-line/60 overflow-y-auto">
        {parsed.hits.map((hit, i) => (
          <li key={`${hit.id}-${i}`} className="px-3 py-2">
            <div className="flex min-w-0 items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate chat-reading font-medium text-ink" title={hit.title}>
                {hit.title}
              </span>
              {hit.time !== "" && <span className="shrink-0 chat-caption text-faint">{hit.time}</span>}
            </div>
            {hit.id !== "" && (
              <div className="mt-0.5 truncate font-mono chat-caption text-faint" title={hit.id}>
                {hit.id}
              </div>
            )}
            {hit.matches.map((match, j) => (
              <SearchMatchRow key={`${match.line}-${j}`} match={match} t={t} />
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ReadMessageRow({ message, t }: { message: SessionReadMessage; t: T }) {
  return (
    <li className="px-3 py-2">
      <div className="flex items-center gap-1.5 chat-caption text-faint">
        <span className="rounded bg-panel-strong px-1.5 py-0.5 font-mono">行 {message.line}</span>
        <span>{roleLabel(message.role, t)}</span>
        {message.time !== "" && <span className="ml-auto shrink-0">{message.time}</span>}
      </div>
      {message.text !== "" && (
        <div className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] chat-secondary leading-relaxed text-ink-2">
          {message.text}
        </div>
      )}
    </li>
  );
}

function SessionReadContent({ item }: { item: ToolItem }) {
  const t = useT();
  const parsed = parseSessionReadResult(item.result);
  if (!parsed.parsed) return <ToolResultBlock item={item} text={item.result ?? ""} />;
  if (parsed.empty !== "" || parsed.messages.length === 0) {
    return (
      <div className={`${PANEL_BOX} px-3 py-2`}>
        <p className="chat-secondary leading-relaxed text-ink-2">{parsed.empty || t("没有可显示的消息。", "No messages to show.")}</p>
      </div>
    );
  }
  return (
    <div className={`${PANEL_BOX} overflow-hidden`}>
      {(parsed.id !== "" || parsed.title !== "") && (
        <div className="flex min-w-0 items-baseline gap-2 border-b border-line px-3 py-2 chat-caption text-faint">
          <span className="min-w-0 flex-1 truncate">{parsed.title}</span>
          {parsed.id !== "" && <span className="shrink-0 font-mono" title={parsed.id}>{shortID(parsed.id)}</span>}
        </div>
      )}
      <ul className="thin-scroll max-h-96 divide-y divide-line/60 overflow-y-auto">
        {parsed.messages.map((message, i) => (
          <ReadMessageRow key={`${message.line}-${i}`} message={message} t={t} />
        ))}
      </ul>
    </div>
  );
}

export function SessionSearchBody({ item }: { item: ToolItem }) {
  return (
    <div className="space-y-2 px-3 py-2.5">
      <ToolOptionRow options={sessionSearchOptions(item)} />
      <SessionSearchContent item={item} />
      <ToolUnknownBlock json={sessionUnknownOf(item)} />
    </div>
  );
}

export function SessionReadBody({ item }: { item: ToolItem }) {
  return (
    <div className="space-y-2 px-3 py-2.5">
      <ToolOptionRow options={sessionReadOptions(item)} />
      <SessionReadContent item={item} />
      <ToolUnknownBlock json={sessionUnknownOf(item)} />
    </div>
  );
}

export function SessionSearchCard({ item }: { item: ToolItem }) {
  const t = useT();
  const query = sessionSearchQueryOf(item);
  return (
    <ToolShell
      item={item}
      icon={<IconSearch size={14} />}
      title={sessionSearchTitle(item, t)}
      subtitle={query !== "" ? query : undefined}
      status={sessionSearchStatus(item, t)}
      titleHint={item.name}
    >
      <SessionSearchBody item={item} />
    </ToolShell>
  );
}

export function SessionReadCard({ item }: { item: ToolItem }) {
  const t = useT();
  const parsed = parseSessionReadResult(item.result);
  const subtitle = parsed.title !== "" ? `《${parsed.title}》` : sessionReadSummary(item);
  return (
    <ToolShell
      item={item}
      icon={<IconHistory size={14} />}
      title={sessionReadTitle(item, t)}
      subtitle={subtitle !== "" ? subtitle : undefined}
      status={sessionReadStatus(item, t)}
      titleHint={item.name}
    >
      <SessionReadBody item={item} />
    </ToolShell>
  );
}
