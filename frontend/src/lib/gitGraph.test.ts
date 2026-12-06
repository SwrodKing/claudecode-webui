import { describe, expect, it } from "vitest";
import { edgePath, graphWidth, laneX, layoutGraph, type GraphLayoutRow, type GraphNode } from "./gitGraph";

const node = (hashFull: string, ...parents: string[]): GraphNode => ({ hashFull, parents });
const outgoing = (row: GraphLayoutRow) => row.segments.filter((segment) => segment.fromY === 0.5);

/**
 * 校验几何本身，而不只是泳道号：前沿上每条线的目标/颜色必须一路接下去。
 *
 * 这一份断言是移植过来的重点——泳道号对不对很容易看着像对，而「线连到了哪个提交」
 * 只有按前沿逐步核对才看得出来。
 */
function assertConnections(nodes: readonly GraphNode[]) {
  const rows = layoutGraph(nodes);
  let frontier = new Map<number, { hash: string; color: number }>();
  rows.forEach((row, index) => {
    const top = row.segments.filter((segment) => segment.fromY === 0);
    expect(top.length).toBe(frontier.size);
    for (const segment of top) {
      expect(frontier.get(segment.fromLane)).toEqual({ hash: segment.targetHash, color: segment.colorIndex });
      expect(segment.toLane).toBe(segment.fromLane);
      if (segment.toY === 0.5) {
        expect(segment.targetHash).toBe(row.hashFull);
        expect(segment.toLane).toBe(row.lane);
      } else {
        expect(segment.targetHash).not.toBe(row.hashFull);
        expect(segment.fromLane).not.toBe(row.lane);
      }
    }
    expect(outgoing(row).map((segment) => segment.targetHash)).toEqual([...new Set(nodes[index]!.parents)]);
    frontier = new Map();
    for (const segment of row.segments) {
      expect(segment.fromLane).toBeLessThan(row.laneCount);
      expect(segment.toLane).toBeLessThan(row.laneCount);
      if (segment.fromY === 0.5) expect(segment.fromLane).toBe(row.lane);
      if (segment.toY !== 1) continue;
      const target = { hash: segment.targetHash, color: segment.colorIndex };
      if (segment.join) {
        // 汇入的短线只是「碰一下」已经占住的泳道：前沿仍归那条活着的线，
        // 短线自己穿的是**正在结束的那条线**（本行节点）的颜色。
        expect(frontier.has(segment.toLane)).toBe(true);
        expect(frontier.get(segment.toLane)!.hash).toBe(segment.targetHash);
        expect(segment.colorIndex).toBe(row.colorIndex);
        continue;
      }
      if (frontier.has(segment.toLane)) expect(frontier.get(segment.toLane)).toEqual(target);
      frontier.set(segment.toLane, target);
    }
  });
}

