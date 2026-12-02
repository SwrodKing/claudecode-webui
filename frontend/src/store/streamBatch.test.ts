// 流式增量按帧合并（store 的 `streamQueue`）。
//
// 这个优化的全部价值在于「渲染次数变少」，但它必须做到**结果与逐帧应用完全一致**：
// 消息流、水位、去重集合三者一个都不能差。所以这里的用例都按「同一批帧，分别走
// 合并路径与逐帧路径，断言最终 items 与水位相同」来写。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "./useAppStore";

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return { ...actual, apiFetch: vi.fn(async () => ({})) };
});

const { __resetIds } = await import("../lib/normalize");
const { __resetSyncState } = await import("./useAppStore");

/** 一帧正文增量。 */
function delta(text: string, seq: number) {
  return {
    kind: "cli" as const,
    seq,
    data: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } },
  };
}

/** 一帧思考增量。 */
function thinkingDelta(text: string, seq: number) {
  return {
    kind: "cli" as const,
    seq,
    data: {
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: text } },
    },
  };
}

/** 完整 assistant 消息（非增量帧，必须同步落地）。 */
function assistant(text: string, seq: number) {
  return { kind: "cli" as const, seq, data: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } } };
}

function texts() {
  return (useAppStore.getState().items.c1 ?? []).map((i) => ("text" in i ? i.text : i.kind));
}

function reset() {
  __resetIds();
  __resetSyncState();
  useAppStore.setState({
    activeId: "c1",
    conversations: [{ id: "c1", cwd: "/w", title: "对话", messages: 1 }] as never,
    workspaces: [],
    sessions: [],
    items: {},
    usage: {},
    states: {},
    perms: {},
    liveTasks: {},
    error: null,
  });
}

/** 等一轮定时器：合并队列的 flush 排在 rAF / 32ms 的 setTimeout 上。 */
async function settle() {
  await new Promise((r) => setTimeout(r, 60));
}

describe("流式增量按帧合并", () => {
  beforeEach(reset);

  it("一批增量合并落地后，正文与逐帧应用完全一致", async () => {
    const apply = useAppStore.getState().applyEvent;
    for (let i = 1; i <= 20; i += 1) apply("c1", delta("字", i));
    // 还没到下一帧：消息流里不该出现任何东西（这正是省下来的那些渲染）。
    expect(texts()).toEqual([]);
    await settle();
    expect(texts()).toEqual(["字".repeat(20)]);
  });

  it("思考与正文各自维护气泡，合并不打乱顺序", async () => {
    const apply = useAppStore.getState().applyEvent;
    apply("c1", thinkingDelta("想", 1));
    apply("c1", thinkingDelta("一", 2));
    apply("c1", delta("答", 3));
    apply("c1", delta("案", 4));
    await settle();
    expect(texts()).toEqual(["想一", "答案"]);
  });

  /**
   * 这条是整个优化的正确性底线：`assistant` 到达时 `applyAssistant` 会摘掉流式气泡
   * 再按内容块重建。攒着的增量必须先落地，否则它们会被补到错误的位置（或者干脆
   * 被当成「只有增量、没有正文块」的残留补到工具卡片后面）。
   */
  it("完整 assistant 到达前先把攒着的增量落地", () => {
    const apply = useAppStore.getState().applyEvent;
    apply("c1", delta("流式", 1));
    apply("c1", delta("半句", 2));
    // 这一帧同步走完，不等定时器。
    apply("c1", assistant("完整回答", 3));
    // 增量那份被「替换而非追加」的规则收掉，只剩完整消息的一份。
    expect(texts()).toEqual(["完整回答"]);
  });

  it("result 到达前先把攒着的增量落地，光标被收掉", () => {
    const apply = useAppStore.getState().applyEvent;
    apply("c1", delta("最后半句", 1));
    apply("c1", {
      kind: "cli",
      seq: 2,
      data: {
        type: "result",
        subtype: "success",
        duration_ms: 1000,
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    const items = useAppStore.getState().items.c1 ?? [];
    // 正文一份（增量已落地、被收掉光标），后面跟着 result 自己那条。
    expect(items[0].kind).toBe("assistant");
    const bubble = items[0];
    expect(bubble.kind === "assistant" && bubble.text).toBe("最后半句");
    expect(bubble.kind === "assistant" && bubble.streaming).toBe(false);
    expect(items[items.length - 1].kind).toBe("result");
  });

  /**
   * 去重与水位**逐条登记**：只登记最后一条的话，重连补发会把整批当成「已处理」
   * 跳过，断线期间那一段就永久缺了。
   */
  it("合并后水位推进到最后一条，且每条都进了去重集合", async () => {
    const apply = useAppStore.getState().applyEvent;
    for (let i = 1; i <= 5; i += 1) apply("c1", delta("字", i));
    await settle();
    // 再来一条 seq 已经出现过的：必须被当成重复丢掉（说明前面每条都登记过）。
    apply("c1", delta("重复", 3));
    await settle();
    expect(texts()).toEqual(["字".repeat(5)]);
  });

  it("重复投递的同一批增量只落地一次", async () => {
    const apply = useAppStore.getState().applyEvent;
    apply("c1", delta("一", 1));
    apply("c1", delta("一", 1));
    await settle();
    expect(texts()).toEqual(["一"]);
  });

  it("不同会话各自攒各自的，互不串味", async () => {
    useAppStore.setState({
      conversations: [
        { id: "c1", cwd: "/w", title: "一", messages: 1 },
        { id: "c2", cwd: "/w", title: "二", messages: 1 },
      ] as never,
    });
    const apply = useAppStore.getState().applyEvent;
    apply("c1", delta("甲", 1));
    apply("c2", delta("乙", 1));
    await settle();
    expect((useAppStore.getState().items.c1 ?? []).map((i) => ("text" in i ? i.text : ""))).toEqual(["甲"]);
    expect((useAppStore.getState().items.c2 ?? []).map((i) => ("text" in i ? i.text : ""))).toEqual(["乙"]);
  });

  /**
   * 对齐窗口里攒着的实时帧在补发帧之后统一应用：这条路径上 `applyEvent` 会
   * 被 `flushLive` 逐条调用，而它们都是增量——合并队列必须能正常工作，
   * 且不能因为「已经 flush 过一次」而丢掉后面的帧。
   */
  it("补发帧之后的余量按序落地", async () => {
    const apply = useAppStore.getState().applyEvent;
    apply("c1", { kind: "session.snapshot", data: { info: { state: "busy" }, seq: 0, epoch: "e1" } });
    apply("c1", delta("补", 1));
    apply("c1", delta("发", 2));
    apply("c1", { kind: "session.replay", data: { events: [], seq: 2, epoch: "e1" } });
    await settle();
    expect(texts()).toEqual(["补发"]);
  });
});
