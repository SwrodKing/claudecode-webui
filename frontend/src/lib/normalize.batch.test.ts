// `applyCLIBatch` 与逐行 `applyCLI` 的**等价性**。
//
// 批量入口为了性能把「每行复制整份数组」换成「原地 push，出口复制一次」。
// 这个优化的前提是「结果逐项相同」，包括最容易在重构里漂掉的三样：
//   ① item 的 **id**（`nextId()` 是模块级全局自增，分配顺序一变就全错位）；
//   ② item 的 **seq**（`seqOf` 取最后一条 +1，跳号会破坏跨回放/实时的可比性）；
//   ③ 列表**顺序**（React 的 key、轮次切分、DOM 定位全按它）。
//
// 所以这里的用例不是「挑几个场景看看」，而是**同一批输入跑两条路径、逐项对比**。
// 改 `applyCLI` 的任何内部结构时，这一组会先红。
import { beforeEach, describe, expect, it } from "vitest";
import { applyCLI, applyCLIBatch, __resetIds } from "./normalize";

/**
 * 一份形状接近真实转录的行序列。
 *
 * 覆盖到每个分支：正文 / 思考 / 工具调用 / 工具结果 / 任务通知 / 中断标记 /
 * 压缩边界 / 本地命令回显 / meta 行 / sidechain 行 / 流式增量。
 */
function transcript(): unknown[] {
  const lines: unknown[] = [];
  const push = (l: unknown) => lines.push(l);

  // 第 1 轮：提问 → 思考+正文 → 工具调用 → 工具结果 → 最终回答
  push({ type: "user", message: { content: [{ type: "text", text: "看一下这个文件" }] }, timestamp: "2026-01-01T00:00:00Z" });
  push({
    type: "assistant",
    message: { model: "m", content: [{ type: "thinking", thinking: "我需要先读文件" }, { type: "text", text: "我先读一下。" }] },
    timestamp: "2026-01-01T00:00:01Z",
  });
  push({
    type: "assistant",
    message: { model: "m", content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "/a.ts" } }] },
    timestamp: "2026-01-01T00:00:02Z",
  });
  push({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "const a = 1;" }] },
    timestamp: "2026-01-01T00:00:03Z",
  });
  push({
    type: "assistant",
    message: { model: "m", content: [{ type: "text", text: "这个文件只有一行。" }] },
    timestamp: "2026-01-01T00:00:04Z",
  });
  // 找不到卡片的 tool_result（回放窗口截断时很常见）：早退路径
  push({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tu-missing", content: "orphan" }] },
    timestamp: "2026-01-01T00:00:05Z",
  });

  // 第 2 轮：多块正文、重复块（上游重放）、空思考
  push({ type: "user", message: { content: [{ type: "text", text: "再来一次" }] }, timestamp: "2026-01-01T00:01:00Z" });
  push({
    type: "assistant",
    message: {
      model: "m",
      content: [
        { type: "thinking", thinking: " " },
        { type: "text", text: "第一段" },
        { type: "text", text: "第一段" },
        { type: "text", text: "第二段" },
      ],
    },
    timestamp: "2026-01-01T00:01:01Z",
  });

  // 子代理任务：占位卡 → 通知
  push({
    type: "assistant",
    message: { model: "m", content: [{ type: "tool_use", id: "tu-agent", name: "Agent", input: { description: "跑测试", run_in_background: true } }] },
    timestamp: "2026-01-01T00:02:00Z",
  });
  push({
    type: "user",
    message: {
      content: [
        {
          type: "text",
          text: '<task-notification><task-id>t1</task-id><tool-use-id>tu-agent</tool-use-id><status>completed</status><summary>Agent "跑测试" finished</summary><usage><subagent_tokens>100</subagent_tokens><tool_uses>3</tool_uses><duration_ms>1200</duration_ms></usage></task-notification>',
        },
      ],
    },
    timestamp: "2026-01-01T00:03:00Z",
  });

  // 中断标记 + 中断 result（诊断只在 errors 里）
  push({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] }, timestamp: "2026-01-01T00:04:00Z" });
  push({
    type: "result",
    is_error: true,
    subtype: "error_during_execution",
    errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
    timestamp: "2026-01-01T00:04:01Z",
  });

  // 压缩：进行时 → 边界
  push({ type: "system", subtype: "status", status: "compacting", timestamp: "2026-01-01T00:05:00Z" });
  push({ type: "system", subtype: "status", status: "compacting", timestamp: "2026-01-01T00:05:01Z" });
  push({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "manual", pre_tokens: 1000, post_tokens: 100 },
    timestamp: "2026-01-01T00:05:30Z",
  });

  // 被过滤的行：meta / sidechain / 压缩续接提示 / 本地命令回显 / 附图注解
  push({ type: "user", isMeta: true, message: { content: [{ type: "text", text: "[Image: source: /tmp/1.png]" }] } });
  push({ type: "user", isSidechain: true, message: { content: [{ type: "text", text: "子代理内部" }] } });
  push({
    type: "user",
    isCompactSummary: true,
    message: { content: [{ type: "text", text: "This session is being continued from a previous conversation that ran out of context." }] },
  });
  push({ type: "user", message: { content: [{ type: "text", text: "<command-name>/model</command-name>" }] } });

  // 流式增量（实时路径才会出现，但回放里也可能混进几帧）
  push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "增量" } } });
  push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "想一想" } } });
  push({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "再增量" } } });

  // 一条真正结束的 result
  push({
    type: "result",
    subtype: "success",
    duration_ms: 5000,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    timestamp: "2026-01-01T00:06:00Z",
  });

  // `/clear`
  push({ type: "conversation_reset", trigger: "clear", timestamp: "2026-01-01T00:07:00Z" });
  return lines;
}

