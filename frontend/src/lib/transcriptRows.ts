// 转录行层面的判定：哪些 user 行是「用户的提问」，哪些是 CLI 自己塞进来的。
//
// 为什么单独一个模块：`lib/normalize`（渲染）与 `usage.ts`（用量）都需要这套判断，
// 而 `lib/normalize` 已经 import 了 `usage.ts`——放在任一边都会成环。这里的依赖只有
// `continuation.ts`（压缩续接提示的文本切分），是纯函数、无副作用。
//
// 两份实现曾经各自漂移：`usage.ts` 只挡了 tool_result 与本地命令回显，`lib/normalize`
// 还挡了任务通知、附图注解、中断标记。同一条 `<task-notification>` 行在前者算「一轮的
// 开始」（把上一轮的 token 结算掉）、在后者不算——想清楚一件事要在两个文件里各看一遍。
// 现在只有这里一份。

import { isInjectedUserRow, splitContinuation } from "./continuation";

// ---------------------------------------------------------------------------
// 单行文本判定
// ---------------------------------------------------------------------------

// localCommandEchoRE 匹配「本地斜杠命令的回显」：claude CLI 把 /model、/clear 这类
// 本地命令的输入与输出当作 user 消息写进会话流，界面里会把它们渲染成用户气泡
//（例如 `<local-command-stdout>Set model to `x`</local-command-stdout>`）。
// 这些不是用户说的话，切模型在设置页已经能表达，所以整条丢弃。
//
// 只认「整条消息就是这些标签」的形态：用户正文里恰好提到 `<command-name>` 时，
// 前后还有自己的文字，不会命中。
const localCommandEchoRE =
  /^<(local-command-(?:stdout|stderr)|local-command-caveat|command-name|command-message|command-args)[\s\S]*<\/?(?:local-command-(?:stdout|stderr|caveat)|command-(?:name|message|args))>\s*$/;

/** 判断一条文本是否是本地斜杠命令的回显（应整条忽略）。 */
export function isLocalCommandEcho(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith("<")) return false;
  return localCommandEchoRE.test(t);
}

// `<command-name>/goal</command-name>` + `<command-args>分阶段找10篇新闻</command-args>`
// 这层包装：CLI 把**用户真的敲的那条斜杠命令**也写成一条 user 行（与 `/model` 那种
// 「纯回显」不同，用户输入本身是这次交互的唯一实体）。
const commandNameRE = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;
const commandArgsRE = /<command-args>([\s\S]*?)<\/command-args>/;

/**
 * 把 `<command-name>/x</command-name>…<command-args>y</command-args>` 还原成 `/x y`。
 *
 * 只给**回显里唯一实体是用户输入**的那几条命令用（见 `USER_INPUT_COMMANDS`），
 * 其余斜杠命令仍然整条丢弃。
 */
export function slashCommandText(text: string): string | undefined {
  const name = commandNameRE.exec(text)?.[1];
  if (!name) return undefined;
  const args = (commandArgsRE.exec(text)?.[1] ?? "").trim();
  return args ? `/${name} ${args}` : `/${name}`;
}

/**
 * 这些斜杠命令的包装行要**还原成用户气泡**，不能按本地命令回显丢掉。
 *
 * 判据是「界面上有没有等价入口」，与 `lib/commands.PINNED_COMMANDS` 同一条：
 *   - `/model`：设置页有模型选择器，用户敲的那句没有信息量 → 继续丢；
 *   - `/clear`：按钮就在页头 → 继续丢；
 *   - `/compact`：菜单里能点，但**用户敲它本身不是内容**（压缩没有参数）→ 继续丢；
 *   - `/goal <条件>`：条件原文是用户写的、**别处一个字都看不到**（`goal_status`
 *     attachment 只有 `condition` 字段的副本，而它只在回放里出现），不还原的话
 *     刷新后整条对话以「目标已设定」横幅开头，用户会以为自己的提问丢了。
 *
 * **只收「用户输入本身就是内容」的那一条**。不要顺手把 `/compact` 之类加进来：
 * 那会让界面上多出一条「/compact」气泡，而它按下去什么都没发生。
 */
const USER_INPUT_COMMANDS = new Set(["goal"]);

