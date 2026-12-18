// 富文本编辑器（`ComposerEditor`）的行为测试：正文与引用**混排**是本次改造的核心，
// 这里把它钉住。
//
// 为什么这些用例重要：坑库 conversation-flow 规则 35 原本写着「不要退回到把 `> `
// 插进 textarea」，本轮反过来——引用改为 Lexical 的行内 atom。那条规则的前提（引用
// 固定在输入框顶部、与正文分属两个存储）已经不存在，所以下面的断言就是新的约定：
// 引用落在光标处、与前后文字同一段、按阅读顺序展开成 Markdown。
import { describe, expect, it } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor";
import type { ComposerBlock } from "../../lib/composerValue";

function setup(initialText = "") {
  const ref = createRef<ComposerEditorHandle>();
  render(
    <ComposerEditor
      handleRef={ref as never}
      initial={initialText === "" ? { blocks: [] } : { blocks: [{ kind: "text", text: initialText }] }}
      revision={0}
      value={{ blocks: [] }}
      onChange={() => {}}
      onSubmit={() => {}}
      onKey={() => false}
      placeholder="输入"
      ariaLabel="消息输入框"
    />,
  );
  return ref.current!;
}

/** 用一份给定的 `blocks` 建编辑器（模拟「刷新 / 切对话后按草稿重建」那条路）。 */
function setupFromBlocks(blocks: ComposerBlock[]) {
  const ref = createRef<ComposerEditorHandle>();
  const { container } = render(
    <ComposerEditor
      handleRef={ref as never}
      initial={{ blocks }}
      revision={0}
      value={{ blocks: [] }}
      onChange={() => {}}
      onSubmit={() => {}}
      onKey={() => false}
      placeholder="输入"
      ariaLabel="消息输入框"
    />,
  );
  return { ed: ref.current!, container };
}

describe("ComposerEditor 行内引用", () => {
  it("引用插在光标处，前后文字留在原处（混排）", () => {
    const ed = setup("先看这段 ");
    act(() => {
      ed.insertQuote("被引的话");
    });
    act(() => {
      ed.insertText("你看呢");
    });
    // 阅读顺序：正文 → 引用 → 正文。这就是「与被引文字混排」的全部含义。
    // `para` 是段号：三块同属第 0 段（引用是行内 atom，仍在同一行），重建时靠它
    // 放回同一段——少了它刷新后引用与文字会变成两行（用户截图报过）。
    expect(ed.getValue().blocks).toEqual([
      { kind: "text", text: "先看这段 ", para: 0 },
      { kind: "quote", text: "被引的话", para: 0 },
      { kind: "text", text: "你看呢", para: 0 },
    ]);
  });

  it("发出去的 prompt 里引用展开成 Markdown 引用块，位置与输入框一致", () => {
    const ed = setup("先看这段 ");
    act(() => {
      ed.insertQuote("被引的话");
    });
    act(() => {
      ed.insertText("你看呢");
    });
    expect(ed.getText()).toBe("先看这段\n\n> 被引的话\n\n你看呢");
  });

  it("连插两段：第二段接在第一段之后，不插到前面", () => {
    // 踩过的坑：插入后 Lexical 把选区规范化到新内容起点，第二次插入就跑到开头去了。
    const ed = setup();
    act(() => {
      ed.insertQuote("第一段");
    });
    act(() => {
      ed.insertQuote("第二段");
    });
    const quotes = ed.getValue().blocks.filter((b) => b.kind === "quote");
    expect(quotes.map((q) => q.text)).toEqual(["第一段", "第二段"]);
  });

  it("连插两段文本：顺序保持（右侧栏连点两次「引用到对话」）", () => {
    const ed = setup();
    act(() => {
      ed.insertText("@docs/ ");
    });
    act(() => {
      ed.insertText("@/other/a.png ");
    });
    expect(ed.getText()).toBe("@docs/ @/other/a.png ");
  });

  it("光标下标与「正文投影」口径一致：引用不占位、正文块之间算一个空行", () => {
    // 踩过的坑：`plainCaretOfState` 曾把引用节点也算进长度，于是引用之后敲 `@`
    // 得到 `caret=2`（正文长度 6），`mentionAt` 判不出 token —— 菜单根本弹不出来。
    // 这条用例把「光标下标 = 正文投影长度」这个不变式钉住。
    const ed = setup("ab");
    act(() => {
      ed.insertQuote("引文内容");
    });
    act(() => {
      ed.insertText(" @");
    });
    const text = ed.getValue().blocks
      .filter((b): b is { kind: "text"; text: string } => b.kind === "text")
      .map((b) => b.text)
      .join("\n\n");
    expect(text).toBe("ab\n\n @");
    // 光标应该正好在这段正文的末尾
    expect(ed.getCaret()).toBe(text.length);
  });

  it("引用插在已有正文之间：`@` token 的下标按纯文本算（不含引用展开）", () => {
    const ed = setup("abc");
    act(() => {
      ed.insertQuote("引文");
    });
    // 光标此时在引用之后；设置到纯文本末尾（"abc" 只有 3 个字符，引用不计入）。
    act(() => {
      ed.setCaret(3);
    });
    expect(ed.getCaret()).toBe(3);
  });

  it("清空之后不再有内容", () => {
    const ed = setup("要清掉的");
    act(() => {
      ed.clear();
    });
    expect(ed.getValue().blocks).toEqual([]);
    expect(ed.getText()).toBe("");
  });

  it("同一段里的「正文 + 引用 + 正文」按段号还原回同一段（刷新后不换行）", () => {
    // 用户截图报的：图一里引用与手敲的文字靠在一起（同一行），刷新后变成图二的
    // 「引用独占一行、文字另起一行」。根因是 `$readBlocks` 把一段拆成三个块，
    // 而重建时**每个块各建一段**——段号（`para`）就是为此存在的。
    const first = setup("测试测试");
    act(() => {
      first.setCaret(0);
      first.insertQuote("引文");
    });
    const saved = first.getValue().blocks;
    expect(saved.map((b) => b.para)).toEqual([0, 0]);

    // 用同一份 blocks 重建（刷新 / 切对话回来走的就是这条路）
    const second = setupFromBlocks(saved);
    expect(second.container.querySelectorAll("p")).toHaveLength(1);
    expect(second.ed.getValue().blocks).toEqual(saved);
  });

  it("老草稿没有段号：退回「一块一段」，不炸也不串段", () => {
    const { container, ed } = setupFromBlocks([
      { kind: "text", text: "第一段" },
      { kind: "quote", text: "引文" },
      { kind: "text", text: "第二段" },
    ]);
    expect(container.querySelectorAll("p")).toHaveLength(3);
    expect(ed.getValue().blocks.map((b) => b.kind)).toEqual(["text", "quote", "text"]);
  });
});

