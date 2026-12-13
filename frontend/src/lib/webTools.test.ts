import { describe, expect, it } from "vitest";
import type { ToolItem } from "./model";
import {
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,
  fetchUrlOf,
  parseFetchResult,
  parseSearchResult,
  searchQueryOf,
  webOptionsOf,
  webUnknownOf,
} from "./webTools";

function tool(name: string, input: unknown = {}, over: Partial<ToolItem> = {}): ToolItem {
  return { id: "i1", seq: 0, ts: 0, kind: "tool", toolUseId: "tu1", name, input, ...over };
}

// 真实转录里的原文（`formatResults` 的输出），只把摘要截短——解析器要按真样子测。
const SEARCH_RESULT = `查询：今日最新新闻 头条，共 10 条结果（来源：DuckDuckGo）

1. 以习近平同志为核心的党中央引领“十五五”开局之年中国经济向新向优向好
   https://news.qq.com/rain/a/20261209A010BR00
   摘要：新华社记者 张玉薇 摄

2. 今日头条
   https://www.toutiao.com/zixun/7490026330738919460/
   站点：toutiao.com
   日期：2026-12-06
   摘要：我国为核电安全新添“国际标尺”`;

const SEARCH_WITH_NOTE = `查询：国际新闻，共 6 条结果（来源：Bing）
说明：DeepSeek 调用失败（HTTP 429）

1. 今天全世界都在看的新闻
   https://news.qq.com/rain/a/20261209A0BWZ100
   摘要：中俄蒙举行安全事务高级代表会晤`;

describe("parseSearchResult", () => {
  it("拆出查询、条数、引擎与逐条结果", () => {
    const s = parseSearchResult(SEARCH_RESULT);
    expect(s.parsed).toBe(true);
    expect(s.query).toBe("今日最新新闻 头条");
    expect(s.total).toBe(10);
    expect(s.engine).toBe("DuckDuckGo");
    expect(s.hits).toHaveLength(2);
    expect(s.hits[0]).toMatchObject({ title: expect.stringContaining("十五五"), url: "https://news.qq.com/rain/a/20261209A010BR00" });
    expect(s.hits[1]).toMatchObject({ site: "toutiao.com", date: "2026-12-06" });
    expect(s.hits[1]?.snippet).toContain("国际标尺");
  });

  // 降级原因（没有密钥 / 主路失败）要摆在卡片上：它决定「结果为什么只有摘要」。
  it("读得出降级说明", () => {
    const s = parseSearchResult(SEARCH_WITH_NOTE);
    expect(s.note).toBe("DeepSeek 调用失败（HTTP 429）");
    expect(s.hits).toHaveLength(1);
  });

  // 一条都没搜到时后端只给一句话，也要认（否则卡片会退回原文、显得像解析失败）。
  it("认「没有找到结果」", () => {
    const s = parseSearchResult("没有找到结果（查询：不存在的东西）。可以换个说法，或用 web_fetch 直接打开已知链接。");
    expect(s.parsed).toBe(true);
    expect(s.query).toBe("不存在的东西");
    expect(s.empty).not.toBe("");
  });

  // 后端改了措辞 / 结果是别的东西时判为未解析，调用方据此退回原文。
  it("认不出的文本不假装解析成功", () => {
    expect(parseSearchResult("MCP tool \"ccweb-web/web_search\" was moved to the deferred tool list").parsed).toBe(false);
    expect(parseSearchResult("").parsed).toBe(false);
    expect(parseSearchResult(undefined).parsed).toBe(false);
  });
});

const FETCH_RESULT = `来源：直连抓取（静态 HTML，未执行 JavaScript；要读动态页 / PDF 用内置浏览器）
说明：没有配置搜索密钥，正在用直连抓取兜底
标题：Example Domain
地址：https://example.com

This domain is for use in documentation examples.`;

describe("parseFetchResult", () => {
  it("拆出来源、限制说明、标题、地址与正文", () => {
    const f = parseFetchResult(FETCH_RESULT);
    expect(f.parsed).toBe(true);
    expect(f.source).toContain("直连抓取");
    expect(f.note).toContain("没有配置搜索密钥");
    expect(f.title).toBe("Example Domain");
    expect(f.url).toBe("https://example.com");
    expect(f.text).toBe("This domain is for use in documentation examples.");
  });

  // DeepSeek 那一路（配了密钥）返回的是纯 Markdown，没有那段头：整段都是正文。
  it("没有来源头时整段当正文", () => {
    const f = parseFetchResult("# 标题\n\n正文一段。");
    expect(f.parsed).toBe(true);
    expect(f.source).toBe("");
    expect(f.text).toBe("# 标题\n\n正文一段。");
  });

  it("空结果不假装解析成功", () => {
    expect(parseFetchResult("").parsed).toBe(false);
  });
});

describe("入参", () => {
  it("查询串与地址", () => {
    expect(searchQueryOf(tool(WEB_SEARCH_TOOL, { query: " 新闻 " }))).toBe("新闻");
    expect(fetchUrlOf(tool(WEB_FETCH_TOOL, { url: " https://x.test " }))).toBe("https://x.test");
  });

  it("max_results 进参数行，查询串不进（已在标题行）", () => {
    const opts = webOptionsOf(tool(WEB_SEARCH_TOOL, { query: "新闻", max_results: 15 }));
    expect(opts).toEqual([{ key: "max_results", value: "15" }]);
    expect(opts.some((o) => o.key === "query")).toBe(false);
  });

  it("schema 之外的字段折成 JSON", () => {
    expect(webUnknownOf(tool(WEB_SEARCH_TOOL, { query: "x", future: 1 }))).toContain("future");
    expect(webUnknownOf(tool(WEB_SEARCH_TOOL, { query: "x" }))).toBe("");
  });
});
