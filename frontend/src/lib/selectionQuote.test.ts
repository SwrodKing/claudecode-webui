import { describe, expect, it } from "vitest";
import { formatQuoteText, quoteSummary, serializeDraft, splitQuotes } from "./selectionQuote";

describe("formatQuoteText", () => {
  it("每行加 > 前缀，空行写成裸 >", () => {
    expect(formatQuoteText("第一行\n\n第三行")).toBe("> 第一行\n>\n> 第三行");
  });

  it("去掉选区尾部的空白与空行（拖选常拖到段落外面）", () => {
    expect(formatQuoteText("一段话\n\n\n  ")).toBe("> 一段话");
  });

  it("CRLF 归一成 LF", () => {
    expect(formatQuoteText("a\r\nb")).toBe("> a\n> b");
  });

  it("空串给空串（调用方据此不插入）", () => {
    expect(formatQuoteText("   \n\n")).toBe("");
  });
});

describe("splitQuotes", () => {
  it("没有引用时原样返回一段正文（不 trim、不切）", () => {
    expect(splitQuotes("  缩进\n第二行")).toEqual([{ kind: "text", text: "  缩进\n第二行" }]);
  });

  it("识别连续引用行并去掉 > 前缀", () => {
    expect(splitQuotes("问：\n\n> 引用一\n> 引用二\n\n答")).toEqual([
      { kind: "text", text: "问：" },
      { kind: "quote", text: "引用一\n引用二" },
      { kind: "text", text: "答" },
    ]);
  });

  it("引用块中间的空引用行保留", () => {
    const segs = splitQuotes("> 一\n>\n> 二");
    expect(segs).toEqual([{ kind: "quote", text: "一\n\n二" }]);
  });

  it("整段都是空的 > 不算引用，原样当正文", () => {
    expect(splitQuotes(">\n>")).toEqual([{ kind: "text", text: ">\n>" }]);
  });

  it("围栏里的 > 不算引用（shell 重定向不是引用）", () => {
    const text = "```bash\necho hi > out.txt\n> out.txt\n```";
    expect(splitQuotes(text)).toEqual([{ kind: "text", text }]);
  });

  it("大于号在行中不算引用", () => {
    expect(splitQuotes("a > b 是重定向")).toEqual([{ kind: "text", text: "a > b 是重定向" }]);
  });
});

describe("quoteSummary（chip 上那一行）", () => {
  it("多行压成一行、连续空白压成一个空格", () => {
    expect(quoteSummary("第一行\n\n第二行")).toBe("第一行 第二行");
    expect(quoteSummary("  两边有空白  ")).toBe("两边有空白");
  });

  it("超过上限截断并补省略号", () => {
    expect(quoteSummary("一二三四五六", 4)).toBe("一二三四…");
    expect(quoteSummary("一二三四", 4)).toBe("一二三四");
  });
});

describe("serializeDraft（发送时拼 prompt）", () => {
  it("没有引用时正文原样返回（不 trim、不加换行）", () => {
    expect(serializeDraft({ text: "  正文\n第二行 ", quotes: [] })).toBe("  正文\n第二行 ");
  });

  it("引用在前、正文在后，中间空一行", () => {
    expect(serializeDraft({ text: "我的问题", quotes: ["引文"] })).toBe("> 引文\n\n我的问题");
  });

  it("多条引用之间也空一行，顺序按插入顺序", () => {
    expect(serializeDraft({ text: "", quotes: ["一", "二"] })).toBe("> 一\n\n> 二");
  });

  it("只有引用没有正文也能发", () => {
    expect(serializeDraft({ text: "", quotes: ["引文"] })).toBe("> 引文");
    expect(serializeDraft({ text: "   \n", quotes: ["引文"] })).toBe("> 引文");
  });

  it("空白引用被过滤掉", () => {
    expect(serializeDraft({ text: "问题", quotes: ["  ", ""] })).toBe("问题");
  });

  it("序列化出来的东西能被 splitQuotes 认回来（两条互为逆运算）", () => {
    const prompt = serializeDraft({ text: "你看呢", quotes: ["第一行\n第二行"] });
    const segs = splitQuotes(prompt);
    expect(segs.filter((s) => s.kind === "quote")).toEqual([{ kind: "quote", text: "第一行\n第二行" }]);
  });
});
