// 前端渲染用的归一化消息模型。
//
// CLI 的原始消息（assistant/user/system/result/stream_event）不直接进渲染层：
// 先经 lib/normalize 归一成这里的 Item，组件只认 Item。
// 这样做的好处是工具卡片、流式去重、tool_use↔tool_result 配对都收敛在纯函数里，可单测。
import type { UsageSnapshot } from "./usage";
import { tr, type Locale } from "./i18n";

export interface BaseItem {
  id: string;
  /** 会话内事件顺序号，用于稳定排序。 */
  seq: number;
  ts: number;
  /**
   * 这一条对应的转录行身份（CLI 写在每行 `uuid` 字段里的值）。
   *
   * 实时帧与转录回放里是**同一个值**（实测 2.1.336：同一条消息两边 uuid 一致），
   * 所以它是「这条内容在磁盘上是哪一行」的稳定标识。`id`（前端自增）与 `seq`
   * （合并时重排）都做不到这一点。
   *
   * 用途：回合结束后把实时条目的行号补齐——服务端现在拿得到（`at_seq` 只能走行号），
   * 而实时跑出来的条目一开始没有行号，不补的话「从这条回复分叉」按钮要等刷新才出现。
   */
  rowKey?: string;
  /**
   * 这条内容来自转录的**第几行**（0 基，物理行号，含被过滤的行）。
   *
   * 转录回放时由后端直接给（`TranscriptPayload.rows`）；实时条目在回合结束后由
   * `/api/history/locate` 按 `rowKey` 补上。
   */
  row?: number;
}

/** 用户气泡里的图片附件（粘贴/选中的截图，或转录回放里的 image block）。 */
export interface UserImage {
  name: string;
  mediaType: string;
  /** 纯 base64（不含 data URL 前缀）；渲染时按 mediaType 拼成 data URL。 */
  data: string;
  /**
   * 外置图片的内容地址（64 位 sha256）。
   *
   * 转录回放时后端会把 `source.data` 清空、补上这个字段（见 backend
   * `history/images.go`）：图片字节落在会话旁路目录里，`<img>` 走
   * `/api/history/image` 取，浏览器按内容地址长期缓存。
   *
   * **有它时 `data` 是空串**，渲染必须优先用它——否则用户发过的截图会显示成一张
   * 破图。本地刚发的消息（还没回放）仍然只有 `data`。
   */
  ref?: string;
}

export interface UserItem extends BaseItem {
  kind: "user";
  text: string;
  /**
   * 随消息发出的图片：在气泡里直接显示并可点开预览。
   *
   * 只放图片（PDF / 文本文件仍然以「附件：名字」的正文出现）——图片本身是内容，
   * 一行文件名看不出用户发了什么。
   */
  images?: UserImage[];
  /**
   * 这条是**插话**（`priority=now`），不是新的一轮。
   *
   * 插话是「往正在跑的这一轮里补一句」，CLI 会把它并入当前回合（挪走能后台化的工具）
   * 或者中断本轮重开。**它不能切开轮**：按用户消息切轮的话，一句话就会把这一轮的思考
   * 与工具调用劈成两半——前半截被当成「已完成」收起来、后半截被当成新一轮重新铺开，
   * 界面上就是「插了一句，前面的过程突然折起来了」。
   */
  interjected?: boolean;
  /**
   * 这条气泡来自后端广播的 `prompt.echo`（别的设备/标签发的）。
   *
   * 去重要靠它区分「本机乐观插入的那条」与「广播补进来的那条」：只按文本比对的话，
   * 同一个设备连着发两次「继续」，第二条广播会命中第一条气泡被吞掉——另一台设备上
   * 就少了一条。本机插入的那条没有这个标记，命中即说明「这条正是我发的」。
   */
  echoed?: boolean;
  /**
   * 这条气泡是**本机乐观插入**的（不是转录回放、也不是 CLI 回显）。
   *
   * `prompt.echo` 的去重**只认这种**：回放出来的历史气泡同样没有 `echoed` 标记，
   * 它们不能当候选。症状（用户报的）：刷新回放过历史之后，IM 里再发一条同样
   * 文本或同样附件名的消息（QQ 表情包的占位文本 `<faceType=6,…>` 每条都一样、
   * 同一个文件连发两次也是）被历史里那条当成「本机刚发的」直接吞掉——正在开着
   * 这条对话的设备上看不到新气泡，刷新之后（转录里有了）才出现。
   *
   * 插话广播的去重也必须只认它：插话虽然发生在回合进行中，但往回找的那条得是
   * 本机那条，历史轮次里同样的话不算。
   */
  local?: boolean;
}