describe("layoutGraph", () => {
  it("空图与孤立根节点都不产生凭空的边", () => {
    expect(layoutGraph([])).toEqual([]);
    expect(layoutGraph([node("root")])).toEqual([{ hashFull: "root", lane: 0, colorIndex: 0, laneCount: 1, segments: [] }]);
  });

  it("线性历史是一条直线，颜色稳定", () => {
    const nodes = [node("a", "b"), node("b", "c"), node("c")];
    const rows = layoutGraph(nodes);
    expect(rows.map((row) => [row.lane, row.colorIndex, row.laneCount])).toEqual([
      [0, 0, 1],
      [0, 0, 1],
      [0, 0, 1],
    ]);
    expect(rows.map((row) => row.segments.map((s) => [s.fromY, s.toY]))).toEqual([
      [[0.5, 1]],
      [
        [0, 0.5],
        [0.5, 1],
      ],
      [[0, 0.5]],
    ]);
    assertConnections(nodes);
  });

  it("合并拆成两条父线，只在共同祖先处汇合", () => {
    const nodes = [node("merge", "left", "right"), node("left", "base"), node("right", "base"), node("base")];
    const rows = layoutGraph(nodes);
    expect(rows.map((row) => row.lane)).toEqual([0, 0, 1, 0]);
    expect(outgoing(rows[0]!).map((s) => [s.toLane, s.colorIndex])).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(outgoing(rows[2]!)).toEqual([
      // 右线在共同祖先处**汇入**已经占住的线：短线穿自己的颜色（1），不是存活线的 0。
      { fromLane: 1, toLane: 0, fromY: 0.5, toY: 1, colorIndex: 1, join: true, targetHash: "base" },
    ]);
    assertConnections(nodes);
  });

  it("八爪鱼合并、重复父提交、第一父泳道被占用都能处理", () => {
    const nodes = [
      node("m", "a", "b", "c", "d", "b"),
      node("a", "base"),
      node("b", "base", "extra"),
      node("c", "base"),
      node("d", "extra"),
      node("extra", "base"),
      node("base"),
    ];
    const rows = layoutGraph(nodes);
    expect(outgoing(rows[0]!).map((s) => s.toLane)).toEqual([0, 1, 2, 3]);
    // b 的第一父汇入已占住的线（穿 b 自己的颜色）；第二父新开一条线，
    // **不能复用 b 自己那条**，于是落在现有泳道之后——宁可这一行宽一条，也不串色。
    expect(outgoing(rows[2]!).map((s) => [s.toLane, s.colorIndex, s.join])).toEqual([
      [0, 1, true],
      [4, 4, false],
    ]);
    expect(rows[2]!.laneCount).toBe(5);
    expect(rows[0]!.laneCount).toBe(4);
    assertConnections(nodes);
  });

  it("互不相连的 tip 不会被接到穿过去的线上，也不共用颜色", () => {
    const nodes = [node("a", "base"), node("unrelated", "other"), node("other"), node("base"), node("root")];
    const rows = layoutGraph(nodes);
    expect(rows.map((row) => row.lane)).toEqual([0, 1, 1, 0, 0]);
    expect(rows.map((row) => row.colorIndex)).toEqual([0, 1, 1, 0, 2]);
    expect(rows[4]!.segments).toEqual([]);
    assertConnections(nodes);
  });

  it("任何分页边界上前缀都逐字节不变，悬空的父提交照样占着泳道", () => {
    const nodes = [
      node("m", "a", "b", "missing"),
      node("a", "base"),
      node("tip", "c"),
      node("b", "base"),
      node("c", "base"),
      node("base"),
      node("unrelated"),
    ];
    const full = layoutGraph(nodes);
    for (let count = 0; count <= nodes.length; count++) {
      expect(layoutGraph(nodes.slice(0, count))).toEqual(full.slice(0, count));
    }
    expect(full.at(-1)?.segments).toContainEqual({
      fromLane: 2,
      toLane: 2,
      fromY: 0,
      toY: 1,
      colorIndex: 2,
      join: false,
      targetHash: "missing",
    });
    assertConnections(nodes);
  });

  it("分叉处的短线穿**正在结束**那条线的颜色", () => {
    // M1 排在 F1 前面，是 M1 的线先占住了共同的祖先 C；F1 这条线在 C 处汇入。
    // 短线一路穿 F1 的颜色，画成存活线的颜色就是「分叉处开头是错的颜色」。
    const rows = layoutGraph([node("M2", "M1"), node("M1", "C"), node("F1", "C"), node("C")]);
    const stub = outgoing(rows[2]!)[0]!;
    expect(stub.join).toBe(true);
    expect(stub.colorIndex).toBe(rows[2]!.colorIndex);
    expect(stub.toLane).toBe(rows[3]!.lane);
    expect(stub.toLane).toBe(rows[0]!.lane);
    expect(rows[3]!.colorIndex).toBe(rows[0]!.colorIndex);
  });

  it("新开的线永远不落在节点自己那条泳道上（「红线上有一段绿」的根源）", () => {
    // x 先占住 p1，于是 m 的第一父是汇入、而 m 自己那条泳道只是**看起来**空了。
    // 如果把这条道交给 m 的第二父，它的直落竖线就会画在 m 自己的线上。
    const nodes = [node("x", "p1"), node("m", "p1", "p2"), node("p1"), node("p2")];
    const rows = layoutGraph(nodes);
    const mRow = rows[1]!;
    const edges = outgoing(mRow);
    expect(edges[0]).toMatchObject({ toLane: rows[2]!.lane, join: true, colorIndex: mRow.colorIndex });
    expect(edges[1]!.join).toBe(false);
    expect(edges[1]!.colorIndex).toBe(rows[3]!.colorIndex);
    expect(edges[1]!.toLane).not.toBe(mRow.lane);
    // 同一泳道上不允许出现两种颜色的竖线。
    const laneColors = new Map<number, number>();
    const verticals = (segment: (typeof mRow.segments)[number]): number[] =>
      segment.fromLane === segment.toLane || segment.fromY === 0 || segment.join
        ? [segment.fromLane]
        : [segment.toLane];
    for (const segment of mRow.segments) {
      for (const lane of verticals(segment)) {
        const previous = laneColors.get(lane);
        expect(previous === undefined || previous === segment.colorIndex, `lane ${lane}: ${previous} then ${segment.colorIndex}`).toBe(true);
        laneColors.set(lane, segment.colorIndex);
      }
    }
    assertConnections(nodes);
  });

  it("合并的第二父那条边穿**新线**的颜色", () => {
    const rows = layoutGraph([node("M", "A", "B"), node("A"), node("B")]);
    const edges = outgoing(rows[0]!);
    expect(edges.map((edge) => [edge.toLane, edge.colorIndex, edge.join])).toEqual([
      [rows[0]!.lane, rows[0]!.colorIndex, false],
      [rows[2]!.lane, rows[2]!.colorIndex, false],
    ]);
    expect(rows[2]!.colorIndex).not.toBe(rows[0]!.colorIndex);
  });

  it("不改输入、两次调用之间不共享状态", () => {
    const nodes = Object.freeze([
      Object.freeze({ hashFull: "a", parents: Object.freeze(["b", "c"]) as unknown as string[] }),
      Object.freeze({ hashFull: "b", parents: Object.freeze([]) as unknown as string[] }),
    ]);
    const first = layoutGraph(nodes);
    layoutGraph([node("unrelated")]);
    expect(layoutGraph(nodes)).toEqual(first);
  });

  it("随机拓扑图上边保持连续，且分页前缀不变", () => {
    for (let seed = 1; seed <= 12; seed++) {
      let state = seed;
      const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
      const nodes = Array.from({ length: 40 }, (_, i) => {
        const parents = Array.from({ length: next() % 5 }, () => String(i + 1 + (next() % (44 - i))));
        return node(String(i), ...parents);
      });
      assertConnections(nodes);
      expect(layoutGraph(nodes.slice(0, 20))).toEqual(layoutGraph(nodes).slice(0, 20));
    }
  });
});

