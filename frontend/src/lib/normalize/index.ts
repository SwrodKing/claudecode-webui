// CLI 原始消息 → 渲染模型的归一化入口。
//
// 这一层承担三件容易出错的事：流式去重、tool_use ↔ tool_result 配对、
// 未知消息类型静默忽略（协议会随 CLI 版本漂移，不能抛）。
//
// 实现按消息类型分在同目录的文件里（raw / content / stream / task / assistant /
// user / result / system / transcript）。**对外只有这一个入口**，调用方不要深引
// 那些文件——它们是这张分发的内部结构，随时可能再挪。

import { isInjectedUserRow } from "../continuation";
import type { Item } from "../model";
import { goalRowWorthShowing, goalStatusOf, isTaskNotification, queuedCommandOf } from "../transcriptRows";
import type { UsageSnapshot } from "../usage";
import { asRecord, nextId, seqOf } from "./raw";
import { applyAssistant, type ApplyOptions } from "./assistant";
import { applyResult } from "./result";
import { applyStreamEvent } from "./stream";
import { applySystem, resetText } from "./system";
import { applyTaskEvent, applyTaskNotification, applyToolProgress } from "./task";
import { applyUser } from "./user";

// 公开面：原先从单个 normalize.ts 导出的那些符号，这里原样再导出一次——
// 调用方一个都不用改，这是这次拆分的硬约束。
export { __resetIds, stripAnsi } from "./raw";
export { textOfContent, imagesOfContent, isTurnResult, isTurnInit, commandsChanged, moreTurnsQueued } from "./content";
export { settleStreaming } from "./stream";
export { applySystem } from "./system";
export { settleSubagents, seedMissingSubagents, subagentFrame, forkedSkillSubagent, subagentFromResult } from "./task";
export type { ApplyOptions } from "./assistant";
export { appendUser, appendPromptEcho } from "./user";
export {
  turnsFromTranscript,
  attachTurnUsage,
  mergeReplayed,
  prependSystem,
  appendError,
} from "./transcript";
export type { TranscriptTurn } from "./transcript";

// `stampTurnUsage` / `carryTurnUsage` 由 `applyResult` / `applyAssistant` 内部调用，
// 导出是给单测用的（「交棒不贴用量」「徽标跟着搬到新正文」那几条）。
export { carryTurnUsage, stampTurnUsage } from "./assistant";

// 这几条判定原本就定义在归一化模块里，挪到 `transcriptRows.ts` 是为了让 `usage.ts` 也能
// 共用同一份（它不能反向 import，会成环）。对外仍然从归一化入口导出，调用方不用改。
export {
  interjectedPromptRows,
  isImageAnnotation,
  isInterruptMarker,
  isLocalCommandEcho,
  isTaskNotification,
  queuedCommandOf,
} from "../transcriptRows";

/**
 * 处理一条 CLI 原始消息，返回新的列表（不修改入参）。
 *
 * `at` 用于回放历史转录时保留原始时间，不传则用当前时间。
 * `usageHint` 是实时流里已经攒下的用量快照（store 的 `usage[sid]`）：`result` 的整轮
 * 口径里没有生成耗时，回答下面那行的 tok/s 只能从流式阶段量到的 turnGenMs / turnGenTokens
 * 借（本回合一次都没量到时退回最近一次请求的 genMs / genTokens）。
 */
