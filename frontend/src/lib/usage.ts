// 用量展示：host 侧用量投影的类型与格式化。
//
// 口径（对齐 DSH 的 host 投影）：
//   - **上下文占用 / 会话累计 / 缓存明细**由后端从**已结算的请求**折出并落盘
//     （`gateway/usage_state.go`：把一条流里的 message_start + message_delta usage
//     按字段合并、到 message_stop 才结算；`compact_boundary` 直接改写占用；
//     `result.modelUsage` 补窗口）。前端只消费 host 下发的 `UsageSnapshot`，
//     不再从流式 `message_start` 的估算值里推算——那种值会把 base64 图片按字符数
//     估成几十万 token，刷新/重连丢状态后还会把 34% 的占用顶成 80%。
//   - **本轮消耗**（回答下面那行「本轮 X tok」）来自 `result.usage`（整轮汇总）
//     或转录里各 assistant 行的 usage（按 message.id 去重），口径见
//     `usageFromResult` 与 `normalize/transcript.ts`。
//   - 只有「一次请求的原始 numbers」在这里解析（`totalsFromUsage` 等），派生指标
//     （百分比、tok/s、缓存命中率）由前端按窗口与耗时现算，不编造 CLI 没给的数。

/** 一次请求的 token 用量（字段名与 CLI 一致，这里转成驼峰）。 */
export interface UsageTotals {
  input: number;
  cacheRead: number;
  cacheCreation: number;
  output: number;
}

/**
 * 一条对话的用量快照。
 *
 * 两种来源共用这个类型：
 *   - **host 投影**（底栏 / 用量弹层）：上下文占用、缓存明细、会话累计、decode 统计；
 *   - **本轮用量**（回答下面那行 / 转录回放）：`turnInputTokens` + `outputTokens` + `apiMs`。
 */
export interface UsageSnapshot {
  /** 最近一次已结算请求的输入侧 token 总量 = 上下文占用（host 投影）。 */
  contextTokens: number;
  /** 模型上下文窗口；CLI 没给时为空（前端还会用设置里声明的窗口覆盖）。 */
  contextWindow?: number;
  /** 最近一次请求的缓存命中率 0..1（host 投影）。 */
  cacheHitRate?: number;
  /** 最近一次请求的输入侧明细：新输入 / 命中缓存 / 新建缓存（host 投影）。 */
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** 会话累计消耗：所有已发生请求的输入侧 / 输出合计（host fold 整份转录）。 */
  sessionInputTokens?: number;
  sessionOutputTokens?: number;
  /**
   * host 侧持久化的整会话生成统计（首 token → message_delta 的耗时与输出之和）。
   * 底栏 tok/s = `decodeTokens ÷ (decodeMs / 1000)`，重启 / 重开之后仍是同一个数。
   */
  decodeMs?: number;
  decodeTokens?: number;
  /** 本轮输入侧合计（result.usage / 转录本回合所有请求之和）。 */
  turnInputTokens?: number;
  /** 本轮输出合计（与 `turnInputTokens` 配套）。 */
  outputTokens?: number;
  /** 最近一回合的 API 耗时（`result.duration_api_ms` / 转录墙钟差值）。 */
  apiMs?: number;
  /** 输出里用于思考的 token；CLI 没给（或为 0）时为空。 */
  thinkingTokens?: number;
  /** host 投影最后变更时刻（unix 毫秒）：用来忽略迟到的旧快照。 */
  updatedAt?: number;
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

/**
 * 底栏速度计读数（tok/s）：**整会话**的 Σ输出 ÷ Σ生成耗时（`decodeTokens ÷ decodeMs`）。
 *
 * 对齐 DSH 的 `sessionStats` 投影：分母只算 decode（第一个 token → `message_delta`，
 * 不含首字延迟），分子分母按整个会话累加、由 host 落盘、不设 TTL。重启 / 隔天重开
 * 之后还是同一个数。
 */
export function throughput(snap: UsageSnapshot | undefined): number | undefined {
  if (!snap?.decodeMs || snap.decodeMs <= 0 || !snap.decodeTokens || snap.decodeTokens <= 0) return undefined;
  return snap.decodeTokens / (snap.decodeMs / 1000);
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
 * 会话累计（输入 / 输出 / 合计）。
 *
 * 由 host 从整份转录 fold 出来（`sessionInputTokens` / `sessionOutputTokens`），
 * 与客户端加载了几页转录无关；首轮还没结束、转录里还没有已结算请求时为空。
 */
export function sessionTotals(snap: UsageSnapshot | undefined): {
  input: number;
  output: number;
  total: number;
} {
  const input = snap?.sessionInputTokens ?? 0;
  const output = snap?.sessionOutputTokens ?? 0;
  return { input, output, total: input + output };
}

/**
 * 从 `result` 帧还原**本轮消耗**（回答下面那行「本轮 X tok」/ 转录回放共用形状）。
 *
 * `result.usage` 是整轮累计（SDK 的 per-turn 汇总），不是上下文占用：
 *   - `turnInputTokens` / `outputTokens` 是本轮消耗；
 *   - `apiMs` 是 `duration_api_ms`；
 *   - `contextWindow` 来自 `modelUsage`（窗口提示，底栏分母仍可由设置覆盖）。
 * 上下文占用 / 会话累计由 host 投影负责，不从这里取。
 */
export function usageFromResult(m: unknown): UsageSnapshot | undefined {
  if (!m || typeof m !== "object") return undefined;
  const r = m as Record<string, unknown>;
  if (r.type !== "result") return undefined;
  const totals = totalsFromUsage(r.usage);
  const apiMs = typeof r.duration_api_ms === "number" ? r.duration_api_ms : undefined;
  let window: number | undefined;
  const modelUsage = r.modelUsage as Record<string, unknown> | undefined;
  if (modelUsage) {
    for (const entry of Object.values(modelUsage)) {
      const w = (entry as Record<string, unknown> | undefined)?.contextWindow;
      if (typeof w === "number" && w > 0) window = w;
    }
  }
  if (!totals && window === undefined && apiMs === undefined) return undefined;
  const thinking = thinkingTokensOf(r.usage);
  return {
    contextTokens: 0,
    ...(window !== undefined ? { contextWindow: window } : {}),
    ...(totals
      ? {
          turnInputTokens: contextTokens(totals),
          outputTokens: totals.output,
          inputTokens: totals.input,
          cacheReadTokens: totals.cacheRead,
          cacheCreationTokens: totals.cacheCreation,
        }
      : {}),
    ...(apiMs !== undefined ? { apiMs } : {}),
    ...(thinking !== undefined ? { thinkingTokens: thinking } : {}),
  };
}
