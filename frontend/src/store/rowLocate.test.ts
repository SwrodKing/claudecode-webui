import { describe, expect, it } from "vitest";
import { applyRows, pendingRowKeys } from "./rowLocate";
import type { Item } from "../lib/model";

function assistant(over: { id: string; rowKey?: string; row?: number }): Item {
  return { seq: 0, ts: 0, kind: "assistant", text: "回答", streaming: false, ...over } as Item;
}

describe("pendingRowKeys", () => {
  // 实时跑出来的条目：有 rowKey（uuid）但没有 row —— 正是要补的那些。
  it("只挑「知道身份、还没有行号」的", () => {
    const items = [
      assistant({ id: "a", rowKey: "u-1" }),
      assistant({ id: "b", rowKey: "u-2", row: 7 }), // 已经有行号（回放来的）
      assistant({ id: "c" }),                        // 没有身份，补不了
    ];
    expect(pendingRowKeys(items)).toEqual(["u-1"]);
  });

  it("同一个 key 只查一次", () => {
    const items = [assistant({ id: "a", rowKey: "u-1" }), assistant({ id: "b", rowKey: "u-1" })];
    expect(pendingRowKeys(items)).toEqual(["u-1"]);
  });

  it("全都有行号时什么都不查", () => {
    expect(pendingRowKeys([assistant({ id: "a", rowKey: "u-1", row: 3 })])).toEqual([]);
  });
});

describe("applyRows", () => {
  it("按 rowKey 折回行号", () => {
    const items = [
      assistant({ id: "a", rowKey: "u-1" }),
      assistant({ id: "b", rowKey: "u-2" }),
    ];
    const out = applyRows(items, { "u-1": 11, "u-2": 42 });
    expect(out.map((i) => i.row)).toEqual([11, 42]);
  });

  // **没有变化时必须返回原数组**：这条函数在一轮结束时跑，造新数组会让几百条
  // MessageRow 的 props 全变、整条消息流重渲染一遍。
  it("没有命中时返回原引用", () => {
    const items = [assistant({ id: "a", rowKey: "u-1" })];
    expect(applyRows(items, {})).toBe(items);
    expect(applyRows(items, { "u-9": 3 })).toBe(items);
  });

  it("值没变时也返回原引用", () => {
    const items = [assistant({ id: "a", rowKey: "u-1", row: 5 })];
    expect(applyRows(items, { "u-1": 5 })).toBe(items);
  });

  // 后端把同一 uuid 映射到「最后一次出现」的位置；这里只负责照单写入，
  // 不能被旧值挡住（上一轮补过一次、这一轮位置往后挪了）。
  it("行号变了就更新", () => {
    const items = [assistant({ id: "a", rowKey: "u-1", row: 5 })];
    const out = applyRows(items, { "u-1": 9 });
    expect(out).not.toBe(items);
    expect(out[0].row).toBe(9);
  });

  it("没有 rowKey 的条目不参与", () => {
    const items = [assistant({ id: "a" })];
    expect(applyRows(items, { "u-1": 3 })).toBe(items);
  });
});
