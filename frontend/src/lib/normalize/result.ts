// `result` 帧 → 轮末结果条。
//
// 失败原因、中断标记的还原、拒答（`success` + `is_error`）的区分都在这里。

import type { Item } from "../model";

import { isInterruptMarker } from "../transcriptRows";

import { type UsageSnapshot, applyUsageMessage } from "../usage";

import { stampTurnUsage, carryTurnUsage } from "./assistant";

import { type Raw, nextId, seqOf, stripAnsi } from "./raw";

import { settleStreaming } from "./stream";

import { handoffResult } from "../turnBounds";

/** 本回合（最后一条 result 之后）是否出现过中断标记。 */
function interruptedThisTurn(items: Item[]): boolean {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (it.kind === "result") return false;
    if (it.kind === "interrupt") return true;
  }
  return false;
}

/**
 * result 的原因是否已经由那条「API Error」assistant 消息展示过。
 *
 * 只认最后一条 assistant 且带 `apiError` 标记：正常回答里恰好包含同样的字时
 * 不该把 result 的原因吞掉（那是另一件事）。
 */
function repeatedByApiErrorAnswer(items: Item[], reason: string): boolean {
  const last = [...items].reverse().find((it) => it.kind === "assistant");
  if (!last || last.kind !== "assistant" || !last.apiError) return false;
  const answer = last.text.trim();
  return answer !== "" && reason.trim().includes(answer);
}

export function applyResult(items: Item[], m: Raw, at: number, usageHint?: UsageSnapshot): Item[] {
  const denials = Array.isArray(m.permission_denials) ? (m.permission_denials as unknown[]) : [];
  const raw = typeof m.result === "string" ? m.result : "";
  const errors = Array.isArray(m.errors)
    ? m.errors.filter((e): e is string => typeof e === "string")
    : [];
  // 用户中断时 CLI 会把这一轮判成失败（subtype=error_during_execution），**而且不写
  // result.result**——诊断只在 errors 数组里：
  //   `[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null`
  // （「最后一条消息是 user、stop_reason 是 null / tool_use」正是中断的形态）。
  // 只看 result.result 会漏掉整类（界面上照样弹「本轮出错 + 诊断」，踩过）。
  //
  // 判据有两条，任一成立即视为中断：
  //   ① 错误文本全部是这段诊断，且 result_type=user —— 标记可能和 tool_result 合并、
  //      也可能晚到，靠诊断本身也能认出来；
  //   ② 本回合收到过中断标记，且 result 的原因就是标记本身。
  // 真正的 API 报错一定还会带自己的原因（「API Error: …」），不会被吞。
  const shown = stripAnsi(raw || errors.join("\n")).trim();
  const diagnosticOnly =
    shown !== "" &&
    shown.split("\n").every((line) => !line.trim() || line.trim().startsWith("[ede_diagnostic]"));
  const userTerminated = diagnosticOnly && /result_type=user\b/.test(shown);
  const interrupted =
    m.is_error === true &&
    (userTerminated || (isInterruptMarker(shown) && interruptedThisTurn(items)));
  const isError = m.is_error === true && !interrupted;
  // 失败原因就在 result / errors 里（API 报错、超出最大轮数…）。成功回合的 result
  // 与最后一条 assistant 正文是同一段话，只在出错时展示，免得同一段出现两遍。
  // 上游 API 报错是同一个道理的第二遍：CLI 先把「API Error: …」作为一条 assistant 消息
  // 发下来，result 里又给同一段原因。这里只留上面那条消息，不再重复一次。
  const reason = isError ? stripAnsi(raw || errors.join("\n")) : "";
  const text = reason && !repeatedByApiErrorAnswer(items, reason) ? reason : "";
  const usage = applyUsageMessage(undefined, m);
  // 回答下面那行的速度用的是**本回合**的 Σ输出 ÷ Σ生成耗时（见 lib/usage 的
  // `turnThroughput`）：result 的整轮累计里没有生成耗时，只能从流式阶段那份快照借。
  // 不借的话实时回合的回答下面永远少一段「· 210 tok/s」，而重开对话走转录回放反而有。
  // （`speedSamples` 是跨轮的滚动窗口，回答这一行不报它——那是底栏速度计的口径。）
  if (usage && usageHint) {
    if (usageHint.turnGenMs !== undefined) usage.turnGenMs = usageHint.turnGenMs;
    if (usageHint.turnGenTokens !== undefined) usage.turnGenTokens = usageHint.turnGenTokens;
    // 本回合一次都没量到（中转没有增量帧 / 全是合并下发）时，退回最近一次真量到的
    // 请求——总比整行少一段强，而且它确实是测出来的数。
    if (usage.turnGenMs === undefined && usageHint.genMs !== undefined) {
      usage.genMs = usageHint.genMs;
      usage.genTokens = usageHint.genTokens;
    }
  }
  // 回合结束（成功/失败/中断都一样）：悬着的流式气泡必须收尾，否则光标永远在闪。
  const settled = settleStreaming(items);
  const durationMs = typeof m.duration_ms === "number" ? m.duration_ms : undefined;
  const queuedTurns =
    typeof m.queued_turn_count === "number" && m.queued_turn_count > 0 ? m.queued_turn_count : undefined;
  /**
   * 这条 result 是不是「插话交棒」（见 `lib/turnBounds.handoffResult`）。
   *
   * 交棒只给**被打断的那半截**作个了结，这一轮随后在新的一段里接着跑。所以它不能把
   * 用量贴到「本轮的答案」上——贴了就是截图报的「插话之后冒出轮末用量与时间」：那行
   * 小字挂在中途一条过渡正文下面，而这一轮明明还在跑。
   *
   * 判据要拿**追加之后**的列表：`handoffResult` 是从 result 往前找的，而此刻 result
   * 自己还没进 `items`。
   *
   * 传给它的字段用**归一化之前**的 `isError` / `subtype`：交棒那两种形态
   * （`aborted_streaming` / `aborted_tools`）正是靠 raw 的 `is_error` 与
   * `queued_turn_count` 一起认出来的，`interrupted` 的改写会在 `is_error:true` 上
   * 抹掉这一位（见上面的判据说明）。
   */
  const handoff = handoffResult(
    [
      ...settled,
      {
        id: "",
        seq: 0,
        ts: at,
        kind: "result",
        isError: m.is_error === true,
        subtype: typeof m.subtype === "string" ? m.subtype : undefined,
        ...(queuedTurns !== undefined ? { queuedTurns } : {}),
      },
    ],
    settled.length,
  );
  const out = stampTurnUsage(settled, { durationMs, usage }, { handoff });
  // 贴的位置只保证「结果到达那一刻的最后一条回答」；这一轮随后再吐正文时，它就成了
  // 过渡正文（见 `carryTurnUsage`）。这里先搬一次，`applyAssistant` 每次落地新正文时
  // 也会再搬。
  return [
    ...carryTurnUsage(out),
    {
      id: nextId(),
      seq: seqOf(out),
      ts: at,
      kind: "result",
      costUsd: typeof m.total_cost_usd === "number" ? m.total_cost_usd : undefined,
      durationMs,
      isError,
      subtype: interrupted ? "interrupt" : typeof m.subtype === "string" ? m.subtype : undefined,
      // 收尾时还压着几条用户消息（见 `ResultItem.queuedTurns`）：插话打断本轮的那条
      // result 就靠它把自己和「用户按了 Esc」区分开，`handoffResult` 读这一个数。
      ...(queuedTurns !== undefined ? { queuedTurns } : {}),
      text: text || undefined,
      denials,
      usage,
    },
  ];
}
