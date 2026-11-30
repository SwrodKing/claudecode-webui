import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { BookLoader } from "./BookLoader";

describe("BookLoader", () => {
  it("画的是摊开的书 + 一片会翻的页", () => {
    const { container } = render(<BookLoader />);
    const svg = container.querySelector("svg.book-loader");
    expect(svg).not.toBeNull();
    // 三片路径：左页、右页、翻动的那一页（后者带 .book-loader-page，动画由 CSS 驱动）
    expect(svg!.querySelectorAll("path")).toHaveLength(3);
    expect(svg!.querySelector(".book-loader-page")).not.toBeNull();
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
