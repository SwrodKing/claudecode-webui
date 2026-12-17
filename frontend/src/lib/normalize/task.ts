// 子代理 / 后台任务：`system/task_*` 的实时事件、转录里的 `<task-notification>`、
// 卡片结算与「子代理」和「后台操作」的分类。
//
// 这里的每一条判据都在 AGENTS 4.8 里有对应条目，改动前先读那一节。

import { type Item, type SubagentInfo, isSubagentTask } from "../model";
import { opensTurn } from "../transcriptRows";
import { turnSettledByResult } from "../turnBounds";

import { type Raw, asRecord, int, nextId, seqOf, str } from "./raw";

/** `task_*` 帧上的状态词 → 卡片状态。**实时与回放共用这一张表**。 */
const NOTIFY_STATUS: Record<string, SubagentInfo["status"]> = {
  completed: "completed",
  failed: "failed",
  error: "failed",
  killed: "stopped",
  stopped: "stopped",
  cancelled: "stopped",
  running: "running",
  in_progress: "running",
};

/**
 * 把 `<task-notification>` 的结论折进对应的 Agent 卡片。
 *
 * **后台子代理的完成只在这里**：`run_in_background` 的 Agent，tool_result 只是一条
 * 启动回执（见 subagentFromResult），真正的 status / usage / summary 随这条通知到达。
 * 而它**同时是转录里唯一的一份**——主 jsonl 没有 `system/task_*` 行（实测整份转录里
 * 一条 system 都没有），所以回放历史时也靠它，否则重开对话后那条子代理永远停在
 * 「运行中」。
 *
 * **同一种通知也发给后台命令与 MCP 调用**（它们与子代理共用 `task_*`），所以只认
 * 本来就在跑子代理的卡片，或者本身是 Agent 调用的卡片：给一条后台命令补上
 * `subagent` 就等于把它塞进页头的「子智能体」列表。回放时尤其容易踩——转录里没有
 * `task_started`，Bash 卡片上压根没有子代理信息，这条通知就是唯一的「身份来源」。
 *
 * **折完不能整条丢掉，要留一条 `wake`**（见 `WakeItem`）：CLI 把每次通知都算作
 * **新的一轮**（真实转录里 `turnPosition.turnIndex` 在这里递增、`promptIndex` 不变）。
 * 丢掉的话这几段会被并进上一个回合，界面上就是「主任务暂时收尾时挂上『已完成』并
 * 收起思考 → 子代理回报后又重新铺开」，中间那段过渡正文的用量还留在旧轮下面。
 *
 * **但「被吸收进当前回合」的那种不开轮**（`absorbed`，见下面的注释）。
 */
export function applyTaskNotification(
  items: Item[],
  text: string,
  at: number,
  opts: { absorbed?: boolean } = {},
): Item[] {
  const t = text.trim();
  const status = NOTIFY_STATUS[tagValue(t, "status") ?? ""];
  const toolUseId = tagValue(t, "tool-use-id");
  const summary = tagValue(t, "summary");
  const usageMatch = SUBAGENT_USAGE_RE.exec(t);
  // 匹配不到 tool_use_id 时回落 task-id（后台子代理的通知里两者都有，task-id 就是 agentId）。
  const taskId = tagValue(t, "task-id");
  // 认不出状态也认不出用量的，不是任务通知（只是恰好长得像）：整条不动，
  // 留给下面的通用分支按普通文本处理——凭空造一轮比漏一条更糟。
  if (!status && !usageMatch) return items;

  const folded = items.map((it) => {
    if (it.kind !== "tool") return it;
    // 通知可能先于 tool_result 到达：Agent 卡片此时还没有 `subagent`，按 task-id 建一个。
    if (!it.subagent && !isAgentTool(it.name)) return it;
    const prev: SubagentInfo = it.subagent ?? { taskId: taskId ?? "", status: "running" };
    const hit =
      (toolUseId !== undefined && it.toolUseId === toolUseId) ||
      (taskId !== undefined && (prev.taskId === taskId || prev.agentId === taskId));
    if (!hit) return it;
    const next: SubagentInfo = { ...prev };
    if (status) next.status = status;
    if (summary) next.summary = summary;
    if (usageMatch) {
      next.usage = {
        totalTokens: Number(usageMatch[1]),
        toolUses: Number(usageMatch[2]),
        durationMs: Number(usageMatch[3]),
      };
    }
    return { ...it, subagent: next };
  });

  // **`stopped` 不站在轮首，也不留任何消息项**：CLI 收到「手动停止」或补发
  // 「上个会话残留任务」时，并不会开新的一轮去回答什么（实测 2.1.337：只发
  // task_updated、task_notification、background_tasks_changed，没有新 init、
  // 正文、result）。按老行为造一条 wake，界面上就凭空多出一个「后台命令已停止」
  // 的框、轮次也多一格。
  //
  // 曾经在这里补过一条 system 灰条想保留信息，**撤掉了**：这条 user 行只在
  // 「上个会话残留任务补发」时才落盘，手动停止的那次根本不写（实测：停两条命令，
  // 转录里零记录）——于是灰条刷新后就消失，违反「实时不造刷新后会消失的东西」。
  // 停掉的状态在 `folded` 的工具卡片上已经有了。
  if (status === "stopped" && !opensTurn(t)) return folded;

  // **被吸收进当前回合的那种通知不开轮**（`opts.absorbed`，见
  // `normalize/index.ts` 里 attachment 分支的注释）：它只折进卡片，不造 wake。
  if (opts.absorbed) return folded;

  return [
    ...folded,
    {
      id: nextId(),
      seq: seqOf(folded),
      ts: at,
      kind: "wake",
      origin: "task",
      ...(taskId ? { taskId } : {}),
      ...(toolUseId ? { toolUseId } : {}),
      ...(summary ? { summary } : {}),
      ...(status ? { status } : {}),
      text: t,
    },
  ];
}

