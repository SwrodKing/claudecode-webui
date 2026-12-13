import { describe, expect, it } from "vitest";
import type { ToolItem } from "./model";
import {
  BROWSER_TOOL_PREFIX,
  BROWSER_TOOLS,
  browserOptionsOf,
  browserScriptOf,
  browserTargetOf,
  browserToolOf,
  browserUnknownOf,
  isBrowserTool,
} from "./browserTools";
import { localPathOf } from "./toolArgs";

function tool(name: string, input: unknown = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: `${BROWSER_TOOL_PREFIX}${name}`,
    input,
  };
}

describe("browserToolOf / isBrowserTool", () => {
  it("取出短名，只认这十个工具", () => {
    expect(browserToolOf(tool("browser_click"))).toBe("browser_click");
    expect(isBrowserTool(`${BROWSER_TOOL_PREFIX}browser_click`)).toBe(true);
    // 别的服务的同名工具不是我们的（Playwright 插件的 `browser_click` 参数形状不同）。
    expect(isBrowserTool("mcp__plugin_playwright_playwright__browser_click")).toBe(false);
    expect(isBrowserTool("mcp__ccweb-browser__browser_future")).toBe(false);
    expect(BROWSER_TOOLS).toHaveLength(10);
  });
});

describe("browserTargetOf", () => {
  it("browser_open 的 http(s) 地址是链接", () => {
    expect(browserTargetOf(tool("browser_open", { url: "https://x.test/a" }))).toEqual({
      kind: "link",
      url: "https://x.test/a",
    });
  });

  // 没写协议的地址与右侧栏浏览器标签同一套判定（`lib/browserUrl`）：`example.com`
  // 补成 https、`192.168.1.5:8080` 补成 http，都能当链接点。
  it("没写协议的裸域名 / IP 也认成链接", () => {
    expect(browserTargetOf(tool("browser_open", { url: "example.com" }))).toEqual({
      kind: "link",
      url: "example.com",
    });
    expect(browserTargetOf(tool("browser_open", { url: "192.168.1.5:8080" }))).toEqual({
      kind: "link",
      url: "192.168.1.5:8080",
    });
  });

  it("本机绝对路径是文件，file:// 折成路径", () => {
    expect(browserTargetOf(tool("browser_open", { url: "/vol1/ws/a.html" }))).toEqual({
      kind: "file",
      path: "/vol1/ws/a.html",
    });
    expect(browserTargetOf(tool("browser_open", { url: "file:///vol1/ws/a%20b.html" }))).toEqual({
      kind: "file",
      path: "/vol1/ws/a b.html",
    });
  });

  // 认不出的协议头不能当文件路径：那会让 `ToolFileRow` 去 stat 一个叫
  // `about:blank` 的文件。
  it("认不出的协议头只当文字", () => {
    expect(browserTargetOf(tool("browser_open", { url: "about:blank" }))).toEqual({
      kind: "text",
      text: "about:blank",
    });
  });

  it("点击 / 填写把 ref、selector、文字摆成一行", () => {
    expect(browserTargetOf(tool("browser_click", { ref: "e3" }))).toEqual({ kind: "text", text: "ref e3" });
    expect(browserTargetOf(tool("browser_click", { selector: ".btn", text: "提交" }))).toEqual({
      kind: "text",
      text: "selector .btn · text 提交",
    });
    expect(browserTargetOf(tool("browser_type", { ref: "e7", text: "hello" }))).toEqual({
      kind: "text",
      text: "ref e7 · text hello",
    });
    expect(browserTargetOf(tool("browser_press", { key: "Enter" }))).toEqual({ kind: "text", text: "key Enter" });
    expect(browserTargetOf(tool("browser_text", { selector: "main" }))).toEqual({
      kind: "text",
      text: "selector main",
    });
  });

  it("截图：绝对路径交给文件行，相对路径只显示", () => {
    expect(browserTargetOf(tool("browser_screenshot", { path: "/vol1/ws/shot.png" }))).toEqual({
      kind: "file",
      path: "/vol1/ws/shot.png",
    });
    // 模型给的相对路径基准不一定是会话 cwd，点开可能指到不相干的旧图。
    expect(browserTargetOf(tool("browser_screenshot", { path: ".scratch/zoom.png" }))).toEqual({
      kind: "path",
      path: ".scratch/zoom.png",
    });
    // 没写 path 时后端用默认位置，说清楚它是什么。
    expect(browserTargetOf(tool("browser_screenshot", {}))).toEqual({
      kind: "text",
      text: ".ccweb-browser/shot-*.png",
    });
  });

  it("status / close 没有目标", () => {
    expect(browserTargetOf(tool("browser_status"))).toBeNull();
    expect(browserTargetOf(tool("browser_close"))).toBeNull();
  });
});

describe("browserOptionsOf", () => {
  it("目标字段与脚本不进参数行，false / 0 不显示", () => {
    const open = tool("browser_open", { url: "https://x.test", wait_until: "networkidle", timeout_ms: 0 });
    expect(browserOptionsOf(open)).toEqual([{ key: "wait_until", value: "networkidle" }]);

    const shot = tool("browser_screenshot", { path: "/tmp/a.png", full_page: false });
    expect(browserOptionsOf(shot)).toEqual([]);

    const evalTool = tool("browser_eval", { script: "document.title", max_chars: 500 });
    expect(browserOptionsOf(evalTool)).toEqual([{ key: "max_chars", value: "500" }]);
  });

  it("布尔真值写成 true", () => {
    expect(browserOptionsOf(tool("browser_screenshot", { path: "/tmp/a.png", full_page: true }))).toEqual([
      { key: "full_page", value: "true" },
    ]);
  });
});

describe("browserScriptOf / browserUnknownOf", () => {
  it("只有 browser_eval 有脚本", () => {
    expect(browserScriptOf(tool("browser_eval", { script: " document.title " }))).toBe("document.title");
    expect(browserScriptOf(tool("browser_click", { script: "x" }))).toBe("");
  });

  // 后端 schema 加了字段、这边没跟上时的那条兜底：不丢掉、也不假装没有。
  it("schema 之外的字段折成 JSON", () => {
    expect(browserUnknownOf(tool("browser_click", { ref: "e3", future_flag: true }))).toBe(
      JSON.stringify({ future_flag: true }, null, 2),
    );
    expect(browserUnknownOf(tool("browser_click", { ref: "e3" }))).toBe("");
  });
});

describe("localPathOf", () => {
  it("只在 file:// 时折成路径", () => {
    expect(localPathOf("file:///a/b.png")).toBe("/a/b.png");
    expect(localPathOf("/a/b.png")).toBe("/a/b.png");
    expect(localPathOf("")).toBe("");
  });
});
