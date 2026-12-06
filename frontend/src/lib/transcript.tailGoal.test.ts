import { describe, expect, it } from "vitest";
import { tailGoalItems } from "./transcript";

const goalLine = (att: Record<string, unknown>, ts = "2026-12-06T06:00:48.997Z") => ({
  type: "attachment",
  attachment: { type: "goal_status", ...att },
  timestamp: ts,
});

describe("tailGoalItems：回合结束时补读目标判定", () => {
  it("达成那条被补出来（这就是「刷新后才有」的修复）", () => {
    // 实测 2.1.337：判定成功写的就是这条（true + reason + 统计），但它不下发到
    // stream-json，只躺在磁盘转录里。
    const out = tailGoalItems(
      [goalLine({ met: true, condition: "找1篇新闻", reason: "找到了", iterations: 1, tokens: 1156 })],
      [],
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "goal", met: true, condition: "找1篇新闻", tokens: 1156 });
  });

  it("sentinel（设 / 清目标的回执）不补：条件已经在用户气泡里", () => {
    expect(tailGoalItems([goalLine({ met: false, sentinel: true, condition: "找1篇新闻" })], [])).toEqual([]);
  });

  it("本地已有的不再补（判定失败会连续写好几条，逐条接上去会刷屏）", () => {
    const line = goalLine({ met: false, condition: "找1篇新闻", reason: "还没好" });
    const first = tailGoalItems([line], []);
    const second = tailGoalItems([line], first);
    expect(first).toHaveLength(1);
    expect(second).toEqual([]);
  });

  it("时间戳取转录里的真实时刻，不是补读的时刻", () => {
    const out = tailGoalItems([goalLine({ met: true, condition: "x" }, "2026-12-06T06:00:48.997Z")], []);
    expect(out[0].ts).toBe(Date.parse("2026-12-06T06:00:48.997Z"));
  });

  it("不是 goal 的 attachment 一律跳过", () => {
    const out = tailGoalItems(
      [{ type: "attachment", attachment: { type: "deferred_tools_record", entries: [] } }],
      [],
    );
    expect(out).toEqual([]);
  });

  it("补两遍不重复（每轮结束都会调一次，同一个目标会被反复读到）", () => {
    const lines = [
      goalLine({ met: true, condition: "x" }),
      { type: "system", subtype: "stop_hook_summary", hookErrors: ["boom"], timestamp: "2026-12-06T06:00:50.001Z" },
    ];
    const first = tailGoalItems(lines, []);
    const second = tailGoalItems(lines, first);
    expect(first.map((i) => i.kind)).toEqual(["goal", "system"]);
    expect(second).toEqual([]);
  });

  it("没有行时返回空数组（不崩）", () => {
    expect(tailGoalItems([], [])).toEqual([]);
  });

  it("stop_hook_summary 里带错误的也补，措辞复用 applySystem", () => {
    // 实测 2.1.337：这条也只在磁盘转录里（带不带 --include-hook-events 都不下发），
    // 所以「停止检查失败」同样要刷新才看得到。
    const line = {
      type: "system",
      subtype: "stop_hook_summary",
      hookErrors: ["JSON validation failed"],
      timestamp: "2026-12-06T06:00:50.001Z",
    };
    const out = tailGoalItems([line], []);
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe("system");
    expect((out[0] as { text: string }).text).toContain("停止检查失败");
  });

  it("hookErrors 为空的 stop_hook_summary 不补（每轮都写一条，补回去会刷空提示）", () => {
    expect(
      tailGoalItems(
        [{ type: "system", subtype: "stop_hook_summary", hookErrors: [], timestamp: "2026-12-06T06:00:49.001Z" }],
        [],
      ),
    ).toEqual([]);
  });
});
