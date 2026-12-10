import { describe, expect, it } from "vitest";
import { CSV_MAX_CELLS, parseDelimited } from "./csv";

const sheetOf = (text: string, delimiter: "," | "\t" = ",") =>
  parseDelimited(text, delimiter, "表.csv").sheets[0];

describe("parseDelimited", () => {
  it("切行切列，保留空字段与不等长的行", () => {
    const sheet = sheetOf("a,b,c\n1,,3\nx\n");
    expect(sheet.rows).toEqual([["a", "b", "c"], ["1", "", "3"], ["x"]]);
    expect(sheet.rowNumbers).toEqual([1, 2, 3]);
  });

  it("引号里的分隔符、换行与转义引号", () => {
    const sheet = sheetOf('"a,b",c\n"多\n行","他说""好"""\n');
    expect(sheet.rows).toEqual([
      ["a,b", "c"],
      ["多\n行", '他说"好"'],
    ]);
  });

  it("值保持字面：前导零不被吃掉", () => {
    // 类型推断是 CSV 预览最容易读错的地方：007 是编号不是数字。
    const sheet = sheetOf("编号,数量\n007,1,234.5\n");
    expect(sheet.rows[1]).toEqual(["007", "1", "234.5"]);
    expect(sheet.kinds[1][0]).toBe("text");
  });

  it("数字右对齐、带前导零的按文本", () => {
    // 逗号是分隔符，所以千分位只在引号里才可能是一整格。
    const sheet = sheetOf('1,-2.5,"1,234.5",007,abc\n');
    expect(sheet.kinds[0]).toEqual(["number", "number", "number", "text", "text"]);
  });

  it("TSV 用制表符分隔", () => {
    expect(sheetOf("a\tb\n1\t2\n", "\t").rows).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("CRLF 与单独的 CR 都当行尾", () => {
    expect(sheetOf("a,b\r\n1,2\r\n").rows).toEqual([["a", "b"], ["1", "2"]]);
    expect(sheetOf("a,b\r1,2\r").rows).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("引号没闭合时按已读到的内容收尾，不整份拒绝", () => {
    // 一份被截断的导出文件仍然有半张表可看。
    expect(sheetOf('a,"未闭合\n第二行\n').rows).toEqual([["a", "未闭合\n第二行\n"]]);
  });

  it("UTF-8 BOM 不该变成第一格里的一个不可见字符", () => {
    // BOM 的解码由后端负责（`/api/fs/file` 校验 UTF-8 并给出文本），这里只保证
    // 万一它还在开头，也不会占掉第一格。
    expect(sheetOf("﻿a,b\n").rows).toEqual([["a", "b"]]);
  });

  it("超过格数上限时截断并标记", () => {
    const rows = Array.from({ length: 12000 }, (_, i) => `r${i},${i}`).join("\n");
    const sheet = sheetOf(`${rows}\n`);
    expect(sheet.truncated).toBe(true);
    expect(sheet.rows.length * 2).toBeLessThanOrEqual(CSV_MAX_CELLS);
  });

  it("列数超过上限时也标记截断", () => {
    const sheet = sheetOf(`${Array.from({ length: 60 }, (_, i) => `c${i}`).join(",")}\n`);
    expect(sheet.colNumbers).toHaveLength(50);
    expect(sheet.truncated).toBe(true);
  });

  it("尾部空行不占空间", () => {
    expect(sheetOf("a,b\n1,2\n\n\n").rows).toEqual([["a", "b"], ["1", "2"]]);
  });
});
