// 用量统计：把 claude CLI 真实吐出来的 token 数据折成面板上的几个数。
//
// 数据来源（2.1.325 实测，stream-json）：
//   - `stream_event` 的 `message_start.message.usage` / `message_delta.usage`：**单次请求**的
//     input / cache_read / cache_creation / output，流式期间就能拿到 —— 上下文占用只能认它；
//   - `result.usage` / `result.modelUsage`：**整轮累计**（SDK 类型里写明 usage 是主循环的
//     per-turn 汇总、modelUsage 更是跨轮累计，和 `duration_api_ms` 同一个口径）。一轮里
//     几十上百次请求会把 cache_read 加到一起（长任务实测能到 900 万，而窗口只有 100 万）；
//   - `result.modelUsage.<model>.contextWindow`：模型上下文窗口（init 里没有）。
//
// 这里刻意**不做**的事：CLI 不提供「步骤数」「官方上下文百分比」，所以步数用工具调用
// 次数、上下文用 (input + cache_read + cache_creation) ÷ contextWindow —— 都是同一套
// 数据算出来的，不在界面上编造。
//
// tok/s 的口径（对齐 DSH 的 `sessionStats` 投影，见 `throughput`）：
//   - **分母只算 decode**：第一个 token 增量 → `message_delta`，不含首字延迟。
//     `message_start` → `message_delta` 会把这次请求的 TTFT 摊进分母，一句几十 token 的
//     短回复（工具循环里最常见）能因此读成实际速度的三分之一到七分之一；
//   - **整会话累计**：Σ输出 ÷ Σ生成耗时（`decodeTokens ÷ decodeMs`），由后端在
//     实时帧上量并随对话元数据落盘（`session_stats`），前端流式期间同步累计一份。
//     不是「最近 30 分钟」的滚动窗口——底栏那一行是整个对话的统计，重启 / 隔天
//     重开之后速度必须还在（DSH 的底栏读的就是持久化的整会话投影）；
//   - 攒不出来就不显示：上游把整段回复合并下发（算出来超过 `MAX_GENERATION_TPS`）时
//     不计入，也不编。

import { interjectedPromptRows, isPromptRow, isTaskNotification } from "./transcriptRows";

/**
 * 取一条 user 行的正文文本（只用于「这条是不是后台任务通知」这一种判定）。
 *
 * 不复用 `normalize.textOfContent`：`normalize` 已经 import 了本文件，反向引用会成环
 * （见 `transcriptRows.ts` 的文件头）。这里只处理任务通知会出现的两种形态——
 * 纯字符串，以及 `[{type:"text",text}]`。
 *
 * **入参是整个 `message` 对象**（与 CLI 的帧一致），不是 `content`：直接往里塞一个
 * 对象进去会得到 `text.trim is not a function`（踩过一次）。
 */
function messageTextOf(message: unknown): string {
  const content = message && typeof message === "object" ? (message as { content?: unknown }).content : message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" ? (b as { text?: unknown }).text : undefined))
    .filter((t): t is string => typeof t === "string")
    .join("");
}

/** 一次请求的 token 用量（字段名与 CLI 一致，这里转成驼峰）。 */
export interface UsageTotals {
  input: number;
  cacheRead: number;
  cacheCreation: number;
  output: number;
}

/** 某个会话当前的用量快照。 */
export interface UsageSnapshot {
  /** 最近一次请求的输入侧 token 总量 = 上下文占用。 */
  contextTokens: number;
  /** 模型上下文窗口；CLI 没给时为空。 */
  contextWindow?: number;
  /** 缓存命中率 0..1（cache_read / 输入侧总量）。 */
  cacheHitRate?: number;
  /**
   * 输入侧的三项明细（最近一次请求）：新输入 / 命中缓存 / 新建缓存。
   * 三者相加就是 `contextTokens`；都是 CLI 给的原始数字，不是换算。
   */
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** 本回合的输出 token 合计（整轮累计口径，与 `turnInputTokens` 配套）。 */
  outputTokens?: number;
  /**
   * 本回合的**输入侧合计**（含缓存读取与写入），来自 `result.usage` 或转录里本回合所有
   * assistant 行之和。这是「这一轮一共吃了多少 token」，与 `contextTokens`（当前上下文多大）
   * 是两回事：一轮几十次请求会把它累到几百万，而窗口始终只有那么大。
   */
  turnInputTokens?: number;
  /** 会话累计消耗：所有已发生请求的输入侧合计（含缓存），转录回放时重算。 */
  sessionInputTokens?: number;
  /** 会话累计消耗：所有已发生请求的输出合计。 */
  sessionOutputTokens?: number;
  /**
   * 内部：**本轮开始时**的会话累计（`session*Tokens` 的基线），供 `result` 到达时
   * 重算会话累计用。
   *
   * 为什么要它：`result` 到达时算的是「会话累计 + 本轮整轮」，前提是会话累计**不含
   * 本轮**。但回合**中途**重读转录（`openConversation` / `refreshHistoryAfterAttach` /
   * `resync` → `usageFromPage`）会把会话累计换成后端对**整份 jsonl** 的 fold，那份
   * fold 已经含着这一轮已落盘的请求——再整轮加一遍，这一轮就被算了两遍。
   * 实测一条 152 次请求的长回合：底栏 23.9M，而轮末小字与轨迹报的是 20.3M，
   * 刷新之后（走 `mergeUsage` 的转录侧覆盖）又降回 20.4M。
   *
   * 修法：本轮第一帧 `message_start` 时记下当时的会话累计当基线。因为
   * `fold = 基线 + 本轮已落盘量`，所以 `result` 到达时直接用「基线 + 本轮整轮」，
   * **不必知道 fold 里本轮有多少**——那正是上一个方案（拿 `turnInputTokens` 当 seed）
   * 出错的地方：本轮 prompt 还没写进转录时，`turnInputTokens` 是**上一轮**的量，
   * 扣掉就会漏掉整个上一轮。
   */
  turnBaseInputTokens?: number;
  turnBaseOutputTokens?: number;
  /**
   * **当前回合里已经发出去的请求**的输入侧 / 输出合计（含缓存）。
   *
   * 会话累计只在 `result` 到达时才有权威值，首轮跑完之前弹层里就没有「合计 / 输入 /
   * 输出」这三行（手机上第一轮尤其明显：整轮都在跑，只能看到一个光秃秃的占用条）。
   * 所以流式阶段先把每一次请求的量计在这里，由 `sessionTotals` 与会话累计一起显示；
   * `result` 一到，`result.usage`（整轮汇总）折进 `session*Tokens`，这两个归零——
   * 不归零同一批 token 会被算两遍。
   */
  turnCountedInputTokens?: number;
  turnCountedOutputTokens?: number;
  /** 内部：当前这次请求已经计进 `turnCountedInputTokens` 的输入侧（start 估算或 delta 最终值）。 */
  requestInputTokens?: number;
  /** 内部：当前这次请求已经计进 `turnCountedOutputTokens` 的输出（个别中转会连发多条 delta）。 */
  requestOutputCounted?: number;
  /**
   * 内部：当前这次请求 `message_start` 带的 usage 原文（还没被窗口校验）。
   *
   * 上游的 `message_start` 可能只是**估算值**（见 `deltaReportsInput`）：它先按估算
   * 记进即时累计，等 `message_delta` 的真实输入侧到了再替换；`message_delta` 没带
   * 输入侧时（换回官方 API）拿这份兜底显示。
   */
  requestStartTotals?: UsageTotals;
  /**
   * 内部：这个上游会在 `message_delta` 里报**真实**输入侧（实测 agent2api 这类本地
   * 中转就是：`message_start` 的 input_tokens 是按字符数估的，中文/代码场景比真实值
   * 小 10%+，真正的 token 数在 `message_delta`）。
   *
   * 为 true 时下一次请求的 `message_start` 不再直接改写上下文占用——否则每次请求
   * 界面都会在「start 的估算值」与「delta 的真实值」之间来回跳（68% ↔ 77%）。
   * 一旦某条 `message_delta` 没带输入侧（进程换到了直连官方 API 的提供商），就退回
   * 正常模式并用本条 start 的值兜底。
   */
  deltaReportsInput?: boolean;
  /**
   * 最近一次请求的**纯生成耗时**（第一个 token 增量 → message_delta，毫秒）与那一次请求的
   * 输出。整轮输出 ÷ 整轮 API 耗时会把每次请求的首字延迟一起摊进去，长任务里能低到实际
   * 速度的三分之一；`message_start` → `message_delta` 同样含首字延迟，短回复能差好几倍。
   */
  genMs?: number;
  genTokens?: number;
  /**
   * **整会话**的 decode 统计：所有已量到请求的生成耗时之和（毫秒）与输出之和。
   * 对齐 DSH `sessionStats` 的 `decodeMs` / `decodeTokens`；底栏速度就是
   * `decodeTokens ÷ (decodeMs / 1000)`。后端在实时 `stream_event` 帧上量并随
   * `conversations.json` 的 `session_stats` 持久化，前端流式期间同步累计一份，
   * 两边合并取较大值——重启 / 重开之后不会丢。
   */
  decodeMs?: number;
  decodeTokens?: number;
  /**
   * 最近几次请求的速度样本（滚动窗口，最多 `SPEED_WINDOW` 条）。速度计读的是
   * Σ输出 ÷ Σ生成耗时，不是最近一次请求——单次请求的样本抖得厉害（工具循环里
   * 一次 tool_use 只有几十 token，和几百 token 的正文不是同一件事）。
   * 新快照以 `decodeMs` / `decodeTokens` 为准，这一份留作老快照的兜底。
   */
  speedSamples?: SpeedSample[];
  /** 内部：当前请求已经计进 `decodeMs` / `decodeTokens` 的那一笔（多条 delta 时替换用）。 */
  requestDecodeMs?: number;
  requestDecodeTokens?: number;
  /** 本回合已量到的生成耗时 / 输出之和（= 这一轮自己的平均速度，给回答下面那行用）。 */
  turnGenMs?: number;
  turnGenTokens?: number;
  /** 输出里用于思考的 token；CLI 没给（或为 0）时为空。 */
  thinkingTokens?: number;
  /** 最近一回合的 API 耗时（整轮累计，与 `duration_api_ms` 同口径）。 */
  apiMs?: number;
  /**
   * 内部：最近一次请求的开始时刻（客户端时钟）。
   *
   * 它**不是** decode 起点（那个是 `requestFirstAt`），只在没收到任何 token 增量帧的中转上
   * 兜底当起点；回合结束时清掉。
   */
  requestStartedAt?: number;
  /** 内部：这次请求**第一个 token 增量**的到达时刻；decode 耗时从这里起算。 */
  requestFirstAt?: number;
  /**
   * 内部：第一个增量是思考还是正文。
   *
   * 用来认「中转没转发 thinking_delta」：`output_tokens` 含思考 token，一帧思考增量都没
   * 见到的话 decode 起点就无从判断（起点会是第一段正文，思考那几秒被白摘出分母），
   * 这时退回 `requestStartedAt`，宁可偏低也不虚高。
   */
  requestFirstKind?: "thinking" | "text";
}

