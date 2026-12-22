import { describe, expect, it } from "vitest";
import { activeTurnIndex, nextOlderLimit, totalTurnCount, turnsOf, windowStart } from "./turns";
import type { Item } from "./model";

function user(id: string, text: string, seq: number): Item {
  return { id, seq, ts: 0, kind: "user", text };
}
function assistant(id: string, seq: number): Item {
  return { id, seq, ts: 0, kind: "assistant", text: "ok", streaming: false };
}

describe("turnsOf", () => {
  it("每条用户消息算一轮，标签取首行", () => {
    const items: Item[] = [
      user("u1", "第一个问题\n附带说明", 0),
      assistant("a1", 1),
      { id: "t1", seq: 2, ts: 0, kind: "tool", toolUseId: "tu", name: "Bash", input: {} },
      user("u2", "   \n第二个问题", 3),
      assistant("a2", 4),
    ];
    const turns = turnsOf(items);
    expect(turns.map((t) => t.index)).toEqual([0, 3]);
    expect(turns[0].label).toBe("第一个问题");
    expect(turns[1].label).toBe("第二个问题");
  });

  it("没有用户消息时没有刻度", () => {
    expect(turnsOf([assistant("a1", 0)])).toEqual([]);
  });

  it("长标签截断", () => {
    const turns = turnsOf([user("u1", "x".repeat(80), 0)]);
    expect(turns[0].label).toHaveLength(41); // 40 + 省略号
  });

  it("插话不占刻度：它不是一轮，跳转列表里不该多一条", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "第一问" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "回答", streaming: false },
      { id: "i1", seq: 2, ts: 0, kind: "user", text: "插一句", interjected: true },
      { id: "a2", seq: 3, ts: 0, kind: "assistant", text: "继续", streaming: false },
    ];
    expect(turnsOf(items).map((t) => t.id)).toEqual(["u1"]);
  });
});

describe("activeTurnIndex", () => {
  it("取最后一个已滚过的轮", () => {
    const tops = [0, 500, 1200];
    expect(activeTurnIndex(tops, 0)).toBe(0);
    expect(activeTurnIndex(tops, 460)).toBe(0);
    expect(activeTurnIndex(tops, 520)).toBe(1);
    expect(activeTurnIndex(tops, 2000)).toBe(2);
  });

  // 回归：贴底那一刻视口顶部往往还停在上一轮的正文里（一轮的末尾可能就是整屏），
  // 按 top 算会一直亮着上一轮——看起来「滚到底了刻度却没走到最后一个」。
  it("贴底时直接取最后一轮", () => {
    const tops = [0, 500, 1200];
    expect(activeTurnIndex(tops, 900, undefined, true)).toBe(2);
    expect(activeTurnIndex([0, 500], 120, undefined, true)).toBe(1);
  });

  it("空刻度返回 -1", () => {
    expect(activeTurnIndex([], 100)).toBe(-1);
    expect(activeTurnIndex([], 100, undefined, true)).toBe(-1);
  });
});

describe("windowStart（只渲染最近一批）", () => {
  /**
   * 一轮的过程很容易超过 80 条（一次工具调用就是好几行）：按条数硬切会把这一轮的
   * 用户消息整个切出去，界面上只剩「正在分析请求」——用户看到的就是「刚发的话不见
   * 了，只剩思考过程」，内容还塌成两三行、下面大片空白。
   */
  function turn(userId: string, seq: number, tools: number): Item[] {
    const out: Item[] = [user(userId, `问题 ${userId}`, seq)];
    for (let i = 0; i < tools; i += 1) {
      out.push({ id: `${userId}-t${i}`, seq: seq + i + 1, ts: 0, kind: "tool", toolUseId: `${userId}-tu${i}`, name: "Bash", input: {} } as Item);
    }
    // 每条用户消息后面跟一句回答，模拟真实转录（否则相邻 user 行会被当成同一次发送）。
    out.push({ id: `${userId}-a`, seq: seq + tools + 1, ts: 0, kind: "assistant", text: "ok", streaming: false });
    return out;
  }

  it("条数够少时全部显示", () => {
    const items = Array.from({ length: 10 }, (_, i) => user(`u${i}`, `问题 ${i}`, i));
    expect(windowStart(items, 80)).toBe(0);
  });

  it("切点不落在轮中间：窗口从那一轮的用户消息开始", () => {
    // 第 1 轮 1 条 + 第 2 轮 100 条：limit=80 的原始切点在第二轮中间。
    const items = [...turn("a", 0, 0), ...turn("b", 2, 99)];
    const start = windowStart(items, 80);
    expect(items[start].kind).toBe("user");
    expect((items[start] as { id: string }).id).toBe("b");
  });

  it("当前这一轮无论多长都整轮保留", () => {
    // 最后一轮 300 条，前面还有两轮：窗口必须覆盖整条最后一轮。
    const items = [...turn("a", 0, 0), ...turn("b", 2, 0), ...turn("c", 4, 299)];
    const start = windowStart(items, 80);
    expect((items[start] as { id: string }).id).toBe("c");
  });

  it("没有用户消息时按条数切", () => {
    const items: Item[] = [];
    for (let i = 0; i < 200; i += 1) {
      items.push({ id: `x${i}`, seq: i, ts: 0, kind: "thinking", text: "t" });
    }
    expect(windowStart(items, 80)).toBe(120);
  });
});

