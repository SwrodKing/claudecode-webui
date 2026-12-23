import { describe, expect, it, vi } from "vitest";
import { reasoningFragments, ThinkingTranslation } from "./thinkingTranslation";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("reasoningFragments", () => {
  it("按空行切段并保留原始分隔符", () => {
    const fragments = reasoningFragments("第一段\n\n第二段  \n\n第三段", false, 4000);
    expect(fragments).toEqual([
      { text: "第一段", suffix: "\n\n", complete: true },
      { text: "第二段  ", suffix: "\n\n", complete: true },
      { text: "第三段", suffix: "", complete: true },
    ]);
  });

  it("流式未完成的尾段标为不完整，结束后变为完整", () => {
    const running = reasoningFragments("已完成\n\n还在写", true, 4000);
    expect(running).toEqual([
      { text: "已完成", suffix: "\n\n", complete: true },
      { text: "还在写", suffix: "", complete: false },
    ]);
    const settled = reasoningFragments("已完成\n\n还在写", false, 4000);
    expect(settled[1]).toEqual({ text: "还在写", suffix: "", complete: true });
  });

  it("超长段落按上限切，优先空白处，拼回与原文一致", () => {
    const text = "alpha beta gamma delta epsilon zeta";
    const fragments = reasoningFragments(text, false, 12);
    expect(fragments.length).toBeGreaterThan(1);
    for (const fragment of fragments) {
      expect(fragment.text.length).toBeLessThanOrEqual(12);
      expect(fragment.complete).toBe(true);
    }
    expect(fragments.map((f) => f.text + f.suffix).join("")).toBe(text);
  });

  it("不把 UTF-16 代理对从中间切开", () => {
    const text = "123456789😀tail";
    const fragments = reasoningFragments(text, false, 10);
    expect(fragments[0].text).toBe("123456789");
    expect(fragments[1].text.startsWith("😀")).toBe(true);
    expect(fragments.map((f) => f.text + f.suffix).join("")).toBe(text);
  });
});

describe("ThinkingTranslation", () => {
  it("串行翻译完整段落并混排未翻译原文", async () => {
    const resolvers: Array<(value: string) => void> = [];
    const calls: string[] = [];
    const translate = vi.fn((text: string) => {
      calls.push(text);
      return new Promise<string>((resolve) => resolvers.push(resolve));
    });
    const states: Array<{ text: string; pending: boolean; failed: boolean }> = [];
    const controller = new ThinkingTranslation(4000, translate, (state) => states.push(state));
    controller.update("第一段\n\n第二段\n\n", false);
    expect(calls).toEqual(["第一段"]);
    expect(states.at(-1)).toMatchObject({ text: "第一段\n\n第二段\n\n", pending: true, failed: false });

    resolvers[0]("译一");
    await flush();
    expect(calls).toEqual(["第一段", "第二段"]);
    expect(states.at(-1)).toMatchObject({ text: "译一\n\n第二段\n\n", pending: true });

    resolvers[1]("译二");
    await flush();
    expect(states.at(-1)).toEqual({ text: "译一\n\n译二\n\n", pending: false, failed: false });
  });

  it("流式时只翻译已完成段落，未完成尾段保持原文", async () => {
    const translate = vi.fn(async (text: string) => `译:${text}`);
    const states: Array<{ text: string; pending: boolean; failed: boolean }> = [];
    const controller = new ThinkingTranslation(4000, translate, (state) => states.push(state));
    controller.update("还在想", true);
    await flush();
    expect(translate).not.toHaveBeenCalled();
    expect(states.at(-1)?.text).toBe("还在想");

    controller.update("想完了\n\n还在想", true);
    await flush();
    expect(translate).toHaveBeenCalledWith("想完了", expect.any(AbortSignal));
    expect(states.at(-1)?.text).toBe("译:想完了\n\n还在想");
  });

  it("失败后停止并保留原文，重试后继续", async () => {
    let attempt = 0;
    const translate = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("down");
      return "恢复译文";
    });
    const states: Array<{ text: string; pending: boolean; failed: boolean }> = [];
    const controller = new ThinkingTranslation(4000, translate, (state) => states.push(state));
    controller.update("Hello", false);
    await flush();
    expect(states.at(-1)).toEqual({ text: "Hello", pending: false, failed: true });
    controller.retry();
    await flush();
    expect(states.at(-1)).toEqual({ text: "恢复译文", pending: false, failed: false });
    expect(translate).toHaveBeenCalledTimes(2);
  });

  it("dispose 中止在途请求并忽略迟到结果", async () => {
    let signal: AbortSignal | undefined;
    let resolve!: (value: string) => void;
    const translate = vi.fn((_text: string, sig: AbortSignal) => {
      signal = sig;
      return new Promise<string>((r) => (resolve = r));
    });
    const states: Array<{ text: string; pending: boolean; failed: boolean }> = [];
    const controller = new ThinkingTranslation(4000, translate, (state) => states.push(state));
    controller.update("Hello", false);
    expect(signal?.aborted).toBe(false);
    controller.dispose();
    expect(signal?.aborted).toBe(true);
    const before = states.length;
    resolve("迟到译文");
    await flush();
    expect(states.length).toBe(before);
  });
});
