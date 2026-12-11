// 「设置 → 模型」里那两次问答的数据层：**拉目录**与**单模型验证**。
//
// 与 useSkillsStore / useMcpStore / usePluginStore 同一条理由单独开一个 store：
// 只在设置弹窗里用，数据跟着弹窗生命周期走，与对话完全无关。它原来住在
// useAppStore 里，是那个文件里唯一一组**与聊天域零耦合**的状态（消费方只有
// ModelsSettings.tsx），却是全文件改动第三频繁的区域。
//
// 两条并发规矩（原文照搬，别再各写一遍）：
//
//   - 目录是**全局单份**（`modelsFor` + `gatewayModels`）。两张提供商卡片先后点
//     「获取」时，先发的那次晚回来会顶掉后一次的目录——弹窗里摆着 A 的模型，
//     确认后却写进 B，用户看到的是「加了几个不存在的模型」。用序号只认最后一次。
//   - 单模型验证同理。key 是 `uid/model`：同一张卡片里的不同模型各自有自己的结论，
//     `pending` 单独标出来（只靠 detail 里那句「验证中…」判断会把「后端真的这么
//     说了」也当成在跑）。

import { create } from "zustand";
import { apiFetch } from "../lib/runtime";
import { errText } from "../lib/errors";
import { providerRef, type ProviderForm } from "../lib/providerForm";
import type { AuthMethod, GatewayModel, ModelsResult, ProbeResult } from "../transport/types";

/** `modelsAttempts` 的一条：后端试过的路径与它给的状态码（弹窗「高级」里展示）。 */
export interface ModelsAttempt {
  path: string;
  status: number;
  note: string;
}

export interface ModelsState {
  /**
   * 最近一次拉目录是谁发起的（表单 uid，未保存的草稿没有 id）。
   *
   * 弹窗用它的**变化**判断「这次结果是不是为我拉的」：新发一次请求时它会立刻变，
   * 之后哪怕请求失败（`gatewayModels` 被清空、`modelsError` 留空）也能认出来，
   * 不必靠 `gatewayModels.length === 0` 去猜（上一家没模型时那个条件恒成立）。
   */
  modelsFor: string;
  /** `modelsFor` 那次请求还在飞（弹窗据此显示「正在获取模型列表…」）。 */
  modelsLoading: boolean;
  gatewayModels: GatewayModel[];
  modelsError: string | null;
  modelsRaw: string;
  modelsAttempts: ModelsAttempt[];
  /**
   * 拉目录时「按配置的认证方式被拒、换成它才成功」的那一种（x-api-key / bearer）。
   * 非空且与表单当前值不同时，卡片会把它写回「认证方式」并提示保存——
   * 对话没有重试的机会，这里不改就等于下一次对话照旧 401。
   */
  modelsAuthSwitchedTo: AuthMethod | "";
  /**
   * 单模型验证的最近一次结果。key 是 `uid/model`——同一张卡片里的不同模型
   * 各自有自己的结论，`pending` 单独标出来。
   */
  verify: { key: string; pending: boolean; result: ProbeResult | null } | null;

  fetchModelsFor: (form: ProviderForm) => Promise<void>;
  /**
   * 验证一个模型。**返回这一次的结论**（`null` = 被后一次验证顶掉了，结论属于那一次）：
   * 调用方要拿它弹一句回执，光有 store 里的 `verify` 分不清「本次结果」与「别处的旧结果」。
   */
  verifyModelFor: (form: ProviderForm, model: string) => Promise<ProbeResult | null>;
}

/** 单模型验证的序号：只认最后一次发出去的结果（先点 A 再点 B 时 A 的迟到响应作废）。 */
let verifySeq = 0;

/**
 * 「获取可用模型」的序号：与 `verifySeq` 同一条规矩。
 *
 * 目录是全局单份（`modelsFor` + `gatewayModels`），两张卡片先后点「获取」时，
 * 先发的那次晚回来就会顶掉后一次的目录。
 */
let modelsSeq = 0;

const EMPTY = {
  modelsFor: "",
  modelsLoading: false,
  gatewayModels: [],
  modelsError: null,
  modelsRaw: "",
  modelsAttempts: [],
  modelsAuthSwitchedTo: "" as const,
  verify: null,
};

export const useModelsStore = create<ModelsState>()((set) => ({
  ...EMPTY,

  fetchModelsFor: async (form) => {
    // key 用表单 uid：弹窗靠它的变化判断「结果到了」，而未保存的草稿 id 是空串，
    // 用 id 时上一家的目录会看起来像这一家的。
    const key = form.uid || form.id;
    const seq = ++modelsSeq;
    set({ modelsFor: key, modelsLoading: true, gatewayModels: [], modelsError: null, modelsRaw: "", modelsAttempts: [], modelsAuthSwitchedTo: "" });
    try {
      const r = await apiFetch<ModelsResult>("/api/settings/models", {
        method: "POST",
        body: JSON.stringify(providerRef(form)),
      });
      // 只认最后一次发出去的请求：先点 A 再点 B 时，A 的迟到响应不能把 B 的
      // 目录（连同它自己的 `modelsFor`）顶掉。
      if (seq !== modelsSeq) return;
      if (r.models && r.models.length > 0) {
        set({
          modelsLoading: false,
          gatewayModels: r.models,
          modelsAttempts: r.attempts ?? [],
          modelsAuthSwitchedTo: r.auth?.switched_to ?? "",
        });
      } else {
        set({
          modelsLoading: false,
          gatewayModels: [],
          modelsError: r.detail || "未获取到模型",
          modelsRaw: r.raw ?? "",
          modelsAttempts: r.attempts ?? [],
        });
      }
    } catch (e) {
      if (seq !== modelsSeq) return;
      set({ modelsLoading: false, gatewayModels: [], modelsError: errText(e), modelsRaw: "" });
    }
  },

  verifyModelFor: async (form, model) => {
    if (!model.trim()) return null;
    // key 用 uid：草稿的 id 是空串，两张草稿的同名模型会共用一个 key。
    const key = `${form.uid || form.id}/${model}`;
    const seq = ++verifySeq;
    set({ verify: { key, pending: true, result: null } });
    try {
      const r = await apiFetch<ProbeResult>("/api/settings/verify", {
        method: "POST",
        body: JSON.stringify({ ...providerRef(form), model }),
      });
      // 被后一次验证顶掉：结论归那一次，这里不写 store、也不给调用方回执，
      // 否则「先点 A 再点 B」会先后弹两条互相矛盾的提示。
      if (seq !== verifySeq) return null;
      set({ verify: { key, pending: false, result: r } });
      return r;
    } catch (e) {
      if (seq !== verifySeq) return null;
      const result: ProbeResult = { ok: false, endpoint: "", method: "", status: 0, latency_ms: 0, detail: errText(e) };
      set({ verify: { key, pending: false, result } });
      return result;
    }
  },
}));

/** 仅用于测试：清空状态与两个序号。 */
export function __resetModelsState(): void {
  modelsSeq = 0;
  verifySeq = 0;
  useModelsStore.setState({ ...EMPTY });
}
