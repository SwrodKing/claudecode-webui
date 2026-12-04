// `applyEvent` 里的**顺序约束**：这四条不是「某个 case 做什么」，而是「几件事的
// 先后不能换」。原文都写在实现的注释里（「必须放在 X 之后」「先 flush 再应用」），
// 但注释拦不住一次重构——而这四条里任何一条反了，症状都不是抛异常，而是：
//
//   · 子代理跑着的时候计时行误报「上游 Ns 没有响应」
//   · 同一段正文出现两遍、或者被补到错误的位置
//   · 断线期间跑完的那一轮，result 抢在它对应的正文前面落地
//
// 这个文件只做一件事：把「换顺序就红」钉住。它同时也是 `applyEvent` 未来如果要按
// 事件类型拆文件时的护栏——拆开之后没有任何一处能看见全貌，只有这里的断言能。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transcriptCalls: string[] = [];
vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (path.startsWith("/api/history/transcript")) {
        transcriptCalls.push(path);
        return { id: "c1", cwd: "/w", lines: [] };
      }
      if (path.startsWith("/api/sessions")) return { sessions: [] };
      return {};
    }),
  };
});

const { __resetIds } = await import("../lib/normalize");
const { __resetSyncState } = await import("./useAppStore");
const { useAppStore } = await import("./useAppStore");
const { localWork } = await import("./liveState");
const { hasLocalWork } = await import("../lib/localWork");

function delta(text: string, seq: number) {
  return {
    kind: "cli" as const,
    seq,
    data: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } },
  };
}

function assistant(text: string, seq: number) {
  return { kind: "cli" as const, seq, data: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } } };
}

function result(seq: number) {
  return {
    kind: "cli" as const,
    seq,
    data: {
      type: "result",
      subtype: "success",
      duration_ms: 1000,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  };
}

/** 消息流投影：有正文的取正文，其余（result / error 之类）取 kind 作占位。 */
function texts() {
  return (useAppStore.getState().items.c1 ?? []).map((i) => ("text" in i && i.text ? i.text : i.kind));
}

function reset() {
  transcriptCalls.length = 0;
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
    inits: {},
    modes: {},
    perms: {},
    liveTasks: {},
    error: null,
  });
}

/** 等一轮定时器：合并队列的 flush 排在 rAF / 32ms 的 setTimeout 上。 */
async function settle() {
  await new Promise((r) => setTimeout(r, 60));
}

describe("顺序约束一：子代理分流必须在 localWorkFrom 之前", () => {
  beforeEach(reset);

  // 子代理的正文也是 `assistant` 帧，而 `localWorkFrom` 把 assistant 当成「上游出声了、
  // 压缩早已结束」。**这两步换个位置**，子代理一说话就会把主会话的压缩态清掉，
  // 计时行在压缩途中退回「上游 Ns 没有响应」——实测误报过。
  //
  // 与 `localWork.test` 那条的区别：这里走的是**带 seq 的实时帧**（去重、水位、
  // 缓冲都可能介入），而不是最小化的裸帧。
  it("压缩中收到子代理的 assistant 帧，压缩态仍留着", () => {
    useAppStore.getState().applyEvent("c1", {
      kind: "cli",
      seq: 1,
      data: { type: "system", subtype: "status", status: "compacting", compact_output_chars: 1200 },
    } as never);
    expect(localWork("c1").compacting).toBe(true);

    useAppStore.getState().applyEvent("c1", {
      kind: "cli",
      seq: 2,
      data: {
        type: "assistant",
        parent_tool_use_id: "tu1",
        agent_id: "ag1",
        message: { content: [{ type: "text", text: "子代理说的话" }] },
      },
    } as never);

    expect(localWork("c1")).toMatchObject({ compacting: true, compactChars: 1200 });
    expect(hasLocalWork(localWork("c1"))).toBe(true);
    // 子代理的正文不能进主消息流（分流生效的另一半）。
    expect(texts()).not.toContain("子代理说的话");
  });

  // 反过来：主链自己的 assistant 帧**必须**清掉压缩态，否则「正在压缩上下文」
  // 会一直挂在计时行上，直到下一次手动操作。
  it("主链的 assistant 帧照常清掉压缩态", () => {
    useAppStore.getState().applyEvent("c1", {
      kind: "cli",
      seq: 1,
      data: { type: "system", subtype: "status", status: "compacting" },
    } as never);
    useAppStore.getState().applyEvent("c1", assistant("真回答", 2));
    expect(localWork("c1").compacting).toBe(false);
  });
});

