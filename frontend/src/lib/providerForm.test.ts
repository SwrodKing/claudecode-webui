import { describe, expect, it } from "vitest";
import {
  allModelOptions,
  blankProvider,
  buildProviderPatches,
  findOption,
  formsFromSettings,
  normalizeSettings,
  modelOptionsFromSettings,
  capacityApply,
  capacityRestartNeeded,
  effortApply,
  effortChoices,
  effortFor,
  formatCapacity,
  parseCapacity,
  providerRef,
  sessionStateOf,
} from "./providerForm";
import type { PublicSettings } from "../transport/types";
import { formatTokens } from "./usage";

const sample: PublicSettings = {
  providers: [
    {
      id: "gw",
      name: "我的网关",
      base_url: "https://gw.example",
      api_key_set: true,
      api_key_masked: "sk-•••1234",
      auth: "bearer",
      models_path: "",
      models: ["cn:deepseek", "cn:qwen"],
    },
  ],
  selected: { provider: "gw", model: "cn:deepseek" },
  permission_mode: "default",
  permission_mode_no_sandbox: "default",
  auto_compact_window: "",
  disable_unknown_model_window: false,
  path: "/tmp/settings.json",
};

describe("formsFromSettings", () => {
  it("回填非密钥字段，密钥留空", () => {
    const [f] = formsFromSettings(sample);
    expect(f.baseUrl).toBe("https://gw.example");
    expect(f.models).toEqual(["cn:deepseek", "cn:qwen"]);
    expect(f.apiKey).toBe("");
    expect(f.auth).toBe("bearer");
    expect(f.subagentModel).toBe("");
  });

  it("回填已选的子代理模型", () => {
    const withSub: PublicSettings = {
      ...sample,
      providers: [{ ...sample.providers[0], subagent_model: "cn:qwen" }],
    };
    expect(formsFromSettings(withSub)[0].subagentModel).toBe("cn:qwen");
  });

  it("null 返回空数组", () => {
    expect(formsFromSettings(null)).toEqual([]);
  });
});

describe("blankProvider", () => {
  it("生成不冲突的前端 key，ID 留空等待手动输入", () => {
    const first = blankProvider([]);
    const second = blankProvider([first]);
    expect(first.id).toBe("");
    expect(second.id).toBe("");
    expect(new Set([first.uid, second.uid]).size).toBe(2);
  });

  it("显示名留空时跟随 ID", () => {
    const f = { ...blankProvider([]), id: "my-relay", name: "" };
    expect(buildProviderPatches([f])[0].name).toBe("my-relay");
  });
});

describe("buildProviderPatches", () => {
  it("空密钥不提交，避免抹掉已存值", () => {
    const [p] = buildProviderPatches([{ ...formsFromSettings(sample)[0], apiKey: "" }]);
    expect(p).not.toHaveProperty("api_key");
  });

  it("填了密钥才提交", () => {
    const f = { ...formsFromSettings(sample)[0], apiKey: "  sk-new  " };
    expect(buildProviderPatches([f])[0].api_key).toBe("sk-new");
  });

  // 自定义中转默认走 x-api-key：官方端点的行为，也是旧版对话注入的优先级。
  it("新建提供商默认 x-api-key 认证", () => {
    expect(blankProvider([]).auth).toBe("x-api-key");
  });

  it("认证方式随表单一起提交", () => {
    const f = { ...formsFromSettings(sample)[0], auth: "x-api-key" as const };
    expect(buildProviderPatches([f])[0].auth).toBe("x-api-key");
  });

  it("clearKey 走 clear_key", () => {
    const f = { ...formsFromSettings(sample)[0], clearKey: true };
    expect(buildProviderPatches([f])[0].clear_key).toBe(true);
  });

  it("模型去空并修剪", () => {
    const f = { ...formsFromSettings(sample)[0], models: [" a ", "", "b"] };
    expect(buildProviderPatches([f])[0].models).toEqual(["a", "b"]);
  });

  // 子代理模型是「每个提供商选一个」，只能取自该提供商的模型列表：
  // 跨提供商的 ID 在这里没有意义（请求会打到当前端点）。
  it("子代理模型随补丁提交", () => {
    const f = { ...formsFromSettings(sample)[0], subagentModel: "cn:qwen" };
    expect(buildProviderPatches([f])[0].subagent_model).toBe("cn:qwen");
  });

  it("子代理模型不在模型列表里时按未指定提交", () => {
    const f = { ...formsFromSettings(sample)[0], models: ["cn:deepseek"], subagentModel: "cn:qwen" };
    expect(buildProviderPatches([f])[0].subagent_model).toBe("");
  });

  it("模型列表为空也提交（允许全部移除）", () => {
    const f = { ...formsFromSettings(sample)[0], models: [] };
    expect(buildProviderPatches([f])[0].models).toEqual([]);
  });
});

