import { describe, expect, it } from "vitest";
import {
  applyUsageMessage,
  binaryTokenText,
  mergeSpeedSamples,
  mergeUsage,
  settleTurnUsage,
  messageTokens,
  usageFromTranscript,
  cacheHitRate,
  contextPercent,
  contextTokens,
  formatCacheHit,
  formatSpeed,
  formatTokens,
  sessionTotals,
  throughput,
  tokensPerSecond,
  totalsFromUsage,
  turnThroughput,
} from "./usage";

// 下面两条是 2.1.325 实测抓到的真实帧（本地 mock API，一个 7 token 的回合）。
const MESSAGE_START = {
  type: "stream_event",
  event: {
    type: "message_start",
    message: {
      id: "msg_1",
      model: "claude-sonnet-4-5",
      usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 1 },
    },
  },
};

const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 1,
  duration_ms: 341,
  duration_api_ms: 22,
  total_cost_usd: 0.003966,
  usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 7 },
  modelUsage: {
    "claude-sonnet-4-5": { inputTokens: 12, outputTokens: 7, cacheReadInputTokens: 9000, contextWindow: 200000, maxOutputTokens: 32000 },
  },
};

describe("usage totals", () => {
  it("把 CLI 的 usage 折成驼峰字段", () => {
    expect(totalsFromUsage(RESULT.usage)).toEqual({ input: 12, cacheRead: 9000, cacheCreation: 300, output: 7 });
  });

  it("全零或形状不对时返回 undefined（不显示假的 0）", () => {
    expect(totalsFromUsage(undefined)).toBeUndefined();
    expect(totalsFromUsage({})).toBeUndefined();
    expect(totalsFromUsage({ input_tokens: 0, output_tokens: 0 })).toBeUndefined();
  });

  it("上下文 = 输入侧总量，命中率 = 命中 / 输入侧", () => {
    const totals = totalsFromUsage(RESULT.usage)!;
    expect(contextTokens(totals)).toBe(9312);
    expect(cacheHitRate(totals)).toBeCloseTo(9000 / 9312, 5);
    expect(contextPercent(contextTokens(totals), 200000)).toBe(5);
    expect(contextPercent(0, 200000)).toBeUndefined();
    expect(contextPercent(9312, undefined)).toBeUndefined();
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

  it("tok/s 用输出 token ÷ API 耗时；缺耗时返回 undefined", () => {
    expect(tokensPerSecond(7, 22)).toBeCloseTo(318.18, 1);
    expect(tokensPerSecond(7, 0)).toBeUndefined();
    expect(tokensPerSecond(7, undefined)).toBeUndefined();
    expect(tokensPerSecond(0, 22)).toBeUndefined();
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

  // 有些模型按 MiB 声明窗口（DeepSeek 官方的 1048576 就是 1MiB）。这类值用 1000 制
  // 除会得到 1.05M / 262.1K，既不整齐也和厂商文档对不上，所以先认 2 的幂次。
  it("2 的幂次的窗口按 1024 认，显示成整齐的 1M / 256K", () => {
    expect(formatTokens(1_048_576)).toBe("1M");
    expect(formatTokens(262_144)).toBe("256K");
    expect(formatTokens(2_097_152)).toBe("2M");
    expect(formatTokens(131_072)).toBe("128K");
    expect(formatTokens(524_288)).toBe("512K");
    expect(binaryTokenText(1_048_576)).toBe("1M");
    expect(binaryTokenText(1_000_000)).toBeUndefined();
  });

  // 混合值（1000×1024）不该被认成 2 的幂次：1024000 / 1024 = 1000K，那个写法谁都不认识。
  it("不是 2 的幂次的非整千值仍按 1000 制显示", () => {
    expect(binaryTokenText(1_024_000)).toBeUndefined();
    expect(formatTokens(1_024_000)).toBe("1M");
    expect(formatTokens(1024)).toBe("1K");
  });

  // 长任务的会话累计能到十亿级：没有 B 一档时会写成「1144.4M」，三位数加单位难读。
  it("十亿级用 B 一档", () => {
    expect(formatTokens(1_200_000_000)).toBe("1.2B");
    expect(formatTokens(1_000_000_000)).toBe("1B");
    expect(formatTokens(999_999_999)).toBe("1000M");
  });
});

describe("applyUsageMessage", () => {
  it("message_start 给出上下文与缓存命中", () => {
    const snap = applyUsageMessage(undefined, MESSAGE_START)!;
    expect(snap.contextTokens).toBe(9312);
    expect(snap.cacheHitRate).toBeCloseTo(9000 / 9312, 5);
  });

  it("message_start 同时给出输入侧三项明细（新输入 / 新建缓存 / 命中缓存）", () => {
    const snap = applyUsageMessage(undefined, MESSAGE_START)!;
    expect(snap.inputTokens).toBe(12);
    expect(snap.cacheCreationTokens).toBe(300);
    expect(snap.cacheReadTokens).toBe(9000);
  });

  it("message_delta 只更新输出 token，不清掉上下文", () => {
    const start = applyUsageMessage(undefined, MESSAGE_START)!;
    const snap = applyUsageMessage(start, {
      type: "stream_event",
      event: { type: "message_delta", usage: { output_tokens: 7 } },
    })!;
    expect(snap.contextTokens).toBe(9312);
    expect(snap.outputTokens).toBe(7);
  });

  // 自建中转实测：message_start 只有全 0 占位，输入侧 token 落在 message_delta。
  // 以前这里只取 output_tokens，导致整个回合都显示不出上下文占用，只能等 result。
  it("message_delta 带输入侧时更新上下文与缓存命中", () => {
    const snap = applyUsageMessage(undefined, {
      type: "stream_event",
      event: {
        type: "message_delta",
        usage: { cache_creation_input_tokens: 0, cache_read_input_tokens: 1792, input_tokens: 6781, output_tokens: 10 },
      },
    })!;
    expect(snap.contextTokens).toBe(8573);
    expect(snap.cacheHitRate).toBeCloseTo(1792 / 8573, 5);
    expect(snap.outputTokens).toBe(10);
    expect(snap.inputTokens).toBe(6781);
    expect(snap.cacheReadTokens).toBe(1792);
    expect(snap.cacheCreationTokens).toBe(0);
  });

  it("已有快照时，message_delta 的输入侧覆盖旧上下文", () => {
    const start = applyUsageMessage(undefined, MESSAGE_START)!;
    const snap = applyUsageMessage(start, {
      type: "stream_event",
      event: { type: "message_delta", usage: { input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 3 } },
    })!;
    expect(snap.contextTokens).toBe(100);
    expect(snap.outputTokens).toBe(3);
  });

  // 压缩完到下一次请求之间不会再有 usage 帧：不认 compact_boundary 的 post_tokens 的话，
  // 底栏会一直显示压缩前的占用（实测 368704 / 1000000 → 实际 9254）。
  it("compact_boundary 用 post_tokens 改写上下文占用", () => {
    const before = applyUsageMessage(undefined, MESSAGE_START)!;
    const snap = applyUsageMessage(before, {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 368934, post_tokens: 9254 },
    })!;
    expect(snap.contextTokens).toBe(9254);
    // 明细与命中率描述的是上一次请求，压缩之后已经过时，等新请求填回来。
    expect(snap.cacheHitRate).toBeUndefined();
    expect(snap.inputTokens).toBeUndefined();
    expect(snap.cacheReadTokens).toBeUndefined();
  });

  it("compact_boundary 缺 post_tokens 时不动快照", () => {
    const before = applyUsageMessage(undefined, MESSAGE_START)!;
    expect(
      applyUsageMessage(before, { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } }),
    ).toBeUndefined();
  });

  it("压缩后的下一次请求覆盖回真实占用", () => {
    let snap = applyUsageMessage(undefined, MESSAGE_START)!;
    snap = applyUsageMessage(snap, {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 368934, post_tokens: 9254 },
    })!;
    snap = applyUsageMessage(snap, {
      type: "stream_event",
      event: { type: "message_start", message: { usage: { input_tokens: 40, cache_read_input_tokens: 9800, output_tokens: 1 } } },
    })!;
    expect(snap.contextTokens).toBe(9840);
    expect(snap.cacheHitRate).toBeCloseTo(9800 / 9840, 5);
  });

  it("result 补上 contextWindow 与 API 耗时", () => {
    const snap = applyUsageMessage(undefined, RESULT)!;
    expect(snap.contextWindow).toBe(200000);
    expect(snap.apiMs).toBe(22);
    expect(snap.outputTokens).toBe(7);
    // result 的 usage 是整轮累计，不是任何一次请求的上下文：没有单次请求的数据时宁可不显示。
    expect(snap.contextTokens).toBe(0);
  });

  // 长任务实测：一轮 213 次工具调用、3 轮下来 result.usage 累到 9.1M（cache_read 8.9M），
  // 而窗口只有 976.6K。以前把它当上下文占用，进度环直接顶满 100%。
  it("result 的整轮累计不覆盖上一次请求的上下文（长任务被 cache_read 挤爆）", () => {
    const start = applyUsageMessage(undefined, MESSAGE_START)!;
    const snap = applyUsageMessage(start, {
      type: "result",
      subtype: "success",
      duration_api_ms: 772490,
      usage: {
        input_tokens: 144486,
        cache_read_input_tokens: 8_950_000,
        cache_creation_input_tokens: 0,
        output_tokens: 30_600,
      },
      modelUsage: { "cn:deepseek-v4.1-flash": { contextWindow: 1_000_000 } },
    })!;
    expect(snap.contextTokens).toBe(9312);
    expect(snap.cacheReadTokens).toBe(9000);
    expect(snap.cacheHitRate).toBeCloseTo(9000 / 9312, 5);
    expect(contextPercent(snap.contextTokens, snap.contextWindow)).toBe(1);
    // 整轮这一层真正成立的数照旧更新：本回合输出、API 耗时、窗口。
    expect(snap.outputTokens).toBe(30_600);
    expect(snap.apiMs).toBe(772490);
    expect(snap.contextWindow).toBe(1_000_000);
  });

  // tok/s 的旧算法是「整轮输出 ÷ 整轮 API 耗时」：一次 34.7s 的回合里有 4 次请求，
  // 每次的首字延迟都摊在分母上，读出来 70 tok/s，而实际生成速度是它的三倍。
  it("按消息到达时刻量出纯生成速度，不被整轮平均拖慢", () => {
    const started = applyUsageMessage(
      undefined,
      {
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 410, cache_read_input_tokens: 10_400, output_tokens: 1 } } },
      },
      1_000,
    )!;
    const done = applyUsageMessage(
      started,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 400 } } },
      3_000,
    )!;
    expect(done.genMs).toBe(2000);
    expect(done.genTokens).toBe(400);
    expect(tokensPerSecond(done.genTokens ?? 0, done.genMs)).toBeCloseTo(200, 5);

    // 回合结束后整轮口径仍然保留（面板上的「本回合 API 耗时」），但 tok/s 继续用 gen。
    const result = applyUsageMessage(done, {
      type: "result",
      duration_api_ms: 11_300,
      usage: { input_tokens: 1640, cache_read_input_tokens: 41_600, output_tokens: 793 },
    })!;
    expect(result.apiMs).toBe(11_300);
    expect(tokensPerSecond(result.genTokens ?? 0, result.genMs)).toBeCloseTo(200, 5);
    // 旧口径：793 ÷ 11.3s = 70 tok/s，正是被误解成「模型很慢」的那个数。
    expect(Math.round(tokensPerSecond(result.outputTokens ?? 0, result.apiMs)!)).toBe(70);
  });

  // 首字延迟不进分母：`message_start` 到第一个 token 增量之间的等待是 prefill，
  // 与「这个模型吐字多快」无关。一句 400 token 的回复等了 3s 才开口、用 1s 写完，
  // 真实 decode 速度是 400 tok/s，而 start 口径会读成 100。
  it("从第一个 token 增量起算，首字延迟不进分母", () => {
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 410, output_tokens: 1 } } } },
      1_000,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先看看" } } },
      4_000,
    )!;
    expect(snap.requestFirstAt).toBe(4_000);
    // 只认第一个增量：后面每帧都让快照变一次会把消息流拖慢（一帧一个 token）。
    expect(
      applyUsageMessage(
        snap,
        { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "。后面还有" } } },
        4_500,
      ),
    ).toBeUndefined();
    const done = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 400 } } },
      5_000,
    )!;
    expect(done.genMs).toBe(1000);
    expect(done.genTokens).toBe(400);
    expect(tokensPerSecond(done.genTokens ?? 0, done.genMs)).toBeCloseTo(400, 5);
  });

  // `signature_delta` / `ping` 没有正文，不能当成「第一个 token」——它们往往在
  // message_start 之后立刻到达，认下来等于把首字延迟又摊回分母。
  it("没有正文的增量帧不算首字", () => {
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      1_000,
    )!;
    expect(
      applyUsageMessage(
        snap,
        { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "abc" } } },
        1_100,
      ),
    ).toBeUndefined();
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "嗯" } } },
      3_000,
    )!;
    expect(snap.requestFirstAt).toBe(3_000);
  });

  // 有的中转只转发正文、不转 `thinking_delta`，而 output_tokens 里含着思考 token。
  // 那时「第一个正文增量」比真正的 decode 起点晚了好几秒，分子却把思考算进去，
  // 速度会被虚抬好几倍。认出来就退回 message_start（含首字延迟，偏低不虚高）。
  it("中转没转思考增量时不让速度虚高", () => {
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      1_000,
    )!;
    // 思考阶段一帧都没有：第一条增量直接是正文。
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "答案" } } },
      5_000,
    )!;
    const done = applyUsageMessage(
      snap,
      {
        type: "stream_event",
        event: {
          type: "message_delta",
          usage: { output_tokens: 800, output_tokens_details: { thinking_tokens: 700 } },
        },
      },
      5_500,
    )!;
    // 从正文增量算会是 800 ÷ 0.5s = 1600 tok/s（早被上限挡掉），从 start 算是 800 ÷ 4.5s。
    expect(done.genMs).toBe(4_500);
    expect(throughput(done)).toBeCloseTo(177.8, 1);
  });

  // 思考增量正常转发时起点就是第一段思考的第一个字，不该退回 start。
  it("思考增量正常转发时按第一个思考增量起算", () => {
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      1_000,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "想" } } },
      2_000,
    )!;
    const done = applyUsageMessage(
      snap,
      {
        type: "stream_event",
        event: {
          type: "message_delta",
          usage: { output_tokens: 800, output_tokens_details: { thinking_tokens: 700 } },
        },
      },
      6_000,
    )!;
    expect(done.genMs).toBe(4_000);
    expect(throughput(done)).toBe(200);
  });

  // 速度计读的是 Σ输出 ÷ Σ生成耗时，不是最近一次请求：工具循环里一次 tool_use
  // 只有几十 token，和几百 token 的正文差好几倍，拿最后一次当速度就是「一会儿
  // 很高一会儿很低」。
  it("速度计用窗口里的 Σ输出 ÷ Σ生成耗时，短请求不会把读数打下去", () => {
    const request = (
      prev: ReturnType<typeof applyUsageMessage>,
      startAt: number,
      firstAt: number,
      endAt: number,
      output: number,
    ) => {
      let snap = applyUsageMessage(
        prev,
        { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
        startAt,
      )!;
      snap = applyUsageMessage(
        snap,
        { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } },
        firstAt,
      )!;
      return applyUsageMessage(
        snap,
        { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: output } } },
        endAt,
      )!;
    };

    let snap = request(undefined, 0, 500, 1_500, 100); // 100 tok / 1s = 100
    expect(snap.speedSamples).toHaveLength(1);
    snap = request(snap, 2_000, 2_100, 4_100, 400); // 400 tok / 2s = 200
    // 加权：(100 + 400) ÷ 3s = 166；不是两次速度的平均（150），也不是最后一次（200）。
    expect(throughput(snap)).toBeCloseTo(166.67, 1);
    // 本回合合计：回答下面那行按这一轮的 Σ 报速度。
    expect(snap.turnGenMs).toBe(3_000);
    expect(snap.turnGenTokens).toBe(500);
    expect(turnThroughput(snap)).toBeCloseTo(166.67, 1);

    // 窗口只留最近 8 次：一轮几十次请求不能无限攒下去（快照要随对话落盘）。
    for (let i = 0; i < 10; i += 1) snap = request(snap, 10_000 + i * 2_000, 10_100 + i * 2_000, 11_100 + i * 2_000, 100);
    expect(snap.speedSamples).toHaveLength(8);
  });

  // 底栏速度对齐 DSH 的 sessionStats：整会话 Σ输出 ÷ Σ生成耗时，持久化、不设 TTL。
  // 隔天 / 重启之后再打开，同一个对话还是同一个数。
  it("整会话 decode 累计跨回合保留，隔天重开仍然报同一个数", () => {
    const at = 1_000;
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      at,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } },
      at + 1_000,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 900 } } },
      at + 3_000,
    )!;
    snap = applyUsageMessage(snap, { type: "result", usage: { input_tokens: 10, output_tokens: 900 } })!;
    expect(snap.decodeMs).toBe(2_000);
    expect(snap.decodeTokens).toBe(900);
    expect(throughput(snap)).toBe(450);

    // 隔天再来一轮（31 分钟之后）：累计值继续往上加，不会把前一轮丢掉。
    const later = at + 31 * 60_000;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      later,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } },
      later + 1_000,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 50 } } },
      later + 2_000,
    )!;
    expect(snap.decodeMs).toBe(3_000);
    expect(snap.decodeTokens).toBe(950);
    expect(throughput(snap)).toBeCloseTo(316.67, 1);
    // 样本窗口照旧只留最近 8 条（老快照兜底用）。
    expect(snap.speedSamples).toEqual([
      { tokens: 900, ms: 2_000, at: at + 3_000 },
      { tokens: 50, ms: 1_000, at: later + 2_000 },
    ]);
  });

  // 个别中转会连发多条 message_delta（output 是累计值）：累计值替换而不是重复相加。
  it("同一次请求多条 message_delta 替换贡献，不重复累加 decode 合计", () => {
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      1_000,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } },
      1_500,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 50 } } },
      2_500,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 100 } } },
      3_500,
    )!;
    expect(snap.decodeMs).toBe(2_000);
    expect(snap.decodeTokens).toBe(100);
    expect(throughput(snap)).toBe(50);
  });

  it("上游把整段回复合并下发时不编造速度", () => {
    const started = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      1_000,
    )!;
    const done = applyUsageMessage(
      started,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 400 } } },
      1_010,
    )!;
    expect(done.genMs).toBeUndefined();
    expect(done.genTokens).toBeUndefined();
    // 假样本也不能进窗口 / 整会话合计：它会把速度计抬到没有上限。
    expect(done.speedSamples ?? []).toHaveLength(0);
    expect(done.decodeMs).toBeUndefined();
    expect(done.decodeTokens).toBeUndefined();
    expect(turnThroughput(done)).toBeUndefined();
  });

  // 回合结束要把本回合的合计清掉（`TurnUsage` 已经带走一份）：不清的话下一轮会接着
  // 往上加，回答下面那行的速度会混进上一轮。
  it("result 清掉本回合的生成合计，窗口保留", () => {
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
      1_000,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } },
      1_500,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 100 } } },
      2_500,
    )!;
    expect(snap.turnGenTokens).toBe(100);
    const done = applyUsageMessage(snap, { type: "result", usage: { input_tokens: 10, output_tokens: 100 } })!;
    expect(done.turnGenMs).toBeUndefined();
    expect(done.turnGenTokens).toBeUndefined();
    expect(done.speedSamples).toHaveLength(1);
    // 回答那行退回窗口口径也仍然是同一个数（窗口里就这一次请求）。
    expect(turnThroughput(done)).toBe(100);
  });

  // 快照整份存进 conversations.json（后端 `maxUsageBytes` = 2KB），存不下就等于重开
  // 对话时速度没了。窗口只留 8 条就是为了这个：别让它长到落不了盘。
  it("带窗口的快照仍然很小（后端单条上限 2KB）", () => {
    let snap = applyUsageMessage(
      undefined,
      {
        type: "stream_event",
        event: {
          type: "message_start",
          message: { usage: { input_tokens: 410, cache_read_input_tokens: 168_000, output_tokens: 1 } },
        },
      },
      0,
    )!;
    for (let i = 0; i < 8; i += 1) {
      const base = i * 5_000;
      snap = applyUsageMessage(
        snap,
        {
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 410 + i, cache_read_input_tokens: 168_000, output_tokens: 1 } },
          },
        },
        base,
      )!;
      snap = applyUsageMessage(
        snap,
        { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } },
        base + 500,
      )!;
      snap = applyUsageMessage(
        snap,
        { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 900 } } },
        base + 4_500,
      )!;
    }
    const done = applyUsageMessage(snap, { type: "result", usage: { input_tokens: 3_000, output_tokens: 7_200 } })!;
    expect(done.speedSamples).toHaveLength(8);
    expect(JSON.stringify(done).length).toBeLessThan(2 * 1024);
  });

  it("速度文本 ≥10 取整、<10 留一位小数", () => {
    expect(formatSpeed(210.4)).toBe("210");
    expect(formatSpeed(9.96)).toBe("10");
    expect(formatSpeed(3.44)).toBe("3.4");
    expect(formatSpeed(0)).toBe("0");
  });

  it("result 给出本轮消耗（输入含缓存 + 输出），并滚进会话累计", () => {
    const prev = { contextTokens: 9312, sessionInputTokens: 1_000_000, sessionOutputTokens: 1000 };
    const snap = applyUsageMessage(prev, {
      type: "result",
      duration_api_ms: 5000,
      usage: { input_tokens: 410, cache_read_input_tokens: 10_400, cache_creation_input_tokens: 0, output_tokens: 793 },
    })!;
    expect(snap.turnInputTokens).toBe(10_810);
    expect(snap.outputTokens).toBe(793);
    expect(snap.sessionInputTokens).toBe(1_010_810);
    expect(snap.sessionOutputTokens).toBe(1793);
  });

  it("刚接上半场（没有 prev）时不给会话累计，免得从 0 起跳", () => {
    const snap = applyUsageMessage(undefined, {
      type: "result",
      duration_api_ms: 5000,
      usage: { input_tokens: 410, cache_read_input_tokens: 10_400, output_tokens: 793 },
    })!;
    expect(snap.turnInputTokens).toBe(10_810);
    expect(snap.sessionInputTokens).toBeUndefined();
  });

  // 会话累计只在 result 到达时才有权威值：首轮跑完之前，弹层的「合计 / 输入 / 输出」
  // 本来整块都不显示（手机上整轮只能看到一根占用条）。流式阶段按请求记一份即时累计。
  it("流式阶段按请求累计本回合的输入 / 输出（供回合进行中显示）", () => {
    let snap = applyUsageMessage(
      undefined,
      {
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 1 } } },
      },
      1_000,
    )!;
    expect(snap.turnCountedInputTokens).toBe(1000);
    expect(snap.turnCountedOutputTokens).toBe(1);

    // 同一次请求的 delta 只补增量：输入侧已经记过（不能加第二遍），输出按最终值替换。
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 400 } } },
      3_000,
    )!;
    expect(snap.turnCountedInputTokens).toBe(1000);
    expect(snap.turnCountedOutputTokens).toBe(400);

    // 同一回合的第二次请求（工具调用之后）：输入侧再计一次，输出继续累加。
    snap = applyUsageMessage(
      snap,
      {
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 20, cache_read_input_tokens: 2000, output_tokens: 1 } } },
      },
      4_000,
    )!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 50 } } },
      4_500,
    )!;
    expect(snap.turnCountedInputTokens).toBe(3020);
    expect(snap.turnCountedOutputTokens).toBe(450);
    expect(sessionTotals(snap)).toEqual({ input: 3020, output: 450, total: 3470 });
  });

  it("result 到达后即时累计清空、并进会话累计（同一批 token 不算两遍）", () => {
    const streaming = {
      contextTokens: 3020,
      turnCountedInputTokens: 3020,
      turnCountedOutputTokens: 450,
    };
    const snap = applyUsageMessage(streaming, {
      type: "result",
      duration_api_ms: 3000,
      usage: { input_tokens: 120, cache_read_input_tokens: 2900, output_tokens: 450 },
    })!;
    expect(snap.turnCountedInputTokens).toBeUndefined();
    expect(snap.turnCountedOutputTokens).toBeUndefined();
    // 会话累计 = result.usage 的整轮汇总（不是 3020 + 3020）
    expect(snap.sessionInputTokens).toBe(3020);
    expect(snap.sessionOutputTokens).toBe(450);
    expect(sessionTotals(snap)).toEqual({ input: 3020, output: 450, total: 3470 });
  });

  // 自建中转会把完整 usage 落在 message_delta、start 只给全 0 占位：不能因为
  // start 没数就漏掉输入侧，也不能两帧都带时加两遍。
  it("输入侧落在 message_delta 时照样计入即时累计", () => {
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 0, output_tokens: 0 } } } },
      1_000,
    )!;
    expect(snap.turnCountedInputTokens).toBeUndefined();
    snap = applyUsageMessage(
      snap,
      {
        type: "stream_event",
        event: { type: "message_delta", usage: { input_tokens: 6781, cache_read_input_tokens: 1792, output_tokens: 10 } },
      },
      2_000,
    )!;
    expect(snap.turnCountedInputTokens).toBe(8573);
    expect(snap.turnCountedOutputTokens).toBe(10);
  });

  // 实测 agent2api 这类本地中转：message_start 的 input_tokens 是按字符数估的
  // （中文/代码场景偏小 10%+），真正的 token 数在 message_delta 里。两帧都带输入侧
  // 时必须以 delta 为准：否则上下文占用每条请求都在 估算↔真实 之间来回跳
  // （截图里 68% ↔ 77%），即时累计也会停在偏小的估算值上。
  const startEv = (input: number, output = 1) => ({
    type: "stream_event",
    event: { type: "message_start", message: { usage: { input_tokens: input, output_tokens: output } } },
  });
  const deltaEv = (input: number, output: number) => ({
    type: "stream_event",
    event: { type: "message_delta", usage: { input_tokens: input, output_tokens: output } },
  });

  it("start 是估算、delta 是真实输入时，上下文与即时累计以 delta 为准", () => {
    let snap = applyUsageMessage(undefined, startEv(13_804, 0), 1_000)!;
    expect(snap.contextTokens).toBe(13_804);
    expect(snap.turnCountedInputTokens).toBe(13_804);
    snap = applyUsageMessage(snap, deltaEv(11_862, 120), 2_000)!;
    expect(snap.contextTokens).toBe(11_862);
    // 用真实值替换 start 记下的估算，而不是把两份加在一起。
    expect(snap.turnCountedInputTokens).toBe(11_862);
    expect(snap.turnCountedOutputTokens).toBe(120);
    expect(snap.deltaReportsInput).toBe(true);
  });

  it("delta 确认带真实输入后，下一次 message_start 的估算值不再改写上下文、也不会来回跳", () => {
    let snap = applyUsageMessage(undefined, startEv(1_000, 0), 1_000)!;
    snap = applyUsageMessage(snap, deltaEv(800_000, 10), 2_000)!;
    expect(snap.contextTokens).toBe(800_000);
    // 下一次请求：start 的估算值比上一次真实值还小（中文偏小），不能把它改回去。
    snap = applyUsageMessage(snap, startEv(700_000, 1), 3_000)!;
    expect(snap.contextTokens).toBe(800_000);
    // 即时累计仍按 start 先记上（回合进行中不能空着）。
    expect(snap.turnCountedInputTokens).toBe(1_500_000);
    // delta 到：真实值 810K 替换掉 700K 的估算，并把上下文更新到 810K。
    snap = applyUsageMessage(snap, deltaEv(810_000, 12), 4_000)!;
    expect(snap.contextTokens).toBe(810_000);
    expect(snap.turnCountedInputTokens).toBe(1_610_000);
    expect(snap.turnCountedOutputTokens).toBe(22);
  });

  // 官方 Anthropic 协议：delta 只带 output_tokens。保持原有行为——start 立刻更新上下文。
  it("delta 不带输入侧时（官方形状）仍按 start 更新上下文", () => {
    let snap = applyUsageMessage(undefined, startEv(10_000, 1), 1_000)!;
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 50 } } },
      2_000,
    )!;
    expect(snap.contextTokens).toBe(10_000);
    expect(snap.deltaReportsInput).toBeUndefined();
    snap = applyUsageMessage(snap, startEv(12_000, 1), 3_000)!;
    expect(snap.contextTokens).toBe(12_000);
  });

  // 进程换成了直连官方 API 的提供商：之前学到的「delta 报真实输入」不再成立，
  // 用本条 start 兜底显示并退出该模式，不能把上下文永远停在上一份。
  it("delta 曾报输入的上游改回官方形状时，用 start 兜底并退出只看 delta 的模式", () => {
    let snap = applyUsageMessage(undefined, startEv(1_000, 0), 1_000)!;
    snap = applyUsageMessage(snap, deltaEv(800_000, 10), 2_000)!;
    expect(snap.deltaReportsInput).toBe(true);
    snap = applyUsageMessage(snap, startEv(50_000, 1), 3_000)!;
    expect(snap.contextTokens).toBe(800_000);
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 20 } } },
      4_000,
    )!;
    expect(snap.contextTokens).toBe(50_000);
    expect(snap.deltaReportsInput).toBe(false);
    expect(snap.turnCountedInputTokens).toBe(850_000);
  });

  // 中断 / 进程收尾时 CLI 有时只给 modelUsage、不给 usage：那一轮确实发过请求，
  // 即时累计是唯一的数。不并进会话累计、也不清空的话，下一轮的即时累计会接着往上
  // 加，弹层里「合计 / 输入 / 输出」整轮都虚高上一轮那一截。
  it("result 没带 usage 时，即时累计并进会话累计后清空（不留给下一轮）", () => {
    let snap = applyUsageMessage(
      undefined,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 5 } } } },
      1_000,
    )!;
    expect(sessionTotals(snap).input).toBe(1000);

    snap = applyUsageMessage(
      snap,
      { type: "result", subtype: "error_during_execution", modelUsage: { m: { contextWindow: 200_000 } } },
      2_000,
    )!;
    // 那一轮的 1000 已经并进会话累计，即时累计归零。
    expect(snap.turnCountedInputTokens).toBeUndefined();
    expect(snap.sessionInputTokens).toBe(1000);

    // 第二轮：即时累计只算这一轮的 2000，不叠上一轮。
    snap = applyUsageMessage(
      snap,
      { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 2000, output_tokens: 5 } } } },
      3_000,
    )!;
    expect(sessionTotals(snap).input).toBe(3000);
    expect(snap.turnCountedInputTokens).toBe(2000);
  });

  // 回合**中途**重读转录（打开对话 / 断线重连 / resync）会把会话累计换成后端对整份
  // jsonl 的 fold，而那份 fold 已经含着当前这一轮已落盘的请求。这一轮的 result 随后
  // 到达时若整轮再加一遍，当前回合就被算了两遍——实测一条 152 次请求的长回合：
  // 底栏 23.9M，而轮末小字与轨迹报的是 20.3M，刷新之后才降下来（用户截图报的）。
  it("中途重读转录后，result 不再把当前回合加第二遍", () => {
    // 本轮第一帧 message_start 时的会话累计是 300K（= 上一轮结束后的总量）。
    let snap = applyUsageMessage(
      { contextTokens: 100_000, sessionInputTokens: 300_000, sessionOutputTokens: 3_000 },
      {
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 99_900, output_tokens: 1 } } },
      },
      1_000,
    )!;
    expect(snap.turnBaseInputTokens).toBe(300_000);
    expect(snap.turnBaseOutputTokens).toBe(3_000);

    // 中途重读转录：会话累计换成整份 fold（300K + 本轮已落盘 900K = 1.2M）。
    // 基线不动。
    snap = { ...snap, sessionInputTokens: 1_200_000, sessionOutputTokens: 9_000 };

    // result 到达：本轮整轮 1.42M / 12K → 会话累计 = 300K + 1.42M = 1.72M。
    snap = applyUsageMessage(snap, {
      type: "result",
      duration_api_ms: 3000,
      usage: { input_tokens: 20_000, cache_read_input_tokens: 1_400_000, output_tokens: 12_000 },
    })!;
    expect(snap.sessionInputTokens).toBe(1_720_000);
    expect(snap.sessionOutputTokens).toBe(15_000);
    // 基线只属于这一个回合，不能留给下一轮。
    expect(snap.turnBaseInputTokens).toBeUndefined();
    expect(snap.turnBaseOutputTokens).toBeUndefined();
  });

  it("中途重读之后 result 没带 usage 时，同样从基线起算", () => {
    let snap = applyUsageMessage(
      { contextTokens: 100_000, sessionInputTokens: 300_000, sessionOutputTokens: 3_000 },
      {
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 5 } } },
      },
      1_000,
    )!;
    // 中途重读：fold 已含本轮已落盘的量。
    snap = { ...snap, sessionInputTokens: 1_200_000, sessionOutputTokens: 9_000, turnCountedInputTokens: 950_000, turnCountedOutputTokens: 7_000 };
    snap = applyUsageMessage(snap, {
      type: "result",
      subtype: "error_during_execution",
      modelUsage: { m: { contextWindow: 1_000_000 } },
    })!;
    // 基线 300K + 流式即时累计 950K
    expect(snap.sessionInputTokens).toBe(1_250_000);
    expect(snap.sessionOutputTokens).toBe(10_000);
  });

  // 没有 message_start 的路径（老快照 / 直接收到 result）：退回「当前会话累计 + 整轮」。
  it("没有基线时 result 照旧整轮累加", () => {
    const snap = applyUsageMessage(
      { contextTokens: 100, sessionInputTokens: 500_000, sessionOutputTokens: 4_000 },
      { type: "result", usage: { input_tokens: 1000, cache_read_input_tokens: 99_000, output_tokens: 2000 } },
    )!;
    expect(snap.sessionInputTokens).toBe(600_000);
    expect(snap.sessionOutputTokens).toBe(6_000);
  });

  // 一轮里有几十次请求，每次都有 message_start：只有**第一帧**能记基线，
  // 后面的会话累计已经含着本轮前面那些请求了，拿它当基线等于什么都没记。
  it("同一回合的第二次 message_start 不改基线", () => {
    let snap = applyUsageMessage(
      { contextTokens: 100_000, sessionInputTokens: 300_000 },
      {
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1 } } },
      },
      1_000,
    )!;
    snap = { ...snap, sessionInputTokens: 900_000 };
    snap = applyUsageMessage(
      snap,
      {
        type: "stream_event",
        event: { type: "message_start", message: { usage: { input_tokens: 2000, output_tokens: 1 } } },
      },
      2_000,
    )!;
    expect(snap.turnBaseInputTokens).toBe(300_000);
  });

  // 进程被杀时这一轮不会再有 result：基线必须清掉，否则下一轮的 result 会从上一轮的
  // 基线起算（上一轮的量被扣掉）。
  it("进程退出时清掉基线（下一轮不从旧基线起算）", () => {
    const snap = settleTurnUsage({
      contextTokens: 100,
      sessionInputTokens: 1_200_000,
      turnBaseInputTokens: 300_000,
      turnBaseOutputTokens: 3_000,
      turnGenMs: 1000,
      turnGenTokens: 500,
    })!;
    expect(snap.turnBaseInputTokens).toBeUndefined();
    expect(snap.turnBaseOutputTokens).toBeUndefined();
    expect(snap.sessionInputTokens).toBe(1_200_000);
  });

  it("窗口已知时，超过窗口的旧上下文在回合末被清掉", () => {
    const snap = applyUsageMessage(
      { contextTokens: 9_100_000, cacheHitRate: 0.98, inputTokens: 141_100, cacheReadTokens: 8_900_000 },
      { type: "result", duration_api_ms: 1000, usage: { output_tokens: 12 }, modelUsage: { m: { contextWindow: 1_000_000 } } },
    )!;
    expect(snap.contextTokens).toBe(0);
    expect(snap.cacheHitRate).toBeUndefined();
    expect(snap.inputTokens).toBeUndefined();
    expect(snap.cacheReadTokens).toBeUndefined();
  });

  it("已知窗口时，超过窗口的流式上下文不采信（自建中转可能塞累计值）", () => {
    const prev = { contextTokens: 9312, contextWindow: 200000 };
    const snap = applyUsageMessage(prev, {
      type: "stream_event",
      event: { type: "message_delta", usage: { input_tokens: 12, cache_read_input_tokens: 900_000, output_tokens: 5 } },
    })!;
    expect(snap.contextTokens).toBe(9312);
    expect(snap.outputTokens).toBe(5);
  });

  it("result 带 usage 明细与思考 token（0 的不显示）", () => {
    const snap = applyUsageMessage(undefined, {
      type: "result",
      duration_api_ms: 5000,
      usage: {
        input_tokens: 6781,
        cache_read_input_tokens: 1792,
        cache_creation_input_tokens: 0,
        output_tokens: 2300,
        output_tokens_details: { thinking_tokens: 1200 },
      },
    })!;
    // 输入侧三项也是整轮累计，不再摊到面板上；思考 token 是整轮汇总，仍然有意义。
    expect(snap.inputTokens).toBeUndefined();
    expect(snap.cacheReadTokens).toBeUndefined();
    expect(snap.thinkingTokens).toBe(1200);

    const noThinking = applyUsageMessage(undefined, {
      type: "result",
      usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { thinking_tokens: 0 } },
    })!;
    expect(noThinking.thinkingTokens).toBeUndefined();
  });

  it("不认识的消息不产生快照", () => {
    expect(applyUsageMessage(undefined, { type: "assistant" })).toBeUndefined();
    expect(applyUsageMessage(undefined, "nope")).toBeUndefined();
  });
});

