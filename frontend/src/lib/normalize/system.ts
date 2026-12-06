// `system/*` 帧 → 消息流里的系统提示。
//
// 只有结构化字段、没有 `content` 的那些子类型（`api_retry`、压缩态、hook 失败）
// **必须显式接**，否则界面毫无反应——见 AGENTS 4.7 那张分支表。

import type { Item } from "../model";

import { isLocalCommandEcho } from "../transcriptRows";

import { compactMetaOf, formatTokens } from "../usage";

import { type Raw, nextId, seqOf, stripAnsi } from "./raw";

export function applySystem(items: Item[], m: Raw, at: number): Item[] {
  const subtype = typeof m.subtype === "string" ? m.subtype : undefined;

  // init 只用于填充顶栏元信息，不进消息流。
  if (m.subtype === "init") return items;

  // status 平时只是 permissionMode 的载体（由 store 消费），但两处**必须显示**：
  //   - `compacting`：上下文压缩可能要跑几十秒（大上下文会话尤其），期间界面上
  //     什么都不动，用户会以为会话死了；
  //   - `compact_result: "failed"`：压缩失败是静默的数据损失（历史被截断却没压缩成），
  //     原因只在 `compact_error` 里。
  //
  // `compacting` 是**进行时**：压缩一收尾（`requesting` / `null`）就要把它摘掉，
  // 否则消息流里永远挂着一条「正在压缩上下文…」，紧接着下面又出现「上下文已手动压缩」，
  // 一次 `/compact` 之后两句话会一直叠在那里（截图复现过）。
  if (m.subtype === "status") {
    if (m.status === "compacting") {
      return pushOngoing(items, at, "status", "正在压缩上下文…");
    }
    if (m.compact_result === "failed") {
      const reason = typeof m.compact_error === "string" ? m.compact_error.trim() : "";
      return pushError(clearOngoing(items, "status"), at, reason ? `上下文压缩失败：${reason}` : "上下文压缩失败");
    }
    if (m.status === "requesting" || m.status === null) {
      return clearOngoing(items, "status");
    }
    return items;
  }

  // 上游 429/5xx 的重试。**载荷里没有 content**（全是结构化字段），会静默穿过这里。
  // 中转/官方在高峰期重试好几次很常见，期间界面毫无反应，用户会以为卡死去按停止。
  if (m.subtype === "api_retry") {
    const attempt = typeof m.attempt === "number" ? m.attempt : 0;
    const max = typeof m.max_retries === "number" ? m.max_retries : 0;
    const status = typeof m.error_status === "number" ? ` HTTP ${m.error_status}` : "";
    const kind = typeof m.error === "string" && m.error !== "unknown" ? `（${m.error}）` : "";
    const delay = typeof m.retry_delay_ms === "number" ? `，${(m.retry_delay_ms / 1000).toFixed(1)}s 后重试` : "";
    const counter = max > 0 ? `第 ${attempt}/${max} 次` : `第 ${attempt} 次`;
    return pushSystem(items, at, "api_retry", `上游请求失败${status}${kind}，${counter}${delay}`);
  }

  // hook 的输出。**载荷在 output/stdout/stderr 里，没有 content**，同样会静默穿过。
  // 成功的不必逐条报（一个回合可能触发几十次），失败才是用户唯一能看见
  // 「我这个 hook 挂了」的地方。
  if (m.subtype === "hook_response") {
    const outcome = typeof m.outcome === "string" ? m.outcome : "";
    if (outcome === "success") return items;
    const name = typeof m.hook_name === "string" && m.hook_name ? m.hook_name : "hook";
    const event = typeof m.hook_event === "string" && m.hook_event ? `（${m.hook_event}）` : "";
    const code = typeof m.exit_code === "number" ? `，退出码 ${m.exit_code}` : "";
    const detail = [m.stderr, m.stdout, m.output]
      .map((v) => (typeof v === "string" ? v.trim() : ""))
      .find((v) => v !== "");
    const head = `${name}${event} ${outcome === "cancelled" ? "被取消" : "执行失败"}${code}`;
    return pushSystem(items, at, "hook_response", detail ? `${head}\n${stripAnsi(detail)}` : head);
  }

  // Stop hook 的汇总：整条只有结构化字段，`hookErrors` 非空才值得说。
  //
  // **绝大多数是 `/goal` 的判定器**（实测 2.1.337：全库 8 次带错误的
  // `stop_hook_summary` 全在设了目标的会话里）。判定器是个小模型，要求它只回
  // `{"ok": bool, "reason": str}`；它回了别的（空、散文、截断的 JSON），CLI 就会依次
  // 换模型重试（`tengu_hook_next_model`），全都失败才落到这里。
  //
  // 但**不能断言「一定是 goal」**：`/goal` 注册的就是一条普通的
  // `{type:"prompt", prompt:条件}` Stop hook（CLI 的 `n9a`），用户自己在 settings 里
  // 配的 prompt hook 形态完全相同、也会落进这条汇总。所以措辞说「停止检查」而不是
  // 「目标判定」，只在能确定是 goal 时才提目标。
  //
  // 也不能把原文摊给用户：`Schema validation failed: [{"expected": "boolean",
  // "code": "invalid_type", "path": ["ok"], …}]` 是 zod 的内部结构，用户读到只会
  // 以为 ccweb 坏了。要如实说的是三件事——**哪个环节失败、这一轮会怎样、怎么办**。
  // 原始报错留在 `title` 里（排查时要看得到），正文只给一句人话。
  if (m.subtype === "stop_hook_summary") {
    const errors = Array.isArray(m.hookErrors) ? m.hookErrors.filter((e) => typeof e === "string") : [];
    if (errors.length === 0) return items;
    const raw = errors.join("；");
    // 判定模型回的不是它要的那个 JSON：这是唯一一种「hook 自己坏了」的形态，
    // 其余（超时、上游 429）都是环境问题，照原文说更准。
    const verdictBroken = errors.some((e) => /JSON validation failed|Schema validation failed/i.test(e));
    // 判定失败在 CLI 里是 `{kind:"retry", cause:"goal_check"}`：自动退避重试，目标
    // **不会**因此被清掉（清掉只有 `failed:true` 那条「不可能达成」）。
    const text = verdictBroken
      ? "停止检查失败：判定模型没有返回合法的 JSON，这一轮的条件检查没有生效（CLI 已自动换模型重试过）。" +
        "设置的目标不会因此丢失，下一轮会再试；如果反复出现，说明当前提供商的模型不适合做判定，可以 /goal clear 后手动继续。"
      : `Stop hook 出错：${raw}`;
    return pushSystem(items, at, "stop_hook_summary", text, verdictBroken ? raw : undefined);
  }

  // 上下文压缩是回合之间真实发生过的事，转录里也有；不显示的话用户会以为
  // 历史无缘无故变短了。
  //
  // 字段名两边不同：**实时帧是 `compact_metadata`（snake），转录里落盘成
  // `compactMetadata`（camel）**。只认一个的话，实时看得见这条提示、重开对话后它就消失
  // （或者反过来）。两个都认。
  if (m.subtype === "compact_boundary") {
    const meta = compactMetaOf(m);
    const trigger = meta.trigger === "manual" ? "手动" : "自动";
    const pre = meta.preTokens !== undefined ? `，压缩前 ${formatTokens(meta.preTokens)} tokens` : "";
    // 压缩结束：「正在压缩上下文…」不再成立，必须一起摘掉（见 clearOngoing）。
    return pushSystem(clearOngoing(items, "status"), at, "compact_boundary", `上下文已${trigger}压缩${pre}`);
  }
  // `microcompact_boundary` 是**微观压缩**（只清掉过期的 tool_result / 冗余附件）的边界，
  // 不是一次真正的上下文压缩：没有 `compactMetadata`、没有 before/after 数，CLI 自己的
  // 界面也直接 `return null`（二进制里就是这一行）。所以整条丢弃。
  //
  // 只挡在没有 content 时是不够的：带一句 content 就会掉进下面的通用分支，界面上多一条
  // 「Conversation compacted」之类的提示，而历史并没有变短，用户会以为压过了。
  if (m.subtype === "microcompact_boundary") {
    // 微观压缩同样会结束上一个「正在压缩」的进行时（它证明这一轮已经过去了）。
    return clearOngoing(items, "status");
  }
  // 本地命令回显也可能走 system 通道，同样整条丢弃。
  if (typeof m.content === "string" && isLocalCommandEcho(m.content)) return items;
  // hooks 输出等以 system + content 字符串形式上送，需要展示（并清洗 ANSI）。
  // `model_fallback` / `model_refusal_fallback` / `informational` 这些也走这条路：
  // CLI 自己在 `content` 里写好了人话，逐条再翻译反而会丢掉细节。
  if (typeof m.content === "string" && m.content) {
    return pushSystem(items, at, subtype, stripAnsi(m.content));
  }
  return items;
}

