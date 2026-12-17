// 子代理运行期间定时刷新「累计消耗」。
//
// 为什么不靠流式帧：普通子代理的 `task_progress` 只在调用过工具后才发，而
// `context: fork` 的技能子代理**一条 `task_progress` 都不发**（实测 2.1.352 走完
// 整个 Bash 循环只有 task_started / task_notification），结束通知里也没有 usage；
// `--forward-subagent-text` 转发的 assistant 帧在这个中转上 usage 全是 0。
// 唯一准的数在后端扫子代理转录的 `/api/history/subagent-usage`（按路径 + mtime +
// size 缓存）。所以只要有子代理在跑，就定时去拉一次，用同一个 `settleSubagents`
// 折回卡片；没有运行中的子代理就停，跑完（由真变假）时再补最后一份真值。

import { useEffect, useRef } from "react";
import { refreshSubagentUsage } from "../store/useAppStore";

/** 4 秒一次：比一秒一帧的进度便宜得多，又能在长任务里看见数字持续上涨。 */
const SUBAGENT_USAGE_POLL_MS = 4_000;

export function useSubagentUsagePoll(sessionId: string | null, running: boolean): void {
  const wasRunning = useRef(false);
  const lastSession = useRef<string | null>(null);
  useEffect(() => {
    if (lastSession.current !== sessionId) {
      lastSession.current = sessionId;
      wasRunning.current = false;
    }
    if (!sessionId) return;
    if (!running) {
      // 子代理刚结束：现在读一次终值（此时转录已经写完，total_tokens 是最全的）。
      if (wasRunning.current) {
        wasRunning.current = false;
        void refreshSubagentUsage(sessionId);
      }
      return;
    }
    wasRunning.current = true;
    void refreshSubagentUsage(sessionId);
    const timer = window.setInterval(() => {
      void refreshSubagentUsage(sessionId);
    }, SUBAGENT_USAGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [sessionId, running]);
}
