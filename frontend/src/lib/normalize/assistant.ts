// `assistant` 帧 → 思考块 + 正文 + 工具卡片。
//
// `applyAssistant` 是「替换而非追加」这条约定的落点：它摘掉流式气泡，再按内容块
// 顺序重建，thinking 排在正文之前。

import type { Item } from "../model";

import type { UsageSnapshot } from "../usage";

import { lastTurnStart, handoffResult } from "../turnBounds";

import { type Raw, asRecord, nextId, seqOf } from "./raw";

import { takeStreamingThoughts } from "./stream";

import { isTaskCall } from "./task";

import { isLocalCommandEcho } from "../transcriptRows";

/**
 * CLI 那句「没有需要回答的东西」的合成回答（`model: "<synthetic>"` +
 * `No response requested.`）。
 *
 * 只认**整条消息就是这一句**、且模型名确实是 `<synthetic>`：真正的回答里
 * 恰好是这句话时照常显示（用户问「你刚才说的是什么」就可能这样）。
 *
 * 后端 `history` 里有一份镜像（列表里的消息数与侧栏悬浮预览也跳过它），两边都要改。
 */
export function isSyntheticEmptyReply(model: string, blocks: readonly unknown[]): boolean {
  if (model !== "<synthetic>") return false;
  const texts: string[] = [];
  for (const b of blocks) {
    const block = asRecord(b);
    if (!block) return false;
    // 只允许纯正文块：带 thinking / tool_use 的合成行不是这一种，别误伤。
    if (block.type !== "text") return false;
    texts.push(typeof block.text === "string" ? block.text.trim() : "");
  }
  return texts.length === 1 && texts[0] === "No response requested.";
}

/**
 * applyCLI 的调用方式选项。
 *
 * `replay` 表示「这是磁盘上的转录回放」，而不是实时流：**回显去重必须关掉**。
 * 那套去重（`echoAlreadyShown`）存在的理由是「本地已经乐观插过一条气泡，CLI 又把
 * 同一句回显了一遍」——只有实时路径有本地气泡。转录里的每一条 user 行都是真的发过的，
 * 而且转录**没有 `result` 行**（claude 只把 result 写 stdout），按 result 划的轮边界
 * 永远触发不到，于是「上一轮说过同样一句话」会被整段历史比对吞掉（实测一份真实转录里
 * `提交修改` 发了 4 次，回放后只剩 1 条）。
 */
export interface ApplyOptions {
  replay?: boolean;
  /**
   * 允许 sidechain 行（`isSidechain: true`）。
   *
   * 只给**子代理自己的转录**用：那份文件里的每一行都是 sidechain，主消息流才要丢掉它们。
   * 少了这个开关，「查看子代理对话」重启后会读到一份空转录（界面显示「子代理还没有输出」）。
   */
  sidechain?: boolean;
  /**
   * 这一行是**插话**（`priority=now`），不是新一轮的开始。
   *
   * 实时路径靠 `prompt.echo` 的 `interjected` 拿到它；转录回放里没有这个字段，
   * 由 `interjectedPromptRows` 先扫一遍标出来再逐行传进来（见该函数的注释）。
   * 转录回放**必须**带上它，否则重进前端时插话会把整轮劈成两段。
   */
  interjected?: boolean;
  /**
   * 这一行是转录的**第几行**（0 基，物理行号，含被过滤的行）。
   *
   * 只有转录回放传；实时帧不传（那时还没落盘），回合结束后由 `locateRows` 按
   * `rowKey` 补上。
   */
  row?: number;
}

