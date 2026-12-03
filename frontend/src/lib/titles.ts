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
 * 这条会话的本地消息流里有没有**对话内容**。
 *
 * 判据不是「items 非空」：`error` / `system` 是运行时提示（红字、压缩提示、
 * 「更早的消息已省略」），不是谁说过的话。新建的空对话上出现过一条红字
 * （比如切权限档位时后端误报、连接抖一下）之后，按「非空即有内容」算的话它就
 * 再也不是空对话了——`isNewChat` 会判 false，「新对话」复用不到它，于是每点一次
 * 就多堆一条同名空壳，每条都占一个常驻槽位（用户截图报的「新对话会堆积」）。
 *
 * 反过来也要守住：真正的对话内容一律算数（包括只有回答、还没有用户消息的那条，
 * 以及 `wake` 那种轮次触发条——它意味着这一轮确实跑起来了）。
 */
export function hasConversationContent(items: Item[] | undefined): boolean {
  return (items ?? []).some((i) => i.kind !== "error" && i.kind !== "system");
}

/** 「本地消息流里有没有对话内容」的条数形式（`isNewChat` 的第二个参数用它）。 */
export function contentItemCount(items: Item[] | undefined): number {
  return hasConversationContent(items) ? 1 : 0;
}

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
    // 「有没有消息」只认**对话内容**：一条 error / system 提示不算说过话，
    // 否则空对话挨过一次红字就永远不再算空对话（见 `hasConversationContent`）。
    out[c.id] = hasConversationContent(list) ? `1${SEP}${firstUserText(list)}` : "";
  }
  return out;
}

/** 本地消息流里有没有**对话内容**（`isNewChat` 的第二个参数用它）。 */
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