describe("usageFromTranscript", () => {
  // 真实转录里的一回合：assistant 行带 usage，cost-state 行带累计 API 耗时。
  const LINES = [
    { type: "user", message: { role: "user", content: "hi" } },
    {
      type: "assistant",
      message: { role: "assistant", usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 7 } },
    },
    { type: "cost-state", totalAPIDuration: 23, modelUsage: { "claude-sonnet-4-5": { outputTokens: 7 } } },
  ];

  it("重开对话时能从转录还原上下文 / 缓存命中 / 输出", () => {
    const snap = usageFromTranscript(LINES)!;
    expect(snap.contextTokens).toBe(9312);
    expect(snap.cacheHitRate).toBeCloseTo(9000 / 9312, 5);
    expect(snap.outputTokens).toBe(7);
    expect(snap.apiMs).toBe(23);
    expect(snap.inputTokens).toBe(12);
    expect(snap.cacheReadTokens).toBe(9000);
    expect(snap.cacheCreationTokens).toBe(300);
  });

  it("多条 cost-state 时用差值算最近一回合的 API 耗时", () => {
    const snap = usageFromTranscript([
      ...LINES,
      { type: "assistant", message: { usage: { input_tokens: 12, cache_read_input_tokens: 9000, output_tokens: 5 } } },
      { type: "cost-state", totalAPIDuration: 40, modelUsage: {} },
    ])!;
    expect(snap.apiMs).toBe(17);
    // 同一轮里的两次请求：输出取和（这一轮一共写了 12 tok），上下文仍是最新那次请求的。
    expect(snap.outputTokens).toBe(12);
    expect(snap.turnInputTokens).toBe(9312 + 9012);
  });

  it("用 api-request → assistant 的时间戳算本回合 API 耗时（交互模式没有 cost-state）", () => {
    const snap = usageFromTranscript([
      { type: "api-request", timestamp: "2026-11-16T10:50:42.453Z" },
      {
        type: "assistant",
        timestamp: "2026-11-16T10:50:43.970Z",
        message: { usage: { input_tokens: 12, cache_read_input_tokens: 9000, output_tokens: 7 } },
      },
    ])!;
    expect(snap.apiMs).toBe(1517);
    expect(snap.outputTokens).toBe(7);
    expect(snap.contextTokens).toBe(9012);
    // 这段墙钟时间含首字延迟，不能当生成速度：转录里没有第一个 token 的时刻，
    // 拿它算 tok/s 会让同一个对话「实时看 200、刷新后 60」。
    expect(snap.genMs).toBeUndefined();
    expect(snap.genTokens).toBeUndefined();
    expect(snap.speedSamples).toBeUndefined();
  });

  // 后台任务的唤醒通知是**新的一轮**（CLI 的 turnPosition.turnIndex 在这里递增）。
  // 不切的话，「本轮消耗」会把等待子代理的那几段一起算进来——界面上就是
  // 「本轮 87.2M tok」这种把几次唤醒加在一起的天文数字。
  it("唤醒通知切轮：本轮消耗只算最近那一段", () => {
    const snap = usageFromTranscript([
      { type: "user", message: { content: "起个子代理然后等它" } },
      { type: "assistant", message: { usage: { input_tokens: 10, cache_read_input_tokens: 100_000, output_tokens: 40 } } },
      // 子代理回报：新的一轮从这里开始
      {
        type: "user",
        message: {
          content:
            '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "x" finished</summary>\n</task-notification>',
        },
      },
      { type: "assistant", message: { usage: { input_tokens: 5, cache_read_input_tokens: 2_000, output_tokens: 11 } } },
    ])!;
    // 只算唤醒之后那一次请求，而不是两段相加（100005 + 2005）。
    expect(snap.turnInputTokens).toBe(2005);
    expect(snap.outputTokens).toBe(11);
    // 会话累计照旧包含全部请求：那条回答「这条路一共花了多少」。
    expect(snap.sessionInputTokens).toBe(102_015);
  });

  it("转录里没有 usage 时返回 undefined，不编数字", () => {
    expect(usageFromTranscript([{ type: "user", message: { content: "hi" } }])).toBeUndefined();
    expect(usageFromTranscript([])).toBeUndefined();
  });

  // 压缩不是一次请求，边界行里才有压缩后的真实大小（`post_tokens`）。
  // 不认它的话，压缩完到下一次请求之间底栏还挂着压缩前的数——
  // 实测 368.9K / 1M 压完只剩 9.0K，界面上就是「压了上下文，占用却没小」。
  const BIG_TURN = {
    type: "assistant",
    message: { usage: { input_tokens: 320, cache_read_input_tokens: 368384, output_tokens: 2207 } },
  };
  const BOUNDARY = {
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "manual", pre_tokens: 368934, post_tokens: 9000 },
  };

  it("压缩之后按 post_tokens 报上下文，不留在压缩前的数上", () => {
    const snap = usageFromTranscript([
      { type: "user", message: { content: "hi" } },
      BIG_TURN,
      BOUNDARY,
      // 压缩后 CLI 塞回来的续接提示（一条 16KB 的 user 行），它不是新的一轮。
      { type: "user", isCompactSummary: true, message: { content: "This session is being continued from…" } },
    ])!;
    expect(snap.contextTokens).toBe(9000);
    // 明细与命中率描述的是「上一次请求」，压缩后已经过时。
    expect(snap.cacheHitRate).toBeUndefined();
    expect(snap.inputTokens).toBeUndefined();
  });

  it("压缩之后又发过请求时，以那次请求的输入侧为准", () => {
    const snap = usageFromTranscript([
      { type: "user", message: { content: "hi" } },
      BIG_TURN,
      BOUNDARY,
      { type: "user", message: { content: "接着来" } },
      { type: "assistant", message: { usage: { input_tokens: 100, cache_read_input_tokens: 4400, output_tokens: 50 } } },
    ])!;
    expect(snap.contextTokens).toBe(4500);
    expect(snap.inputTokens).toBe(100);
  });
});

