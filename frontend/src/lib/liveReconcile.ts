// 「本机状态说还在跑，后端那边其实已经没有这个进程」——这类陈旧状态的收口（纯函数）。
//
// 症状：手机锁屏 / 切到别的 App 之后 WS 断了（更多时候是**半开**：`readyState` 仍是
// OPEN，但一个字节都不过）。这期间那一条对话在别的设备上跑完了、甚至被归档、删除。
// 回来之后本机**没有任何一条路径**会去核对，`states[sid]` 一直停在 `busy`：
// 对话区的计时器照走（「少女祈祷中 18:32」）、输入框不可用、侧栏那一行绿点一直转。
// 后端早就不记得这个进程了（`/api/sessions` 里根本没有它）。
//
// 这里只回答两个问题，落不落地由 store 决定：
//   ① 哪些「在跑」的状态是陈旧的（`reconcileLiveStates`）；
//   ② 当前打开的那条对话在别处被归档 / 删除了没有（`activeConversationFate`）。
import type { ConversationInfo } from "../transport/types";

/** 这些状态表示「这一轮还没结束」（`ready` / `idle` / `closed` 都不算）。 */
export function isRunningState(state: string | undefined): boolean {
  return state === "busy" || state === "starting";
}

/** 一条要改掉的本机状态。 */
export interface LiveStateFix {
  id: string;
  /** 新状态：进程没了是 `closed`，否则是后端报的那个。 */
  state: string;
  /**
   * `true` = **后端没有这个进程了**（不是「它闲着」）。调用方据它做三件事：
   * 断开那条永远握不上手的 WS（否则它会一直重试）、按「这一轮结束了」收尾流式气泡、
   * 重读转录把睡眠期间写进去的尾巴补回来。
   */
  gone: boolean;
}

/**
 * 算出「本机和后端对不上」的那些状态。
 *
 * 四个入参缺一不可：
 *   - `live`：`GET /api/sessions` 的结果，**唯一**能回答「进程还在不在」的来源
 *     （那份列表是从 manager 现算的，已退出的不列）；
 *   - `connected`：本机 WS 已经 open 的那些——它们有快照与实时帧，是权威，
 *     不参与判定（否则会在「刚起进程、列表还没回来」的窗口里把它误判成死了）；
 *   - `pending`：正在起 / 正在重开的那几条（`POST /api/session` 还没回、进程还没
 *     登记进 manager），同样不能判。
 *
 * 两条规则：
 *   - **本地以为在跑、后端没有这个进程** → `closed`（`gone: true`）。这是本次要修的
 *     那个症状：锁屏回来计时器还在走。
 *   - **本地以为在跑、后端说它已经不在跑**（`ready`）→ 跟后端走。轮次的结束与否以
 *     进程为准，本地那份只是过程态的缓存。
 *
 * 反过来不成立：**不要拿本地状态去覆盖后端**。`busy` 的会话可能已经不在
 * `/api/sessions` 里（进程刚被回收），那种情况只能由后端说。
 */
export function reconcileLiveStates(input: {
  states: Readonly<Record<string, string | undefined>>;
  live: readonly { id: string; state: string }[];
  connected?: readonly string[];
  pending?: readonly string[];
}): LiveStateFix[] {
  const serverState = new Map(input.live.map((s) => [s.id, s.state]));
  const skip = new Set([...(input.connected ?? []), ...(input.pending ?? [])]);
  const out: LiveStateFix[] = [];
  for (const [id, local] of Object.entries(input.states)) {
    if (!id || !isRunningState(local) || skip.has(id)) continue;
    const remote = serverState.get(id);
    if (remote === undefined) {
      out.push({ id, state: "closed", gone: true });
      continue;
    }
    if (!isRunningState(remote)) out.push({ id, state: remote, gone: false });
  }
  return out;
}

/** 当前打开的那条对话在别处出了什么事。`null` = 什么都没变。 */
export type ActiveFate = { kind: "archived" | "deleted"; id: string } | null;

/**
 * 判断「用户正看着的那条」是不是被**别的设备**归档 / 删除了。
 *
 * 判据必须是「服务端的那份列表**曾经列出过它** → 这次不列了 / 变成归档」这种转移，
 * 不能只看「这次不在列表里」：
 *   - 首屏时列表还是空的，`activeId` 来自 localStorage，按「不在列表里」判会把它当成
 *     被删除，用户一刷新就被踢回新对话页；
 *   - 刚新建的对话由 `upsertConversation` **先插进本地列表**，而它要过一会儿才会出现在
 *     服务端那份回包里（这段时间列表里没有它、后端也还没给它转录）；
 *   - 历史记录页里打开的「被 `/clear` 取代的旧历史」本来就不在侧栏这份列表里。
 *
 * 所以「曾经列出过」由调用方用**服务端回包**来记（`known`），不用本地列表推断。
 *
 * `keep` 是「后端还认识、只是这一份视图不列」的 id（`include_superseded` 那份）：
 * 它们在列表里缺席是正常的，不该被当成删除。
 */
export function activeConversationFate(input: {
  activeId: string | null;
  /** 上一次**服务端回包**里有没有这条（本地乐观插入的不算）。 */
  known: boolean;
  after: readonly ConversationInfo[];
  keep?: readonly string[];
}): ActiveFate {
  const id = input.activeId;
  if (!id || !input.known) return null;
  if ((input.keep ?? []).includes(id)) return null;
  const after = input.after.find((c) => c.id === id);
  if (!after) return { kind: "deleted", id };
  return after.archived ? { kind: "archived", id } : null;
}
