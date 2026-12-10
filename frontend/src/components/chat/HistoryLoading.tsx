import { useEffect, useState } from "react";
import { useT } from "../../lib/i18n";
import { LoadingDots } from "../common/LoadingDots";

/**
 * 「历史消息还在从磁盘回放」的占位提示。
 *
 * ## 它解决的问题
 *
 * 打开一条已有对话时，`store.openConversation` 会去拉
 * `GET /api/history/transcript`（整份 jsonl），在它回来之前消息区是**真的空的**
 * ——`ChatPane` 的占位格里什么都不画（既不能摆「开始新的对话」，那是有内容旧对话
 * 的错误结论）。实测一条 6 MB 的转录：本机读盘 270 ms + 传输 + 前端归化约 50 ms，
 * 走端口访问（没有前置 nginx 压缩）时还要多等一倍以上。这段时间界面上**一句
 * 话都没有**，读起来就是「点了一下，什么都没发生」。
 *
 * ## 为什么要延迟显示
 *
 * 回放通常只有几十到一两百毫秒。每次打开都闪一下「正在加载历史」比空白更吵：
 * 用户看到的是一行字出现又消失，而它什么信息也没增加。所以**过了 `DELAY_MS`
 * 还没回放完才出现**——快到看不出来的一律不显示。
 *
 * ## 为什么是 `LoadingDots` 而不是骨架条
 *
 * 骨架屏要先假定「历史长什么样」（几条气泡、几个卡片），而这里没有可比对的形状
 * ——真实内容是几百条高度差异极大的消息。摆一排假气泡等于承诺了一个不会出现的
 * 布局，回放结束时整屏跳一次。一句带三颗步进点的静态提示，代价最小、也不会误导。
 *
 * 动效遵守前端规范第 11 条：三颗点走 `steps(1, end)` 步进（不是呼吸），
 * `prefers-reduced-motion` 下停成静态的「…」（见 `common/LoadingDots`）。
 */

/**
 * 延迟出现的阈值（毫秒）。
 *
 * 取 200：比「一次本机往返」（实测 `/api/conversations` 55 ms、转录 140 ms）
 * 略高，能挡掉绝大多数「快到看不见」的打开动作；又短到用户还停在原地等的时候
 * 提示已经出来了。再大（500）就开始读成「点了没反应」。
 */
export const HISTORY_LOADING_DELAY_MS = 200;

export function HistoryLoading() {
  const t = useT();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), HISTORY_LOADING_DELAY_MS);
    // 回放结束（本组件被卸下）或换对话时清掉：定时器留着会在已卸载的树上
    // 排一次 setState。
    return () => window.clearTimeout(timer);
  }, []);

  if (!visible) return null;

  return (
    <div
      className="flex h-full items-center justify-center px-6 text-center"
      data-testid="history-loading"
      // `polite`：这不是错误，也不该抢焦点——读屏用户切到一条旧对话时
      // 会听到「历史消息还在加载」，回放完这条提示随组件卸载自然消失。
      role="status"
      aria-live="polite"
    >
      <span className="inline-flex items-baseline chat-secondary text-muted">
        {t("正在加载历史消息", "Loading history")}
        <LoadingDots className="ml-1" />
      </span>
    </div>
  );
}
