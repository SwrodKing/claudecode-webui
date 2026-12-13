// 联网搜索 / 网页抓取（`mcp__ccweb-web__*`）卡片的数据解析（纯函数）。
//
// 为什么需要：`web_search` 的结果是**后端拼好的一段文本**（`backend/cmd/ccweb/mcpweb.go`
// 的 `formatResults`），形如
//
//     查询：今日最新新闻，共 10 条结果（来源：DuckDuckGo）
//     说明：没有配置搜索密钥，正在用免费引擎兜底
//
//     1. 标题
//        https://…
//        站点：example.com
//        日期：2026-12-09
//        摘要：…
//
// 兜底卡片把这一整段塞进一个 `<pre>`：标题与链接用等宽字体连成一片，链接点不开，
// 而这条调用在过程里的意义恰恰是「搜了什么、搜到哪几条」。
//
// **两件事要说清楚**：
//   1. CLI 不转发 MCP 的结构化载荷（实测 1430 条 MCP 结果里 0 条带 `structuredContent`
//      或语义化的 `toolUseResult`），所以这里只能解析那几段固定文案；
//   2. 解析**失败就退回原文**（`searchSummary` 返回 `parsed: false`），绝不让卡片在
//      后端改了措辞之后变成一片空白——那是比 JSON 更难查的一类 bug。
//      格式的权威定义在后端那三个函数里，改文案要顺手看这里。
import type { ToolItem } from "./model";
import { toolFields, toolOptions, toolText, unknownInputJson, type ToolOption } from "./toolArgs";

/** 两条服务的工具全名（后端 `mcpweb.go`）。 */
export const WEB_SEARCH_TOOL = "mcp__ccweb-web__web_search";
export const WEB_FETCH_TOOL = "mcp__ccweb-web__web_fetch";

export const WEB_INPUT_KEYS: Record<string, readonly string[]> = {
  [WEB_SEARCH_TOOL]: ["query", "max_results"],
  [WEB_FETCH_TOOL]: ["url"],
};

/** 一条搜索结果。 */
export interface SearchHit {
  title: string;
  /** 链接（可能为空：免费引擎偶尔连标题都拼不出来）。 */
  url: string;
  /** 免费引擎给不出真实地址时的域名补偿。 */
  site: string;
  date: string;
  /** 摘录：DeepSeek 的模型向 summary 或免费引擎的 snippet，两者只会有一个。 */
  snippet: string;
}

/** `web_search` 的结果。`parsed === false` 表示这段文本不是认识的形状。 */
export interface SearchSummary {
  parsed: boolean;
  /** 实际用的查询串（后端回写的那一份，可能与入参不同——它会 trim）。 */
  query: string;
  /** 结果条数（按标题行里那个数字，不是 `hits.length`：截断时后者会少）。 */
  total: number;
  /** 真实生效的引擎（DeepSeek / DuckDuckGo / Bing）。 */
  engine: string;
  /** 降级原因；空串表示没降级。 */
  note: string;
  hits: SearchHit[];
  /** 一条都没搜到时的说明（后端把每条路的下场写在这里）。 */
  empty: string;
}

/** `web_fetch` 的结果。同样带 `parsed`。 */
export interface FetchSummary {
  parsed: boolean;
  /** 正文来自哪一路：`DeepSeek` 或 `直连抓取`（后端会标出来）。 */
  source: string;
  /** 这一路的限制说明（不执行 JS / 没密钥兜底 / 主路失败原因）。 */
  note: string;
  title: string;
  url: string;
  /** 正文（已按后端截断）。 */
  text: string;
}

/** 空的搜索摘要：还没结果 / 解析失败时用它，调用方据 `parsed` 决定要不要退回原文。 */
const EMPTY_SEARCH: SearchSummary = {
  parsed: false,
  query: "",
  total: 0,
  engine: "",
  note: "",
  hits: [],
  empty: "",
};

/**
 * 解析 `formatResults` 的输出。
 *
 * 逐行状态机，不做正则整段匹配：摘要里自带换行、链接里带 `&`，一条能吞掉整段的
 * 正则比按行推进更难查。认不出标题行（`查询：…，共 N 条结果`）就整条判为未解析。
 */