describe("allModelOptions", () => {
  it("跨提供商汇总并带显示名", () => {
    const forms = [
      { ...formsFromSettings(sample)[0] },
      { ...blankProvider([]), id: "gw2", name: "备用", models: ["x"] },
    ];
    const opts = allModelOptions(forms);
    expect(opts.map((o) => o.model)).toEqual(["cn:deepseek", "cn:qwen", "x"]);
    expect(findOption(opts, "gw2", "x")?.label).toContain("备用");
    expect(findOption(opts, "gw2", "nope")).toBeUndefined();
  });
});

describe("normalizeSettings", () => {
  // 回归：后端曾把空模型列表序列化成 null，前端 p.models.map 直接白屏。
  it("models 为 null 时归一成空数组", () => {
    const raw = {
      ...sample,
      providers: [{ ...sample.providers[0], models: null as unknown as string[] }],
    };
    const s = normalizeSettings(raw)!;
    expect(s.providers[0].models).toEqual([]);
    expect(() => allModelOptions(formsFromSettings(s))).not.toThrow();
  });

  it("providers 为 null 时归一成空数组", () => {
    const raw = { ...sample, providers: null as unknown as typeof sample.providers };
    expect(normalizeSettings(raw)!.providers).toEqual([]);
  });

  it("selected 缺失时补空", () => {
    const raw = { ...sample, selected: null as unknown as typeof sample.selected };
    expect(normalizeSettings(raw)!.selected).toEqual({ provider: "", model: "" });
  });
});

