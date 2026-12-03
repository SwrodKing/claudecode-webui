import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { LoadingDots } from "./LoadingDots";

describe("LoadingDots", () => {
  it("三颗点，动画交给 CSS（各自错开亮起）", () => {
    const { container } = render(<LoadingDots />);
    const wrap = container.querySelector(".loading-dots")!;
    expect(wrap).not.toBeNull();
    expect(wrap.children).toHaveLength(3);
  });

  // 纯装饰：旁边那句「正在连接服务」才是要读的内容，读屏不该多念三个点。
  it("不参与无障碍树", () => {
    const { container } = render(<LoadingDots />);
    expect(container.querySelector(".loading-dots")!.getAttribute("aria-hidden")).toBe("true");
  });

  // 尺寸走内联宽高（每颗点由 props 决定），默认 4px——跟着 15px 那行字走。
  it("点径可覆盖，默认 4px", () => {
    const { container } = render(<LoadingDots />);
    const dot = container.querySelector(".loading-dots > span") as HTMLElement;
    expect(dot.style.width).toBe("4px");
    expect(dot.style.height).toBe("4px");

    const { container: big } = render(<LoadingDots size={6} />);
    expect((big.querySelector(".loading-dots > span") as HTMLElement).style.width).toBe("6px");
  });
});