/**
 * 一次请求的速度样本：这次请求纯生成的耗时与输出。
 *
 * `at` 是样本时刻（排序 / 去重键）。整会话速度以 `decodeMs` / `decodeTokens` 为准，
 * 这份滚动窗口只给老快照兜底。
 */
export interface SpeedSample {
  tokens: number;
  ms: number;
  at: number;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** 把 CLI 的 usage 对象（snake_case）折成 UsageTotals；字段全缺时返回 undefined。 */
export function totalsFromUsage(usage: unknown): UsageTotals | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const totals: UsageTotals = {
    input: num(u.input_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheCreation: num(u.cache_creation_input_tokens),
    output: num(u.output_tokens),
  };
  if (totals.input + totals.cacheRead + totals.cacheCreation + totals.output === 0) return undefined;
  return totals;
}

/** 上下文占用 = 这次请求送出去的输入侧 token（含缓存命中与新建缓存）。 */
export function contextTokens(u: UsageTotals): number {
  return u.input + u.cacheRead + u.cacheCreation;
}

/**
 * 一条 assistant 帧 → CLI 的 `subagent_tokens` 口径：**最后一次请求**的 prompt + output。
 *
 * 镜像 CLI（2.1.330）的算法：`prompt_tokens = input + cache_creation + cache_read`，
 * 再加这次请求的 `output_tokens`；它不累加历史请求，所以长任务里这个数不会越滚越大
 * （`task_progress` / `task_notification` 的 `usage.total_tokens` 就是这么来的）。
 *
 * **它是「最后一次请求的上下文有多大」，不是「这个子代理花了多少」**——两者能差 70 倍
 * （实测一份 97 次请求的审查子代理：232K vs 16.4M）。界面上报「消耗」要用累计值
 * （`subagentConsumed`，或重启后由后端扫转录得到的 `usage.consumedTokens`）。
 *
 * 只用来给子代理列表出**实时**数字：CLI 的进度事件只在子代理调用过工具之后才发，
 * 纯思考的子代理中途没有帧。`output_tokens` 为 0 的消息不算（流式中间态与工具预填充
 * 都是这种），返回 undefined。
 */
export function messageTokens(msg: unknown): number | undefined {
  return requestTokens(msg);
}

/** 一次请求的 prompt + output；`output_tokens` 为 0（流式中间态 / 工具预填充）时 undefined。 */
function requestTokens(msg: unknown): number | undefined {
  if (!msg || typeof msg !== "object") return undefined;
  const m = msg as Record<string, unknown>;
  if (m.type !== "assistant") return undefined;
  const message = m.message;
  if (!message || typeof message !== "object") return undefined;
  const totals = totalsFromUsage((message as Record<string, unknown>).usage);
  if (!totals || totals.output <= 0) return undefined;
  return contextTokens(totals) + totals.output;
}

/**
 * 一条 assistant 帧的 `message.id`（去重键）。
 *
 * 流式阶段同一条消息会写多行（每行只带一个内容块），累计用量必须按它去重，
 * 否则同一次请求会被算好几遍。没有 id 时返回 undefined（调用方跳过，宁可少算）。
 */
export function messageID(msg: unknown): string | undefined {
  const m = msg as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || m.type !== "assistant") return undefined;
  const message = m.message;
  if (!message || typeof message !== "object") return undefined;
  const id = (message as Record<string, unknown>).id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** 缓存命中率：命中 token / 输入侧总量；输入侧为 0 时没有意义，返回 undefined。 */
export function cacheHitRate(u: UsageTotals): number | undefined {
  const total = contextTokens(u);
  if (total <= 0) return undefined;
  return u.cacheRead / total;
}

/**
 * 缓存命中率的显示文案：≥99% 时保留一位小数，否则取整。
 *
 * 高命中率区间里整数没有分辨力——99.2% 与 99.9% 都显示成「99%」和「100%」，
 * 看不出缓存到底有没有被吃满（长会话里这是最常看的一个数）。低区间反过来，
 * 小数位只是噪音。正好 100%（命中 == 输入侧）直接写 100%，不写成 100.0%。
 */
export function formatCacheHit(rate: number): string {
  const pct = rate * 100;
  if (pct < 99) return `${Math.round(pct)}%`;
  // 99.96 这类四舍五入到「100.0」的照旧写 100%，别画出一个假的精确度。
  const one = pct.toFixed(1);
  return one === "100.0" ? "100%" : `${one}%`;
}

/** 输入侧三项明细：新输入 / 命中缓存 / 新建缓存（原始数字，供详情面板摊开）。 */
export function inputParts(
  u: UsageTotals,
): Pick<UsageSnapshot, "inputTokens" | "cacheReadTokens" | "cacheCreationTokens"> {
  return { inputTokens: u.input, cacheReadTokens: u.cacheRead, cacheCreationTokens: u.cacheCreation };
}

/**
 * 上下文数不可能超过窗口：超过的只能是「把一次回合里多次请求加在一起」的数
 * （`result.usage` / `result.modelUsage` 就是这个口径）。这种数在界面上毫无意义——
 * 长任务实测 9.1M / 976.6K，进度环直接顶满 100%。所以已知窗口时直接判为无效（返回 0），
 * 让界面继续用上一次**单次请求**的值，而不是把不可能的数字画出来。
 */
export function plausibleContext(context: number, window: number | undefined): number {
  if (!(context > 0)) return 0;
  if (window && window > 0 && context > window) return 0;
  return context;
}

/**
 * 读 `compact_boundary` 的元数据。
 *
 * **字段名两边不同**：实时帧是 `compact_metadata` + `pre_tokens` / `post_tokens`（snake），
 * 转录里落盘成 `compactMetadata` + `preTokens` / `postTokens`（camel，2.1.329 实测）。
 * 只认一个的话，压缩提示与占用回落只在「实时看」或「重开对话」其中一边生效。
 */
export function compactMetaOf(m: Record<string, unknown>): {
  trigger: string;
  preTokens?: number;
  postTokens?: number;
} {
  const meta = (m.compact_metadata ?? m.compactMetadata) as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== "object") return { trigger: "" };
  const pick = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = meta[k];
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return undefined;
  };
  return {
    trigger: typeof meta.trigger === "string" ? meta.trigger : "",
    preTokens: pick("pre_tokens", "preTokens"),
    postTokens: pick("post_tokens", "postTokens"),
  };
}