/**
 * 这一轮**跑完了吗**——实时收到 `task_notification` 时判它**开没开新一轮**：
 * 没开就一条 Item 都不造，只把结论折进工具卡片（见 `applyTaskEvent`）。
 *
 * 判据本体在 `lib/turnBounds.turnSettledByResult`，**别在这里再写一遍**：那份是三处
 * 消费方（本文件、`stampTurnUsage`、`lib/process.turnSpans`）共用的唯一一份。
 *
 * 这份判据以前在本文件里独立实现过一次，写错了两处，界面上就是「插话之后凭空冒出一条
 * 唤醒条 + 这一轮被劈成两段」（截图复现过）：
 *   ① 倒序扫描时 `lastActivity` 每遇到一条内容都重新赋值、没有 break，循环结束时留下的是
 *      **下标最小**的那条，于是 `lastResult > lastActivity` 几乎恒真——「同一轮里 result
 *      落在中间、后面又跑了正文/工具」从来没被挡住，全靠下面那道「前台工具还挂着」兜；
 *   ② 往前找轮头会**穿过插话气泡**（`isTurnHead` 对 `interjected` 返回 false，这是对的），
 *      于是插话打断本轮的**交棒 result** 被当成本轮收尾。后台任务卡（`task: true`）又被
 *      明确排除在「前台工具还挂着」之外，两条防线一起漏，后台命令回报时就必然切轮。
 */
function currentTurnSettled(items: Item[]): boolean {
  return turnSettledByResult(items);
}

/**
 * 这次工具调用是不是「任务」（会发 `system/task_*`、跑完由通知收尾，而不是
 * 由 tool_result 收尾）。
 *
 * 只有两类：Agent 工具（子代理），以及带 `run_in_background` 的 Bash / MCP 调用。
 * **两类都要看入参**：MCP 工具被插话挪到后台时也是任务（
 * `MCP tool "…" was moved to the background as task …`），而它在名字上与普通
 * MCP 调用毫无区别。
 */
export function isTaskCall(name: string, input: unknown): boolean {
  if (isAgentTool(name)) return true;
  const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  return rec?.run_in_background === true;
}

/** 取 `<tag>…</tag>` 里的文本（任务通知是一份扁平 XML，不需要通用解析器）。 */
function tagValue(text: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return m?.[1]?.trim() || undefined;
}

/**
 * 转录回放之后，用后端下发的子代理状态（`subagents[]`，来自 `subagents/*.jsonl`
 * 与 `meta.json`）结算 Agent 卡片。
 *
 * 两件事，缺一件就是一类用户可见的症状：
 *
 * ① **收尾**：主转录里**没有** `system/task_*` 行，后台子代理的结论只靠
 *    `<task-notification>` 那条 user 行；而被中断（TaskStop）的子代理**根本不写通知**，
 *    于是重开对话后它们永远停在 `running`——页头上一直转圈（截图复现过）。
 *    **只把 `running` 收成 `stopped`，不改其它状态**：`finished` 只说明「claude 收尾了」，
 *    不说明成功。能拿到通知的早就被 `applyTaskNotification` 标成
 *    completed/failed/stopped 了，这里轮到的一定是「收尾了但没有通知」——中断、进程被杀、
 *    或通知帧丢了。统一记「已停止」，比猜成「完成」（绿点）诚实。
 *
 * ② **补身份与累计用量**：**卡片上还没有 `subagent` 时也要建一份**（用户报过的三个
 *    症状是同一个根因）。运行中的子代理，`subagent` 只可能来自两处：实时 `task_*` 帧
 *    （重进前端时早过去了）与 Agent 的 `tool_result`（**子代理结束才写进转录**）。
 *    所以重进前端、子代理还在跑时，回放到那张卡时它身上什么都没有，而界面上
 *    「子智能体 N」计数（`subagentEntries`）、「查看对话」（`sub?.agentId`）、
 *    「停止」（`sub?.taskId`）、用量（`sub?.usage`）**全都读 `subagent`**——
 *    于是整块一起消失，直到子代理吐出下一帧才突然出现，而且累计用量从 0 重新算。
 *    后端这份 `states` 本来就有 `agent_id` / `tool_use_id` / `total_tokens`，
 *    足够把卡片补成完整的一份。
 */
/**
 * 把「后端知道、但消息流里没有卡片」的子代理补成占位卡片。
 *
 * 为什么需要：`settleSubagents` 只能给**已有卡片**补状态，而页头的子代理列表
 * （`subagentsOnly`）是从消息流里的 Agent 卡片推导的。打开一条老对话时拿到的是
 * **分页转录**（默认最近 8 轮），发起子代理的那次 Agent 调用很可能在更早的页里
 * ——于是页头那个「子智能体 N」入口整个不出现，翻到更早的那一页才冒出来。
 *
 * 后端 `/api/history/subagent-usage` 是按 `subagents/*.jsonl` 枚举的，**与分页无关**，
 * 所以它知道全部子代理。这里按它补一张占位卡（`placeholder: true`，与
 * `applyTaskEvent` 造的那种同形），`settleSubagents` 随后会把状态折进去。
 *
 * **只在回放路径用**：实时流里 Agent 的 `tool_use` 一定会自己到，凭空补卡会让
 * 同一张卡出现两次（或者 timing 早于真实调用）。
 */
