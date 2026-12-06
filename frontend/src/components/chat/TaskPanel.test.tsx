import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TaskPanel } from "./TaskPanel";
import type { Item, ToolItem } from "../../lib/model";

function tool(over: Partial<ToolItem>): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "TaskCreate",
    input: {},
    ...over,
  };
}

describe("TaskPanel", () => {
  it("没有任务时什么都不画", () => {
    const { container } = render(<TaskPanel items={[]} />);
    expect(container.textContent).toBe("");
  });

  it("默认收起：只报数量，点开才看到清单", () => {
    const items: Item[] = [
      tool({ id: "a", input: { subject: "写后端" }, result: "Task #1 created successfully" }),
    ];
    render(<TaskPanel items={items} />);
    expect(screen.getByText("1 待完成")).toBeTruthy();
    expect(screen.queryByText("写后端")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("写后端")).toBeTruthy();
  });

  it("标题按「已完成 · 进行中 · 待完成」报数量，进行中的优先显示 activeForm", () => {
    const items: Item[] = [
      tool({ id: "a", input: { subject: "写后端 fsapi" }, result: "Task #1 created successfully" }),
      tool({ id: "b", input: { subject: "前端 mention 接入" }, result: "Task #2 created successfully" }),
      tool({
        id: "c",
        name: "TaskUpdate",
        input: { taskId: "1", status: "in_progress", activeForm: "正在写后端 fsapi" },
        result: "Updated task #1 status",
      }),
    ];
    render(<TaskPanel items={items} />);
    expect(screen.getByText("任务")).toBeTruthy();
    expect(screen.getByText("1 进行中 · 1 待完成")).toBeTruthy();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("正在写后端 fsapi")).toBeTruthy();
    expect(screen.getByText("前端 mention 接入")).toBeTruthy();
  });

  it("依赖未完成的任务标「等待 #1」", () => {
    const items: Item[] = [
      tool({
        name: "TaskList",
        result: "#1 [in_progress] 写后端\n#2 [pending] 写前端 [blocked by #1]",
      }),
    ];
    render(<TaskPanel items={items} />);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("等待 #1")).toBeTruthy();
  });

  it("全部完成时标题只报「N 已完成」，清单里也不划线（靠灰字与对勾区分）", () => {
    const items: Item[] = [
      tool({ name: "TaskList", result: "#1 [completed] 写后端\n#2 [completed] 写前端" }),
    ];
    render(<TaskPanel items={items} />);
    expect(screen.getByText("2 已完成")).toBeTruthy();
    fireEvent.click(screen.getByRole("button"));
    const done = screen.getByText("写后端");
    expect(done.className).toContain("text-faint");
    expect(done.className).not.toContain("line-through");
  });

  // 行内状态文字：进行中与待完成两档的圆点直径一样、只差颜色，浅色下靠颜色认状态不行。
  it("每一行都带状态文字，进行中的显示 activeForm 并用转圈的进度环", () => {
    const items: Item[] = [
      tool({ id: "a", input: { subject: "跑测试" }, result: "Task #1 created successfully" }),
      tool({
        id: "b",
        name: "TaskUpdate",
        input: { taskId: "1", status: "in_progress", activeForm: "正在跑测试" },
        result: "Updated task #1 status",
      }),
      tool({ id: "c", input: { subject: "写文档" }, result: "Task #2 created successfully" }),
      tool({
        id: "d",
        input: { subject: "写后端" },
        result: "Task #3 created successfully",
      }),
      tool({ id: "e", name: "TaskUpdate", input: { taskId: "3", status: "completed" }, result: "Updated task #3 status" }),
    ];
    const { container } = render(<TaskPanel items={items} />);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("正在跑测试")).toBeTruthy();
    expect(screen.getByText("进行中")).toBeTruthy();
    expect(screen.getByText("待完成")).toBeTruthy();
    expect(screen.getByText("已完成")).toBeTruthy();
    // 进行中那枚是进度环（svg），其余是圆点（span）——「在跑」的视觉语言与全应用一致。
    expect(container.querySelector("svg.state-dot-spinner")).not.toBeNull();
  });

  // Tasks API 没有「整份快照」语义（TodoWrite 有），TaskCreate 只增不减：
  // 不收场的话，下一轮只是随口问句话，输入框上方还挂着上一轮的「4 已完成」。
  it("全部完成之后，下一轮提问就不再显示", () => {
    const done: Item[] = [
      tool({ id: "a", input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      tool({
        id: "b",
        name: "TaskUpdate",
        input: { taskId: "1", status: "completed" },
        result: "Updated task #1 status",
      }),
    ];
    const ask = (id: string, seq: number): Item => ({ id, seq, ts: 0, kind: "user", text: "继续" });
    // 同一轮里：清单还在（模型刚说完结论）。
    const { container, rerender } = render(<TaskPanel items={[ask("u1", 0), ...done]} />);
    expect(container.textContent).not.toBe("");
    // 用户又开了一轮：全绿清单收场。
    rerender(<TaskPanel items={[ask("u1", 0), ...done, ask("u2", 9)]} />);
    expect(container.textContent).toBe("");
  });

  it("有未完成任务时跨轮保留（长期任务的全部价值）", () => {
    const items: Item[] = [
      tool({ id: "a", input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "开始" },
      { id: "u2", seq: 9, ts: 0, kind: "user", text: "先干别的" },
    ];
    render(<TaskPanel items={items} />);
    expect(screen.getByText("1 待完成")).toBeTruthy();
  });

  it("插话不开新一轮，不会把刚做完的清单提前收掉", () => {
    const items: Item[] = [
      tool({ id: "a", input: { subject: "写后端" }, result: "Task #1 created successfully" }),
      tool({
        id: "b",
        name: "TaskUpdate",
        input: { taskId: "1", status: "completed" },
        result: "Updated task #1 status",
      }),
      { id: "u1", seq: 9, ts: 0, kind: "user", text: "顺便看一下那个", interjected: true },
    ];
    render(<TaskPanel items={items} />);
    expect(screen.getByText("1 已完成")).toBeTruthy();
  });
});