/** 回合结束时回填到该回合最后一条回答上的用量（只放 CLI 真给过的数）。 */
export interface TurnUsage {
  /** 整个回合的墙钟耗时（result.duration_ms）。 */
  durationMs?: number;
  /**
   * 这一轮的用量快照：`turnInputTokens` + `outputTokens` 是「本轮消耗」（输入含缓存），
   * `turnGenMs` / `turnGenTokens` 是**这一轮所有量到的请求**的生成耗时与输出之和，
   * `turnThroughput` 用它算本轮 tok/s（`genMs` / `genTokens` 只是兜底：本回合一次都没
   * 量到时退回最近一次真量到的请求）。
   *
   * 不是「最后一次请求的上下文占用」——上下文占用归底栏那颗圆环（store 的 `usage`），
   * 回答下面只报这一轮花了多少。别按旧口径改回去。
   */
  usage?: UsageSnapshot;
}

export interface AssistantItem extends BaseItem {
  kind: "assistant";
  text: string;
  /** true 表示还在流式输出（收到完整 assistant 消息后转 false）。 */
  streaming: boolean;
  /**
   * 本回合结束时由 normalize 从 result 回填：只挂在**该回合最后一条回答**上，
   * 复制按钮那一行据此显示「回答时刻 · 本轮 tok」（不报耗时、不报 tok/s，
   * 见 `AssistantBubble.turnParts`）。中间的过渡正文不带。
   */
  turn?: TurnUsage;
  /**
   * 这条不是模型说的话，而是 CLI 包装的 API 错误（`isApiErrorMessage`）。
   *
   * 上游报错时 CLI 会先发一条正文是「API Error: …」的 assistant 消息，随后
   * result 里再给同一段原因。两条都渲染等于同一句话出现两遍，所以带着这个标记的
   * 消息在 result 里不再重复原因（见 applyResult）。
   */
  apiError?: boolean;
  /**
   * 这次请求用的模型（CLI 的 `message.model`）。
   *
   * 只给**轨迹面板**用：一条消息一个模型名，同一轮里切换过模型（子代理、回退被禁后
   * 手动换档）时泳道要按它分开画。老转录没这个字段时为空串。
   */
  model?: string;
}

export interface ThinkingItem extends BaseItem {
  kind: "thinking";
  text: string;
  /**
   * true 表示还在流式增长（收到完整 assistant 消息后转 false）。
   *
   * `--include-partial-messages` 会先给 `thinking_delta` 逐字增量、再给完整消息。
   * 不给标记的话，长时间思考期间界面上什么都不动（要等整条消息才出现），
   * 用户会以为会话卡死了。
   */
  streaming?: boolean;
  /** 这次请求用的模型（CLI 的 `message.model`）；轨迹按它标泳道。 */
  model?: string;
}

/** 一个子代理（claude 的 Task/Agent 任务）的实时状态。 */
export interface SubagentInfo {
  /** claude 的任务 id，也是子代理 id（task_started 的 task_id）。 */
  taskId: string;
  /**
   * task_started 的 task_type：`local_agent`（子代理）/ `local_bash`（后台命令）/
   * `mcp_task` 等。
   *
   * **这是区分「子代理」与「后台操作」的唯一可靠依据**：两者都发 task_* 事件、
   * 都带 task_id 与 description，只有 task_type 不同。缺失（老版本 CLI、转录回放）
   * 时按子代理处理——宁可多列在子智能体里，也不要把子代理错当成后台命令。
   */
  taskType?: string;
  /** 查看子代理转录要用的 id；没有 task 事件时从 tool_result 的 agentId 里补。 */
  agentId?: string;
  /** subagent_type，例如 general-purpose / Explore。 */
  type?: string;
  description?: string;
  prompt?: string;
  status: "running" | "completed" | "failed" | "stopped";
  /** true 表示在后台跑（run_in_background / 被转到后台）。 */
  background?: boolean;
  spawnDepth?: number;
  summary?: string;
  /**
   * 子代理**此刻在做什么**的一行文字（`task_progress` 的 `description`）与工具名。
   *
   * 与 `summary` 是两个来源，后者是模型生成的摘要、多数中转上拿不到（见 normalize 的
   * `task_progress` 分支），这一份是 CLI 自己的活动描述，每次工具调用都变。
   * 界面优先显示 `summary`，没有再退回这一对。
   */
  progressText?: string;
  progressTool?: string;
  outputFile?: string;
  /**
   * 用量。字段可缺：
   * - `totalTokens` 一定有（CLI 的 `subagent_tokens`，或重启后从子代理转录恢复的同一个数）；
   * - `toolUses` / `durationMs` 只有 CLI 的进度/结束通知才给，恢复出来的那份没有——
   *   别拿 0 兜底，界面上「0 次工具 · 00:00」比不显示更误导。
   * - `consumedTokens` 是**累计消耗**，只有后端扫子代理转录才拿得到（CLI 不给）。
   */
  usage?: { totalTokens: number; toolUses?: number; durationMs?: number; consumedTokens?: number };
  /**
   * 从子代理转录尾部读出的收尾时刻（unix 毫秒，`settleSubagents` 回填）。
   *
   * 后台子代理的 `tool_result` 只是启动回执，`doneAt` 记的是「启动回执到达」；
   * 拿它当结束时刻会算出 0 秒。主转录里又没有 `task_*` 帧，只有磁盘上那份转录
   * 还留着真实的收尾时间。
   */
  endedAt?: number;
}