/** 这条包装行是不是「用户输入本身是内容」的斜杠命令（是就返回还原后的正文）。 */
export function userSlashCommandText(text: string): string | undefined {
  const name = commandNameRE.exec(text)?.[1];
  if (!name || !USER_INPUT_COMMANDS.has(name)) return undefined;
  return slashCommandText(text);
}

// 后台命令 / 子代理结束时，CLI 会往对话里写一条**普通 user 行**：
//
//	<task-notification>
//	<task-id>…</task-id><status>killed</status><summary>…</summary>
//	…
//	</task-notification>
//
// 它是**系统注入的状态通知**，不是用户说的话：渲染成用户气泡，界面里就多出一坨
// 原始 XML（实测「停掉后台命令再重进前端」时会看到），而且它会让轮次计数多一格。
// `isMeta` 在这里是 null 而不是 true，绕过了 applyCLI 顶上那道 meta 过滤。
//
// 只认「整条消息就是这一个块」：用户正文里贴了这段 XML 时前后还有自己的文字，
// 不会命中。后端 `history.isTaskNotification` 是同一条规则的镜像（两边都要改）。
const taskNotificationRE = /^<task-notification>\s*<task-id>[\s\S]*<\/task-notification>$/;

/** 判断一条文本是否是 CLI 注入的后台任务通知。 */
export function isTaskNotification(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith("<task-notification>")) return false;
  return taskNotificationRE.test(t);
}

// taskNotificationStatusRE 从通知原文里取 `<status>…</status>`。
const taskNotificationStatusRE = /<status>\s*([a-z]+)\s*<\/status>/i;

/**
 * 取后台任务通知里的 `<status>`；取不到时返回空串。
 *
 * 用来区分「这条通知真的开了一轮」与「它只是报个状态」——见 `opensTurn`。
 */
export function taskNotificationStatus(text: string): string {
  const m = taskNotificationStatusRE.exec(text);
  return m ? m[1].toLowerCase() : "";
}

/**
 * 这条后台任务通知**是否开启了新一轮**。
 *
 * `completed` / `failed` 会：CLI 拿到任务结果后开一轮去回答那个回报
 *（帧序：通知 → background_tasks_changed → 新 init → 正文 → result，实测 2.1.330）。
 *
 * `stopped` **不会**（实测 2.1.337）：它来自 `stop_task`（用户手动停止）与
 * 「上个会话残留任务」的补发，两种都只发 task_updated / task_notification /
 * background_tasks_changed，**没有新 init、没有正文、没有 result**。
 * 把它当轮首的话，界面上会凭空多出一个「后台命令已停止」的唤醒框、
 * 轮次计数也多一格——刷新/重进对话后它就出现了（用户截图复现过多次）。
 *
 * 后端 `session_stream.go` 里推进 busy 的那处判断必须与这里同口径。
 */
export function opensTurn(text: string): boolean {
  const status = taskNotificationStatus(text);
  if (status === "") return true; // 认不出状态时按老行为处理
  return status === "completed" || status === "failed";
}

// 附图注解：用户发图时 CLI 会额外写一行 `[Image: source: /tmp/…/1.png]`（还带
// `original 2748x1542, displayed at 2000x1122. Multiply coordinates by 1.37 …`），
// 把尺寸与换算系数告诉模型。**它只是给模型的坐标系说明，不是用户说的话。**
//
// 转录里这一行带 `isMeta: true` + `turnCompanion: true`，applyCLI 顶上那一道
// 就能挡住；但**实时流上的同一帧没有 `isMeta`**（实测 2.1.330：`{type:"user",
// message:{content:[{type:"text",text:"[Image: original 2042x1406, …]"}]}}`，
// 没有 isMeta、没有 turnCompanion），于是它被当作用户消息插了一个气泡——用户看到
// 的就是「预览图片时，图片突然变成了一串消息」。
//
// 判据只看**整条消息就是这些注解**：用户可以自己打一句以 `[Image:` 开头的话，
// 但那时后面还有他自己的正文，且不会以 `]` 恰好收在注解格式上。一条消息里可能
// 连着好几个（多图），所以用 `*` 匹配整串。
const imageAnnotationRE =
  /^(?:\[Image: (?:source: [^\]]+|original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.)\])+$/;

/** 判断一条文本是否只是 CLI 的附图注解。 */
export function isImageAnnotation(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith("[Image:")) return false;
  return imageAnnotationRE.test(t);
}

