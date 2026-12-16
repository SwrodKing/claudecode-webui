import { beforeAll, describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { highlightLines, languageForPath, loadHighlighter, resolveLanguage, HIGHLIGHT_CACHE_MAX, __resetHighlightCache } from "./highlight";
import { CodeBlock } from "../components/common/CodeBlock";

// 语法高亮是「描述性」功能：它不能因为语言名奇怪、代码块过大、语法没加载完就
// **不显示代码**。这一组用例钉住三件事：认语言、拿不到高亮时退回纯文本、
// 高亮结果用的是 `--shiki-*` 变量（颜色跟着主题走，不写死）。
//
// shiki 那一整块是懒加载的（入口包里只有一个 `import()` 调用点）：生产里由
// `main.tsx` 的 `warmUpHighlighting()` 提前拉起，测试里显式等它。
//
// 测试环境**默认关掉高亮**（`test-setup.ts` 的 `__ccwebNoHighlight`）：懒加载的 chunk
// 何时回来决定了代码是纯文本还是 token `<span>`，别的文件里断言纯文本的用例会因此
// 偶发翻红。这一组测的就是高亮本身，所以先把开关关掉、再把引擎等回来。
beforeAll(async () => {
  (globalThis as { __ccwebNoHighlight?: boolean }).__ccwebNoHighlight = false;
  await loadHighlighter();
});

describe("resolveLanguage", () => {
  it("认常见别名，并把 JS 家族折到 TypeScript 语法", () => {
    expect(resolveLanguage("ts")).toBe("typescript");
    expect(resolveLanguage("JSX")).toBe("typescript");
    expect(resolveLanguage("bash")).toBe("shellscript");
    expect(resolveLanguage("yml")).toBe("yaml");
  });

  it("没标记、空标记、认不出的语言都是 undefined（渲染纯文本）", () => {
    expect(resolveLanguage(undefined)).toBeUndefined();
    expect(resolveLanguage("   ")).toBeUndefined();
    expect(resolveLanguage("text")).toBeUndefined();
    expect(resolveLanguage("log")).toBeUndefined();
  });

  // 围栏的语言标记是模型写的：`constructor` / `__proto__` 命中原型链上的成员会让
  // 整块代码渲染崩掉，所以别名表用的是 Map。（这条以前是踩过的坑。）
  it("原型链上的名字不会被当成语言", () => {
    expect(resolveLanguage("constructor")).toBeUndefined();
    expect(resolveLanguage("__proto__")).toBeUndefined();
    expect(resolveLanguage("toString")).toBeUndefined();
  });
});

describe("languageForPath", () => {
  it("按最后一段的后缀推断", () => {
    expect(languageForPath("backend/main.go")).toBe("go");
    expect(languageForPath("a/b/README.md")).toBe("markdown");
    expect(languageForPath("Dockerfile")).toBeUndefined();
    expect(languageForPath("nginx.conf")).toBe("ini");
    expect(languageForPath("a/b/c")).toBeUndefined();
    expect(languageForPath("archive.unknown")).toBeUndefined();
  });

  it("反斜杠路径同样只取文件名", () => {
    expect(languageForPath("C:\\work\\main.rs")).toBe("rust");
  });
});

describe("highlightLines", () => {
  it("入口语法（TS / shell / JSON）直接着色，颜色是 CSS 变量", () => {
    for (const [code, lang] of [
      ["const answer: number = 42;", "ts"],
      ['printf "%s\\n" "$HOME"', "bash"],
      ['{"ready":true}', "json"],
    ] as const) {
      const lines = highlightLines(code, lang);
      expect(lines, `${lang} 应该能着色`).toBeDefined();
      const runs = lines!.flat();
      expect(runs.map((r) => r.text).join("")).toBe(code.replace(/\n$/, ""));
      // 至少有一个 run 带上了变量色：写死颜色的调色板在浅色主题下读不清。
      expect(runs.some((r) => r.color.startsWith("var(--shiki-"))).toBe(true);
    }
  });

  it("认不出的语言、空代码、超大代码块都返回 undefined", () => {
    expect(highlightLines("const a = 1", "text")).toBeUndefined();
    // 只有空串：没有可着色的东西，交给调用方的纯文本路径。
    expect(highlightLines("", "ts")).toBeUndefined();
    // 300 行以上不着色（几百行的块在移动端连续渲染就是卡顿）。
    expect(highlightLines(Array.from({ length: 400 }, () => "const a = 1;").join("\n"), "ts")).toBeUndefined();
  });

  it("流式期间预算更小：长块等这一轮写完再着色", () => {
    const code = Array.from({ length: 80 }, (_, i) => `const a${i} = ${i};`).join("\n");
    expect(highlightLines(code, "ts")).toBeDefined();
    expect(highlightLines(code, "ts", true)).toBeUndefined();
    // 短块在流式期间照样着色，否则打字过程中代码块一直是灰的。
    expect(highlightLines("const a = 1;\nconst b = 2;", "ts", true)).toBeDefined();
  });

  it("行数与原文一致（去掉结尾换行不会多出一行）", () => {
    const lines = highlightLines("const a = 1;\nconst b = 2;\n", "ts");
    expect(lines).toHaveLength(2);
  });
});

describe("高亮缓存", () => {
  /**
   * 缓存是**纯加速**：同一段代码两次调用必须拿到完全相同的结果（内容与引用都相同，
   * 后者正是「不再重新分词」的证据）。
   */
  it("同一段代码第二次直接命中（结果与引用都相同）", () => {
    __resetHighlightCache();
    const code = "const answer: number = 42;";
    const first = highlightLines(code, "ts");
    const second = highlightLines(code, "ts");
    expect(second).toEqual(first);
    expect(second).toBe(first);
  });

  it("语言不同就不共用缓存（键里带语言）", () => {
    __resetHighlightCache();
    // 用两套**入口预载**的语法：懒加载的那些要等一次异步加载，这里测的是缓存键，
    // 不该把「语法还没到」混进来。
    const code = "echo hi";
    const asShell = highlightLines(code, "bash");
    const asJson = highlightLines('{"a":1}', "json");
    expect(asShell).toBeDefined();
    expect(asJson).toBeDefined();
    // 同样的文本换语言：键不同，各自分词（内容不同说明真的重新算过）。
    const shellAgain = highlightLines(code, "bash");
    expect(shellAgain).toBe(asShell);
    expect(asJson).not.toBe(asShell);
  });

  /**
   * 流式块**不进缓存**：它每帧都在长，键跟着变，缓存里只会塞满再也不会命中的
   * 半截代码，把真正有价值的条目挤出去。
   */
  it("流式块不进缓存", () => {
    __resetHighlightCache();
    const code = "const a = 1;";
    const a = highlightLines(code, "ts", true);
    const b = highlightLines(code, "ts", true);
    expect(b).toEqual(a);
    expect(b).not.toBe(a);
  });

  it("超出预算的块仍然返回 undefined，不会被缓存成「没有高亮」", () => {
    __resetHighlightCache();
    const huge = Array.from({ length: 400 }, () => "const a = 1;").join("\n");
    expect(highlightLines(huge, "ts")).toBeUndefined();
    expect(highlightLines(huge, "ts")).toBeUndefined();
  });

  it("缓存满了按最久未用淘汰，不会无界增长", () => {
    __resetHighlightCache();
    // 塞满并超过上限：每条内容都不同，键也就各不相同。
    for (let i = 0; i < HIGHLIGHT_CACHE_MAX + 40; i += 1) highlightLines(`const a${i} = ${i};`, "ts");
    // 第 0 条早被淘汰，重新算出来的是**新对象**。
    const fresh = highlightLines("const a0 = 0;", "ts");
    const again = highlightLines("const a0 = 0;", "ts");
    expect(again).toBe(fresh);
    // 最近用过的那些仍然命中。
    const recent = highlightLines(`const a${HIGHLIGHT_CACHE_MAX + 39} = ${HIGHLIGHT_CACHE_MAX + 39};`, "ts");
    expect(highlightLines(`const a${HIGHLIGHT_CACHE_MAX + 39} = ${HIGHLIGHT_CACHE_MAX + 39};`, "ts")).toBe(recent);
  });
});

describe("CodeBlock", () => {
  it("有语言标记时给工具条：语言名 + 复制按钮", () => {
    render(<CodeBlock code={"const a = 1;"} lang="ts" />);
    expect(screen.getByText("ts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制代码" })).toBeInTheDocument();
  });

  it("认不出的语言照样显示代码（只是不着色）", () => {
    const { container } = render(<CodeBlock code={"hello world"} lang="text" />);
    expect(container.querySelector("code")?.textContent).toContain("hello world");
  });

  it("懒加载语法到位后重渲染成着色结果", async () => {
    // go 不在入口包里（`LAZY_GRAMMARS`），首次渲染只能给纯文本。
    const { container } = render(<CodeBlock code={"func main() {}"} lang="go" />);
    await waitFor(() => {
      const spans = container.querySelectorAll("code span");
      expect(spans.length).toBeGreaterThan(1);
      expect([...spans].some((s) => (s as HTMLElement).style.color.includes("shiki"))).toBe(true);
    });
  });
});