export function applyAssistant(items: Item[], m: Raw, at: number): Item[] {
  const message = asRecord(m.message);
  const content = message?.content;
  const blocks = Array.isArray(content) ? content : [];
  // **本地命令的回执**：CLI 把 `/goal`、`/model` 这类命令的结果包成一条
  // `assistant` 帧发上来，`model` 是 `"<synthetic>"`、另带 `local_command_source`
  // （正文本体，形如 `<local-command-stdout>Goal set: …</local-command-stdout>`）。
  // 实测 2.1.337：`/goal` 的这条在实时流里有、转录里没有（转录写成
  // `system/local_command`，那条被 `applySystem` 当回显丢掉）。
  //
  // 不挡的话界面上会多出一条模型"说的" `Goal set: 找1篇新闻`——它不是模型的话，
  // 而且**刷新后消失**（用户实测截图报的就是这个）。
  //
  // 与 `applyUser` 里对 `<command-name>` 包装的处理配套：那里把用户的 `/goal <条件>`
  // 还原成气泡，这里把 CLI 的回执丢掉。条件原文在气泡里，两处不会各说各话。
  const lcs = typeof m.local_command_source === "string" ? m.local_command_source : "";
  if (lcs !== "" && isLocalCommandEcho(lcs)) return items;
  // 这条消息是哪次请求的产物：轨迹面板按它标泳道（同一轮里换过模型时两条清晰可辨）。
  // 不走流式增量那条路——`content_block_delta` 里没有模型名，只能等完整消息。
  const model = typeof message?.model === "string" ? message.model : "";
  // 上游报错时 CLI 用一条 assistant 消息包装错误文本（`API Error: …`）。它不是模型的
  // 回答，result 里还会再给同一段原因——带上标记，result 那边据此不重复。
  // 线上字段只见 camelCase（2.1.327），snake_case 一并认，省得版本换写法时静默失效。
  const apiError = m.isApiErrorMessage === true || m.is_api_error_message === true;
  // **「没有需要回答的东西」那条合成 assistant 行要丢掉**。
  //
  // 场景（实测 2.1.346）：用户中断一轮 → 进程被重启（换档位 / 回收 / 手动重开）→
  // 再发一条消息。CLI 在 resume 之后、回答之前往转录里写一条
  // `model: "<synthetic>"` + 正文 `No response requested.` 的 assistant 行
  // （usage 全 0、`madeBy: "other"`），它在磁盘上排在「已中断」标记与新提问之间。
  //
  // 这一行**从不下发到实时流**（同一份转录实测：stdout 里一条都没有），所以症状是
  // 「刷新之后界面上多出一句 No response requested.」——正是用户报的那条。
  // 它也不是模型说的话：那句「已中断」已经把同一件事说清楚了，再挂一条英文句子
  // 只会让人以为是模型回的。
  //
  // 判据必须带 `model === "<synthetic>"`：真正的回答里恰好是这句话时（用户问
  // 「你说的是什么」之类）照常显示。**`apiError` 那类同样带 synthetic 的行不能碰**，
  // 它们是要显示的失败原因。
  if (!apiError && isSyntheticEmptyReply(model, blocks)) return items;

  // 先把悬着的流式气泡摘掉：完整消息里带着全部内容块，按块顺序重建才能保住 CLI 的
  // 真实顺序（thinking → text → tool_use）。留着它会把正文永远排在思考之前。
  // 摘掉**所有**流式气泡，而不只是最后一个：增量与完整消息之间可能插进别的条目
  // （system 输出、task_started 占位卡、后端 error），那时气泡已不在末尾。
  // 只认末尾会让它留在原位且 streaming 永远为 true（光标常驻），完整消息再追加
  // 一份正文 —— 同一段话显示两遍。
  let out: Item[] = [];
  let leftover = "";
  let insertAt = -1;
  for (const it of items) {
    if (it.kind === "assistant" && it.streaming) {
      if (insertAt < 0) insertAt = out.length;
      leftover += it.text;
      continue;
    }
    out.push(it);
  }
  // 流式气泡原来的位置：只有增量、没有正文块时要把字补回这里，别挪到工具卡片后面。
  if (insertAt < 0) insertAt = out.length;

  // 思考的流式气泡同样要先摘掉：完整消息里带着完整 thinking 块，留着会显示两遍。
  // 它和正文的流式气泡是两种块，各自记录自己的残留文字与插入位置。
  const thought = takeStreamingThoughts(out);
  out = thought.rest;
  let thoughtInsertAt = thought.at;
  if (thoughtInsertAt < 0) thoughtInsertAt = out.length;
  let thoughtCount = 0;

  let textCount = 0;
  // 上游中继（Anthropic 兼容代理）会把同一条消息的内容块重放多份：实测一次 /doctor
  // 回复里 thinking 与 text 各被复制了三份，界面与导出就变成「同一段回答三遍」。
  // tool_use 早就按 id 去重了，正文/思考没有 id，只能按「紧邻且逐字相同」判重。
  // 中间隔着别的块（tool_use、内容不同的正文）就不算重复，避免把模型真的重复
  // 说的两句话吞掉。
  let prevKind = "";
  let prevText = "";
  for (const b of blocks) {
    const block = asRecord(b);
    if (!block) continue;
    if (block.type === "text") {
      const text = typeof block.text === "string" ? block.text : "";
      if (!text) continue;
      if (prevKind === "text" && prevText === text) continue;
      prevKind = "text";
      prevText = text;
      textCount += 1;
      // 一条消息可能有多个 text 块（正文 → tool_use → 正文）：全部保留，各自成段。
      out = [
        ...out,
        {
          id: nextId(),
          seq: seqOf(out),
          ts: at,
          kind: "assistant",
          text,
          streaming: false,
          ...(apiError ? { apiError } : {}),
          ...(model ? { model } : {}),
        },
      ];
    } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
      // 只认**非空白**内容：上游在工具调用之间常发一个 `" "`（实测一次会话里 57 条），
      // 渲染出来就是一行「思考过程 · 1 字」，点开是个空格——既没信息也点不动。
      if (prevKind === "thinking" && prevText === block.thinking) continue;
      prevKind = "thinking";
      prevText = block.thinking;
      thoughtCount += 1;
      out = [
        ...out,
        {
          id: nextId(),
          seq: seqOf(out),
          ts: at,
          kind: "thinking",
          text: block.thinking,
          ...(model ? { model } : {}),
        },
      ];
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      prevKind = "tool";
      prevText = "";
      const toolUseId = typeof block.id === "string" ? block.id : "";
      // 防御性去重：同一 tool_use_id 若重复到达（重连回放、CLI 重试），
      // 不应生成两张卡片——否则 tool_result 会被回填到两张卡上。
      if (toolUseId && out.some((it) => it.kind === "tool" && it.toolUseId === toolUseId)) {
        // 任务事件可能先造了占位卡（后台子代理）：把真正的入参并进去，别丢 model/isolation。
        // `task` 也要跟着重算：占位卡只知道「有个任务」，真正的入参到了才知道
        // 它是不是后台命令（`run_in_background`）——漏了这一步，卡片会一直按
        // 「任务」算，`turnSettledByResult` 就永远等不到它收尾。
        out = out.map((it) =>
          it.kind === "tool" && it.toolUseId === toolUseId
            ? {
                ...it,
                name: block.name as string,
                input: block.input,
                task: isTaskCall(block.name as string, block.input),
                placeholder: false,
              }
            : it,
        );
        continue;
      }
      out = [
        ...out,
        {
          id: nextId(),
          seq: seqOf(out),
          ts: at,
          kind: "tool",
          toolUseId,
          name: block.name,
          input: block.input,
          // 建卡片时就定下「这是不是任务」：之后判收尾、判角色都读这一个字段，
          // 不用再回头翻入参（入参在 applyTaskEvent 里拿不到）。
          task: isTaskCall(block.name as string, block.input),
        },
      ];
    }
  }

  // 只收到流式增量、没有正文块（例如被中断的回合）：把已收到的字补回原位置，别丢。
  if (textCount === 0 && leftover) {
    out = [
      ...out.slice(0, insertAt),
      {
        id: nextId(),
        seq: seqOf(out),
        ts: at,
        kind: "assistant",
        text: leftover,
        streaming: false,
        ...(apiError ? { apiError } : {}),
        ...(model ? { model } : {}),
      },
      ...out.slice(insertAt),
    ];
  }
  // 思考同理：只有 thinking_delta、完整消息里却没有 thinking 块时，把已收到的补回去。
  // 补回去之前**也要过空白判断**：上游只发过一个 `" "` 的话，这里补出来的就是一行
  // 「思考过程 · 0 字」（上面开气泡那条已经挡了一层，但气泡可能更早就开出来过）。
  if (thoughtCount === 0 && thought.leftover.trim()) {
    out = [
      ...out.slice(0, thoughtInsertAt),
      {
        id: nextId(),
        seq: seqOf(out),
        ts: at,
        kind: "thinking",
        text: thought.leftover,
        streaming: false,
        ...(model ? { model } : {}),
      },
      ...out.slice(thoughtInsertAt),
    ];
  }
  // **新正文一落地就把用量挪到它身上**（见 `carryTurnUsage`）：`result` 到达时贴的那条
  // 可能随后变成过渡正文，徽标不能留在那儿。
  return carryTurnUsage(out);
}

