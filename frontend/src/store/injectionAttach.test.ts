// 实时那一轮的上下文注入：**必须轮询**，读一次必然读到空。
//
// 实测 2.1.337 的时间线（同一份转录）：
//
//	0.483s  system/init 到达      ← 此刻读：转录里 attachment 是 0 条
//	0.574s  10 条 attachment 落盘  ← 这里才有东西
//	3.19s   第一个 stream_event    ← 模型开始吐字
//
// 第一版挂在 init 上读一次，于是每次都读到空、永久放弃，症状就是「只有刷新之后
// 才看得见」。这一组用例钉住那个时序。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore, __attachInjectionsForTest, __resetSyncState } from "./useAppStore";
import { itemsFromTranscript } from "../lib/transcript";

/** 每一次 `/api/history/injections` 请求依次返回什么（模拟「先空、后有」）。 */
let responses: Array<Array<{ turn: number; added?: unknown[] }>> = [];
let calls = 0;

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (path.startsWith("/api/history/injections")) {
        const seq = responses[calls] ?? responses[responses.length - 1] ?? [];
        calls += 1;
        return { sets: seq };
      }
      if (path.startsWith("/api/history/")) return {};
      if (path.startsWith("/api/session")) throw new Error("未安装 claude");
      if (path.startsWith("/api/sessions")) return { sessions: [] };
      return {};
    }),
  };
});

function reset() {
  responses = [];
  calls = 0;
  __resetSyncState();
  useAppStore.setState({
    activeId: "c1",
    conversations: [{ id: "c1", cwd: "/w", title: "t", messages: 1 }] as never,
    workspaces: [],
    sessions: [],
    items: {
      c1: [{ id: "u1", seq: 0, ts: Date.now(), kind: "user", text: "问题" }],
    } as never,
    error: null,
    starting: false,
  });
}

function injects() {
  return (useAppStore.getState().items.c1 ?? []).filter((i) => i.kind === "inject");
}

/** 等轮询真的得手（它内部是 50ms 一次，用 waitFor 兜住）。 */
async function waitForInject() {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (injects().length > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("等不到注入条目");
}

beforeEach(() => reset());

describe("实时注入补读", () => {
  /**
   * **这条是整组的存在理由**：init 到达那一刻转录里还没有 attachment。
   * 读一次就放弃的话，用户永远只能刷新之后才看见注入。
   */
  it("第一次读到空**不放弃**：等到注入落盘后补上（轮询）", async () => {
    const line = { row: 4, type: "skill_listing", role: "system", size: 8619 };
    // 第一次空（init 刚到的瞬间），第二次才有——正是实测的时序。
    responses = [[], [], [{ turn: 0, added: [line] }]];

    await __attachInjectionsForTest("c1");
    await waitForInject();

    expect(injects()).toHaveLength(1);
    // 至少问了两次：一次读到空、一次读到东西。
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(injects()[0]).toMatchObject({ kind: "inject", injectType: "skill_listing", row: 4 });
  });

  // 注入条目的 seq 必须接着本地流排，否则轮次刻度的稳定标识会撞。
  it("接在本地消息流末尾，seq 续上", async () => {
    responses = [[{ turn: 0, added: [{ row: 4, type: "date", role: "system", size: 64 }] }]];
    await __attachInjectionsForTest("c1");
    await waitForInject();
    const items = useAppStore.getState().items.c1 ?? [];
    expect(items.map((i) => i.kind)).toEqual(["user", "inject"]);
    expect(items[1].seq).toBe(1);
  });

  // 60% 的后续轮没有新增（CLI 复用上一轮的 shape）：那种轮什么都不画。
  it("空组不产出任何条目", async () => {
    responses = [[{ turn: 0, added: [] }, { turn: 1 }]];
    await __attachInjectionsForTest("c1");
    // 等一小会儿，确认它没有往里塞东西（轮询超时是 3s，这里只等 300ms 足够看到第一批）。
    await new Promise((r) => setTimeout(r, 300));
    expect(injects()).toHaveLength(0);
  });
});

describe("打开对话时的整份回放", () => {
  // 回放那条路径**不用轮询**：`injection_sets` 就在转录回包里。
  it("injection_sets 随回放一起插进消息流", () => {
    const items = itemsFromTranscript({
      id: "c1",
      rows: [1, 9],
      lines: [
        { type: "user", timestamp: "2026-03-01T10:00:00.000Z", message: { role: "user", content: "问" } },
        {
          type: "assistant",
          timestamp: "2026-03-01T10:00:05.000Z",
          message: {
            id: "m1",
            role: "assistant",
            content: [{ type: "text", text: "答" }],
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
      ],
      injection_sets: [{ turn: 0, added: [{ row: 2, type: "instructions", role: "user", size: 26325 }] }],
    });
    expect(items.map((i) => i.kind)).toEqual(["user", "inject", "assistant"]);
    expect(items[1]).toMatchObject({ kind: "inject", injectType: "instructions", row: 2 });
  });
});