describe("edgePath", () => {
  const H = 28;
  const seg = (fromLane: number, toLane: number, fromY: 0 | 0.5, toY: 0.5 | 1, join = false) => ({
    fromLane,
    toLane,
    fromY,
    toY,
    join,
  });
  /** 一条 path 里所有「竖着走」的 x（L/Q 两端同 x 的那一段）。 */
  const verticalXs = (d: string): number[] => {
    const tokens = d.match(/[MLQ]|-?\d+(\.\d+)?/g) ?? [];
    const xs: number[] = [];
    let i = 0;
    let cx = 0;
    let cy = 0;
    while (i < tokens.length) {
      const cmd = tokens[i]!;
      if (cmd === "M" || cmd === "L") {
        const x = Number(tokens[i + 1]);
        const y = Number(tokens[i + 2]);
        if (cmd === "L" && x === cx) xs.push(x);
        cx = x;
        cy = y;
        i += 3;
      } else if (cmd === "Q") {
        const qx = Number(tokens[i + 1]);
        const qy = Number(tokens[i + 2]);
        const x = Number(tokens[i + 3]);
        const y = Number(tokens[i + 4]);
        if (qx === cx && cy === qy) xs.push(cx);
        cx = x;
        cy = y;
        i += 5;
      } else {
        i += 1;
      }
    }
    return xs;
  };

  it("同一条泳道就是一竖", () => {
    expect(edgePath(seg(1, 1, 0, 1), laneX, H)).toBe("M 22 0 L 22 28");
    expect(edgePath(seg(0, 0, 0, 0.5), laneX, H)).toBe("M 10 0 L 10 14");
  });

  it("新开一条线的拐角在节点处", () => {
    const d = edgePath(seg(0, 1, 0.5, 1, false), laneX, H);
    expect(d).toBe("M 10 14 L 18 14 Q 22 14 22 18 L 22 28");
    expect(d.match(/Q/g)).toHaveLength(1);
    expect(verticalXs(d)).toEqual([22]);
  });

  it("从右往左的新开也是镜像的同一个拐角", () => {
    expect(edgePath(seg(2, 0, 0.5, 1, false), laneX, H)).toBe("M 34 14 L 14 14 Q 10 14 10 18 L 10 28");
  });

  it("汇入的边先沿自己的泳道下来，再在行边界横过去", () => {
    // 分叉处结束的那条线：绿线在 1 号道下来，然后沿行底边左拐。
    // 它**不能**在 0 号道里往下落——那会把一截绿涂在红线（主线）上。
    const d = edgePath(seg(1, 0, 0.5, 1, true), laneX, H);
    expect(d).toBe("M 22 14 L 22 23.25 Q 22 27.25 18 27.25 L 10 27.25");
    expect(verticalXs(d)).toEqual([22]);
    expect(verticalXs(d)).not.toContain(10);
  });

  it("任何半径与间距下，汇入的边都不在目标泳道里画竖线", () => {
    for (const from of [0, 1, 2, 3]) {
      for (const to of [0, 1, 2, 3]) {
        if (from === to) continue;
        const d = edgePath(seg(from, to, 0.5, 1, true), laneX, H);
        expect(verticalXs(d), `join ${from}->${to}: ${d}`).not.toContain(laneX(to));
      }
    }
  });

  it("圆角半径会被行高夹住，不会拐过头", () => {
    expect(edgePath(seg(0, 1, 0.5, 1, false), laneX, 8)).toBe("M 10 4 L 20 4 Q 22 4 22 6 L 22 8");
    expect(edgePath(seg(1, 0, 0.5, 1, true), laneX, 8)).toBe("M 22 4 L 22 5.625 Q 22 7.25 20.375 7.25 L 10 7.25");
  });

  it("整行横穿（防御形状）在行中段拐两次", () => {
    const d = edgePath(seg(0, 2, 0, 1, false), laneX, H);
    expect(d).toBe("M 10 0 L 10 10 Q 10 14 14 14 L 30 14 Q 34 14 34 18 L 34 28");
    expect(d.match(/Q/g)).toHaveLength(2);
  });
});

describe("graphWidth", () => {
  it("按泳道数收窄/撑开，最少留一颗圆点的位置", () => {
    expect(graphWidth(1)).toBe(24);
    expect(graphWidth(3)).toBe(laneX(2) + 14);
    // 0 / 负数当一条泳道处理，别给出 0 宽的 SVG（圆点会被裁掉）。
    expect(graphWidth(0)).toBe(24);
  });
});
