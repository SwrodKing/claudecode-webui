// 对话与工作区的归属规则（纯函数，便于单测）。
import type { ConversationInfo, WorkspaceEntry } from "../transport/types";
import { baseName } from "./filePath";
import { tr, type Locale } from "./i18n";

/** cwd 是否等于 root 或位于其下（POSIX 路径，忽略尾部斜杠）。 */
export function belongs(cwd: string, root: string): boolean {
  const clean = (p: string) => p.replace(/\/+$/, "");
  const c = clean(cwd);
  const r = clean(root);
  return c === r || c.startsWith(`${r}/`);
}

/**
 * 两个路径是不是同一个目录（忽略尾部斜杠）。
 *
 * 与 `belongs` 的区别是**不做包含关系**：需要「就是这一层」的地方（同一个工作区、
 * 同一条对话的 cwd）只能用这个，用 `belongs` 会把子目录也算成同一处。
 */
export function samePath(a: string | undefined, b: string | undefined): boolean {
  const clean = (p: string | undefined) => (p ?? "").trim().replace(/\/+$/, "");
  const ca = clean(a);
  // 空路径不是「同一个目录」：调用方拿它当「这条对话没有 cwd」用，两者都缺省时
  // 说它们相等会把「无从比较」误判成「就是这里」。
  return ca !== "" && ca === clean(b);
}

/** 找到 cwd 所属的最长授权工作区；没有则返回空串。 */
export function workspaceFor(cwd: string, workspaces: WorkspaceEntry[]): string {
  return (
    workspaces
      .filter((w) => belongs(cwd, w.path))
      .sort((a, b) => b.path.length - a.path.length)[0]?.path ?? ""
  );
}

/**
 * 一个目录在工作区列表里的**显示名**（不是完整路径）。
 *
 * 界面上显示路径的地方基本都该走这里：`/vol1/@appshare/ClaudeCode/claudecode-webui`
 * 那种绝对路径一长，行里就只剩路径、看不出是哪一格（用户报过：自动化任务编辑器的
 * 「关联工作区」与选择对话的列表都在显示完整路径）。
 *
 * 三条回落：
 *   - cwd 落在某个授权工作区**里面**（子目录）：显示那个工作区的名字，而不是子目录名
 *     ——用户认的是工作区，不是它下面的某一层；
 *   - 有工作区记录但没配 `name`：用它的目录名；
 *   - 根本没匹配上（未授权目录 / 工作区列表还没加载）：用它自己的目录名。
 */
