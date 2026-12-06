// 提交图泳道布局：把一页按拓扑序排好的提交算成「每行的泳道 + 线段 + 颜色」。
//
// 移植自 dsh-better-sidebar 的 `src/client/changes/graph-layout.ts`（MIT，见
// THIRD_PARTY_NOTICES.md），算法与几何不变，只换了类型写法与注释口径。界面只负责
// 把线段画成 SVG；配色在 styles.css 的 `--c-lane-*` 里，按 `colorIndex % 5` 取。
//
// 三条不变量，改动前先读：
// 1. **子提交一定排在父提交之前**（`git log --topo-order`）。布局只往下扫一遍、
//    不回头看，顺序错了整张图就无解。
// 2. **父提交暂时不在这一页里，也要继续占着泳道**。翻页是往后面追加，前缀每一行
//    的坐标必须逐字节不变；按「父提交已加载」裁掉悬空线段的话，下一页一合并，
//    整张图会重排成另一张，用户眼前已有的线会跳。
// 3. **从提交新开一条线，那段边穿新线的颜色；汇入一条已被占用的线，那段边穿
//    自己的颜色**。反过来会把分叉处的一小截画成主线颜色（「红线上一段绿」）。

/** 布局的输入：只认 id 与父提交，不依赖 commit 的其它字段。 */
export interface GraphNode {
  readonly hashFull: string;
  readonly parents: readonly string[];
}

/** 角半径：拐弯是四分之一圆，不是斜线。 */
const CORNER_RADIUS = 4;

/**
 * 描边线宽的一半（SVG 里画 1.5）。
 *
 * 「汇入」那条边沿**行底边**横着走完最后一小段，而画在盒子外面的部分会被下一行的
 * 背景盖掉（兄弟节点按顺序绘制，`overflow: visible` 赢不了）。把横线中心上抬半条
 * 线宽，整条线才落在本行内，下沿又刚好压在行边界上，与下一行的竖线对接。
 */
const STROKE_INSET = 0.75;

/** 坐标：横向是泳道序号，纵向是「这一行的 0 / 0.5 / 1」。 */
export interface GraphSegment {
  readonly fromLane: number;
  readonly toLane: number;
  readonly fromY: 0 | 0.5;
  readonly toY: 0.5 | 1;
  readonly colorIndex: number;
  /** 这条边是「汇入一条别的子提交已经占住的线」（一条分支在分叉点结束）。
   *  它穿**本行节点**的颜色——即正在结束的那条线的颜色。 */
  readonly join: boolean;
  /** 这条边通向的祖先；可能还没被加载。 */
  readonly targetHash: string;
}

export interface GraphLayoutRow {
  readonly hashFull: string;
  readonly lane: number;
  readonly colorIndex: number;
  /** 这一行需要多宽（含穿过去别的线）；不是整张图的宽度。 */
  readonly laneCount: number;
  readonly segments: readonly GraphSegment[];
}

interface Reservation {
  hash: string;
  lane: number;
  colorIndex: number;
}

/** 泳道调色板的槽位数（配色见 styles.css 的 `--c-lane-0..4`）。 */
export const LANE_COLORS = 5;

/** 第 n 条泳道的横向中心（像素）。 */
export function laneX(lane: number): number {
  return 10 + lane * 12;
}

/** 一列要画出 `laneCount` 条泳道时的宽度（像素，给 SVG 的 width）。 */
export function graphWidth(laneCount: number): number {
  return Math.max(24, laneX(Math.max(1, laneCount) - 1) + 14);
}

/**
 * 布局一个「子在前、父在后、互不重复」的提交前缀。
 *
 * 节点中心在 (lane, 0.5)：先画线段再画圆点。交叉不是汇合——只有端点落在某个提交
 * 中心才算「连到了那个提交」。
 *
 * 第一父优先继承当前泳道与颜色；其它新分支与互不相连的 tip 依次取新的颜色槽。
 * 空出来的泳道可以复用，但**活着的泳道永远不挪位**：否则翻页或刷新时一条分支会
 * 突然换道，看起来像连到了另一个提交。
 *
 * 代价是 O(前沿宽度 + 边数)，工作空间 O(前沿宽度)，不含输出。
 */
