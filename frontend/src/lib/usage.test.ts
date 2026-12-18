import { describe, expect, it } from "vitest";
import {
  binaryTokenText,
  cacheHitRate,
  compactMetaOf,
  contextPercent,
  contextTokens,
  formatCacheHit,
  formatSpeed,
  formatTokens,
  messageID,
  messageTokens,
  sessionTotals,
  throughput,
  totalsFromUsage,
  usageFromResult,
} from "./usage";

// 真实帧抓到的 usage 形状（2.1.325 实测）。
const RESULT_USAGE = {
  input_tokens: 12,
  cache_creation_input_tokens: 300,
  cache_read_input_tokens: 9000,
  output_tokens: 7,
};

describe("usage totals", () => {
  it("把 CLI 的 usage 折成驼峰字段", () => {
    expect(totalsFromUsage(RESULT_USAGE)).toEqual({ input: 12, cacheRead: 9000, cacheCreation: 300, output: 7 });
  });

  it("全零或形状不对时返回 undefined（不显示假的 0）", () => {
    expect(totalsFromUsage(undefined)).toBeUndefined();
    expect(totalsFromUsage({})).toBeUndefined();
    expect(totalsFromUsage({ input_tokens: 0, output_tokens: 0 })).toBeUndefined();
  });

  it("上下文 = 输入侧总量，命中率 = 命中 / 输入侧", () => {
    const totals = totalsFromUsage(RESULT_USAGE)!;
    expect(contextTokens(totals)).toBe(9312);
    expect(cacheHitRate(totals)).toBeCloseTo(9000 / 9312, 5);
    expect(cacheHitRate({ input: 0, cacheRead: 0, cacheCreation: 0, output: 0 })).toBeUndefined();
    expect(contextPercent(contextTokens(totals), 200000)).toBe(5);
    expect(contextPercent(0, 200000)).toBeUndefined();
    expect(contextPercent(9312, undefined)).toBeUndefined();
    // 超过窗口也只画到 100%。
    expect(contextPercent(300_000, 200_000)).toBe(100);
  });

  // 高命中率区间整数没有分辨力：99.2% 与 99.9% 都挤成 99%，看不出缓存吃满没有。
  it("缓存命中率 ≥99% 保留一位小数，其余取整", () => {
    expect(formatCacheHit(9000 / 9312)).toBe("97%");
    expect(formatCacheHit(0.985)).toBe("99%"); // 98.5 未到 99，取整
    expect(formatCacheHit(0.992)).toBe("99.2%");
    expect(formatCacheHit(0.9994)).toBe("99.9%");
    // 四舍五入到 100.0 的照旧写 100%，不画一个假的精确度。
    expect(formatCacheHit(0.9996)).toBe("100%");
    expect(formatCacheHit(1)).toBe("100%");
    expect(formatCacheHit(0)).toBe("0%");
  });

  // token 是十进制计数：厂商说的「1M 上下文」就是 1,000,000，`context_length` 回来的
  // 也多是十进制值。拿 1024 去除会把 1M 显示成 976.6K，与设置里填的数对不上。
  it("token 数用 K/M 紧凑写法（1000 进位）", () => {
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1000)).toBe("1K");
    expect(formatTokens(9312)).toBe("9.3K");
    expect(formatTokens(62_100_000)).toBe("62.1M");
    // 厂商声明的窗口按原样换算：1M → 1M，而不是 976.6K。
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(300_000)).toBe("300K");
  });

  // 有些模型按 MiB 声明窗口（DeepSeek 官方的 1048576 就是 1MiB）。这类值按 1000 制
  // 除会得到 1.05M / 262.1K——既不整齐也和厂商文档对不上，所以先认 2 的幂次。
  it("2 的幂次的窗口按 1024 认，显示成整齐的 1M / 256K", () => {
    expect(formatTokens(1_048_576)).toBe("1M");
    expect(formatTokens(262_144)).toBe("256K");
    expect(formatTokens(2_097_152)).toBe("2M");
    expect(formatTokens(131_072)).toBe("128K");
    expect(formatTokens(524_288)).toBe("512K");
    expect(binaryTokenText(1_048_576)).toBe("1M");
    expect(binaryTokenText(1_000_000)).toBeUndefined();
  });

  it("混合值（1000×1024）不该被认成 2 的幂次：1024000 / 1024 = 1000K，那个写法谁都不认识。", () => {
    expect(binaryTokenText(1_024_000)).toBeUndefined();
    expect(formatTokens(1_024_000)).toBe("1M");
    expect(formatTokens(1024)).toBe("1K");
  });

  it("十亿级用 B 一档", () => {
    expect(formatTokens(1_200_000_000)).toBe("1.2B");
    expect(formatTokens(1_000_000_000)).toBe("1B");
    expect(formatTokens(999_999_999)).toBe("1000M");
  });
});