export function seedMissingSubagents(
  items: Item[],
  states:
    | ReadonlyArray<{
        agent_id: string;
        tool_use_id?: string;
        description?: string;
        /** 这次调用根本没起来（没有转录目录，CLI 直接回 is_error）。 */
        failed?: boolean;
        /** `<task-notification>` 的结论（后端整份扫描时记下的）。 */
        status?: string;
        /** 发起这次调用的时刻（unix 毫秒）。 */
        started_at?: number;
      }>
    | undefined,
  at: number,
): Item[] {
  if (!states || states.length === 0) return items;
  // 已有的子代理身份：agent_id 与 tool_use_id 两套都收（老卡片可能只有其中一套）。
  const knownAgents = new Set<string>();
  const knownTools = new Set<string>();
  for (const it of items) {
    if (it.kind !== "tool") continue;
    if (it.toolUseId) knownTools.add(it.toolUseId);
    if (it.subagent?.agentId) knownAgents.add(it.subagent.agentId);
    if (it.subagent?.taskId) knownAgents.add(it.subagent.taskId);
  }

  const extra: Item[] = [];
  for (const s of states) {
    // **失败的那条没有 agent_id**（CLI 只回了 is_error），只能靠 tool_use_id 认。
    // 以前这里 `if (!s.agent_id) continue` 把它整条跳过了——那正是「页头列表少
    // 一个子代理」的另一半原因。
    if (!s.agent_id && !(s.failed && s.tool_use_id)) continue;
    if (s.agent_id && knownAgents.has(s.agent_id)) continue;
    if (s.tool_use_id && knownTools.has(s.tool_use_id)) continue;
    // 身份键：有 agentId 用 agentId，没有（失败）用 tool_use_id 占位，
    // 这样 `subagentEntries` 的去重键非空、卡片能进列表。
    const key = s.agent_id || s.tool_use_id || "";
    // **状态以通知为准**：`failed` 只是「根本没起来」，有结论时用它——结论区分
    // 得了 completed 与 stopped/killed，而 `failed` 与「已收尾」都分不出。
    //
    // 这条不是锦上添花：`<task-notification>` 落在哪一页是随机的，翻出窗口之后
    // 这里就是唯一知道「它到底跑成没有」的地方（用户截图：三个跑完的子代理，
    // 灯不是绿的）。
    const status = NOTIFY_STATUS[s.status ?? ""] ?? (s.failed ? "failed" : "running");
    extra.push({
      id: nextId(),
      seq: 0, // 下面统一重排
      // 发起时刻：后端从主转录那条 `tool_use` 上取。**不能拿 `at`**——那是「这一页
      // 最后一行」的时刻，用它算运行时长会得到 0 秒或负数（截图里的 `41.7M/0s`）。
      ts: s.started_at && s.started_at > 0 ? s.started_at : at,
      kind: "tool",
      toolUseId: s.tool_use_id ?? "",
      // 名字必须是 Agent：`subagentEntries` 靠 `isAgentToolName(it.name)` 判角色，
      // 而卡片本身也要有 `subagent` 才会进页头列表。
      name: "Agent",
      input: s.description ? { description: s.description } : {},
      subagent: {
        taskId: s.agent_id || key,
        // 失败的没有 agentId：留空表示「没有可查看的子代理对话」，
        // `AgentBody` 的 `sub?.agentId &&` 门会挡住那颗按钮。
        ...(s.agent_id ? { agentId: s.agent_id } : {}),
        status,
      },
      task: true,
      placeholder: true,
    });
  }
  if (extra.length === 0) return items;
  // 接在**最前面**：这些子代理都比当前这一页更早（它们不在页里才需要补），
  // 摆到尾部会让它们看起来是刚刚才发起的。
  const out = [...extra, ...items];
  return out.map((it, index) => (it.seq === index ? it : { ...it, seq: index }));
}

export function settleSubagents(
  items: Item[],
  states:
    | ReadonlyArray<{
        agent_id: string;
        tool_use_id?: string;
        description?: string;
        finished: boolean;
        tokens?: number;
        total_tokens?: number;
        ended_at?: number;
        /** 这次调用根本没起来（见 seedMissingSubagents 的说明）。 */
        failed?: boolean;
        /** `<task-notification>` 的结论（见 SubagentState.status）。 */
        status?: string;
      }>
    | undefined,
): Item[] {
  if (!states || states.length === 0) return items;
  const byAgent = new Map<string, (typeof states)[number]>();
  const byTool = new Map<string, (typeof states)[number]>();
  for (const s of states) {
    if (s.agent_id) byAgent.set(s.agent_id, s);
    if (s.tool_use_id) byTool.set(s.tool_use_id, s);
  }
  let changed = false;
  const out = items.map((it) => {
    if (it.kind !== "tool") return it;
    // 卡片上还没有 `subagent` 时，只有**确实是子代理调用**的那些才该补：
    // `states` 是按子代理转录枚举的，凭 `tool_use_id` 认领一张普通的 Bash 卡
    // 等于给后台命令凭空造一个「子代理」（见 `isTaskCall` / `subagentEntries`）。
    // `Skill` 也要认：`context: fork` 的技能由 CLI 跑成一个真正的子代理，它的
    // `task_started.tool_use_id` 就是那次 Skill 调用的 id（见 `forkedSkillSubagent`）。
    if (!it.subagent && !isAgentTool(it.name) && it.name !== "Skill") return it;
    const sub: SubagentInfo = it.subagent ?? { taskId: "", status: "running" };
    const state =
      (sub.agentId !== undefined ? byAgent.get(sub.agentId) : undefined) ??
      (sub.taskId !== "" ? byAgent.get(sub.taskId) : undefined) ??
      byTool.get(it.toolUseId);
    if (!state) return it;
    let next = sub;
    // 补身份：从 `states` 认领到的就是这张卡对应的子代理。`taskId` 与 `agentId`
    // 在 claude 那边是同一个值（`task_id 就是 agentId`，见 AGENTS 4.8）。
    if (!next.agentId && state.agent_id) next = { ...next, agentId: state.agent_id };
    if (!next.taskId && state.agent_id) next = { ...next, taskId: state.agent_id };
    if (!next.description && state.description) next = { ...next, description: state.description };
    // forked skill 的子代理没有 `task_started` 可回放（转录里没有 system 行），
    // 补上 `local_agent` 才能被页头列表 / 轨迹 / 后台操作分流认出是子代理。
    if (!next.taskType && it.name === "Skill") next = { ...next, taskType: "local_agent" };
    // **启动失败的不算「已停止」**：`failed` 是「它根本没跑起来」，而 `stopped` 是
    // 「跑过、被中断」。两者在界面上一个是红点、一个是主题色点，不能混。
    // （`state.failed` 由后端从主转录的 Agent 调用里补出来，见 history.mergeAgentCalls。）
    //
    // **有通知结论时一律以结论为准**（`completed` / `failed` / `stopped` …）：这是
    // 唯一说得出「到底跑成没有」的地方，而 `finished` 只是「它不会再产出内容」的
    // 保守值。以前只知道 `finished`，于是三个早就跑完的子代理在重开对话后全都变成
    // 「已停止」——灯不绿（用户截图报的）。结论现在由后端整份扫描时记下、随页下发
    // （见 `SubagentState.Status`），与分页无关。
    const outcome = NOTIFY_STATUS[state.status ?? ""];
    if (outcome) {
      if (next.status !== outcome) next = { ...next, status: outcome };
    } else if ("failed" in state && state.failed === true) {
      if (next.status !== "failed") next = { ...next, status: "failed" as const };
    } else if (state.finished && next.status === "running") {
      next = { ...next, status: "stopped" as const };
    }
    // 用量/收尾时刻在**重启之后**只能从子代理转录恢复：后台子代理的 usage 只在
    // stdout 的 task_notification 里，而主转录那条 <task-notification> 不带 <usage>。
    //
    // **两种口径分开存**（见 SubagentInfo.usage 的注释）：
    //   - `totalTokens` 是「最后一次请求」，CLI 的进度帧与结束通知给的就是它；
    //   - `consumedTokens` 是累计消耗，只有从转录整份扫才拿得到，界面上要的是它。
    //
    // 累计值**以后端这份为准**：实时跑着时只能在收到 `task_progress` 的那一刻累加，
    // 而没有工具调用的纯思考请求一条进度帧都不发，那些 token 实时路径根本数不到
    // （实测同一份子代理：实时累加 236K vs 转录真值 252K）。所以只要后端给出了
    // `total_tokens` 就覆盖掉估算值——它不是「另一份同源副本」，是更全的那一份。
    //
    // **跑着的时候也要覆盖**：重进前端之后实时那份是从 0 开始累加的，
    // 留着它就会看到「重进一次，消耗从 213K 掉回 5K」（用户截图报的就是这个）。
    const usage = next.usage;
    const patch: Partial<NonNullable<SubagentInfo["usage"]>> = {};
    if (state.tokens !== undefined && state.tokens > 0 && !usage) patch.totalTokens = state.tokens;
    if (state.total_tokens !== undefined && state.total_tokens > 0) {
      // 累计消耗只增不减：实时估算是按进度帧逐条累加的，后端扫转录时磁盘可能还差
      // 刚结束的那一次请求没落盘；直接覆盖会让数字回缩（用户报的「刷新后变少」）。
      // 后端那份更全时照常抬上去（实时估算数不到纯思考请求）。
      const consumed = Math.max(usage?.consumedTokens ?? 0, state.total_tokens);
      // 数值没变就不写：运行期间定时轮询每 4 秒拉一次，无条件换对象会让整页跟着
      // 重渲染（`refreshSubagentUsage` 按 `next === cur` 决定是否 setState）。
      if (consumed !== usage?.consumedTokens) patch.consumedTokens = consumed;
    }
    if (Object.keys(patch).length > 0) {
      next = { ...next, usage: { totalTokens: 0, ...usage, ...patch } };
    }
    if (state.ended_at !== undefined && state.ended_at > 0 && next.endedAt !== state.ended_at) {
      next = { ...next, endedAt: state.ended_at };
    }
    if (next === sub) return it;
    changed = true;
    return { ...it, subagent: next };
  });
  return changed ? out : items;
}

