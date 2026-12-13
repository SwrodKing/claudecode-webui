import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { BookLoader } from "./BookLoader";

describe("BookLoader", () => {
  it("画的是摊开的书 + 书脊 + 一片会翻的页", () => {
    const { container } = render(<BookLoader />);
    const svg = container.querySelector("svg.book-loader");
    expect(svg).not.toBeNull();
    // 四条路径：左页、右页、书脊、翻动的那一页（后者带 .book-loader-page，动画由 CSS 驱动）
    expect(svg!.querySelectorAll("path")).toHaveLength(4);
    expect(svg!.querySelector(".book-loader-page")).not.toBeNull();
  });

  // 书脊必须常驻，且**不是**那片会翻的页：只在翻页页里画的话，静止时书脊处是一道空缝，
  // 翻到立起来那一帧才临时冒出一根竖线（用户截图报过）。
  it("书脊常驻、且与翻动页分开", () => {
    const { container } = render(<BookLoader />);
    const paths = [...container.querySelectorAll("path")];
    const spine = paths.find((p) => p.getAttribute("d") === "M12 7.6v10.2");
    expect(spine).toBeDefined();
    // 常驻的那条不带 book-loader-page（没有动画），否则它会跟着翻页一起转走
    expect(spine!.getAttribute("class")).toBeNull();
    // 端点与左右两页在 x=12 的接缝对齐：静止轮廓不变，只是把缝填上
    expect(spine!.getAttribute("d")).toBe("M12 7.6v10.2");
    expect(paths.filter((p) => p.getAttribute("class") === "book-loader-page")).toHaveLength(1);
  });

  // 侧栏对话行与子代理列表那两个 9px 的位置继续用 StateDot：翻页在 16px 以下
  // 辨认不出来，所以这个组件的默认尺寸不能往回缩。
  it("默认 16px", () => {
    const { container } = render(<BookLoader />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("width")).toBe("16");
    expect(svg.getAttribute("height")).toBe("16");
  });

  // viewBox 固定 24、渲染尺寸可变：描边宽度必须跟着尺寸反算，否则小尺寸下细到
  // 看不见、大尺寸下粗得糊成一团。
  it("描边宽度按渲染尺寸反算", () => {
    const small = render(<BookLoader size={16} />).container.querySelector("svg")!;
    const large = render(<BookLoader size={48} />).container.querySelector("svg")!;
    expect(Number(small.getAttribute("stroke-width"))).toBeCloseTo((1.55 * 24) / 16, 2);
    expect(Number(large.getAttribute("stroke-width"))).toBeCloseTo((1.55 * 24) / 48, 2);
  });

  it("不参与无障碍树（纯装饰，状态由旁边那句计时文案表达）", () => {
    const { container } = render(<BookLoader />);
    expect(container.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
  });
});
