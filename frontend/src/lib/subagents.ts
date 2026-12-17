// 从消息流里收集子代理，供页头「子智能体 N」与审批归属使用（纯函数）。

import type { Item, SubagentInfo } from "./model";
import { toolSummary } from "./tools";

export interface SubagentEntry {
  /** claude 的 agentId（= taskId），打开对话用它。 */
  agentId: string;
  taskId: string;
  /** 描述优先，其次类型，最后回落到 id。 */
  label: string;
  type?: string;
  /** task_type：`local_agent` 才是子代理，其余是后台操作（见 lib/backgroundTasks）。 */
  taskType?: string;
  /**
   * 这张卡是不是 `Agent` / `Task` 工具起的。
   *
   * **`taskType` 缺失时靠它兜底**：实时帧上的 `task_type` 常常没有（只有
   * `task_started` 才稳定带），转录回放里更是完全没有。这时如果一律当子代理，
   * 一条被挪到后台的 MCP 调用就会顶着「子代理」的标签出现，而它没有对话可看、
   * 刷新之后还消失（用户截图报的就是这个）。
   *
   * 可选是为了让**手写的测试夹具**不必都补上它：判据里 `undefined` 与 `false`
   * 等价（都不是 Agent 调用），缺省只会让「以为它是子代理」的那条路走不通。
   */
  agentTool?: boolean;
  status: SubagentInfo["status"];
  usage?: SubagentInfo["usage"];
  /** 后台子代理：它的 tool_result 只是启动回执，`finishedAt` 因此不是真正的结束时刻。 */
  background?: boolean;
  /**
   * 启动 / 收尾时刻（工具卡片的 `ts` / `doneAt`）。
   *
   * 运行中的子代理靠 `startedAt` 走墙钟：`usage.durationMs` 只在 `task_progress` 到达时
   * 刷新，两次工具调用之间可能几十秒没有新帧。结束之后才轮到 `usage.durationMs` 说话
   * （见 `subagentElapsed`）。
   */
  startedAt?: number;
  finishedAt?: number;
  /** 从子代理转录尾部恢复的收尾时刻（见 `SubagentInfo.endedAt`）。 */
  endedAt?: number;
  /**
   * 派发任务时那句话（`task_started.description` / Agent 入参的 `description`）。
   *
   * 留一份不只是为了兜底标题：CLI 的 `task_progress.description` 在工具没有活动描述
   * 解析器（MCP / WebFetch 全都没有）时会**回落到这一句**，`subagentProgressLine`
   * 靠它认出「这不是当前进度，是派发时的原话」。
   */
  description?: string;
  /** 「此刻在做什么」的来源（见 `subagentProgressLine`）：模型摘要与 CLI 的活动描述。 */
  summary?: string;
  progressText?: string;
  progressTool?: string;
}

