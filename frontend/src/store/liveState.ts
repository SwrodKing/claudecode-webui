// 按会话存的**过程态**：不进 zustand state，因为写它们的频率是「每条流式帧一次」。
//
// 两张表原先都住在 `useAppStore.ts` 里，但它们与 store 的其它部分毫无关系：
// 只被 `applyEvent` 写、只被 `TurnTimer` 每秒 tick 时读一次。放进 state 的话，
// 每条帧都会触发一轮与本数据无关的渲染；放在模块作用域里才是对的存法。
// 单独一个文件是为了让「谁在写、谁在读」看得见——它以前藏在 4000 行的 store 里。
//
// 纯判定逻辑在 `lib/silence` 与 `lib/localWork`，这里只负责存放与读写。

import { NO_LOCAL_WORK, type LocalWork } from "../lib/localWork";

/**
 * 每个会话「最近一次有声」的时间（毫秒时间戳）。
 *
 * 两个来源都写它：① 收到任何一条会话帧；② 自己发出 prompt。
 *
 * 为什么需要它：CLI 在一个字节都不回的那段时间里**什么都不发**——`api_retry` 只在
 * 失败后才有，`keep_alive` 又被后端丢掉了（AGENTS 4.2.3）。界面上只剩计时器在走，
 * 用户分不清「模型在想」和「上游已经没声了」。见 lib/silence 与 ChatPane 的提示行。
 */
const lastSoundAt = new Map<string, number>();

/**
 * 每个会话「CLI 自己在干活」的状态（上下文压缩中 / hook 在跑）。
 *
 * 为什么要单独记：`TurnTimer` 那句「上游 Ns 没有响应」的前提是「这段时间本该有
 * 上游字节」。压缩与 hook 压根不等上游——手动 `/compact` 实测 25 秒一个字节都不回，
 * 而 CLI 自己的压缩心跳是 30 秒一次，15 秒阈值必然误报。判据只认 CLI 自己报的帧，
 * 见 lib/localWork。
 */
const localWorkAt = new Map<string, LocalWork>();

/** 记一次「上游出声了」（收到 CLI 帧）。 */
export function noteFrame(sid: string): void {
  lastSoundAt.set(sid, Date.now());
}

/** 记一次「刚发出去 prompt」：这一轮的沉默从此刻开始算，不沿用上一轮的旧时间。 */
export function notePrompt(sid: string): void {
  lastSoundAt.set(sid, Date.now());
}

/**
 * 读某个会话的最后一次有声时间；`undefined` 表示还没记过。
 *
 * 组件要跟着它重渲染，所以订阅了这个 Map 的**变化信号**：
 * `TurnTimer` 自己每秒 tick，不需要额外的事件源。
 */
export function lastSound(sid: string | null): number | undefined {
  return sid ? lastSoundAt.get(sid) : undefined;
}

/** 读某个会话「本地在干什么」；没记过返回空状态。 */
export function localWork(sid: string | null): LocalWork {
  return (sid ? localWorkAt.get(sid) : undefined) ?? NO_LOCAL_WORK;
}

/**
 * 写某个会话「本地在干什么」。
 *
 * 调用方负责先用 `localWorkFrom` 算出新值再比引用（同一个 count 连发很多条时
 * 返回值不变），这里不做判等：判等是「要不要记」的策略，那是调用方的语义。
 */
export function setLocalWork(sid: string, work: LocalWork): void {
  localWorkAt.set(sid, work);
}

/**
 * 只清「本地在干活」的状态，**不碰沉默时刻**。
 *
 * `closed`（进程退出）用它，而不是 `forgetSilence`：那条 `closed` 帧本身已经由
 * `applyEvent` 记成「刚才有声」，沉默应当从进程退出那一刻开始算。两件一起清的话
 * 读回来的 `lastSound` 是 `undefined`，`silentFor` 会退回本轮起点——沉默时长被拉长，
 * 而且拉得越久越像「上游没响应」，其实进程已经不在了。
 */
export function forgetLocalWork(sid: string): void {
  localWorkAt.delete(sid);
}

/** 会话被删/被关掉时清掉，否则这两张表随对话数量无限长。 */
export function forgetSilence(sid: string): void {
  lastSoundAt.delete(sid);
  localWorkAt.delete(sid);
}

/** 仅用于测试：清空两张表（同一个测试文件里多个用例复用同一个 id 时会互相漏）。 */
export function __resetLiveState(): void {
  lastSoundAt.clear();
  localWorkAt.clear();
}