/** tool_result 里带的图片（base64）；渲染成缩略图，不把 base64 当正文塞进 <pre>。 */
export interface ToolImage {
  mediaType: string;
  data: string;
  /**
   * 外置图片的内容地址（64 位 sha256），语义同 `UserImage.ref`。
   *
   * 转录回放时后端把 `data` 清空并补上它；渲染优先用它，别拿空 `data` 拼
   * data URL（那样会得到一张 `data:image/png;base64,` 的破图）。
   */
  ref?: string;
}

export interface ToolItem extends BaseItem {
  kind: "tool";
  toolUseId: string;
  name: string;
  input: unknown;
  /**
   * 这次调用会发 `system/task_*`、由通知收尾（而不是由 tool_result 收尾）。
   *
   * 判据是**工具名 + 入参**：`Agent` / `Task` 是子代理，`Bash` 或 MCP 调用带
   * `run_in_background` 才是后台任务。建卡片时算一次存下来，之后不用再关心入参。
   *
   * **不能只按工具名判**（`isTaskToolName` 的旧口径）：`Bash` 与 `mcp__*` 的
   * 普通前台调用名上也「像」，判成任务会让 `turnSettledByResult` 永远看不到
   * 那张卡还挂着，wake 一条都造不出来；反过来漏判会把后台任务当成前台工具，
   * 它永远等不到 `doneAt`。
   */
  task?: boolean;
  /** 工具执行结果文本；undefined 表示尚未返回。 */
  result?: string;
  isError?: boolean;
  /** 结构化结果（如 Edit 的 structuredPatch），用于 diff 渲染。 */
  structured?: unknown;
  /** 结果里的图片（Read 读图、截图类工具）。 */
  images?: ToolImage[];
  /** 任务状态（只有 `task` 为真的卡片会有）。 */
  subagent?: SubagentInfo;
  /** tool_progress 给的已运行秒数；没有进度事件时为空。 */
  progress?: number;
  /**
   * 进度事件里附带的一行说明（目前只有子代理重试：
   * `重试第 2/3 次 · HTTP 529 · overloaded`）。
   *
   * 单独一个字段而不是拼进 `progress`：秒数每秒都在变，说明只在事件到达时变，
   * 两者混在一起会让「运行中 12s」这种标签跟着抖。
   */
  progressNote?: string;
  /**
   * 这张卡是 `system/task_*` 事件先造的**占位卡**（真正的 `tool_use` 还没到）。
   *
   * 只给轨迹面板用：占位卡的时间戳是 task 事件的时刻，不是一次模型请求的落盘时刻，
   * 拿它当「请求边界」会凭空多画一段模型耗时。真正的 `tool_use` 到达时这里会被置回
   * false（见 `applyAssistant` 的合并分支）。
   */
  placeholder?: boolean;
  /**
   * 结果回填的时刻（`tool_result` 帧/转录行的到达时间）。
   *
   * **不要拿 `ts` 当结束时刻**：`ts` 是 `tool_use` 到达、也就是这次调用**开始**的时刻
   * （`applyAssistant` 建卡片时写死）。轨迹面板靠 `doneAt - ts` 画工具耗时；undefined
   * 表示结果还没回来（还在跑，或者是被中断的工具）。
   */
  doneAt?: number;
}