// CLI 的「本轮被中断」标记（`[Request interrupted by user]` 之类）。
//
// 早期版本用的是宽得多的正则
//（2.1.327 的 `/^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/`），
// 只认「整条消息就是标记」的形态，用户正文里顺口提到这句话不会命中。
const interruptMarkerRE = /^\[(?:Request interrupted|Agent call interrupted)(?: by user|:)[^\]]*\]$/;

/** 判断一条用户文本是否是 CLI 的「本轮被中断」标记。 */
export function isInterruptMarker(text: string): boolean {
  return interruptMarkerRE.test(text.trim());
}

// ---------------------------------------------------------------------------
// 整行判定
// ---------------------------------------------------------------------------

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** 可选的正数：CLI 只在该有值的行上写它，缺省 / 非法一律 undefined（界面上就不显示）。 */
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => str((b as Record<string, unknown> | undefined)?.text)).join("");
}

/**
 * 这条 user 行是用户的提问（一轮的开始），而不是工具回包 / 命令回显 / CLI 注入。
 *
 * 只发了图片或 PDF 的提问没有 text 块，但它照样是「一轮的开始」：不认的话这一轮的
 * 用量会被并进上一轮。
 */
export function isPromptRow(line: Record<string, unknown>): boolean {
  // 压缩后塞回上下文的摘要不是用户的话，不能当一轮的开始。
  if (isInjectedUserRow(line)) return false;
  const content = (line.message as Record<string, unknown> | undefined)?.content;
  if (Array.isArray(content)) {
    if (content.some((b) => (b as Record<string, unknown> | undefined)?.type === "tool_result")) return false;
    if (
      content.some((b) => {
        const type = (b as Record<string, unknown> | undefined)?.type;
        return type === "image" || type === "document";
      })
    ) {
      return true;
    }
  }
  const text = splitContinuation(contentText(content)).rest;
  if (text.trim() === "") return false;
  // `/goal <条件>` 的包装行**是**一轮的开始（`applyUser` 会把它还原成气泡）：
  // 不认的话这一轮的耗时与用量会被并进上一轮，界面上「1 轮」而实际已经两轮。
  if (userSlashCommandText(text) !== undefined) return true;
  return (
    !isLocalCommandEcho(text) &&
    !isInterruptMarker(text) &&
    !isTaskNotification(text) &&
    !isImageAnnotation(text)
  );
}

/**
 * 转录里哪些行是**插话**，返回它们在 `lines` 里的下标。
 *
 * 数据来源是**宿主机记账**，不是推断：`--replay-user-messages` 让 CLI 把我们写进
 * stdin 的消息原样回显，帧上带 `isReplay:true` 与**我们给的那个 uuid**；后端认出
 * 命中登记的 uuid 就写进 `<session>/interjections.jsonl`（见
 * `session.KindInterjection` / `history.AppendInterjection`），回放时随转录下发
 * `interjected_uuids`。这里只做「uuid → 行下标」的映射。
 *
 * **不要退回任何启发式**。曾经按「一轮 = 提问 → 终止性 stop_reason，中间出现的提问
 * 就是插话」来认，在本机 162 份真实转录上 **14 条判定全部是误判、真插话 0 条**：
 * 排队投递（回合中按 Enter，回合结束后自动投递）的形状与插话一模一样——两者都有
 * `queue-operation enqueue/dequeue`、都有全新的 `turnPosition`、都是
 * `origin:{kind:human}`。实测 2.1.330 起一个真 `priority=now` 会话对比确认：
 * 两条 user 行的字段集合完全相同（18/18），转录里**不存在**任何区分信息。
 *
 * 误判的代价很重：两轮被折成一整轮，耗时与用量相加（实测一段变成 43 分钟），
 * 而且「仅最终回答」那一档会按合并后的轮切，把上一轮真正的结论藏掉。
 *
 * 老会话没有那份记账文件，返回空集合——那时插话会被当成新一轮。这是刻意的取舍：
 * 少认一次插话只是观感退化成两段，误判一次却会吞掉一整轮的回答。
 */
