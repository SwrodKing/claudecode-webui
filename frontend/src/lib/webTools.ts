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
  /**
   * 正文是不是 Markdown（可以按 `Markdown` 组件渲染）。
   *
   * 三档的来源：
   *   - 直连抓取（`internal/fetch`）：**静态 HTML 转出来的纯文本**（表格压成 `a | b`、
   *     标题压成 `##` 前缀、代码压成反引号——是「近似 Markdown 的文本」，不是完整
   *     Markdown），走 `<pre>` 能原样保住缩进；
   *   - DeepSeek `/fetch`：正文就是 **Markdown**，带 `#` 标题、`[]()` 链接、围栏代码块；
   *   - 老的 DeepSeek 结果（JSON 信封，实测 115 条）：解开后的 `content` 就是上面那份。
   */
  markdown: boolean;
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
 * 解析 `web_fetch` 的结果。三种形状都要认：
 *
 *   1. **直连抓取**（`formatFetched`）：四行头 `来源：…` / 可选 `说明：…` / `标题：…` /
 *      `地址：…`，空行之后是正文（静态 HTML 转出的纯文本，走 `<pre>`）；
 *   2. **DeepSeek `/fetch` 的 JSON 信封**（老转录 / 后端还没解开的响应）：整段是
 *      `{"content":"…","title":…,"url":…,"content_length":…,"truncated":…}`。后端
 *      `search.Fetch` 现在已经解开了（`unwrapFetch`），但**旧转录里仍是这串 JSON**——
 *      不认它就等于那几条历史对话的抓取卡片永远是一坨花括号（实测 115 条）；
 *   3. **纯 Markdown**（解开后的 DeepSeek 正文，或别家兼容端点回的裸 Markdown）：
 *      没有那段头，整段就是正文，`markdown: true`。
 *
 * 直连那一路的纯文本**不走 Markdown**：它是 HTML 扫描器转出来的（表格压成 `a | b`、
 * 代码块留反引号），按 Markdown 渲染会把缩进与换行压成一团。
 */
export function parseFetchResult(result: string | undefined): FetchSummary {
  const text = (result ?? "").trim();
  if (text === "") {
    return { parsed: false, source: "", note: "", title: "", url: "", text: "", markdown: false };
  }

  // 2. DeepSeek 信封：以 `{` 开头且能解出字符串 `content`（老转录 / 后端未解开）。
  const env = unwrapFetchEnvelope(text);
  if (env) {
    return {
      parsed: true,
      source: "DeepSeek",
      note: env.truncated ? "上游已截断，原页面更长" : "",
      title: env.title,
      url: env.url,
      text: env.content.trim(),
      markdown: true,
    };
  }

  // 1. 直连抓取：四行头 + 正文。
  if (text.startsWith("来源：")) {
    const lines = text.split("\n");
    const out: FetchSummary = { parsed: true, source: "", note: "", title: "", url: "", text: "", markdown: false };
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

  // 3. 纯 Markdown（DeepSeek 解开后 / 别家兼容端点）。`**标题**: …` 是 DeepSeek 的
  //    正文开头：从它取标题，正文原样（它本身也是正文的一部分）。
  const titleMatch = /^\*\*标题\*\*:\s*(.*)$/.exec(text.split("\n")[0] ?? "");
  return {
    parsed: true,
    source: /^\*\*标题\*\*:/.test(text) ? "DeepSeek" : "",
    note: "",
    title: titleMatch ? (titleMatch[1] ?? "").trim() : "",
    url: "",
    text,
    markdown: true,
  };
}

/** DeepSeek `/fetch` 的 JSON 信封（只取要用的字段）。 */
interface FetchEnvelope {
  content: string;
  title: string;
  url: string;
  truncated: boolean;
}

/**
 * 解开 DeepSeek 的 `/fetch` JSON 信封；不是信封（裸 Markdown / 截断的坏 JSON）时返回 null。
 *
 * **截断的 JSON 也要尽量解**：`maxFetchText` 截断会切在字符串中间，`JSON.parse` 直接抛。
 * 实测 6 条 40k 截断的结果标题与正文都在前面——用正则捞出 `content` 的开头比整条判
 * 「解析失败退回原文」有用（否则用户看到的就是一串花括号）。
 */
function unwrapFetchEnvelope(text: string): FetchEnvelope | null {
  if (!text.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).content === "string") {
      const rec = parsed as Record<string, unknown>;
      return {
        content: rec.content as string,
        title: typeof rec.title === "string" ? rec.title : "",
        url: typeof rec.url === "string" ? rec.url : "",
        truncated: rec.truncated === true,
      };
    }
  } catch {
    // 截断 / 坏的 JSON：往下走正则捞。
  }
  const content = unescapeJsonString(/"content"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text)?.[1] ?? "");
  if (content === "") return null;
  return {
    content,
    title: unescapeJsonString(/"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? ""),
    url: unescapeJsonString(/"url"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? ""),
    truncated: /"truncated"\s*:\s*true/.test(text),
  };
}

/** JSON 字符串字面量的转义还原（`\n` → 换行、`\"` → 引号、`\uXXXX` → 字符）。 */
function unescapeJsonString(raw: string): string {
  if (raw === "") return "";
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    // 截断切在转义中间（`\` 或 `\u12` 半截）：手工还原常见转义，其余原样。
    return raw
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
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