export interface SystemItem extends BaseItem {
  kind: "system";
  subtype?: string;
  text: string;
  /**
   * 悬停才看的原文（排查用）。
   *
   * 有些系统提示的正文是人话，原始载荷却是一坨机器结构（典型：Stop hook 的 zod
   * 报错，几十行 `{"expected":"boolean","path":["ok"]…}`）。摊在正文里读不懂也撑满
   * 对话，但它确实是唯一能定位问题的一手信息，所以挪到这里而不是删掉。
   */
  title?: string;
}

/**
 * 「本轮被中断」标记。
 *
 * CLI 在回合被中断时会往流里写一条合成 user 消息（`[Request interrupted by user]`）。
 * 它既不是用户说的话（渲染成气泡会让人以为自己发过这句），也不是普通 system 输出，
 * 所以单独一种 item，由渲染层给一句中性的提示。
 */
export interface InterruptItem extends BaseItem {
  kind: "interrupt";
  /** CLI 的标记原文（只用于排查，不展示）。 */
  marker: string;
  /**
   * 谁结束了这一轮：
   * - `user`：用户自己按了停止；
   * - `session`：会话/进程被结束（重启、被回收、被删版本），**没人要求停**——
   *   恢复对话时 CLI 会补写一条说明性的标记；
   * - `agent`：子代理被中断。
   *
   * 三种都要显示不同的话：把「进程被结束」说成「已中断」会让用户以为是自己停的。
   */
  reason: InterruptReason;
}

export type InterruptReason = "user" | "session" | "agent";

/** 把 CLI 的中断标记归到三种原因之一。 */
export function interruptReason(marker: string): InterruptReason {
  const t = marker.trim();
  if (t.startsWith("[Agent call interrupted")) return "agent";
  if (t.startsWith("[Request interrupted by user")) return "user";
  return "session";
}

export interface ResultItem extends BaseItem {
  kind: "result";
  costUsd?: number;
  durationMs?: number;
  isError?: boolean;
  /** 出错时的原因（CLI 的 result / errors 字段）；成功回合为空。 */
  text?: string;
  /** CLI 的结果子类型，例如 error_max_turns。 */
  subtype?: string;
  denials?: unknown[];
  /**
   * 这条 result 收尾时，CLI 手上还压着几条**用户发起的**消息等着跑（`queued_turn_count`）。
   *
   * 它是「这一轮完了、但下一轮马上开始」的唯一可靠信号，而插话打断当前回合时的那条
   * result 恰好就是这个形状：`is_error:true` + `error_during_execution` +
   * `terminal_reason:"aborted_streaming"` + `queued_turn_count:1`。用户自己按 Esc 时
   * 前面三项逐字相同，只有这个数是 0（实测 2.1.337）。
   *
   * 所以「这一轮到底结没结束」不能只看 `isError`/`subtype`（见 `lib/turnBounds.handoffResult`
   * 与后端 `protocol.QueuedTurnCount`）。缺省（0 / 未下发）按 0 处理。
   */
  queuedTurns?: number;
  /** 本回合的用量快照（转录回放时靠它还原上下文/tok/s，见 lib/usage）。 */
  usage?: UsageSnapshot;
}

export interface ErrorItem extends BaseItem {
  kind: "error";
  text: string;
}

/**
 * 「这一轮是被谁唤醒的」——后台任务结束时 CLI 注入的那条 user 行
 * （`<task-notification>`）。
 *
 * **它是新的一轮，不是上一轮的续写。** CLI 自己就是这么记的：真实转录里
 * `turnPosition` 在每次通知处都递增 `turnIndex`、而 `promptIndex` 不变
 * （实测一份转录里 `prompt=2` 下依次是 `turn=2 human → turn=3 通知 → turn=4 通知 →
 * turn=5 通知 → turn=6 human`）。把三条通知并进同一个 turnIndex，界面上就会出现
 * 「主任务暂时收尾、挂上『已完成』并收起思考 → 子代理回报后又重新铺开」的来回跳，
 * 中间那段过渡正文的用量也留在旧轮的收起行下面（用户报的就是这个）。
 *
 * 它同时**不是用户说的话**：渲染成气泡等于把 `<task-id>` 那坨 XML 摆在对话里。
 * 所以单列一种 Item——渲染层把它画成一行「轮次触发条」（对齐 DSH 的
 * `turn-trigger` 节点：图标 + 一句人话 + 时刻，点开才看通知原文）。
 *
 * 三种消费方要注意：轮锚点（`turns.turnsOf` / `process.turnSpans` /
 * `hiddenReplyIds` / `normalize.turnsFromTranscript`）把它当轮头；正文流渲染它；
 * 标题与摘要（`labels`、`trace` 的 prompt）**跳过它**——它不该成为会话标题。
 */