describe("mergeUsage", () => {
  it("转录的 token 数优先，持久化那份补 API 耗时与窗口", () => {
    const persisted = { contextTokens: 5000, contextWindow: 200000, apiMs: 40, outputTokens: 3 };
    const live = { contextTokens: 9312, cacheHitRate: 0.96, outputTokens: 7 };
    expect(mergeUsage(persisted, live)).toEqual({
      contextTokens: 9312,
      cacheHitRate: 0.96,
      outputTokens: 7,
      apiMs: 40,
      contextWindow: 200000,
    });
  });

  // 速度只认实测：转录那份没有首字时间，`api-request` → `assistant` 的时间差含着
  // 首字延迟。以前这里反过来取，于是刷新一次速度就掉一半。
  it("生成速度优先取持久化的实测值，不用转录推算的墙钟耗时", () => {
    const persisted = {
      contextTokens: 5000,
      contextWindow: 200000,
      genMs: 4000,
      genTokens: 840,
      speedSamples: [{ tokens: 840, ms: 4000, at: 1 }],
    };
    const fromTranscript = { contextTokens: 5100, genMs: 12_000, genTokens: 840 };
    const merged = mergeUsage(persisted, fromTranscript)!;
    expect(merged.genMs).toBe(4000);
    // 老快照没有 decode 累计，退回样本求和；样本时间再旧也照报（不设 TTL）。
    expect(throughput(merged)).toBe(210);
  });

  // 后端落盘的 session_stats 与前端流式累计都在涨：合并取较大值，不倒退也不重复。
  it("整会话 decode 累计在 mergeUsage 里取较大值", () => {
    const persisted = { contextTokens: 100, decodeMs: 4_000, decodeTokens: 800 };
    const live = { contextTokens: 200, decodeMs: 5_000, decodeTokens: 1_000 };
    const merged = mergeUsage(persisted, live)!;
    expect(merged.decodeMs).toBe(5_000);
    expect(merged.decodeTokens).toBe(1_000);
    expect(throughput(merged)).toBe(200);

    // 反过来一边更新：live 更旧时不被它拉回去。
    const older = { contextTokens: 200, decodeMs: 2_000, decodeTokens: 400 };
    expect(mergeUsage(merged, older)!.decodeMs).toBe(5_000);
  });

  it("只有一边时原样返回；都没有返回 undefined", () => {
    const only = { contextTokens: 1 };
    expect(mergeUsage(undefined, only)).toBe(only);
    expect(mergeUsage(only, undefined)).toBe(only);
    expect(mergeUsage(undefined, undefined)).toBeUndefined();
  });

  // 中途重读转录拿回来的 seed 份额必须跟着走：漏掉它，result 到达时会把这一轮
  // 又加一遍（见 `seededTurnInputTokens` 的注释）。
  // 基线必须穿过 mergeUsage 活下来：`refreshHistoryAfterAttach` 的第二次
  // `mergeUsage(snap, s.usage[id])` 里 live 是内存快照（带着基线），base 是刚算出来的
  // 转录快照（没有基线）。丢掉它，result 到达时就从 fold 起算了（这一轮算两遍）。
  it("基线在 mergeUsage 里保留（live 有就用 live 的）", () => {
    const persisted = { contextTokens: 100, sessionInputTokens: 1_200_000 };
    const live = {
      contextTokens: 200,
      sessionInputTokens: 1_200_000,
      turnBaseInputTokens: 300_000,
      turnBaseOutputTokens: 3_000,
    };
    const merged = mergeUsage(persisted, live)!;
    expect(merged.turnBaseInputTokens).toBe(300_000);
    expect(merged.turnBaseOutputTokens).toBe(3_000);
  });

  // 反过来：live 没带基线（转录快照）时沿用 base 的（持久化 / 内存那份）。
  it("live 没带基线时沿用 base 的基线", () => {
    const persisted = {
      contextTokens: 100,
      sessionInputTokens: 1_200_000,
      turnBaseInputTokens: 300_000,
      turnBaseOutputTokens: 3_000,
    };
    const live = { contextTokens: 200, sessionInputTokens: 1_200_000, outputTokens: 7 };
    const merged = mergeUsage(persisted, live)!;
    expect(merged.turnBaseInputTokens).toBe(300_000);
    expect(merged.turnBaseOutputTokens).toBe(3_000);
  });

  // 上游「delta 报真实输入」是会话级特征：刷新/重读转录后丢掉它，第一条
  // message_start 的估算值又会让上下文占用跳一下。
  it("deltaReportsInput 在 mergeUsage 里保留", () => {
    const persisted = { contextTokens: 800_000, deltaReportsInput: true };
    expect(mergeUsage(persisted, { contextTokens: 800_000 })!.deltaReportsInput).toBe(true);
    expect(mergeUsage({ contextTokens: 800_000 }, { contextTokens: 800_000, deltaReportsInput: true })!.deltaReportsInput).toBe(true);
  });

  // 旧版本会把 result.usage（整轮累计）写进 conversations.json，重开对话时不能又画回来。
  it("持久化那份超过了窗口就只留窗口/耗时，不再当成上下文", () => {
    const persisted = { contextTokens: 9_100_000, contextWindow: 1_000_000, apiMs: 40, outputTokens: 3 };
    expect(mergeUsage(persisted, undefined)).toEqual({
      contextTokens: 0,
      contextWindow: 1_000_000,
      apiMs: 40,
      outputTokens: 3,
    });

    const live = { contextTokens: 151_000, cacheHitRate: 0.98, outputTokens: 7 };
    expect(mergeUsage(persisted, live)).toEqual({
      contextTokens: 151_000,
      cacheHitRate: 0.98,
      outputTokens: 7,
      apiMs: 40,
      contextWindow: 1_000_000,
    });
  });
});