function text(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * 一个子代理**现在**是什么状态。
 *
 * **不能看 `item.result`**：后台子代理（`run_in_background`）的 `tool_result` 只是一条
 * 启动回执（`Async agent launched successfully.` + `agentId:`，没有 `<usage>`），
 * 它到达只说明「已经起来了」，`result !== undefined` 完全不代表跑完了。按它判的结果是
 * 卡片一出现就写「完成」，而子代理其实正在跑（截图复现过）。
 *
 * 子代理的结论只有两条来源：实时的 `system/task_*` 折进 `subagent.status`；回放靠
 * `<task-notification>`（`applyTaskNotification`）与 `settleSubagents`。缺 `subagent`
 * 时**按运行中算**——「还不知道」不能写成「完成了」，这与 `settleSubagents` 只把
 * running 收成 stopped 是同一条口径：拿不到结论时宁可留着进行中，也不给一个骗人的绿点。
 */
export function subagentStatusOf(sub: SubagentInfo | undefined | null): SubagentInfo["status"] {
  return sub?.status ?? "running";
}

/**
 * 按出现顺序（= 启动顺序）列出本会话的子代理，同一个 agent 只保留一条。
 *
 * 标题的兜底顺序很重要：`subagent.description` 只在实时 task_started 里才有，
 * 重启后回放主转录时拿不到（转录里没有 task_* 行）。但 Agent 的 tool_use 入参
 * 一直带着 `description` / `subagent_type`，所以必须回落到那里，
 * 否则菜单里只剩一串 agent id。
 */
export function subagentEntries(items: Item[]): SubagentEntry[] {
  const out: SubagentEntry[] = [];
  for (const it of items) {
    if (it.kind !== "tool" || !it.subagent) continue;
    const sub = it.subagent;
    // 身份键：正常子代理是 agentId（= taskId）；**创建失败的那一次两者都没有**
    // （CLI 只回一句 "Concurrent subagent limit reached…"，没有 agentId），
    // 此时回落 `tool_use_id`——它至少能让这一条在列表里站住、并有稳定的 key。
    // 缺了这道兜底，失败条目会被整条跳过，表现为「页头没有它、对话流卡片却红着」。
    const agentId = sub.agentId || sub.taskId || it.toolUseId;
    if (!agentId || out.some((e) => e.agentId === agentId)) continue;
    const input = (it.input ?? {}) as Record<string, unknown>;
    const description = sub.description || text(input.description);
    const type = sub.type || text(input.subagent_type);
    out.push({
      agentId,
      taskId: sub.taskId,
      label: description || type || agentId,
      type,
      taskType: sub.taskType,
      status: sub.status,
      usage: sub.usage,
      // 是不是 Agent 工具起的：`taskType` 缺失时（实时帧常常没有、转录回放也没有）
      // 靠它把真子代理与后台命令 / MCP 调用分开。判据在 `ToolItem.task` 上算过一次。
      agentTool: isAgentToolName(it.name),
      ...(description ? { description } : {}),
      ...(sub.background ? { background: true } : {}),
      ...(sub.summary ? { summary: sub.summary } : {}),
      ...(sub.progressText ? { progressText: sub.progressText } : {}),
      ...(sub.progressTool ? { progressTool: sub.progressTool } : {}),
      startedAt: it.ts,
      ...(it.doneAt !== undefined ? { finishedAt: it.doneAt } : {}),
      ...(sub.endedAt !== undefined ? { endedAt: sub.endedAt } : {}),
    });
  }
  return out;
}

/** `Agent` / `Task`：子代理工具。与 `normalize.isAgentTool` 同一份口径。 */
export function isAgentToolName(name: string): boolean {
  return name === "Agent" || name === "Task";
}

/**
 * 子代理**此刻在做什么**的一行字（页头列表的第二行、卡片上那句摘要）。
 *
 * 三条来源，优先级从高到低：
 *   - `summary`：initialize 的 `agentProgressSummaries` 让 CLI 生成的摘要。语义最好，
 *     但它要花一次额外的模型请求（CLI 把整份子代理上下文 fork 进去），而自建中转上的
 *     模型常常无视提示词里的 "Do not use tools" 直接调工具——那一次白花，`summary`
 *     一个子代理跑到底一条都没有（实测 2.1.330 四次尝试全空）。
 *   - `progressText` / `progressTool`：`task_progress` 自带的 `description` 与
 *     `last_tool_name`。
 *   - `lastAction`：子代理自己**最近一次工具调用**的一句话（从它转发过来的
 *     assistant 帧里现算，见 `subagentLastAction`）。
 *
 * **只认前两条时，用 MCP / WebFetch 干活的子代理那一行会一直定住**（截图复现过：
 * 「mcp__ccweb-web__web_fetch · 查找一篇新闻」，直到任务结束都不动）。原因在 CLI 那侧：
 * 2.1.330 的进度帧是
 * `description: tracker.lastActivity?.activityDescription ?? 派发任务的 description`，
 * 而 `activityDescription` 只有声明了 `getActivityDescription` 的内置工具才产出——
 * `mcp__*` 没有，于是 `description` 每次都回落到**派发时那句话**；`last_tool_name`
 * 又只有换了工具名才会变，反复调同一个 `mcp__…__web_fetch` 时它同样是常量。
 * 这不是我们漏了刷新，是那两个字段本身不动。
 *
 * 所以 `progressText` **和派发描述一模一样时按「没更新过」处理**（那正是 CLI 回落的值），
 * 让位给 `lastAction`。只按「是否为空」判的话，回落值刚好非空，兜底永远轮不到。
 *
 * 三条都没有时返回 undefined（不摆一行空占位）。
 */
export function subagentProgressLine(
  sub: SubagentInfo | undefined | null,
  lastAction?: string,
  dispatched?: string,
  labelTool?: (name: string) => string,
): string | undefined {
  if (!sub) return undefined;
  const summary = sub.summary?.trim();
  const progress = sub.progressText?.trim();
  // 与派发描述相同 = CLI 的 `?? 派发描述` 回落值，不是真实活动。
  //
  // **兜底那一份不能少**（用户截图报过「这一行卡着不动」）：`sub.description` 只在
  // 实时 `task_started` 里才有，而重进前端时那条帧早过去了——回放出来的卡片上
  // `description` 是空的，`progressText` 却记着 CLI 的回落值。判据于是不成立，
  // 回落值被当成「真实活动」，那一行从派发之后一直定住到结束（截图里就是
  // 「mcp__ccweb-web__web_search · 搜索今日科技新闻」）。
  // Agent 的 `tool_use` 入参一直带着同一个 `description`，`dispatched` 由调用方传。
  const dispatchedText = sub.description?.trim() || dispatched?.trim() || "";
  const fresh = progress && progress !== dispatchedText ? progress : "";
  const action = lastAction?.trim();
  const activity = summary || fresh || action;
  if (!activity) return undefined;
  const tool = sub.progressTool?.trim();
  // 工具名只在没有模型摘要时当前缀：摘要已经说清在干什么，再叠一个工具名是噪音。
  // `lastAction` 自己已经是「工具名 · 摘要」，不再叠一次。
  // CLI 的 `last_tool_name` 是英文原名（`Bash` / `mcp__…__web_fetch`），界面其余
  // 地方都走 `toolLabel` 说中文；组件把 `labelTool` 传进来（拿不到 i18n 的纯函数
  // 单测回退原名）。
  if (tool && !summary && activity !== action) {
    return `${labelTool ? labelTool(tool) : tool} · ${activity}`;
  }
  return activity;
}

/**
 * 子代理的**类型**值不值得摆在列表第二行。
 *
 * 实测（全库 165 条 Agent 调用）：`general-purpose` 占 157 条、`fork` 8 条。
 * 也就是说这一栏**几乎永远**是同一个值——摆在每一行下面就是每行重复一遍同样的
 * 五个字母，用户报的原话是「任务结束后还会显示 general-purpose 这种没意义的步骤」。
 *
 * 所以只有**真的有区分度**的类型才露出来：`general-purpose` 是默认档，返回 undefined
 * 让那一行只剩标题（运行中那一档本来就是「此刻在做什么」，不受影响）。以后 CLI 真加了
 * 别的内置类型（`Explore` / `Plan` 之类），它们自动就会被显示出来。
 */
export function subagentTypeLabel(type: string | undefined): string | undefined {
  const t = type?.trim();
  if (!t) return undefined;
  if (t === "general-purpose") return undefined;
  return t;
}

/**
 * 这个子代理**消耗**了多少 token。
 * 只认累计值（`consumedTokens`）：CLI 的 `totalTokens` 是「最后一次请求的上下文有多大」，
 * 拿它当消耗会小看一到两个数量级（实测 97 次请求的审查子代理：232K 对 16.4M）。
 * 累计值有两个来源、同口径：实时由后端扫子代理转录（重启后），或 `settleSubagents`
 * 从同一条旁路恢复。两者都没有时才退回 `totalTokens`——那时界面上至少有个数字，
 * 但它是「最近一次请求」，不是消耗。
 */
export function subagentTokensUsed(usage: SubagentInfo["usage"] | undefined): number | undefined {
  if (!usage) return undefined;
  if (usage.consumedTokens !== undefined && usage.consumedTokens > 0) return usage.consumedTokens;
  return usage.totalTokens > 0 ? usage.totalTokens : undefined;
}

/** 按 agentId 找展示名（审批面板标「来自子代理 X」用）。 */
export function subagentLabel(items: Item[], agentId: string): string | undefined {
  return subagentEntries(items).find((e) => e.agentId === agentId)?.label;
}

/**
 * 子代理**自己**最近一步在做什么：从它转发过来的消息流里取最后一次工具调用。
 *
 * 为什么需要它：`task_progress` 的 `description` / `last_tool_name` 在 MCP / WebFetch
 * 这类工具上根本不变（见 `subagentProgressLine` 上面那段），只靠它们的话用搜索工具
 * 干活的子代理，列表那一行会从派发之后一直定住到结束。
 * 而 `--forward-subagent-text` 转发过来的 assistant 帧里有完整的 `tool_use` 入参，
 * 拿 `toolSummary` 摘一句就是「查了什么 / 读了哪个文件 / 跑了什么命令」。
 *
 * 只认最后一个 `tool_use`：一段子代理的思考可能连发好几条工具，读者要看的是「现在」。
 * 流式正文**不参与**——半截句子在列表里跳来跳去比不动更糟。
 */
export function subagentLastAction(
  items: Item[] | undefined,
  labelTool?: (name: string) => string,
): string | undefined {
  if (!items || items.length === 0) return undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== "tool") continue;
    const summary = toolSummary(it);
    const name = it.name || "";
    // MCP 工具名是 `mcp__<服务>__<工具>`：整串塞进那一行会把摘要挤没
    // （`mcp__ccweb-web__web_fetch · …` 里前缀就占了大半）。只留最后一段。
    // 组件传入 `labelTool`（`toolLabel`）时显示与主流程一致的中文名
    // （`运行命令 · …` / `网页抓取 · …`）；纯函数单测不传时回退短名。
    const short = labelTool
      ? labelTool(name)
      : name.startsWith("mcp__")
        ? (name.split("__").pop() ?? name)
        : name;
    if (!summary) return short || undefined;
    return short ? `${short} · ${summary}` : summary;
  }
  return undefined;
}