describe("host 用量投影的派生值", () => {
  it("会话累计只读 host fold 出来的 session*Tokens", () => {
    expect(sessionTotals({ contextTokens: 1000, sessionInputTokens: 2_000_000, sessionOutputTokens: 20_000 })).toEqual({
      input: 2_000_000,
      output: 20_000,
      total: 2_020_000,
    });
    expect(sessionTotals(undefined)).toEqual({ input: 0, output: 0, total: 0 });
    expect(sessionTotals({ contextTokens: 0 })).toEqual({ input: 0, output: 0, total: 0 });
  });

  it("tok/s = 整会话 decodeTokens ÷ decodeMs", () => {
    expect(throughput({ contextTokens: 0, decodeMs: 4000, decodeTokens: 840 })).toBeCloseTo(210, 5);
    expect(throughput({ contextTokens: 0, decodeMs: 0, decodeTokens: 840 })).toBeUndefined();
    expect(throughput({ contextTokens: 0, decodeMs: 4000 })).toBeUndefined();
    expect(throughput(undefined)).toBeUndefined();
  });

  it("速度文本 ≥10 取整、<10 留一位小数", () => {
    expect(formatSpeed(210.4)).toBe("210");
    expect(formatSpeed(9.96)).toBe("10");
    expect(formatSpeed(3.44)).toBe("3.4");
    expect(formatSpeed(0)).toBe("0");
  });
});

describe("usageFromResult", () => {
  const RESULT = {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_api_ms: 22,
    usage: { ...RESULT_USAGE, output_tokens_details: { thinking_tokens: 3 } },
    modelUsage: {
      "claude-sonnet-4-5": { contextWindow: 200_000 },
    },
  };

  it("给出本轮消耗（输入含缓存 + 输出）、API 耗时、思考 token 与窗口", () => {
    const snap = usageFromResult(RESULT)!;
    expect(snap.turnInputTokens).toBe(9312);
    expect(snap.outputTokens).toBe(7);
    expect(snap.apiMs).toBe(22);
    expect(snap.thinkingTokens).toBe(3);
    expect(snap.contextWindow).toBe(200_000);
    // result 的 usage 是整轮累计，不是上下文占用；占用由 host 投影给。
    expect(snap.contextTokens).toBe(0);
    expect(snap.sessionInputTokens).toBeUndefined();
  });

  it("思考 token 为 0 时不写字段；缺 usage 但只有耗时也返回快照", () => {
    const noThink = usageFromResult({
      type: "result",
      usage: { ...RESULT_USAGE, output_tokens_details: { thinking_tokens: 0 } },
    })!;
    expect(noThink.thinkingTokens).toBeUndefined();
    const durationOnly = usageFromResult({ type: "result", duration_api_ms: 500 })!;
    expect(durationOnly.apiMs).toBe(500);
    expect(durationOnly.turnInputTokens).toBeUndefined();
  });

  it("不认识的消息返回 undefined", () => {
    expect(usageFromResult({ type: "assistant" })).toBeUndefined();
    expect(usageFromResult({ type: "stream_event", event: { type: "message_start" } })).toBeUndefined();
    expect(usageFromResult(null)).toBeUndefined();
  });
});

describe("compactMetaOf", () => {
  it("实时帧 snake_case 与转录 camelCase 两种写法都认", () => {
    expect(
      compactMetaOf({ compact_metadata: { trigger: "auto", pre_tokens: 100, post_tokens: 20 } }),
    ).toEqual({ trigger: "auto", preTokens: 100, postTokens: 20 });
    expect(compactMetaOf({ compactMetadata: { trigger: "manual", preTokens: 300, postTokens: 30 } })).toEqual({
      trigger: "manual",
      preTokens: 300,
      postTokens: 30,
    });
    expect(compactMetaOf({})).toEqual({ trigger: "" });
  });
});

// 子代理列表上的实时 token：镜像 CLI 的 `subagent_tokens`（最后一次请求的 prompt + output）。
describe("messageTokens / messageID", () => {
  const assistant = (usage: Record<string, number> | undefined, over: Record<string, unknown> = {}) => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "hi" }], usage },
    ...over,
  });

  it("prompt（含缓存）+ output，与 CLI 同口径", () => {
    expect(
      messageTokens(
        assistant({ input_tokens: 300, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 700, output_tokens: 500 }),
      ),
    ).toBe(10_500);
    // output 为 0 的帧不算（流式中间态 / 工具预填充）。
    expect(messageTokens(assistant({ input_tokens: 300, output_tokens: 0 }))).toBeUndefined();
    expect(messageTokens({ type: "user" })).toBeUndefined();
    expect(messageTokens(null)).toBeUndefined();
  });

  it("messageID 取 assistant 帧的 message.id", () => {
    expect(messageID({ type: "assistant", message: { id: "msg_1" } })).toBe("msg_1");
    expect(messageID({ type: "assistant", message: {} })).toBeUndefined();
    expect(messageID({ type: "user", message: { id: "msg_1" } })).toBeUndefined();
  });
});