/**
 * `task_*` 帧上的状态词归一。
 *
 * **必须认全 `NOTIFY_STATUS` 那张表**（`killed` / `cancelled` / `error` ...）：实时帧上
 * 后台命令被 TaskStop 杀掉时给的是 `killed`，只认那四个规范值的话状态被当成「认不出」
 * 保留旧值，卡片就停在「运行中」、`wakeLabel` 说「已返回」——而刷新之后走
 * `applyTaskNotification` 的同名表变成「已停止」。同一件事两个说法。
 */
function subagentStatus(v: unknown): SubagentInfo["status"] | undefined {
  return typeof v === "string" ? NOTIFY_STATUS[v] : undefined;
}

const TASK_SUBTYPES = new Set(["task_started", "task_progress", "task_updated", "task_notification"]);

/**
 * 把 system/task_* 事件折进对应的 Agent 工具卡片。
 *
 * 实测（2.1.325）：task_started 带 tool_use_id + description + subagent_type + spawn_depth，
 * task_updated 只带 task_id 与 patch，task_notification 带 status + summary + usage。
 * 三者都可能比工具卡片先到（后台任务），所以找不到卡片时按 tool_use_id 先造一张占位卡。
 */
export function applyTaskEvent(items: Item[], m: Raw, at: number): Item[] | undefined {
  const subtype = str(m.subtype);
  if (!TASK_SUBTYPES.has(subtype)) return undefined;
  const taskId = str(m.task_id);
  if (!taskId) return undefined;
  // **子代理自己发起的任务不能进主消息流**（实测 2.1.334）。
  //
  // 一条跑得稍久的 Bash（这里 6 秒就够了）在子代理内部执行时，CLI 会同样发一套
  // `task_started` / `task_notification`，帧上带 `owned_by_subagent: true` 与
  // `parent_task_id`，而 `tool_use_id` 指向**子代理里那次 tool_use**。那条 tool_use
  // 属于子代理桶、永远不在主消息流里，于是按 tool_use_id 找不到卡片 → 走下面「先造一张
  // 占位卡」的分支，主对话里就凭空长出几行「创建子智能体 Quantify title size…」。
  // 它们点开是空的（不是真的子代理、没有转录），用户看到的就是「子代理的运行命令
  // 出现在主对话里」。
  //
  // 判据只认 CLI 自己的 `owned_by_subagent`：位置也靠不上（system 帧不带
  // parent_tool_use_id，实测一律是 null），按「卡片找不到」猜又会误杀真正的占位卡。
  if (m.owned_by_subagent === true) return items;
  const toolUseId = str(m.tool_use_id);

  let out = items;
  let index = out.findIndex(
    (it) =>
      it.kind === "tool" &&
      ((toolUseId !== "" && it.toolUseId === toolUseId) || it.subagent?.taskId === taskId),
  );
  if (index < 0) {
    // task_updated 没有 tool_use_id：此时卡片一定已经在列表里，找不到就忽略。
    if (!toolUseId) return items;
    const description = str(m.description);
    const prompt = str(m.prompt);
    const type = str(m.subagent_type);
    // 占位卡的**名字只能是猜的**：`task_started` 不带工具名，这里先按 `Agent` 立一张
    // （真正的 `tool_use` 到达时会把 `name` / `input` / `task` 一起覆盖掉）。
    // 但**不能因此把它当成子代理**：`task: true` 让收尾判定知道它是任务卡，
    // 角色判定则看 `taskType` 与覆盖之后的工具名（见 `isSubagentTask`）。
    out = [
      ...out,
      {
        id: nextId(),
        seq: seqOf(out),
        ts: at,
        kind: "tool",
        toolUseId,
        name: "Agent",
        input: { description, prompt, subagent_type: type },
        subagent: { taskId, status: "running" },
        task: true,
        // 占位卡：真正的 tool_use 还没到，时间戳是 task 事件的时刻（不是请求落盘）。
        placeholder: true,
      },
    ];
    index = out.length - 1;
  }

  const item = out[index] as Extract<Item, { kind: "tool" }>;
  const prev: SubagentInfo = item.subagent ?? { taskId, status: "running" };
  const next: SubagentInfo = { ...prev, taskId, agentId: prev.agentId ?? taskId };

  if (subtype === "task_started") {
    next.type = str(m.subagent_type) || prev.type;
    next.taskType = str(m.task_type) || prev.taskType;
    next.description = str(m.description) || prev.description;
    next.prompt = str(m.prompt) || prev.prompt;
    if (typeof m.is_backgrounded === "boolean") next.background = m.is_backgrounded;
    next.spawnDepth = int(m.spawn_depth) ?? prev.spawnDepth;
  } else if (subtype === "task_progress") {
    // 运行中的进度：更新用量与「一行进度」，状态保持 running。
    //
    // 两行文字各有来源，**不能只取 summary**：
    //   - `summary` 是模型生成的进度摘要（initialize 的 `agentProgressSummaries`），
    //     语义最好，但它需要一次额外的模型请求、CLI 把整份子代理上下文 fork 进去。
    //     实测 2.1.330 + 自建中转：模型无视提示词里的 "Do not use tools" 直接调工具，
    //     那一次请求白花、一个子代理跑到底 `summary` 一条都没有（4 次尝试全空）。
    //   - `description` + `last_tool_name` 是 CLI 自己的活动描述，随每次工具调用变，
    //     不花请求、从不缺席（`"Reading b.txt"` / `Bash`）。它是唯一可靠的兜底。
    // 只认 summary 的话，页头上那一行在多数中转上是永久空的。
    next.summary = str(m.summary) || prev.summary;
    const description = str(m.description);
    const lastTool = str(m.last_tool_name);
    // 只有真的换了活动才写：这条帧每次工具调用都会来，秒数还一直变，
    // 无脑覆盖会让 React 每帧都认为对象变了。
    if (description && description !== prev.progressText) {
      next.progressText = description;
      next.progressTool = lastTool || undefined;
    } else if (lastTool && !prev.progressTool) {
      next.progressTool = lastTool;
    }
    const usage = asRecord(m.usage);
    if (usage) {
      const total = int(usage.total_tokens) ?? 0;
      const tools = int(usage.tool_uses) ?? 0;
      next.usage = {
        totalTokens: total,
        toolUses: tools,
        durationMs: int(usage.duration_ms) ?? 0,
        // **实时累计**：CLI 的 `total_tokens` 只是「最后一次请求的上下文有多大」，
        // 直接报它会把一个大任务说成「只花了 10K」（实测 97 次请求的真实消耗是
        // 单次的 70 倍）。这里按 `total_tokens` 的变化把它累加成用户要看的那份。
        //
        // **别拿 `tool_uses` 的增长当请求信号**：它是工具调用数（一条消息里可以
        // 并行好几个 tool_use），同一请求的多条进度帧里它会涨而 `total_tokens`
        // 不变；按它累加会把一次请求算好几遍。
        //
        // 与后端扫转录的权威值差几个百分点（没有工具调用的纯思考请求不发进度帧，
        // 那些 token 这里数不到：实测 236K vs 252K）。跑到结束时后端那份会接上来
        // （见 `settleSubagents`），这里只负责「跑着的时候别显示得太离谱」。
        consumedTokens: accumulateConsumed(prev.usage, total),
      };
    }
  } else if (subtype === "task_updated") {
    const patch = asRecord(m.patch) ?? {};
    next.status = subagentStatus(patch.status) ?? prev.status;
  } else {
    next.status = subagentStatus(m.status) ?? prev.status;
    next.summary = str(m.summary) || prev.summary;
    next.outputFile = str(m.output_file) || prev.outputFile;
    // **`task_type` 不是只有 `task_started` 才带**：前台命令（CLI 2.1.332 实测，
    // 一条普通的 `npx vitest run`）可能根本没有 `task_started`，只有一条
    // `task_notification`，`task_type` 就挂在这一条上。不读它，
    // `wakeSummaryFor` 只能按「缺 taskType = 子代理」兜底，于是一条前台 Bash
    // 在界面上变成「子代理「跑全部前端测试」已完成」（用户截图指出）。
    next.taskType = str(m.task_type) || prev.taskType;
    const usage = asRecord(m.usage);
    if (usage) {
      const total = int(usage.total_tokens) ?? 0;
      next.usage = {
        totalTokens: total,
        toolUses: int(usage.tool_uses) ?? 0,
        durationMs: int(usage.duration_ms) ?? 0,
        // 结束通知里的 `total_tokens` 同样是「最后一次请求」，不是累计；
        // 跑着的过程中已经按进度帧累加过（见 task_progress 分支），保留那份更大的。
        consumedTokens: Math.max(prev.usage?.consumedTokens ?? 0, total) || undefined,
      };
    }
  }

  const folded = [...out.slice(0, index), { ...item, subagent: next }, ...out.slice(index + 1)];

  // `task_notification` 只有在**它真的开了一轮**时才是轮首，才需要留一条 `wake`。
  //
  // 转录里它是 CLI 注入的一条 user 行（`<task-notification>…`），走
  // `applyTaskNotification` 造 wake；但**实时流里没有那条 user 行**（实测 2.1.330：
  // 整份 stdout 里一次都没出现，它只落进磁盘转录）。只在实时侧漏掉它，界面上就是
  // 「刷新之后才多出那块『已完成』的触发条，而且轮次计数从 1 变 2」。
  // 实时唯一的那份信号就是这条 `system/task_notification`（帧序：notif → 新 init →
  // 唤醒轮的正文 → result），所以在这里补一条等价的 wake，两条路径各自造同一种 Item。
  //
  // **回合还在跑的时候什么都不造**（用户报过三次，最近一次截图里过程中间横着两条
  // 只剩「已完成」的框）：CLI 会把进行中到来的通知**吸收进当前回合**（转录里
  // `queue-operation` 的 `remove` 记的是 `reason: "absorbed_mid_turn"`——全库实测
  // 52 条通知全是它），既不切轮、也不递增 turnIndex，磁盘上根本不是 user 行
  // （只留一条 `queued_command` attachment，我们不渲染）——所以刷新之后它们凭空消失，
  // 与实时对不上。**「刷新会自动消失的东西」就是不该在实时流里造出来的东西。**
  //
  // 也不做「轮内一行轻量标记」那种折中（试过）：用户需要的信息在别处已经有了——
  // ① 上面 `folded` 已经把 status / usage / summary 折进了那张工具卡片，过程里本来
  // 就有一行「运行命令 … / 完成」/「Background agent test / 完成」；
  // ② 子代理还能点开看对话；
  // ③ 页头的「后台操作 N」「子智能体 N」在它跑着的时候一直都在。
  // 再往正文里插一行，无论有没有边框都是同一句话的第三遍——连排几条时尤其像噪音。
  //
  // 判据是「这一轮此刻收尾了没有」，与 `process.turnSpans` 的 `settledByResult` 同口径。
  if (subtype === "task_notification") {
    // **`stopped` 不产生任何消息项**：它来自手动停止 / 上个会话残留任务的补发，
    // CLI 之后并没有开新一轮（实测 2.1.337：只有 task_updated、task_notification、
    // background_tasks_changed，没有新 init、正文、result）。给它造 wake 会在界面
    // 上多出一个「后台命令已停止」的框、轮次也多一格（用户多次截图）。
    //
    // 也**不做灰条**（试过，撤掉）：这条通知只在实时流里有，CLI 不往转录写对应的
    // user 行（实测：停掉两条命令，转录里一条记录都没有）。于是灰条「刷新之后就
    // 消失」——正是本文件上面那条原则要避免的东西：刷新会自动消失的东西，就不该
    // 在实时流里造出来。停掉的信息在工具卡片的 `subagent.status` 上已经有了。
    if (str(m.status) === "stopped") return folded;
    // 这一轮还在跑 → 吸收进当前回合：只保留折进卡片的那份结果，不产生任何消息项。
    //
    // **判的是 `out`（折叠前）而不是 `folded`**：折叠这一步刚给这张卡挂上
    // `subagent`，而「前台工具还在跑」的判据要排除任务卡本身（见
    // `turnSettledByResult`）——拿折叠后的列表去判，这条通知永远看不见那张卡
    // 还挂着，于是照旧切轮。
    if (!currentTurnSettled(out)) return folded;
    const summary = str(m.summary);
    const status = subagentStatus(m.status) ?? next.status;
    // 名字的取法**要跟转录回放一致**，否则同一个子代理实时叫「已完成」、
    // 刷新之后才变成「子代理「Background sleep test」已完成」（用户截图复现）。
    // 回放那边 CLI 写的是 `Agent "名字" finished` 模板；实时帧的 `summary`
    // 对后台子代理常常是空串（二进制里就是 `summary: o?.summary ?? ""`），
    // 所以按 `wakeLabel` 认得的模板形状从卡片补一个——
    // 回放读的是同一个 `description`（Agent 的 tool_use 入参一直带着它），
    // 两边摘出来的名字因此必然一致。
    const wakeSummary = wakeSummaryFor(next, summary, item.input, item.name);
    return [
      ...folded,
      {
        id: nextId(),
        seq: seqOf(folded),
        ts: at,
        kind: "wake",
        origin: "task",
        taskId,
        ...(toolUseId ? { toolUseId } : {}),
        ...(wakeSummary ? { summary: wakeSummary } : {}),
        ...(status ? { status } : {}),
        // 实时流没有通知原文，点开也没有正文可看——留空串，渲染侧据此不摆那个展开区。
        text: "",
      },
    ];
  }

  return folded;
}