export function interjectedPromptRows(lines: unknown[], uuids?: readonly string[]): Set<number> {
  const out = new Set<number>();
  if (!uuids || uuids.length === 0) return out;
  const want = new Set(uuids);
  lines.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") return;
    const rec = raw as Record<string, unknown>;
    // 顶层 `uuid`：插话**赶在工具调用之间**到达时，CLI 把它写成一条普通 user 行
    // （实测全库 54 条里 38 条走这条）。
    const uuid = str(rec.uuid);
    if (uuid && want.has(uuid)) {
      out.add(index);
      return;
    }
    // `attachment.source_uuid`：插话**落在工具调用之间**（工具刚返回、下一次请求
    // 还没发出）时，CLI 把它**吸收进当前回合**（`queue-operation` 的
    // `reason: "absorbed_mid_turn"`），于是**不写 user 行**，只留一条
    // `type: "attachment"` 的 `queued_command`：
    //
    //   {"type":"attachment","attachment":{"type":"queued_command",
    //    "prompt":[{"type":"text","text":"…"}],"source_uuid":"<插话的 uuid>"}}
    //
    // 插话的 uuid 在 `attachment.source_uuid`，顶层那条 `uuid` 是 attachment 自己的 id。
    // 只认顶层的话，这类插话在回放里**整条消失**。
    //
    // 全库实测：54 条插话里 38 条是普通 user 行（前面是 `assistant`，工具调用还没
    // 发出），16 条走 attachment（**前一条无一例外是 `tool_result`**、后一条紧跟
    // `api-request`）。用户看到的就是「有些插话刷新后正常、有些会丢」。
    const att = rec.attachment as Record<string, unknown> | undefined;
    if (att && typeof att === "object") {
      const src = str(att.source_uuid);
      if (src && want.has(src)) out.add(index);
    }
  });
  return out;
}

/**
 * 被 `absorbed_mid_turn` 吸收的插话行是不是这一种（`attachment/queued_command`）。
 *
 * 回放时要把它**还原成一条用户气泡**：它承载的是用户亲手打的那句话，只是 CLI
 * 换了个地方写。不还原的话，界面上就少一条用户消息，而下面模型的回答还在——
 * 读起来像模型在自言自语。
 *
 * **`prompt` 有两种形态，都要认**（实测 2.1.337）：
 *   - 数组：`[{"type":"text","text":"…"}]`——用户亲手打的插话走这种；
 *   - **字符串**：CLI 自己注入的 `<task-notification>` 走这种。
 * 只认数组时通知会被判成「不是插话」，一路掉到 `applyCLI` 的 attachment 分支末尾被
 * 整条丢掉：子代理卡片停在 `running`，再由 `settleSubagents` 收成「已停止」——
 * 表现就是**刷新之后所有子代理都变成已停止**（实时流里是好的，因为那条路走
 * `applyTaskEvent`）。所以字符串形态必须在这里识别出来，交给调用方去认通知。
 */
