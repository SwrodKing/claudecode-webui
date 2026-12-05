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
import { conversationTime, timeValue } from "./conversations";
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
      title: conversationTitle(c.title, undefined, input.locale, c.messages),
      lastActive: timeValue(conversationTime(c)),
    });
  }
  return out.sort((a, b) => b.lastActive - a.lastActive).map(({ id, count, title }) => ({ id, count, title }));
}

/** 横幅那句话的三段：固定前文 / 可截断的标题 / 固定后文。 */
export interface WaitingNoticeParts {
  lead: string;
  title: string;
  trail: string;
}

/**
 * 横幅上的那一句话，**按「标题可截断、固定文案不可截断」切开**。
 *
 * 一条时点名并给条数；多条只报「几条 + 最近的是谁」——全列出来会把这一行撑成
 * 两行，而横幅只是让人知道「该过去看看」，选择哪一个由侧栏那一排状态点负责。
 * 用「确认」而不是「审批」：`AskUserQuestion`（模型的提问）也走 can_use_tool，
 * 同一个通道、同一份挂起表，说成审批会让用户去找一张并不存在的批准卡片。
 *
 * **固定文案要短**：它是 `shrink-0` 的，宽出来的每一像素都是从标题里扣的，
 * 而标题才是唯一能区分「是哪一条对话」的信息。所以写「等待确认」而不是
 * 「正在等待你的确认」（手机上后者要占掉半行，标题只剩几个字）。
 *
 * 为什么要拆：标题是首条用户消息，常常一整段话（`conversationTitle` 只截到 48 字），
 * 而横幅是单行 `truncate`。整句一起截时手机上看到的是「「工作区内修改模式的bash审批
 * 还是太多了，工作区内调…」——**固定文案那几个字被标题吃掉了**，横幅于是变成一句
 * 没说完的话，看不出它在等什么（截图复现过）。切成三段后由布局决定谁让位：
 * `title` 段 `min-w-0 truncate`，前后两段 `shrink-0`。
 */
export function waitingNoticeParts(
  list: readonly WaitingConversation[],
  locale?: Locale,
): WaitingNoticeParts | null {
  const first = list[0];
  if (!first) return null;
  if (list.length > 1) {
    return {
      lead: tr(locale, `${list.length} 个对话待确认 · 「`, `${list.length} waiting · "`),
      title: first.title,
      trail: tr(locale, "」", `"`),
    };
  }
  return {
    lead: tr(locale, "「", `"`),
    title: first.title,
    trail:
      first.count > 1
        ? tr(locale, `」有 ${first.count} 条待确认`, `" has ${first.count} pending`)
        : tr(locale, "」等待确认", `" is waiting`),
  };
}

/**
 * 横幅那句话的纯文本（三段拼接）。
 *
 * **目前没有生产调用者**：横幅必须用 `waitingNoticeParts` 分段排版，整段拼起来
 * 再 `truncate` 就是这一条要修的那个 bug。留着它是因为纯文本形态在测试与日志里
 * 读起来更直观，也方便将来出现「只有一行、标题不需要保护」的调用方。
 */
export function waitingNotice(list: readonly WaitingConversation[], locale?: Locale): string {
  const parts = waitingNoticeParts(list, locale);
  return parts ? `${parts.lead}${parts.title}${parts.trail}` : "";
}
