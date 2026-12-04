// 转录 → 渲染模型（`Item[]`）。
//
// 这段逻辑原先住在 `store/useAppStore.ts` 里，是那边唯一一段**纯函数**：输入是
// `/api/history/transcript` 的返回，输出是消息流，不碰 store、不发请求。放在
// store 里意味着它没有任何单测（store 的测试都在验状态搬运），而它恰恰决定
// 「重开一条对话时历史长什么样」——回放出错不会有异常，只是消息少了几条或
// 顺序不对，这类问题必须能单测。
//
// 三处调用方（首次打开回放 / 断线重连 resync / 首次连上正在跑的会话时补读）
// 走的是同一条路径，所以只有这一份实现。

import type { TranscriptPayload } from "../transport/types";
import type { Item } from "./model";
import {
  applyCLI,
  attachTurnUsage,
  interjectedPromptRows,
  prependSystem,
  settleSubagents,
  turnsFromTranscript,
} from "./normalize";

/**
 * 把 `/api/history/transcript` 的原始事件行折成渲染用的消息列表。
 *
 * 步骤依次是：逐行归一（带 `replay` 标记）、回填每轮用量、结算子代理、标注截断。
 * 顺序不能换——用量要靠归一之后的列表定位「这一轮最后一条回答」，子代理结算
 * 要能找到对应的工具卡片。
 */
export function itemsFromTranscript(tr: TranscriptPayload): Item[] {
  let next: Item[] = [];
  // 插话名单来自宿主机记账（`interjected_uuids`）：转录里 `priority=now` 与排队投递
  // 的 user 行字段完全相同（实测 2.1.330，18/18 一致），不存在可推断的信息。
  // 老会话没有这份名单时为空的，那时插话算新一轮。
  const interjected = interjectedPromptRows(tr.lines ?? [], tr.interjected_uuids);
  (tr.lines ?? []).forEach((line, index) => {
    const rec = line as { timestamp?: unknown };
    const at = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
    // **必须用后端给的物理行号，不能用 `index`**：`index` 是回放数组的下标，而
    // `tr.lines` 已经过滤掉 sidechain / meta / 非白名单类型——实测一条 3427 行的
    // 转录只回放 1397 条，同一位置在两套坐标系里差 2.45 倍。`at_seq` 要截的是
    // **磁盘上的行**，拿回放下标传过去会分叉出完全不相干的一段历史（踩过）。
    // 后端没给 `rows`（老版本）时退回下标：那时至少整份分叉仍然对。
    const row = tr.rows?.[index] ?? index;
    // replay=true：关掉「CLI 回显去重」。那套去重是给实时流用的（本地已经乐观插过
    // 一条气泡），转录里每条 user 行都是真的发过的，而且转录没有 result 行、按 result
    // 划的轮边界永远触发不到——开着它会把用户重复发送的同一句话吞掉。
    const before = next.length;
    next = applyCLI(next, line, Number.isFinite(at) ? at : Date.now(), undefined, {
      replay: true,
      interjected: interjected.has(index),
      row,
    });
    // 这一行**新造出来**的条目都记上它的行号：`applyCLI` 内部有十来处构造 Item，
    // 逐处传一遍既啰嗦又容易漏（漏了的表现是「这条回答没有分叉按钮」，不报错）。
    // 只补 `row === undefined` 的那些：被覆盖的旧条目（流式气泡 → 完整回答）
    // 保留它自己原来的行号，那是它在磁盘上真正的位置。
    for (let i = before; i < next.length; i += 1) {
      if (next[i].row === undefined) next[i] = { ...next[i], row };
    }
  });
  // 转录里没有 result 行（claude 只把 result 写 stdout），所以「本轮耗时 ·
  // 输出 tok」必须从 assistant / api-request 行自己推，否则刷新后全丢。
  next = attachTurnUsage(next, turnsFromTranscript(tr.lines ?? [], tr.interjected_uuids));
  // 子代理的收尾状态只在 `subagents/*.meta.json` 里：主转录没有 `system/task_*`，
  // 被中断（TaskStop）的那些连 `<task-notification>` 都不写——不在这里结算，
  // 重开对话后页头会一直给它们转圈。
  next = settleSubagents(next, tr.subagents);
  // 后端只回放最近 20k 行 / 16MB；被截断时必须说出来，否则用户会以为
  // 这段对话本来就这么短。
  if (tr.truncated) next = prependSystem(next, "更早的消息已被省略（只保留最近一段转录）");
  return next;
}
