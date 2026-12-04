// 系统通道上的「盯住哪些仓库」：订阅集合、推送转达、切前台补刷。
//
// 这套东西原先散在 `useAppStore.ts` 里，但它与 store 的 state 零共享：
// 只骑在系统通道（`/ws` 那条应用级连接）上，消费者是 Git 面板（`useGitRepo`）。
// 单独一个文件之后，「谁在订阅、什么时候发 watch/unwatch」不用再过一遍 4000 行。
//
// 与 store 的唯一接口是 `bindGitWatchSender`：通道连上/断开时由它注入/撤掉
// 发送函数。**不持有 ClaudeClient 实例**——连接生命周期归 store 管，这里只借一条
// 发命令的路径。

import type { ClientCommand } from "../transport/types";

/** 发送通道；null = 系统通道还没打开（或已关掉）。 */
let sender: ((cmd: ClientCommand) => boolean) | null = null;

/** 正在盯 Git 的面板（按仓库 cwd 计数）。
 *
 *  分栏之后两栏可以各开一个 Git 面板、各看一个仓库：订阅是一个**集合**，
 *  一个面板切走只退掉它自己那个仓库，不能把另一栏还在看的仓库一起取消。 */
const holders = new Map<string, number>();

/** 这批连接已经发给服务端的订阅集合（重连后要整份补发）。 */
let sent = new Set<string>();

/** `git.changed` 的订阅者：每个 Git 面板只处理自己那个仓库的推送。 */
const listeners = new Set<(cwd: string) => void>();

let visibilityBound = false;

/**
 * 把「当前想要的订阅集合」同步给服务端：新增的发 watch，消失的发 unwatch。
 *
 * 页面在后台（手机锁屏、切到别的 App）时**不订阅**：后端是每 3 秒 spawn 一次 git，
 * 没人看的屏幕上不该让 NAS 一直跑。恢复可见时由 `handleVisibility` 重新订阅并补刷一次。
 */
export function sendGitWatch(force = false): void {
  if (!sender) {
    sent = new Set();
    return;
  }
  const want = document.hidden ? new Set<string>() : new Set(holders.keys());
  for (const cwd of want) {
    if (force || !sent.has(cwd)) sender({ kind: "git.watch", cwd });
  }
  for (const cwd of sent) {
    if (!want.has(cwd)) sender({ kind: "git.unwatch", cwd });
  }
  sent = want;
}

/**
 * 系统通道连上 / 断开时调用。
 *
 * `null` 表示通道没了：把「已经发出去过的订阅」清掉（服务端订阅跟着连接走），
 * 但不碰 `holders`——面板还开着，下次连上要按它整份补发。这与原先
 * `if (!systemClient) { sentGitWatch = new Set(); return; }` 同一个语义。
 */
export function bindGitWatchSender(send: ((cmd: ClientCommand) => boolean) | null): void {
  sender = send;
  sent = new Set();
}

/** 切回前台时补订阅 + 补刷：后台期间的变化不会补推，订阅也是跟着可见性断开的。 */
function handleVisibility(): void {
  if (holders.size === 0) return;
  sendGitWatch();
  if (document.hidden) return;
  for (const cwd of holders.keys()) notifyGitChanged(cwd);
}

/** 挂上可见性监听（幂等）。系统通道打开时调一次；进程内常驻，不卸载。 */
export function attachGitWatchVisibility(): void {
  if (visibilityBound) return;
  visibilityBound = true;
  document.addEventListener("visibilitychange", handleVisibility);
}

/** 申请盯一个仓库，返回释放函数（必须成对调用：面板卸载 / 切走时释放）。
 *  可重入：多个面板看同一个仓库只订阅一次。 */
export function acquireGitWatch(cwd: string | null): () => void {
  const key = (cwd ?? "").trim();
  if (!key) return () => {};
  holders.set(key, (holders.get(key) ?? 0) + 1);
  sendGitWatch();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (holders.get(key) ?? 1) - 1;
    if (left > 0) holders.set(key, left);
    else holders.delete(key);
    sendGitWatch();
  };
}

export function subscribeGitChanged(listener: (cwd: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 转达一次「仓库变了」。空 cwd 表示「不知道是哪个」（旧后端 / 重连补刷），
 *  每个面板都刷新一次自己的仓库。 */
export function notifyGitChanged(cwd: string): void {
  for (const listener of listeners) listener(cwd);
}

/** 当前正在盯的全部仓库（重连后补刷用）。 */
export function watchedGitCwds(): string[] {
  return [...holders.keys()];
}

/** 仅用于测试：清空订阅集合。 */
export function __resetGitWatch(): void {
  holders.clear();
  sent = new Set();
  listeners.clear();
  sender = null;
  visibilityBound = false;
}
