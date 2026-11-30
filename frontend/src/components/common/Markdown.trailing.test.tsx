// `Markdown` 的 `trailing`（流式光标）：必须落在**最后一块的盒子内部**。
//
// 为什么值得一组用例：`trailing` 挂在最后一块上，而最后一块可能是段落、标题、列表项、
// 引用、代码块、表格、分隔线七种之一。挂在块的**外面**时它就成了 `space-y-3` 纵向流里
// 的又一个块——流式正文正好收在代码块上时，光标会掉到代码框下面单独一行，读起来像
// 「下面还有内容没显示」。这一段曾经就是这么坏的（代码块 / 表格 / 分隔线三档）。
//
// 判据用「光标是不是根节点的直接子元素」：根节点是 `chat-text space-y-3`，
// 它的直接子元素之间才有那 12px 间距。在任何一个块的内部都不算。
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { Markdown } from "./Markdown";

const CURSOR = { "data-cursor": "1" } as const;

function cursorOf(text: string): HTMLElement {
  const { container } = render(<Markdown text={text} trailing={<span {...CURSOR}>|</span>} />);
  const cursor = container.querySelector("[data-cursor='1']");
  expect(cursor).not.toBeNull();
  return cursor as HTMLElement;
}

describe("Markdown trailing（流式光标）", () => {
  const cases: Array<[string, string, string]> = [
    ["段落", "一句", "P"],
    ["标题", "## 标题", "H2"],
    ["无序列表", "- 一\n- 二", "LI"],
    ["有序列表", "1. 一", "LI"],
    ["引用", "> 引", "P"],
    // 代码块最容易写错：挂在 `pre` 外面它也「看着在代码块里」，但那是兄弟节点。
    ["代码块", "```ts\nconst a = 1;", "CODE"],
    ["表格", "|a|b|\n|-|-|\n|1|2|", "SPAN"],
    ["分隔线", "---\n", "SPAN"],
  ];

  for (const [name, text, parent] of cases) {
    it(`${name}：光标在块内部，不另起一行`, () => {
      const cursor = cursorOf(text);
      expect(cursor.parentElement?.tagName).toBe(parent);
      const root = cursor.closest(".chat-text")!;
      // 不是根的直接子元素：`space-y-3` 才算不到它头上。
      expect(cursor.parentElement).not.toBe(root);
    });
  }

  it("光标只挂最后一块", () => {
    const { container } = render(
      <Markdown text={"第一段\n\n第二段"} trailing={<span {...CURSOR}>|</span>} />,
    );
    expect(container.querySelectorAll("[data-cursor='1']")).toHaveLength(1);
    // 落在最后一段里，而不是第一段。
    const cursor = container.querySelector("[data-cursor='1']")!;
    expect(cursor.parentElement?.textContent).toContain("第二段");
  });
});
