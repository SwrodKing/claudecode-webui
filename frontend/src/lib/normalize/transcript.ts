// 转录回放：一行的时序、轮次切分、用量回填、以及与本地消息流的合并。
//
// 与实时路径的区别只有一个——转录里**没有 `result` 行**，所以耗时与用量要从
// assistant / api-request 行自己推（`attachTurnUsage`）。

import type { Item, TurnUsage } from "../model";

import { interjectedPromptRows, isPromptRow, isTaskNotification, opensTurn } from "../transcriptRows";

import { type UsageSnapshot, cacheHitRate, contextTokens, messageID, totalsFromUsage } from "../usage";

import { textOfContent } from "./content";

import { type Raw, asRecord, nextId, seqOf, str } from "./raw";

import { settleStreaming } from "./stream";

/** 转录里推导出来的一轮用量；ts 与该回合最后一条回答的 item.ts 对齐。 */
export interface TranscriptTurn {
  ts: number;
  turn: TurnUsage;
}

/**
 * 从转录行推导每一轮回答的用量。
 *
 * 为什么需要它：实时帧里的 result 带 duration_ms / usage，normalize 会把它贴到
 * 回答上；但重开对话走的是转录回放（`--resume` 不回放历史，界面自己读 jsonl），
 * 转录里没有 result 行（claude 只把 result 写 stdout），于是「本轮耗时 · 输出 tok」
 * 一刷新就没了。转录里其实有全部原料：
 *   - `assistant` 行的 `message.usage`：那次请求的 input/cache/output；
 *   - `api-request` 行 → 下一条 `assistant` 行的间隔 = 这次请求的 API 耗时
 *     （**含首字延迟**，所以只报耗时，不拿它算 tok/s，见 `lib/usage` 的
 *     `usageFromTranscript`）；
 *   - 用户提问行 → 本轮最后一条 assistant 行的时间差 = 整个回合的墙钟耗时
 *     （与 result.duration_ms 同一个口径）。
 *
 * 拿不到的数不编：缺 prompt 时间（转录被截断）就整轮跳过，缺 usage 就跳过该轮。
 *
 * 口径与实时路径一致：`contextTokens` 只取**最后一次请求**（上下文占用），
 * `turnInputTokens` / `outputTokens` / `apiMs` 是本轮所有请求之和（这一轮吃了多少）。
 */