describe("nextOlderLimit（「加载更多」按轮推进）", () => {
  /** 造一轮：用户消息 + `tools` 条过程 + 回复。 */
  function turn(id: string, seq: number, tools: number): Item[] {
    const out: Item[] = [user(`${id}-u`, `问题 ${id}`, seq)];
    for (let i = 0; i < tools; i += 1) {
      out.push({ id: `${id}-t${i}`, seq: seq + i + 1, ts: 0, kind: "tool", toolUseId: `${id}-tu${i}`, name: "Bash", input: {} } as Item);
    }
    out.push(assistant(`${id}-a`, seq + tools + 1));
    return out;
  }

  // 回归：一轮超过 VISIBLE_STEP 时，旧实现 `limit + 80` 后 windowStart 仍停在同一个轮首，
  // 界面毫无变化，用户得连点好几次才露出上一轮。
  it("长轮：一次点击就跨过当前轮首，不会原地不动", () => {
    const items = [...turn("a", 0, 199), ...turn("b", 201, 199), ...turn("c", 402, 199)];
    let limit = 80;
    let start = windowStart(items, limit);
    for (let click = 0; click < 3 && start > 0; click += 1) {
      const next = nextOlderLimit(items, limit, 80);
      expect(next).toBeGreaterThan(limit);
      const nextStart = windowStart(items, next);
      expect(nextStart).toBeLessThan(start);
      expect(items[nextStart].kind).toBe("user");
      expect(nextStart).toBe(start - 201);
      limit = next;
      start = nextStart;
    }
    expect(start).toBe(0);
  });

  it("小轮：一次点击凑够一批条数，不是每次只翻一轮", () => {
    const items: Item[] = [];
    for (let i = 0; i < 100; i += 1) {
      items.push(user(`u${i}`, `问题 ${i}`, i * 2), assistant(`a${i}`, i * 2 + 1));
    }
    expect(windowStart(items, 80)).toBe(120);
    const next = nextOlderLimit(items, 80, 80);
    expect(next).toBe(160);
    expect(windowStart(items, next)).toBe(40);
  });

  it("上一轮比步长还大：点一次露出完整的一轮", () => {
    const items = [...turn("a", 0, 8), ...turn("b", 10, 299)];
    expect(windowStart(items, 80)).toBe(10);
    const next = nextOlderLimit(items, 80, 80);
    expect(next).toBe(items.length);
    expect(windowStart(items, next)).toBe(0);
  });

  it("没有轮头时仍按条数前进", () => {
    const items: Item[] = [];
    for (let i = 0; i < 200; i += 1) {
      items.push({ id: `x${i}`, seq: i, ts: 0, kind: "thinking", text: "t" });
    }
    expect(windowStart(items, 80)).toBe(120);
    const next = nextOlderLimit(items, 80, 80);
    expect(next).toBe(160);
    expect(windowStart(items, next)).toBe(40);
  });

  it("已经到窗口开头时不再增长", () => {
    const items = [...turn("a", 0, 4)];
    expect(nextOlderLimit(items, 80, 80)).toBe(80);
  });
});