describe("模型能力元数据", () => {
  const withMeta: PublicSettings = {
    ...sample,
    providers: [
      {
        ...sample.providers[0],
        models: ["m1", "m2"],
        model_meta: {
          m1: { name: "模型一", reasoning_efforts: ["low", "high"], supports_image: true },
          m2: { reasoning_efforts: [] },
        },
      },
    ],
  };

  it("回填并按模型保留元数据", () => {
    const [f] = formsFromSettings(withMeta);
    expect(f.modelMeta.m1.name).toBe("模型一");
    expect(f.modelMeta.m1.supports_image).toBe(true);
    expect(f.modelMeta.m2).toEqual({ name: undefined, reasoning_efforts: [], supports_image: false });
  });

  it("提交补丁带 model_meta，且只保留仍存在的模型", () => {
    const [f] = formsFromSettings(withMeta);
    f.models = ["m1"];
    const [p] = buildProviderPatches([f]);
    expect(p.models).toEqual(["m1"]);
    expect(p.model_meta.m1.name).toBe("模型一");
    expect(p.model_meta.m2).toBeUndefined();
  });

  it("模型选择器使用显示名与元数据", () => {
    const opts = modelOptionsFromSettings(withMeta);
    expect(opts.map((o) => o.label)).toEqual(["模型一 · 我的网关", "m2 · 我的网关"]);
    expect(opts[0].spec.supports_image).toBe(true);
  });

  it("推理等级候选是「默认 + 声明的档位」", () => {
    expect(effortChoices({ reasoning_efforts: ["low", "high"] })).toEqual(["", "low", "high"]);
    // 没有声明档位的模型不该出现推理等级。
    expect(effortChoices({})).toEqual([]);
    expect(effortChoices(undefined)).toEqual([]);
  });

  it("没有有效选择时用「默认」，不声明推理等级", () => {
    const spec = { reasoning_efforts: ["low", "high"] };
    expect(effortFor(spec, "low")).toBe("low");
    expect(effortFor(spec, "")).toBe("");
    expect(effortFor(spec, undefined)).toBe("");
    expect(effortFor(spec, "nope")).toBe("");
    expect(effortFor({ reasoning_efforts: ["low"] }, "high")).toBe("");
    expect(effortFor({}, "high")).toBe("");
  });

  it("切档位后：有进程就按同一 id 重开、没有进程就什么都不做", () => {
    // 档位没变：不动（白杀一次进程没有意义）。
    expect(effortApply("ready", "high", "high")).toBe("none");
    expect(effortApply("busy", "high", "high")).toBe("none");
    // 空闲（含「默认」空串）→ 按同一 id 重开。
    expect(effortApply("ready", "high", "low")).toBe("restart");
    expect(effortApply("ready", "high", "")).toBe("restart");
    expect(effortApply("starting", "", "high")).toBe("restart");
    // 进行中同样立刻重开：延迟重开会把「等这一轮结束」变成逐会话状态，
    // 而档位是全局设置，别的对话也会跟着挂上提示（见 effortApply 的注释）。
    // 打断这一轮由界面在调用前二次确认。
    expect(effortApply("busy", "high", "low")).toBe("restart");
    // 没有活着的进程：下次打开对话自然按新档位起。
    expect(effortApply("closed", "high", "low")).toBe("none");
    expect(effortApply(undefined, undefined, "low")).toBe("none");
  });

  it("model_meta 为 null 时归一成空对象", () => {
    const raw = {
      ...withMeta,
      providers: [{ ...withMeta.providers[0], model_meta: null as unknown as Record<string, never> }],
    };
    const s = normalizeSettings(raw)!;
    expect(s.providers[0].model_meta).toEqual({ m1: { name: undefined, reasoning_efforts: [], supports_image: false }, m2: { name: undefined, reasoning_efforts: [], supports_image: false } });
  });
});

describe("容量字段", () => {
  // **后缀按 1000 进位**，与上下文占用显示（lib/usage 的 formatTokens）同一套进制：
  // token 是十进制计数，厂商说的「1M 上下文」就是 1,000,000 token。
  it("1M / 256K 按 1000 进位解析，空白表示未声明", () => {
    expect(parseCapacity("1M")).toBe(1_000_000);
    expect(parseCapacity("256K")).toBe(256_000);
    expect(parseCapacity("262144")).toBe(262_144);
    expect(parseCapacity("2.3M")).toBe(2_300_000);
    expect(parseCapacity("  ")).toBeUndefined();
    expect(parseCapacity("128k")).toBe(128_000);
  });

  it("非法写法返回 null，由界面标红而不是写 0", () => {
    expect(parseCapacity("128KB")).toBeNull();
    expect(parseCapacity("-1")).toBeNull();
    expect(parseCapacity("abc")).toBeNull();
  });

  it("格式化成最短 K/M 形式", () => {
    expect(formatCapacity(1_000_000)).toBe("1M");
    expect(formatCapacity(256_000)).toBe("256K");
    expect(formatCapacity(300_000)).toBe("300K");
    expect(formatCapacity(undefined)).toBe("");
  });

  // 只在能精确还原时才缩写：近似值（262144 → 262.1K）填回输入框再解析就变了，
  // 用户什么都没改、值自己漂了。网关回来的非整千值就该原样显示。
  it("非整千的值原样输出，往返不漂移", () => {
    expect(formatCapacity(1_024_000)).toBe("1024000");
    // 往返稳定：再解析回来必须还是同一个值（写进输入框不会被改掉）。
    for (const text of ["1M", "256K", "1.5M", "1000000"]) {
      const value = parseCapacity(text) as number;
      expect(parseCapacity(formatCapacity(value) as string)).toBe(value);
    }
  });
  // 有些模型按 MiB 声明窗口（DeepSeek 官方的 1048576 就是 1MiB）。显示成 1048576
  // 认不出它是 1M，所以按 2 的幂次认、写成整齐的 1M / 256K。
  it("2 的幂次的窗口回显成 1M / 256K", () => {
    expect(formatCapacity(1_048_576)).toBe("1M");
    expect(formatCapacity(262_144)).toBe("256K");
    expect(formatCapacity(2_097_152)).toBe("2M");
    expect(formatCapacity(131_072)).toBe("128K");
  });

  // 与底栏「已用 / 窗口」的分母（lib/usage 的 formatTokens）同一进制：
  // 用户填 1M，设置里回显 1M，占用弹层里也是 1M。
  it("与上下文占用显示用同一套单位", () => {
    expect(formatCapacity(parseCapacity("1M") as number)).toBe(formatTokens(1_000_000));
    expect(formatCapacity(parseCapacity("300K") as number)).toBe(formatTokens(300_000));
    // 2 的幂次的窗口两边写法必须一致，否则「设置里 1M、底栏 1M」只是巧合。
    expect(formatCapacity(1_048_576)).toBe(formatTokens(1_048_576));
    expect(formatCapacity(262_144)).toBe(formatTokens(262_144));
  });

  it("保存时只提交正数容量，网关回填的值能往返", () => {
    const f = formsFromSettings(sample)[0];
    const patch = buildProviderPatches([
      {
        ...f,
        models: ["cn:deepseek"],
        modelMeta: {
          "cn:deepseek": { context_window: 1_000_000, max_output_tokens: 128_000, reasoning_efforts: [] },
        },
      },
    ])[0];
    expect(patch.model_meta["cn:deepseek"].context_window).toBe(1_000_000);
    expect(patch.model_meta["cn:deepseek"].max_output_tokens).toBe(128_000);
  });
});

