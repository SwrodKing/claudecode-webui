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

import type { InjectionSet, InjectionSummary, TranscriptPayload } from "../transport/types";
import type { InjectItem, Item } from "./model";
import {
  applyCLI,
  applySystem,
  attachTurnUsage,
  interjectedPromptRows,
  prependSystem,
  settleSubagents,
  turnsFromTranscript,
} from "./normalize";
import { nextId, seqOf, str } from "./normalize/raw";
import { goalRowWorthShowing, goalStatusOf } from "./transcriptRows";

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
  // 上下文注入的摘要：让「用户发出消息 → 模型开始回答」之间真的有东西被塞进去这件事
  // 在界面上看得见。**必须在逐行归一之后合**：它要按 `row` 插回原位，而 `row` 只在
  // 上面那个循环跑完才齐；插在中间会让后面每一行的 `row` 都被挤偏一格。
  next = mergeInjections(next, flattenInjectionSets(tr.injection_sets));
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

/**
 * 把按轮分组的注入清单摊平成一串摘要（`Added` 为空的轮不产生任何条目）。
 *
 * 分组本身在**这一步之后就丢了**：前端是按 `row` 把摘要插回消息流的原位的，
 * 而「这一轮有几项」由过程分组（`lib/process.buildProcessRows`）自己数出来。
 * 留一份分组只会多一个会和消息流不同步的副本。
 *
 * **空组是正常的、也是要承认的**：60% 的后续轮一条注入都没有（CLI 复用上一轮的
 * shape，不重写）。那种轮摊平之后什么都不产出，界面上也就什么都不画——正是要的。
 */
export function flattenInjectionSets(sets: readonly InjectionSet[] | undefined): InjectionSummary[] {
  if (!sets || sets.length === 0) return [];
  const out: InjectionSummary[] = [];
  for (const set of sets) {
    for (const inj of set.added ?? []) out.push(inj);
  }
  return out;
}

/**
 * 把后端的注入摘要按**物理行号**插回消息流。
 *
 * 为什么按行号而不是按时间：注入行与回放行的 `ts` 可能同毫秒（`environment` 与紧跟
 * 它的 `date` 一起写），按时间排会互相穿插；`row` 是磁盘上的真实次序，唯一可靠。
 *
 * 插在「第一个 `row` 比它大的条目之前」——注入行本身**不在** `Lines` 里（后端只给
 * 摘要），所以它永远不会与某个已有条目同 row。
 *
 * 拿到的已经是**去重后的新增项**（后端按「同类型同正文在整个会话里出现过」过滤），
 * 所以这里不需要再判重复。
 */
export function mergeInjections(items: Item[], injections: readonly InjectionSummary[] | undefined): Item[] {
  if (!injections || injections.length === 0) return items;
  // 摘要已经是磁盘顺序（后端按物理行号扫描），但仍按 row 排一遍：将来后端若改成
  // 分段扫描，顺序就不再天然成立，而这里排一次是免费的。
  const sorted = [...injections].sort((a, b) => a.row - b.row);
  const out: Item[] = [];
  let cursor = 0;
  for (const inj of sorted) {
    while (cursor < items.length && (items[cursor].row ?? -1) < inj.row) {
      out.push(items[cursor]);
      cursor += 1;
    }
    const item: InjectItem = {
      id: nextId(),
      seq: seqOf(out),
      ts: items[cursor]?.ts ?? items[out.length - 1]?.ts ?? Date.now(),
      row: inj.row,
      kind: "inject",
      injectType: inj.type,
      role: inj.role,
      size: inj.size,
      names: inj.names,
    };
    out.push(item);
  }
  // 剩下的原样接上。
  for (; cursor < items.length; cursor += 1) out.push(items[cursor]);
  // seq 必须重排：插进去的条目让后面的序号全变了，而 `lib/turns` 拿 seq 当稳定标识。
  return out.map((it, index) => (it.seq === index ? it : { ...it, seq: index }));
}

/**
 * 把 `/api/history/goal-tail` 取回的**末尾几条**判定结果折成 Item，去掉本地已有的。
 *
 * **为什么需要这条专用路径**：`/goal` 的判定结果（`attachment/goal_status`）
 * **只存在于磁盘转录里**——stream-json 不下发 attachment（实测 2.1.337：判定失败的
 * 会话与判定成功的会话各跑一次 `--output-format stream-json`，`type:"attachment"`
 * 一条都没有；SDK 的 `SDKMessage` 联合类型里也没有这一档）。于是「目标已达成」
 * 那条横幅**刷新之后才有**，不刷新永远看不到（用户实测截图报的就是这个）。
 *
 * 判定结果恰好写在回合彻底结束的那一刻（转录里它紧跟着最后一条 assistant、与
 * `stop_hook_summary` 同毫秒），所以「回合结束时补读一次」的时机是对的。
 *
 * **不重读整份转录**：那要重排顺序 / 时间戳 / 用量，是这套代码最容易出错的地方
 * （同 `locateRows` 那条注释）。后端只读文件尾部（`history.TailGoalStatuses`），
 * 这里只回答「末尾有没有新的判定结果」，由调用方接在本地流后面。
 *
 * 按「条件 + 结论 + 时刻」去重：判定失败会连续写好几次（CLI 退避重试），逐条接
 * 上去会刷出一串一模一样的横幅。
 */
export function tailGoalItems(lines: readonly unknown[], local: readonly Item[]): Item[] {
  // 去重按「同一行」而不是按 item 身份：实时流里没有这些行，所以本地已有的只可能
  // 来自上一次补读；用 subtype + 内容 + 时刻做键就够了。
  const seen = new Set(
    local.map((it) => {
      if (it.kind === "goal") return `goal\u0000${it.condition}\u0000${it.met}\u0000${it.failed}\u0000${it.ts}`;
      if (it.kind === "system") return `system\u0000${it.subtype}\u0000${it.text}\u0000${it.ts}`;
      return "";
    }),
  );
  const out: Item[] = [];
  for (const raw of lines) {
    const row = raw as Record<string, unknown>;
    const parsed = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
    const ts = Number.isFinite(parsed) ? parsed : Date.now();
    // 两行各走各的：`goal_status` 在 `normalize/index.ts` 的 attachment 分支里折成
    // `GoalItem`（`applySystem` 不认识它）；`stop_hook_summary` 走 `applySystem`
    // ——那里已经有人话措辞（zod 报错挪进 title），**别在本地再写一份**，两份必然漂移。
    const rendered =
      str(row.type) === "attachment"
        ? (() => {
            const goal = goalStatusOf(row);
            return goal && goalRowWorthShowing(goal) ? [{ kind: "goal" as const, ...goal, id: "", seq: 0, ts }] : [];
          })()
        : applySystem([], row, ts);
    for (const it of rendered) {
      const key =
        it.kind === "goal"
          ? `goal\u0000${it.condition}\u0000${it.met}\u0000${it.failed}\u0000${it.ts}`
          : it.kind === "system"
            ? `system\u0000${it.subtype}\u0000${it.text}\u0000${it.ts}`
            : "";
      if (key === "" || seen.has(key)) continue;
      seen.add(key);
      out.push({ ...it, id: nextId(), seq: 0 });
    }
  }
  return out;
}