// 后台任务唤醒了新一轮（`WakeItem`）：CLI 自己就这么记（turnPosition.turnIndex 在
// 通知处递增）。刻度不占一格的话，底栏写着「N 轮」而刻度只有 N-3 格。
describe("turnsOf 把唤醒通知当轮锚点", () => {
  const wake: Item = {
    id: "w1",
    seq: 0,
    ts: 0,
    kind: "wake",
    origin: "task",
    taskId: "agent-1",
    status: "completed",
    summary: 'Agent "审查网关鉴权" finished',
    text: "<task-notification>…</task-notification>",
  };

  it("唤醒也占一格刻度，标签用人话而不是 XML", () => {
    const turns = turnsOf([
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "起个子代理然后等它" },
      wake,
      { id: "u2", seq: 0, ts: 0, kind: "user", text: "继续" },
    ]);
    expect(turns).toHaveLength(3);
    expect(turns[1].id).toBe("w1");
    expect(turns[1].label).toBe("子代理「审查网关鉴权」已完成");
    // 绝不能把通知原文当标签（那是 `<task-notification>` 那坨 XML）
    expect(turns[1].label).not.toContain("<");
  });

  it("插话照旧不占刻度", () => {
    const turns = turnsOf([
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "hi" },
      { id: "u2", seq: 0, ts: 0, kind: "user", text: "插一句", interjected: true },
      wake,
    ]);
    expect(turns.map((t) => t.id)).toEqual(["u1", "w1"]);
  });
});

// 底栏「N 轮」取**整份**轮清单，不是数已加载的几轮。
//
// 回归用例（用户截图）：一条 22 轮真对话，回放只下发尾部 8 轮，底栏写「8 轮」，
// 而同一个界面的轨迹面板写「共 22 轮」；只有点「加载更早」翻上去，底栏才一格一格涨。
// 会话累计 token 早就是整份下发的（`UsageStats`），轮数没跟上。
describe("totalTurnCount（底栏轮数不受分页影响）", () => {
  /** 只造轮头，够 `isTurnHead` 认就行。 */
  function head(id: string, row: number | undefined, seq: number): Item {
    return { id, seq, ts: 0, kind: "user", text: id, ...(row === undefined ? {} : { row }) };
  }

  it("有整份轮清单时只认清单长度（哪怕窗口里只有 8 轮）", () => {
    // 清单 22 轮（行号 3, 60, 118 …），窗口里只有最后 8 轮。
    const outline = Array.from({ length: 22 }, (_, i) => ({ row: i * 50 }));
    const windowed = Array.from({ length: 8 }, (_, i) => head(`u${i}`, (14 + i) * 50, i));
    expect(totalTurnCount(outline, windowed)).toBe(22);
  });

  it("清单之后新开的轮要补上（否则聊到第 23 轮会停在 22）", () => {
    const outline = Array.from({ length: 22 }, (_, i) => ({ row: i * 50 }));
    const items = [
      ...Array.from({ length: 8 }, (_, i) => head(`u${i}`, (14 + i) * 50, i)),
      // 新发的一条：还没落盘，没有 row。
      head("u-new", undefined, 100),
    ];
    expect(totalTurnCount(outline, items)).toBe(23);
  });

  it("已落盘但比清单最后一轮还晚的，也算新轮", () => {
    const outline = [{ row: 0 }, { row: 50 }];
    const items = [head("u1", 0, 0), head("u2", 50, 1), head("u3", 200, 2)];
    expect(totalTurnCount(outline, items)).toBe(3);
  });

  it("清单里没有行号时不会把回放的轮重复数一遍", () => {
    // 老后端不给 row：此时拿不到可靠分界，按「不补」处理更安全——
    // 重复计数（22 变 30）比晚一轮显示（22 → 刷新成 23）更糟。
    const outline = Array.from({ length: 22 }, () => ({ row: -1 }));
    const windowed = Array.from({ length: 8 }, (_, i) => head(`u${i}`, i, i));
    expect(totalTurnCount(outline, windowed)).toBe(22);
  });

  it("没有整份清单时退回已加载的轮数（刚打开 / 老后端）", () => {
    const windowed = [head("u1", 0, 0), head("u2", 10, 1)];
    expect(totalTurnCount(undefined, windowed)).toBe(2);
    expect(totalTurnCount([], windowed)).toBe(2);
  });

  it("空对话是 0", () => {
    expect(totalTurnCount(undefined, [])).toBe(0);
  });

  it("插话不算一轮（与 turnsOf 同一套锚点）", () => {
    const outline = [{ row: 0 }];
    const items: Item[] = [
      head("u1", 0, 0),
      { id: "i1", seq: 1, ts: 0, kind: "user", text: "插一句", interjected: true },
    ];
    expect(totalTurnCount(outline, items)).toBe(1);
  });
});