// 上下文窗口与最大输出是**进程启动参数**（`CLAUDE_CODE_MAX_CONTEXT_TOKENS` /
// `CLAUDE_CODE_MAX_OUTPUT_TOKENS`，见 settings.Env()），同一提供商内换模型走的是
// `set_model` 热切换，进程环境不跟着变——CLI 会一直按旧模型的窗口判断压缩、报旧的分母。
describe("换模型时的容量重启判定", () => {
  it("两个模型都声明了不同的窗口 → 必须重启", () => {
    expect(capacityApply("ready", { context_window: 200_000 }, { context_window: 1_000_000 })).toBe("restart");
  });

  it("只差最大输出也算（同一个环境变量族）", () => {
    expect(
      capacityApply("ready", { context_window: 1_000_000, max_output_tokens: 8_192 }, { context_window: 1_000_000, max_output_tokens: 128_000 }),
    ).toBe("restart");
  });

  // 「一边声明、一边没声明」同样要重启：变量该出现或该消失，而它已经挂在进程上了。
  it("从声明切到未声明（或反过来）也要重启", () => {
    expect(capacityApply("ready", { context_window: 1_000_000 }, undefined)).toBe("restart");
    expect(capacityApply("ready", undefined, { context_window: 1_000_000 })).toBe("restart");
  });

  // 两个都没声明时窗口由 CLI 按模型名自己判断，热切换即可——这是第三方模型最常见的情形，
  // 为此每次都重启进程会把「无感换模型」这件事废掉。
  it("两边都没声明 → 热切换，不重启", () => {
    expect(capacityApply("ready", undefined, { name: "别的模型" })).toBe("none");
    expect(capacityApply("ready", {}, { context_window: undefined })).toBe("none");
  });

  it("容量相同 → 不重启", () => {
    expect(capacityApply("ready", { context_window: 1_000_000 }, { context_window: 1_000_000 })).toBe("none");
  });

  // 没有活着的进程（从没起过 / 已被空闲回收）：下次打开自然按新模型起，不必为一件
  // 不会发生的事弹确认框。
  it("进程不在就不必重启", () => {
    expect(capacityApply(undefined, { context_window: 200_000 }, { context_window: 1_000_000 })).toBe("none");
    expect(capacityApply("closed", { context_window: 200_000 }, { context_window: 1_000_000 })).toBe("none");
  });
});

