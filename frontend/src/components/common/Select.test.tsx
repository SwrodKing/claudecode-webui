import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Select } from "./Select";

const OPTIONS = [
  { value: "default", label: "默认" },
  { value: "plan", label: "计划模式" },
];

/**
 * jsdom 里所有 rect 都是 0，定位纯函数没法在真实布局上验证。这里只替换
 * `getBoundingClientRect`，让触发器落在「设置弹窗右沿附近」——`pill` 胶囊的位置。
 */
function stubTriggerRect(rect: { left: number; top: number; width: number; height: number }) {
  const el = screen.getByRole("button", { name: "权限模式" });
  el.getBoundingClientRect = () =>
    ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => rect,
    }) as DOMRect;
  return el;
}

describe("Select", () => {
  it("展开是自绘列表，不是原生 select", () => {
    render(<Select value="default" options={OPTIONS} onChange={() => {}} ariaLabel="权限模式" />);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(document.querySelector("select")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));
    expect(screen.getByRole("listbox", { name: "权限模式" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "计划模式" })).toBeInTheDocument();
  });

  it("点选项回调新值，选当前项不回调", () => {
    const onChange = vi.fn();
    render(<Select value="default" options={OPTIONS} onChange={onChange} ariaLabel="权限模式" />);

    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));
    fireEvent.click(screen.getByRole("option", { name: "计划模式" }));
    expect(onChange).toHaveBeenCalledWith("plan");

    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));
    fireEvent.click(screen.getByRole("option", { name: "默认" }));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("键盘可展开、移动并确认", () => {
    const onChange = vi.fn();
    render(<Select value="default" options={OPTIONS} onChange={onChange} ariaLabel="权限模式" />);

    const trigger = screen.getByRole("button", { name: "权限模式" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const list = screen.getByRole("listbox", { name: "权限模式" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("plan");

    // Esc 收起
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("listbox", { name: "权限模式" }), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("禁用时不展开", () => {
    render(<Select value="default" options={OPTIONS} onChange={() => {}} ariaLabel="权限模式" disabled />);
    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

// 权限模式里的「不询问 / 跳过权限」：菜单项与选中后的触发器都要标红。
describe("Select 危险选项", () => {
  const DANGEROUS = [
    { value: "default", label: "默认" },
    { value: "dontAsk", label: "不询问", danger: true },
    { value: "bypassPermissions", label: "跳过权限", danger: true },
  ];

  it("菜单里的危险项标红，安全项不标", () => {
    render(<Select value="default" options={DANGEROUS} onChange={() => {}} ariaLabel="权限模式" />);
    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));

    expect(screen.getByRole("option", { name: "不询问" })).toHaveClass("text-danger");
    expect(screen.getByRole("option", { name: "跳过权限" })).toHaveClass("text-danger");
    expect(screen.getByRole("option", { name: "默认" })).not.toHaveClass("text-danger");
  });

  it("选中危险项后触发器也标红", () => {
    const { rerender } = render(
      <Select value="default" options={DANGEROUS} onChange={() => {}} ariaLabel="权限模式" />,
    );
    expect(screen.getByRole("button", { name: "权限模式" })).not.toHaveClass("text-danger");

    rerender(<Select value="bypassPermissions" options={DANGEROUS} onChange={() => {}} ariaLabel="权限模式" />);
    expect(screen.getByRole("button", { name: "权限模式" })).toHaveClass("text-danger");
  });
});

/**
 * 列表贴触发器的哪条边。
 *
 * 设置页的胶囊在**行尾**、离弹窗右沿只剩内边距：左对齐时列表从胶囊左沿往右长，
 * 比胶囊宽多少就溢出弹窗多少（用户截图里列表落在设置弹窗外面）。所以 `pill`
 * 必须右对齐；`field` / `ghost` 自己占一格、贴左沿，仍然左对齐。
 */
describe("Select 列表的对齐边", () => {
  const left = () => Number.parseFloat(screen.getByRole("listbox").style.left);

  it("pill 右对齐：列表右沿贴住胶囊右沿", () => {
    render(<Select variant="pill" value="default" options={OPTIONS} onChange={() => {}} ariaLabel="权限模式" menuWidth={200} />);
    // 胶囊在 800 宽的弹窗右沿：left 700 + 96 = 796。
    stubTriggerRect({ left: 700, top: 300, width: 96, height: 32 });
    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));

    expect(left()).toBe(796 - 200);
  });

  it("field 左对齐：列表左沿贴住触发器左沿", () => {
    render(<Select value="default" options={OPTIONS} onChange={() => {}} ariaLabel="权限模式" />);
    stubTriggerRect({ left: 120, top: 300, width: 240, height: 36 });
    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));

    expect(left()).toBe(120);
  });

  it("align 可以覆盖按变体的缺省", () => {
    render(<Select variant="pill" align="start" value="default" options={OPTIONS} onChange={() => {}} ariaLabel="权限模式" menuWidth={200} />);
    stubTriggerRect({ left: 300, top: 300, width: 96, height: 32 });
    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));

    expect(left()).toBe(300);
  });
});