export interface WakeItem extends BaseItem {
  kind: "wake";
  /**
   * 唤醒来源。目前只有后台任务（子代理 / 后台命令 / MCP 调用），未来 CLI 可能加别的。
   * 未知值按「后台任务」渲染，不要因此不显示这一行。
   */
  origin: "task";
  /** 被唤醒的那个任务（子代理的 agentId / 后台命令的 task-id）。 */
  taskId?: string;
  /** 发起它的那次 tool_use：用来回查是哪条 Agent 卡片。 */
  toolUseId?: string;
  /**
   * 通知里的 `<summary>`。
   *
   * **三种模板**（全库实测）：`Agent "名字" finished`（子代理）、
   * `Background command "命令" completed (exit code 0)` / `Background agent "…"`（后台
   * 操作）。渲染时不能一律写成「子代理「…」」——后台命令不是子代理（见 `wakeLabel`）。
   */
  summary?: string;
  /** 任务的最终状态（`<status>`）。未知值不猜，留空。 */
  status?: SubagentInfo["status"];
  /** 通知原文（点开触发条时看的），不展示在正文流里。 */
  text: string;
}

/**
 * `/goal` 的目标状态（`attachment/goal_status`）。
 *
 * CLI 的会话级 Stop hook：每轮结束时由**另一个小模型**判定「用户设的那个条件满足了
 * 没有」，判定结果写成这条 attachment（结构与各种形态见
 * `transcriptRows.goalStatusOf` 的表）。它既不是用户说的话，也不是过程行——它说的是
 * **这条对话的目标现在怎么样了**，所以单列一种 Item，渲染成一条状态横条
 * （`components/chat/GoalRow`）。
 *
 * **只画判定结果**：`sentinel` 那条（设 / 清目标的回执）不进 Item——条件原文已经在
 * 用户那条 `/goal …` 气泡里，再画一条就是同一句话说两遍。见
 * `transcriptRows.goalRowWorthShowing`。
 *
 * **来源只有磁盘转录**：stream-json 不下发 attachment（实测 2.1.337，见
 * `transcriptRows.goalStatusOf`）。两条路都从转录读——打开对话时整份回放，
 * 回合结束时由 `lib/transcript.tailGoalItems` 补末尾几条。
 *
 * **它不该进「轮」的切分**：状态行跟着回合末尾出现，按它切轮就会把一轮的收尾劈开。
 * 轮锚点那几处（`turns.turnsOf` / `process.turnSpans`）只认 `wake` 与 `user`，
 * 这里保持不参与即可；标题与摘要同理（`labels` / `trace` 只看正文）。
 */
export interface GoalItem extends BaseItem {
  kind: "goal";
  /** 用户设的条件原文，人话，直接显示。 */
  condition: string;
  /** 终态：达成了。 */
  met: boolean;
  /** 状态快照行（设 / 清目标的回执）。这类不进 Item，字段留着是为了类型完整。 */
  sentinel: boolean;
  /** 判定器说不可能达成（CLI 会顺手清掉目标，这条就是它的收尾）。 */
  failed: boolean;
  /** 判定器的理由（未达成 / 不可能达成时都有）。 */
  reason?: string;
  /** 终态那条带的统计（可缺；有就显示）。 */
  iterations?: number;
  durationMs?: number;
  tokens?: number;
}

/**
 * 目标状态条上那句话。
 *
 * 三档，**全是判定结果**（快照行根本不进 Item，见 `transcriptRows.goalRowWorthShowing`）：
 *   - `failed` → 「目标无法达成」（CLI 随后清掉目标，这是它的收尾）；
 *   - `met` → 「目标已达成」；
 *   - 其余 → 「本轮未达成，继续」。
 *
 * 判序不能反：`failed` 与 `met` 理论上互斥，但 CLI 的 failed 行带的是 `met:false`，
 * 先看 `met` 也能对；先看 `failed` 是为了让「判定器说不可能」优先于任何统计字段。
 *
 * **`sentinel` 分支不能加回来**：那是「设 / 清目标」的回执，条件原文已经在用户那条
 * `/goal …` 气泡里，再画一条就是同一句话说两遍。CLI 自己的 TUI 也是
 * `if(a.sentinel){return null}`。
 */