/** 正在跑的子代理数量（页头触发器用强调色）。 */
export function runningSubagents(entries: SubagentEntry[]): number {
  return entries.filter((e) => e.status === "running").length;
}

/**
 * **已结束**的子代理耗时：CLI 的 `usage.durationMs` 优先，其次「收尾时刻 - 启动时刻」。
 *
 * 两个来源的权威性不同：`duration_ms` 来自 CLI 的结束通知（它自己的计时口径）；
 * `endedAt` 是子代理转录最后一行的时刻，只有重启后从磁盘恢复时才拿得到（见
 * `history.subagentStates`）。调用方自己决定 `endedAt` 该取哪个字段——列表里
 * 后台子代理的 `finishedAt` 是**启动回执**到达的时刻（几乎等于启动时刻），拿它算会
 * 得到「0s」，所以那里传 undefined。
 */
export function endedElapsed(
  usage: SubagentInfo["usage"] | undefined,
  startedAt: number | undefined,
  endedAt: number | undefined,
): number | undefined {
  const usageMs = usage?.durationMs;
  if (usageMs !== undefined && usageMs > 0) return usageMs;
  if (startedAt === undefined || endedAt === undefined) return undefined;
  return Math.max(0, endedAt - startedAt);
}

/**
 * 一个子代理跑了多久（毫秒），没数据时返回 undefined。
 *
 * - **运行中**：按墙钟算（`now - startedAt`）。CLI 的 `usage.duration_ms` 只在
 *   `task_progress` 到达时刷新，两个工具调用之间可能几十秒没有新帧——只看它，秒数会停住。
 * - **已结束**：见 `endedElapsed`。
 */
