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
