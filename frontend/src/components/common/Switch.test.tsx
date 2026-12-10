import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Switch } from "./Switch";

// 开关只有这一份（以前「设置 → 访问」里写死过一份），钉住角色、状态与点击语义。
describe("Switch", () => {
  it("角色是 switch，aria-checked 跟着 checked 走", () => {
    const { rerender } = render(<Switch checked={false} onChange={() => {}} label="启用端口访问" />);
    const sw = screen.getByRole("switch", { name: "启用端口访问" });
    expect(sw).toHaveAttribute("aria-checked", "false");

    rerender(<Switch checked onChange={() => {}} label="启用端口访问" />);
    expect(screen.getByRole("switch", { name: "启用端口访问" })).toHaveAttribute("aria-checked", "true");
  });

  it("点击回调取反后的值", () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} label="启用端口访问" />);
    fireEvent.click(screen.getByRole("switch", { name: "启用端口访问" }));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("禁用时点不动", () => {
    const onChange = vi.fn();
    render(<Switch checked={false} onChange={onChange} label="启用端口访问" disabled />);
    const sw = screen.getByRole("switch", { name: "启用端口访问" });
    expect(sw).toBeDisabled();
    fireEvent.click(sw);
    expect(onChange).not.toHaveBeenCalled();
  });
});
