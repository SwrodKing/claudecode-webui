/**
 * 回合结束后把实时条目的**转录行号**补齐。
 *
 * 为什么需要：`Item.id` 是纯前端自增、`seq` 在合并回放时会重排，两者都不能用来
 * 定位磁盘上的位置；而「从这条回复分叉」要截断到那一行（`at_seq`）。转录回放出来的
 * 条目直接带 `row`，而**实时跑出来的条目一开始没有**——那时内容还没落盘。
 *
 * 不补的后果就是用户看到的：回答刚出来时那颗分叉按钮不出现，要刷新页面（这时走的
 * 是转录回放，`row` 就有了）才出现。
 *
 * 补法：实时帧自带 `uuid`，与转录里同一行的 `uuid` **完全一致**（实测 2.1.336），
 * 所以拿这一轮缺行号的 key 去 `/api/history/rows` 换一次就够。**不要**改成「回合结束
 * 重读整份转录再合并」：那条路要重建顺序、时间戳与用量，是这套代码里最容易出错的
 * 部分（见 `mergeReplayed` 那一堆口径），而我们只需要几个整数。
 */
import type { Item } from "../lib/model";

/** 一次定位请求最多带多少个 key（与后端 `maxLocateKeys` 一致）。 */
export const LOCATE_BATCH = 200;

/**
 * 这一批条目里还缺行号、但已经知道行身份的 key。
 *
 * 已经带 `row` 的跳过（它是回放来的，行号本来就是对的）；没有 `rowKey` 的也跳过
 * （结构化的系统提示之类，它们本来就不在转录里）。
 */
export function pendingRowKeys(items: readonly Item[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const key = it.rowKey;
    // 已经有行号的跳过（回放来的，行号本来就是对的）；没有身份的也跳过
    // （结构化的系统提示之类，它们本来就不在转录里，查也查不到）。
    if (!key || it.row !== undefined || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * 把 `{uuid: 行号}` 折回条目列表；没有任何变化时**返回原数组**。
 *
 * 返回原引用很重要：这个函数在一轮结束时跑，而它一旦造出新数组就会让整条消息流
 * 重渲染一遍（几百条 `MessageRow` 的 props 全都变）。没有命中、或者命中但值没变时
 * 原样返回，React 的 memo 就一次都不会失效。
 */
export function applyRows(items: Item[], rows: Record<string, number>): Item[] {
  const keys = Object.keys(rows);
  if (keys.length === 0) return items;
  let changed = false;
  const next = items.map((it) => {
    const key = it.rowKey;
    if (!key) return it;
    const row = rows[key];
    if (row === undefined || row === it.row) return it;
    changed = true;
    return { ...it, row };
  });
  return changed ? next : items;
}