/** 输出里用于思考的 token；字段缺失或为 0 时返回 undefined（不显示一行 0）。 */
function thinkingTokensOf(usage: unknown): number | undefined {
  const details = (usage as Record<string, unknown> | undefined)?.output_tokens_details;
  if (!details || typeof details !== "object") return undefined;
  const v = (details as Record<string, unknown>).thinking_tokens;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** 输出速度（tok/s）：输出 token ÷ 生成耗时。耗时缺失或为 0 时返回 undefined。 */
export function tokensPerSecond(outputTokens: number, apiMs: number | undefined): number | undefined {
  if (!apiMs || apiMs <= 0 || outputTokens <= 0) return undefined;
  return outputTokens / (apiMs / 1000);
}

/**
 * 速度窗口里保留几次请求的样本。
 *
 * 一轮工具循环里十几二十次请求，只留最后一次就是「速度计一会儿高一会儿低」；
 * 全都会留则换个模型之后半天不更新。8 次：短回复（几十 token）被长回复按 token
 * 加权盖住，窗口里只要有几百 token 的正文，读数就不再跳。
 */
const SPEED_WINDOW = 8;

/** 把一次请求的样本压进滚动窗口（只截到 `SPEED_WINDOW` 条，不按时间淘汰）。 */
function pushSpeedSample(prev: SpeedSample[] | undefined, sample: SpeedSample): SpeedSample[] {
  const kept = (prev ?? []).filter((s) => s.ms > 0 && s.tokens > 0);
  return [...kept, sample].slice(-SPEED_WINDOW);
}

/**
 * 合并两份速度样本（按样本自身去重，按时刻排序后只留窗口内的最后几条）。
 *
 * 为什么要合并而不是「谁优先」：持久化那份是上次落盘的、内存那份是这一轮刚量的，
 * 重连触发 resync 时整份覆盖会把本回合量到的样本抹掉（速度计退回上一轮的数）。
 */
export function mergeSpeedSamples(
  a: SpeedSample[] | undefined,
  b: SpeedSample[] | undefined,
): SpeedSample[] | undefined {
  if (!a?.length) return b?.length ? b.slice(-SPEED_WINDOW) : a;
  if (!b?.length) return a.slice(-SPEED_WINDOW);
  const seen = new Set<string>();
  const merged: SpeedSample[] = [];
  for (const sample of [...a, ...b]) {
    const key = `${sample.at}:${sample.ms}:${sample.tokens}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(sample);
  }
  merged.sort((x, y) => x.at - y.at);
  return merged.slice(-SPEED_WINDOW);
}

/**
 * 底栏速度计读数（tok/s）：**整会话**的 Σ输出 ÷ Σ生成耗时（`decodeTokens ÷ decodeMs`）。
 *
 * 与 DSH 的 `sessionStats` 投影同一个口径：分母只算 decode（不含首字延迟），
 * 分子分母都按整个会话累加、持久化、不设 TTL。底栏那一行是「N 轮 · 会话累计 ·
 * tok/s」，重启 / 隔天重开之后必须还是同一个数（DSH 的底栏读的就是持久化的
 * `sessionStats`）。旧版本用 30 分钟 TTL 把旧样本滤掉，结果是重启后只剩「轮数 ·
 * 总量」，速度凭空消失。
 *
 * 老快照没有 `decodeMs` / `decodeTokens` 时退回 `speedSamples` 的 Σ（同样不按时间
 * 淘汰，只取窗口里剩下的那几次），再没有就退回 `genTokens / genMs`。
 */
export function throughput(snap: UsageSnapshot | undefined): number | undefined {
  if (!snap) return undefined;
  if (snap.decodeMs && snap.decodeMs > 0 && snap.decodeTokens && snap.decodeTokens > 0) {
    return snap.decodeTokens / (snap.decodeMs / 1000);
  }
  const samples = snap.speedSamples ?? [];
  let tokens = 0;
  let ms = 0;
  for (const s of samples) {
    if (s.tokens > 0 && s.ms > 0) {
      tokens += s.tokens;
      ms += s.ms;
    }
  }
  if (tokens > 0 && ms > 0) return tokens / (ms / 1000);
  // 老快照（没有 speedSamples 字段）只有 genMs/genTokens 可用，按它兜底。
  return tokensPerSecond(snap.genTokens ?? 0, snap.genMs);
}

/**
 * 本回合的生成速度（tok/s）：这一轮所有已量到请求的 Σ输出 ÷ Σ生成耗时。
 *
 * 回答下面那行小字报的是「本轮消耗」，速度就取同一层的数；拿最近一次请求凑数的话，
 * 一轮三十次工具调用里最后一个往往是个短回复，读数与这一轮的实际速度无关。
 */
export function turnThroughput(snap: UsageSnapshot | undefined): number | undefined {
  if (!snap) return undefined;
  const tps = tokensPerSecond(snap.turnGenTokens ?? 0, snap.turnGenMs);
  return tps ?? throughput(snap);
}

/**
 * 进程在没有 `result` 帧的情况下结束（被杀 / 崩溃）：本回合的生成合计作废。
 *
 * 不清的话，同一 id 接着聊时「本回合速度」会把上一轮那半截生成量算进分子分母，
 * 读数偏低而且看不出原因。窗口样本（speedSamples）保留——它们是真实量到过的。
 *
 * **`turnBase*` 也要清**：这一轮不会再有 `result` 了，基线留着会让下一轮从它的值起算
 * （见 `turnBaseInputTokens` 的说明）。
 */
export function settleTurnUsage(snap: UsageSnapshot | undefined): UsageSnapshot | undefined {
  if (!snap) return snap;
  if (
    snap.turnGenMs === undefined &&
    snap.turnGenTokens === undefined &&
    snap.turnBaseInputTokens === undefined &&
    snap.turnBaseOutputTokens === undefined &&
    snap.requestDecodeMs === undefined &&
    snap.requestDecodeTokens === undefined
  ) {
    return snap;
  }
  const next = { ...snap };
  delete next.turnGenMs;
  delete next.turnGenTokens;
  delete next.turnBaseInputTokens;
  delete next.turnBaseOutputTokens;
  delete next.requestDecodeMs;
  delete next.requestDecodeTokens;
  return next;
}

/**
 * 速度的显示文本（对齐 DSH）：≥10 取整，<10 留一位小数。
 *
 * 一位小数只给低区间：0.8 与 3.4 tok/s 的差别有意义（上游在压），而 210.4 那位小数
 * 只是抖动。
 */
export function formatSpeed(tps: number): string {
  const clamped = Number.isFinite(tps) ? Math.max(0, tps) : 0;
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
}

/** 上下文占窗口的百分比（0..100 的整数）；缺窗口或窗口为 0 时返回 undefined。 */
export function contextPercent(context: number, window: number | undefined): number | undefined {
  if (!window || window <= 0 || context <= 0) return undefined;
  return Math.min(100, Math.round((context / window) * 100));
}

/**
 * 2 的幂次窗口的整齐写法：`1048576` → `1M`、`262144` → `256K`、`2097152` → `2M`。
 *
 * 有些厂商的上下文窗口是按 MiB 声明的（DeepSeek 官方的 1048576 就是 1MiB），这类值
 * 用 1000 制去除会得到 `1.05M` / `262.1K`——既不整齐，也和厂商文档对不上。
 *
 * **判据必须是「1000 制除不整」**，不能只看「能被 1024 整除」：`256000` 恰好等于
 * 1024 × 250，按后者会认成 2 的幂次、显示成 `250K`，而它明明是十进制的 256K。
 * 所以先让 1000 制有优先权——能被 1000 整除的（`256000` / `128000` / `1000000`）
 * 一律按十进制走，只有「1000 制除不整、1024 制除得整」的值才是真正的 MiB 窗口。
 *
 * 另外排除 `1024000`（1000×1024 的混合值）：按 1024 除是 1000K，那个写法谁都不认识，
 * 交给 1000 制显示 `1M`。
 *
 * 返回 undefined 表示「不是 2 的幂次整齐值」，由调用方按十进制处理。
 */
export function binaryTokenText(n: number): string | undefined {
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) return undefined;
  // 1000 制除得整 → 它本来就是十进制整齐值，优先按十进制。
  if (n % 1_000 === 0) return undefined;
  if (n >= 1024 * 1024 && n % (1024 * 1024) === 0) {
    const m = n / (1024 * 1024);
    if (m < 1000) return `${m}M`;
  }
  if (n >= 1024 && n % 1024 === 0) {
    const k = n / 1024;
    if (k < 1000) return `${k}K`;
  }
  return undefined;
}

/**
 * 12.4K / 1.2M / 1.2B 这种紧凑写法。
 *
 * **两步**：先看它是不是 2 的幂次的整齐值（见 `binaryTokenText`，`1048576` → `1M`），
 * 是就按 1024 认；否则按 **1000 进位**——token 计数本来就是十进制，厂商说的
 * 「1M 上下文」= 1,000,000 token，`context_length` 回来的也多是十进制值。
 *
 * 字节大小是另一回事（KB/MB 按 1024），那几处在 `lib/workspace` / `lib/attachments` /
 * `normalize/content`，不要混进来。
 *
 * 长任务里会话累计能到十亿级（一轮几十次请求、每次输入侧几十万），没有 `B` 一档时
 * 会写成 `1144.4M`——三位数加单位既难读又容易和 M 混淆。
 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  const binary = binaryTokenText(n);
  if (binary) return binary;
  if (n < 1_000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
}

/**
 * 生成速度的上限：真模型没有超过这个数的。超过它只说明上游把整段回复合并后才下发
 * （流式两帧几乎同时到达），那时候量出来的「速度」是假的，宁可不显示。
 */
const MAX_GENERATION_TPS = 1000;

/**
 * 把「这次请求的输入侧」按来源记进本回合的即时累计。
 *
 * `message_start` 与 `message_delta` 都可能带输入侧（官方形状在 start、自建中转常反过来，
 * 有的中转两边都带但 start 只是估算）。同一次请求两帧都带时：
 *   - start 先按自己的值计入（回合进行中不能空着）；
 *   - delta 到达后用真实值**替换** start 记下的那一笔（只补差值，不是再加一遍）——
 *     否则在 agent2api 这类中转上，即时累计里的每次请求都会停在偏小的估算值上。
 */
function countRequestInputStart(snap: UsageSnapshot, inputSide: number): void {
  if (inputSide <= 0) return;
  snap.requestInputTokens = inputSide;
  snap.turnCountedInputTokens = (snap.turnCountedInputTokens ?? 0) + inputSide;
}

function replaceRequestInputWithDelta(snap: UsageSnapshot, inputSide: number): void {
  if (inputSide <= 0) return;
  const counted = snap.requestInputTokens ?? 0;
  const diff = inputSide - counted;
  if (diff !== 0) {
    snap.turnCountedInputTokens = Math.max(0, (snap.turnCountedInputTokens ?? 0) + diff);
  }
  snap.requestInputTokens = inputSide;
}

/**
 * 把「这次请求的输出」计进本回合的即时累计。
 *
 * `output_tokens` 在同一次请求里是**累计值**（start 给 1、delta 给最终值），所以只加增量；
 * 个别中转会连发多条 delta，增量口径天然不会重复。
 */
function countRequestOutput(snap: UsageSnapshot, output: number): void {
  const counted = snap.requestOutputCounted ?? 0;
  if (output <= counted) return;
  snap.requestOutputCounted = output;
  snap.turnCountedOutputTokens = (snap.turnCountedOutputTokens ?? 0) + (output - counted);
}

/**
 * 弹层要显示的会话累计（输入 / 输出 / 合计）。
 *
 * 权威值是 `session*Tokens`，但它只在 `result` 到达时才有——首轮跑完之前弹层里
 * 「合计 / 输入 / 输出」那三行是空的，手机上整轮在跑时就只剩一根占用条。所以再加一份
 * **本回合已经发出去的请求**的即时累计；`result` 一到即时累计归零、数值并进会话累计，
 * 同一批 token 不会算两遍。
 */
export function sessionTotals(snap: UsageSnapshot | undefined): {
  input: number;
  output: number;
  total: number;
} {
  const input = (snap?.sessionInputTokens ?? 0) + (snap?.turnCountedInputTokens ?? 0);
  const output = (snap?.sessionOutputTokens ?? 0) + (snap?.turnCountedOutputTokens ?? 0);
  return { input, output, total: input + output };
}

/**
 * 从一条 CLI 原始消息更新快照。
 *
 * - `stream_event` 的 message_start / message_delta：流式期间就能更新上下文与输出
 *   （**上下文只认这里**，它是单次请求的数）；`content_block_delta` 只用来记下这次
 *   请求第一个 token 的时刻，`message_delta` 据此量出**纯生成耗时**（不含首字延迟），
 *   压进滚动窗口（`speedSamples`）与本回合合计（`turnGen*`）；
 * - `result`：回合结束，补上窗口、整轮输出与整轮输入（`turnInputTokens`，这是「消耗」），
 *   并把本回合加进会话累计。它的 usage 是整轮累计，所以不碰上下文。
 *
 * `at` 是这条消息的到达时刻（毫秒）。默认取当前时间，测试里传固定值。
 * 不认识的形状原样返回，调用方据此决定要不要 set。
 */
export function applyUsageMessage(
  prev: UsageSnapshot | undefined,
  msg: unknown,
  at: number = Date.now(),
): UsageSnapshot | undefined {
  if (!msg || typeof msg !== "object") return undefined;
  const m = msg as Record<string, unknown>;

  // `system/thinking_tokens`：思考 token 的**实时估算**（redacted-thinking 阶段上游只发
  // ping，这条是唯一的进度信号）。它是估算值、不是计费口径，所以只写 thinkingTokens，
  // 绝不参与上下文/输出/合计任何一处计算。
  if (m.type === "system" && m.subtype === "thinking_tokens") {
    const est = typeof m.estimated_tokens === "number" ? m.estimated_tokens : undefined;
    if (est === undefined) return undefined;
    return { ...(prev ?? { contextTokens: 0 }), thinkingTokens: est };
  }

  // `system/compact_boundary`：压缩完成了，**上下文确实变小了**。
  //
  // 上下文占用只认「最近一次请求的输入侧」，而压缩不是一次请求：压缩完到下一次请求
  // 之间，快照里还留着压缩前那个数（实测压完 368.9K / 1M，实际只剩 9.0K），
  // 界面上就是「压了上下文，占用却没小」。所以压缩边界直接改写上下文占用：
  // `post_tokens` 是压缩后 CLI 自己算出来的实际大小，比任何推算都准。
  // 紧接着的那次请求会带着真实 usage 覆盖它，两者不会打架。
  // 明细（新输入 / 命中 / 新建缓存）与命中率描述的是「某一次请求」，压缩后已经过时，
  // 一并摘掉，等下一次请求填回来。
  if (m.type === "system" && m.subtype === "compact_boundary") {
    const post = compactMetaOf(m).postTokens;
    if (post === undefined || !(post > 0)) return undefined;
    const next: UsageSnapshot = { ...(prev ?? { contextTokens: 0 }), contextTokens: post };
    delete next.cacheHitRate;
    delete next.inputTokens;
    delete next.cacheReadTokens;
    delete next.cacheCreationTokens;
    return next;
  }

  if (m.type === "stream_event") {
    const ev = m.event as Record<string, unknown> | undefined;
    if (!ev) return undefined;
    if (ev.type === "message_start") {
      const usage = (ev.message as Record<string, unknown> | undefined)?.usage;
      const totals = totalsFromUsage(usage);
      // 新请求开始了：记下时刻，等 message_delta 到达时量这一段生成花了多久。
      // 只有 output 占位的 start 也要记（官方形状的输入侧全在 delta 里）。
      const started: UsageSnapshot = {
        ...(prev ?? { contextTokens: 0 }),
        requestStartedAt: at,
        requestFirstAt: undefined,
        requestFirstKind: undefined,
        requestInputTokens: undefined,
        requestStartTotals: undefined,
        requestOutputCounted: 0,
        requestDecodeMs: undefined,
        requestDecodeTokens: undefined,
        // **本轮第一帧**：记下当时的会话累计当基线（见 `turnBaseInputTokens`）。
        // 只在还没记过时写——一轮里有几十次请求，每次都有 message_start，后者的
        // 会话累计已经含着本轮前面那些请求了，拿它当基线等于什么都没记。
        ...(prev?.turnBaseInputTokens === undefined
          ? { turnBaseInputTokens: prev?.sessionInputTokens ?? 0 }
          : {}),
        ...(prev?.turnBaseOutputTokens === undefined
          ? { turnBaseOutputTokens: prev?.sessionOutputTokens ?? 0 }
          : {}),
      };
      if (!totals) return started;
      // 只有带输入侧时才更新上下文（start 里只有 output 的时候别把已知的上下文抹成 0）。
      // 已知窗口时再挡一层：超过窗口的数不可能是「这次请求的上下文」（自建中转可能把
      // 累计值塞进单条 usage），宁可保留上一份也不画不可能的数字。
      const context = plausibleContext(contextTokens(totals), prev?.contextWindow);
      const next: UsageSnapshot = { ...started, outputTokens: totals.output };
      next.requestStartTotals = totals;
      if (context > 0) {
        countRequestInputStart(next, context);
        // **已经被证明「delta 才是真实输入」的上游**：start 里的输入只是估算值
        // （实测 agent2api 按字符数估，中文/代码场景偏小 10%+），不拿它改写上下文。
        // 否则每条请求都会先跳回估算值、再被 delta 拉回真实值，进度环来回变。
        if (prev?.deltaReportsInput !== true) {
          next.contextTokens = context;
          next.cacheHitRate = cacheHitRate(totals);
          Object.assign(next, inputParts(totals));
        }
      }
      countRequestOutput(next, totals.output);
      const thinking = thinkingTokensOf(usage);
      if (thinking !== undefined) next.thinkingTokens = thinking;
      return next;
    }
    if (ev.type === "message_delta") {
      const totals = totalsFromUsage(ev.usage);
      if (!totals) return undefined;
      // 官方协议里 message_delta 只带 output_tokens，输入侧在 message_start；
      // 但自建中转常常反过来：message_start 给全 0 占位，完整 usage（含 input/cache）
      // 落在 message_delta（实测：start = {input:0,output:0}，delta = {input:6781,
      // cache_read:1792,output:10}）。所以这里**两样都看**：
      //   有输入侧 → 直接更新上下文与缓存命中；
      //   没有（官方形状）→ 保留上一份上下文，只更新输出。
      // 回合进行中不更新上下文的话，整个回合都显示不出占用，只能等 result。
      const rawInput = contextTokens(totals);
      const context = plausibleContext(rawInput, prev?.contextWindow);
      const thinking = thinkingTokensOf(ev.usage);
      const next: UsageSnapshot = { ...(prev ?? { contextTokens: 0 }), outputTokens: totals.output };
      if (context > 0) {
        next.contextTokens = context;
        next.cacheHitRate = cacheHitRate(totals);
        Object.assign(next, inputParts(totals));
        // 真实输入侧替换 start 记下的估算值，不是再加一遍。
        replaceRequestInputWithDelta(next, context);
        // 记住「这个上游的真实输入侧在 delta 里」：下一次 message_start 的估算值
        // 就不会再把上下文占用改小（见 deltaReportsInput 的注释）。
        next.deltaReportsInput = true;
      } else if (rawInput === 0 && prev?.deltaReportsInput === true) {
        // 上一次请求还在 delta 里报输入侧、这一条却没有（换回了官方 API：输入侧
        // 只在 message_start）。用本条 start 的输入兜底显示，并退出「只看 delta」模式。
        next.deltaReportsInput = false;
        const startTotals = prev.requestStartTotals;
        const startContext = startTotals ? plausibleContext(contextTokens(startTotals), prev.contextWindow) : 0;
        if (startTotals && startContext > 0) {
          next.contextTokens = startContext;
          next.cacheHitRate = cacheHitRate(startTotals);
          Object.assign(next, inputParts(startTotals));
        }
      }
      delete next.requestStartTotals;
      countRequestOutput(next, totals.output);
      // 生成耗时只从**第一个 token 增量**算起（decode 口径）：`message_start` 到
      // `message_delta` 还含这次请求的首字延迟，短回复（工具循环里的 tool_use 常常只有
      // 几十 token）会被摊成实际速度的几分之一。中转不发增量帧时退回 start 帧。
      const started = prev?.requestStartedAt;
      const firstAt = prev?.requestFirstAt;
      // 这次请求有思考、但第一个增量是正文 → 中转没转发 thinking_delta（有的中转只转
      // 正文）。那样 decode 起点就落在思考结束之后，而分子里的 output 含着思考 token，
      // 速度会被虚抬好几倍；退回 `message_start`（含首字延迟，偏低不虚高）。
      const missedThinking = thinking !== undefined && (prev?.requestFirstKind ?? "text") === "text";
      const from = missedThinking ? started : (firstAt ?? started);
      // **不在这里清 requestFirstAt / requestStartedAt**：个别中转会为同一次请求连发多条
      // message_delta（output 是累计值），第二条还要用同一个起点重算耗时。它们由下一次
      // `message_start` 重置、`result` 清掉。
      const ms = from !== undefined && at > from ? at - from : undefined;
      if (ms !== undefined && totals.output > 0) {
        // 先撤掉本次请求之前那条 delta 记进整会话合计 / 本回合合计的贡献：
        // 替换而不是累加（连发多条 message_delta 时不会重复计）。
        const baseDecodeMs = Math.max(0, (prev?.decodeMs ?? 0) - (prev?.requestDecodeMs ?? 0));
        const baseDecodeTokens = Math.max(0, (prev?.decodeTokens ?? 0) - (prev?.requestDecodeTokens ?? 0));
        const baseTurnMs = Math.max(0, (prev?.turnGenMs ?? 0) - (prev?.requestDecodeMs ?? 0));
        const baseTurnTokens = Math.max(0, (prev?.turnGenTokens ?? 0) - (prev?.requestDecodeTokens ?? 0));
        delete next.requestDecodeMs;
        delete next.requestDecodeTokens;
        if (totals.output / (ms / 1000) <= MAX_GENERATION_TPS) {
          next.genMs = ms;
          next.genTokens = totals.output;
          next.speedSamples = pushSpeedSample(prev?.speedSamples, { tokens: totals.output, ms, at });
          next.turnGenMs = baseTurnMs + ms;
          next.turnGenTokens = baseTurnTokens + totals.output;
          // 整会话 decode 累计（对齐 DSH sessionStats 的 decodeMs/decodeTokens）：
          // 跨回合保留、随快照落盘，底栏速度不再有过期问题。
          next.decodeMs = baseDecodeMs + ms;
          next.decodeTokens = baseDecodeTokens + totals.output;
          next.requestDecodeMs = ms;
          next.requestDecodeTokens = totals.output;
        } else {
          // 合并下发，量不出速度：清掉上一次的，别拿旧请求的数冒充这一次。
          // 窗口里已有的真样本照旧留着——它们量的是别的请求，不是这一次。
          delete next.genMs;
          delete next.genTokens;
          // 这次请求之前若有一条 delta 记过贡献，一并撤掉（合计里不留假样本）。
          if (baseDecodeMs > 0) next.decodeMs = baseDecodeMs;
          else delete next.decodeMs;
          if (baseDecodeTokens > 0) next.decodeTokens = baseDecodeTokens;
          else delete next.decodeTokens;
          if (baseTurnMs > 0) next.turnGenMs = baseTurnMs;
          else delete next.turnGenMs;
          if (baseTurnTokens > 0) next.turnGenTokens = baseTurnTokens;
          else delete next.turnGenTokens;
        }
      }
      if (thinking !== undefined) next.thinkingTokens = thinking;
      return next;
    }
    // 逐字增量只用一个信息：这次请求的**第一个 token** 什么时候到（decode 起点）。
    // `--include-partial-messages` 下每个 token 都有一帧，但 token 计数只有
    // `message_delta` 才权威，所以其余增量不必让快照变一次（返回 undefined）。
    if (ev.type === "content_block_delta") {
      if (prev?.requestFirstAt !== undefined) return undefined;
      const delta = ev.delta as Record<string, unknown> | undefined;
      const piece =
        typeof delta?.text === "string"
          ? delta.text
          : typeof delta?.thinking === "string"
            ? delta.thinking
            : typeof delta?.partial_json === "string"
              ? delta.partial_json
              : "";
      // `ping` / `signature_delta` 这类没有正文，不算首字。
      if (!piece) return undefined;
      return {
        ...(prev ?? { contextTokens: 0 }),
        requestFirstAt: at,
        requestFirstKind: delta?.type === "thinking_delta" ? "thinking" : "text",
      };
    }
    return undefined;
  }

  if (m.type === "result") {
    // `result.usage` / `modelUsage` 是**整轮累计**（见文件头）：一轮里几十上百次请求的
    // 输入侧会加在一起，长任务实测累到 900 万，而窗口只有 100 万。它不是任何一次请求的
    // 上下文，所以这里只取「整轮」这一层真正成立的数：窗口、整轮输出、整轮输入、API 耗时；
    // 上下文与命中率保持上一次单次请求（message_start / message_delta）的值。
    const totals = totalsFromUsage(m.usage);
    const apiMs = typeof m.duration_api_ms === "number" ? m.duration_api_ms : undefined;
    // modelUsage 是 { 模型名: { contextWindow, ... } }；多模型时取最后一个（本回合实际用的）。
    let window: number | undefined;
    const modelUsage = m.modelUsage as Record<string, unknown> | undefined;
    if (modelUsage) {
      for (const entry of Object.values(modelUsage)) {
        const w = (entry as Record<string, unknown> | undefined)?.contextWindow;
        if (typeof w === "number" && w > 0) window = w;
      }
    }
    if (!totals && window === undefined && apiMs === undefined) return undefined;
    const known = window ?? prev?.contextWindow;
    // 上一份快照可能已经被累计值污染（旧版本就是这么算的）：窗口这一刻已知，顺手把不可能的
    // 数清掉，否则进度环会一直顶在 100% 上，直到用户刷新页面。
    const context = plausibleContext(prev?.contextTokens ?? 0, known);
    const turnInput = totals ? contextTokens(totals) : undefined;
    const next: UsageSnapshot = {
      ...(prev ?? { contextTokens: 0 }),
      contextTokens: context,
      contextWindow: known,
      outputTokens: totals?.output ?? prev?.outputTokens,
      apiMs: apiMs ?? prev?.apiMs,
    };
    delete next.requestStartedAt;
    delete next.requestFirstAt;
    delete next.requestFirstKind;
    delete next.requestInputTokens;
    delete next.requestStartTotals;
    delete next.requestOutputCounted;
    delete next.requestDecodeMs;
    delete next.requestDecodeTokens;
    // 回合结束：这一轮的生成耗时合计由 `TurnUsage` 带走（normalize 的 applyResult 从
    // 更新前的快照里取），快照里清空，下一轮从 0 重新累。滚动窗口 `speedSamples`
    // 不随回合清 —— 它是「这台机器现在的速度」，跨轮才稳。
    delete next.turnGenMs;
    delete next.turnGenTokens;
    if (turnInput !== undefined) {
      next.turnInputTokens = turnInput;
      // 会话累计：只在本进程里滚（`prev` 在就说明这一路的事件都看到了）。`prev` 空着
      // 说明这是刚接上的半场，宁可不给数，也不要给一个从 0 起跳的假总量。
      if (prev) {
        // `result.usage` 是本回合的权威汇总：流式阶段按请求攒下的即时累计（`turnCounted*`）
        // 在这里被它取代，**不能相加**，否则同一批 token 会被算两遍。
        //
        // **有基线就从基线起算**（`turnBase*`）：回合中途重读转录会把会话累计换成
        // 整份 fold，它已经含着这一轮已落盘的请求，直接往上加就是这一轮算两遍
        // （实测底栏 23.9M 而轮末小字 20.3M）。基线是「本轮开始时的会话累计」，
        // 拿它加整轮恒等于「不含本轮的那份 + 本轮」，与中途重读无关。
        // 没有基线（老快照 / 没走 message_start 的路径）退回原来的加法。
        const baseIn = prev.turnBaseInputTokens;
        const baseOut = prev.turnBaseOutputTokens;
        next.sessionInputTokens =
          (baseIn !== undefined ? baseIn : (prev.sessionInputTokens ?? 0)) + turnInput;
        if (totals) {
          next.sessionOutputTokens =
            (baseOut !== undefined ? baseOut : (prev.sessionOutputTokens ?? 0)) + totals.output;
        }
      }
    } else if (prev && totals === undefined) {
      // 这条 result 没带 `usage`（中断 / 进程收尾时常见，有的版本只给 modelUsage）。
      // 那一轮**确实发过请求**，流式阶段按请求攒下的即时累计就是唯一的数：并进会话
      // 累计再清掉，别把它留在 `turnCounted*` 里——下一轮的即时累计会接着往上加，
      // 弹层里「合计 / 输入 / 输出」在整轮里都虚高上一轮那一截（复现过：1000 + 2000
      // 报成 3000）。并进去而不是直接丢，是因为那些 token 真的花掉了。
      // 基线同理（见上面那段）。
      next.sessionInputTokens =
        (prev.turnBaseInputTokens ?? prev.sessionInputTokens ?? 0) + (prev.turnCountedInputTokens ?? 0);
      next.sessionOutputTokens =
        (prev.turnBaseOutputTokens ?? prev.sessionOutputTokens ?? 0) + (prev.turnCountedOutputTokens ?? 0);
    }
    // 回合结束，即时累计一律清空（不管上面走了哪条分支）：它的生命周期就是「一个回合」。
    delete next.turnCountedInputTokens;
    delete next.turnCountedOutputTokens;
    // 基线同样只属于「一个回合」：留着会让下一轮的 result 从上一轮的基线起算。
    delete next.turnBaseInputTokens;
    delete next.turnBaseOutputTokens;
    if (context === 0) {
      // 明细与命中率都是从那个不可能的上下文算出来的，一起摘掉。
      delete next.cacheHitRate;
      delete next.inputTokens;
      delete next.cacheReadTokens;
      delete next.cacheCreationTokens;
    }
    const thinking = thinkingTokensOf(m.usage) ?? prev?.thinkingTokens;
    if (thinking !== undefined) next.thinkingTokens = thinking;
    return next;
  }

  return undefined;
}

/**
 * 转录里这条 user 行是「用户的提问」（一轮的开始），而不是工具回包 / 命令回显 / 注入行。
 *
 * 判定在 `transcriptRows.isPromptRow`：原先这里自己写了一份，只挡 tool_result 与
 * 命令回显，`<task-notification>` 与附图注解会被当成提问（把上一轮的 token 结算掉）。
 * 与 `normalize` 共用同一份，别在本地另写。
 */
function isPromptLine(m: Record<string, unknown>): boolean {
  return isPromptRow(m);
}

/**
 * 从 claude 转录（jsonl 行）还原一次用量快照。
 *
 * 为什么需要它：页面重开 / 切回旧对话时 WS 上没有实时事件，store 里的快照是空的，
 * 底部那行统计就消失了。转录里其实都有：
 *   - `assistant` 行的 `message.usage`：那次请求的 input/cache/output；
 *   - `api-request` 行是请求发出时刻、`assistant` 行是回复落盘时刻，两者之差就是这次
 *     请求的**墙钟**耗时（实测慢速 mock：sleep 1.5s → 差值 1517ms）；
 *   - `cost-state` 行（只在 print 模式出现）作为兜底：累计 API 耗时取相邻差值。
 * 窗口转录里没有，由调用方用设置里的模型窗口兜底。
 *
 * 口径与实时路径对齐：上下文取**最后一次请求**；「本轮输入 / 输出 / API 耗时」是本轮
 * 所有请求之和（= `result.usage` / `duration_api_ms` 的口径）；会话累计是全转录求和。
 *
 * **这里不给生成速度（`genMs` / `genTokens`）**：转录只落到「回复写完了」这一刻，
 * 没有第一个 token 的时间，`api-request` → `assistant` 含着首字延迟。拿它当 tok/s 的
 * 分母，同一个对话「实时看 200、刷新后 60」，正是速度计看起来不准的一半原因。
 * 实测值随快照持久化（`PATCH /api/conversations {usage}`），重开对话由 `mergeUsage`
 * 优先取那份；转录这边只报 token 与墙钟耗时。
 */
/**
 * `usageFromTranscript` 的选项。
 *
 * `partial`：拿到的 `lines` 只是转录的**一页**（默认分页只回最近 8 轮），不是整份。
 * 此时「会话累计」只覆盖这一页，**绝不能当成会话总量返回**——否则它会作为
 * `live.sessionInputTokens` 覆盖掉持久化快照里那份完整的值（见 mergeUsage），
 * 界面上的累计消耗会凭空掉到三分之一（实测 105.3M → 30.6M）。
 * 打开一条老对话后 `openConversation` 传的就是分页结果。
 */
export interface UsageFromTranscriptOptions {
  partial?: boolean;
}

/**
 * 从转录行还原用量快照。
 *
 * 两个口径要分清：
 *   - **「最近一次请求」与「本回合」**（上下文占用、缓存命中、本轮输出）只看尾巴，
 *     一页就够，分页不影响；
 *   - **「会话累计」**（`sessionInputTokens` / `sessionOutputTokens`）必须覆盖整份
 *     转录。分页时（`opts.partial`）一律不产出这两个字段，让持久化快照里那份完整的
 *     值兜底；持久化那份也没有时（老对话第一次在新版本里打开）界面宁可不显示累计，
 *     也不要显示一个只有零头的假数字。
 */
export function usageFromTranscript(
  lines: unknown[],
  interjectedUUIDs?: readonly string[],
  opts: UsageFromTranscriptOptions = {},
): UsageSnapshot | undefined {
  let lastTotals: UsageTotals | undefined;
  let thinking: number | undefined;
  let prevApiMs = 0;
  let apiMsFromCost: number | undefined;
  let lastRequestAt: number | undefined;
  // 最后一轮：从最后一条提问行起算，遇到提问就清零。
  let turnInput = 0;
  let turnOutput = 0;
  let turnApiMs = 0;
  // 会话累计：所有请求之和（主转录已经滤掉 sidechain，不会混进子代理）。
  let sessionInput = 0;
  let sessionOutput = 0;
  let window: number | undefined;
  // 最近一次压缩之后上下文有多大（`compact_boundary` 的 `post_tokens`）。
  //
  // 上下文占用只认「最近一次请求的输入侧」，而压缩不是一次请求：压缩完到下一次请求
  // 之间，快照里还留着压缩前那个数（实测 368.9K / 1M，压缩后实际只剩 9.0K）。
  // 用户看到的就是「压了上下文，占用却没小」。后面只要发过请求就清掉它——那次请求的
  // 输入侧才是新的真实值。
  let compactedTokens: number | undefined;
  // 插话不切轮：它并进当前回合，不是新的一轮。名单来自宿主机记账
  // （`interjected_uuids`），不做推断——见 transcriptRows.interjectedPromptRows。
  const interjected = interjectedPromptRows(lines, interjectedUUIDs);
  // **同一条消息在转录里会出现好几行**：CLI 按内容块一行一行写，每行都带着
  // **整条 message 的 usage**（实测一份转录 546 条 assistant 行只有 327 个
  // `message.id`，同一条最多重复 4 次，usage 逐字相同）。不去重的话，回放算出来的
  // 「本轮消耗」是真实值的 1.5–2.3 倍——实时看 1.4M、刷新之后变成 2.6M（用户截图报的
  // 就是这个）。实时路径不受影响：它按 `result.usage` 的整轮汇总累加，CLI 那边已经
  // 去重过了。
  //
  // 键是 `message.id`（与后端 `subagentTotalTokens` 同一套去重口径）；没有 id 的
  // 老转录照旧逐行累加——宁可多算，也不能把整段历史的用量判成 0。
  const seenMessages = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || typeof line !== "object") continue;
    const m = line as Record<string, unknown>;
    const ts = typeof m.timestamp === "string" ? Date.parse(m.timestamp) : NaN;
    if (m.type === "api-request") {
      if (Number.isFinite(ts)) lastRequestAt = ts;
    } else if (m.type === "system" && m.subtype === "compact_boundary") {
      const post = compactMetaOf(m).postTokens;
      if (post !== undefined && post > 0) compactedTokens = post;
    } else if (m.type === "user") {
      // 后台任务的唤醒通知是**新的一轮**（与 `normalize.turnsFromTranscript` 同一口径：
      // CLI 的 turnIndex 在这里递增）。不切的话，「本轮消耗」会把等待子代理的那几段
      // 一起算进来——界面上就是「本轮 87.2M tok」这种把四次唤醒加在一起的天文数字。
      const wake = isTaskNotification(messageTextOf(m.message));
      if (!wake && !isPromptLine(m)) continue;
      // 插话并进当前回合，不重置「本轮」的累计（与 `normalize.turnsFromTranscript` 同一口径）。
      if (!wake && interjected.has(index)) continue;
      turnInput = 0;
      turnOutput = 0;
      turnApiMs = 0;
    } else if (m.type === "assistant") {
      const usage = (m.message as Record<string, unknown> | undefined)?.usage;
      const t = totalsFromUsage(usage);
      const th = thinkingTokensOf(usage);
      if (th !== undefined) thinking = th;
      // 请求结束就要清掉起点，否则下一条 assistant 会算出一条跨两次请求的耗时。
      const requestMs =
        lastRequestAt !== undefined && Number.isFinite(ts) && ts >= lastRequestAt ? ts - lastRequestAt : undefined;
      lastRequestAt = undefined;
      if (!t) continue;
      // 同一条消息的后续内容块行：上下文与 thinking 照旧更新（它们描述的是「最近一次
      // 请求」，重复写一遍是同一个值），但累计值不能再加一遍。
      const id = messageID(m);
      const counted = id !== undefined && seenMessages.has(id);
      if (id !== undefined) seenMessages.add(id);
      lastTotals = t;
      // 真的发过一次请求：它的输入侧才是新的上下文，压缩留下的那个数作废。
      compactedTokens = undefined;
      if (counted) continue;
      turnInput += contextTokens(t);
      turnOutput += t.output;
      sessionInput += contextTokens(t);
      sessionOutput += t.output;
      if (requestMs !== undefined) turnApiMs += requestMs;
    } else if (m.type === "cost-state") {
      if (typeof m.totalAPIDuration === "number") {
        // 每条 cost-state 都是累计值：与本条之前的差值才是「最近一回合」的 API 耗时。
        apiMsFromCost = Math.max(0, m.totalAPIDuration - prevApiMs);
        prevApiMs = m.totalAPIDuration;
      }
      const modelUsage = m.modelUsage as Record<string, unknown> | undefined;
      if (modelUsage) {
        for (const entry of Object.values(modelUsage)) {
          const w = (entry as Record<string, unknown> | undefined)?.contextWindow;
          if (typeof w === "number" && w > 0) window = w;
        }
      }
    }
  }
  const apiMs = turnApiMs > 0 ? turnApiMs : apiMsFromCost;
  // 压缩之后还没发过新请求：上下文占用按压缩后的实际大小报（见上面 compactedTokens）。
  const compacted = compactedTokens !== undefined;
  if (!lastTotals && apiMs === undefined && !compacted) return undefined;
  // 分页拿到的一页**不能冒充会话累计**：那会让 mergeUsage 用「只有零头」的 live 值
  // 覆盖掉持久化快照里完整的会话总量（实测打开老对话后 105.3M 掉到 30.6M）。
  // 「最近一次请求」与「本回合」这两档只看尾巴，一页足够，照常返回。
  const sessionTotals = !opts.partial;
  return {
    contextTokens: compacted ? compactedTokens! : lastTotals ? contextTokens(lastTotals) : 0,
    // 命中率与三项明细描述的是「最近一次请求」，压缩之后它们已经过时，不给。
    cacheHitRate: compacted ? undefined : lastTotals ? cacheHitRate(lastTotals) : undefined,
    ...(compacted || !lastTotals ? {} : inputParts(lastTotals)),
    outputTokens: turnOutput,
    turnInputTokens: turnInput,
    ...(sessionTotals
      ? {
          sessionInputTokens: sessionInput || undefined,
          sessionOutputTokens: sessionOutput || undefined,
        }
      : {}),
    thinkingTokens: thinking,
    apiMs,
    contextWindow: window,
  };
}

/** 两个可选数字取较大者；都没给时保持 undefined。 */
function maxNumber(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/**
 * 丢掉被判定为「累加值」的上下文与它派生出来的明细，只留下窗口 / 输出 / 消耗 / 耗时
 * 这些与「单次请求的上下文」无关、仍然成立的信息。
 */
function withoutContext(snap: UsageSnapshot): UsageSnapshot {
  return {
    contextTokens: 0,
    contextWindow: snap.contextWindow,
    outputTokens: snap.outputTokens,
    turnInputTokens: snap.turnInputTokens,
    sessionInputTokens: snap.sessionInputTokens,
    sessionOutputTokens: snap.sessionOutputTokens,
    genMs: snap.genMs,
    genTokens: snap.genTokens,
    decodeMs: snap.decodeMs,
    decodeTokens: snap.decodeTokens,
    speedSamples: snap.speedSamples,
    turnGenMs: snap.turnGenMs,
    turnGenTokens: snap.turnGenTokens,
    thinkingTokens: snap.thinkingTokens,
    apiMs: snap.apiMs,
    deltaReportsInput: snap.deltaReportsInput,
  };
}

/**
 * 合并两份快照：转录回放给的是「最近一次请求」的 token 数（更准），
 * 持久化那份补上转录里没有的 API 耗时与上下文窗口。
 *
 * **速度只认实测值**（`decodeMs` / `decodeTokens` / `genMs` / `speedSamples` /
 * `turnGenMs`）：转录里只有 `api-request` → `assistant` 的时间差，含首字延迟，
 * 拿去当生成速度正是那个「一刷新就变小一半」的来源（见 `usageFromTranscript`）。
 * 整会话 decode 累计两边都可能带着（后端落盘 / 前端流式），取较大值。
 */
export function mergeUsage(
  persisted: UsageSnapshot | undefined,
  live: UsageSnapshot | undefined,
): UsageSnapshot | undefined {
  if (!persisted) return live;
  // 持久化那份可能是旧版本按 `result.usage`（整轮累计）写下来的，长任务里能到几百万：
  // 超过窗口就只保留窗口/耗时/输出，别把不可能的数字又画回界面上。
  const known = live?.contextWindow ?? persisted.contextWindow;
  const base =
    plausibleContext(persisted.contextTokens, known) === persisted.contextTokens
      ? persisted
      : withoutContext(persisted);
  if (!live) return base;
  return {
    contextTokens: live.contextTokens || base.contextTokens,
    cacheHitRate: live.cacheHitRate ?? base.cacheHitRate,
    inputTokens: live.inputTokens ?? base.inputTokens,
    cacheReadTokens: live.cacheReadTokens ?? base.cacheReadTokens,
    cacheCreationTokens: live.cacheCreationTokens ?? base.cacheCreationTokens,
    outputTokens: live.outputTokens ?? base.outputTokens,
    turnInputTokens: live.turnInputTokens ?? base.turnInputTokens,
    sessionInputTokens: live.sessionInputTokens ?? base.sessionInputTokens,
    sessionOutputTokens: live.sessionOutputTokens ?? base.sessionOutputTokens,
    // 基线是**本轮开始那一刻**的会话累计，重读转录不该改它（fold 会把
    // `session*Tokens` 换成「含本轮已落盘量」的值，基线必须留着原值，`result`
    // 到达时才能算出正确总量）。live 带着基线就用 live 的——`refreshHistoryAfterAttach`
    // 的第二次 merge 里 live 是内存快照，基线在那边。
    turnBaseInputTokens: live.turnBaseInputTokens ?? base.turnBaseInputTokens,
    turnBaseOutputTokens: live.turnBaseOutputTokens ?? base.turnBaseOutputTokens,
    genMs: base.genMs ?? live.genMs,
    genTokens: base.genTokens ?? live.genTokens,
    // 整会话 decode 累计取较大值：两边都是同一会话的单调累计（后端落盘那份、
    // 前端流式期间记的那份），谁带着更新的一笔就用谁，不会因为合并倒退。
    decodeMs: maxNumber(base.decodeMs, live.decodeMs),
    decodeTokens: maxNumber(base.decodeTokens, live.decodeTokens),
    // 正在进行的那次请求的贡献标记跟着 live 走：丢了它，同一次请求的后续
    // message_delta 会把前一条的耗时再加一遍（见 requestDecodeMs 的注释）。
    requestDecodeMs: live.requestDecodeMs ?? base.requestDecodeMs,
    requestDecodeTokens: live.requestDecodeTokens ?? base.requestDecodeTokens,
    // 样本取并集：两边都可能带来对方没有的那几次请求（持久化的是上次落盘的，
    // live 可能是这一轮刚量的）。整份替换会让速度计在一方为空时抖一下。
    speedSamples: mergeSpeedSamples(base.speedSamples, live.speedSamples),
    turnGenMs: base.turnGenMs ?? live.turnGenMs,
    turnGenTokens: base.turnGenTokens ?? live.turnGenTokens,
    thinkingTokens: live.thinkingTokens ?? base.thinkingTokens,
    apiMs: live.apiMs ?? base.apiMs,
    contextWindow: live.contextWindow ?? base.contextWindow,
    // 上游「delta 报真实输入」是会话级特征，重读转录/刷新页面后仍要知道；
    // 丢掉它会让刷新后第一条请求又拿 start 估算值把上下文占用跳一下。
    deltaReportsInput: live.deltaReportsInput ?? base.deltaReportsInput,
  };
}
