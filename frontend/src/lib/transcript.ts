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
  seedMissingSubagents,
  settleSubagents,
  turnsFromTranscript,
} from "./normalize";
import { nextId, seqOf, str } from "./normalize/raw";
import { goalRowWorthShowing, goalStatusOf } from "./transcriptRows";

/**
 * 转录里最后一个可用时间戳（毫秒）。补建的占位卡用它当 `ts`。
 *
 * 为什么不用 `Date.now()`：占位卡会出现在消息流最前面（它比这一页更早），
 * 拿「现在」当时间会让轨迹面板把它算成「刚刚跑过」、耗时为负。拿这一页最后一条
 * 的时间是「不晚于已知内容」的保守估计。
 */
function lastTimestampOf(lines: unknown[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const rec = lines[i] as { timestamp?: unknown } | null | undefined;
    const ts = rec && typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : Number.NaN;
    if (Number.isFinite(ts)) return ts;
  }
  return undefined;
}

/**
 * 把 `/api/history/transcript` 的原始事件行折成渲染用的消息列表。
 *
 * 步骤依次是：逐行归一（带 `replay` 标记）、回填每轮用量、结算子代理、标注截断。
 * 顺序不能换——用量要靠归一之后的列表定位「这一轮最后一条回答」，子代理结算
 * 要能找到对应的工具卡片。
 *
 * **只处理给定的这一页**：分页之后 `tr.lines` 只有尾部几轮，窗口外的轮没有行、
 * 也就没有任何东西可折。接更早的一页见 `prependOlderPage`。
 *
 * `running` 是「这条对话此刻还在跑吗」：还在跑时最后一轮**不盖轮末用量**
 * （那一轮只是「到目前为止」，见 `normalize.attachTurnUsage` 的注释）。调用方从
 * `states[id]` / `sessions` 现取；不传按「已结束」处理——历史对话的用量必须保留。
 */
export function itemsFromTranscript(tr: TranscriptPayload, running = false): Item[] {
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
  //
  // 分页之后 `turnsFromTranscript` 只看得到**这一页**的轮：窗口外的轮在这里一行都
  // 没有，也就推不出任何用量。那是正确的——那些轮的用量本来就没随这一页下发，
  // 翻到更早那一页时会各自算各自的。
  next = attachTurnUsage(next, turnsFromTranscript(tr.lines ?? [], tr.interjected_uuids), running);
  // 子代理的收尾状态只在 `subagents/*.meta.json` 里：主转录没有 `system/task_*`，
  // 被中断（TaskStop）的那些连 `<task-notification>` 都不写——不在这里结算，
  // 重开对话后页头会一直给它们转圈。
  //
  // **先补卡再结算**：`tr.subagents` 是按 `subagents/*.jsonl` 枚举的、与分页无关，
  // 而发起子代理的那次 Agent 调用可能落在**更早的页**里（默认只回最近 8 轮）。
  // 不补的话页头「子智能体 N」入口整个不出现，翻到更早那页才冒出来（用户报的
  // 「加载完整对话后子代理都出现了」）。`settleSubagents` 只能给已有卡片补状态，
  // 所以补卡必须单独一步、且在它之前。
  const seedAt = typeof tr.lines?.length === "number" && tr.lines.length > 0
    ? (lastTimestampOf(tr.lines) ?? Date.now())
    : Date.now();
  next = seedMissingSubagents(next, tr.subagents, seedAt);
  next = settleSubagents(next, tr.subagents);
  // 后端只回放最近 20k 行 / 16MB；被截断时必须说出来，否则用户会以为
  // 这段对话本来就这么短。
  if (tr.truncated) next = prependSystem(next, "更早的消息已被省略（只保留最近一段转录）");
  return next;
}

/**
 * 把「更早的一页」接在已有消息流**前面**（分页的「加载更早」）。
 *
 * 为什么不直接 `[...older, ...existing]`：两边的 `seq` 都是在各自那份 `items` 上
 * 从 0 数出来的，接起来就有两套重复的号。`lib/turns` 拿 `seq` 当稳定标识（刻度条
 * 跳转、`windowStart` 的锚点），重复的号会让「点第 5 轮」跳到别的轮上。
 *
 * 所以接完**统一重排**：`seq` 按最终顺序 0..n-1 重新编号。`id` 不用管——它是
 * 模块级的自增计数器 `nextId()`，全局唯一，两份拼起来也不会撞。
 *
 * `older` 里可能有与 `existing` 重复的条目（交界处：同一轮的前半段被分到两页）。
 * 按 `id` 去重，保留**更早那一份**——它才是这条消息第一次出现的位置。
 */