describe("顺序约束二：非增量帧到达前必须先 flush 攒着的增量", () => {
  beforeEach(reset);
  afterEach(() => vi.useRealTimers());

  // `applyAssistant` 会「摘掉所有流式气泡、再按内容块重建」（AGENTS 的「替换而非
  // 追加」）。所以这一条**不能**靠「两条都在」来判断顺序——正确顺序的结果是增量先
  // 长成气泡、随后被完整消息替换掉，最后只剩一份。
  //
  // 顺序反了（增量排在 assistant 之后落地）的症状是：完整回答在前，half-句的流式
  // 正文挂在**它后面**又多出一条。所以断言落在「只有一份、且是完整那条」上。
  //
  // 但这条本身**不足以**证明顺序：增量一条都不落地同样是「只有一份完整回答」。
  // 真正的证据是下一条（result 前 flush）：那时候增量必须还在，能读出正文与
  // `streaming: false`。两条合起来才钉住「先 flush、再应用」。
  it("assistant 到达前攒着的增量先落地（落地后被替换成完整那条）", async () => {
    useAppStore.getState().applyEvent("c1", delta("第一段", 1));
    useAppStore.getState().applyEvent("c1", delta("第二段", 2));
    // 增量攒在队列里，此刻消息流还是空的。
    expect(texts()).toEqual([]);

    useAppStore.getState().applyEvent("c1", assistant("完整回答", 3));
    // 只剩完整那条：增量若排在它之后落地，这里会是 ["完整回答", "第一段第二段"]。
    expect(texts()).toEqual(["完整回答"]);
  });

  // result 到达时要立刻 `settleStreaming` 收掉光标。增量排在它后面落地的话，
  // 光标会在本轮结束之后又亮起来。
  it("result 到达前攒着的增量先落地，光标被收掉", async () => {
    useAppStore.getState().applyEvent("c1", delta("写到一半", 1));
    useAppStore.getState().applyEvent("c1", result(2));
    const items = useAppStore.getState().items.c1 ?? [];
    const streaming = items.filter((i) => i.kind === "assistant" && i.streaming === true);
    expect(streaming).toHaveLength(0);
    expect(texts()).toContain("result");
  });

  // **这一条才是「先 flush 再应用」的直接证据**：上面几条都没等定时器，光靠
  // 「只有一份完整回答」判不出增量到底有没有先落地——`scheduleStreamFlush` 的
  // rAF / 32ms 兜底会稍后把它补上，最终结果看起来一样。
  //
  // 手法：先让一条增量进队列（此时它一条都没落地），再用**一条 `error` 帧**作
  // 非增量帧。`error` 自己也会往消息流里追加一条，所以：
  //   · 顺序正确 → ["增量正文", "error"]
  //   · 顺序反了 → ["error", "增量正文"]（增量被兜底定时器推到后面去了）
  // 与 assistant 不同，`error` **不会替换**流式气泡，两种顺序留下的痕迹不同。
  it("非增量帧到达时同步 flush：增量排在它自己那条之前", () => {
    useAppStore.getState().applyEvent("c1", delta("攒着的正文", 1));
    expect(texts()).toEqual([]);
    useAppStore.getState().applyEvent("c1", { kind: "error", data: { message: "炸了" } } as never);
    expect(texts()).toEqual(["攒着的正文", "炸了"]);
  });

  // 攒着的增量本身也必须按产生顺序拼进**同一条**气泡（增量是追加，不是新起一条）。
  it("一批增量按产生顺序落进同一条气泡", async () => {
    useAppStore.getState().applyEvent("c1", delta("一", 1));
    useAppStore.getState().applyEvent("c1", delta("二", 2));
    useAppStore.getState().applyEvent("c1", delta("三", 3));
    // 用一条非增量帧触发 flush，让增量落地（否则它们还排在下一帧的 rAF 上）。
    await settle();
    const streaming = (useAppStore.getState().items.c1 ?? []).filter((i) => i.kind === "assistant");
    expect(streaming).toHaveLength(1);
    expect("text" in streaming[0] ? streaming[0].text : "").toBe("一二三");
  });
});