// 底栏速度 = 整会话 Σ输出 ÷ Σ生成耗时（对齐 DSH sessionStats），不按时间淘汰；
// 没有整会话字段的老快照退回样本求和，再退回 genMs/genTokens。
describe("throughput：整会话 decode 统计", () => {
  it("优先用 decodeTokens ÷ decodeMs，而不是滚动窗口的样本", () => {
    const snap = {
      contextTokens: 100,
      decodeMs: 3_000,
      decodeTokens: 950,
      speedSamples: [{ tokens: 50, ms: 1_000, at: 1_000_000 }],
    };
    expect(throughput(snap)).toBeCloseTo(316.67, 1);
  });

  it("老快照没有 decode 统计时，用全部 speedSamples 兜底（不按时间淘汰）", () => {
    const snap = {
      contextTokens: 100,
      speedSamples: [{ tokens: 500, ms: 2_000, at: 1_000_000 }],
    };
    // 速度不再看样本时刻（没有 TTL）：隔多久打开都是同一个数。
    expect(throughput(snap)).toBe(250);
  });

  it("连 speedSamples 都没有时按 genMs/genTokens 兜底", () => {
    expect(throughput({ contextTokens: 100, genTokens: 500, genMs: 2_000 })).toBe(250);
  });
});

// 两边的样本各有对方没有的请求：合并成并集，而不是挑一份整份替换。
// resync 时整份替换会把本回合刚量到的样本抹掉（速度计退回上一轮）。
describe("mergeSpeedSamples", () => {
  it("取并集、去重、按时刻排序、只留窗口内最后几条", () => {
    const a = [{ tokens: 100, ms: 1_000, at: 1_000 }];
    const b = [
      { tokens: 200, ms: 1_000, at: 2_000 },
      { tokens: 100, ms: 1_000, at: 1_000 }, // 与 a 重复
    ];
    expect(mergeSpeedSamples(a, b)).toEqual([
      { tokens: 100, ms: 1_000, at: 1_000 },
      { tokens: 200, ms: 1_000, at: 2_000 },
    ]);
  });

  it("一边为空时原样返回另一边", () => {
    const a = [{ tokens: 1, ms: 1, at: 1 }];
    expect(mergeSpeedSamples(undefined, a)).toEqual(a);
    expect(mergeSpeedSamples(a, undefined)).toEqual(a);
    expect(mergeSpeedSamples(undefined, undefined)).toBeUndefined();
  });

  it("mergeUsage 不会丢掉 live 带来的新样本", () => {
    const persisted = { contextTokens: 10, speedSamples: [{ tokens: 100, ms: 1_000, at: 1_000 }] };
    const live = { contextTokens: 20, speedSamples: [{ tokens: 300, ms: 1_000, at: 2_000 }] };
    const merged = mergeUsage(persisted, live)!;
    expect(merged.speedSamples).toHaveLength(2);
    expect(throughput(merged)).toBe(200); // (100+300) ÷ 2s
  });
});