/** 两份提供商各声明一套容量：`cn:deepseek` 200K、`big:model` 1M。 */
const gwSettings: PublicSettings = {
  ...sample,
  providers: [
    { ...sample.providers[0], model_meta: { "cn:deepseek": { context_window: 200_000 } } },
    {
      id: "gw2",
      name: "另一个网关",
      base_url: "https://gw2.example",
      api_key_set: true,
      api_key_masked: "sk-•••5678",
      auth: "x-api-key",
      models_path: "",
      models: ["big:model"],
      model_meta: { "big:model": { context_window: 1_000_000, max_output_tokens: 64_000 } },
    },
  ],
};

describe("sessionStateOf", () => {
  // 两处（store 与 ChatPane）必须用同一个兜底顺序，否则会出现「界面弹了确认却不重启」。
  it("进程状态优先，其次记录", () => {
    expect(sessionStateOf("busy", "ready")).toBe("busy");
    expect(sessionStateOf(undefined, "ready")).toBe("ready");
  });

  // **不要补 "idle"**：`capacityApply` 把「没有状态」当成「进程不在」→ 不重启；
  // 补成 "idle" 会让它落进「进程在、容量变了」→ 后端根本没有进程可重开却照样弹确认框。
  it("两处都没有时不补默认值", () => {
    expect(sessionStateOf(undefined, undefined)).toBeUndefined();
    expect(capacityApply(sessionStateOf(undefined, undefined), { context_window: 1 }, { context_window: 2 })).toBe("none");
  });

  // 空串也是「有值」：`states[sid]` 在会话刚建、CLI 还没报状态时可能是空串，
  // 那时应当照它判（空串在 capacityApply 里落到「进程不在 → 不重启」）。
  it("空串不触发兜底", () => {
    expect(sessionStateOf("", "ready")).toBe("");
  });
});

describe("providerRef", () => {
  it("已保存的提供商带上 id", () => {
    const ref = providerRef({ ...blankProvider([]), isNew: false, id: "gw", baseUrl: "https://x", modelsPath: "/m" });
    expect(ref).toMatchObject({ provider_id: "gw", base_url: "https://x", models_path: "/m" });
  });

  // 草稿的 id 是预填的（从预置新建时就有了），只判 `id === ""` 会让后端去读一把
  // 根本不存在的已存密钥。判据是 `isNew`。
  it("未保存的草稿即使 ID 已预填也送空 provider_id", () => {
    const ref = providerRef({ ...blankProvider([]), id: "preset-id", isNew: true });
    expect(ref.provider_id).toBe("");
  });
});

describe("capacityRestartNeeded", () => {
  const base = {
    settings: gwSettings,
    state: "ready" as string | undefined,
    sessionState: "ready",
    fromProvider: "gw",
    fromModel: "cn:deepseek",
    toProvider: "gw2",
    toModel: "big:model",
  };

  it("容量变了 → 要重启", () => {
    expect(capacityRestartNeeded(base)).toBe(true);
  });

  it("同一模型 → 不重启", () => {
    expect(capacityRestartNeeded({ ...base, toProvider: "gw", toModel: "cn:deepseek" })).toBe(false);
  });

  // 进程不在（`closed` / 没记录）时不为一件不会发生的事弹确认框。
  it("进程不在就不必重启", () => {
    expect(capacityRestartNeeded({ ...base, state: "closed" })).toBe(false);
    expect(capacityRestartNeeded({ ...base, state: undefined, sessionState: undefined })).toBe(false);
  });

  // 模型不在设置里（刚删掉 / 拼错）时按「未声明」处理，不能抛异常。
  it("目标模型查不到时按未声明比较", () => {
    expect(capacityRestartNeeded({ ...base, toProvider: "gw2", toModel: "不存在" })).toBe(true);
    expect(capacityRestartNeeded({ ...base, settings: null })).toBe(false);
  });
});
