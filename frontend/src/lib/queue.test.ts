import { describe, expect, it } from "vitest";
import { MAX_QUEUED, enqueuePrompt, headPrompt, removePrompt, shouldFlushAfter, updatePrompt, type QueuedPrompt } from "./queue";

function fill(n: number): QueuedPrompt[] {
  let q: QueuedPrompt[] = [];
  for (let i = 0; i < n; i += 1) q = enqueuePrompt(q, `第 ${i} 条`, [], "File: ", 1000 + i) ?? q;
  return q;
}

describe("待发送队列", () => {
  it("按顺序入队，队首就是最早那条", () => {
    const q = fill(3);
    expect(q.map((x) => x.text)).toEqual(["第 0 条", "第 1 条", "第 2 条"]);
    expect(headPrompt(q)?.text).toBe("第 0 条");
    expect(q[0].label).toBe("File: ");
  });

  it("空消息不入队（回车按住空格不该占一格）", () => {
    expect(enqueuePrompt([], "   ")).toBeNull();
    // 只有附件也算一条消息。
    expect(enqueuePrompt([], "", [{ name: "a.png", media_type: "image/png", data: "aGk=" }])).toHaveLength(1);
  });

  it("满了返回 null，调用方据此提示而不是静默丢弃", () => {
    const q = fill(MAX_QUEUED);
    expect(enqueuePrompt(q, "多余的")).toBeNull();
  });

  it("改一条：正文与附件都生效，位置不变（排队顺序就是上下文顺序）", () => {
    const q = fill(3);
    const att = { name: "a.png", media_type: "image/png", data: "aGk=" };
    const next = updatePrompt(q, q[1].id, "  改过的第二条  ", [att]);
    expect(next.map((x) => x.text)).toEqual(["第 0 条", "改过的第二条", "第 2 条"]);
    expect(next[1].attachments).toEqual([att]);
    expect(next[1].id).toBe(q[1].id);
  });

  it("改一条时不给附件就保留原附件", () => {
    const att = { name: "a.txt", media_type: "text/plain", data: "aGk=" };
    const base = enqueuePrompt([], "带附件", [att]) as QueuedPrompt[];
    const next = updatePrompt(base, base[0].id, "只改正文");
    expect(next[0].attachments).toEqual([att]);
  });

  it("正文与附件都被清空 = 删掉这条", () => {
    const base = enqueuePrompt([], "会被清空") as QueuedPrompt[];
    expect(updatePrompt(base, base[0].id, "   ")).toHaveLength(0);
  });

  it("按 id 删除，其余顺序不变", () => {
    const q = fill(3);
    const left = removePrompt(q, q[1].id);
    expect(left.map((x) => x.text)).toEqual(["第 0 条", "第 2 条"]);
  });
});

describe("回合结束后要不要自动发下一条", () => {
  it("正常结束才发", () => {
    expect(shouldFlushAfter({ type: "result", subtype: "success", is_error: false })).toBe(true);
    expect(shouldFlushAfter({ type: "result", subtype: "error_max_turns" })).toBe(true);
  });

  it("被中断不发：用户按 Esc 是停手，替他接着发等于替他决定继续", () => {
    expect(shouldFlushAfter({ type: "result", subtype: "interrupted" })).toBe(false);
    expect(shouldFlushAfter({ type: "result", subtype: "user_interrupt" })).toBe(false);
  });

  // 有的 CLI 版本中断时 result 仍是 is_error=false，只带一段内部诊断；
  // 而且诊断在 errors 数组里（result.result 根本不存在）。
  it("带中断诊断的 result 同样不发", () => {
    expect(
      shouldFlushAfter({
        type: "result",
        subtype: "success",
        result: "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
      }),
    ).toBe(false);
    expect(
      shouldFlushAfter({
        type: "result",
        subtype: "error_during_execution",
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
      }),
    ).toBe(false);
  });

  it("出错不发：再灌消息只会把错误叠起来", () => {
    expect(shouldFlushAfter({ type: "result", subtype: "success", is_error: true })).toBe(false);
  });

  // 实测（2.1.337）：插话打断本轮时 CLI 发的 result 是
  // `subtype:error_during_execution` + `is_error:true` + `queued_turn_count:1`；
  // 插话落在工具调用之间（被吸收）时是 `subtype:success` + `is_error:false` + `queued_turn_count:1`
  // ——后者只按上面几条判**会被当成正常结束**，把我们的队首插到 CLI 那条消息前面。
  it("CLI 那边还排着消息时不发：这两轮还没跑完", () => {
    expect(
      shouldFlushAfter({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "aborted_streaming",
        queued_turn_count: 1,
      }),
    ).toBe(false);
    // 被吸收的那种形状：只看 is_error / subtype 会误判成「正常结束」。
    expect(
      shouldFlushAfter({
        type: "result",
        subtype: "success",
        is_error: false,
        terminal_reason: "aborted_tools",
        queued_turn_count: 1,
      }),
    ).toBe(false);
    // 队列数是 0 / 缺席：照旧按其余判据走。
    expect(shouldFlushAfter({ type: "result", subtype: "success", is_error: false, queued_turn_count: 0 })).toBe(true);
  });

  it("非 result（流式增量、assistant、tool_progress）不触发", () => {
    expect(shouldFlushAfter({ type: "assistant" })).toBe(false);
    expect(shouldFlushAfter({ type: "stream_event" })).toBe(false);
    expect(shouldFlushAfter(null)).toBe(false);
  });
});