/**
 * 把本回合的用量回填到该回合最后一条回答上。
 *
 * 为什么挂在回答上而不是只在 result 条里：「本轮花了多少」是看答案时的自然问题，
 * 答案那一行（复制按钮旁）就是最顺手的位置；result 条只在末尾，翻上去就看不见了。
 * 只认**最后一条已完成的 assistant**：中间的过渡正文（后面还跟着工具调用）不挂，
 * 免得同一个回合到处是重复的耗时。
 *
 * 只在「最后一条用户消息之后」找：纯工具回合（只有工具调用、没有正文）从列表末尾
 * 一路往前扫，会把**上一回合**的答案挂上这一回合的耗时。
 *
 * 起点走 `lib/turnBounds.lastTurnStart`（与 `turnSettledByResult`、`turnSpans`
 * 同一份锚点），上面那句仍然成立：纯工具回合在本轮里找不到回答，就一条都不贴。
 *
 * **`handoff` 为真时什么都不贴**（`applyResult` 传进来）：交棒 result 只给「被打断的
 * 那半截」作个了结，不是这一轮跑完了——那时最后一条回答要么是被打断了的那段正文、
 * 要么是插话之前那半截的结论，两者都不是「本轮的答案」。贴上去的症状是「插话之后
 * 冒出轮末用量与时间」（截图报过）：那行小字挂在一条中途的过渡正文下面，而这一轮
 * 明明还在跑。
 *
 * **它跟「前台工具还挂着」无关**：用户按停止中断时那条 `tool_use` 的 `tool_result`
 * 永远不会来，那一轮确实结束了，量该报（`turnSettledByResult` 在那里会判 false，
 * 但那是给 `task_notification` 用的口径，别拿它来挡用量）。
 *
 * 交棒那份用量并不丢：它挂在 `ResultItem.usage` 上，底栏的会话累计与会话结束后的
 * 持久化都读它（见 `lib/usage` 与 `ChatPane` 的 `lastResultUsage`）。
 *
 * **同一个回合里可能来两条 result**（插话没赶上当前回合时，CLI 先把这一轮收尾、再开
 * 一段跑插话，而插话不是轮头——`turnSpans` 把它们算成同一轮）。那时第二次贴要**并进
 * 已有那份**而不是换一条回答重贴：`turnSpans` 的「已完成，用时」报的是各条
 * `result.duration_ms` 之**和**，回答下面却写着两行各自的分段数（实测一段 150 秒的
 * 轮里，两行分别写 60 秒与 90 秒），读起来像两个互不相干的回合。
 */