export function applyCLI(
  items: Item[],
  msg: unknown,
  at = Date.now(),
  usageHint?: UsageSnapshot,
  opts: ApplyOptions = {},
): Item[] {
  const m = asRecord(msg);
  if (!m) return items;
  // sidechain（子代理）与 meta 行一律不进主消息流。实时流里 store 已分流子代理帧，
  // 但**转录回放**是把 jsonl 逐行喂进来：CLI 会给同一句话补一条 `isMeta: true` 的
  // 伴随行（`turnCompanion`，例如把附加的图片/路径写成一句 `[Image: source: …]`），
  // 不挡的话它会被当成用户又发了一句，气泡里凭空多出一条 `[Image: source: /tmp/…]`，
  // 而且轮次刻度也跟着多一格。
  //
  // 注入行的**结构化标记**（`isMeta` / `isSynthetic` / `isCompactSummary` /
  // `isVisibleInTranscriptOnly`）收口在 `isInjectedUserRow` 里，别在这里再列一遍：
  // `isSynthetic` 是实时流上同一个标记（stream-json 出口把另外三个统一映射成它），
  // 两处各判一份必然漂移。
  if ((m.isSidechain === true && opts.sidechain !== true) || isInjectedUserRow(m)) return items;
  /**
   * **被吸收的插话**：插话落在「工具调用之间」（工具刚返回、下一次请求还没发出）
   * 那个窗口时，CLI 判成不需要打断模型，把它并进当前回合
   * （`queue-operation` 的 `reason: "absorbed_mid_turn"`），**不写 user 行**，
   * 只留一条 `type: "attachment"` 的 `queued_command`。
   *
   * 还原成一条用户气泡：那是用户亲手打的话，只是 CLI 换了个地方存。不还原的话
   * 界面上少一条提问、下面模型的回答还在，读起来像自言自语。全库实测 54 条插话里
   * 16 条走这条路（其余 38 条是普通 user 行）。
   *
   * 放在 `switch` 之前、`isMeta` 过滤之后：这类行不带 `isMeta`，但也不该落到
   * `default: return items` 里被静默丢掉。
   */
  if (m.type === "attachment") {
    const queued = queuedCommandOf(m);
    if (!queued) {
      /**
       * `/goal` 的目标状态（`attachment/goal_status`）——**同一条路径再分一次**。
       *
       * 它不是插话，但同样只以 attachment 的形式出现。**只画判定结果**（未达成 /
       * 达成 / 不可能达成）：`sentinel` 那条是「设 / 清目标」的回执，条件原文已经在
       * 用户那条 `/goal …` 气泡里（见 `applyUser` 的还原分支），再画一条就是同一句话
       * 说两遍（实测截图报的正是横幅与气泡并排重复）。CLI 自己的 TUI 也是
       * `if(a.sentinel){return null}`。
       *
       * **来源是磁盘转录**：stream-json 不下发 attachment（实测 2.1.337，见
       * `transcriptRows.goalStatusOf` 的注释）。打开对话时走这里（整份回放）；回合
       * 结束时由 `lib/transcript.tailGoalItems` 单独补一次，所以不必刷新页面。
       */
      const goal = goalStatusOf(m);
      if (!goal || !goalRowWorthShowing(goal)) return items;
      return [
        ...items,
        {
          id: nextId(),
          seq: seqOf(items),
          ts: at,
          kind: "goal",
          ...goal,
        },
      ];
    }
    // **后台子代理的通知也走这条 attachment 形态**（实测 2.1.337）：`run_in_background`
    // 的 Agent，其结论只以 `attachment/queued_command` 的**字符串 prompt** 落盘，而且
    // 转录里**没有**对应的 user 行。回放时必须交给 `applyTaskNotification` 折进卡片，
    // 否则卡片停在 `running`、再由 `settleSubagents` 收成「已停止」——**刷新之后所有
    // 后台子代理都变成已停止**（实时流没事，那条路走 `system/task_*`）。
    //
    // 判据用 `isTaskNotification` 而不是「是不是插话」：两者共用同一种 attachment，
    // 只有内容不一样。通知不是用户说的话，绝不能画成用户气泡。
    //
    // **这种形态的通知不开轮**（`absorbed: true`）：CLI 只在「回合进行中收到通知、
    // 把它并进当前回合」时才写这条 attachment（转录里 `queue-operation` 的 `remove`
    // 记 `reason: "absorbed_mid_turn"`），**不写 `<task-notification>` user 行**；
    // 真的开了新轮的那种一定有一条 user 行（全库实测：168 条 attachment 通知与
    // 82 条 user 行通知的 task-id **零重叠**，attachment 那 168 条全部是 absorbed）。
    // 无差别造 wake 的话，正在跑的一轮会被从中间劈开：前半截挂上「已完成，用时
    // N 分 N 秒」、后半截带着「这条通知唤醒了本轮」重新开始——而这一轮明明还在跑
    // （用户截图报的就是这个）。**「刷新之后状态变了」的另一半**：实时路径按
    // `turnSettledByResult` 判、轮内一条都不造，回放路径无条件造，两边因此对不上。
    if (isTaskNotification(queued.text)) {
      return applyTaskNotification(items, queued.text, at, { absorbed: true });
    }
    return [
      ...items,
      {
        id: nextId(),
        seq: seqOf(items),
        ts: at,
        kind: "user",
        text: queued.text,
        // 它一定是插话（排队投递在回合结束后会写成普通 user 行，不会走 attachment）。
        interjected: true,
      },
    ];
  }
  // 这一帧造出来的条目都挂上「转录行身份」：
  //   - `row` 只有转录回放知道（后端按物理行号给），直接由 `opts` 带进来；
  //   - `rowKey` 就是这一行的 `uuid`——实时帧与转录里是**同一个值**（实测 2.1.336），
  //     回合结束后可以拿它去后端换行号（见 `store/rowLocate`），
  //     「从这条回复分叉」按钮因此不必等刷新页面才出现。
  const knownIDs = new Set(items.map((it) => it.id));
  const tagged = (out: Item[]): Item[] => {
    const rowKey = typeof m.uuid === "string" && m.uuid !== "" ? m.uuid : undefined;
    if (rowKey === undefined && opts.row === undefined) return out;
    let changed = false;
    const next = out.map((it) => {
      // **只给本帧新造出来的条目打行身份**：历史里已有条目（result / wake /
      // error / 早先的本地气泡）没有 id 之外的标记，按「没有 rowKey」遍历会给
      // 它们全写上当前帧的 uuid，随后回填行号就会错乱。
      if (knownIDs.has(it.id)) return it;
      if (it.row !== undefined || (rowKey !== undefined && it.rowKey !== undefined)) return it;
      changed = true;
      return {
        ...it,
        ...(opts.row !== undefined ? { row: opts.row } : {}),
        ...(rowKey !== undefined ? { rowKey } : {}),
      };
    });
    return changed ? next : out;
  };
  switch (m.type) {
    case "stream_event":
      return tagged(applyStreamEvent(items, m, at));
    case "assistant":
      return tagged(applyAssistant(items, m, at));
    case "user":
      return tagged(applyUser(items, m, at, opts));
    case "result":
      return applyResult(items, m, at, usageHint);
    case "system":
      // 任务事件（子代理 / 后台命令）要先折进对应的工具卡片，再走通用 system 渲染。
      return tagged(applyTaskEvent(items, m, at) ?? applySystem(items, m, at));
    case "conversation_reset":
      // `/clear`（以及退出计划模式时选「清空上下文」）让 CLI 丢掉整份对话历史。
      // 这是**用户必须知道**的事：他的上下文被清空了，而界面上还留着清空前的消息。
      // 不显示的话，「刚才说过的话模型怎么不记得了」完全无从解释。
      return [
        ...items,
        {
          id: nextId(),
          seq: seqOf(items),
          ts: at,
          kind: "system",
          subtype: "conversation_reset",
          text: resetText(m),
        },
      ];
    case "tool_progress":
      return applyToolProgress(items, m);
    default:
      return items;
  }
}
