import { describe, expect, it } from "vitest";
import type { ToolItem } from "./model";
import { toolCallTitle, toolLabel, toolSummary } from "./tools";

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Bash",
    input: {},
    ...over,
  };
}

describe("toolSummary", () => {
  it("Bash 优先用模型写的 description，没有才退回命令首行", () => {
    // 命令常是 `cd … && grep …` 这种看不出目的的长链；description 才是这一步的意图。
    expect(toolSummary(tool({ input: { command: "ls -la /tmp\necho done", description: "看看临时目录" } }))).toBe(
      "看看临时目录",
    );
    // 没有 description（老版本 / 部分中转）时退回命令首行：多行脚本只显示第一行。
    expect(toolSummary(tool({ input: { command: "ls -la /tmp\necho done" } }))).toBe("ls -la /tmp");
    // 空串按「没给」处理，不能渲染成一行空白。
    expect(toolSummary(tool({ input: { command: "make test", description: "   " } }))).toBe("make test");
  });

  it("文件类工具显示路径", () => {
    expect(toolSummary(tool({ name: "Read", input: { file_path: "/w/a.md" } }))).toBe("/w/a.md");
    expect(toolSummary(tool({ name: "Write", input: { file_path: "/w/b.md", content: "很长很长的正文" } }))).toBe("/w/b.md");
    expect(toolSummary(tool({ name: "Edit", input: { file_path: "/w/c.ts" } }))).toBe("/w/c.ts");
  });

  // 提问的行摘要要能看出「问了什么」：给数组长度没有任何信息量（兜底会返回 [2]）。
  it("AskUserQuestion 取第一道题的正文", () => {
    expect(
      toolSummary(
        tool({
          name: "AskUserQuestion",
          input: { questions: [{ question: "用哪个数据库？" }, { question: "要哪些章节？" }] },
        }),
      ),
    ).toBe("用哪个数据库？");
    expect(toolSummary(tool({ name: "AskUserQuestion", input: { questions: [] } }))).toBe("");
  });

  it("Glob 给「模式 · 路径」", () => {
    expect(toolSummary(tool({ name: "Glob", input: { pattern: "**/*.ts", path: "src" } }))).toBe("**/*.ts · src");
  });

  it("Agent 用任务描述，没有描述才退回 prompt 首行", () => {
    expect(toolSummary(tool({ name: "Agent", input: { description: "查依赖", prompt: "ignored" } }))).toBe("查依赖");
    expect(toolSummary(tool({ name: "Agent", input: { prompt: "第一行\n第二行" } }))).toBe("第一行");
  });

  // 一条 `python -c "…"` 能有几万字符：CSS 的 truncate 只是视觉截断，
  // 文本照样整段进 DOM 与可访问性树，所以出口必须统一截断。
  it("已知工具的长入参同样会截断", () => {
    const long = "python -c " + "x".repeat(5000);
    const summary = toolSummary(tool({ input: { command: long } }));
    expect(summary.length).toBeLessThanOrEqual(161);
    expect(summary.endsWith("…")).toBe(true);
    const plan = toolSummary(tool({ name: "ExitPlanMode", input: { plan: "第一步 " + "y".repeat(5000) } }));
    expect(plan.length).toBeLessThanOrEqual(161);
  });

  it("未知工具回落第一个字符串参数", () => {
    expect(toolSummary(tool({ name: "SomeFutureTool", input: { count: 3, note: "看看这个" } }))).toBe("看看这个");
  });

  it("未知工具只有数组参数时显示长度", () => {
    expect(toolSummary(tool({ name: "SomeFutureTool", input: { todos: [{}, {}] } }))).toBe("[2]");
  });

  it("空入参不返回脏字符", () => {
    expect(toolSummary(tool({ name: "SomeFutureTool", input: {} }))).toBe("");
    expect(toolSummary(tool({ name: "SomeFutureTool", input: null }))).toBe("");
  });

  it("超长内容截断，不把整段文件塞进 DOM", () => {
    const long = "x".repeat(500);
    const out = toolSummary(tool({ name: "SomeFutureTool", input: { blob: long } }));
    expect(out.length).toBeLessThanOrEqual(161);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("toolLabel", () => {
  const zh = (z: string) => z;
  const en = (_z: string, e?: string) => e ?? _z;

  it("中文界面给「在做什么」，不是英文工具名", () => {
    expect(toolLabel("Bash", zh)).toBe("运行命令");
    // 读写类只有两个字：这一行后面紧跟着文件路径，「文件」是重复的，
    // 多出来的宽度直接从路径的可显示空间里扣。
    expect(toolLabel("Read", zh)).toBe("读取");
    expect(toolLabel("Edit", zh)).toBe("编辑");
    expect(toolLabel("Write", zh)).toBe("写入");
    expect(toolLabel("Grep", zh)).toBe("搜索内容");
    // 工具的延迟加载是内置工具（2.1.325 起 MCP 工具默认藏在它后面），语义稳定，
    // 所以收录；不收录时那一行是「调用工具 ToolSearch」，看着像在调一个叫
    // ToolSearch 的外部工具，而它其实是在**找工具**。
    expect(toolLabel("ToolSearch", zh)).toBe("查找工具");
    // **没收录的工具回落原名**（`Delete` 曾经被「以为 CLI 偶尔会有」收进表里，
    // 而 2.1.3xx 的工具集里并没有它）。未知工具走 `GenericCard` 兜底，
    // 要加名字得先确认那一版真的存在这个工具。
    expect(toolLabel("Delete", zh)).toBe("Delete");
  });

  // 英文用户看 `Bash` / `Read` 就是最短的说明，翻成 "Run command" 反而和官方文档对不上。
  it("英文界面原样回工具名", () => {
    expect(toolLabel("Bash", en)).toBe("Bash");
    expect(toolLabel("Read", en)).toBe("Read");
  });

  // 未知工具（CLI 版本漂移）绝不能变成空标题：空标题整行只剩一个摘要。
  it("未收录的工具回落原名", () => {
    expect(toolLabel("SomeFutureTool", zh)).toBe("SomeFutureTool");
  });

  // MCP 工具的整串前缀 `mcp__<服务>__` 会吃掉标题几乎全部宽度，而「这一步在做什么」
  // 看的是工具名本身；完整名字留在卡片的 title 悬停里。
  it("MCP 工具只留最后一段名字", () => {
    expect(toolLabel("mcp__fs__stat", zh)).toBe("stat");
    expect(toolLabel("mcp__ccweb-web__web_fetch", zh)).toBe("web_fetch");
    // 不是这个形状时原样返回，不要硬切。
    expect(toolLabel("mcp__malformed", zh)).toBe("mcp__malformed");
  });
});

describe("toolCallTitle", () => {
  const zh = (z: string) => z;
  const en = (_z: string, e?: string) => e ?? _z;

  // 收录过的工具自己就是一句人话（「运行命令」「读取」）：再补「调用工具」是同一件事
  // 说两遍，还从后面的摘要里扣掉四个字的宽度。
  it("有中文名的工具不加前缀", () => {
    expect(toolCallTitle("Bash", zh)).toBe("运行命令");
    expect(toolCallTitle("Read", zh)).toBe("读取");
    expect(toolCallTitle("WebSearch", zh)).toBe("搜索网页");
    expect(toolCallTitle("ToolSearch", zh)).toBe("查找工具");
  });

  // MCP 与版本漂移带来的新工具只剩一个裸名字：不加前缀，读者看不出这一行是
  // 「模型调用了一个工具」。
  it("MCP 与未收录的工具补「调用工具」", () => {
    expect(toolCallTitle("mcp__ccweb-web__web_fetch", zh)).toBe("调用工具 web_fetch");
    expect(toolCallTitle("SomeFutureTool", zh)).toBe("调用工具 SomeFutureTool");
  });

  it("英文界面同样区分两档", () => {
    expect(toolCallTitle("Bash", en)).toBe("Bash");
    expect(toolCallTitle("mcp__ccweb-web__web_fetch", en)).toBe("Call tool web_fetch");
  });
});
