import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { BashBody } from "./BashCard";
import type { ToolItem } from "../../lib/model";

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Bash",
    input: { command: "grep -n foo bar", description: "find foo" },
    ...over,
  };
}

const text = () => document.body.textContent ?? "";

/** 真实字段形态（本机转录实测 567 条同形）。 */
function result(stdout: string, stderr = "", extra: Record<string, unknown> = {}) {
  return { stdout, stderr, interrupted: false, isImage: false, noOutputExpected: false, ...extra };
}

describe("BashBody 输出面板", () => {
  it("stdout/stderr 都空：不报行数，换成一句人话", () => {
    render(
      <BashBody
        item={tool({ result: "(Bash completed with no output)", structured: result("") })}
      />,
    );
    expect(text()).not.toContain("1 行");
    expect(text()).not.toContain("completed with no output");
    expect(text()).toContain("没有打印任何输出");
  });

  it("CLI 换了措辞也照样判成无输出（判据是字段不是句子）", () => {
    render(
      <BashBody
        item={tool({ result: "Command finished silently.", structured: result("") })}
      />,
    );
    expect(text()).toContain("没有打印任何输出");
  });

  it("有 stdout 就是有输出，哪怕只有空白以外的一行", () => {
    render(<BashBody item={tool({ result: "ok\n", structured: result("ok\n") })} />);
    expect(text()).toContain("1 行");
    expect(text()).not.toContain("没有打印任何输出");
  });

  it("只有 stderr 也是输出（错误信息不能被藏起来）", () => {
    render(<BashBody item={tool({ result: "boom", structured: result("", "boom") })} />);
    expect(text()).toContain("1 行");
  });

  it("后台命令：stdout 为空但任务还在跑，正文要保留", () => {
    render(
      <BashBody
        item={tool({
          result: "Command running in background with ID: bpjelqyij.",
          structured: result("", "", { backgroundTaskId: "bpjelqyij" }),
        })}
      />,
    );
    expect(text()).not.toContain("没有打印任何输出");
    expect(text()).toContain("1 行");
  });

  it("大输出外置：正文在 persistedOutputPath，不能判成空", () => {
    render(
      <BashBody
        item={tool({
          result: "<persisted-output> Output too large (326.6KB)",
          structured: result("", "", { persistedOutputPath: "/tmp/x.out", persistedOutputSize: 334438 }),
        })}
      />,
    );
    expect(text()).not.toContain("没有打印任何输出");
  });

  it("报错的空输出仍显示正文：那行说明是唯一线索", () => {
    render(
      <BashBody
        item={tool({ result: "Exit code 2", isError: true, structured: result("") })}
      />,
    );
    expect(text()).not.toContain("没有打印任何输出");
    expect(text()).toContain("1 行");
  });

  it("拿不到 structured（老数据）时不冒充知道：文本非空就照常显示", () => {
    render(<BashBody item={tool({ result: "some text" })} />);
    expect(text()).toContain("1 行");
    expect(text()).not.toContain("没有打印任何输出");
  });

  it("多行输出按真实行数报，末尾空行不多算", () => {
    render(<BashBody item={tool({ result: "a\nb\nc\n", structured: result("a\nb\nc\n") })} />);
    expect(text()).toContain("3 行");
  });

  it("result 还没到：不出输出面板", () => {
    render(<BashBody item={tool()} />);
    expect(text()).not.toContain("输出");
    expect(text()).not.toContain("没有打印任何输出");
  });
});
