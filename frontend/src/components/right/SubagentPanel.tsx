import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "../../lib/runtime";
import { applyCLI } from "../../lib/normalize";
import type { Item } from "../../lib/model";
import type { SubagentTranscriptPayload } from "../../transport/types";
import { MessageList } from "../chat/MessageList";
import { useT } from "../../lib/i18n";
import { mergeSubagentChat, subagentEntries, subagentTypeLabel } from "../../lib/subagents";
import { useAppStore } from "../../store/useAppStore";

/**
 * 一个子代理的对话。
 *
 * 数据来自旁路转录（`<session>/subagents/agent-<id>.jsonl`）：主转录里没有 sidechain
 * 行，所以不能靠回放主对话得到子代理说过什么。
 */
export function SubagentPanel({ sessionId, agentId }: { sessionId: string; agentId: string }) {
  const t = useT();
  const [items, setItems] = useState<Item[]>([]);
  const [meta, setMeta] = useState<SubagentTranscriptPayload["meta"]>(undefined);
  const [state, setState] = useState<"loading" | "ok" | "missing">("loading");
  // 实时帧（--forward-subagent-text）优先：转录是落盘快照，会比界面慢一拍。
  const live = useAppStore((s) => s.subagentItems[sessionId]?.[agentId]);
  /**
   * 这个子代理**自己**还在不在跑。
   *
   * 不能借主会话的状态（`MessageList` 默认读 `activeId` 的 state）：主任务把活交给
   * 后台子代理之后，主会话往往已经 `ready`——拿它去判，子代理那一整轮会被当成
   * 「已结束」收起来，收起行写着「已完成」、思考过程看不见，而它其实正在干活
   * （截图复现过：主对话正常了，右栏还是收着的）。
   *
   * 真源是**主消息流里那张 Agent 卡片**的 `subagent.status`：实时的 `task_*` 事件与
   * 回放的 `<task-notification>` / `settleSubagents` 都折在它上面。缺卡片时按
   * 「不在跑」算——历史对话里点开的子代理本来就已经结束了。
   */
  const running = useAppStore((s) => {
    for (const it of s.items[sessionId] ?? []) {
      if (it.kind !== "tool" || !it.subagent) continue;
      if (it.subagent.agentId === agentId || it.subagent.taskId === agentId) {
        return it.subagent.status === "running";
      }
    }
    return false;
  });
  /** 主消息流里那张卡片上的展示名（forked skill 的 meta.json 没有 description，
   * 以前右栏标题直接显示一串 agentId；能查到 `/code-review` 这样的标签就用它）。 */
  const liveLabel = useAppStore((s) => {
    const items = s.items[sessionId];
    if (!items) return undefined;
    return subagentEntries(items).find((e) => e.agentId === agentId)?.label;
  });

  /** 并发的两次拉取要认最后发起的那次：结束时的补拉可能比首次加载先返回。 */
  const ticket = useRef(0);
  /**
   * 手里那份转录的最新值。
   *
   * `load` 是个 `useCallback`（依赖只有 sessionId/agentId），在里面读 `items`
   * 会读到闭包里的旧值——而它要回答的正是「这次拉到的比手里的少吗」。
   */
  const itemsRef = useRef<Item[]>([]);
  itemsRef.current = items;
  const load = useCallback(
    async (showLoading: boolean, retries = 0) => {
      const mine = ++ticket.current;
      if (showLoading) {
        setState("loading");
        setItems([]);
        setMeta(undefined);
      }
      /** 把接口回的那几行折成条目（两份调用点共用，别各写一遍）。 */
      const fold = (tr: SubagentTranscriptPayload): Item[] => {
        let next: Item[] = [];
        for (const line of tr.lines ?? []) {
          const rec = line as { timestamp?: unknown };
          const at = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
          // 同样是转录回放：关掉「CLI 回显去重」（子代理转录里也没有本地乐观气泡，
          // 每一条 user 行都是真的发过的）。**要打开 sidechain**：这整份文件就是
          // sidechain 行，按主消息流的规则过滤会得到一份空转录。
          next = applyCLI(next, line, Number.isFinite(at) ? at : Date.now(), undefined, {
            replay: true,
            sidechain: true,
          });
        }
        return next;
      };
      try {
        const tr = await apiFetch<SubagentTranscriptPayload>(
          `/api/history/subagent?id=${encodeURIComponent(sessionId)}&agent=${encodeURIComponent(agentId)}`,
        );
        if (mine !== ticket.current) return;
        const next = fold(tr);
        /**
         * **结束那一刻转录还没写完**（实测 2.1.334）：`task_notification` 到达时读
         * 同一份 `agent-*.jsonl`，最后那条正文长度是 0；0.5 秒后再读才是 1274 字符。
         * 只拉一次就会把「刚跑完」这一刻钉在一份**比实时流还少**的转录上——
         * 而 `merged` 在收尾后以转录为准，于是最终回答直接消失。
         *
         * 所以「这次拉到的比手里那份还少」时退避重试几次；仍然更少就留着现有内容。
         */
        const held = itemsRef.current;
        if (next.length < held.length && retries > 0) {
          window.setTimeout(() => {
            if (mine === ticket.current) void load(false, retries - 1);
          }, 400);
          return;
        }
        if (next.length < held.length) return;
        setMeta(tr.meta);
        setItems(next);
        setState("ok");
      } catch {
        if (mine !== ticket.current) return;
        // 补拉失败不能把已经显示出来的内容换成「没有转录」：那只说明这一趟没拿到
        // （转录文件正在被 claude 追加、或者请求抖了一下），不是它不存在。
        setState((prev) => (prev === "ok" ? prev : "missing"));
      }
    },
    [sessionId, agentId],
  );

  useEffect(() => {
    void load(true);
    return () => {
      // 卸载之后到达的响应一律作废（ticket 递增即可）。
      ticket.current += 1;
    };
  }, [load]);

  /**
   * 子代理**跑完**的那一下补拉转录。
   *
   * 实时转发不是完整转写（`--forward-subagent-text` 自己的说明：只转发它的工具调用与
   * 一部分叙述，收尾那段话常常不发；推理块更是只有 `narration_block_indexes` 里
   * 列出的那几个）。所以「跑完之后面板里没有最终回答、刷新页面才有」是必然的——
   * 刷新时面板重挂、整份读转录，而面板活着的时候只手拉过一次（挂载那一刻的快照）。
   * 这里补上「结束」这一个时机。
   *
   * 只在 running 由真变假的那次拉，不做轮询：子代理跑着的时候转录也在长，
   * 但那一份本来就不如实时帧新（见下面的 merged）。
   *
   * **重试是必须的**：`task_notification` 到达时转录还没写完（实测：那一刻读到的
   * 末条正文长度是 0，0.5 秒后才是 1274 字符），第一次拉必然拿到半截。
   */
  const wasRunning = useRef(false);
  // 换子代理时复位：那个 ref 记的是「上一个子代理跑没跑过」，留着它会让新子代理
  // 挂载时白补拉一次（新 id 的 `load(true)` 本来就会拉）。
  useEffect(() => {
    wasRunning.current = false;
  }, [sessionId, agentId]);
  useEffect(() => {
    if (running) {
      wasRunning.current = true;
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    void load(false, 3);
  }, [running, load]);

  /**
   * 面板里显示的条目：**转录 + 实时流合并**，不是二选一。
   *
   * 两份都不完整，谁也替代不了谁（详见 `lib/subagents.mergeSubagentChat`）：
   *   - 转录是子代理自己那份 jsonl，完整、有序、带真实时间戳，但它是**磁盘快照**：
   *     跑着的时候尾巴上缺一段，刚结束那一刻甚至可能还没写完（实测 0 → 1274 字符）；
   *   - 实时转发比磁盘新，但 `--forward-subagent-text` 只发它的一部分话——收尾那段
   *     常常不发，思考块只有 `narration_block_indexes` 列出的那几个。
   *
   * 以前是二选一（跑着实时赢、跑完转录赢），两个方向都丢东西：跑着的时候丢掉转录里
   * 那些没被转发的思考与过渡正文（用户报的「思维过程部分丢失」），收尾那一刻又因为
   * 转录还没写完而丢掉实时已经收到的尾巴（用户报的「最终回答要刷新才显示」）。
   *
   * 派发消息（prompt）只在转录里：它是主会话那条 Agent `tool_use` 的入参，从来不会
   * 出现在子代理的 stdout 上——合并时转录是骨架，它天然在最前面。
   */
  const merged = useMemo(() => mergeSubagentChat(items, live ?? []), [items, live]);

  // 底部安全区走 `--ccweb-safe-bottom`（平板以上由 `RightSidebar` 清零，见
  // frontend/docs/pitfalls/ui-motion-settings.md 10.1）：手机窄屏抽屉贴着屏幕底边，
  // 不留的话 iPhone 的 Home Indicator 会压住最后一条消息 /「加载更多」。
  const rootClass = "flex h-full min-h-0 flex-col pb-[calc(var(--ccweb-safe-bottom)+8px)]";
  if (state === "loading") {
    return (
      <div className={`${rootClass} items-center justify-center text-[12px] text-muted pointer-coarse:text-[13px]`}>
        {t("正在加载子代理对话…", "Loading subagent chat…")}
      </div>
    );
  }
  if (state === "missing") {
    return (
      <div className={`${rootClass} items-center justify-center gap-1.5 px-6 text-center`}>
        <p className="text-[12.5px] font-medium text-ink pointer-coarse:text-[13.5px]">{t("没有可显示的对话", "No transcript")}</p>
        <p className="text-[11px] leading-relaxed text-muted pointer-coarse:text-[12px]">
          {t("这个子代理的转录不在磁盘上（可能已被 claude 清理）。", "This subagent transcript is not on disk anymore.")}
        </p>
      </div>
    );
  }

  // `agentType` 走 `subagentTypeLabel` 过滤：`general-purpose`（全库 157/165）是默认档，
  // 摆在这里等于每一条子代理的面板顶上都写同一句没信息量的话。
  const subtitle = [
    subagentTypeLabel(meta?.agentType),
    typeof meta?.spawnDepth === "number" ? t(`深度 ${meta.spawnDepth}`, `depth ${meta.spawnDepth}`) : undefined,
    meta?.finished ? t("已结束", "finished") : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className={rootClass}>
      <div className="shrink-0 border-b border-line px-3 py-2 pointer-coarse:py-2.5">
        <p className="truncate text-[12px] font-medium text-ink pointer-coarse:text-[13px]">{meta?.description || liveLabel || agentId}</p>
        <p className="mt-0.5 truncate text-[10.5px] text-muted pointer-coarse:text-[11.5px]">{subtitle || agentId}</p>
      </div>
      <div className="min-h-0 flex-1">
        <MessageList
          items={merged}
          running={running}
          empty={t("子代理还没有输出", "No output from this subagent yet")}
          // 子代理没有自己的转录文件可以截断分叉：这颗按钮在这里点了只会分叉主对话，
          // 语义完全不对，直接不给。
          forkable={false}
          // 子代理的 Write / Edit 也在主轮的工具流里，主轮的改动卡已经算过；这里再画
          // 一张就是同一批文件报两遍（见 `MessageList.changedFiles` 的注释）。
          changedFiles={false}
        />
      </div>
    </div>
  );
}
