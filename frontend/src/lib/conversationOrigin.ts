// 「这条对话是怎么来的」两枚标记的判定（纯函数，便于单测）。
//
// 两个标记是**独立**的，不是二选一：
//   - bot：从某个 IM 聊天投递出来（`ConversationInfo.bot`，后端反查 bots.json 现算）；
//   - schedule：此刻有自动化任务往这条对话投递（`ConversationInfo.schedule`）。
// 一条 `new-reuse` 任务的对话同时绑在群里时两者都有——那一轮既是任务投递，答复
// 也会推回聊天（见后端 `DeliverScheduledTask` 的 `botSince`）。所以这里返回的是
// **一组**，界面并排画两枚，不要写「取优先级最高的一个」。
import type { ConversationInfo } from "../transport/types";

/** 判定只需要这两个字段，两者都可缺（老列表 / 单测里没有它们）。 */
type OriginsInput = Pick<ConversationInfo, "bot" | "schedule">;

/** 一枚来源标记：`kind` 决定画哪枚图标，`label` 是悬浮说明里的那句人话。 */
export interface ConversationOrigin {
  kind: "bot" | "schedule";
  /** 来源名（机器人 · 聊天名 / 任务名），**空串已在下面被过滤**。 */
  name: string;
  /** 进度概览 / tooltip 上的一行说明。 */
  label: string;
}

/**
 * 这条对话要画哪几枚来源标记（顺序固定：bot 在前、schedule 在后）。
 *
 * **空串一律不当标记**：后端在来源不成立时（机器人被删、任务改名成空）给空串，
 * 画一枚没有说明的图标比不画更糟；历史数据里的 `undefined` 同理。
 *
 * 不做任何「反查」：`bot` / `schedule` 是后端拼好的展示名，本地没有机器人 / 任务
 * 列表也不需要——侧栏要能在这些页面从没打开过的情况下画对。
 */
export function conversationOrigins(
  conv: OriginsInput,
  t: (zh: string, en: string) => string,
): ConversationOrigin[] {
  const out: ConversationOrigin[] = [];
  const bot = conv.bot?.trim();
  if (bot) out.push({ kind: "bot", name: bot, label: t(`来自聊天：${bot}`, `From chat: ${bot}`) });
  const sched = conv.schedule?.trim();
  if (sched) {
    out.push({
      kind: "schedule",
      name: sched,
      // 用「投递到这条对话」而不是「创建」：后端两种目标都打这个标记——
      // `new-reuse` 确实是任务创建的，但 `conversation` 是**用户自己选的**已有
      // 对话，任务只是往里投。写成「创建」在后者上就是一句假话。
      label: t(`自动化任务：${sched}`, `Automation: ${sched}`),
    });
  }
  return out;
}

/**
 * 行上那几枚图标共用的悬浮说明（`title`）。
 *
 * 桌面端靠悬浮概览（`ConversationPreview`）说清来源，但**触屏没有悬浮**：手机上
 * 长按那一行弹的是「管理对话」菜单，来源就完全读不到了。所以行内那组图标自己也要
 * 带一句 `title`（长按 / 悬停都能出），内容与概览里的那几行一致。
 */
export function originsTitle(origins: ConversationOrigin[]): string | undefined {
  if (origins.length === 0) return undefined;
  return origins.map((o) => o.label).join("\n");
}