export function turnsFromTranscript(lines: unknown[], interjectedUUIDs?: readonly string[]): TranscriptTurn[] {
  const out: TranscriptTurn[] = [];
  let promptAt: number | undefined;
  let last: { ts: number; usage: UsageSnapshot } | undefined;
  let requestAt: number | undefined;
  // 本轮的累计消耗：一轮里可能有十几次请求，回答下面那行要的是它们的和。
  let turnIn = 0;
  let turnOut = 0;
  let turnApiMs = 0;
  // 插话由宿主机记账（`interjected_uuids`），不做任何推断——转录里区分不出来，
  // 见 transcriptRows.interjectedPromptRows 的注释（启发式在真实数据上 100% 误判）。
  const interjected = interjectedPromptRows(lines, interjectedUUIDs);
  // **同一条消息写多行**：CLI 按内容块一行一行落盘，每行都带整条 message 的 usage
  // （实测 546 条 assistant 行只有 327 个 `message.id`）。按行累加会把这一轮算成
  // 真实值的 1.5–2.3 倍——回答下面那行「本轮 1.4M tok」刷新之后变成 2.6M，正是
  // 这个原因（与 `lib/usage.usageFromTranscript` 同一套去重，两处必须一致：
  // 一处去重一处不去，回答那行与底栏会话累计就会各说各话）。
  const seenMessages = new Set<string>();

  const closeTurn = () => {
    if (promptAt === undefined || !last) return;
    out.push({
      ts: last.ts,
      turn: {
        durationMs: Math.max(0, last.ts - promptAt),
        usage: {
          ...last.usage,
          turnInputTokens: turnIn,
          outputTokens: turnOut,
          apiMs: turnApiMs || last.usage.apiMs,
        },
      },
    });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = asRecord(lines[index]);
    if (!line) continue;
    // 服务端已经过滤过 sidechain / meta，这里再挡一次：子代理的话不能当回合边界。
    if (line.isSidechain === true || line.isMeta === true) continue;
    const type = str(line.type);
    const parsed = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : Number.NaN;
    const at = Number.isFinite(parsed) ? parsed : undefined;

    if (type === "api-request") {
      requestAt = at;
      continue;
    }
    if (type === "user") {
      // 后台任务的唤醒通知也是**新的一轮**：CLI 自己就这么记（turnIndex 在这里递增、
      // promptIndex 不变）。不切的话，等待子代理的那一段耗时与用量会被并进上一个
      // 回合——界面上写着「已完成，用时 10 分 16 秒」，而那一整段其实是四次唤醒拼的。
      // 它与下面的提问行共用同一套「关掉上一轮、开新的一轮」逻辑。
      //
      // **只有 `completed` / `failed` 才切轮**：`stopped` 通知（手动停止、上个会话
      // 残留任务的补发）之后 CLI 并没有开新轮，按它切轮会在界面上凭空多出一个
      // 「后台命令已停止」的唤醒框，轮次也多一格。
      const notifText = textOfContent(asRecord(line.message)?.content);
      const isNotif = isTaskNotification(notifText);
      const wake = isNotif && opensTurn(notifText);
      if (!wake && !isPromptLine(line)) continue;
      // **插话不切轮**（与 `lib/process.turnSpans` 同一套锚点）：它并进当前回合，
      // 不是新的一轮。按它 closeTurn 的话，同一个回合会被拆成两段耗时与两份用量，
      // 而界面上它们是同一轮（轮次刻度、收起行都按「插话不切轮」算）。
      // 转录里没有 `priority` 标记，只能靠 `interjectedPromptRows` 认出来。
      if (!wake && interjected.has(index)) continue;
      closeTurn();
      promptAt = at;
      last = undefined;
      turnIn = 0;
      turnOut = 0;
      turnApiMs = 0;
      continue;
    }
    if (type === "assistant") {
      const totals = totalsFromUsage(asRecord(line.message)?.usage);
      // 这次请求已经结束（有没有 usage 都一样）：不清掉的话，下一条 assistant
      // 会拿上一个 api-request 算出一个跨了两次请求的「API 耗时」。
      const apiMs = at !== undefined && requestAt !== undefined && at >= requestAt ? at - requestAt : undefined;
      requestAt = undefined;
      if (!totals) continue;
      // 同一条消息的后续内容块行：`last` 照旧更新（同一个值，上下文占用取它没问题），
      // 但累计值不能再加一遍。
      const id = messageID(line);
      const counted = id !== undefined && seenMessages.has(id);
      if (id !== undefined) seenMessages.add(id);
      if (!counted) {
        turnIn += contextTokens(totals);
        turnOut += totals.output;
        if (apiMs !== undefined) turnApiMs += apiMs;
      }
      last = {
        ts: at ?? last?.ts ?? 0,
        usage: {
          contextTokens: contextTokens(totals),
          cacheHitRate: cacheHitRate(totals),
        },
      };
    }
  }
  closeTurn();
  // 没有时间戳的行（极老转录）会导致 ts=0，贴上去只会把耗时算成 1970 年。
  return out.filter((t) => t.ts > 0);
}

/**
 * 这条 user 行是用户的提问，而不是工具回包 / 本地命令回显 / CLI 注入的续接提示。
 *
 * 判定在 `transcriptRows.isPromptRow`：`usage.ts` 要用同一份规则，而它不能反向 import
 * 本文件（会成环）。别在本地另写一份。
 */
function isPromptLine(line: Raw): boolean {
  return isPromptRow(line);
}

