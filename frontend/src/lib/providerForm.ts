// 提供商表单 ↔ 接口补丁的转换（纯函数，可单测）。
//
// 安全边界：密钥输入框永远从空开始，只有用户真的敲了内容才提交；
// 清空必须显式走 clearKey，否则「只改模型列表」会把已存密钥抹掉。
//
// 模型能力元数据（显示名 / 推理强度 / 图片）跟 `models` 分开存：
// 模型 ID 列表来自网关，元数据由用户补充，用 model_meta 按 ID 索引。

import type { AuthMethod, ModelSpec, PublicProvider, PublicSettings } from "../transport/types";
import { NPM_MIRROR_DEFAULT } from "./npmMirror";
import { binaryTokenText } from "./usage";

/**
 * CLI `--effort` 接受的档位（见 claude --help）。
 *
 * 没有「协议」选项：claude CLI 只会说 Anthropic Messages，请求体、路径与鉴权
 * 都不是可切换的。任何原生 API 不是 Anthropic Messages 的服务，要接进来只能靠
 * 服务商自己提供 Anthropic 兼容端点（`/anthropic` 之类）或用户自架中转——
 * 那个事实写在预设目录的筛选里，不写成一个假装能选的下拉。
 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** 「默认」档：不向 API 声明推理等级，也是没有任何显式选择时的取值。 */
export const EFFORT_DEFAULT = "";

export interface ProviderForm {
  /** 仅前端使用的稳定 key：新建时 id 还是空，不能拿 id 当 React key。 */
  uid: string;
  /** 提供商 ID；新建时必须由用户手动输入。 */
  id: string;
  name: string;
  baseUrl: string;
  /** 空串表示「不修改已保存的密钥」。 */
  apiKey: string;
  /** 这把密钥放进哪个请求头（x-api-key / bearer）。 */
  auth: AuthMethod;
  clearKey: boolean;
  modelsPath: string;
  models: string[];
  /** 按模型 ID 的能力元数据。 */
  modelMeta: Record<string, ModelSpec>;
  /** 子代理模型（必须是 models 里的一项）；空串 = 不指定。 */
  subagentModel: string;
  /** 本地标记：是否为尚未保存的新提供商（用于展示「未保存」）。 */
  isNew?: boolean;
}

export interface ProviderPatch {
  id: string;
  name: string;
  base_url: string;
  api_key?: string;
  auth: AuthMethod;
  clear_key?: boolean;
  models_path: string;
  models: string[];
  model_meta: Record<string, ModelSpec>;
  subagent_model: string;
}