export function layoutGraph(nodes: readonly GraphNode[]): GraphLayoutRow[] {
  const lanes: (Reservation | undefined)[] = [];
  const targets = new Map<string, Reservation>();
  const rows: GraphLayoutRow[] = [];
  let nextColor = 0;

  for (const node of nodes) {
    // 每行只从前沿左端扫一次，八爪鱼合并也一样。
    let freeCursor = 0;
    /** 下一个空泳道，**永远不返回本行节点所在的那条**：节点占过的那条看起来空了，
     *  但这一行还要在上面画它自己的出边与圆点，交给一条新线就会出现「别人的颜色
     *  画在本行的线上」。`-1` 表示不排除（节点还没选道）。 */
    const freeLane = (exclude: number) => {
      while (lanes[freeCursor] !== undefined || freeCursor === exclude) freeCursor++;
      return freeCursor++;
    };
    const incoming = targets.get(node.hashFull);
    const lane = incoming?.lane ?? freeLane(-1);
    const colorIndex = incoming?.colorIndex ?? nextColor++;
    const segments: GraphSegment[] = [];
    let laneCount = Math.max(lanes.length, lane + 1);

    for (const reservation of lanes) {
      if (!reservation) continue;
      segments.push({
        fromLane: reservation.lane,
        toLane: reservation.lane,
        fromY: 0,
        toY: reservation === incoming ? 0.5 : 1,
        colorIndex: reservation.colorIndex,
        join: false,
        targetHash: reservation.hash,
      });
    }
    if (incoming) {
      targets.delete(node.hashFull);
      lanes[lane] = undefined;
    }

    const parents = new Set(node.parents);
    let firstParent = true;
    for (const hash of parents) {
      let reservation = targets.get(hash);
      const opening = reservation === undefined;
      if (!reservation) {
        // 节点刚让开的那条道可以给第一父，但不能给别的父：同一行的圆点还压在上面。
        const parentLane = firstParent ? lane : freeLane(lane);
        reservation = {
          hash,
          lane: parentLane,
          colorIndex: firstParent ? colorIndex : nextColor++,
        };
        lanes[parentLane] = reservation;
        targets.set(hash, reservation);
      }
      segments.push({
        fromLane: lane,
        toLane: reservation.lane,
        fromY: 0.5,
        toY: 1,
        // 新开一条线穿新线的颜色；汇入一条已被占用的线，是「本行这条线的尾巴」，
        // 一路穿本行的颜色直到分叉点。
        colorIndex: opening ? reservation.colorIndex : colorIndex,
        join: !opening,
        targetHash: hash,
      });
      laneCount = Math.max(laneCount, reservation.lane + 1);
      firstParent = false;
    }

    rows.push({ hashFull: node.hashFull, lane, colorIndex, laneCount, segments });
    while (lanes.length && lanes[lanes.length - 1] === undefined) lanes.pop();
  }
  return rows;
}

/**
 * 一条线段的 SVG path：直角拐弯 + **一个**圆角，永远不是斜线。
 *
 * 拐点落在哪里决定了「一条线只有一个颜色」：
 * - 新开一条线（合并的第二父）从节点横着出去、再拐进自己的新泳道；
 * - 汇入一条线（分支在分叉点结束）必须先沿**自己的**泳道走完，再在行边界上横过去。
 *   先拐进目标泳道再往下落，会把正在结束的那条线的颜色涂到目标线上。
 */
export function edgePath(
  segment: Pick<GraphSegment, "fromLane" | "toLane" | "fromY" | "toY" | "join">,
  lanePos: (lane: number) => number,
  rowHeight: number,
): string {
  const x1 = lanePos(segment.fromLane);
  const x2 = lanePos(segment.toLane);
  const y1 = segment.fromY * rowHeight;
  const y2 = segment.toY * rowHeight;
  if (x1 === x2 || y1 === y2) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const dx = Math.sign(x2 - x1);
  const dy = Math.sign(y2 - y1);
  const r = Math.min(CORNER_RADIUS, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2);
  if (segment.join || segment.toY === 0.5) {
    // 汇入：沿自己的泳道下来，贴着行边界横过去（见 STROKE_INSET）。
    const yb = y2 - STROKE_INSET;
    const rj = Math.min(r, Math.abs(yb - y1) / 2);
    return `M ${x1} ${y1} L ${x1} ${yb - dy * rj} Q ${x1} ${yb} ${x1 + dx * rj} ${yb} L ${x2} ${yb}`;
  }
  if (segment.fromY === 0.5) {
    // 新开：从圆点横出去，再拐进新泳道。
    return `M ${x1} ${y1} L ${x2 - dx * r} ${y1} Q ${x2} ${y1} ${x2} ${y1 + dy * r} L ${x2} ${y2}`;
  }
  // 整行横穿（当前布局不会生成，防御性形状）：在行中段拐两次。
  const ym = (y1 + y2) / 2;
  return (
    `M ${x1} ${y1} L ${x1} ${ym - dy * r} Q ${x1} ${ym} ${x1 + dx * r} ${ym} ` +
    `L ${x2 - dx * r} ${ym} Q ${x2} ${ym} ${x2} ${ym + dy * r} L ${x2} ${y2}`
  );
}
