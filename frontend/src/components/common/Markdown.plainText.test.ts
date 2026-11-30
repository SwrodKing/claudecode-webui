// `Markdown.plainText`：把 Markdown 正文压成一行摘要（思考行收起时用它）。
//
// 它服务的是**摘要**，不是渲染：正文已经按 Markdown 画好了，收起时再把 `**` 与
// 反引号原样摆出来，同一句话读起来像两段不同的文本。所以这里只钉三件事：
//   ① 该剥的标记剥掉（行内的、块级的、围栏代码）；
//   ② 不该动的内容一个字都不动（文件名、下划线标识符、纯数字算式）；
//   ③ 半截围栏（流式正好切在围栏那一行）也要剥干净。
//
// 它与 `Markdown` 的行内正则（`INLINE_RE`）是**同一套 lookbehind 口径**，
// 两处必须一致——分叉的话「点开有格式、收起是另一种样子」。
import { describe, expect, it } from "vitest";
import { plainText } from "./Markdown";

describe("plainText 剥标记", () => {
  it("行内代码 / 粗体 / 删除线", () => {
    expect(plainText("看 `a.b` 和 **重点** 与 ~~旧的~~")).toBe("看 a.b 和 重点 与 旧的");
  });

  it("链接与图片只留文字", () => {
    expect(plainText("见 [文档](https://x/y) 与 ![图](a.png)")).toBe("见 文档 与 图");
  });

  it("块级标记（标题 / 引用 / 列表 / 有序列表）", () => {
    expect(plainText("# 标题\n正文")).toBe("标题\n正文");
    expect(plainText("> 引用")).toBe("引用");
    expect(plainText("- 一\n- 二")).toBe("一\n二");
    expect(plainText("1. 一\n2. 二")).toBe("一\n二");
  });

  it("围栏代码整段丢掉（摘要里不该出现代码正文）", () => {
    expect(plainText("```ts\nconst a = 1;\n```\n后面")).toBe(" \n后面");
  });

  // 流式正好切在围栏那一行：只剩开头三个反引号，后面什么都没有。
  // 不剥的话摘要开头是一串反引号 + 语言名。
  it("半截围栏（流式切在开头那一行）也剥掉", () => {
    expect(plainText("```js")).toBe("");
    expect(plainText("前面\n```js")).toBe("前面\n");
  });
});

describe("plainText 不动不该动的", () => {
  // 下划线强调要求词边界：`mcp_disabled.json` / `snake_case_name` 里的下划线
  // 不是强调标记，摘掉之后文件名就变了。
  it("下划线标识符与文件名原样保留", () => {
    expect(plainText("配置文件 mcp_disabled.json")).toBe("配置文件 mcp_disabled.json");
    expect(plainText("snake_case_name 不要动")).toBe("snake_case_name 不要动");
    expect(plainText("a_b 与 c_d 之间")).toBe("a_b 与 c_d 之间");
  });

  it("词内的星号不加斜体", () => {
    expect(plainText("2*3*4=24")).toBe("2*3*4=24");
  });

  // **已知取舍**：`2 * 3 * 4` 这种「空格包围的单个星号」会命中斜体规则
  // （与 `Markdown` 渲染侧同一个 lookbehind，两边行为一致），摘出来是 `2  3  4`。
  // 摘要只有一行，数学算式在思考摘要里出现得少；要修得先同时改渲染侧，
  // 否则又会变成「点开是斜体、收起没有星号」。这里把现状钉住，改动时两条一起看。
  it("（现状）空格包围的乘法星号会被当成强调", () => {
    expect(plainText("按 2 * 3 * 4 算")).toBe("按 2  3  4 算");
  });
});