export function queuedCommandOf(row: Record<string, unknown> | undefined): { text: string; sourceUUID: string } | undefined {
  if (!row || row.type !== "attachment") return undefined;
  const att = row.attachment as Record<string, unknown> | undefined;
  if (!att || att.type !== "queued_command") return undefined;
  const prompt = att.prompt;
  // 字符串形态：CLI 注入的任务通知（<task-notification>）与少数系统提示走这里。
  if (typeof prompt === "string") {
    const text = prompt.trim();
    if (!text) return undefined;
    return { text, sourceUUID: str(att.source_uuid) };
  }
  const blocks = Array.isArray(prompt) ? prompt : [];
  const text = blocks
    .map((b) => (b && typeof b === "object" ? str((b as Record<string, unknown>).text) : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!text) return undefined;
  return { text, sourceUUID: str(att.source_uuid) };
}

/**
 * `/goal` 的目标状态行（`attachment/goal_status`）。
 *
 * CLI 的会话级 Stop hook：每轮结束时由**另一个小模型**判定那个条件满足了没有，判定结果
 * 就写成这条 attachment。**它有四种形态，语义各不相同**（2.1.337 的 CLI 二进制里
 * 只有四个写入点，逐条核对过）：
 *
 * | 字段 | 谁写的 | 含义 | 我们渲染吗 |
 * |---|---|---|---|
 * | `sentinel:true, met:false` | `ZGn`（`/goal <条件>`）/ `TFt` | 设目标的**回执** | **不渲染** |
 * | `sentinel:true, met:true` | `ezn`（`/goal clear`） | 清目标的**回执** | **不渲染** |
 * | `met:false` + `reason` | Stop hook 判定未满足 | 「本轮未达成，继续」 | 渲染 |
 * | `met:true` + `iterations`/`durationMs`/`tokens` | 判定满足 | 「目标已达成」 | 渲染 |
 * | `met:false, failed:true` + 同上 | 判定器说**不可能达成** | 「目标无法达成」 | 渲染 |
 *
 * **sentinel 行是回执，不是状态**：它只在「设 / 清」那一刻写一条（实测 2.1.337 九份
 * 真实转录里每份恰好一条），而不是每轮刷新。既然用户敲的 `/goal <条件>` 已经被
 * `applyUser` 还原成气泡（条件原文就在气泡里），再画一条横幅就是同一句话说两遍——
 * 实测截图报的就是这个：横幅与气泡并排重复。CLI 自己的 TUI 也正是这么做的
 * （`if(a.sentinel){return null}`）。
 *
 * **`sentinel` 行里的 `met` 不能当「达没达成」读**：那个位置的含义是「这个目标还算不算
 * 数」（读取方 `JGn` 就是 `if(met || failed) return null`）。`/goal clear` 写的就是
 * `{met:true, sentinel:true}`。这条即便将来要渲染也必须先看 `sentinel` 再看 `met`。
 *
 * **它只出现在转录里，stream-json 不下发**（实测 2.1.337：`--input-format
 * stream-json --output-format stream-json` 跑一次 `/goal`，152 行输出里
 * `type: "attachment"` 一条都没有；SDK 的 `SDKMessage` 联合类型里也没有 attachment
 * 这一档）。所以来源只有磁盘转录，两条路都从那里读：打开对话时整份回放
 * （`history.LoadTranscript` 放行 → 前端 `applyCLI`）、回合结束时补读末尾
 * （`GET /api/history/goal-tail` → `lib/transcript.tailGoalItems`）。
 *
 * 返回 `undefined` 表示「不是这类行」——调用方据此走原来的过滤，别把别的 attachment
 * 顺手当成目标状态。
 */
export interface GoalStatus {
  condition: string;
  /** 终态判定：达成了。**sentinel 行里这个字段没有「达成」的意思**，见上表。 */
  met: boolean;
  /** 状态快照行（设 / 清目标的回执），不是终态判定。这类不渲染，见上表。 */
  sentinel: boolean;
  /** 判定器说这个条件不可能达成（CLI 会把 activeGoal 清掉，目标就此结束）。 */
  failed: boolean;
  /** 判定器给的理由（未达成 / 不可能达成时都有；达成时也可能带）。 */
  reason?: string;
  iterations?: number;
  durationMs?: number;
  tokens?: number;
}

export function goalStatusOf(row: Record<string, unknown> | undefined): GoalStatus | undefined {
  if (!row || row.type !== "attachment") return undefined;
  const att = row.attachment as Record<string, unknown> | undefined;
  if (!att || att.type !== "goal_status") return undefined;
  // 没有 condition 就没法显示（它是这条提示的唯一实体）；当成未知行放过。
  const condition = str(att.condition).trim();
  if (!condition) return undefined;
  const reason = str(att.reason).trim();
  return {
    condition,
    met: att.met === true,
    sentinel: att.sentinel === true,
    failed: att.failed === true,
    reason: reason || undefined,
    iterations: num(att.iterations),
    durationMs: num(att.durationMs),
    tokens: num(att.tokens),
  };
}

/**
 * 这条 `goal_status` 值不值得画成一条横条。
 *
 * **sentinel 行不画**：它是「设目标 / 清目标」那一刻的回执，条件原文已经在用户那条
 * `/goal …` 气泡里了，再画一条就是同一句话说两遍（实测截图报的正是横幅与气泡并排
 * 重复）。CLI 自己的 TUI 对 sentinel 行也是直接 `return null`。
 *
 * 值得画的是**判定结果**：本轮未达成（带 reason）、达成（带统计）、不可能达成。
 * 这三种都不对应任何一条用户消息，别处看不到。
 *
 * 与 `goalStatusOf` 分开：解析层只回答「这是什么」，要不要画是展示决策，两件事
 * 各自可测。
 */
export function goalRowWorthShowing(goal: GoalStatus): boolean {
  return !goal.sentinel;
}
