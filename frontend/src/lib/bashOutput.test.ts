import { describe, expect, it } from "vitest";

import { bashOutputOf, isEmptyOutput } from "./bashOutput";
import type { ToolItem } from "./model";

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Bash",
    input: { command: "grep -n foo bar" },
    ...over,
  };
}

/**
 * 真实字段形态：本机转录 37,427 条 Bash 结果里 `tool_use_result` 的公共键。
 * 各用例只覆盖自己关心的那几个，其余保持与真实数据一致。
 */
function structured(over: Record<string, unknown> = {}) {
  return {
    stdout: "",
    stderr: "",
    interrupted: false,
    isImage: false,
    noOutputExpected: false,
    ...over,
  };
}

const SENTINEL = "(Bash completed with no output)";

describe("isEmptyOutput", () => {
  it("字段与文案都说空：收掉", () => {
    expect(isEmptyOutput(tool({ result: SENTINEL, structured: structured() }))).toBe(true);
  });

  it("正文是空串、字段也空：收掉", () => {
    expect(isEmptyOutput(tool({ result: "", structured: structured() }))).toBe(true);
  });

  it("stdout 有内容：不收（有真输出）", () => {
    expect(isEmptyOutput(tool({ result: "ok", structured: structured({ stdout: "ok" }) }))).toBe(false);
  });

  it("只有 stderr：不收（错误信息不能被藏）", () => {
    expect(isEmptyOutput(tool({ result: "boom", structured: structured({ stderr: "boom" }) }))).toBe(false);
  });

  // CLI 换了措辞、也没留下别的字段：仍然收掉（第 4 条）。这是 PR2 原本要保证的事。
  it("CLI 换了措辞、无附加字段：照样收掉（判据不是句子）", () => {
    expect(isEmptyOutput(tool({ result: "Command finished silently.", structured: structured() }))).toBe(true);
  });

  // 回归（真实数据 114 条）：`returnCodeInterpretation` 不是正文的替代品。这些记录
  // 的正文仍是那句哨兵，用户看到的还是一个空壳。附加字段排在哨兵判断之后才看。
  it("附加字段有值但正文仍是哨兵句：照样收掉", () => {
    const r = structured({ returnCodeInterpretation: "No matches found" });
    expect(isEmptyOutput(tool({ result: SENTINEL, structured: r }))).toBe(true);
  });

  // 回归（真实数据 7 条）：正文是「你读过的文件被改了，编辑前先 Read」，这句是
  // 模型和用户唯一的线索，不能因为 stdout 为空就收掉。
  it("staleReadFileStateHint：正文有信息就不收", () => {
    const hint = "[This command modified 1 file you've previously read: src/lib/pptx.ts. Call Read before editing.]";
    const r = structured({ staleReadFileStateHint: hint });
    expect(isEmptyOutput(tool({ result: hint, structured: r }))).toBe(false);
  });

  // 同一个坑的通用形态：CLI 以后新加的字段也不许漏。故意用一个**不存在**的键名——
  // 测的是「看不懂的字段一律当有东西」这条规则，不是某个具体字段。
  it("未知字段有值：不收（黑名单，不是白名单）", () => {
    const r = structured({ someFutureFieldCliAdds: "something the user should see" });
    expect(isEmptyOutput(tool({ result: "whatever", structured: r }))).toBe(false);
  });

  it("未知字段是空值 / false / 空数组 / 空对象：不算有内容", () => {
    for (const v of [undefined, null, false, "", [], {}]) {
      const r = structured({ someFutureFieldCliAdds: v });
      expect(isEmptyOutput(tool({ result: "Command finished silently.", structured: r }))).toBe(true);
    }
  });

  it("布尔状态位（dangerouslyDisableSandbox）不单独算内容", () => {
    const r = structured({ dangerouslyDisableSandbox: true });
    expect(isEmptyOutput(tool({ result: "Command finished silently.", structured: r }))).toBe(true);
  });

  it("后台命令：stdout 为空但正文是启动回执，不收", () => {
    const r = structured({ backgroundTaskId: "bpjelqyij", backgroundOutputPath: "/tmp/x.out" });
    const t = "Command running in background with ID: bpjelqyij. Output is being written to: /tmp/x.out";
    expect(isEmptyOutput(tool({ result: t, structured: r }))).toBe(false);
  });

  it("大输出外置：正文是 persisted-output 说明，不收", () => {
    const r = structured({ persistedOutputPath: "/tmp/x.out", persistedOutputSize: 334438 });
    expect(isEmptyOutput(tool({ result: "<persisted-output> Output too large (326.6KB)", structured: r }))).toBe(false);
  });

  it("拿不到 structured（老数据 / 并行 tool_result）：只有空文本才收", () => {
    expect(isEmptyOutput(tool({ result: "   " }))).toBe(true);
    expect(isEmptyOutput(tool({ result: "some text" }))).toBe(false);
    // 认不出的句子也不收：不冒充知道。
    expect(isEmptyOutput(tool({ result: SENTINEL }))).toBe(false);
  });

  it("result 还没到：不收", () => {
    expect(isEmptyOutput(tool())).toBe(false);
  });
});

describe("bashOutputOf", () => {
  it("空输出：empty，不报行数", () => {
    expect(bashOutputOf(tool({ result: SENTINEL, structured: structured() }))).toEqual({ empty: true, lines: 0 });
  });

  it("有 stdout：不 empty，按真行数报", () => {
    expect(bashOutputOf(tool({ result: "a\nb\nc", structured: structured({ stdout: "a\nb\nc" }) }))).toEqual({
      empty: false,
      lines: 3,
    });
  });

  it("末尾换行不多算一行", () => {
    expect(bashOutputOf(tool({ result: "ok\n", structured: structured({ stdout: "ok\n" }) })).lines).toBe(1);
  });

  // 报错的空输出：那行说明是唯一线索，照常显示正文（红色）。
  it("报错的空输出不算 empty，正文照常显示", () => {
    expect(bashOutputOf(tool({ result: "Exit code 2", isError: true, structured: structured() }))).toEqual({
      empty: false,
      lines: 1,
    });
  });

  it("报错 + 正文恰好是哨兵句：也照常显示", () => {
    expect(bashOutputOf(tool({ result: SENTINEL, isError: true, structured: structured() })).empty).toBe(false);
  });

  it("result 还没到：不 empty、0 行（由调用方决定不画面板）", () => {
    expect(bashOutputOf(tool())).toEqual({ empty: false, lines: 0 });
  });
});