/**
 * 把推导出来的回合用量贴回消息列表：只贴该回合**最后一条有正文的已完成回答**。
 *
 * **不能按 `ts` 精确匹配那条「回答」**（踩过）：`TranscriptTurn.ts` 是该回合**最后一条
 * `assistant` 行**的时刻，而那一行经常是 `tool_use`（这一轮以工具调用收尾、没有收束
 * 正文）。按「哪条 assistant 的 `ts` 等于它」去找时一条都命中不了，于是整轮的「本轮
 * tok」在刷新之后凭空消失——同一份对话，实时有、回放没有。
 *
 * 所以改成两步：先用 `ts` 精确定位本轮的**锚点条目**（可能是一张工具卡片），再从锚点
 * 往回找最后一条有正文的回答。
 *
 * **锚点必须精确命中，不要退化**：`turns` 是整份转录推出来的，而 `items` 只是分页窗口
 * （后端默认只回尾部 8 轮）。窗口外的轮在 `items` 里一条都没有；这时若"退一步取不晚于
 * 该时刻的最后一条"，会把窗口末尾那条归属于**更晚那一轮**的东西认成本轮的锚点，
 * 于是同一批用量被重复贴到好几条回答上（实测一份真实转录上冒出 6 条「本轮 37M」）。
 * 锚点不在窗口里就跳过这一轮——它压根没被回放出来。
 *
 * 逐轮从后往前处理、`bound` 一直往前收：同一轮不会被贴两次，也不会把用量越过上一轮
 * 的锚点贴到更早的回答上。
 *
 * **`running` 为真时最后一轮不贴**（会话此刻还在跑）：`turnsFromTranscript` 的
 * `closeTurn()` 在行扫完时**无条件**收尾，那个「轮」其实是**还没结束**的一段。
 * 贴上就是把「到目前为止的累计」当成轮末用量挂在当前那条过渡正文下面——回合进行中
 * 任何一次转录重读（`refreshHistoryAfterAttach` / resync / 插话之后的补读）都会盖出
 * 一次，用户看到的正是「对话还没结束就冒出了轮末用量与时间」（截图报过）。
 * 与 `lib/process.turnSpans` 同一条哲学：还在跑的轮，耗时与用量都没有意义。
 *
 * 判据只跳过**最后一条** turns：前面的轮后面已经开了新轮，必然结束。
 * 会话空闲 / 没有进程时照旧贴——历史对话（以及这一轮真正结束后）的那份必须留着，
 * 否则「刷新之后本轮 tok 消失」的老 bug 会回来。
 */
export function attachTurnUsage(items: Item[], turns: TranscriptTurn[], running = false): Item[] {
  if (turns.length === 0) return items;
  let out = items;
  let bound = items.length;
  // 还在跑：丢掉最后一条（未收尾的那一轮），其余照常。
  const last = running ? turns.length - 1 : turns.length;
  // `turnsFromTranscript` 本来就是按行序推的，这里只保证「晚的轮先贴」。
  for (let n = last - 1; n >= 0; n -= 1) {
    const turn = turns[n];
    if (bound <= 0) break;
    // ① 锚点：本轮最后一条条目。同一条消息的多个内容块共享时间戳，从后往前取到的
    //    就是最后那块。
    let anchor = -1;
    for (let i = bound - 1; i >= 0; i -= 1) {
      if (items[i].ts === turn.ts) {
        anchor = i;
        break;
      }
    }
    if (anchor < 0) continue;
    // ② 从锚点往回找**有正文**的回答。
    let target = -1;
    for (let i = anchor; i >= 0; i -= 1) {
      const it = items[i];
      if (it.kind !== "assistant" || it.streaming) continue;
      if (it.text.trim() === "" || it.apiError) continue;
      target = i;
      break;
    }
    if (target < 0) {
      bound = anchor;
      continue;
    }
    if (out === items) out = items.slice();
    out[target] = { ...(out[target] as Extract<Item, { kind: "assistant" }>), turn: turn.turn };
    bound = target;
  }
  return out;
}

/**
 * 交界处按内容去重的时间窗。
 *
 * 同一条消息在「CLI 写进转录」与「实时帧到达浏览器」之间只差几十毫秒，5 秒足够
 * 容下 NAS 上的抖动；而模型隔了一会儿又原样说了同一句话（「好的」）时，两边的
 * `ts` 差得远，不能被当成同一条吞掉。
 */
const REPLAY_ECHO_WINDOW_MS = 5000;

/**
 * 气泡正文里「用户真敲的那段」，去掉拼在后面的附件行。
 *
 * 两条路拼附件用的文案**不一样**：本机乐观气泡写的是真文件名（`附件：a.pdf`），
 * 转录回放里 document / 认不出的图片 block 不带文件名、只能拼成计数
 * （`附件：1 个图片/PDF`，见 `applyUser` 的 `attachmentEcho`）。所以交界处只能
 * 比提示词本身，不能照抄 `samePromptEcho` 的方向性前缀比对——那两条谁也不命中。
 *
 * 空正文的纯附件消息返回空串，调用方据此放弃比对（见 `sameReplayed` 的 user 分支）。
 */
function promptPart(text: string): string {
  const cut = text.search(/\n(附件：|File: )/);
  return (cut < 0 ? text : text.slice(0, cut)).trim();
}

/**
 * 转录尾部的这一条与本地新增的头部这一条，是不是同一段内容。
 *
 * 只认几种能**确定**是同一件事的情形（result / system / error 不参与，见下方的原因）：
 *   - `tool`：`tool_use_id` 是 CLI 给的，同一条调用只有一个 id；
 *   - `assistant` / `thinking`：正文逐字相同 + 时间接近（同一条消息的写盘时刻与
 *     到达时刻只差几十毫秒）；
 *   - `interrupt`：标记原文与原因逐字相同 + 时间接近；
 *   - `user`：提示词部分相同（`promptPart`）+ 时间接近。
 */
