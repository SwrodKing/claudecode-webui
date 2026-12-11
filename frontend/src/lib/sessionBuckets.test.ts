// `lib/sessionBuckets` 的直测。
//
// 这三件（moveKey / dropKey / purgeSessionBuckets）都是「漏一个不会报错」的那类：
// `purgeSession` 少清一个桶只会让内存慢慢涨，或者让同一 id 被重建（分叉 / 恢复）时
// 带着上一条对话的幽灵状态——两者都不会在测试里抛异常，只会让用户看到「删掉的对话
// 又冒出来一条」或者「新对话里挂着旧审批」。
import { describe, expect, it } from "vitest";
import {
  SESSION_BUCKET_KEYS,
  purgeSessionBuckets,
  type SessionBuckets,
} from "./sessionBuckets";
import { dropKey, moveKey } from "./sessionBuckets";

/** 造一份每个桶里都有 `sid` 也有别人（`other`）的 state。 */
function bucketsWith(sid: string, value: unknown = 1): SessionBuckets {
  const one = () => ({ [sid]: value, other: value });
  return {
    items: one(),
    subagentItems: one(),
    subagentTokens: one(),
    perms: one(),
    attention: one(),
    states: one(),
    inits: one(),
    conns: one(),
    usage: one(),
    doneIds: one(),
    modes: one(),
    queued: one(),
    liveTasks: one(),
    blocked: one(),
    historyPages: one(),
  };
}

describe("purgeSessionBuckets", () => {
  // 这条用例的**真正断言是类型**：新加一个 per-session 状态时，`SessionBuckets`
  // 会逼着加进类型；这行长度断言再逼着加进 `SESSION_BUCKET_KEYS`。
  it("清掉目标会话的每一个桶，别人的一个都不动", () => {
    const state = bucketsWith("c1");
    purgeSessionBuckets(state, "c1");
    for (const key of SESSION_BUCKET_KEYS) {
      expect(state[key]).not.toHaveProperty("c1");
      expect(state[key]).toHaveProperty("other");
    }
  });

  // 漏一个桶不会报错，只会让内存慢慢涨——所以逐个数一遍，而不是抽样。
  it("桶清单覆盖 15 个按会话 id 存的状态", () => {
    expect(SESSION_BUCKET_KEYS).toHaveLength(15);
    expect(new Set(SESSION_BUCKET_KEYS).size).toBe(15);
  });

  // 清单必须与 `SessionBuckets` 的字段完全一致：少一项就等于那个桶永远不清。
  it("桶清单与 SessionBuckets 的字段一一对应", () => {
    const state = bucketsWith("c1");
    expect([...SESSION_BUCKET_KEYS].sort()).toEqual(Object.keys(state).sort());
  });

  it("就地改传入的对象（调用方在 set 里已经浅拷过一份）", () => {
    const state = bucketsWith("c1");
    const same = purgeSessionBuckets(state, "c1");
    expect(same).toBeUndefined();
    expect(state.items).not.toHaveProperty("c1");
  });

  it("清一个不存在的会话是 no-op", () => {
    const state = bucketsWith("c1");
    purgeSessionBuckets(state, "没有这条");
    expect(state.items.other).toBe(1);
    expect(state.items.c1).toBe(1);
  });

  // 空 state（新页面还没连上任何对话）也要能安全清。
  it("空桶不炸", () => {
    const empty = Object.fromEntries(SESSION_BUCKET_KEYS.map((k) => [k, {}])) as unknown as SessionBuckets;
    expect(() => purgeSessionBuckets(empty, "c1")).not.toThrow();
  });
});

describe("moveKey", () => {
  it("/clear 换 id 时把值搬过去", () => {
    expect(moveKey({ old: "v", other: "x" }, "old", "new")).toEqual({ new: "v", other: "x" });
  });

  // 新 id 上已经有内容（另一台设备先迁过 / 用户重开过那条对话）时，**以它为准**：
  // 覆盖等于把对方正在用的那份整个抹掉。
  it("目标已有值时以目标为准，不覆盖", () => {
    expect(moveKey({ old: "旧", new: "新" }, "old", "new")).toEqual({ new: "新" });
  });

  it("from === to 时原样返回（同一个引用，不触发重渲染）", () => {
    const map = { a: 1 };
    expect(moveKey(map, "a", "a")).toBe(map);
  });

  it("from 不存在时原样返回", () => {
    const map = { a: 1 };
    expect(moveKey(map, "missing", "b")).toBe(map);
  });

  // 返回新对象、不改入参：调用方在 `set((s) => ({ states: moveKey(s.states, …) }))` 里
  // 依赖它，就地改会让 zustand 认为没有变化。
  it("不修改入参", () => {
    const map = { old: "v" };
    moveKey(map, "old", "new");
    expect(map).toEqual({ old: "v" });
  });
});

describe("dropKey", () => {
  it("删掉一个键、其余不动", () => {
    expect(dropKey({ old: "v", other: "x" }, "old")).toEqual({ other: "x" });
  });

  it("键不存在时原样返回（同一个引用）", () => {
    const map = { a: 1 };
    expect(dropKey(map, "missing")).toBe(map);
  });

  it("不修改入参", () => {
    const map = { old: "v" };
    dropKey(map, "old");
    expect(map).toEqual({ old: "v" });
  });
});
