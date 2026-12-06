import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { GoalRow } from "./GoalRow";
import { goalLabel, type GoalItem } from "../../lib/model";
import { goalRowWorthShowing, goalStatusOf } from "../../lib/transcriptRows";

const item = (over: Partial<GoalItem> = {}): GoalItem => ({
  id: "g1",
  seq: 0,
  ts: Date.UTC(2026, 11, 5, 23, 6, 40),
  kind: "goal",
  condition: "分阶段找50篇新闻",
  met: false,
  sentinel: false,
  failed: false,
  ...over,
});

describe("GoalRow", () => {
  it("条件原文直接显示（长的话有 title 可悬停看全）", () => {
    render(<GoalRow item={item()} />);
    const text = screen.getByText("分阶段找50篇新闻");
    expect(text).toBeInTheDocument();
    expect(text.getAttribute("title")).toBe("分阶段找50篇新闻");
  });

  it("达成态带主题色，并显示统计", () => {
    render(<GoalRow item={item({ met: true, iterations: 7, tokens: 134900 })} />);
    expect(screen.getByText("目标已达成")).toBeInTheDocument();
    expect(screen.getByText(/7 轮/)).toBeInTheDocument();
    // 千分位，别写成 134900 tok 那种一眼读不出的数字。
    expect(screen.getByText(/134,900 tok/)).toBeInTheDocument();
  });

  it("没有统计就不画那一格（不补 0）", () => {
    const { container } = render(<GoalRow item={item({ met: true })} />);
    expect(container.textContent).not.toContain("0 轮");
    expect(container.textContent).not.toContain("tok");
  });

  it("判定器说不可能达成时是错误态，并显示理由", () => {
    // CLI 在 failed 之后会清掉 activeGoal，这条就是目标的收尾——理由不显示的话
    // 用户只知道「没了」，不知道为什么。
    render(
      <GoalRow
        item={item({ failed: true, reason: "条件里的文件永远不可能出现", iterations: 3 })}
      />,
    );
    expect(screen.getByText("目标无法达成")).toBeInTheDocument();
    expect(screen.getByText(/条件里的文件永远不可能出现/)).toBeInTheDocument();
  });

  it("本轮未达成时显示判定理由", () => {
    render(<GoalRow item={item({ reason: "还没说出 BANANA" })} />);
    expect(screen.getByText("本轮未达成，继续")).toBeInTheDocument();
    expect(screen.getByText(/还没说出 BANANA/)).toBeInTheDocument();
  });

  it("goalLabel 三档文案（快照行不进 Item，没有第四档）", () => {
    expect(goalLabel({ met: false, failed: true }, "zh")).toBe("目标无法达成");
    expect(goalLabel({ met: true, failed: false }, "zh")).toBe("目标已达成");
    expect(goalLabel({ met: false, failed: false }, "zh")).toBe("本轮未达成，继续");
  });
});

describe("goalRowWorthShowing：sentinel 是回执，不画", () => {
  const att = (over: Record<string, unknown>) =>
    ({ type: "attachment", attachment: { type: "goal_status", condition: "找新闻", ...over } }) as never;

  it("设目标的回执不画（条件已经在用户那条 /goal 气泡里）", () => {
    // 回归（实测截图）：横幅与气泡并排重复同一句话。
    const goal = goalStatusOf(att({ met: false, sentinel: true }));
    expect(goal).toBeDefined();
    expect(goalRowWorthShowing(goal!)).toBe(false);
  });

  it("`/goal clear` 的回执（met:true + sentinel:true）也不画", () => {
    // 哨兵构造函数 `XGn(met, cond)` 里 met 是「目标还算不算数」，不是「达成」。
    const goal = goalStatusOf(att({ met: true, sentinel: true }));
    expect(goalRowWorthShowing(goal!)).toBe(false);
  });

  it("判定结果都画：未达成 / 达成 / 不可能达成", () => {
    for (const over of [{ met: false }, { met: true }, { met: false, failed: true }]) {
      const goal = goalStatusOf(att(over));
      expect(goalRowWorthShowing(goal!), JSON.stringify(over)).toBe(true);
    }
  });
});
