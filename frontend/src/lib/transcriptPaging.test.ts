import { describe, expect, it } from "vitest";
import { itemsFromTranscript, prependOlderPage } from "./transcript";
import type { Item, UserItem } from "./model";
import type { TranscriptPayload } from "../transport/types";

/** 造一条用户行。 */
function userLine(text: string, extra: Record<string, unknown> = {}): unknown {
  return {
    type: "user",
    timestamp: "2026-01-01T00:00:00Z",
    message: { role: "user", content: text },
    ...extra,
  };
}

/** 造一条助手行。 */
function assistantLine(text: string): unknown {
  return {
    type: "assistant",
    timestamp: "2026-01-01T00:00:01Z",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

function payload(lines: unknown[], over: Partial<TranscriptPayload> = {}): TranscriptPayload {
  return { id: "c1", lines, ...over };
}

describe("prependOlderPage", () => {
  it("接在已有的前面，并把 seq 统一重排成 0..n-1", () => {
    const older = itemsFromTranscript(payload([userLine("旧的"), assistantLine("旧答")]));
    const existing = itemsFromTranscript(payload([userLine("新的"), assistantLine("新答")]));
    // 两边的 seq 都是从 0 起的——接起来之前先确认前提成立（否则这个用例没意义）。
    expect(existing.map((it) => it.seq)).toEqual([0, 1]);

    const merged = prependOlderPage(older, existing);
    expect(merged.map((it) => it.seq)).toEqual([0, 1, 2, 3]);
    // 顺序：旧的在前。
    expect((merged[0] as UserItem).text).toBe("旧的");
    expect((merged[2] as UserItem).text).toBe("新的");
  });

  it("按 id 去重（交界处同一轮被分到两页）", () => {
    const existing = itemsFromTranscript(payload([userLine("问"), assistantLine("答")]));
    // 新页里塞一条与本地**同一个 id** 的条目：模拟交界处重复下发。
    const dup = existing[1];
    const older = [existing[0], dup];
    const merged = prependOlderPage(older, existing);
    expect(merged).toHaveLength(2);
  });

  it("空页原样返回（不造新数组，保住 MessageRow 的 memo）", () => {
    const existing = itemsFromTranscript(payload([userLine("问")]));
    expect(prependOlderPage([], existing)).toBe(existing);
  });

  it("已有的为空时直接返回新页", () => {
    const older = itemsFromTranscript(payload([userLine("问")]));
    expect(prependOlderPage(older, [])).toBe(older);
  });

  it("seq 已经正确时不换对象（保住 memo 化的行）", () => {
    const older = itemsFromTranscript(payload([userLine("旧")]));
    const existing = itemsFromTranscript(payload([userLine("新")]));
    const merged = prependOlderPage(older, existing);
    // 已加载的那一条 seq 从 0 变成 1，必须换对象；但**没有变化的**那些沿用原引用。
    // 这里两条都变了，只钉「换过对象之后 seq 与下标一致」这条不变量。
    merged.forEach((it, i) => expect(it.seq).toBe(i));
  });
});

describe("itemsFromTranscript 分页载荷", () => {  // 分页之后 `lines` 只有尾部几轮，但 `rows` 仍是**物理行号**——
  // 「从这条回复分叉」靠它截断磁盘上的行，用下标会分叉出不相干的一段。
  it("rows 是物理行号，与窗口在整份里的位置无关", () => {
    const items = itemsFromTranscript(
      payload([userLine("问"), assistantLine("答")], { rows: [2400, 2401], first_seq: 900 }),
    );
    const withRow = items.filter((it): it is Item & { row: number } => it.row !== undefined);
    expect(withRow.map((it) => it.row)).toEqual([2400, 2401]);
  });

  it("没有 rows 时退回下标（老后端）", () => {
    const items = itemsFromTranscript(payload([userLine("问"), assistantLine("答")]));
    const withRow = items.filter((it): it is Item & { row: number } => it.row !== undefined);
    expect(withRow.map((it) => it.row)).toEqual([0, 1]);
  });
});

describe("mergeInjections 只插窗口内的摘要", () => {
  /**
   * 回归：分页之后刷新，首轮的「上下文注入 · MCP 说明 / 技能清单 / 项目说明文件」
   * 被渲染成一堆独立条目（看起来像单独的一轮）——用户截图报过。
   *
   * 原因：后端按**整份**会话来扫注入清单（去重规则需要），而窗口只有尾部几轮，
   * 于是清单里混着一堆早于窗口的 row。`mergeInjections` 会把它们全部插在第一条
   * 之前，因为 `items` 里根本没有那些 row 可以对齐。
   */
  it("窗口外的注入摘要不插进消息流", () => {
    // 窗口：物理行 4039 起（模拟尾部几轮）。
    const items = itemsFromTranscript(
      payload([userLine("后一轮的问"), assistantLine("后一轮的答")], { rows: [4039, 4043] }),
    );
    const injections = [
      // 早于窗口（第 0 轮的注入）——这些**不该**出现。
      { row: 4, type: "mcp_instructions_delta", size: 100, names: ["mcp-a"] },
      { row: 45, type: "skill_listing", size: 200, names: ["skill-a"] },
      // 窗口内——这个该出现。
      { row: 4040, type: "environment", size: 30 },
    ];
    const merged = itemsFromTranscript(
      payload([userLine("后一轮的问"), assistantLine("后一轮的答")], {
        rows: [4039, 4043],
        injection_sets: [{ turn: 0, added: injections }],
      }),
    );
    const injected = merged.filter((it) => it.kind === "inject");
    expect(injected).toHaveLength(1);
    expect((injected[0] as { row?: number }).row).toBe(4040);
    // 顺带确认 `items` 本身没被这次调用搞坏（对照：不走注入的那次）。
    expect(merged.filter((it) => it.kind !== "inject")).toHaveLength(items.length);
  });

  it("窗口内的注入照常插到原位", () => {
    const merged = itemsFromTranscript(
      payload([userLine("问"), assistantLine("答")], {
        rows: [10, 20],
        injection_sets: [{ turn: 0, added: [{ row: 15, type: "environment", size: 30 }] }],
      }),
    );
    const injected = merged.filter((it) => it.kind === "inject") as { row?: number }[];
    expect(injected).toHaveLength(1);
    expect(injected[0].row).toBe(15);
    // 位置：在第一条（row 10）之后、第二条（row 20）之前。
    const idx = merged.findIndex((it) => it.kind === "inject");
    expect(idx).toBeGreaterThan(0);
    expect(idx).toBeLessThan(merged.length - 1);
  });

  it("items 一条 row 都没有时保留原行为（老后端整份下发）", () => {
    const merged = itemsFromTranscript(
      payload([userLine("问"), assistantLine("答")], {
        injection_sets: [{ turn: 0, added: [{ row: 1, type: "environment", size: 30 }] }],
      }),
    );
    expect(merged.filter((it) => it.kind === "inject")).toHaveLength(1);
  });

  /**
   * 上界**不能设成「最大 row」**：注入行本身不在 `Lines` 里，它的 row 常常比这一轮
   * 任何一个回放行的 row 都大（CLI 把注入写在轮首**之后**）。拿 `maxRow` 当上界的
   * 话，首轮自己的 `skill_listing` / `instructions` 会被当成「窗口外」整块丢掉。
   *
   * 实测踩过：`rows:[1]` 单行窗口 + row 2/3 的注入 → 界面上首轮的注入全消失。
   */
  it("轮首之后、比窗口最后一行还晚的注入仍然保留", () => {
    const merged = itemsFromTranscript(
      payload([userLine("问")], {
        rows: [1],
        injection_sets: [
          { turn: 0, added: [{ row: 2, type: "skill_listing", size: 100, names: ["a"] }] },
        ],
      }),
    );
    expect(merged.filter((it) => it.kind === "inject")).toHaveLength(1);
  });
});

describe("注入行不能借用「现在」当时刻", () => {
  /**
   * 回归用例（用户报的「手动压缩上下文后，发送消息时，上下文已压缩的灰色横幅会显现
   * 一遍然后吞掉用户消息气泡，需要刷新一遍才正常」）。
   *
   * `mergeInjections` 给注入行挑时刻时写成了 `items[out.length - 1]`——**拿输出数组的
   * 下标去索引输入数组**。那个下标只有在**输出比输入长**时才会越界，也就是
   * 「前面已经插过注入、这一条又落在窗口尾部」的组合（手动压缩之后正好是这样：
   * 压缩边界那一段带一串 `attachment` 注入，最后一条比任何回放行都晚）。
   *
   * 越界成 `undefined` 后回落到 `Date.now()`，也就是**这一页被解析的时刻**，比转录
   * 里任何一行都晚。而 `mergeReplayed` 拿「转录最后一条的 ts」当分界线切本地条目：
   * 分界线被抬到未来，刚发出去的用户气泡就被当成「转录已收录的旧条目」丢掉。
   */
  it("先插过注入、再有一条落在尾部时，末尾那条不借「现在」", () => {
    // 前提：两条注入插在最后一行的前面（输出因此比输入长），第三条落在尾部。
    const merged = itemsFromTranscript(
      payload([userLine("问"), assistantLine("答")], {
        rows: [10, 20],
        injection_sets: [
          {
            turn: 0,
            added: [
              { row: 11, type: "environment", size: 10 },
              { row: 12, type: "skill_listing", size: 10, names: ["a"] },
              // row 30 比任何回放行都晚：它插在列表末尾，而 `cursor` 已经走完。
              { row: 30, type: "instructions", size: 10 },
            ],
          },
        ],
      }),
    );
    const injected = merged.filter((it) => it.kind === "inject");
    expect(injected).toHaveLength(3);
    // **每一条**都必须落在这一页的时间范围里，而不是"现在"。
    // 末尾那条正是旧实现取到 `Date.now()` 的地方（此时 `out` 已经比 `items` 长，
    // `items[out.length - 1]` 越界成 undefined）。
    const pageEnd = merged[merged.length - 1].ts;
    for (const it of injected) {
      expect(Math.abs(it.ts - pageEnd)).toBeLessThan(60_000);
    }
    // 顺带钉住「分界线不会被抬到未来」：这才是吞掉用户气泡的直接原因。
    expect(pageEnd).toBeLessThan(Date.now());
  });

  it("整页只有一个时刻时，尾部注入沿用它", () => {
    const merged = itemsFromTranscript(
      payload([userLine("问")], {
        rows: [10],
        injection_sets: [
          { turn: 0, added: [
            { row: 11, type: "environment", size: 10 },
            { row: 30, type: "instructions", size: 10 },
          ] },
        ],
      }),
    );
    const injected = merged.filter((it) => it.kind === "inject");
    expect(injected).toHaveLength(2);
    for (const it of injected) expect(it.ts).toBe(merged[0].ts);
  });
});
