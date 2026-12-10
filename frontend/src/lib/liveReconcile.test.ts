// 陈旧「在跑」状态的收口判据（纯函数）。
//
// 守的是用户报的那个症状：手机锁屏 / 切屏之后，那一条对话在别的设备上跑完了、
// 甚至被归档删除，而本机 `states[sid]` 一直停在 `busy`——计时器走了十几分钟，
// 没有任何路径会去核对。
import { describe, expect, it } from "vitest";
import { activeConversationFate, isRunningState, reconcileLiveStates } from "./liveReconcile";
import type { ConversationInfo } from "../transport/types";

function conv(id: string, extra: Partial<ConversationInfo> = {}): ConversationInfo {
  return {
    id,
    cwd: "/w",
    title: id,
    created_at: "2026-01-01T00:00:00Z",
    last_active: "2026-01-01T00:00:00Z",
    messages: 1,
    archived: false,
    live: false,
    ...extra,
  };
}

describe("reconcileLiveStates", () => {
  it("本地在跑、后端没有这条会话：判 closed 并标记 gone", () => {
    const fixes = reconcileLiveStates({
      states: { c1: "busy" },
      live: [],
    });
    expect(fixes).toEqual([{ id: "c1", state: "closed", gone: true }]);
  });

  it("后端说它已经不是 running：跟后端走，但不做「进程没了」的收尾", () => {
    const fixes = reconcileLiveStates({
      states: { c1: "busy" },
      live: [{ id: "c1", state: "ready" }],
    });
    expect(fixes).toEqual([{ id: "c1", state: "ready", gone: false }]);
  });

  it("后端也还在跑：什么都不改", () => {
    expect(
      reconcileLiveStates({
        states: { c1: "busy" },
        live: [{ id: "c1", state: "busy" }],
      }),
    ).toEqual([]);
  });

  it("本地不是 running 的一律不碰（ready / idle / closed）", () => {
    expect(
      reconcileLiveStates({
        states: { c1: "ready", c2: "closed", c3: "idle", c4: undefined },
        live: [],
      }),
    ).toEqual([]);
  });

  // 刚发出一条消息时最危险的窗口：`POST /api/session` 已经回了，进程可能还没登记进
  // manager 的列表；这时按「不在列表里」判就是「刚发消息就被判成进程没了」。
  it("WS 已连上 / 正在起进程的那些不参与判定", () => {
    expect(
      reconcileLiveStates({
        states: { c1: "busy", c2: "starting" },
        live: [],
        connected: ["c1"],
        pending: ["c2"],
      }),
    ).toEqual([]);
  });

  it("starting 也算 running（进程在起、这一轮还没开跑）", () => {
    expect(isRunningState("starting")).toBe(true);
    expect(isRunningState("ready")).toBe(false);
  });
});

describe("activeConversationFate", () => {
  it("服务端回包里没了 → 判定为在别处删除", () => {
    expect(
      activeConversationFate({ activeId: "c1", known: true, after: [conv("c2")] }),
    ).toEqual({ kind: "deleted", id: "c1" });
  });

  it("变成归档 → 判定为在别处归档", () => {
    expect(
      activeConversationFate({ activeId: "c1", known: true, after: [conv("c1", { archived: true })] }),
    ).toEqual({ kind: "archived", id: "c1" });
  });

  it("还在、没归档 → 什么都不做", () => {
    expect(activeConversationFate({ activeId: "c1", known: true, after: [conv("c1")] })).toBeNull();
  });

  // 首屏时列表还是空的，activeId 来自 localStorage：按「不在列表里」判会把用户
  // 每一次刷新都踢回新对话页。
  it("服务端从没列出过它（刚新建 / 首屏）→ 不动", () => {
    expect(activeConversationFate({ activeId: "c9", known: false, after: [] })).toBeNull();
  });

  // 历史记录页里打开的墓碑对话本来就不在侧栏这份列表里。
  it("墓碑对话（keep 里）不在列表里是正常的", () => {
    expect(
      activeConversationFate({ activeId: "old", known: true, after: [], keep: ["old"] }),
    ).toBeNull();
  });

  it("没有打开的对话时什么都不做", () => {
    expect(activeConversationFate({ activeId: null, known: true, after: [] })).toBeNull();
  });
});