/**
 * 追加一条 system 文本（清掉 ANSI：hook 输出与进度条会带颜色与光标控制）。
 *
 * `title` 是「悬停才看」的原文（排查用）：像 Stop hook 的 zod 报错那种几十行 JSON，
 * 摊在正文里会把对话撑满、也读不懂，但它确实是唯一能定位问题的一手信息——不能删，
 * 只能挪到悬停里。
 */
function pushSystem(
  items: Item[],
  at: number,
  subtype: string | undefined,
  text: string,
  title?: string,
): Item[] {
  return [
    ...items,
    { id: nextId(), seq: seqOf(items), ts: at, kind: "system", subtype, text, ...(title ? { title } : {}) },
  ];
}

/**
 * 追加一条「进行中」类的状态提示，**相同文案不叠加**。
 *
 * `status: compacting` 在一次压缩里会连发很多条（每次 summary 增长都发一条），
 * 逐条落地就是一屏「正在压缩上下文…」。同一条提示连续出现时只保留第一条即可。
 */
function pushOngoing(items: Item[], at: number, subtype: string, text: string): Item[] {
  const last = items[items.length - 1];
  if (last && last.kind === "system" && last.subtype === subtype && last.text === text) return items;
  return pushSystem(items, at, subtype, text);
}

/**
 * 摘掉「进行中」类的状态提示（压缩结束/失败时用）。
 *
 * 「正在压缩上下文…」是**进行时**：压缩一收尾它就不再成立，留着就是一条永远停在
 * 「正在…」的陈述，紧接着下面又出现「上下文已手动压缩」——两句话互相打架。
 * 早先只做了去重没做收尾，一次 `/compact` 之后那条提示会一直留在消息流里（截图复现过）。
 *
 * 只摘同一 subtype 的：别把别的进行时提示（比如以后新增的）一起收掉。
 */
function clearOngoing(items: Item[], subtype: string): Item[] {
  const kept = items.filter((it) => !(it.kind === "system" && it.subtype === subtype));
  return kept.length === items.length ? items : kept;
}

/** 追加一条错误提示（压缩失败这类「静默的数据损失」用它，比灰色小字显眼）。 */
function pushError(items: Item[], at: number, text: string): Item[] {
  return [...items, { id: nextId(), seq: seqOf(items), ts: at, kind: "error", text }];
}

/**
 * `conversation_reset` 的人话。
 *
 * `trigger` 是 CLI 自己给的：`clear`（/clear、/reset、/new）、`plan_mode_exit`
 * （退出计划模式时选了清空上下文）、`fresh_session`、`onboarding`。
 * 未知取值说「已重置」，别硬猜成 /clear。
 */
export function resetText(m: Raw): string {
  switch (m.trigger) {
    case "clear":
      return "上下文已清空（/clear）";
    case "plan_mode_exit":
      return "退出计划模式，上下文已清空";
    case "fresh_session":
      return "已开始新的上下文（为执行已批准的计划）";
    case "onboarding":
      return "已重新跑一遍引导流程，上下文已清空";
    default:
      return "上下文已重置";
  }
}