export function subagentElapsed(entry: SubagentEntry, now: number): number | undefined {
  if (entry.status === "running" && entry.startedAt !== undefined) {
    return Math.max(0, now - entry.startedAt);
  }
  // 后台子代理的 `finishedAt` 是**启动回执**到达的时刻（几乎等于启动时刻），拿它算会
  // 得到「0s」——那是个假的耗时，宁可不显示。真实收尾时刻只有子代理转录里才有
  // （重启后由 settleSubagents 回填成 endedAt）。
  const end = entry.endedAt ?? (entry.background ? undefined : entry.finishedAt);
  return endedElapsed(entry.usage, entry.startedAt, end);
}

/**
 * 把「转录回放」与「实时转发」合成一份子代理对话。
 *
 * 两者都不是完整答案，谁也替代不了谁：
 *   - **转录**是权威且完整的（它就是子代理自己那份 jsonl），但它只在磁盘上，
 *     正在跑的时候尾巴上还缺一段——而且刚结束那一刻它可能**还没写完**
 *     （实测 `task_notification` 到达时末条正文长度是 0，0.5 秒后才是 1274 字符）。
 *   - **实时转发**比磁盘新，但 `--forward-subagent-text` 只发它的一部分话
 *     （二进制原话：words are sent only just ahead of the next call of their response,
 *     and only if that call is sent，所以收尾那段常常不发；思考块只有
 *     `narration_block_indexes` 列出的那几个）。实测一个 5 条命令的子代理：
 *     实时 6 条（1 思考 + 5 工具），转录 8 条（同一份 + 4 段过渡正文 + 最终报告）。
 *
 * 以前是**二选一**：跑着的时候实时赢、跑完转录赢。两个方向都会丢东西——
 * 跑着的时候丢掉转录里那些没转发的思考与过渡正文（用户报的「思维过程部分丢失」），
 * 收尾那一刻又因为转录还没写完而丢掉实时已经收到的尾巴。
 *
 * 合并规则：**以转录为骨架，把实时那份里转录还没有的条目按出现顺序补在后面**。
 * 判「有没有」只按内容（工具按 `tool_use_id`，正文/思考按文本），不比时间戳：
 * 两边的 `ts` 来源不同（实时是到达时刻，转录是落盘时刻），同一句话的差值可以很大。
 *
 * 全是纯函数、不改入参，便于单测。
 */
