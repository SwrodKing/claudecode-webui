// `assistant` 帧 → 思考块 + 正文 + 工具卡片。
//
// `applyAssistant` 是「替换而非追加」这条约定的落点：它摘掉流式气泡，再按内容块
// 顺序重建，thinking 排在正文之前。

import type { Item } from "../model";

import type { UsageSnapshot } from "../usage";

import { type Raw, asRecord, nextId, seqOf } from "./raw";

import { takeStreamingThoughts } from "./stream";

import { isTaskCall } from "./task";

import { isLocalCommandEcho } from "../transcriptRows";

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
  // 上游消息 id：精简版 CLI 会对同一条消息连发多个累积快照的 assistant 帧
  // （同 id、正文逐次增长）。带上下文里，同 id 的后续快照应「替换」而非「追加」，
  // 否则一句话显示好几遍（实测：你好 / 你好！ / 你好！有什么… 三条）。
  const apiMessageId = typeof message?.id === "string" && message.id !== "" ? message.id : "";
  // 上游报错时 CLI 用一条 assistant 消息包装错误文本（`API Error: …`）。它不是模型的
  // 回答，result 里还会再给同一段原因——带上标记，result 那边据此不重复。
  // 线上字段只见 camelCase（2.1.327），snake_case 一并认，省得版本换写法时静默失效。
  const apiError = m.isApiErrorMessage === true || m.is_api_error_message === true;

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
      // 同一条消息（apiMessageId 相同）的累积快照：正文是它的超集/新版，就地替换
      // 已落地的那条，而不是再追加一条。没有 apiMessageId 的普通消息保持原行为。
      if (apiMessageId) {
        const idx = out.findIndex((it) => it.kind === "assistant" && it.apiMessageId === apiMessageId);
        if (idx >= 0) {
          // 只替换文本（同一消息的多 text 块按「首次出现位置」更新，第二块起追加见下）。
          if (prevKind === "text" && prevText === text) continue;
          prevKind = "text";
          prevText = text;
          textCount += 1;
          out[idx] = { ...out[idx], text, ts: at } as (typeof out)[number];
          continue;
        }
      }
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
          ...(apiMessageId ? { apiMessageId } : {}),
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
        // 「任务」算，`currentTurnSettled` 就永远等不到它收尾。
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
  return out;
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
 */
export function stampTurnUsage(items: Item[], turn: { durationMs?: number; usage?: UsageSnapshot }): Item[] {
  if (turn.durationMs === undefined && turn.usage === undefined) return items;
  let start = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    // 插话不切轮（与 `lib/process.turnSpans` 同一套锚点）：按它取起点会漏掉插话之前
    // 那几条回答，而它们同属这一回合。
    const it = items[i];
    if (it.kind === "user" && !it.interjected) {
      start = i + 1;
      break;
    }
  }
  for (let i = items.length - 1; i >= start; i -= 1) {
    const it = items[i];
    if (it.kind !== "assistant" || it.streaming) continue;
    const next = items.slice();
    next[i] = { ...it, turn };
    return next;
  }
  return items;
}
