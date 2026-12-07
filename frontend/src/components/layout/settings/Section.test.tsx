import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SaveStatus, Segmented, SettingRow, SettingRows, SettingsPage, Stepper } from "./Section";

// 这一份是设置页的公共骨架：页头、行、以及三种重复出现的控件。
// 以前字号 / 常驻会话数 / 空闲回收 / 登录有效期各写了一份步进器，圆角、边框与
// 禁用态都不一致；这里钉住合并后那一条的行为，避免又被人复制出去。

describe("设置页骨架", () => {
  it("页头渲染标题、说明与状态位", () => {
    render(
      <SettingsPage title="通用设置" desc="这一页管什么" status={<span>状态位</span>}>
        <p>内容</p>
      </SettingsPage>,
    );
    expect(screen.getByRole("heading", { name: "通用设置" })).toBeInTheDocument();
    expect(screen.getByText("这一页管什么")).toBeInTheDocument();
    expect(screen.getByText("状态位")).toBeInTheDocument();
    expect(screen.getByText("内容")).toBeInTheDocument();
  });

  it("SettingRow 的标题与说明并列，SettingRows 负责行之间的分隔线", () => {
    const { container } = render(
      <SettingRows>
        <SettingRow title="外观" desc="选浅色或深色">
          <button type="button">控件</button>
        </SettingRow>
      </SettingRows>,
    );
    expect(screen.getByText("外观")).toBeInTheDocument();
    expect(screen.getByText("选浅色或深色")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "控件" })).toBeInTheDocument();
    expect(container.querySelector(".border-t")).not.toBeNull();
  });
});

describe("SaveStatus", () => {
  // 没保存过就什么都不画：常驻一颗「已保存」等于永远摆一句没有信息量的话。
  it("既没在保存也没保存过时不渲染", () => {
    const { container } = render(<SaveStatus saving={false} saved={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("保存中与已保存各一句，且是 status 角色", () => {
    const { rerender } = render(<SaveStatus saving saved={false} />);
    expect(screen.getByRole("status")).toHaveTextContent("保存中…");
    rerender(<SaveStatus saving={false} saved />);
    expect(screen.getByRole("status")).toHaveTextContent("已保存");
  });

  // 加速页保存会顺带重开会话，只说「已保存」会漏掉那件事。
  it("可以换文案", () => {
    render(<SaveStatus saving={false} saved savedLabel="已保存并重启 Claude" />);
    expect(screen.getByRole("status")).toHaveTextContent("已保存并重启 Claude");
  });
});

describe("Segmented", () => {
  it("选中项用 aria-pressed 表达，点击回调新值", () => {
    const onChange = vi.fn();
    render(
      <Segmented
        ariaLabel="外观"
        value="light"
        items={[
          { value: "light", label: "浅色" },
          { value: "dark", label: "深色" },
        ]}
        onChange={onChange}
      />,
    );
    expect(screen.getByRole("button", { name: "浅色" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "深色" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "深色" }));
    expect(onChange).toHaveBeenCalledWith("dark");
  });
});

describe("Stepper", () => {
  const noop = () => {};

  it("上下限各禁用一颗按钮", () => {
    const { rerender } = render(
      <Stepper value={12} min={12} max={20} onChange={noop} decreaseLabel="减小" increaseLabel="增大" />,
    );
    expect(screen.getByRole("button", { name: "减小" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "增大" })).toBeEnabled();

    rerender(<Stepper value={20} min={12} max={20} onChange={noop} decreaseLabel="减小" increaseLabel="增大" />);
    expect(screen.getByRole("button", { name: "增大" })).toBeDisabled();
  });

  // 步长 2 时 8 → 10 → 12：直接加减 step，而不是「当前值 ± 1」。
  it("按 step 递进", () => {
    const onChange = vi.fn();
    render(
      <Stepper value={8} min={6} max={12} step={2} onChange={onChange} decreaseLabel="减" increaseLabel="增" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "增" }));
    expect(onChange).toHaveBeenLastCalledWith(10);
    fireEvent.click(screen.getByRole("button", { name: "减" }));
    expect(onChange).toHaveBeenLastCalledWith(6);
  });

  // 配置文件被手改成不在档位上的值（步长 5、值是 7）时，加一次要落到 10 而不是 12。
  it("先把非档位值归到档位上再挪", () => {
    const onChange = vi.fn();
    render(
      <Stepper value={7} min={5} max={60} step={5} onChange={onChange} decreaseLabel="减" increaseLabel="增" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "增" }));
    expect(onChange).toHaveBeenLastCalledWith(10);
    fireEvent.click(screen.getByRole("button", { name: "减" }));
    expect(onChange).toHaveBeenLastCalledWith(5);
  });

  it("format 让值与单位连读成一个文本节点", () => {
    render(
      <Stepper
        value={24}
        min={12}
        max={72}
        step={12}
        onChange={noop}
        decreaseLabel="减"
        increaseLabel="增"
        format={(v) => `${v} 小时`}
      />,
    );
    expect(screen.getByText("24 小时")).toBeInTheDocument();
  });
});
