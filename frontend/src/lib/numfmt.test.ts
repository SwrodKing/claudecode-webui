import { describe, expect, it } from "vitest";
import { formatValue, splitSections } from "./numfmt";

describe("splitSections", () => {
  it("按分号切段，引号里的分号是字面量", () => {
    expect(splitSections("#,##0;[Red]-#,##0")).toEqual(["#,##0", "[Red]-#,##0"]);
    expect(splitSections('0"元;角";0')).toEqual(['0"元;角"', "0"]);
    // 转义的分号也不切。
    expect(splitSections("0\\;0;0")).toEqual(["0\\;0", "0"]);
  });
});

describe("formatValue", () => {
  it("整数与小数按占位符位数显示", () => {
    expect(formatValue(1234.5, "0")).toBe("1235");
    expect(formatValue(1234.5, "0.00")).toBe("1234.50");
    expect(formatValue(1234, "0.00")).toBe("1234.00");
    // `#` 是「有才显示」，`0` 是「没有补零」。
    expect(formatValue(1234.5, "#.##")).toBe("1234.5");
    expect(formatValue(1234, "#.##")).toBe("1234");
    expect(formatValue(0.5, "#.##")).toBe(".5");
  });

  it("千分位分组", () => {
    expect(formatValue(1234567.891, "#,##0.00")).toBe("1,234,567.89");
    expect(formatValue(999, "#,##0")).toBe("999");
    expect(formatValue(1000, "#,##0")).toBe("1,000");
    // 末尾逗号是「按千缩放」，不是分组。
    expect(formatValue(1234567, "#,##0,")).toBe("1,235");
    expect(formatValue(1234567, "0,,")).toBe("1");
  });

  it("百分比与货币符号", () => {
    expect(formatValue(0.125, "0.0%")).toBe("12.5%");
    expect(formatValue(0.125, "0%")).toBe("13%");
    expect(formatValue(1234.5, '"¥"#,##0.00')).toBe("¥1,234.50");
    // `[$¥-804]` 里的货币符号要显示出来。
    expect(formatValue(1234.5, "[$¥-804]#,##0.00")).toBe("¥1,234.50");
    expect(formatValue(1234.5, '"$"#,##0.00')).toBe("$1,234.50");
  });

  it("负数：单段补负号，双段用第二段", () => {
    expect(formatValue(-1234.5, "#,##0.00")).toBe("-1,234.50");
    // 第二段自己写了负号：不能补成两个。
    expect(formatValue(-1234.5, "#,##0.00;-#,##0.00")).toBe("-1,234.50");
    // 会计格式：负数加括号，不带负号。
    expect(formatValue(-1234.5, "#,##0.00;(#,##0.00)")).toBe("(1,234.50)");
  });

  it("零值段与文本段", () => {
    // 三段格式的第三段管零。
    expect(formatValue(0, '0.00;-0.00;"零"')).toBe("零");
    // `;;;` 是「隐藏这个值」。
    expect(formatValue(42, ";;;")).toBe("");
    // 只有字面量的零值段不补 0。
    expect(formatValue(0, '0;-0;"—"')).toBe("—");
  });

  it("科学计数", () => {
    expect(formatValue(12345, "0.00E+00")).toBe("1.23E+04");
    expect(formatValue(0.00012, "0.0E-00")).toBe("1.2E-04");
    expect(formatValue(0, "0.00E+00")).toBe("0.00E+00");
  });

  it("分数", () => {
    expect(formatValue(1.25, "# ?/?")).toBe("1 1/4");
    expect(formatValue(0.5, "# ?/?")).toBe("1/2");
    expect(formatValue(2, "# ?/?")).toBe("2");
    // 分母位数放宽之后选更精确的那个，而不是机械地填满两位。
    expect(formatValue(1.333, "# ??/??")).toBe("1 1/3");
    expect(formatValue(1.333, "# ?/?")).toBe("1 1/3");
  });

  it("文本占位与 General 原样显示", () => {
    expect(formatValue(42, "General")).toBe("42");
    expect(formatValue(42, "")).toBe("42");
    expect(formatValue(0.30000000000000004, "General")).toBe("0.3");
  });

  it("不套格式时不引入浮点噪声", () => {
    expect(formatValue(0.1 + 0.2, "General")).toBe("0.3");
  });

  it("格式里的字面量与转义", () => {
    expect(formatValue(3, '0"个"')).toBe("3个");
    expect(formatValue(3, "0\\个")).toBe("3个");
    // `_x` 留空白、`*x` 直接丢掉（右侧栏没有列宽概念）。
    expect(formatValue(3, "0_)")).toBe("3 ");
    expect(formatValue(3, "0*0")).toBe("3");
  });
});