export function goalLabel(
  item: Pick<GoalItem, "met" | "failed">,
  locale: Locale | string | undefined = "zh",
): string {
  if (item.failed) return tr(locale, "目标无法达成", "Goal can't be achieved");
  if (item.met) return tr(locale, "目标已达成", "Goal met");
  return tr(locale, "本轮未达成，继续", "Not met yet, still going");
}

/**
 * 一条「上下文注入」：用户发出消息之后、模型开始回答之前，CLI 往 prompt 里塞进去的
 * 那些东西（环境说明、技能清单、AGENTS.md 全文、沙箱边界、日期……）。
 *
 * **只有元数据，没有正文**，这是刻意的取舍：正文的量很大（单条 `instructions` 是整份
 * AGENTS.md，15 KB；`hook_additional_context` 最大 100 KB），而这一条目存在的意义是
 * 「让用户看见这一刻有东西被塞进去了」，不是让它把正文再念一遍。要看正文另开接口。
 *
 * **来源只有磁盘转录**：stream-json 不下发 attachment（实测 2.1.337，与 `goal_status`
 * 同一道墙，见 `transcriptRows.goalStatusOf`）。前端在收到 `system/init` 时起一个
 * 短轮询（`store.attachInjections`）：init 到达时注入还没落盘（早约 90ms），等它
 * 出现即可——仍比模型第一个字早 2.6 秒（实测）。
 *
 * **它是「过程」而不是独立一条**（`isProcessItem` 认它）：一轮收起时它跟着收，
 * 整组只有注入时组头说「已注入上下文」。对齐 DSH 的 `ProcessActivity` 里的 `context`。
 */
export interface InjectItem extends BaseItem {
  kind: "inject";
  /**
   * CLI 给这次注入的类型名（`environment` / `skill_listing` / `instructions` …）。
   *
   * 它是**开集**：2.1.330 才有 `mcp_instructions_delta`、2.1.335 才有
   * `sandbox_instructions`，新版还会加。只有三类会上界面（见 `lib/injection`），
   * 其余的条目照样进 Item、只是不渲染——这样将来放开某类不用改数据通路。
   */
  injectType: string;
  /** 线上落在哪个角色里（`system` / `user`）。空表示 CLI 没写。 */
  role?: string;
  /** 正文的字节数（`rendered` 的真实体积，不是整行 JSON 的大小）。 */
  size: number;
  /**
   * 这条注入**自己写着的**结构化名单（不从正文解析）。
   *
   * 只有单独成行的三类才有（见 `lib/injection.INJECT_STANDALONE`）：连了哪几个 MCP
   * 服务、装了哪几个技能、载入了哪几份 AGENTS.md。名字本身就是信息——压成一个
   * 字节数等于把它们丢了。
   */
  names?: string[];
}

/**
 * 一次注入的**来源**标签：谁把它塞进来的。
 *
 * 对齐 DSH 的 `contextProducer`：**行标题恒定是「上下文注入」**，可变的那一段是
 * 「来源」。所以这里返回的是来源（文件路径 / 技能清单 / 会话标识 / 沙箱规则…），
 * 不是「种类名」——把 `environment` / `date` / `model` 各起一个中文名，展开后是
 * 十行各不相同的标题，读者反而看不出它们是一类东西。
 *
 * **认不出的类型原样显示**，不能回落到「未知」：CLI 加新类型比我们改代码快，
 * 显示 `remote_session_change` 至少能让人搜到它是什么。
 */
export function injectLabel(item: Pick<InjectItem, "injectType">, locale: Locale | string | undefined = "zh"): string {
  switch (item.injectType) {
    case "environment":
      return tr(locale, "工作环境", "Environment");
    case "model":
      return tr(locale, "模型信息", "Model");
    case "deferred_tools_delta":
      return tr(locale, "工具清单", "Tool catalog");
    case "agent_listing_delta":
      return tr(locale, "子代理清单", "Subagent catalog");
    case "mcp_instructions_delta":
      return tr(locale, "MCP 说明", "MCP instructions");
    case "skill_listing":
      return tr(locale, "技能清单", "Skill catalog");
    case "instructions":
      return tr(locale, "项目说明文件", "Project instructions");
    case "session_context":
      return tr(locale, "仓库状态", "Repository state");
    case "date":
      return tr(locale, "日期", "Date");
    case "remote_session_change":
      return tr(locale, "提交署名", "Commit attribution");
    case "sandbox_instructions":
      return tr(locale, "沙箱规则", "Sandbox rules");
    case "task_reminder":
      return tr(locale, "任务工具提示", "Task tool hint");
    case "edited_text_file":
      return tr(locale, "文件变更", "File changed");
    case "hook_additional_context":
      return tr(locale, "Hook 附加内容", "Hook context");
    case "compact_file_reference":
      return tr(locale, "压缩后文件引用", "Compacted file reference");
    case "file":
      return tr(locale, "文件内容", "File content");
    case "command_permissions":
      return tr(locale, "命令权限", "Command permissions");
    default:
      return item.injectType;
  }
}