export function parseSearchResult(result: string | undefined): SearchSummary {
  const text = (result ?? "").trim();
  if (text === "") return EMPTY_SEARCH;

  const lines = text.split("\n");
  // 一条都没找到时后端只给这一句（`没有找到结果（查询：…）`），也要认。
  const none = /^没有找到结果（查询：(.*)）/.exec(lines[0] ?? "");
  if (none) {
    return { ...EMPTY_SEARCH, parsed: true, query: none[1] ?? "", empty: text };
  }

  const head = /^查询：(.*)，共 (\d+) 条结果(?:（来源：(.*)）)?\s*$/.exec(lines[0] ?? "");
  if (!head) return EMPTY_SEARCH;

  const out: SearchSummary = {
    parsed: true,
    query: (head[1] ?? "").trim(),
    total: Number(head[2] ?? 0),
    engine: (head[3] ?? "").trim(),
    note: "",
    hits: [],
    empty: "",
  };

  // 索引往后走：`1. 标题` 之后的三行/四行块归同一条。
  let current: SearchHit | null = null;
  for (const raw of lines.slice(1)) {
    const line = raw.trimEnd();
    const entry = /^\s*(\d+)\.\s*(.*)$/.exec(line);
    if (entry) {
      if (current) out.hits.push(current);
      current = { title: (entry[2] ?? "").trim(), url: "", site: "", date: "", snippet: "" };
      continue;
    }
    if (!current) {
      // 标题行下面、第一条结果之前：只可能是 `说明：…`（降级原因）。
      const note = /^说明：(.*)$/.exec(line.trim());
      if (note) out.note = (note[1] ?? "").trim();
      continue;
    }
    const field = /^\s*(地址|站点|日期|摘要)：(.*)$/.exec(line);
    if (!field) continue;
    const value = (field[2] ?? "").trim();
    switch (field[1]) {
      case "站点":
        current.site = value;
        break;
      case "日期":
        current.date = value;
        break;
      case "摘要":
        current.snippet = value;
        break;
      default:
        break;
    }
    // 缩进的那一行若不是 `字段：`，那就是链接本身（后端写的是裸 URL 行）。
  }
  if (current) out.hits.push(current);

  // 链接：后端在标题下一行写裸 URL（四空格缩进）。上面那个循环把 `字段：` 认走之后，
  // 剩下的行按位置补——这样即使将来加了新字段也不会把 URL 吞掉。
  let idx = 0;
  for (const raw of lines.slice(1)) {
    const entry = /^\s*(\d+)\.\s*/.exec(raw);
    if (entry) {
      idx = Number(entry[1]) - 1;
      continue;
    }
    const hit = out.hits[idx];
    if (!hit || hit.url !== "") continue;
    const candidate = raw.trim();
    if (/^https?:\/\//i.test(candidate)) hit.url = candidate;
  }

  // 被截断时 `hits.length < total`：卡片据此写「共 N 条，显示前 M 条」。
  return out;
}

/**
 * 解析 `formatFetched`（直连抓取）与 DeepSeek 那一路（纯 Markdown，无头）的输出。
 *
 * 直连抓取固定四行头：`来源：…` / 可选 `说明：…` / `标题：…` / `地址：…`，空行之后
 * 是正文。DeepSeek 那一路直接返回 Markdown，没有这段头——那时 `parsed` 为真但
 * `source` 为空，正文就是全文（卡片照样按正文渲染，这已经比 `<pre>` 里塞 JSON 好）。
 */
export function parseFetchResult(result: string | undefined): FetchSummary {
  const text = (result ?? "").trim();
  if (text === "") {
    return { parsed: false, source: "", note: "", title: "", url: "", text: "" };
  }
  if (!text.startsWith("来源：")) {
    // DeepSeek 那一路（或模型自己拼的说明）：整段都是正文。
    return { parsed: true, source: "", note: "", title: "", url: "", text };
  }

  const lines = text.split("\n");
  const out: FetchSummary = { parsed: true, source: "", note: "", title: "", url: "", text: "" };
  const source = /^来源：(.*)$/.exec(lines[0] ?? "");
  if (source) out.source = (source[1] ?? "").trim();

  let i = 1;
  for (; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      break;
    }
    const note = /^说明：(.*)$/.exec(line);
    if (note) {
      out.note = (note[1] ?? "").trim();
      continue;
    }
    const title = /^标题：(.*)$/.exec(line);
    if (title) {
      out.title = (title[1] ?? "").trim();
      continue;
    }
    const url = /^地址：(.*)$/.exec(line);
    if (url) {
      out.url = (url[1] ?? "").trim();
      continue;
    }
    // 认不出的头行：当作正文的开头，别丢内容。
    break;
  }
  out.text = lines.slice(i).join("\n").trim();
  return out;
}

/** `web_search` 的入参：查询串。 */
export function searchQueryOf(item: ToolItem): string {
  return toolText(toolFields(item).query);
}

/** `web_fetch` 的入参：目标地址。 */
export function fetchUrlOf(item: ToolItem): string {
  return toolText(toolFields(item).url);
}

/** 正文里其余的调参（`max_results`）。 */
export function webOptionsOf(item: ToolItem): ToolOption[] {
  const keys = WEB_INPUT_KEYS[item.name] ?? [];
  // 查询串 / 地址已经在标题行上。
  return toolOptions(item, keys, ["query", "url"]);
}

/** schema 之外的入参（后端加了字段、这边没跟上时的兜底）。 */
export function webUnknownOf(item: ToolItem): string {
  return unknownInputJson(item, WEB_INPUT_KEYS[item.name] ?? []);
}