export function stampTurnUsage(
  items: Item[],
  turn: { durationMs?: number; usage?: UsageSnapshot },
  opts: { handoff?: boolean } = {},
): Item[] {
  if (turn.durationMs === undefined && turn.usage === undefined) return items;
  // 交棒：这一轮没结束，一条都不贴。
  if (opts.handoff) return items;
  const start = lastTurnStart(items);
  // 先定位要贴的那条（本轮最后一条已完成的回答）。找不到就原样返回：这一轮只有
  // 工具调用、没有正文，**不能**顺手把已有那份摘掉（那样量就整条消失了）。
  let target = -1;
  for (let i = items.length - 1; i >= start; i -= 1) {
    const it = items[i];
    if (it.kind === "assistant" && !it.streaming) {
      target = i;
      break;
    }
  }
  if (target < 0) return items;
  // 这一轮里已经贴过的那份（上一条 result 留下的）：并进它，再从原处摘掉，
  // 保证「一轮只挂一行」。
  const merged: { durationMs?: number; usage?: UsageSnapshot } = { ...turn };
  const out = items.slice();
  for (let i = start; i < items.length; i += 1) {
    const it = items[i];
    if (it.kind !== "assistant" || it.turn === undefined) continue;
    merged.durationMs = sumDuration(merged.durationMs, it.turn.durationMs);
    merged.usage = sumUsage(it.turn.usage, merged.usage);
    if (i !== target) out[i] = { ...it, turn: undefined };
  }
  out[target] = { ...(out[target] as Extract<Item, { kind: "assistant" }>), turn: merged };
  return out;
}