export type Item =
  | UserItem
  | AssistantItem
  | ThinkingItem
  | ToolItem
  | SystemItem
  | InterruptItem
  | ResultItem
  | ErrorItem
  | WakeItem
  | GoalItem
  | InjectItem;

/**
 * 这个任务是不是子代理（Agent 工具起的），而不是后台命令 / MCP 调用。
 *
 * **这是「子代理」与「后台操作」的唯一判据**，三处消费方都用它：
 * `backgroundTasks` 决定一行归哪个页头列表，`normalize.wakeSummaryFor` 决定
 * 触发条上写「子代理」还是「后台命令」，`subagentsOnly` 决定页头「子智能体 N」
 * 数几个。三处必须同一份——各写一遍就会出现「wake 说子代理、列表里却没有它」
 * （用户截图报的就是这个）。
 *
 * **判据是 `taskType`，其次是「工具名 + 入参」**（见 `ToolItem.task`）：
 *   - `local_agent` / `local_bash` / `mcp_task` 这类明确的类型直接定；
 *   - 缺 `taskType` 时（老 CLI、实时帧上常常没有）看这张卡是不是 `Agent` / `Task`。
 *
 * **缺 `taskType` 时不再一律当子代理**：以前那么兜底，一条 MCP 调用被移到后台
 * （`MCP tool "…" was moved to the background as task …`）就会顶着一个
 * 「子代理「MCP task …」已完成」的标签出现在界面上，而它根本没有对话可看——
 * 刷新之后又消失（转录里没有那帧）。用户的原话是「只有能显示在子代理列表里的
 * 才是真正的子代理」，这条就是那个意思。
 *
 * **不要用 `background`（`is_backgrounded`）来代替**：子代理与后台命令都会带它，
 * 靠它分不开——`run_in_background` 的 Bash 会被叫成「子代理」（踩过，用户当场指出）。
 */
export function isSubagentTask(taskType: string | undefined, isAgentToolCall?: boolean): boolean {
  if (taskType === "local_agent") return true;
  // 明确的非子代理类型（后台命令 / MCP 任务）直接定，不再看工具名。
  if (taskType !== undefined && taskType !== "") return false;
  // 类型缺失：看起来像 Agent 调用才算子代理，其余（缺信息）按后台操作处理——
  // 「查不到」不该冒充一个能点开看对话的入口。
  return isAgentToolCall === true;
}

/**
 * 这一条是不是「一轮的开头」。
 *
 * 两个来源：用户亲手发的一条（插话不算，它并进当前回合），以及后台任务的唤醒通知
 * （见 `WakeItem`）。**所有按轮切分的地方都必须用这一份**，各写一遍必然漂移。
 *
 * 只有**真的开了新一轮**的通知才会走到这里：CLI 在回合进行中收到的通知会被吸收进
 * 当前回合，那种情况 `normalize.applyTaskEvent` 根本不造 Item（见那里的注释）。
 */
export function isTurnHead(item: Item | undefined): boolean {
  if (!item) return false;
  if (item.kind === "wake") return true;
  return item.kind === "user" && !item.interjected;
}

/**
 * 后台通知里的人话标签。
 *
 * **不是所有通知都关于子代理**：CLI 的 `<summary>` 有三种模板，实测全库只出现过这几种
 * （`Background command "…" completed (exit code 0)` 之类占了大头）。以前一律写成
 * 「子代理「…」已完成」，一条后台命令跑完，界面上就冒出一句「子代理「cd /tmp &&…」
 * 已完成」——它根本不是子代理，用户会去找一个并不存在的子代理。
 *
 * 判据只看 `summary` 里的模板词，不猜别的：
 *   - `Agent "名字" …` → 子代理；
 *   - `Background command "…"` / `Background shell command …` → 后台命令；
 *   - `Background agent "…"` → 后台子代理（确实是子代理，但强调它是后台的）；
 *   - 其余（MCP 任务、老模板）→ 只说状态，不加任何角色前缀。
 */
export type WakeKind = "agent" | "background-agent" | "command" | "mcp" | "other";