export function mergeSubagentChat(transcript: Item[], live: Item[]): Item[] {
  if (transcript.length === 0) return live;
  if (live.length === 0) return transcript;
  /** 转录里已经有的内容：工具按 id，正文/思考/用户消息按文本。 */
  const toolIds = new Set<string>();
  const texts = new Set<string>();
  const userTexts = new Set<string>();
  for (const it of transcript) {
    if (it.kind === "tool" && it.toolUseId) toolIds.add(it.toolUseId);
    else if ((it.kind === "assistant" || it.kind === "thinking") && it.text.trim() !== "") texts.add(it.text);
    else if (it.kind === "user") userTexts.add(it.text);
  }
  // 实时流**自己带了派发消息**（CLI 把 prompt 也转发了）：那条已经在实时那份的开头，
  // 不该再补一遍（两份 prompt 并排是明显的重复）。转录里那份照旧保留——它是权威的，
  // 而且顺序天然正确（就在最前面）。
  //
  // 判「带了」按**开头的连续 user 条目**，不是「实时里出现过任何 user」：子代理中途
  // 也可能收到 user 帧（工具结果之外的东西），拿它当「prompt 已经转发过」会让中途
  // 那条被当成重复吞掉。
  let liveHeads = 0;
  while (liveHeads < live.length && live[liveHeads].kind === "user") liveHeads += 1;
  const extra = live.filter((it, index) => {
    if (index < liveHeads) return false;
    if (it.kind === "tool") return !(it.toolUseId && toolIds.has(it.toolUseId));
    if (it.kind === "assistant" || it.kind === "thinking") return it.text.trim() !== "" && !texts.has(it.text);
    if (it.kind === "user") return !userTexts.has(it.text);
    // result / system / 其它：子代理的实时流里没有这些，照旧带上。
    return true;
  });
  if (extra.length === 0) return transcript;
  // seq 是两份独立计数：接上去之前重排，否则轮次刻度会拿到重复值。
  let seq = transcript.reduce((max, it) => Math.max(max, it.seq ?? 0), 0) + 1;
  return [...transcript, ...extra.map((it) => ({ ...it, seq: seq++ }))];
}