// 进程被杀 / 崩溃时不会再有 result：本回合的生成合计必须作废，
// 否则同一 id 接着聊时「本回合速度」会把上一轮那半截算进分子分母。
describe("settleTurnUsage", () => {
  it("清掉本回合的生成合计，保留窗口样本与上下文", () => {
    const snap = {
      contextTokens: 1234,
      turnGenMs: 4_000,
      turnGenTokens: 800,
      speedSamples: [{ tokens: 800, ms: 4_000, at: Date.now() }],
    };
    const settled = settleTurnUsage(snap)!;
    expect(settled.turnGenMs).toBeUndefined();
    expect(settled.turnGenTokens).toBeUndefined();
    expect(settled.contextTokens).toBe(1234);
    expect(settled.speedSamples).toHaveLength(1);
  });

  it("本来就没有回合合计时原样返回", () => {
    const snap = { contextTokens: 1 };
    expect(settleTurnUsage(snap)).toBe(snap);
    expect(settleTurnUsage(undefined)).toBeUndefined();
  });
});

// 子代理列表上的实时 token：镜像 CLI 的 `subagent_tokens`（最后一次请求的 prompt + output）。
describe("messageTokens", () => {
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
  });

  it("output 为 0 的消息不算（流式中间态 / 工具预填充）", () => {
    expect(messageTokens(assistant({ input_tokens: 100, output_tokens: 0 }))).toBeUndefined();
  });

  it("只认 assistant 帧，没有 usage 时不给数", () => {
    expect(messageTokens({ type: "user", message: { content: "hi" } })).toBeUndefined();
    expect(messageTokens(assistant(undefined))).toBeUndefined();
    expect(messageTokens(null)).toBeUndefined();
  });
});

