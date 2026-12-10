// `ListAgents` 的卡片：这一次调用列出了哪些子代理与对等会话。
//
// 为什么要有专属卡片：兜底卡片把 CLI 那段排版文本整个塞进 `<pre>`，开头一句
// 「This session is tmp-d7 [2f3aab] — the name other sessions use to message it…」
// 占掉大半屏，而真正的清单读起来是一堆 `·` 分隔的行。
//
// 与 `ToolSearchCard` 同一口径（用户明确要求）：**步骤行只写个数，展开只留列表**。
// 不显示「本次会话自己叫什么」——那属于排障信息，而且每条调用都在重复同一句。
//
// **状态是这次调用的快照，不追实时**（用户明确要求）：这一行记的就是「那一刻谁在跑」。
// 想知道此刻在跑什么，页头的子智能体列表本来就是实时的，不用在这里再算一遍。
// 名字要查（CLI 只给内部 id，人话描述在 Agent 卡片上），状态不查。
import type { Item, ToolItem } from "../../lib/model";
import { listedAgents, resolveAgents } from "../../lib/peerAgents";
import { useT } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import { IconSubagent } from "../common/Icons";
import { ToolShell, type ToolStatus } from "./ToolShell";

/**
 * 当前会话的消息流，**只为查子代理名字**（不是为状态）。
 *
 * 用 `activeId` 而不是外面那个 `ToolSessionIdContext`：名字要在渲染时算，
 * 而 context 里只有一个字符串。
 */
const EMPTY_ITEMS: Item[] = [];

function useSessionItems(): Item[] {
  return useAppStore((s) => (s.activeId ? s.items[s.activeId] : undefined)) ?? EMPTY_ITEMS;
}

/** 状态：列出了几个 / 一个都没有 / 还在跑。 */
export function listAgentsStatus(item: ToolItem, t: (zh: string, en?: string) => string): ToolStatus {
  if (item.result === undefined) {
    return { label: t("查询中…", "Listing…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("查询失败", "List failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  const found = listedAgents(item).length;
  if (found === 0) {
    return { label: t("没有", "None"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  return { label: t(`${found} 个`, `${found}`), className: "bg-panel-strong text-muted", tone: "ok" };
}

/** 标题：只写列出了几个。 */
export function listAgentsTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  if (item.result === undefined) return t("列出子代理", "Listing agents");
  const found = listedAgents(item).length;
  if (found === 0) return t("列出子代理 · 没有", "List agents · None");
  return t(`列出 ${found} 个子代理 / 会话`, `Listed ${found} agents`);
}

/**
 * 状态词（就是 CLI 给的那个快照）。
 *
 * `stopped` 写成「已停止」而不是「已完成」：`settleSubagents` 只把 running 收成
 * stopped，它表达的是「拿不到结论了」，不是「成功结束」。
 */
function statusText(raw: string | undefined, t: (zh: string, en?: string) => string): string {
  switch (raw ?? "") {
    case "running":
      return t("运行中", "running");
    case "completed":
      return t("已完成", "completed");
    case "stopped":
      return t("已停止", "stopped");
    case "failed":
      return t("失败", "failed");
    case "idle":
      return t("空闲", "idle");
    default:
      return raw ?? "";
  }
}

/**
 * 一行代理：名字 + 角色 + 状态。
 *
 * `general-purpose` 不显示（`subagentTypeLabel` 同一口径）：它是默认类型，写出来
 * 只是占位置；`fork` 这类非默认类型才值得标。
 */
function AgentLine({ agent }: { agent: ReturnType<typeof resolveAgents>[number] }) {
  const t = useT();
  const type = agent.type !== undefined && agent.type !== "general-purpose" ? agent.type : "";
  const status = statusText(agent.status, t);
  const running = agent.status === "running";
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <span className="truncate chat-secondary text-ink-2">{agent.label}</span>
      {agent.ref !== undefined && (
        <span className="shrink-0 font-mono chat-caption text-faint">[{agent.ref}]</span>
      )}
      {type !== "" && <span className="shrink-0 chat-caption text-faint">{type}</span>}
      {status !== "" && (
        <span className={`ml-auto shrink-0 chat-caption ${running ? "text-brand" : "text-faint"}`}>{status}</span>
      )}
    </span>
  );
}

/** 正文：逐条一行；一个都没有时不渲染（状态胶囊已经写了「没有」）。 */
export function ListAgentsBody({ item, items }: { item: ToolItem; items: Item[] }) {
  const agents = resolveAgents(listedAgents(item), items);
  if (agents.length === 0) return null;
  return (
    <ul className="divide-y divide-line/60 px-3 py-2">
      {agents.map((agent) => (
        <li key={`${agent.kind}:${agent.id}`} className="flex min-w-0 items-center gap-2 py-1.5">
          <AgentLine agent={agent} />
        </li>
      ))}
    </ul>
  );
}

/** 订阅版正文：`ToolCardHost` 的 `Body` 契约是 `{item}`，订阅放在这一层。 */
export function ListAgentsBodyLive({ item }: { item: ToolItem }) {
  return <ListAgentsBody item={item} items={useSessionItems()} />;
}

export function ListAgentsCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconSubagent size={14} />}
      title={listAgentsTitle(item, t)}
      status={listAgentsStatus(item, t)}
    >
      <ListAgentsBodyLive item={item} />
    </ToolShell>
  );
}
