import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TimeInput, splitTimeValue } from "./TimeInput";

describe("splitTimeValue", () => {
  it("拆出时与分", () => {
    expect(splitTimeValue("09:00")).toEqual({ hh: 9, mm: 0 });
    expect(splitTimeValue("23:59")).toEqual({ hh: 23, mm: 59 });
  });

  it("非法值返回 undefined（不抛）", () => {
    expect(splitTimeValue("")).toBeUndefined();
    expect(splitTimeValue("9:00")).toBeUndefined();
    expect(splitTimeValue("24:00")).toBeUndefined();
    expect(splitTimeValue("09:60")).toBeUndefined();
    expect(splitTimeValue("09:00:00")).toBeUndefined();
  });
});

describe("TimeInput", () => {
  it("触发器显示 24 小时制，没值时给占位", () => {
    const { rerender } = render(<TimeInput value="09:05" onChange={() => {}} ariaLabel="时间" />);
    expect(screen.getByRole("button", { name: "时间" })).toHaveTextContent("09:05");
    rerender(<TimeInput value="" onChange={() => {}} ariaLabel="时间" />);
    expect(screen.getByRole("button", { name: "时间" })).toHaveTextContent("选择时间");
  });

  // **不用原生 `<input type="time">`**：它的显示格式由浏览器 locale 决定，
  // 中文界面在英文 locale 的浏览器里会变成 12 小时制，而规则摘要写的是 24 小时制。
  it("没有原生 time 输入框", () => {
    const { container } = render(<TimeInput value="09:00" onChange={() => {}} ariaLabel="时间" />);
    expect(container.querySelector('input[type="time"]')).toBeNull();
  });

  it("打开面板后能选小时与分钟", () => {
    const onChange = vi.fn();
    render(<TimeInput value="09:00" onChange={onChange} ariaLabel="时间" />);
    fireEvent.click(screen.getByRole("button", { name: "时间" }));
    // 两列都是 24 / 60 行，按 `aria-selected` 找当前值。
    const selected = document.querySelectorAll('[aria-selected="true"]');
    expect(selected.length).toBe(2);
    // 「10」在时、分两列里都有：按文档顺序取第一个（「时」列在前）。
    fireEvent.click(screen.getAllByRole("button", { name: "10" })[0]);
    expect(onChange).toHaveBeenCalledWith("10:00");
  });

  it("「现在」写入当前时刻", () => {
    const onChange = vi.fn();
    render(<TimeInput value="09:00" onChange={onChange} ariaLabel="时间" />);
    fireEvent.click(screen.getByRole("button", { name: "时间" }));
    fireEvent.click(screen.getByRole("button", { name: "现在" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toMatch(/^\d{2}:\d{2}$/);
  });

  // 回归：触发器在页面靠下时，面板要**向上展开**。
  //
  // `useAnchoredPanel` 向上展开时返回的是 `bottom`（贴住触发器上沿），`top` 是
  // undefined。面板只传 `top` 的话会落到 `position: fixed` 的默认位置（视口左上
  // 附近），用户看到的是「点了没反应」（截图报过：手机上时间那一行在屏幕下半部）。
  //
  // jsdom 里 `getBoundingClientRect()` 全是 0，所以必须**手动 stub 几何**才能走到
  // 向上展开那一支——不 stub 的话 spaceBelow 恒等于视口高度，测试永远是绿的，
  // 那正是这个 bug 溜过去的原因。
  it("下方空间不足时向上展开，面板带 bottom 定位", () => {
    const originalH = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    // 触发器放在视口底部：上方空间充足、下方几乎没有。
    HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        x: 0, y: 560, top: 560, bottom: 590, left: 10, right: 80,
        width: 70, height: 30, toJSON: () => ({}),
      } as DOMRect;
    };
    try {
      render(<TimeInput value="09:00" onChange={() => {}} ariaLabel="时间" />);
      fireEvent.click(screen.getByRole("button", { name: "时间" }));

      const hour = screen.getAllByRole("button", { name: "09" })[0];
      const panel = hour.closest("[data-dsh-portal]") as HTMLElement;
      expect(panel).toBeTruthy();
      // 向上展开：底边贴住触发器上沿（600 - 560 + 4 = 44），且**没有 top**。
      expect(panel.style.bottom).toBe("44px");
      expect(panel.style.top).toBe("");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      Object.defineProperty(window, "innerHeight", { value: originalH, configurable: true });
    }
  });

  // 反过来：下方空间充足时仍然向下展开（带 top、不带 bottom），别为了修上面那条
  // 把正常情形改坏。
  it("下方空间充足时向下展开，面板带 top 定位", () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        x: 0, y: 10, top: 10, bottom: 40, left: 10, right: 80,
        width: 70, height: 30, toJSON: () => ({}),
      } as DOMRect;
    };
    try {
      render(<TimeInput value="09:00" onChange={() => {}} ariaLabel="时间" />);
      fireEvent.click(screen.getByRole("button", { name: "时间" }));

      const hour = screen.getAllByRole("button", { name: "09" })[0];
      const panel = hour.closest("[data-dsh-portal]") as HTMLElement;
      expect(panel.style.top).toBe("44px");
      expect(panel.style.bottom).toBe("");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });
});