describe("ComposerEditor 粘贴", () => {
  it("带格式的 HTML（内联代码 / 字体样式）只按纯文本插入，后续输入不继承格式", async () => {
    // 用户报的：从回答里复制行内代码 `xmanrui/dsh-im` 粘进输入框，后面打的字变成宋体。
    // 根因是 Lexical 默认富文本粘贴把 `<code>` 还原成 IS_CODE（全局 code 规则是等宽
    // 字体、中文回退宋体）并把 font-family 写进 TextNode style，光标随后打出的字继承它。
    const ed = setup("");
    const el = document.querySelector('[role="textbox"]') as HTMLElement;
    const data = {
      items: [],
      files: [],
      getData: (type: string) =>
        type === "text/plain"
          ? "xmanrui/dsh-im"
          : '<code style="font-family: ui-monospace, SimSun">xmanrui/dsh-im</code>',
    };
    await act(async () => {
      fireEvent.paste(el, { clipboardData: data });
      await Promise.resolve();
    });
    expect(ed.getText()).toBe("xmanrui/dsh-im");
    act(() => {
      ed.insertText("，所以有这个效果");
    });
    expect(ed.getText()).toBe("xmanrui/dsh-im，所以有这个效果");
    expect(document.querySelector("code")).toBeNull();
    expect(document.querySelector('[style*="font-family"]')).toBeNull();
  });

  it("只有 text/html 没有 text/plain 时也剥成纯文本", async () => {
    const ed = setup("前面 ");
    const el = document.querySelector('[role="textbox"]') as HTMLElement;
    const data = {
      items: [],
      files: [],
      getData: (type: string) =>
        type === "text/html" ? '<span style="font-family: SimSun">后面</span>' : "",
    };
    await act(async () => {
      fireEvent.paste(el, { clipboardData: data });
      await Promise.resolve();
    });
    expect(ed.getText()).toBe("前面 后面");
    expect(document.querySelector("code")).toBeNull();
    expect(document.querySelector('[style*="font-family"]')).toBeNull();
  });
});
