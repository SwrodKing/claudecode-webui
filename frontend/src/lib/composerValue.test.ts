import { describe, expect, it } from "vitest";
import {
  blocksToPrompt,
  fromDraftContent,
  hasContent,
  plainTextOf,
  textToBlocks,
  type ComposerValue,
} from "./composerValue";

describe("textToBlocks", () => {
  it("空行分段，段落之间不保留空串块", () => {
    expect(textToBlocks("第一段\n第二行\n\n第二段")).toEqual([
      { kind: "text", text: "第一段\n第二行" },
      { kind: "text", text: "第二段" },
    ]);
  });

  it("首尾空行去掉（那是输入框的空白，不是内容）", () => {
    expect(textToBlocks("\n\n正文\n\n")).toEqual([{ kind: "text", text: "正文" }]);
  });

  it("空正文给空块序列", () => {
    expect(textToBlocks("")).toEqual([]);
    expect(textToBlocks("   \n\n ")).toEqual([]);
  });

  it("CRLF 归一成 LF", () => {
    expect(textToBlocks("a\r\nb")).toEqual([{ kind: "text", text: "a\nb" }]);
  });
});

describe("fromDraftContent", () => {
  it("旧草稿的引用丢弃，正文照旧保留", () => {
    // 用户明确选择：升级后旧的那排顶部 chip 直接丢弃，不硬塞进正文。
    const value = fromDraftContent({ text: "正在写的问题" });
    expect(value).toEqual({ blocks: [{ kind: "text", text: "正在写的问题" }] });
  });

  it("空草稿给空内容", () => {
    expect(fromDraftContent({ text: "" })).toEqual({ blocks: [] });
  });
});

describe("blocksToPrompt（发出去的文本）", () => {
  it("引用展开成 Markdown 引用块，正文原样", () => {
    const value: ComposerValue = {
      blocks: [
        { kind: "quote", text: "被引的一段" },
        { kind: "text", text: "你看呢" },
      ],
    };
    expect(blocksToPrompt(value)).toBe("> 被引的一段\n\n你看呢");
  });

  it("混排：正文、引用、正文，顺序照用户排的顺序", () => {
    const value: ComposerValue = {
      blocks: [
        { kind: "text", text: "先看这段" },
        { kind: "quote", text: "引文" },
        { kind: "text", text: "再回答我" },
      ],
    };
    expect(blocksToPrompt(value)).toBe("先看这段\n\n> 引文\n\n再回答我");
  });

  it("没有引用时正文原样（不 trim、不加空行）", () => {
    const value: ComposerValue = { blocks: [{ kind: "text", text: "  保留缩进\n第二行" }] };
    expect(blocksToPrompt(value)).toBe("  保留缩进\n第二行");
  });

  it("多行引用每行都带 > 前缀", () => {
    const value: ComposerValue = { blocks: [{ kind: "quote", text: "第一行\n第二行" }] };
    expect(blocksToPrompt(value)).toBe("> 第一行\n> 第二行");
  });

  it("只有引用、没写正文也发得出去", () => {
    const value: ComposerValue = { blocks: [{ kind: "quote", text: "就这段" }] };
    expect(blocksToPrompt(value)).toBe("> 就这段");
  });

  it("空内容给空串", () => {
    expect(blocksToPrompt({ blocks: [] })).toBe("");
  });
});

describe("plainTextOf", () => {
  it("只取正文，不含引用展开", () => {
    const value: ComposerValue = {
      blocks: [
        { kind: "text", text: "问题" },
        { kind: "quote", text: "引文" },
      ],
    };
    expect(plainTextOf(value)).toBe("问题");
  });
});

describe("hasContent", () => {
  it("有引用就算有内容（只引了话还没写字，也是草稿）", () => {
    expect(hasContent({ blocks: [{ kind: "quote", text: "引文" }] })).toBe(true);
  });

  it("全是空白不算", () => {
    expect(hasContent({ blocks: [{ kind: "text", text: "   " }, { kind: "quote", text: "  " }] })).toBe(false);
    expect(hasContent({ blocks: [] })).toBe(false);
  });
});