/**
 * 实时 `task_notification` → 触发条那一行的 `summary`，**形状与转录回放一致**。
 *
 * 两边的输入不一样，但必须产出同一种模板，否则同一个子代理在实时与刷新后长得不同：
 *   - **转录回放**：CLI 写进 jsonl 的 `summary` 是 `Agent "名字" finished`
 *     （后台命令是 `Background command "…" completed (exit code 0)`），名字就在引号里；
 *   - **实时帧**：同一个字段对后台子代理**常常是空串**（二进制里是
 *     `summary: o?.summary ?? ""`），或者是几千字的报告全文。
 *
 * 名字的唯一可靠来源是**卡片上的 `description`**（Agent 的 `tool_use` 入参一直带着它，
 * `task_started` 也会给），回放那边读的也是同一个值——所以按模板形状拼出来，
 * 两边摘出的名字必然相同。
 *
 * 只保留第一行前 40 字，避免把整份报告塞进 Item 常驻内存。
 */
function wakeSummaryFor(sub: SubagentInfo, live: string, input?: unknown, toolName?: string): string {
  // **实时帧已经给了一个像模板的 summary 时直接用它。**
  //
  // 以前一律重新拼：名字取卡片上的 description，取不到就 `firstLine(live)`——
  // 而 `live` 本身就是整句 `Background command "sleep 20" completed (exit code 0)`，
  // 于是拼出来是
  // `Background command "Background command "sleep 20" completed " completed (exit code 0)`，
  // `wakeLabel` 摘引号时只拿到半句，界面上显示成「后台命令「Background command 」已完成」
  // （截图复现过）。有现成的模板就不要重拼。
  const liveTrimmed = live.trim();
  if (/^(?:Agent|Background command|Background shell command|Background agent|MCP task|Remote task)\b/i.test(liveTrimmed)) {
    return liveTrimmed;
  }
  // 卡片上的 `description` 来自 `task_started`，而**后台子代理可能一条 task_started
  // 都没有**（它由 Agent 的 tool_use 直接起）。所以还要回落到那条 tool_use 的入参——
  // 转录回放读的也正是入参（`subagentEntries` 同一套兜底），两边才对得上。
  //
  // MCP 调用再退一档到**工具名自己**：实时帧的 `summary` 为空、卡片上也没有
  // `description`（它的入参是 `{url}` 之类，本来就没有描述），而回放那份 summary
  // 带着 `(ccweb-web/web_fetch)`。少了这一档，同一条任务实时只剩一句「已完成」、
  // 刷新之后才出现名字——又一种「刷新就变样」。
  const raw =
    (sub.description || inputDescription(input) || sub.type || "").trim() ||
    mcpToolRef(toolName) ||
    firstLine(liveTrimmed);
  const short = raw.split("\n").find((line) => line.trim())?.trim().slice(0, 40) ?? "";
  if (!short) return "";
  // **角色词必须走 `isSubagentTask`，与页头列表同一份判据**（踩过两次）：
  //   ① 只看 `background` 时，`run_in_background` 的 Bash 会被叫成「子代理」——
  //      两者都带 `is_backgrounded`，靠它根本分不开；
  //   ② 只看 `taskType` 时，实时帧上常常没有这个字段，于是一条被挪到后台的 MCP
  //      调用（`MCP tool "…" was moved to the background as task …`）也成了
  //      「子代理「MCP task …」已完成」——它没有对话可看，刷新之后还会消失，
  //      因为转录里根本没有那一帧。
  // 现在判据里还看「这张卡是不是 `Agent` / `Task` 起的」（`toolName`），
  // 缺 `taskType` 时就不再靠猜。用户的原话：「只有能显示在子代理列表里的才是
  // 真正的子代理」——两处必须给出同一个答案。
  //
  // 也**不能沿用 `live`**：实时帧对后台子代理常常是空串，对别的任务给的是报告全文，
  // 直接摆上去既不稳定也不是模板形状。
  if (!isSubagentTask(sub.taskType, isAgentTool(toolName ?? ""))) {
    // MCP 任务的模板与后台命令不同（`MCP task <id> (<工具名>) completed.`），
    // 落到后台命令那一档的话，标签会写成「后台命令「ccweb-web/web_fetch」已完成」，
    // 而刷新之后又变成「MCP 调用…」。`taskId` 在这里一定非空（`applyTaskEvent` 开头
    // 就挡掉了没有 `task_id` 的帧），所以不写兜底值。
    if (sub.taskType === "mcp_task" || (toolName ?? "").startsWith("mcp__")) {
      return `MCP task ${sub.taskId} (${short}) ${statusWord(sub.status)}.`;
    }
    return `Background command "${short}" ${commandStatusWord(sub.status)}`;
  }
  return sub.background ? `Background agent "${short}" finished` : `Agent "${short}" finished`;
}

