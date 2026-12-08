// CSV / TSV → 与 xlsx 同一种「一张二维表」的结构。
//
// 为什么不引 PapaParse：分隔符文件的语法只有三条规则（引号包住分隔符、两个引号
// 是字面引号、引号里可以有换行），几十行就够，而这个解析器要跑在用户的工作区
// 文件上——多引一个包就多一份要审的东西。**故意不做类型推断**：CSV 里的
// `007` 是编号不是数字，`1-2` 是区间不是日期，猜错了反而读错。
//
// 入口收的是**字符串**而不是字节：csv 走 `/api/fs/file`（与源码预览同一条），
// 后端已经做过 UTF-8 校验与 1MB 截断。非 UTF-8 的 CSV 在那边被标成二进制，
// 界面会如实说「这是二进制文件」，而不是把乱码摊进表格——乱码看起来像
// 「文件坏了」，实际上只是编码不对，那是最难解释的一种症状。
import type { XlsxCellKind, XlsxDoc, XlsxSheet } from "./xlsx";

/** 单个分隔符文件最多摊多少格（行 × 列）。再大就不是「看一眼」了。 */
export const CSV_MAX_CELLS = 200 * 50;

/** 分隔符文件最多显示多少列（与 xlsx 的上限一致）。 */
const CSV_MAX_COLS = 50;

/** 分隔符文件的解析结果：一个工作表，没有合并、图片、冻结、边框。 */
export function parseDelimited(text: string, delimiter: "," | "\t", name: string): XlsxDoc {
  const rows = splitRows(text.replace(/^﻿/, ""), delimiter);
  // 尾部空行（很多导出工具会多打一个换行）不占预览空间。
  while (rows.length > 0 && rows[rows.length - 1].every((v) => v === "")) rows.pop();

  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const cols = Math.min(colCount, CSV_MAX_COLS);
  // 截断按**格数**算而不是行数：一份 50 列 × 5000 行的导出，行数看着不多，
  // 但画出来是 25 万个格子，DOM 会直接卡死。
  const maxRows = Math.max(1, Math.floor(CSV_MAX_CELLS / Math.max(1, cols)));
  const truncated = rows.length > maxRows || colCount > cols;
  const kept = rows.slice(0, maxRows);

  const sheet: XlsxSheet = {
    name: name.replace(/\.[^.]+$/, "") || name,
    // 值保持字面字符串：`007` 不能被吃掉前导零。
    rows: kept.map((row) => row.slice(0, cols)),
    kinds: kept.map((row) => row.slice(0, cols).map(classify)),
    // 分隔符文件没有样式；给一排 null 让渲染层不必特判。
    styles: kept.map((row) => row.slice(0, cols).map(() => null)),
    rowNumbers: kept.map((_, i) => i + 1),
    merges: [],
    colWidths: new Array<number>(cols).fill(72),
    rowHeights: new Array<number>(kept.length).fill(18),
    images: [],
    frozen: { rows: 0, cols: 0 },
    colNumbers: Array.from({ length: cols }, (_, c) => c + 1),
    truncated,
  };
  return { sheets: [sheet], hidden: [] };
}

/**
 * 按 RFC 4180 切行切列。
 *
 * 三个必须处理对的地方：
 * - 引号里的分隔符不是分隔符（`"a,b",c` 是两格）；
 * - 两个连续引号是一个字面引号（`"他说""好"""` → `他说"好"`）；
 * - 引号里可以有换行（多行字段）。
 *
 * 引号没闭合时不报错、按已读到的内容收尾：一份被截断的导出文件仍然有半张表
 * 可看，比整份拒绝有用。
 */
function splitRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      // 只有「字段开头」的引号才是引用符：`a"b` 里的引号是字面量。
      quoted = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      continue;
    }
    if (ch === "\r") {
      // `\r\n` 与单独的 `\r`（老 Mac 导出）都当行尾。
      if (text[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    field += ch;
  }
  // 最后一行没有换行结尾时也要收进来。
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * 只判「能不能右对齐」，**不改值**。
 *
 * 纯数字（含千分位与小数点、正负号、百分号）按数字右对齐，其余一律左对齐。
 * 前导零的一律当文本——`007` 右对齐会让人以为是数字 7，那正是 CSV 最容易
 * 读错的地方。
 */
function classify(value: string): XlsxCellKind {
  const text = value.trim();
  if (!text) return "text";
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?%?$/.test(text)) return "number";
  if (/^[+-]?(?:0|[1-9]\d{0,2})(?:,\d{3})+(?:\.\d+)?$/.test(text)) return "number";
  return "text";
}