/** 只依赖 `summary`：normalize 造 Item 之前就要判角色（见 `applyTaskEvent`）。 */
export function wakeKind(item: { summary?: string }): WakeKind {
  const s = item.summary ?? "";
  if (/^Background command\b|^Background shell command\b/i.test(s)) return "command";
  if (/^Background agent\b/i.test(s)) return "background-agent";
  // `MCP task <id> (<工具名>) completed.` 是 MCP 调用被挪到后台之后的模板
  // （插话时常见）。它既不是子代理也不是 shell 后台命令，单独一档：
  // 按 `other` 处理的话标签只剩「已完成」，看不出是什么东西结束了。
  if (/^MCP task\b/i.test(s)) return "mcp";
  if (/^(?:Agent|Remote task)\b/i.test(s)) return "agent";
  return "other";
}

/**
 * 唤醒轮的短标签（轮次刻度悬停、轨迹的 prompt 行用）。
 *
 * 通知里的 `<summary>` 是英文人话，直接摆上去在中文界面里很突兀，所以只把引号里的
 * 名字摘出来。**摘不出名字时只报「角色 + 状态」**（`Background shell command didn't
 * finish before the previous session ended` 这种整句摆上去比不说还乱，原文留给
 * 触发条的悬停提示）。**状态未知时说「已返回」**——那是事实（通知到了就说明它停了），
 * 不猜成功或失败。角色词按 `wakeKind` 给，后台命令不叫「子代理」。
 */
export function wakeLabel(item: WakeItem, locale: "zh" | "en" = "zh"): string {
  const name = agentNameOf(item.summary) || mcpToolNameOf(item.summary);
  const state = wakeStatusText(item.status, locale);
  const kind = wakeKind(item);
  const subject =
    kind === "command"
      ? locale === "en"
        ? "Background command"
        : "后台命令"
      : kind === "background-agent"
        ? locale === "en"
          ? "Background agent"
          : "后台子代理"
        : kind === "agent"
          ? locale === "en"
            ? "Subagent"
            : "子代理"
          : kind === "mcp"
            ? locale === "en"
              ? "MCP call"
              : "MCP 调用"
            : "";
  if (locale === "en") {
    if (subject) return name ? `${subject} "${name}" — ${state}` : `${subject} — ${state}`;
    return name ? `${name} — ${state}` : state;
  }
  if (subject) return name ? `${subject}「${name}」${state}` : `${subject}${state}`;
  return name ? `${name}${state}` : state;
}

/**
 * 从 `MCP task <id> (<工具名>) completed.` 里摘工具名。
 *
 * MCP 模板没有引号（`MCP task kh9vjvnxg (ccweb-web/web_fetch) completed.`），
 * 名字在括号里。**要连括号前面的 `task <id>` 一起跳过**：只摘括号会得到
 * `web_fetch`，而用户认得出的是 `ccweb-web/web_fetch` 这个完整工具名。
 * 摘不出来时返回空串，交给调用方只说「MCP 调用 + 状态」，不要硬凑。
 */
function mcpToolNameOf(summary: string | undefined): string {
  if (!summary) return "";
  const m = /^MCP task\b[^(]*\(([^)]+)\)/i.exec(summary);
  return m ? m[1].trim() : "";
}

/**
 * 从 `Agent "名字" finished` 里摘名字（CLI 的 summary 模板）。
 *
 * **只认引号里那段**。以前没有引号时回落到「整句前 30 字」，于是
 * `Background shell command didn't finish before the previous session ended`
 * 会被拼成「后台命令Background shell command didn't…已停止」——一句英文半截挂在
 * 中文里，既不是名字也不像话。整句留给 `WakeRow` 的悬停提示。
 */
function agentNameOf(summary: string | undefined): string {
  if (!summary) return "";
  const quoted = /"([^"]+)"/.exec(summary);
  return quoted ? quoted[1] : "";
}

function wakeStatusText(status: SubagentInfo["status"] | undefined, locale: "zh" | "en"): string {
  switch (status) {
    case "completed":
      return locale === "en" ? "finished" : "已完成";
    case "failed":
      return locale === "en" ? "failed" : "失败了";
    case "stopped":
      return locale === "en" ? "stopped" : "已停止";
    default:
      // running 不会出现在唤醒里（通知表示它停了）；未知值不猜成功。
      return locale === "en" ? "woke this turn" : "已返回";
  }
}

export function isTool(i: Item): i is ToolItem {
  return i.kind === "tool";
}