/** 收尾状态对应的过去式（只在重建模板时用；`wakeLabel` 自己按 `status` 说中文）。 */
function statusWord(status: SubagentInfo["status"] | undefined): string {
  if (status === "failed") return "failed";
  if (status === "stopped") return "was stopped";
  return "completed";
}

/** 后台命令那一档的收尾词：真实模板是 `completed (exit code 0)` / `was stopped`。 */
function commandStatusWord(status: SubagentInfo["status"] | undefined): string {
  if (status === "failed") return "failed";
  if (status === "stopped") return "was stopped";
  return "completed (exit code 0)";
}

/**
 * `mcp__<服务>__<工具>` → `<服务>/<工具>`（CLI 自己的模板就是这个写法）。
 *
 * 不是 MCP 工具名时返回空串，交给调用方继续往下退。
 */
function mcpToolRef(toolName: string | undefined): string {
  if (!toolName || !toolName.startsWith("mcp__")) return "";
  const parts = toolName.split("__");
  if (parts.length < 3) return "";
  return `${parts[1]}/${parts.slice(2).join("__")}`;
}

/** 从 Agent 的 tool_use 入参里取任务描述（`task_started` 缺失时的唯一来源）。 */
function inputDescription(input: unknown): string {
  const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  const v = rec?.description;
  return typeof v === "string" ? v : "";
}

