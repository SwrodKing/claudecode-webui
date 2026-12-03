// 「别的对话正在等你处理」这一份清单（对话区顶部横幅与侧栏状态点共用）。
//
// 为什么需要它：审批/提问到达时，`permission` 事件只走**那条对话自己的**会话通道，
// 而「当前打开的不是这条对话」恰恰是它最常见的处境——用户切到 B 里继续干活，A 的
// 回合却卡在 can_use_tool 上（CLI 不会超时、空闲回收也不碰 busy 的会话，见
// backend AGENTS 4.19.1）。不说一声的话，用户要等下次自己点回 A 才发现它早就停了。
//
// 数据有两个来源、缺一不可：
//   - `perms`：本机连着的对话（打开过的）本地就有卡片，实时且完整；
//   - `attention`：后端随列表下发的 `pending` + 系统通道 `session.attention`，
//     覆盖**从没打开过**的对话（定时任务投递的、别的设备上新建的）与刷新之后。
// 两处可能短暂不一致（本地刚点完、推送还在路上），取较大值：宁可多提示一下，
// 也不要把一条真在等审批的对话藏起来。
import type { ConversationInfo } from "../transport/types";
import { conversationTitle } from "./labels";
import { timeValue } from "./conversations";
import { tr, type Locale } from "./i18n";

/** 一条「在别处等你」的对话。 */
export interface WaitingConversation {
  id: string;
  /** 挂起的审批/提问条数（至少 1）。 */
  count: number;
  /** 列表里那一行的名字（自定义标题 > 首条消息 > 新对话）。 */
  title: string;
}

/**
 * 列出**除了当前打开的那条之外**、正在等用户处理的对话，按最近活跃倒序。
 *
 * 归档的跳过：归档等价于杀进程，挂起的审批会随进程一起作废，而且那一行本来就点不进去。
 */
export function waitingConversations(input: {
  conversations: readonly ConversationInfo[];
  activeId: string | null;
  perms: Record<string, readonly unknown[] | undefined>;
  attention: Record<string, number | undefined>;
  locale?: Locale;
}): WaitingConversation[] {
  const out: Array<WaitingConversation & { lastActive: number }> = [];
  for (const c of input.conversations) {
    if (c.id === input.activeId || c.archived) continue;
    const count = Math.max(input.perms[c.id]?.length ?? 0, input.attention[c.id] ?? 0);
    if (count <= 0) continue;
    out.push({
      id: c.id,
      count,
      title: conversationTitle(c.title, undefined, input.locale),
      lastActive: timeValue(c.last_active),
    });
  }
  return out.sort((a, b) => b.lastActive - a.lastActive).map(({ id, count, title }) => ({ id, count, title }));
}

/**
 * 横幅上的那一句话。
 *
 * 一条时点名并给条数；多条只报「几条 + 最近的是谁」——全列出来会把这一行撑成
 * 两行，而横幅只是让人知道「该过去看看」，选择哪一个由侧栏那一排状态点负责。
 * 用「确认」而不是「审批」：`AskUserQuestion`（模型的提问）也走 can_use_tool，
 * 同一个通道、同一份挂起表，说成审批会让用户去找一张并不存在的批准卡片。
 */
export function waitingNotice(list: readonly WaitingConversation[], locale?: Locale): string {
  const first = list[0];
  if (!first) return "";
  if (list.length > 1) {
    return tr(
      locale,
      `${list.length} 个对话正在等待你的确认，最近的是「${first.title}」`,
      `${list.length} conversations are waiting for you; the most recent is "${first.title}"`,
    );
  }
  if (first.count > 1) {
    return tr(
      locale,
      `「${first.title}」有 ${first.count} 条等待你的确认`,
      `"${first.title}" has ${first.count} items waiting for your confirmation`,
    );
  }
  return tr(
    locale,
    `「${first.title}」正在等待你的确认`,
    `"${first.title}" is waiting for your confirmation`,
  );
}