/** 两条 result 的耗时之和（缺一边就取另一边）。 */
function sumDuration(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

/**
 * 两份回合用量并成一份。
 *
 * **累加的是「消耗」**（`turnInputTokens` / `outputTokens` / `apiMs` / `turnGen*`）：
 * `turnSpans` 报的整轮耗时与「本轮 tok」是各条 result 之和。
 * **覆盖的是「快照」**（上下文占用 / 命中率 / 窗口）：那些描述的是**最近一次请求**，
 * 相加没有意义——并进旧值会让底栏出现超出窗口的占用。
 */
function sumUsage(a: UsageSnapshot | undefined, b: UsageSnapshot | undefined): UsageSnapshot | undefined {
  if (!a) return b;
  if (!b) return a;
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return {
    ...a,
    ...b,
    // 快照类字段取**新的那份**（`b` 在上面已经覆盖过一遍，这里只是把两种来源分开写清）。
    contextTokens: b.contextTokens || a.contextTokens,
    contextWindow: b.contextWindow ?? a.contextWindow,
    cacheHitRate: b.cacheHitRate ?? a.cacheHitRate,
    turnInputTokens: sum(a.turnInputTokens, b.turnInputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    apiMs: sum(a.apiMs, b.apiMs),
    turnGenMs: sum(a.turnGenMs, b.turnGenMs),
    turnGenTokens: sum(a.turnGenTokens, b.turnGenTokens),
  };
}

/**
 * 把「本轮用量」从一条回答**搬到这一轮最后一条有正文的回答**上。
 *
 * 为什么必须搬：`stampTurnUsage` 是在 `result` 到达那一刻贴的，而**那一刻的最后一条
 * 回答不一定就是结论**。CLI 会在同一轮里多次收尾（插话落在工具之间、后台任务收尾后
 * 接着跑），result 之后这一轮还在吐正文——于是当初贴的那条从「结论」变成了「过渡正文」，
 * 而后面真正的结论没有徽标：用户看到的就是「轮末的用量和时间渲染在最新一条过渡正文下」
 * （截图报过），而且越往后越偏。
 *
 * 判据与 `hiddenReplyIds` / `replyCopy` 完全一致：**最后一条有正文、非 apiError 的
 * assistant**。只做「搬」不做「算」：没有可搬的就不动（纯工具回合、这一轮还没吐正文），
 * 也不改变总量——总量仍由 `stampTurnUsage` 负责累加。
 *
 * **在归一化里跑，不在渲染层跑**。两处入口：`applyResult`（贴完立刻摆正）与
 * `applyAssistant` 的返回处（新正文一落地就搬）。只搬渲染层是不够的——消息流本身要
 * 自洽，回放 / `mergeReplayed` / 分叉导出才不会带着一条「位置错的徽标」四处流动。
 *
 * 正因为 `applyAssistant` **每一帧流式增量之后都会进来一次**，它必须**幂等、且只在
 * 真的需要时造新数组**：已经在对的位置就原样返回，否则流式期间每一帧都会重建消息流，
 * 把 `MessageRow` 的 memo 全废掉。
 *
 * **最后一条 result 是交棒时，一帧都不搬**。
 *
 * 这一轮里可能有多条 result，两种含义完全不同：
 *   - **中途收尾**（后台任务唤醒、插话被吸收在工具之间）：CLI 在这一段里接着跑，
 *     徽标本来就该跟着走到这一轮真正的结论上——不搬的话它停在一条过渡正文下面，
 *     正是 `carryTurnUsage` 当初要修的那个 bug；
 *   - **交棒**（`handoffResult`：插话没赶上当前回合，CLI 先把这一段收尾、几十毫秒后
 *     另开一段跑插话）：那之后吐的正文属于**新的一段**，是「接下来干什么」的开场白。
 *     把上一段的徽标搬过去，就是「轮末用量跟着最新的过渡正文走」，而这一整轮明明
 *     还在跑——用户截图报的正是这个（插话、以及模型提问答完之后接着跑，都会触发）。
 *     交棒那一段的用量本来就**不贴**（`applyResult` 传 `handoff`），所以这里也没有
 *     东西可搬；原地返回既保住了「不再往下搬」，也不会把已有的那份摘掉。
 *
 * 判据复用 `lib/turnBounds.handoffResult`（与本轮收尾、灰条、收起行共用同一份），
 * 别在这里另写一条。
 */
export function carryTurnUsage(items: Item[]): Item[] {
  const start = lastTurnStart(items);
  // 这一轮最后一条 result：**交棒**时什么都不搬（见上面的注释）。
  for (let i = items.length - 1; i >= start; i -= 1) {
    if (items[i].kind !== "result") continue;
    if (handoffResult(items, i)) return items;
    break;
  }
  // 这一轮最后一条有正文的回答（与 `hiddenReplyIds` 同口径）。
  let target = -1;
  for (let i = items.length - 1; i >= start; i -= 1) {
    const it = items[i];
    if (it.kind !== "assistant" || it.streaming || it.apiError || it.text.trim() === "") continue;
    target = i;
    break;
  }
  // 这一轮里带了用量、但不在 `target` 上的回答（通常只有一条）。
  let source = -1;
  for (let i = start; i < items.length; i += 1) {
    const it = items[i];
    if (it.kind === "assistant" && it.turn !== undefined && i !== target) {
      source = i;
      break;
    }
  }
  if (source < 0 || target < 0) return items;
  const out = items.slice();
  const moved = (items[source] as Extract<Item, { kind: "assistant" }>).turn;
  out[source] = { ...(items[source] as Extract<Item, { kind: "assistant" }>), turn: undefined };
  const tail = out[target] as Extract<Item, { kind: "assistant" }>;
  // 目标上已经有那份（两条 result 累加出来的）时**并进去**，不能覆盖掉。
  out[target] = {
    ...tail,
    turn:
      tail.turn === undefined
        ? moved
        : {
            durationMs: sumDuration(tail.turn.durationMs, moved?.durationMs),
            usage: sumUsage(tail.turn.usage, moved?.usage),
          },
  };
  return out;
}
