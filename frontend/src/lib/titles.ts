// 侧栏需要的「消息流投影」：把 `items: Record<sid, Item[]>` 压成
// `Record<sid, "<有没有消息>\u0001<首条用户正文>">`。
//
// 为什么要有这一层：侧栏**不渲染消息**，它只用消息流回答两个问题——
//   ① 这一行叫什么（首条用户消息的前 48 字）；
//   ② 这条是不是还没发过消息的空对话（`isNewChat` 要一个「本地有没有内容」）。
//
// 直接订阅 `s.items` 的话，任何会话的任何一帧流式增量都会换掉外层 Record 的引用，
// 于是整个侧栏重渲染一遍（60 条对话实测 6.6ms/帧，与消息区那份 5.6ms 叠加起来
// 正好吃掉 16.7ms 的帧预算）。压成字符串之后，流式期间签名一个字节都不变，
// `useShallow` 按字符串比较直接跳过重渲染。
//
// **值必须是字符串而不是对象**：`useShallow` 只做一层浅比较，selector 每次现造一个
// `{ firstUser, hasItems }` 的话每个值都是新引用，等于没做（同 `TopBar` 的
// `EMPTY_ACTIONS` 那条注释）。所以两个字段编码进同一个字符串，用 `\u0001` 隔开；
// 解析只按**第一个**分隔符切，用户正文里带控制字符也不会切错。
import type { Item } from "./model";
import { firstUserText } from "./labels";

/** 字段分隔符：正文里几乎不可能出现，出现也只影响切分后的后半段。 */
const SEP = "\u0001";

/**
 * 投影出侧栏要用的签名。
 *
 * `items` 里没有这个会话（还没打开过）时给空串，`sigHasItems` 判 false、
 * `sigFirstUser` 给空串——与「没有消息」同一个语义。
 */
export function conversationSignatures(
  conversations: ReadonlyArray<{ id: string }>,
  items: Record<string, Item[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of conversations) {
    const list = items[c.id];
    out[c.id] = list && list.length > 0 ? `1${SEP}${firstUserText(list)}` : "";
  }
  return out;
}

/** 本地消息流里有没有内容（`isNewChat` 的第二个参数用它）。 */
export function sigHasItems(sig: string | undefined): boolean {
  return typeof sig === "string" && sig.startsWith("1");
}

/** 首条用户消息的正文；没有就是空串。 */
export function sigFirstUser(sig: string | undefined): string {
  if (typeof sig !== "string") return "";
  const at = sig.indexOf(SEP);
  return at < 0 ? "" : sig.slice(at + 1);
}

/**
 * `isNewChat` 需要的「本地消息条数」。
 *
 * 我们只压出了「有没有」，所以这里只回答 0 / 1：`isNewChat` 唯一的用法是
 * `itemCount > 0`，多给的位数没有意义，留着反而会让人以为签名里带着真实条数。
 */
export function sigItemCount(sig: string | undefined): number {
  return sigHasItems(sig) ? 1 : 0;
}