describe("顺序约束三：对齐窗口里的实时帧必须等补发帧", () => {
  beforeEach(reset);
  afterEach(() => vi.useRealTimers());

  // 窗口内先落地会打乱顺序：`items` 按**到达顺序**排（不是 seq），后面补发的更早
  // 内容只能追加到尾部，开场白跑到结论后面去了。
  it("窗口里到达的实时帧先压着，补发帧到了再一起按序落地", () => {
    // 水位对齐到 3。
    useAppStore.getState().applyEvent("c1", {
      kind: "session.snapshot",
      data: { info: { state: "busy" }, seq: 3, epoch: "e1" },
    });
    // 出现缺口（5 > 3）→ 发 sync，进入对齐窗口。
    useAppStore.getState().applyEvent("c1", {
      kind: "session.snapshot",
      data: { info: { state: "busy" }, seq: 5, epoch: "e1" },
    });
    // 窗口里到达一条更晚的实时帧：不能立刻落地。
    useAppStore.getState().applyEvent("c1", assistant("窗口里的结论", 6));
    expect(texts()).toEqual([]);

    // 补发帧带回缺口那段（4、5）。
    useAppStore.getState().applyEvent("c1", {
      kind: "session.replay",
      data: {
        events: [assistant("缺口的开场白", 4), assistant("缺口的过渡", 5), assistant("窗口里的结论", 6)],
      },
    });

    const got = texts();
    expect(got).toEqual(["缺口的开场白", "缺口的过渡", "窗口里的结论"]);
    // 正是这条「按 seq 排」：6 已经在窗口里压过一份，补发帧里又出现一次，只能有一条。
    expect(got.filter((t) => t === "窗口里的结论")).toHaveLength(1);
  });

  // 最坏顺序：窗口里到达的是 **result**，补发帧里带着它对应的正文。
  // result 先落地会让那一轮的用量与耗时挂在错误的位置上。
  it("窗口里到达的是 result 时也要等补发帧", () => {
    useAppStore.getState().applyEvent("c1", {
      kind: "session.snapshot",
      data: { info: { state: "busy" }, seq: 3, epoch: "e1" },
    });
    useAppStore.getState().applyEvent("c1", {
      kind: "session.snapshot",
      data: { info: { state: "busy" }, seq: 5, epoch: "e1" },
    });
    useAppStore.getState().applyEvent("c1", result(7));
    expect(texts()).toEqual([]);

    useAppStore.getState().applyEvent("c1", {
      kind: "session.replay",
      data: { events: [assistant("正文", 4), { ...result(7), kind: "cli", seq: 7 }] },
    });

    // result 是 `kind: "result"` 的 item（没有正文），要按 kind 判而不是按 text。
    const kinds = (useAppStore.getState().items.c1 ?? []).map((i) => i.kind);
    expect(kinds).toEqual(["assistant", "result"]);
    expect(texts()[0]).toBe("正文");
  });
});

describe("顺序约束四：去重必须在水位之前、noteFrame 必须在 switch 之前", () => {
  beforeEach(reset);

  // 同一条事件既在补发帧里、又在实时广播里：只应用一次。
  // `markApplied` 与 `eventSeq` 谁先谁后不影响结果，但**必须在 switch 之前**——
  // 挪到 switch 里面的话，任何一个提前 `return` 的分支都会跳过水位推进。
  it("重复序号只落地一次", async () => {
    useAppStore.getState().applyEvent("c1", assistant("一次", 1));
    useAppStore.getState().applyEvent("c1", assistant("一次", 1));
    expect(texts()).toEqual(["一次"]);
  });

  // `noteFrame` 在 switch 之前，所以**任何**一条会话帧都算「上游出声了」。
  // 放到某个 case 里面的话，「只发审批 / 只发状态」的帧就不会刷新沉默计时，
  // 用户会看到一条越来越久远的「上游没响应」。
  it("审批帧也算上游出声（沉默计时跟着刷新）", async () => {
    const { lastSound } = await import("./liveState");
    useAppStore.getState().applyEvent("c1", { kind: "permission", data: { request_id: "r1" } } as never);
    expect(lastSound("c1")).toBeTypeOf("number");
  });

  it("状态帧也算上游出声", async () => {
    const { lastSound } = await import("./liveState");
    useAppStore.getState().applyEvent("c1", { kind: "session.state", data: { state: "busy" } } as never);
    expect(lastSound("c1")).toBeTypeOf("number");
  });
});