/** 取第一段非空文本（报告全文只在第一行有意义）。 */
function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim()) ?? "";
}

/**
 * 实时累计用量：`task_progress` 的 `total_tokens` 是「这次请求的上下文」，
 * 每次请求只该加一次。
 *
 * **不能用 `tool_uses` 的增长当请求切换信号**：实测 CLI 的 `tool_uses` 是
 * **工具调用数**（转录里 `tool_use` 块的总数；最终通知的 50/117/118 与 30/52/59
 * 次请求一一对不上），一条 assistant 消息里并行发 5 个 Read 会让它在同一次请求的
 * 多条进度帧里往上跳，而这几帧的 `total_tokens` 是同一个数——按 `tool_uses` 累加
 * 就会把同一次请求的上下文重复算好几遍（截图里 7.4M / 4.5M，刷新后被后端真值
 * 6.6M / 3.9M 修正，表现为「刷新后用量变少」）。
 *
 * 改成按 `total_tokens` 是否变化来认新请求：同一请求的多帧总数不变，不重复加；
 * 新请求的上下文随对话增长必然是一个新值。`total_tokens <= 0`（没拿到用量）时
 * 保持原值；即使偶发两次相邻请求总数恰好相等，也只是少估一次，后端会在回合结束时
 * 用转录真值补齐。
 */
function accumulateConsumed(
  prev: SubagentInfo["usage"] | undefined,
  total: number,
): number | undefined {
  const before = prev?.consumedTokens ?? 0;
  if (total <= 0) return before > 0 ? before : undefined;
  // 同一请求的后续帧（并行工具逐个完成）：上下文总数没变，不再累加。
  if (before > 0 && prev?.totalTokens === total) return before;
  return before > 0 ? before + total : total;
}

/**
 * 判断一条帧是否产生于子代理内部。
 *
 * 打开 --forward-subagent-text 后，子代理的正文/思考会带着 parent_tool_use_id 与
 * agent_id 混在同一个 stdout 里；store 必须把它们分流到子代理视图，
 * 否则子代理说的话会糊进主对话（和转录里过滤 isSidechain 是同一类问题）。
 */
export function subagentFrame(msg: unknown): { agentId: string; toolUseId: string } | undefined {
  const m = asRecord(msg);
  if (!m) return undefined;
  const toolUseId = typeof m.parent_tool_use_id === "string" ? m.parent_tool_use_id : "";
  if (!toolUseId) return undefined;
  const agentId = typeof m.agent_id === "string" && m.agent_id ? m.agent_id : toolUseId;
  return { agentId, toolUseId };
}