// 分页拿到的一页**不能冒充会话累计**。
//
// 回归用例（真实缺陷）：打开一条老对话时 openConversation 拉的是分页转录（默认只回
// 最近 8 轮），usageFromTranscript 只遍历那一页 → sessionInputTokens 只有一页的量
// （实测 30.6M），而 mergeUsage 里 live 优先，于是把持久化快照里完整的 105.3M
// 覆盖掉了。用户看到「子代理消失后总用量从 90M 掉到 32M」。
describe("usageFromTranscript（分页）", () => {
  const page = [
    { type: "user", message: { role: "user", content: "hi" } },
    {
      type: "assistant",
      message: { usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 5 } },
    },
  ];

  it("partial 时不产出会话累计，只留最近一次请求与本回合", () => {
    const snap = usageFromTranscript(page, undefined, { partial: true })!;
    expect(snap.sessionInputTokens).toBeUndefined();
    expect(snap.sessionOutputTokens).toBeUndefined();
    // 尾巴那几档不受影响
    expect(snap.contextTokens).toBe(1000);
    expect(snap.outputTokens).toBe(5);
    expect(snap.turnInputTokens).toBe(1000);
  });

  it("整份转录照旧给会话累计", () => {
    const snap = usageFromTranscript(page)!;
    expect(snap.sessionInputTokens).toBe(1000);
    expect(snap.sessionOutputTokens).toBe(5);
  });

  it("partial 的结果不会覆盖持久化快照里的完整累计", () => {
    const persisted = { contextTokens: 1000, sessionInputTokens: 105_300_000, sessionOutputTokens: 119_164 };
    const merged = mergeUsage(persisted, usageFromTranscript(page, undefined, { partial: true }))!;
    expect(merged.sessionInputTokens).toBe(105_300_000);
    expect(merged.sessionOutputTokens).toBe(119_164);
  });
});
