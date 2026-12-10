import { describe, expect, it } from "vitest";
import { sessionToMarkdown } from "./sessionExport";
import type { Item } from "./model";

const items: Item[] = [
  { id: "u", seq: 0, ts: 0, kind: "user", text: "你好" },
  { id: "a", seq: 1, ts: 0, kind: "assistant", text: "你好，**世界**。", streaming: false },
  { id: "t", seq: 2, ts: 0, kind: "tool", toolUseId: "x", name: "Bash", input: { command: "ls" }, result: "a\nb" },
  { id: "r", seq: 3, ts: 0, kind: "result", durationMs: 1000, costUsd: 1.23 },
];

describe("sessionToMarkdown", () => {
  it("包含用户/助手/工具，跳过费用", () => {
    const md = sessionToMarkdown({ title: "测试会话", cwd: "/tmp/proj", items, locale: "zh", now: new Date("2026-01-01T00:00:00Z") });
    expect(md).toContain("# 测试会话");
    expect(md).toContain("## 用户");
    expect(md).toContain("## Claude");
    expect(md).toContain("工具: Bash");
    expect(md).toContain('"command": "ls"');
    expect(md).not.toContain("1.23");
    expect(md).not.toContain("$");
  });

  it("英文标题与空标题回落", () => {
    const md = sessionToMarkdown({ title: "", cwd: "/x", items: [], locale: "en" });
    expect(md.startsWith("# Claude Code 2")).toBe(true);
    expect(md).toContain("Workspace");
  });

  // CLI 包装的上游报错不是模型说的话：导出里不能顶着「Claude」的标题、把网关 JSON
  // 当正文贴进去。字段解析与界面共用 `lib/apiError`。
  it("上游报错按「上游报错」导出，不冒充 Claude 的回答", () => {
    const md = sessionToMarkdown({
      title: "t",
      cwd: "/x",
      items: [
        { id: "u", seq: 0, ts: 0, kind: "user", text: "问题" },
        {
          id: "e",
          seq: 1,
          ts: 0,
          kind: "assistant",
          streaming: false,
          apiError: true,
          text: 'API Error: Request rejected (429) · {"code":6004,"msg":"使用量已超出频率限制","requestId":"abc123"}',
        },
      ],
      locale: "zh",
    });
    // 状态码由 `apiErrorSummary` 带上，只出现一次。
    expect(md).toContain("上游报错: 使用量已超出频率限制 (HTTP 429)");
    expect(md).toContain("`abc123`");
    // 不再是「## Claude」下面一坨 JSON。
    expect(md).not.toContain('"code":6004');
    expect(md).not.toContain("HTTP 429 (HTTP 429)");
  });
});