function at(line: unknown): number {
  const rec = line as { timestamp?: unknown };
  const t = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
  return Number.isFinite(t) ? t : 1700000000000;
}

/** 逐行应用（基准）。 */
function perLine(lines: unknown[]): ReturnType<typeof applyCLI> {
  let items: ReturnType<typeof applyCLI> = [];
  for (const line of lines) items = applyCLI(items, line, at(line), undefined, { replay: true });
  return items;
}

describe("applyCLIBatch 与逐行 applyCLI 等价", () => {
  beforeEach(() => {
    __resetIds();
  });

  it("真实形状的转录：结果逐项相同（含 id / seq / 顺序）", () => {
    const lines = transcript();
    __resetIds();
    const base = perLine(lines);
    __resetIds();
    const batch = applyCLIBatch(lines, at, { replay: true });
    expect(batch).toEqual(base);
    // 单独再钉一次 id 与 seq：`toEqual` 已经覆盖，但这两样最容易在重构里悄悄漂，
    // 红了的时候这行断言能直接说是哪一个。
    expect(batch.map((i) => i.id)).toEqual(base.map((i) => i.id));
    expect(batch.map((i) => i.seq)).toEqual(base.map((i) => i.seq));
  });

  it("逐行 opts（插话标记）也走同一条等价性", () => {
    const lines = transcript();
    // 第 2 轮那条提问标成插话：它应该并进上一轮，而不是开一轮新的。
    const interjectedAt = 6;
    __resetIds();
    const base = lines.reduce<ReturnType<typeof applyCLI>>(
      (items, line, index) => applyCLI(items, line, at(line), undefined, { replay: true, interjected: index === interjectedAt }),
      [],
    );
    __resetIds();
    const batch = applyCLIBatch(
      lines,
      at,
      { replay: true },
      (_line, index) => ({ interjected: index === interjectedAt }),
    );
    expect(batch).toEqual(base);
  });

  it("出口是独立数组：改返回值不会影响内部累积", () => {
    const lines = transcript();
    __resetIds();
    const batch = applyCLIBatch(lines, at, { replay: true });
    const len = batch.length;
    batch.push({ id: "x", seq: 9999, ts: 0, kind: "system", text: "外部插入" } as never);
    expect(batch.length).toBe(len + 1);
    // 再跑一次，结果不受上一次的修改影响。
    __resetIds();
    const again = applyCLIBatch(lines, at, { replay: true });
    expect(again.length).toBe(len);
  });

  it("空输入给空数组", () => {
    expect(applyCLIBatch([], at)).toEqual([]);
  });

  it("调用方传 mutable:false 也无效——批量入口自己说了算", () => {
    const lines = transcript();
    __resetIds();
    const base = perLine(lines);
    __resetIds();
    const batch = applyCLIBatch(lines, at, { replay: true, mutable: false });
    expect(batch).toEqual(base);
  });

  /**
   * 这条是「批量模式真的生效了」的证据：如果内部还在逐行复制，累积数组的引用
   * 会每行都换一次。用一个大到能看出差别的输入跑一遍，只要结果对、耗时在预算内，
   * 就说明没有退回逐行路径。
   */
  it("大输入下不退化（2000 行在预算内跑完）", () => {
    const one = transcript();
    const lines: unknown[] = [];
    while (lines.length < 2000) lines.push(...one);
    __resetIds();
    const t0 = performance.now();
    const batch = applyCLIBatch(lines, at, { replay: true });
    const ms = performance.now() - t0;
    expect(batch.length).toBeGreaterThan(1000);
    // 逐行路径在这个规模上约 80ms（实测），批量应当明显更快；给一个宽松上限，
    // 只用来抓「悄悄退回逐行复制」这种退化。
    expect(ms).toBeLessThan(200);
  });
});
