// 「按会话 id 分桶」的那一堆 state：搬一个会话的桶、删一个键、整份清掉。
//
// 之所以单独一个文件：这三件事**几乎不可能靠人眼核对**——`purgeSession` 现在要清
// 14 个桶，而每加一个新的 per-session 状态（`subagentTokens` / `liveTasks` /
// `blocked` 都是后来才加的）就多一个「忘了清这里」的机会。忘掉不会报错，只会让
// 内存慢慢涨、或者让同 id 被重建出来时带着上一条对话的幽灵状态。
//
// 所以它们是**纯函数**：入参是 state 里那几个 Record，出参是改好的新对象，
// 逐条钉在 `sessionBuckets.test.ts` 里。模块级的 Map（事件水位、流式队列、promise
// 闸门）不在这里——那些进不了纯函数，由 `useAppStore.purgeSession` 自己收尾。

/**
 * 把一个「按会话 id 分桶」的 map 里 `from` 那条搬到 `to` 下。
 *
 * `/clear` 之后 CLI 换了会话 id，描述「同一个进程」的那几项状态（状态机、init、
 * 权限模式、待发送队列…）必须跟着换：不换的话后续事件写进新桶、而界面读的是旧桶。
 *
 * **`to` 已有值时以它为准、不覆盖**：那说明新 id 上已经有内容（另一台设备先迁过、
 * 或用户重开过那条对话）。覆盖等于把对方正在用的那份整个抹掉。
 *
 * 引用相等时返回原对象（`from` 里没有这个键 / `from === to`）：调用方在 zustand 的
 * `set` 里逐字段用它，返回同一个引用才不会触发无谓的重渲染。
 */
export function moveKey<T>(map: Record<string, T>, from: string, to: string): Record<string, T> {
  if (from === to || !(from in map)) return map;
  const next = { ...map };
  if (!(to in next)) next[to] = next[from];
  delete next[from];
  return next;
}

/** 删掉一个按会话 id 分桶的键（`/clear` 之后「被清掉的那段」的状态不该跟过去）。 */
export function dropKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

/**
 * `purgeSession` 要清的 state 桶清单（**类型即清单**）。
 *
 * 加一个新的 per-session 状态时，把它的 Record 加到这个类型里——类型检查会替你把
 * `purgeSession` 与 `deleteConversation` 里那份 `{ ...s.xxx }` 列表一起逼出来，
 * 而不是等用户报「删了几百条对话之后内存下不去」。
 */
export interface SessionBuckets {
  items: Record<string, unknown>;
  subagentItems: Record<string, unknown>;
  subagentTokens: Record<string, unknown>;
  perms: Record<string, unknown>;
  attention: Record<string, unknown>;
  states: Record<string, unknown>;
  inits: Record<string, unknown>;
  conns: Record<string, unknown>;
  usage: Record<string, unknown>;
  doneIds: Record<string, unknown>;
  modes: Record<string, unknown>;
  queued: Record<string, unknown>;
  liveTasks: Record<string, unknown>;
  blocked: Record<string, unknown>;
  /**
   * 历史分页状态（游标 + **整份轮清单**）。
   *
   * 也要按会话 id 清：轮清单里有每一轮的提问 / 回答预览，几十条小对象，随删掉的
   * 对话线性增长。它还是**语义**问题——底栏「N 轮」读这一格（`lib/turns.totalTurnCount`），
   * 同一 id 被重新建出来（分叉 / 恢复）时留着旧清单，新对话会一上来就报上一条的轮数。
   */
  historyPages: Record<string, unknown>;
}

/** `SessionBuckets` 的键名清单，供测试与调用方核对「有没有漏一个」。 */
export const SESSION_BUCKET_KEYS = [
  "items",
  "subagentItems",
  "subagentTokens",
  "perms",
  "attention",
  "states",
  "inits",
  "conns",
  "usage",
  "doneIds",
  "modes",
  "queued",
  "liveTasks",
  "blocked",
  "historyPages",
] as const satisfies readonly (keyof SessionBuckets)[];

/**
 * 删掉某个会话在 **state** 里的全部桶（就地改传入的对象）。
 *
 * 就地改是刻意的：调用方在 `set((s) => { const buckets = { ...s.items, ... }; …; return buckets })`
 * 里先浅拷一份再交进来，这里再拷一次纯属浪费——一次删除要拷 14 个 Record。
 *
 * 模块级的 Map（事件水位、补发缓冲、`hydrated`、`persistedUsage`…）不在这里，
 * 见 `useAppStore.purgeSession`。
 */
export function purgeSessionBuckets(state: SessionBuckets, id: string): void {
  for (const key of SESSION_BUCKET_KEYS) delete state[key][id];
}