function sameReplayed(a: Item, b: Item): boolean {
  switch (a.kind) {
    case "tool":
      return b.kind === "tool" && a.toolUseId !== "" && a.toolUseId === b.toolUseId;
    case "assistant":
    case "thinking":
      // 正文为空的不比：那种条目没有可辨识的内容，比下去只会吞掉真正的新消息。
      return (
        b.kind === a.kind &&
        a.text.trim() !== "" &&
        a.text === b.text &&
        Math.abs(a.ts - b.ts) <= REPLAY_ECHO_WINDOW_MS
      );
    case "interrupt":
      /**
       * 中断标记也要比。
       *
       * 它是 CLI 写在**转录里**的一行，而实时帧同时到达浏览器，本地已经落了一条；
       * 两者的 `ts` 只差几十毫秒，而交界处的判据是「`ts` 晚于转录最后一条」——
       * 本地那条恰好更晚（转录里是写盘时刻、本地是到达时刻），于是它在合并时被
       * 当成「转录之后的新条目」接上去，界面上就是**两条「已中断」**。
       *
       * 实测触发路径（用户截图报的）：中断一轮 → 重启进程（换档位 / 回收 / 手动
       * 重开）→ 重连时的 `session.resync` 整份重放转录，而转录末尾正是这条标记。
       *
       * 按「标记原文 + 原因 + 时间接近」判：两次**真的**中断（连按 Esc）在
       * `applyUser` 那边就已经折成一条，且时间差不会落在 5 秒窗里。三种
       * `reason`（user / session / agent）都参与比较——同一段标记才可能重复。
       */
      return (
        b.kind === "interrupt" &&
        a.reason === b.reason &&
        a.marker === b.marker &&
        Math.abs(a.ts - b.ts) <= REPLAY_ECHO_WINDOW_MS
      );
    case "user":
      /**
       * **用户气泡也要比**（2026-12 修正，用户报「发消息显示两遍、刷新后正常」）。
       *
       * 原来这里一律返回 false，理由是「本机的乐观气泡不能在这里被吞，`applyCLI`
       * 的 `echoAlreadyShown` 管它」。**那个前提在转录重读路径上不成立**：
       * `applyCLI` 的回显去重在回放时是**有意关掉**的（`opts.replay`，见 user.ts
       * 开头），否则用户真的重复发送的同一句话会被吞。于是这条路上 user 气泡
       * 两边都没人挡：
       *
       *   1. 本机乐观插入（或 `prompt.echo` 广播）先落了气泡，`ts` = 到达时刻；
       *   2. 紧接着一次转录重读（首次连上时 `refreshHistoryAfterAttach`，或换
       *      epoch 的 `replayTranscript`）抓到的快照**末尾正好是那条 user 行**、
       *      后面还没有任何输出（CLI 接受消息后先写行、过一会儿才吐第一帧）；
       *   3. 交界判据是「本地 `ts` 晚于转录最后一条」——气泡更晚，被当成新条目
       *      接上去，而转录里那条原样留着：**同一条消息显示两遍**。
       *
       * 转录里已经有这一行，就说明 CLI 确实收到了这条消息；本地那份是重复。
       * 时间窗挡住「隔了几秒重发同一句话」——那是用户真的又说了一遍，必须两条
       * （与实时路径 `echoAlreadyShown` 同一条哲学）。
       *
       * **只比提示词部分，不比附件行**：同一条带附件的消息两边拼出来的附件文案
       * 本来就不一样——本机是 `附件：a.pdf`（真文件名），转录里 document block 不带
       * 文件名、只能拼出 `附件：1 个图片/PDF`（见 `applyUser` 的 `attachmentEcho`）。
       * 照抄 `samePromptEcho` 的方向性前缀比对（「短的是长的前缀」）在这两条上
       * 谁也不命中，等于没修。图片消息两边正文都可能是空串，靠「都有图」认。
       *
       * **纯附件、正文为空的那种不猜**（两边附件行文案必然不同，又没有任何正文
       * 可以确认身份）：宁可留两条，也不静默吞掉一条（同 `right-sidebar` 那条
       * 「宁可重复也不要静默丢一行」）。这是有意的取舍，不是漏了。
       */
      if (b.kind !== "user") return false;
      // 转录行 uuid 对得上就是同一条（`prompt.echo` 的气泡与转录行共用这个 uuid，
      // 不受两边附件文案/图片外置形态或到达延迟影响）。
      if (a.rowKey && b.rowKey && a.rowKey === b.rowKey) return true;
      if (Math.abs(a.ts - b.ts) > REPLAY_ECHO_WINDOW_MS) return false;
      if ((a.images?.length ?? 0) > 0 || (b.images?.length ?? 0) > 0) {
        return (a.images?.length ?? 0) > 0 && (b.images?.length ?? 0) > 0;
      }
      const prompt = promptPart(a.text);
      return prompt !== "" && prompt === promptPart(b.text);
    default:
      // result / system / error：转录里压根没有 result 行，其余几条重复出现都是
      // 合理内容，按内容比只会误删。
      return false;
  }
}

