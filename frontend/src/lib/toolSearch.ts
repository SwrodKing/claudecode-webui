// `ToolSearch`（工具的延迟加载）这一次调用找到了哪些工具。
//
// 为什么不直接显示 `item.result`：那条结果是 `[{type:"tool_reference", tool_name:"…"}]`
// ——`textOfContent` 认不出 `text` 字段，会把它整块 JSON 化成一行，几行的工具清单读起来
// 是一串转义引号。而这条调用在过程里的意义只有一句「它查到了哪些工具」。
//
// 两个来源，**结构化的优先**：
//   - `tool_use_result`（实时流）/`toolUseResult`（转录）里的 `matches` 是权威字段；
//   - 拿不到结构化结果时（老版本 / 转录被裁剪）退回解析结果文本里的 `tool_reference` 块。
//     两种都认不出来就是空清单——**不猜**。
//
// **只留 matches**：query、`max_results`、`total_deferred_tools`、连不上的 MCP 服务
// 都在卡片上删掉了（用户口径：步骤行只写查找到几个，展开只留列表）。这些字段以前
// 用来解释「为什么没找到」，但那属于排障信息，摆在每一步工具调用下面是噪音。
import type { ToolItem } from "./model";

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function names(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((n) => (typeof n === "string" ? n.trim() : "")).filter((n) => n !== "");
}

/**
 * 结果文本里的 `tool_reference` 块 → 工具名。
 *
 * 首选 `JSON.parse`（`textOfContent` 给的就是 `JSON.stringify` 的结果）；文本被
 * `MAX_INLINE_JSON` 截断时 JSON 解析会失败，那时按 `"tool_name":"…"` 逐条捞——
 * 截断只切末尾，前面那些条目仍然是完整的。两条路都失败返回空数组。
 */
function parseToolReferences(result: string | undefined): string[] {
  const text = (result ?? "").trim();
  if (text === "") return [];

  const fromBlocks = (blocks: unknown[]): string[] =>
    blocks
      .map((b) => record(b))
      .filter((b) => b?.type === "tool_reference")
      .map((b) => (typeof b!.tool_name === "string" ? b!.tool_name.trim() : ""))
      .filter((n) => n !== "");

  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) {
      const found = fromBlocks(parsed);
      if (found.length > 0) return found;
    }
  } catch {
    // 截断的 JSON：往下走正则。
  }

  return [...text.matchAll(/"tool_name"\s*:\s*"((?:[^"\\]|\\.)*)"/g)]
    .map((m) => (m[1] ?? "").replace(/\\(.)/g, "$1").trim())
    .filter((n) => n !== "");
}

/** 这次调用查到了哪些工具（查不到 / 还在跑时是空数组）。 */
export function toolSearchMatches(item: ToolItem): string[] {
  const structured = record(item.structured);
  // 字段存在就以它为准（空数组 = 确实没找到），缺了才退回解析结果文本。
  if (Array.isArray(structured?.matches)) return names(structured.matches);
  return parseToolReferences(item.result);
}

/**
 * MCP 工具全名拆成「服务名 + 工具名」（`mcp__ccweb-web__web_search` →
 * `ccweb-web` + `web_search`）；不是这个形状时返回 null，调用方原样显示。
 *
 * 与 `lib/tools.mcpShortName` 是同一套分隔约定，区别只在**这一份要服务名**：
 * 卡片每一行都要标出「这个工具来自哪个服务」，只看 `web_search` 分不清是内置搜索
 * 还是某个第三方 MCP 的同名工具。
 */
export function splitToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const parts = name.split("__");
  if (parts.length < 3) return null;
  const tool = parts[parts.length - 1] ?? "";
  const server = parts.slice(1, -1).join("__");
  if (tool === "" || server === "") return null;
  return { server, tool };
}