export function workspaceNameFor(cwd: string, workspaces: WorkspaceEntry[]): string {
  const path = cwd.trim();
  if (!path) return "";
  const list = Array.isArray(workspaces) ? workspaces : [];
  const owner = list
    .filter((w) => belongs(path, w.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (owner) return owner.name || baseName(owner.path);
  return baseName(path);
}

/**
 * 时间戳解析成毫秒；解析不了按 0（最旧）算。
 *
 * **不能拿字符串比大小**：后端给的是 Go 的 RFC3339，时区偏移跟着时间值的 Location 走
 * （转录里解析出来的时间戳带 `+08:00`、`conversation.Touch` 用的是本机时区），
 * 前端乐观更新写的却是 `new Date().toISOString()`（永远是 `Z`）。`localeCompare` 比的是
 * 字面量，`2026-01-05T10:00:00+08:00` 会排在 `2026-01-05T02:00:00Z` 之后——
 * 同一时刻的两条对话就此定死了一个错误顺序，这就是「最近更新排序偶尔不生效」的来源。
 */
export function timeValue(iso: string | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/**
 * 侧栏那一行显示、并且据此排序的**对话时间**（ISO 字符串）。
 *
 * 规则：`max(created_at, last_message_at)`，对齐 DSH 的
 * `updatedAt = max(header.createdAt, sessionListMetadata.lastPromptAt)`。
 *
 * 两个分量都不含**打开时间**、也不含**模型输出**：
 * - `last_message_at` 是用户自己说的最后一句话（后端 `history.userRowText` 口径：
 *   助手正文、思考、工具回包、子代理、CLI 注入的提醒都不算）；
 * - `created_at` 只用来给「还没说过话的新对话」一个位置，否则它会退到 1970 年。
 *
 * **不要回落到 `last_active`**（那是打开时间）：每点开一条历史对话它就变成
 * 「刚刚」并顶到列表最前，翻一遍历史，所有对话的真实时间就全被浏览顺序覆盖了。
 * 也**不要回落到转录的最后一行时间**：那等于按「模型吐到第几个工具」排序，
 * 一轮跑几分钟的对话会不停把自己刷到最前。
 *
 * 与后端 `gateway.conversationListTime` 是同一个公式，两边都要改。
 */
export function conversationTime(c: Pick<ConversationInfo, "created_at" | "last_message_at">): string {
  const at = c.last_message_at;
  if (!at || at.trim() === "") return c.created_at;
  return timeValue(c.created_at) > timeValue(at) ? c.created_at : at;
}

export function sortByRecent(conversations: ConversationInfo[]): ConversationInfo[] {
  return [...conversations].sort((a, b) => timeValue(conversationTime(b)) - timeValue(conversationTime(a)));
}

/**
 * 置顶的排在最前，组内保持传入顺序。
 *
 * 两种排序模式（最近更新 / 手动）都要先过它：置顶是「钉在上面」的显式意图，
 * 不该被最近更新或拖拽顺序盖掉。`sort` 是稳定排序，所以组内顺序不会被打乱。
 */
export function pinnedFirst(conversations: ConversationInfo[]): ConversationInfo[] {
  return [...conversations].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
}

/** cwd 下最近活跃、未归档的对话；没有返回 null。 */
export function latestConversation(cwd: string, conversations: ConversationInfo[]): ConversationInfo | null {
  return sortByRecent(conversations.filter((c) => !c.archived && belongs(c.cwd, cwd)))[0] ?? null;
}

/**
 * 侧栏一行该画什么状态标记（对齐 DSH 的 sessionStatuses 优先级）：
 * 待审批 > 进行中 > 完成未看 > 活跃（不画点）> 未运行（灰点）。
 *
 * 「完成未看」只在结果到达时会话不是当前打开的那条时置位，打开即清除；
 * 否则一轮结束后会永远挂着绿点，反倒成了噪音。
 */
/**
 * 「已归档的对话要先取消归档」那句提示。
 *
 * 文案放在这里而不是各入口各写一份：store 的 `openConversation` 与侧栏 / 历史记录页
 * 都要给同一句话（store 是兜底闸门，两个页面是「别先做一堆准备工作再被拦下」的早退），
 * 两份字符串迟早会漂。
 */
export const ARCHIVED_NOTICE_ZH = "已归档的对话需要先取消归档才能打开";
export const ARCHIVED_NOTICE_EN = "This conversation is archived; unarchive it to open";

/**
 * 正在看着的那条对话**在别的设备上**被归档 / 删除了。
 *
 * 与上面那句分开：那句是「你点开了一条归档的对话」（用户动作，拦在入口）；
 * 这两句是「你看着的这条刚被别人收走」（没有用户动作，是他离开期间发生的），
 * 所以要把「在别处」说出来，否则用户会以为是自己误触了。
 */
export const ARCHIVED_ELSEWHERE_ZH = "这条对话在别处被归档了";
export const ARCHIVED_ELSEWHERE_EN = "This conversation was archived on another device";
export const DELETED_ELSEWHERE_ZH = "这条对话在别处被删除了";
export const DELETED_ELSEWHERE_EN = "This conversation was deleted on another device";

/**
 * cwd 不在任何已授权工作区里时的那句话。
 *
 * 这种对话真的存在：测试期建的会话、工作区被移除之后留下的历史（侧栏的「其他对话」
 * 一组就是它们）。`POST /api/session` 对它们必然 403，进程根本起不来。而打开对话
 * **不发** `POST /api/session`（只回放历史），所以这条结论要等用户**发消息**时才
 * 出现——那时必须单独说清原因并给入口，而不是只留一句「发送失败」。
 */
export const UNAUTHORIZED_CWD_NOTICE_ZH = "该目录未授权，添加为工作区后才能继续对话";
export const UNAUTHORIZED_CWD_NOTICE_EN = "This folder is not authorized; add it as a workspace to continue";

/**
 * 后端「目录未授权」的错误文案里的固定前缀（`gateway.ensureCwdAuthorized*`）。
 *
 * 前端**不自己推断**这件事：判定必须由后端给，因为「没有工作区列表」的部署
 * （老配置 / 单测装配）里 `ensureCwdAuthorized` 是放行的，前端只看
 * `workspaceFor() === ""` 会把这种部署下每一条对话都判成未授权。
 * 所以这里只是认出后端那句话，好把结论摆成一条横幅（带「添加为工作区」入口），
 * 而不是丢进全局错误条。
 */
export const UNAUTHORIZED_CWD_MARKER = "目录未授权";

/**
 * 归档一条还有活在跑的对话时，后端 409 的 `code`（`gateway.writeArchiveBlocked`）。
 *
 * 前端按它认出「这不是失败，是先要一句确认」：归档里那份 `activity` 会折成确认框的
 * 正文（见 `archiveWarning`），确认之后才带 `force` 重发。
 */
export const ARCHIVE_BLOCKED_CODE = "conversation/active";

/** 后端随 409 下发的一条「会打断的工作」（`session.ArchiveBlocker` 的镜像）。 */
export interface ArchiveBlocker {
  kind: "turn" | "subagent" | "job" | "permission" | string;
  count?: number;
}

/**
 * 用本机已知的状态推测「归档这条对话会打断什么」。
 *
 * 为什么要本地判一遍：后端的 409 是**兜底**（别的设备、别的入口绕不过去），但拿它
 * 当第一道就会让每一次归档都多一次往返——而 `Manager.Close` 要等进程真正退出，
 * 那不是「点一下立刻变色」的量级。所以本机状态够用时先在这里判，判出来就当场问；
 * 判不出来（本机没连上、状态还没同步过来）照常发请求，409 回来再问一次。
 *
 * 判据与后端 `session.ArchiveBlockers` 一致：`busy`（含审批挂起）、挂起的审批条数、
 * 后台任务（`local_agent` 是子代理，其余是后台操作）。`ambient` 不算活动——它是
 * 观察者之类，界面上本来就不列。**`starting` 不算**：那一轮还没开始，手里没有任何
 * 东西可丢（与后端同一档，见那里的注释）。
 */
export function localArchiveBlockers(input: {
  /** `states[sid]`，缺省表示还没同步到。 */
  state?: string;
  /** 挂起待审批的条数（`perms[sid]?.length`）。 */
  pending?: number;
  /** 后端下发的未结束后台任务（`liveTasks[sid]`）。 */
  tasks?: Array<{ task_type?: string; ambient?: boolean }>;
}): ArchiveBlocker[] {
  const out: ArchiveBlocker[] = [];
  if (input.state === "busy") out.push({ kind: "turn" });
  if ((input.pending ?? 0) > 0) out.push({ kind: "permission", count: input.pending });
  let agents = 0;
  let jobs = 0;
  for (const task of input.tasks ?? []) {
    if (task.ambient) continue;
    if (task.task_type === "local_agent") agents += 1;
    else jobs += 1;
  }
  if (agents > 0) out.push({ kind: "subagent", count: agents });
  if (jobs > 0) out.push({ kind: "job", count: jobs });
  return out;
}

/**
 * 把那份活动清单折成一句人话，逐条列出会打断什么。
 *
 * 文案对齐 DSH 的 `archive.confirm.*`：**必须说清「被停掉的工作不会自动继续」**——
 * 归档在这里等价于杀进程，用户以为「取消归档就能接着跑」的话，回来看到的是一轮
 * 半截的对话（那一轮没有 result，CLI 那边补写的是一条中断标记）。
 *
 * 认不出的 `kind` 也要有一句（`其他工作 N 项`），不能静默吞掉：清单是后端给的，
 * 它多报一类而这里不显示，用户就会在最不该意外的时候被意外打断。
 */
export function archiveWarning(activity: ArchiveBlocker[], locale: Locale | string | undefined = "zh"): string {
  const lines: string[] = [];
  for (const item of activity) {
    const n = Math.max(0, item.count ?? 0);
    switch (item.kind) {
      case "turn":
        lines.push(tr(locale, "进行中的回合", "A turn in progress"));
        break;
      case "permission":
        lines.push(
          n > 1
            ? tr(locale, `${n} 条待审批的工具调用`, `${n} tool calls waiting for approval`)
            : tr(locale, "一条待审批的工具调用", "A tool call waiting for approval"),
        );
        break;
      case "subagent":
        lines.push(
          n > 1
            ? tr(locale, `${n} 个运行中的子智能体`, `${n} running subagents`)
            : tr(locale, "一个运行中的子智能体", "A running subagent"),
        );
        break;
      case "job":
        lines.push(
          n > 1
            ? tr(locale, `${n} 项后台任务`, `${n} background tasks`)
            : tr(locale, "一项后台任务", "A background task"),
        );
        break;
      default:
        lines.push(
          n > 1
            ? tr(locale, `${n} 项其他工作（${item.kind}）`, `${n} other jobs (${item.kind})`)
            : tr(locale, `一项其他工作（${item.kind}）`, `Another job (${item.kind})`),
        );
    }
  }
  const body = lines.map((l) => `· ${l}`).join("\n");
  return tr(
    locale,
    `归档会先结束这些工作：\n${body}\n\n被停掉的工作不会自动继续；对话记录会保留。`,
    `Archiving stops this work first:\n${body}\n\nStopped work does not resume automatically; the transcript is kept.`,
  );
}

/**
 * 这条会话此刻**在不在跑**：`states[sid]` 优先，缺省回落到 `sessions` 里那份快照。
 *
 * 两处都要看，因为它们是两个时刻的同一件事：
 *   - `states` 是会话通道（`session.snapshot` / `session.state`）给的**实时刻**值；
 *   - `sessions` 是 `/api/sessions` 列表快照，跟着 `refreshSessions` 走。
 *
 * **`states` 缺席不等于空闲**：进入一条别的设备正在跑的对话时，先是转录回放到渲染，
 * 快照要等 WS 握手之后才到。那段空档里只读 `states` 会把尾轮判成「已结束」——回放
 * 出来的转录没有 result 行，`lib/process.turnSpans` 对尾轮只剩「会话在不在跑」这一个
 * 判据。症状是收起行闪一下「已完成」、轮末改动卡闪一下再被推翻（用户截图报过）。
 *
 * 判据是「忙着或正在起」——有意包含 `starting`：那一轮**还没开始**，界面上不能先把它
 * 判成已结束。反过来，**要中断它**的场景（`App` 的快捷键）只认 `busy`：`starting` 时手里
 * 没有可中断的东西。两者不是同一个问题，那边不要改成调这个函数。
 */
export function sessionRunning(
  state: string | undefined,
  sessionState: string | undefined,
): boolean {
  const st = state ?? sessionState;
  return st === "busy" || st === "starting";
}

export type ConversationStatus = "approval" | "ongoing" | "done" | "active" | "off";

/**
 * 这条对话此刻要不要画「进行中」的转圈。
 *
 * **不能只看 `state`**：主任务把活交给后台子代理之后，CLI 会把主会话标回 `ready`
 * ——那时 `state` 一路都是 ready，界面上写着「空闲」，而子代理还在干活（用户报的
 * 正是这个：「主对话已停止，子代理还在跑，左边的转圈没出现」）。`live` 也回答不了：
 * 子代理跑在主会话的**同一个进程**里，进程活着不代表这一轮还在跑。
 *
 * 两个来源都是「还在跑」：
 *   - `state` 是 busy / starting（含 `starting`：那一轮还没开始，不能先判成结束）；
 *   - 还有后台活在跑：`agents`（子代理）或 `jobs`（后台命令 / MCP 调用）。
 *
 * 判据与后端的 `session.ActivityCounts` / `ArchiveBlockers` 同一份口径，也与
 * `localArchiveBlockers` 一致——同一个事实在三处不能给出不同结论。
 */
export function conversationRunning(input: {
  /** 进程状态：busy / starting / ready …（会话没在跑时无意义）。 */
  state?: string;
  /** 还没结束的子代理个数（后端 `task_type === "local_agent"`）。 */
  agents?: number;
  /** 还没结束的后台命令 / MCP 调用个数。 */
  jobs?: number;
}): boolean {
  if (sessionRunning(input.state, undefined)) return true;
  return (input.agents ?? 0) > 0 || (input.jobs ?? 0) > 0;
}

export function conversationStatus(input: {
  /** 该会话待处理的审批条数。 */
  pending: number;
  /** 是否有常驻进程。 */
  live: boolean;
  /** 进程状态：busy / starting / ready …（live 为 false 时无意义）。 */
  state?: string;
  /** 还没结束的子代理 / 后台命令个数（见 `conversationRunning`）。 */
  agents?: number;
  jobs?: number;
  /** 完成但用户还没看过。 */
  done: boolean;
}): ConversationStatus {
  if (input.pending > 0) return "approval";
  if (input.live && conversationRunning(input)) return "ongoing";
  if (input.done) return "done";
  return input.live ? "active" : "off";
}

/**
 * 从归档的 409 里取出活动清单；不是「要确认」的那一类错误时返回 `null`。
 *
 * 后端回 `code: "conversation/active"` + `activity[]`（见 `gateway.writeArchiveBlocked`）。
 * 网络故障、真失败与它必须分开：前者要报红字，后者只是差一句确认。
 *
 * **按形状判、不用 `instanceof ApiError`**：好几个组件测试整体 mock 了 `lib/runtime`，
 * 那里没有 `ApiError` 这个导出；`x instanceof undefined` 会抛 TypeError，把一次本该
 * 报错的归档变成一句 JS 崩溃。
 */
export function archiveBlockersOf(e: unknown): ArchiveBlocker[] | null {
  if (!e || typeof e !== "object") return null;
  const err = e as { status?: unknown; body?: unknown };
  if (err.status !== 409) return null;
  const body = err.body;
  if (!body || typeof body !== "object") return null;
  const rec = body as { code?: unknown; activity?: unknown };
  if (rec.code !== ARCHIVE_BLOCKED_CODE) return null;
  if (!Array.isArray(rec.activity)) return [];
  return rec.activity.filter((x): x is ArchiveBlocker => Boolean(x) && typeof x === "object");
}
