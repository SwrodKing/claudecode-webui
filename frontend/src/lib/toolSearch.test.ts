import { describe, expect, it } from "vitest";
import type { ToolItem } from "./model";
import { splitToolName, toolSearchMatches } from "./toolSearch";

function search(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "ToolSearch",
    input: { query: "web_search", max_results: 5 },
    ...over,
  };
}

/** 实时流里 `tool_use_result` 落到 `structured` 的那一份（实测 2.1.325 的形状）。 */
const STRUCTURED = { matches: ["mcp__ccweb-web__web_search"], query: "web_search", total_deferred_tools: 16 };

/** 结果文本：`textOfContent` 认不出 `tool_reference` 的 `text`，会整块 JSON 化。 */
const REFERENCE_TEXT = JSON.stringify([{ type: "tool_reference", tool_name: "mcp__ccweb-web__web_search" }]);

describe("toolSearchMatches", () => {
  it("优先读 tool_use_result 的 matches", () => {
    expect(toolSearchMatches(search({ structured: STRUCTURED, result: REFERENCE_TEXT, doneAt: 1 }))).toEqual([
      "mcp__ccweb-web__web_search",
    ]);
  });

  // 回放里 `tool_use_result` 可能被裁掉（实测同一批转录里既有也有没有的那条）：
  // 那时要能从结果文本里把 tool_reference 块捞回来，否则回放里全是「没找到」。
  it("没有结构化结果时从结果文本里捞 tool_reference", () => {
    expect(toolSearchMatches(search({ result: REFERENCE_TEXT, doneAt: 1 }))).toEqual(["mcp__ccweb-web__web_search"]);
  });

  // 结果被 MAX_INLINE_JSON 截断时 JSON 解析会失败。截断只切末尾，所以**前面几条**的
  // `tool_name` 仍然完整、能逐条捞回来；被切在半截的那条留不住（宁可少一条，也不猜）。
  it("结果文本被截断时按正则逐条捞完整的那几条", () => {
    const full = JSON.stringify([
      { type: "tool_reference", tool_name: "TaskCreate" },
      { type: "tool_reference", tool_name: "TaskUpdate" },
      { type: "tool_reference", tool_name: "mcp__ccweb-web__web_search" },
    ]);
    expect(toolSearchMatches(search({ result: full.slice(0, full.length - 10), doneAt: 1 }))).toEqual([
      "TaskCreate",
      "TaskUpdate",
    ]);
  });

  // `matches` 字段存在且为空 = 确实没找到：不能因为空就去解析文本（那段文本是
  // "No matching deferred tools found"，解析不出东西，但判据该是字段而不是文本）。
  it("结构化里 matches 为空数组时就是没找到", () => {
    const item = search({
      structured: { matches: [], query: "playwright", total_deferred_tools: 17 },
      result: "No matching deferred tools found",
      doneAt: 1,
    });
    expect(toolSearchMatches(item)).toEqual([]);
  });

  it("还在跑（没有结果）时是空清单，不抛", () => {
    expect(toolSearchMatches(search({ input: {} }))).toEqual([]);
  });

  it("入参形状不对（null / 数组）不抛", () => {
    expect(toolSearchMatches(search({ input: null }))).toEqual([]);
    expect(toolSearchMatches(search({ input: [1, 2] }))).toEqual([]);
  });
});

describe("splitToolName", () => {
  it("MCP 工具拆成服务名与工具名", () => {
    expect(splitToolName("mcp__ccweb-web__web_search")).toEqual({ server: "ccweb-web", tool: "web_search" });
    expect(splitToolName("mcp__plugin_playwright_playwright__browser_navigate")).toEqual({
      server: "plugin_playwright_playwright",
      tool: "browser_navigate",
    });
  });

  // 内置工具没有服务名：原样显示，不要硬塞一个空的服务标签。
  it("内置工具与畸形名字返回 null", () => {
    expect(splitToolName("SendMessage")).toBeNull();
    expect(splitToolName("mcp__malformed")).toBeNull();
    expect(splitToolName("mcp____tool")).toBeNull();
  });
});