/** tool_progress 只更新卡片上的「已跑 N 秒」，不产生新消息。 */
export function applyToolProgress(items: Item[], m: Raw): Item[] {
  const toolUseId = str(m.tool_use_id);
  const elapsed = int(m.elapsed_time_seconds);
  if (!toolUseId || elapsed === undefined) return items;
  // 子代理正在重试（`subagent_retry`）：不带这条的话，重试期间卡片上的秒数照走，
  // 用户只看到「跑了很久」，看不出是在重试、第几次、为什么。
  const retry = asRecord(m.subagent_retry);
  const retryNote = retry
    ? [
        `重试第 ${int(retry.attempt) ?? 1}${int(retry.max_retries) !== undefined ? `/${int(retry.max_retries)}` : ""} 次`,
        int(retry.error_status) !== undefined ? `HTTP ${int(retry.error_status)}` : "",
        str(retry.error_category),
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  return items.map((it) =>
    it.kind === "tool" && it.toolUseId === toolUseId
      ? { ...it, progress: elapsed, ...(retryNote ? { progressNote: retryNote } : {}) }
      : it,
  );
}

const AGENT_ID_RE = /\bagentId:\s*([A-Za-z0-9_-]{1,128})/;

const SUBAGENT_USAGE_RE =
  /<usage>[\s\S]*?subagent_tokens:\s*(\d+)[\s\S]*?tool_uses:\s*(\d+)[\s\S]*?duration_ms:\s*(\d+)[\s\S]*?<\/usage>/;

/**
 * 这个工具是不是「起子代理」的那一个。
 *
 * 只有它们才该长出 `subagent` 卡片信息：同一种 `<task-notification>` 也发给后台命令
 * （`Bash` + `run_in_background`）与 MCP 调用，按它给所有工具卡片补子代理字段，
 * 页头的「子智能体 N」就会混进一堆后台命令。
 */
export function isAgentTool(name: string): boolean {
  return name === "Agent" || name === "Task";
}

/**
 * `Skill`（`context: fork`）的 tool_result → 子代理身份。
 *
 * CLI 2.1.351+ 对 forked 技能回的结构化 `toolUseResult`：
 * `{ status: "forked", agentId: "a386…", commandName: "code-review", success: true }`。
 * 它是磁盘上唯一能把 `subagents/agent-<agentId>.jsonl` 挂回这张 `Skill` 卡片的线索
 * （它的 meta.json 没有 toolUseId / description，主转录里也没有 Agent 调用）。
 *
 * 不认它的话，刷新之后 `Skill` 卡上没有 `subagent`：页头列表里只剩一张由
 * `seedMissingSubagents` 补出来的假「创建子智能体 子代理」卡（位置在时间轴最底、
 * 状态「已停止」、耗时 00:00）。
 */
export function forkedSkillSubagent(
  structured: unknown,
  text: string,
  isError: boolean,
  input?: unknown,
): Partial<SubagentInfo> | undefined {
  const rec = asRecord(structured);
  if (!rec || str(rec.status) !== "forked") return undefined;
  const agentId = str(rec.agentId);
  if (!agentId) return undefined;
  const inp = asRecord(input) ?? {};
  const command = str(rec.commandName) || str(inp.skill) || str(inp.command);
  const description = command ? `/${command.replace(/^\/+/, "")}` : undefined;
  const background = /running in the background/i.test(text);
  const status: SubagentInfo["status"] = isError || rec.success === false ? "failed" : background ? "running" : "completed";
  return {
    agentId,
    taskId: agentId,
    taskType: "local_agent",
    status,
    ...(description ? { description } : {}),
    ...(background ? { background: true } : {}),
  };
}

/**
 * 后台子代理的 tool_result 是**启动回执**，不是结果：
 * `Async agent launched successfully. … agentId: … The agent is working in the background.`
 *
 * 它带 `agentId:` 却不带 `<usage>`——那是唯一能把「已启动」与「跑完了」区分开的信号。
 */
const ASYNC_LAUNCH_RE = /Async agent launched successfully/;

/**
 * 从 Agent 工具的 tool_result 里读回 agentId 与用量。
 *
 * 回放历史时只有这段文本（主转录里没有 task_* 行），「查看子代理对话」要靠它。
 *
 * **只有带 `<usage>` 才算跑完**：`run_in_background` 的 Agent 一启动就回一条
 * 只带 agentId 的回执，把它判成 completed 会让卡片一出现就是绿点，真实的
 * status/usage 稍后才随 `<task-notification>` 到达（见 applyTaskNotification）。
 *
 * **失败的那一次也必须有 `subagent`**（`isError`），哪怕它既没有 agentId 也没有
 * usage——例如并发子代理打满上限时 CLI 只回一句
 * `Concurrent subagent limit reached. …`。以前这里两者都没有就返回 undefined，
 * 于是那张卡片**永远不带 subagent**，三处消费者各猜一个答案：
 *   - 页头子代理列表（`subagents.ts` 要求 `it.subagent`）→ 永远不出现；
 *   - 详细卡片（`AgentCard` 走 `subagentStatusOf(undefined)`）→ 永远「运行中…」；
 *   - 紧凑行（`Agent` 注册项没有 status 字段，落到 `ToolShell` 的 isError 分支）
 *     → 显示「失败」。
 * 同一件事实三种说法，用户看到的就是「刷新前没有、刷新后出现了」。
 * 现在统一成「失败」，且因为有了 subagent，它也会进页头列表（可标红）。
 * `agentId` 留空表示「没有可查看的子代理对话」——`AgentBody` 的
 * `sub?.agentId &&` 门已经挡住那颗按钮。
 */
export function subagentFromResult(text: string, isError: boolean): Partial<SubagentInfo> | undefined {
  const idMatch = AGENT_ID_RE.exec(text);
  const usageMatch = SUBAGENT_USAGE_RE.exec(text);
  // 失败时即使认不出 agentId / usage 也要建一个：见上面那段。
  if (!idMatch && !usageMatch && !isError) return undefined;
  const launched = !usageMatch && ASYNC_LAUNCH_RE.test(text);
  const out: Partial<SubagentInfo> = {
    status: isError ? "failed" : launched ? "running" : "completed",
  };
  if (launched) out.background = true;
  if (idMatch) out.agentId = idMatch[1];
  if (usageMatch) {
    out.usage = {
      totalTokens: Number(usageMatch[1]),
      toolUses: Number(usageMatch[2]),
      durationMs: Number(usageMatch[3]),
    };
  }
  return out;
}