export function prependOlderPage(older: Item[], existing: Item[]): Item[] {
  if (older.length === 0) return existing;
  if (existing.length === 0) return older;
  const seen = new Set(older.map((it) => it.id));
  const merged = [...older, ...existing.filter((it) => !seen.has(it.id))];
  // 只在真的需要时造新数组：没有变化的条目沿用原对象，`MessageRow` 的 memo 才不失效。
  return merged.map((it, index) => (it.seq === index ? it : { ...it, seq: index }));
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
 * 给一条插进去的注入摘要挑一个时刻。
 *
 * 注入行本身**不在 `Lines` 里**（后端只给摘要），没有自己的时间戳，只能借相邻条目的：
 * 落点处那一条（`items[cursor]`，在注入之后、同一时刻写盘），或者它前面那条
 * （`out[out.length - 1]`，含刚插进去的注入）。
 *
 * **`out[out.length - 1]` 与 `items[out.length - 1]` 是两个东西**：输出里已经插进了
 * 前面那些注入，下标对不上输入数组。以前这里写的是 `items[out.length - 1]`——拿输出
 * 下标去索引输入数组。前面已经插过注入、末尾又来一条时那个下标越界成 `undefined`，
 * 于是回落到 `Date.now()`，也就是**这一页被解析的时刻**，比转录里任何一行都晚。
 *
 * 而 `mergeReplayed` 拿「转录最后一条的 ts」当分界线切本地条目：分界线被抬到未来，
 * 刚发出去的那条用户气泡就被当成「转录已收录的旧条目」丢掉——用户看到的是
 * 「横幅显现一遍，然后自己的消息被吞掉，刷新之后才回来」。
 *
 * 所以这里**永远不返回 `Date.now()`**：借不到就返回 0（只有整页一条行都没有时才
 * 可能），让注入排在前面，而不是把分界线抬到未来。
 */
function injectAt(items: Item[], cursor: number, out: Item[]): number {
  return items[cursor]?.ts ?? out[out.length - 1]?.ts ?? 0;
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
 *
 * ## 分页之后必须丢掉窗口外的摘要
 *
 * 后端按**整份**会话来扫注入清单（去重规则是「整个会话里出现过没有」，只看窗口会让
 * 重复判断失真）。分页时 `lines` 只有尾部几轮，于是清单里有一大堆**早于窗口的 row**。
 *
 * 那些 row 在 `items` 里找不到落点，上面的循环会把它们全部插在第一条之前——典型症状
 * 是**刷新之后，首轮的「上下文注入 · MCP 说明 / 技能清单 / 项目说明文件」变成一堆
 * 独立条目，看起来像单独的一轮**（用户截图报过）。
 *
 * 所以只保留 `row >= minRow` 那一段：`minRow` 取消息流里最小的 row（窗口首行的
 * 物理行号）。**上界不设**——注入行常常写在轮首**之后**（行号比这一轮的任何回放行
 * 都大，因为它本身不在 `Lines` 里），拿 `maxRow` 当上界会把这轮自己的注入也滤掉
 * （实测：`rows:[1]` 的窗口把 row 2/3 的 `skill_listing` / `instructions` 全丢了，
 * 界面上首轮的注入整块消失）。
 *
 * 被窗口**后**丢掉的那几行（`PageTurns` 裁掉的是前面几轮，不影响这里）不属于这种情况：
 * 那些轮的 row 本来就 ≤ `minRow`，已经被下界挡住了。
 *
 * `items` 里一条 row 都没有时（老后端 / 纯运行时条目）退回旧行为：那时整份下发，
 * 清单本来就只含窗口内的东西。
 */
export function mergeInjections(items: Item[], injections: readonly InjectionSummary[] | undefined): Item[] {
  if (!injections || injections.length === 0) return items;
  // 窗口的物理行号**下界**。
  let minRow = Number.POSITIVE_INFINITY;
  for (const it of items) {
    if (it.row === undefined) continue;
    if (it.row < minRow) minRow = it.row;
  }
  const inWindow = Number.isFinite(minRow) ? injections.filter((inj) => inj.row >= minRow) : injections;
  if (inWindow.length === 0) return items;
  // 摘要已经是磁盘顺序（后端按物理行号扫描），但仍按 row 排一遍：将来后端若改成
  // 分段扫描，顺序就不再天然成立，而这里排一次是免费的。
  const sorted = [...inWindow].sort((a, b) => a.row - b.row);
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
      ts: injectAt(items, cursor, out),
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
