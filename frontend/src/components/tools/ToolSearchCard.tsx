// `ToolSearch`（工具的延迟加载）的卡片：这一次调用查到了哪些工具。
//
// 为什么要有专属卡片：兜底卡片把 `[{type:"tool_reference", tool_name:"…"}]` 摊成一块
// JSON，而这一行在过程里的意义只有一句「模型在找工具，找到了这几个」。
//
// **卡片上只有两样东西**：标题的个数、正文的清单。查询串、`max_results`、
// 「这次会话共有 N 个延迟工具」、连不上的 MCP 服务——这些以前都在，用户明确要求删掉
// （步骤行只写查到几个，展开只留列表）。排障需要时去看兜底卡片的参数/结果。
import type { ToolItem } from "../../lib/model";
import { splitToolName, toolSearchMatches } from "../../lib/toolSearch";
import { useT } from "../../lib/i18n";
import { IconSearch } from "../common/Icons";
import { ToolShell, type ToolStatus } from "./ToolShell";

/** 状态：查到几个 / 没找到 / 还在跑。 */
export function toolSearchStatus(item: ToolItem, t: (zh: string, en?: string) => string): ToolStatus {
  if (item.result === undefined) {
    return { label: t("查找中…", "Searching…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("查找失败", "Search failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  const found = toolSearchMatches(item).length;
  if (found === 0) {
    return { label: t("没找到", "No match"), className: "bg-amber-50 text-warn dark:bg-amber-950/30", tone: "warn" };
  }
  return {
    label: t(`找到 ${found} 个`, `Found ${found}`),
    className: "bg-panel-strong text-muted",
    tone: "ok",
  };
}

/** 标题：只写查到几个工具。 */
export function toolSearchTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  if (item.result === undefined) return t("查找工具", "Searching tools");
  const found = toolSearchMatches(item).length;
  if (found === 0) return t("查找工具 · 无匹配", "Search tools · No match");
  return t(`查找到 ${found} 个工具`, `Found ${found} tools`);
}

/** 一行工具：内置名原样，MCP 工具拆成「工具名 + 服务名」。 */
function ToolLine({ name }: { name: string }) {
  const split = splitToolName(name);
  if (!split) {
    return <span className="truncate font-mono chat-secondary text-ink-2">{name}</span>;
  }
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <span className="truncate font-mono chat-secondary text-ink-2">{split.tool}</span>
      <span className="ml-auto shrink-0 truncate chat-caption text-faint" title={name}>
        {split.server}
      </span>
    </span>
  );
}

/** 正文：查到的工具逐条一行；没找到时什么都不渲染（状态胶囊已经写了「没找到」）。 */
export function ToolSearchBody({ item }: { item: ToolItem }) {
  const matches = toolSearchMatches(item);
  if (matches.length === 0) return null;
  return (
    <ul className="divide-y divide-line/60 px-3 py-2">
      {matches.map((name) => (
        <li key={name} className="flex min-w-0 items-center gap-2 py-1.5">
          <ToolLine name={name} />
        </li>
      ))}
    </ul>
  );
}

export function ToolSearchCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconSearch size={14} />}
      title={toolSearchTitle(item, t)}
      status={toolSearchStatus(item, t)}
    >
      <ToolSearchBody item={item} />
    </ToolShell>
  );
}