/** 只保留正的整数容量；0/负数/脏值按未声明处理。 */
function capacity(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function specOf(raw: ModelSpec | undefined): ModelSpec {
  const spec = raw ?? {};
  return {
    name: spec.name?.trim() || undefined,
    reasoning_efforts: [...(spec.reasoning_efforts ?? [])],
    supports_image: Boolean(spec.supports_image),
    context_window: capacity(spec.context_window),
    max_output_tokens: capacity(spec.max_output_tokens),
  };
}

/**
 * 容量输入接受的写法：数字，可带 K/M 后缀。
 *
 * **后缀按 1000 进位**（`1M = 1000K = 1000000`），与上下文占用显示（`lib/usage` 的
 * `formatTokens`）同一套进制——token 是十进制计数，厂商说的「1M 上下文」就是 1,000,000
 * token。填 `300K` 存 `300000`、底栏显示 `300K`，两边对得上。
 *
 * 无后缀的纯数字照原样（`262144` 就是 262144）：那是网关回来的实际值，不该被再乘一次。
 */
const CAPACITY_PATTERN = /^(\d+(?:\.\d+)?)([km])?$/i;
const CAPACITY_SCALE = { k: 1_000, m: 1_000_000 } as const;

/**
 * 解析容量输入。
 *
 * @returns 空白 → undefined（表示未声明）；无法解析 → null（由界面标红，
 *          不写入配置，避免把 0 当成「无限」传给 CLI）。
 */
export function parseCapacity(text: string): number | undefined | null {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const match = CAPACITY_PATTERN.exec(trimmed);
  if (!match) return null;
  const suffix = match[2]?.toLowerCase();
  const scale = suffix === "k" || suffix === "m" ? CAPACITY_SCALE[suffix] : 1;
  // 一律取整：token 数没有小数（`2.3M` = 2300000 本来就整），顺带吃掉 `2.3 * 1e6`
  // 在二进制浮点里差的那几个 ULP。
  return Math.round(Number(match[1]) * scale);
}

/**
 * 把 token 数写成最短的 K/M 形式，**用于输入框回显**。
 *
 * 与展示用的 `lib/usage.formatTokens` 是两件事：那个保留一位小数、可以近似
 * （`262144` → `262.1K`），看着好读，但填回输入框再解析就成了 `262100`——用户什么都没
 * 改、值自己漂了。所以这里只在能**精确还原**时才缩写，其余原样输出数字。
 *
 * 2 的幂次的窗口走另一条路（`binaryTokenText`）：`1048576` → `1M`、`262144` → `256K`。
 * 这些值本来就是按 MiB 声明的，显示成 `1048576` 反而认不出它就是 1M。
 *
 * 展示位置（模型徽章、确认框文案、底栏）用 `formatTokens`，那才是给人读的。
 */
export function formatCapacity(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return "";
  if (!Number.isInteger(value)) return String(value);
  // 2 的幂次的整齐值先认（1048576 → 1M、262144 → 256K）：它们本来就是按 1024 声明的。
  const binary = binaryTokenText(value);
  if (binary) return binary;
  // 其余按 1000 制，且只在能精确还原时才缩写。
  // 单位按**数值大小**挑，不是从大往小试：`300000` 用 M 能写成 `0.3M`（也是精确的），
  // 但读起来像 0.3 个 M，不如 `300K`。与 `formatTokens` 的档位保持一致。
  const unit = value >= CAPACITY_SCALE.m ? CAPACITY_SCALE.m : value >= CAPACITY_SCALE.k ? CAPACITY_SCALE.k : 0;
  if (unit === 0) return String(value);
  const text = exactText(value, unit);
  return text ? `${text}${unit === CAPACITY_SCALE.m ? "M" : "K"}` : String(value);
}

/** `value` 在 `unit` 下能否用整数或一位小数精确表示；能就返回那个写法。 */
function exactText(value: number, unit: number): string | undefined {
  const scaled = value / unit;
  for (const decimals of [0, 1]) {
    const text = scaled.toFixed(decimals);
    if (Number(text) * unit === value) return text;
  }
  return undefined;
}

function fromPublic(p: PublicProvider): ProviderForm {
  const meta: Record<string, ModelSpec> = {};
  for (const id of p.models ?? []) meta[id] = specOf(p.model_meta?.[id]);
  return {
    uid: p.id,
    id: p.id,
    name: p.name || "",
    baseUrl: p.base_url ?? "",
    apiKey: "",
    auth: p.auth ?? "x-api-key",
    clearKey: false,
    modelsPath: p.models_path ?? "",
    models: [...(p.models ?? [])],
    modelMeta: meta,
    subagentModel: p.subagent_model ?? "",
  };
}

/**
 * 把后端返回的 settings 归一化。
 *
 * 后端曾经在「提供商没有模型」时序列化出 `"models": null`，
 * 前端直接 `p.models.map` 会抛 TypeError 导致整页白屏。这里统一兜底。
 */
export function normalizeSettings(s: PublicSettings | null): PublicSettings | null {
  if (!s) return s;
  const providers = (s.providers as unknown as PublicProvider[] | null | undefined) ?? [];
  return {
    ...s,
    locale: s.locale || "zh",
    font_size: s.font_size || 15,
    proxy_url: s.proxy_url || "",
    // 空串是合法取值（不注入镜像源），只有字段缺失（老后端）才补默认镜像。
    npm_mirror: s.npm_mirror ?? NPM_MIRROR_DEFAULT,
    title_cadence: s.title_cadence || "first-prompt",
    idle_minutes: s.idle_minutes || 10,
    max_sessions: s.max_sessions || 8,
    subagent_max_concurrent: s.subagent_max_concurrent || 10,
    subagent_spawn_depth: s.subagent_spawn_depth || 1,
    cleanup_period_days: s.cleanup_period_days || 180,
    login_ttl_hours: s.login_ttl_hours || 24,
    auto_mode_enabled: s.auto_mode_enabled ?? false,
    providers: providers.map((p) => {
      const models = ((p.models as unknown as string[] | null | undefined) ?? []).filter(Boolean);
      const rawMeta = (p.model_meta as unknown as Record<string, ModelSpec> | null | undefined) ?? {};
      const model_meta: Record<string, ModelSpec> = {};
      for (const id of models) model_meta[id] = specOf(rawMeta[id]);
      return { ...p, models, model_meta };
    }),
    selected: s.selected ?? { provider: "", model: "" },
    image_gen: s.image_gen ?? { provider: "", model: "" },
    thinking_translation: {
      mode: s.thinking_translation?.mode || "off",
      provider: s.thinking_translation?.provider ?? "",
      model: s.thinking_translation?.model ?? "",
    },
    timeline_enabled: s.timeline_enabled ?? false,
    timeline_active: s.timeline_active ?? false,
    terminal_enabled: s.terminal_enabled ?? false,
    terminal_active: s.terminal_active ?? false,
  };
}

export function formsFromSettings(s: PublicSettings | null): ProviderForm[] {
  return (s?.providers ?? []).map(fromPublic);
}

/** 新建一个尚未保存的提供商。 */
export function blankProvider(existing: ProviderForm[]): ProviderForm {
  const base = `draft-${existing.length + 1}`;
  let uid = base;
  let n = 1;
  const taken = new Set(existing.map((p) => p.uid));
  while (taken.has(uid)) {
    n += 1;
    uid = `${base}-${n}`;
  }
  return {
    uid,
    id: "",
    name: "",
    baseUrl: "",
    apiKey: "",
    // 自定义中转默认 x-api-key（官方端点的行为）；预置会按各家端点覆盖。
    auth: "x-api-key",
    clearKey: false,
    modelsPath: "",
    models: [],
    modelMeta: {},
    subagentModel: "",
    isNew: true,
  };
}

/** 构造提交补丁。密钥留空不提交；清除只认 clearKey。 */
export function buildProviderPatches(forms: ProviderForm[]): ProviderPatch[] {
  return forms.map((f) => {
    const models = [...new Set(f.models.map((m) => m.trim()).filter(Boolean))];
    const model_meta: Record<string, ModelSpec> = {};
    for (const id of models) model_meta[id] = specOf(f.modelMeta[id]);
    const patch: ProviderPatch = {
      id: f.id.trim(),
      name: f.name.trim() || f.id.trim(),
      base_url: f.baseUrl.trim(),
      auth: f.auth === "bearer" ? "bearer" : "x-api-key",
      models_path: f.modelsPath.trim(),
      models,
      model_meta,
      // 被删掉的模型不可能再是子代理模型：界面已经在下拉里换过值，
      // 这里再兜一次，免得手改表单或旧草稿送出悬空 ID（后端也会清）。
      subagent_model: models.includes(f.subagentModel) ? f.subagentModel : "",
    };
    const key = f.apiKey.trim();
    if (key) patch.api_key = key;
    if (f.clearKey) patch.clear_key = true;
    return patch;
  });
}

/** 所有已添加模型（跨提供商），供对话页选择。 */
export interface ModelOption {
  provider: string;
  providerName: string;
  model: string;
  label: string;
  spec: ModelSpec;
}

function providerOptions(p: PublicProvider): ModelOption[] {
  return (p.models ?? []).map((m) => {
    const spec = specOf(p.model_meta?.[m]);
    return {
      provider: p.id,
      providerName: p.name || p.id,
      model: m,
      label: `${spec.name || m} · ${p.name || p.id}`,
      spec,
    };
  });
}

/** 从已保存设置构造模型选择器选项。 */
export function modelOptionsFromSettings(s: PublicSettings | null): ModelOption[] {
  return (s?.providers ?? []).flatMap(providerOptions);
}

export function allModelOptions(forms: ProviderForm[]): ModelOption[] {
  const out: ModelOption[] = [];
  for (const p of forms) {
    for (const m of p.models ?? []) {
      const spec = specOf(p.modelMeta[m]);
      out.push({
        provider: p.id,
        providerName: p.name || p.id,
        model: m,
        label: `${spec.name || m} · ${p.name || p.id}`,
        spec,
      });
    }
  }
  return out;
}

/** 按 provider+model 找选项。 */
export function findOption(options: ModelOption[], provider: string, model: string): ModelOption | undefined {
  return options.find((o) => o.provider === provider && o.model === model);
}

/**
 * 模型可选的推理档位：默认 + 设置里声明的档位（对齐 DSH 的档位列表）。
 *
 * 模型没有声明档位时返回空数组——这时菜单里连「默认」都不该出现，
 * 推理等级对它是没有意义的选项。
 */
export function effortChoices(spec: ModelSpec | undefined): string[] {
  const efforts = spec?.reasoning_efforts ?? [];
  if (efforts.length === 0) return [];
  return [EFFORT_DEFAULT, ...efforts];
}

/** 选中档位归一化：不在候选里的值（含旧配置）一律回落到「默认」，不声明推理等级。 */
export function effortFor(spec: ModelSpec | undefined, selected: string | undefined): string {
  const choices = effortChoices(spec);
  if (choices.length === 0) return "";
  return selected !== undefined && choices.includes(selected) ? selected : EFFORT_DEFAULT;
}

/**
 * 档位的显示名：空串是「默认」（不向 API 声明推理等级），其余首字母大写，
 * `xhigh` 写成可读的 Extra high。
 *
 * 空串返回空串，由调用方补「默认 / Default」——它是界面自己的词，不是设置里的值。
 */
export function effortName(effort: string): string {
  if (!effort) return "";
  if (effort === "xhigh") return "Extra high";
  return effort[0].toUpperCase() + effort.slice(1);
}

/**
 * 改一项「只在进程启动时固定」的设置之后，已在跑的会话怎么跟上。
 *
 * "none" = 没有活着的进程（下次打开对话自然按新值起），或这次改的根本不影响进程。
 */
export type RestartApply = "none" | "restart";

/** 切档位的结论（与 `capacityApply` 同一套取值，名字保留是因为调用方按语义读）。 */
export type EffortApply = RestartApply;

/**
 * 切档位后怎么让已在跑的会话生效。
 *
 * claude 的 `--effort` 只在进程启动时固定（控制协议里没有 set_effort），所以只能按
 * 同一 id 重开进程（`--resume` 保住上下文）。**不做「等这一轮结束再重开」**：
 * 那样档位设置是全局的、而重开是延迟的，别的对话也会跟着挂上一条「将在重开会话后
 * 生效」的提示（曾经就是这个症状）。界面在切之前二次确认（重启会中断正在进行的一轮），
 * 确认即重开。
 *
 * "none" = 没有活着的进程，下次打开对话自然按新档位起。
 */
export function effortApply(
  state: string | undefined,
  sessionEffort: string | undefined,
  nextEffort: string,
): EffortApply {
  if (!state || state === "closed") return "none";
  if ((sessionEffort ?? "") === (nextEffort ?? "")) return "none";
  return "restart";
}

/**
 * 换模型后要不要为了「容量」重启进程。
 *
 * 上下文窗口与最大输出是 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` / `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
 * 两个**进程环境变量**（`settings.Env()` 按进程启动那一刻选中的模型算）。同一提供商内
 * 换模型走的是 `set_model` 热切换，进程环境不会跟着变：CLI 仍按旧模型的窗口判断压缩，
 * `result.modelUsage.contextWindow` 也照旧报旧值——界面上就是「换了模型，上下文占用
 * 的分母还是老的」。CLI 没有能改它们的控制请求，只能重启。
 *
 * **「一边声明、一边没声明」同样要重启**：那时变量该出现或该消失，而它已经挂在进程上了。
 * 两边都没声明时窗口由 CLI 按模型名自己判断，热切换即可（这也是最常见的情形）。
 */
export function capacityApply(
  state: string | undefined,
  sessionSpec: ModelSpec | undefined,
  nextSpec: ModelSpec | undefined,
): RestartApply {
  if (!state || state === "closed") return "none";
  if (capacityOf(sessionSpec) === capacityOf(nextSpec)) return "none";
  return "restart";
}

/** 参与「要不要重启」比较的那几个容量值（未声明按 0，即「不注入」）。 */
function capacityOf(spec: ModelSpec | undefined): string {
  return `${spec?.context_window ?? 0}/${spec?.max_output_tokens ?? 0}`;
}

/**
 * 会话状态的两个来源折成一个：`states[sid]`（CLI 报的）优先，记录里的次之。
 *
 * **两边都是 undefined 时返回 undefined，不要补一个 "idle"**：`capacityApply` 把
 * 「没有状态」当成「进程不在」→ 不重启。补成 "idle" 会让它落进「进程在、容量变了」
 * → 每次都弹一句「要重开这条会话吗」，而那时后端根本没有进程可重开。
 */
export function sessionStateOf(
  state: string | undefined,
  sessionState: string | undefined,
): string | undefined {
  return state ?? sessionState;
}

/**
 * store 侧判定：「这条对话换到 `provider/model` 之后，进程要不要为容量重启」。
 *
 * 与 `ChatPane` 的那次判定必须给同一个答案（它在弹确认框之前判、这里在真正执行之前
 * 判），所以两边都走 `capacityApply`，只把「拿哪两个 spec」这一步收在这里：
 *
 * - 旧的：**进程报的** provider/model（`sess`），不是 `conversations.json` 里的记录——
 *   记录可能已经被这次操作写过，拿它当旧值等于「新旧相同、永远不用重启」。
 * - 新的：目标 provider/model 在设置里查出来的 spec。
 *
 * 查不到 spec（模型不在列表里、提供商刚被删）时按「未声明」处理，与 `capacityOf` 一致。
 */
export function capacityRestartNeeded(input: {
  settings: PublicSettings | null;
  /** `states[sid]`；缺省时退回 `sessionState`。 */
  state?: string;
  sessionState?: string;
  /** 进程此刻报的提供商与模型。 */
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
}): boolean {
  const options = modelOptionsFromSettings(input.settings);
  const from = findOption(options, input.fromProvider, input.fromModel)?.spec;
  const to = findOption(options, input.toProvider, input.toModel)?.spec;
  return capacityApply(sessionStateOf(input.state, input.sessionState), from, to) !== "none";
}

/**
 * 把草稿提供商转成 `/api/settings/models` 与 `/api/settings/verify` 需要的入参。
 *
 * **`provider_id` 为空串表示「这是还没保存的草稿」**：后端据此不去读已存的密钥，
 * 只用请求体里带来的那把。判据是 `isNew` 而不是 `id === ""`——从预置新建的卡片
 * ID 是预填好的（`blankProvider` 只是把 id 留空，用户一选预置就填上了），那时
 * 后端会拿空密钥去问端点，问回来的一定是 401。
 */
export function providerRef(form: ProviderForm): {
  provider_id: string;
  base_url: string;
  api_key: string;
  auth: AuthMethod;
  models_path: string;
} {
  return {
    provider_id: form.isNew ? "" : form.id,
    base_url: form.baseUrl,
    api_key: form.apiKey,
    auth: form.auth,
    models_path: form.modelsPath,
  };
}
