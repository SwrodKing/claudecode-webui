import { describe, expect, it } from "vitest";
import { mcpToolIcon } from "./toolIcon";
import { IconChecklist, IconClock, IconGlobe, IconHistory, IconMonitor, IconSearch, IconWrench } from "../common/Icons";

describe("mcpToolIcon", () => {
  // 三组各一枚专属图标：一屏里「联网搜索 / 点击元素 / 新建自动化任务」不靠读字也能分开。
  it("联网工具用地球", () => {
    expect(mcpToolIcon("mcp__ccweb-web__web_search")).toBe(IconGlobe);
    expect(mcpToolIcon("mcp__ccweb-web__web_fetch")).toBe(IconGlobe);
  });

  it("内置浏览器用显示器", () => {
    // 10 个操作一个不少（与 backend/cmd/ccweb/mcpbrowser.go 的常量表对应）。
    for (const tool of [
      "browser_open",
      "browser_close",
      "browser_click",
      "browser_type",
      "browser_press",
      "browser_screenshot",
      "browser_snapshot",
      "browser_text",
      "browser_eval",
      "browser_status",
    ]) {
      expect(mcpToolIcon(`mcp__ccweb-browser__${tool}`), tool).toBe(IconMonitor);
    }
  });

  it("自动化任务用时钟", () => {
    expect(mcpToolIcon("mcp__ccweb__schedule_list")).toBe(IconClock);
    expect(mcpToolIcon("mcp__ccweb__schedule_create")).toBe(IconClock);
    expect(mcpToolIcon("mcp__ccweb__schedule_edit")).toBe(IconClock);
  });

  it("历史会话搜索 / 读取各有专属图标", () => {
    expect(mcpToolIcon("mcp__ccweb__session_search")).toBe(IconSearch);
    expect(mcpToolIcon("mcp__ccweb__session_read")).toBe(IconHistory);
  });

  it("任务清单用清单图标", () => {
    expect(mcpToolIcon("mcp__ccweb__todo_write")).toBe(IconChecklist);
  });

  // 认的是短名：换服务名不影响（第三方 MCP 的 web_search 也是联网搜索）。
  it("按短名匹配，不看服务名", () => {
    expect(mcpToolIcon("mcp__a2a__web_search")).toBe(IconGlobe);
    expect(mcpToolIcon("mcp__plugin_playwright_playwright__browser_click")).toBe(IconMonitor);
  });

  // 不知道是什么就返回 undefined，让调用方回扳手——**不猜**：画错比画通用图标更糟。
  it("未收录的工具返回 undefined（调用方回扳手）", () => {
    expect(mcpToolIcon("mcp__fs__stat")).toBeUndefined();
    expect(mcpToolIcon("mcp__ccweb-browser__browser_future")).toBeUndefined();
    // 内置工具不归它管（`Read` 有自己的卡片与图标）。
    expect(mcpToolIcon("Bash")).toBeUndefined();
    expect(mcpToolIcon("Read")).toBeUndefined();
  });

  // 扳手本身不在表里：这里只回答「有没有专属的一枚」。
  it("扳手不是表里的值", () => {
    const all = [
      "mcp__ccweb-web__web_search",
      "mcp__ccweb-browser__browser_open",
      "mcp__ccweb__schedule_create",
    ].map((n) => mcpToolIcon(n));
    expect(all).not.toContain(IconWrench);
  });
});