/**
 * 丢掉「实时帧已经落过、转录里也有」的那几条。
 *
 * 打开一条正在跑的对话时，回放读的是磁盘快照，而快照读完之后、读之前到达的实时帧
 * 会先落进 `items`：同一条助手消息/同一张工具卡片于是两边各有一份。原本只按 `ts`
 * 切（`ts` 晚于转录最后一条就接在后面），而实时帧的 `ts` 是**到达时刻**、永远晚于
 * 转录里的写盘时刻——它一定会被当成「转录取到之后的新条目」接上去，界面上就是
 * 同一段回答出现两遍。
 *
 * 从交界处**逆序**对齐：转录的最后一条对本地新增的第一条、依次往前比。命中几条
 * 丢几条，遇到第一处不同就停——本地新增里真正的新内容因此不会被牵连。
 */
function dropReplayedEcho(history: Item[], tail: Item[]): Item[] {
  let n = 0;
  while (n < tail.length && n < history.length && sameReplayed(tail[n], history[history.length - 1 - n])) {
    n += 1;
  }
  return n === 0 ? tail : tail.slice(n);
}

/**
 * 把「整份转录回放」的结果与本地已有的消息流合并。
 *
 * 用在重连补不齐（`session.resync`）的时候：断开期间产生的事件要么已从后端缓冲里
 * 淘汰、要么后端进程重启过，本地那份消息流中间缺了一段，只能整份重放转录。
 * 但**不能直接拿转录覆盖本地**：
 *   - 本地可能有转录里还没有的条目（刚发的提示词、断线期间本地插的错误提示）；
 *   - 断线时正在流的增量气泡也没进转录（转录里是完整版本，位置相同但 ts 不同）。
 *
 * 合并规则：**以转录那份为主**（它完整、有序、带真实时间戳），只把本地 ts 晚于
 * 转录最后一条的条目接在后面。这条界线天然把「转录已经收录的乐观条目」和「断线
 * 时的半截流式气泡」都排除掉——它们的 ts 都早于转录的最后一条。
 *
 * 交界处还要再比一次内容（`dropReplayedEcho`）：接线两侧很可能是同一条消息的两份
 * （实时帧先落了地，转录随后才被读到），光比 `ts` 挡不住。
 *
 * `settle` 为真时顺手收掉本地残留的流式光标：整份重建意味着那一轮早就结束了
 * （它的 result 在断线期间就产生过、转录里也有完整回答），光标不该继续闪。
 */
export function mergeReplayed(history: Item[], local: Item[], settle = false): Item[] {
  if (history.length === 0) return settle ? settleStreaming(local) : local;
  if (local.length === 0) return history;
  const base = settle ? settleStreaming(local) : local;
  const cut = history[history.length - 1].ts;
  const tail = dropReplayedEcho(history, base.filter((it) => it.ts > cut));
  if (tail.length === 0) return history;
  // 两边的 seq 都是从 0 起算的独立计数：接上去之前要重排，否则轮次刻度的
  // seq 会出现重复值（`lib/turns.ts` 拿它当稳定标识）。起点取转录里的最大 seq + 1。
  let seq = history.reduce((max, it) => Math.max(max, it.seq ?? 0), 0) + 1;
  return [...history, ...tail.map((it) => ({ ...it, seq: seq++ }))];
}

/** 在列表开头插一条系统提示（例如「更早的消息已省略」）。 */
export function prependSystem(items: Item[], text: string): Item[] {
  const ts = items[0]?.ts ?? Date.now();
  return [
    { id: nextId(), seq: (items[0]?.seq ?? 0) - 1, ts, kind: "system", text },
    ...items,
  ];
}

/** 本地插入一条错误提示。 */
export function appendError(items: Item[], text: string): Item[] {
  return [...items, { id: nextId(), seq: seqOf(items), ts: Date.now(), kind: "error", text }];
}
