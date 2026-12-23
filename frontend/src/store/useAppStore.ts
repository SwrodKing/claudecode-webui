// 全局状态：对话列表、消息流、权限队列、连接状态、工作区与第三方模型配置。
//
// 设计取舍：
//   - 每个对话的消息列表独立存在 items[id] 里，切换对话不重新拉取；
//   - WebSocket 实例放在模块级 Map 里（不进 state，避免被当成可序列化数据）；
//   - 所有协议归一化逻辑放 lib/normalize，这里只做状态搬运；
//   - 「当前选中模型」是全局唯一值，它就是 claude CLI 的默认模型；
//   - 对话 id 是稳定 UUID：新建用 --session-id，打开旧对话用 --resume + transcript 回放；
//   - 工作区 = 已授权目录；切换工作区会打开该目录最近活跃的对话（没有才新建）。

import { create } from "zustand";
import { apiFetch, setToken } from "../lib/runtime";
import { errText, httpStatusOf } from "../lib/errors";
import { flattenInjectionSets, itemsFromTranscript, prependOlderPage, tailGoalItems } from "../lib/transcript";
import { nextId } from "../lib/normalize/raw";
import { LOCATE_BATCH, applyRows, pendingRowKeys } from "./rowLocate";
import {
  appendError,
  settleStreaming,
  appendPromptEcho,
  appendUser,
  applyCLI,
  commandsChanged,
  isTurnInit,
  isTurnResult,
  moreTurnsQueued,
  mergeReplayed,
  settleSubagents,
  subagentFrame,
} from "../lib/normalize";
import { messageTokens, type UsageSnapshot } from "../lib/usage";
import { localWorkFrom } from "../lib/localWork";
import { capacityRestartNeeded, effortApply } from "../lib/providerForm";
import { authorizeFnosDir, openFnosFileManager } from "../lib/fnos";
import { carryDraft, draftKeyFor, dropDraft, moveDraft } from "../lib/drafts";
import { dropDraftAttachments, moveDraftAttachments } from "../lib/draftAttachments";
import {
  dropDraftAttachmentsOnServer,
  rebindDraftAttachments,
} from "../lib/draftAttachmentStore";
import { userBubblePayload } from "../lib/attachments";
import { useSidebarStore } from "./useSidebarStore";
import type { InjectItem, Item } from "../lib/model";
import {
  UNAUTHORIZED_CWD_MARKER,
  UNAUTHORIZED_CWD_NOTICE_EN,
  UNAUTHORIZED_CWD_NOTICE_ZH,
  ARCHIVED_ELSEWHERE_EN,
  ARCHIVED_ELSEWHERE_ZH,
  ARCHIVED_NOTICE_EN,
  ARCHIVED_NOTICE_ZH,
  DELETED_ELSEWHERE_EN,
  DELETED_ELSEWHERE_ZH,
} from "../lib/conversations";
import { activeConversationFate, reconcileLiveStates, type LiveStateFix } from "../lib/liveReconcile";
import { tr } from "../lib/i18n";
import { askConfirm } from "../components/common/SystemDialogs";
import { ClaudeClient, SYSTEM_RETRY, type ConnStatus, type StatusDetail } from "../transport/client";
import { foldReportedMode, newSessionPermissionMode } from "../lib/permissionModes";
import type {
  BrowserStatus,
  ClaudeCheck,
  ClaudeStatus,
  CommandInfo,
  ConversationInfo,
  FsAccess,
  FsListing,
  FsPickListing,
  HostFile,
  InitPayload,
  InjectionSet,
  InjectionSummary,
  LiveTask,
  OfficeStatus,
  PermissionPayload,
  PublicSettings,
  ThinkingTranslationSelection,
  RuntimesStatus,
  SandboxStatus,
  Selection,
  SessionInfo,
  SkillsPayload,
  SubagentState,
  TranscriptPayload,
  TurnOutline,
  WireAttachment,
  WireEvent,
  WorkspaceEntry,
  WorkspacesPayload,
} from "../transport/types";
import { normalizeSettings } from "../lib/providerForm";
import { diskSkillCommands } from "../lib/commands";
import {
  archiveBlockersOf,
  archiveWarning,
  belongs,
  conversationTime,
  latestConversation,
  localArchiveBlockers,
  sessionRunning,
  timeValue,
  workspaceFor,
  type ArchiveBlocker,
} from "../lib/conversations";
import { blankConversations, isNewChat } from "../lib/newChat";
import { contentItemCount } from "../lib/titles";
import {
  MAX_QUEUED,
  enqueuePrompt as pushQueued,
  headPrompt,
  removePrompt,
  shouldFlushAfter,
  updatePrompt,
  type QueuedPrompt,
} from "../lib/queue";
import { clearAskProgress } from "../lib/askDrafts";
import { normalizeSessionMode, sessionModePref, type SessionMode } from "../lib/sessionMode";
import { dropKey, moveKey, purgeSessionBuckets, type SessionBuckets } from "../lib/sessionBuckets";
import { adoptDraftRightTabsScope, dropRightTabsScope, rekeyRightTabsScope } from "../lib/rightTabs";
import { dropTimelineEntry, rekeyTimelineEntry, useTimelineStore } from "./useTimelineStore";
import {
  __resetLiveState,
  forgetLocalWork,
  forgetSilence,
  localWork,
  noteFrame,
  notePrompt,
  setLocalWork,
} from "./liveState";
import {
  attachGitWatchVisibility,
  bindGitWatchSender,
  notifyGitChanged,
  sendGitWatch,
  watchedGitCwds,
} from "./gitWatch";
import { useScheduleStore } from "./useScheduleStore";

// 过程态（沉默计时 / 本地在干活）住在 store/`liveState`，**不在这里重新导出**：
// 组件的 import 直接指向那一份，才看得出它跟 store state 无关。
// 这几个名字在本文件里仍要能用（`applyEvent` 写、`sendPrompt` 写）。

export type { SessionInfo } from "../transport/types";

export interface InfoResponse {
  version: string;
  base_url: string;
  socket: string;
  claude_bin: string;
  claude_version: string;
  /** 是否有可用的托管 claude 版本（没有就弹安装引导）。 */
  claude_installed?: boolean;
  /** 当前生效的托管版本号。 */
  claude_active?: string;
  projects_root: string;
  /** 本应用在飞牛里的 appname（后端由 TRIM_APPNAME 派生）：打开授权页要带上它。 */
  trim_app?: string;
  data_dir: string;
  claude_home: string;
  settings_file: string;
  workspaces_file: string;
  conversations_file?: string;
  current_workspace: string;
  auth_required: boolean;
  /** 本次连接的鉴权方式：环境变量令牌 / TCP 访问密码 / 不需要。 */
  auth_mode?: "token" | "password" | "none";
  /**
   * 本次请求走的入口：unix socket / TCP 直连 / 调试通道。
   *
   * `debug` 是 `--debug`（或 `CCWEB_DEBUG_ADDR`）开的临时入口：只绑回环、
   * **免访问密码**。前端据此在访问设置页挂一条提醒，并让「改密码后重新登录」
   * 那条逻辑跳过它（调试通道不认密码）。
   */
  channel?: "unix" | "tcp" | "debug";
  /** 正在监听的 TCP 端口（未监听时为 0）；「设置 → 访问」用它显示真实状态。 */
  tcp_port?: number;
  tcp_listening?: boolean;
  tcp_error?: string;
  /** 调试通道的实际监听地址（`127.0.0.1:52341`）；空串 = 调试模式没开。 */
  debug_addr?: string;
  debug_listening?: boolean;
  frontend: boolean;
  max_sessions: number;
  /**
   * claude 用户级 settings 里的 `askUserQuestionTimeout`（`never` / `60s` / `5m` / `10m`），
   * 没配就是空串。提问卡片据此提示「CLI 到点会自己收尾」——我们不改用户设置，只显示。
   */
  ask_question_timeout?: string;
  /** 思考翻译单次提交的 UTF-16 上限。 */
  thinking_translation_max_chars?: number;
  started_at: string;
}

export interface ProjectEntry {
  name: string;
  path: string;
  has_git: boolean;
}

export interface ConnInfo extends StatusDetail {
  state: ConnStatus | "idle";
}

/** 设置补丁（与后端 settings.Patch 对应）。 */
export interface SettingsPatch {
  providers?: unknown;
  selected?: Selection;
  /** 内置生图选中的模型；空值表示清除（停用服务）。 */
  image_gen?: { provider: string; model: string };
  /** 思考翻译设置（整体替换）。 */
  thinking_translation?: ThinkingTranslationSelection;
  /** 时间线开关（默认关闭）；开启后定时报告也随之启用。 */
  timeline_enabled?: boolean;
  /** 持久终端开关（默认关闭）。 */
  terminal_enabled?: boolean;
  /** **沙箱开着时**新建会话的默认权限档位（设置页那一行）。 */
  permission_mode?: string;
  /** **沙箱关着时**新建会话的默认权限档位（两份各存各的，切开关不互相覆盖）。 */
  permission_mode_no_sandbox?: string;
  /** 命令沙箱开关（默认开启）；决定权限菜单给出哪一套档位。 */
  sandbox_enabled?: boolean;
  /** 「自动审查」权限档位的开关（默认关闭）；开启后权限菜单才列出 auto。 */
  auto_mode_enabled?: boolean;
  /**
   * 命中这些前缀的 Bash 命令免审批（仍受沙箱约束）。
   *
   * 传空数组表示「一条都不豁免」，与不传（不改）是两件事——后端用指针区分，
   * 这里也必须能让用户把默认值全删掉。
   */
  bash_prefixes?: string[];
  auto_compact_window?: string;
  disable_unknown_model_window?: boolean;
  /** 会话标题生成节奏：first-prompt（默认）或 every-prompt。 */
  title_cadence?: string;
  locale?: string;
  font_size?: number;
  proxy_url?: string;
  /** 注入 claude 子进程的 npm 镜像源；空串 = 跟随 npm 自己的配置。 */
  npm_mirror?: string;
  idle_minutes?: number;
  max_sessions?: number;
  subagent_max_concurrent?: number;
  subagent_spawn_depth?: number;
  /** 转录保留期（天，30–3650）；以 --settings 交给会话进程，只在启动时生效。 */
  cleanup_period_days?: number;
  /** 提交 / PR 署名开关（默认关闭）；同时写进会话 --settings 与 claude 的用户级 settings.json。 */
  commit_attribution?: boolean;
  /** 允许 CLI 非必要流量（默认拦截）；关闭时注入 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1，新会话生效。 */
  nonessential_traffic_allowed?: boolean;
  tcp_enabled?: boolean;
  tcp_port?: number;
  /** 留空表示沿用已保存的密码。 */
  tcp_password?: string;
  /** 登录会话有效期（小时，12–72）。 */
  login_ttl_hours?: number;
}

interface AppState {
  info: InfoResponse | null;
  settings: PublicSettings | null;
  settingsSaving: boolean;

  /** 「设置 → 部署」的状态；null 表示还没拉过。 */
  claude: ClaudeStatus | null;
  /** 部署页的局部错误（检查更新失败、安装失败），不占用全局错误条。 */
  claudeError: string | null;
  /**
   * 命令沙箱依赖（bubblewrap）的状态；null 表示还没拉过。
   *
   * 它决定「工作区那两档权限能不能用」：缺 bwrap 时后端会在启动时把沙箱关掉，
   * 而权限菜单只能给原生那几档。所以这个值要在启动时拉一次，供菜单与部署页共用。
   */
  sandbox: SandboxStatus | null;
  /**
   * 托管运行时（Node.js + Python）是否缺失。
   *
   * 只在**缺**的时候有值（null = 都好、或还没查）。对话页据此挂常驻横幅，
   * 与沙箱那条同形态：它们说的都是「环境少了一块，某个能力已经退化」。
   */
  runtimesMissing: boolean;
  /**
   * 缺失是不是因为本应用升级后钉的运行时版本变了、磁盘上只剩旧版本。
   *
   * 只在 `runtimesMissing` 为真时有意义：界面据此说「需要更新」而不是「未安装」。
   */
  runtimesOutdated: boolean;
  /**
   * 各来源的判定位（由 `useRuntimesStore` / `useBrowserStore` / `useOfficeStore`
   * 分别写入），再合成为 `runtimesMissing` / `runtimesOutdated`。
   *
   * 为什么不让各组件自己读自己的状态：顶部横幅只有一条，浏览器与 Office 的
   * 「升级后旧版本还在」也是同一类提示，必须合在一起只弹一次。
   */
  runtimeCoreMissing: boolean;
  runtimeCoreOutdated: boolean;
  runtimeBrowserOutdated: boolean;
  runtimeOfficeOutdated: boolean;
  /**
   * 磁盘上的技能，按工作区缓存：`diskSkills[cwd]`。
   *
   * **只在没有 initialize 回包时用它**（新对话页 / 刚打开的历史对话都还没有进程）。
   * 有 CLI 回包时 `visibleCommands` 一律以 CLI 为准——它才知道插件技能、MCP 提示词
   * 与 `skillOverrides` 的开关状态。
   *
   * 值里存的是已经折好的 `CommandInfo[]`（`lib/commands.diskSkillCommands`），
   * 组件拿到就能直接拼进菜单，不用再碰 `SkillEntry` 的形状。
   * 缺键表示「这个 cwd 还没拉过」，与「拉过但是空的」用 `undefined` / `[]` 区分——
   * 前者要发请求，后者不该反复发。
   */
  diskSkills: Record<string, CommandInfo[]>;

  workspaces: WorkspaceEntry[];
  workspaceRoot: string;
  currentWorkspace: string;
  workspaceBusy: boolean;
  starting: boolean;
  /**
   * 某条对话的历史正在从磁盘回放（`openConversation` 的转录请求在途）。
   *
   * 只用来**压住新对话页的居中布局**：转录还没回来时消息流是空的，`isNewChat`
   * 会把一条有内容的旧对话误判成空对话，界面先闪一下居中 hero、再「啪」地跳回
   * 贴底布局。DSH 把这一档叫 `settling`（`ConversationMainPanel` 里
   * `loading && blank && 摘要还没证明是空的`），同一个问题同一个解法。
   *
   * 与 `starting` 分开：`starting` 是「进程在起」（输入框要禁用），这里是
   * 「内容还没到」（输入框照常，只是别下结论说这是新对话）。
   */
  replayingHistory: Record<string, boolean>;
  /**
   * 历史分页的游标与轮清单：`historyPages[sid]`。
   *
   * 后端只回尾部几轮（`turns` 参数），更早的按需再要。「加载更早」要两样东西：
   *   - `before`：下一页的游标（上一页 `first_row`），没有它就会重复拉同一段；
   *   - `turns`：**整份**轮清单，刻度条与「跳到某一轮」要用它——窗口外的轮在
   *     `items` 里没有条目，只有这份清单知道它们存在。
   *
   * 与 `items` 分开存：`items` 是渲染模型（几百条 memo 化的行），这份只有几十个
   * 小对象。混在一起的话，翻页时整份 `items` 的引用会变，所有行跟着重渲染。
   */
  historyPages: Record<string, HistoryPage>;

  projects: ProjectEntry[];
  sessions: SessionInfo[];
  conversations: ConversationInfo[];
  /**
   * 只在历史记录页有意义：被 `/clear` 取代的旧历史（`superseded_by` 非空）。
   *
   * **刻意与 `conversations` 分开存**：侧栏、新对话页、断线恢复全都读上面那一份，
   * 把它们混进去就得在每个消费点各写一遍过滤（漏一个就是「清空前那条又回到侧栏」）。
   * 代价是同一份请求结果按标记拆两路——`refreshConversations` 是唯一的写入点。
   */
  supersededConversations: ConversationInfo[];
  activeId: string | null;

  items: Record<string, Item[]>;
  /**
   * 子代理的实时消息：`subagentItems[sid][agentId]`。
   *
   * 打开 --forward-subagent-text 后子代理的正文会混在同一个 stdout 里（带
   * parent_tool_use_id），必须按 agent 分流到这里，绝不能进主消息流。
   */
  subagentItems: Record<string, Record<string, Item[]>>;
  /**
   * 子代理的**实时** token 用量：`subagentTokens[sid][agentId]`。
   *
   * 为什么要单独存一份：CLI 的 `task_progress`（带 usage）只在子代理**调用过工具**之后
   * 才发，一个只思考、不调工具的子代理在结束前一条进度都不会来——列表上就只剩运行时间，
   * token 要等 `task_notification` 才出现。而 `--forward-subagent-text` 转发过来的
   * assistant 帧一直带着 usage，按 CLI 自己的口径（`prompt + output`，取最后一次请求）
   * 算出来与最终那条通知同源（`lib/usage.messageTokens`）。
   */
  subagentTokens: Record<string, Record<string, number>>;
  /**
   * 要在右侧栏打开的子代理对话。右侧栏的标签是它自己管的，这里只放一个「请求」，
   * nonce 让重复点同一张卡片也能把标签切回来。
   *
   * 请求是一次性的：右侧栏消费完必须 `clearSubagentView`（否则关掉侧栏再打开、
   * 组件重新挂载时会把上面那条请求重放一遍，用户会莫名其妙落在一个子代理标签上）。
   */
  subagentView: { agentId: string; label: string; nonce: number } | null;
  perms: Record<string, PermissionPayload[]>;
  /**
   * 每条对话挂起等用户决定的审批/提问条数：`attention[sid]`。
   *
   * 与 `perms` 分工不同：`perms` 是**这条对话的卡片**（只对打开过、连着的会话有值），
   * 这一份是**跨对话的提示**——「另一条对话卡在审批上」要能告诉没打开它的标签页。
   * 两个来源：`GET /api/conversations` 的 `pending`（整份对齐）与系统通道的
   * `session.attention`（实时改一条）。见 `BroadcastSessionAttention`。
   */
  attention: Record<string, number>;
  inits: Record<string, InitPayload>;
  states: Record<string, string>;
  /**
   * 后端记的「还没结束的后台任务」：`liveTasks[sid]`（task_id ↔ tool_use_id）。
   *
   * 列表本身仍从消息流现算（见 lib/backgroundTasks），这一份只补一个东西：
   * `task_id` 只出现在实时的 task_started 里，中途连上来的设备走转录回放拿不到它，
   * 界面上「进行中」的条目就点不了中止。随 session.snapshot 一起来。
   */
  liveTasks: Record<string, LiveTask[]>;
  /**
   * 「待发送」队列：`queued[sid]`。回合进行中主手势（Enter / 发送按钮）投递哪一档由
   * 「繁忙时的发送行为」决定（`lib/busyEnter`）：默认只入队（可编辑、可删），本轮正常
   * 结束后自动发队首；选「插话发送」才立刻写进 stdin 并进本轮。`Ctrl/⌘+Enter` 永远用
   * 另一档。见 lib/queue.ts 与 store.flushQueued。
   */
  queued: Record<string, QueuedPrompt[]>;
  conns: Record<string, ConnInfo>;
  /**
   * 起不来的对话**为什么**起不来，`blocked[sid]`。
   *
   * 目前只放一种情况：后端回「目录未授权」（会话 cwd 不在任何已授权工作区里）。
   * 这条结论在**发消息时**才会出现（`startSession` 的 403）——打开对话不发
   * `/api/session`（见 `openConversation`），所以翻历史时不会知道目录没授权。
   * 那时进程根本没起，也就没有连接，界面必须单独说清原因并给出「添加为工作区」
   * 的入口，否则用户只看到「发送失败」。
   * 存成一句已翻译好的文案：它由 `startSession` 写入，渲染时直接摆。
   */
  blocked: Record<string, { cwd: string; text: string }>;
  /**
   * 一轮跑完、但用户还没打开看过的对话。侧栏用它显示绿点；
   * 打开对话（setActive）即清除，否则绿点会一直挂着。
   */
  doneIds: Record<string, boolean>;
  /**
   * 每个会话当前生效的权限模式，只认 CLI 报上来的值（system/status 与 system/init）。
   * 界面上「记住自己点过什么」会骗人：模型自己 ExitPlanMode、回包被拒、
   * 重启后进程换了默认模式，都只有 CLI 知道。
   */
  modes: Record<string, string>;
  /**
   * 新对话页上**临时**选中的会话模式（standard / minimal）。
   *
   * **只影响这一次新建**，不写本机偏好：新对话页那枚胶囊是「这条对话怎么起」的
   * 参数，不是全局设置。`null` 表示没选过，此时用设置 → CLI 里那一档
   * （`lib/sessionMode` 的本机偏好）——存成 null 而不是把偏好抄一份，是为了让
   * 设置页改完默认档之后，正开着的新对话页立刻跟上（抄一份就会停在旧值上）。
   * 新建结束复位回 `null`。
   */
  newChatMode: SessionMode | null;
  /** 在新对话页上改这一档（只改本地，不落 localStorage）；传 null 清掉临时选择。 */
  setNewChatMode: (mode: SessionMode | null) => void;
  /**
   * 新对话页上临时选过的权限档位；`null` = 没选过，用设置里那一份默认。
   *
   * **只管这一次新建**：草稿态新对话页还没有对话 id，没有 `conversations.json`
   * 记录可写（空对话按约定不落元数据），而写进 `settings.permission_mode` 就是
   * 「以后所有新对话都按这一档」——用户在这一页上换一档不该改掉默认值（他报的
   * 正是这个）。所以先记在这里，首条消息落地时作为 `permission_mode` 带给后端。
   *
   * 与 `newChatMode` 同一条规矩：新建结束复位回 `null`；**新建对话时不再抄一份
   * 设置的默认**（那会让设置页改完之后这一页停在旧值上）。
   */
  newChatPermission: string | null;
  /** 在新对话页上改权限档位（只改本地，不落 localStorage、不碰设置）；传 null 清掉。 */
  setNewChatPermission: (mode: string | null) => void;
  /**
   * 「草稿态新对话页」现在开着没有（= `activeId === null` 且用户明确要新对话）。
   *
   * 为什么需要一个响应式字段，而不是让侧栏去读 localStorage：侧栏要据此插一条
   * **虚拟的「新对话」行**——否则点了「+」之后工作区里什么都没有，看起来像没反应。
   * localStorage 不是 store 的一部分，读它不会触发重渲染。
   *
   * 与 `ccweb-new-chat` 那个持久化标记**同一个事实的两份表示**：这个给本次渲染用，
   * 那个给刷新之后用；写入点只有 `openNewChatDraft` / `setActive` 两处，不会漂。
   */
  newChatDraft: boolean;
  /**
   * 每个会话的实时用量（上下文 / 缓存命中 / 输出速度）。
   * 只从 CLI 真实给出的 usage 派生，见 lib/usage 的说明。
   */
  usage: Record<string, UsageSnapshot>;

  // 「拉目录 / 单模型验证」不在这里：它与对话零耦合，只在设置弹窗里用，
  // 见 `store/useModelsStore`。

  loading: boolean;
  error: string | null;
  /**
   * 一次性轻提示（toast）：只报一句人话，几秒后自己消失。
   *
   * 与 `error` 分开：错误条要用户处理（带关闭键、不会被自动收掉），
   * 而「麻烦先取消归档」这类说明看完就过去了。`seq` 让重复点同一处也能重新计时。
   */
  /**
   * `aboveModal` 让这条 toast **压在模态之上**（`Toast` 用它抬 z-index）。
   *
   * 默认 false：弹窗里正在填表单时，一条两秒就消失的话浮在模态上面会挡住输入。
   * 只有「应用级状态提醒」才用它——目前只有附件占用（见 `lib/attachmentUsage`）：
   * 那条提醒恰恰要盖过首屏可能出现的「claude 未安装」弹窗，否则用户根本看不见。
   * 它仍然是 `pointer-events-none`，不挡任何操作。
   */
  toast: { seq: number; text: string; aboveModal?: boolean } | null;

  bootstrap: () => Promise<void>;
  loadSettings: () => Promise<void>;
  /** 重新拉 /api/info（改完 TCP 端口后刷新监听状态）。 */
  loadInfo: () => Promise<void>;
  /** 注销：吊销后端会话、清本地凭据并回到鉴权页。 */
  logout: () => Promise<void>;
  saveSettings: (patch: SettingsPatch) => Promise<boolean>;
  selectModel: (provider: string, model: string, effort?: string) => Promise<void>;
  /**
   * 保存「加速」页的代理与 npm 镜像源。
   *
   * 两者都是 claude 子进程的启动环境变量（`HTTPS_PROXY` / `npm_config_registry`），
   * 所以与命令沙箱走同一条路：保存后按原对话 id 重开所有存活会话。
   */
  applyProxy: (url: string, npmMirror?: string) => Promise<{ ok: boolean; warning?: string }>;
  /**
   * 切换命令沙箱开关。
   *
   * 沙箱配置是 claude 的**进程启动参数**（`--settings` 的 sandbox 段），CLI 没有
   * 能改它的控制请求——所以这条**不像别的设置项那样只写盘**：它会按新配置把
   * 存活的会话全部重开（与改代理同一条路，后端 `restartAllSessions`）。
   * 不重开的话，界面上写着「关闭」而正在跑的那几条照样免审批执行命令，
   * 权限菜单也已经掉回原生那套档位——屏幕和进程说的相反。
   *
   * 二次确认在调用方（`CliSettings`），因为「有几个会话会被打断」只有界面知道。
   */
  applySandbox: (enabled: boolean) => Promise<{ ok: boolean; warning?: string }>;
  /**
   * 「改进程启动参数 → 后端把存活会话全部重开」这一类的共用后半段
   * （`applyProxy` / `applySandbox` 都走它）。
   */
  applyRestartAll: (path: string, body: unknown) => Promise<{ ok: boolean; warning?: string }>;

  loadClaudeStatus: () => Promise<void>;
  /** 查询 registry 最新版本；失败只写 claudeError。 */
  checkClaudeUpdate: () => Promise<ClaudeCheck | null>;
  /** 拉一次沙箱依赖状态（启动时、部署页打开时）。失败静默：它只影响菜单档位。 */
  loadSandboxStatus: () => Promise<void>;
  /** 查一次托管运行时（Node.js / Python / 内置浏览器 / 内置 Office）；缺失或升级后未重装时挂横幅 + 首次提示。 */
  loadRuntimesStatus: () => Promise<void>;
  /** 用一份已拿到的语言运行时状态更新横幅（设置页的 store 用）。 */
  setRuntimesMissing: (st: RuntimesStatus) => void;
  /** 用一份已拿到的内置浏览器运行时状态更新横幅（设置页的 store 用）。 */
  setBrowserRuntimeStatus: (st: BrowserStatus) => void;
  /** 用一份已拿到的内置 Office 运行时状态更新横幅（设置页的 store 用）。 */
  setOfficeRuntimeStatus: (st: OfficeStatus) => void;
  /**
   * 拉一次某个工作区的技能清单（磁盘上的 `SKILL.md`），供 `/` 菜单在**没有 CLI 进程**
   * 时兜底。
   *
   * 结果按 cwd 存在 `diskSkills` 里：同一个工作区反复开新对话页不该反复打这个接口。
   * 失败静默（菜单只剩白名单那几条内置指令，与改造前一致），不占全局错误条——它是个锦上添花
   * 的数据源，坏了不影响对话。
   *
   * `force` 跳过缓存，留给「设置 → 技能」装删之后的显式刷新；目前没有调用方传它，
   * 缓存的实际失效点是**页面重载**。
   */
  loadDiskSkills: (cwd: string, force?: boolean) => Promise<void>;
  /** 安装托管 bwrap；成功返回 true。 */
  installSandbox: () => Promise<boolean>;  /** 触发后台安装并轮询进度；成功返回 true。 */
  installClaude: (version: string, source?: string) => Promise<boolean>;
  /** 取消正在进行的安装；没有任务时后端幂等返回当前状态。 */
  cancelClaudeInstall: () => Promise<boolean>;
  /**
   * 清掉最近一次安装任务的记录（部署页「清除下载记录」）。
   *
   * 只清终态：任务还在跑时后端回 409，前端如实报出来——清掉那条进度等于把
   * 一次仍在进行的下载在界面上抹掉，用户既看不到进度也点不到「取消安装」。
   */
  clearClaudeJob: () => Promise<boolean>;
  /** 删除一个已安装且未生效的版本。 */
  deleteClaudeVersion: (version: string) => Promise<boolean>;
  setClaudeActive: (version: string) => Promise<boolean>;
  setClaudeSource: (source: string) => Promise<boolean>;

  refreshSessions: () => Promise<void>;
  /**
   * 重建侧栏那份对话列表（`state.conversations`）。
   *
   * `includeSuperseded` 只给历史记录页用：它要看见「被 `/clear` 取代的旧历史」，
   * 否则误触一次 `/clear` 之后旧转录就再没有任何入口（磁盘上还好好的）。
   * **显式传参 = 切视图并记住；不传 = 沿用当前视图**——推送与重连都无参调用，
   * 历史页开着的时候不能因为它们把那几行抹掉。历史页卸载时传 `false` 切回侧栏视图。
   */
  refreshConversations: (includeSuperseded?: boolean) => Promise<void>;
  refreshWorkspaces: () => Promise<void>;
  addWorkspace: (path: string, open?: boolean) => Promise<boolean>;
  removeWorkspace: (path: string) => Promise<boolean>;
  renameWorkspace: (path: string, name: string) => Promise<boolean>;
  /**
   * 在指定工作区里新建一条对话（先切当前工作区，再创建；不打开旧对话）。
   *
   * `carryDraft` 只给**新对话页的工作区胶囊**传（对齐 DSH 的 `selectWorkspace`）：
   * 站在新对话页时把当前草稿（正文+引用+附件）带到目标工作区，覆盖目标原有的
   * 正文、合并附件。侧栏「+」新建不传——那是「换一个工作区开新对话」，不搬草稿。
   */
  startConversationIn: (path: string, opts?: { carryDraft?: boolean }) => Promise<void>;
  /** 在飞牛文件管理器里显示目录；失败走全局错误条。 */
  openWorkspaceInFiles: (path: string) => Promise<void>;
  browseDirs: (path: string, hidden: boolean) => Promise<FsPickListing>;
  /**
   * 探测应用用户能否直接读写该目录。能读写就不必再申请飞牛授权，
   * 只有 writable=false（ACL 还没授予）时才走 authorizeUserFile。
   */
  probeDir: (path: string) => Promise<FsAccess>;
  /**
   * 把一个目录登记成授权工作区（不切换当前工作区，也不开会话）。
   *
   * 先探测应用用户能不能直接写（能写就不申请），写不进去才请飞牛授予 ACL——
   * 与「添加授权目录」同一条路。返回 `"added"` 表示已登记；`"denied"` 表示没登记成，
   * 其中 `shown: true` 表示原因**已经由 `addWorkspace` 写进全局错误条**，调用方不要
   * 再提示一遍；否则 `reason` 是它该显示的那句话（飞牛授权被取消 / 宿主报错）。
   *
   * **两个入口共用这一份**：历史记录页点开别的目录里的对话、对话区那条
   * 「该目录未授权」的横幅。各写一套的话，「什么时候会弹飞牛授权页」迟早两边不一致。
   */
  authorizeWorkspace: (path: string) => Promise<{ state: "added" | "denied"; reason?: string; shown?: boolean }>;

  /** 在目录选择器里新建一层文件夹，返回新目录绝对路径；失败直接抛错给弹窗展示。 */
  mkdirDir: (parent: string, name: string) => Promise<string>;
  /** 读取飞牛里挑中的图片/PDF（后端只放行这两类），用于转成对话附件。 */
  readHostFile: (path: string) => Promise<HostFile>;
  /**
   * 输入框 `@` 补全：按查询串返回工作区内的候选路径。
   *
   * 查询串原样交给后端分模式（含 `/` 就列那一层目录，否则在工作区里模糊搜索）；
   * `signal` 让下一个按键到来时取消上一次请求，避免慢盘上的迟到响应盖掉新结果。
   */
  completePaths: (cwd: string, query: string, signal?: AbortSignal) => Promise<FsListing>;
  /**
   * 右侧栏「引用到对话」的请求（带单调递增 seq）。Composer 消费一次后清空；
   * 由 `requestMention` 写入、`consumeMentionRequest` 清除。
   */
  mentionRequest: { seq: number; path: string; kind: "file" | "dir" } | null;
  /** 请 Composer 把某个工作区路径以 `@…` 的形式插进输入框（绝对路径，由 Composer 折算）。 */
  requestMention: (path: string, kind: "file" | "dir") => void;
  consumeMentionRequest: () => void;
  /**
   * 「引用选中文本」的请求（带单调递增 seq）：对话区选中正文 → 浮出的「引用文本」
   * → Composer 把那段正文挂成输入卡里的一枚引用 chip。
   *
   * 与 `mentionRequest` 同一条路（seq 去重、消费方清空），只是内容是正文而不是路径。
   * 中间的组件（`ChatPane` → `Composer`）不必再传一层 prop：它不是业务数据，
   * 是一次一次性的编辑请求。
   */
  quoteRequest: { seq: number; text: string } | null;
  /** 请 Composer 把这段正文挂成引用 chip（发送时展开成 `> ` 引用块）。 */
  requestQuote: (text: string) => void;
  consumeQuoteRequest: () => void;
  /**
   * 「把对话滚到这一条」的请求（右侧栏轨迹面板 → 对话区，带单调递增 seq）。
   *
   * 只由 `requestScrollToItem` 写入，不消费、不清空：消费方是 `MessageList`，
   * 它按 seq 去重。清空反而会出事——子代理标签里那份 `MessageList` 也是同一个
   * store 的消费者，谁先挂载谁清掉，主对话就永远收不到这次跳转（「在右侧栏打开」
   * 那次踩过同一个坑，见 AGENTS 里 `openRequest` 的说明）。
   */
  scrollRequest: { seq: number; itemId: string } | null;
  /** 请对话区滚到某一条消息（item id）。 */
  requestScrollToItem: (itemId: string) => void;
  /**
   * 「把焦点放到输入框」的请求（快捷键 `Mod+Alt+E`，带单调递增 seq）。
   *
   * 与 `scrollRequest` 同一条规矩：**消费方不清空它**，只按 seq 去重。
   * 输入框只在对话区已挂载时存在，而这个请求可能在它挂载之前发出（快捷地从
   * 设置页切回来）；清空的话那一次请求就永远丢了，焦点留在原地。
   */
  focusRequest: number;
  /** 请 Composer 把焦点放到输入框（光标移到末尾）。 */
  requestFocusComposer: () => void;
  /**
   * 打开 `cwd` 下**最近一条**对话；`createIfEmpty=false` 时连一条对话都没有就保持
   * 空态（不新建）。只给「切到一个工作区，顺手接上它上次那条」用（`addWorkspace`、
   * `removeWorkspace`）。
   *
   * **不要在「新对话页上发首条消息」时用它**：那会把话投进工作区里最近的那条旧对话
   * （用户以为在开新对话，实际在旧上下文里接着说）。发送走 `createSession`。
   */
  ensureSession: (cwd?: string, createIfEmpty?: boolean) => Promise<SessionInfo | null>;
  /**
   * 进入一张新对话页（**不 spawn、不占会话槽位**）。
   *
   * 只把界面摆到「还没开始的新对话」：`activeId` 置空、记住这个意图（刷新后仍停在这儿）、
   * 收掉别处遗留的空壳。claude 进程与对话 id 都要等首条消息（`materializeNewChat`）。
   *
   * `mode` 是会话模式（standard / minimal）：它是 `--bare` 启动参数，所以在落地那一刻
   * 才用到——这里只用来决定「要不要复用一条模式不符的空壳」。
   * 不传则用新对话页上临时选的那一档（`newChatMode`），再没有才用本机默认。
   */
  createSession: (cwd?: string, mode?: SessionMode) => Promise<void>;
  /**
   * 把「草稿态新对话页」变成一条真正的会话：**发第一条消息时**调用。
   *
   * 五个进程启动参数在这一刻才定下来（cwd / 模式取当前状态，模型 / 提供商 / 推理档位 /
   * 权限档位早已写进全局设置），所以在这之前改选择器都不需要重启进程。
   * 已经在一条会话上时直接返回它的 id（幂等）。
   */
  materializeNewChat: () => Promise<string | null>;
  /**
   * 打开一条既有对话：**只回放历史，不起进程**。
   *
   * 历史是磁盘上的 jsonl，跟子进程无关。打开一条对话是「看」不是「跑」——进来看
   * 历史不该凭空 spawn 一个 176MB 的常驻进程（切十次对话就是十个），也不该把
   * 一条在别的设备上跑着的对话在本机再拉一份。进程只在两种时机起：
   * ① 用户真的发消息（`sendPrompt` → `startSession`）；② 侧栏菜单里显式的「重开」。
   *
   * 例外是**进程已经在跑**（`sessions` 里有它，别的设备刚起过 / 本机没关过）：
   * 那时接上 WS，界面才能看到这一轮的实时流。
   *
   * `onHistory` 在「转录已经铺进消息流」时调用一次，历史记录页借此收起自己。
   */
  openConversation: (id: string, force?: boolean, onHistory?: () => void) => Promise<boolean>;
  /**
   * 往前再要一页历史（分页的「加载更早」）。
   *
   * 与 `MessageList` 原来的「就地展开更多条」不同：那个只是把已经下载好的 items
   * 多显示几十条，**一条新数据都不拉**。分页之后转录只下了尾部几轮，更早的内容
   * 根本不在浏览器里，必须回后端要。
   *
   * 返回装上几条；0 表示没有更早的了（后端回空页或者游标已经到 0）。
   */
  loadOlderPage: (id: string) => Promise<number>;
  /**
   * 按对话 id 把 claude 进程拉起来并接上 WS（**发送消息时**才调用）。
   *
   * 返回 true 表示连接可用（可以往 stdin 写）；false 表示起不来，原因已经落在
   * `blocked`（目录未授权，带入口的黄条）或全局错误条里。
   *
   * `mode` 只给「空对话首次起进程」用：新对话页上选的那一档还没落到任何地方
   * （没有进程、没有记录），必须在 spawn 这一刻带下去。已有内容的对话不传，
   * 沿用 `conv.mode`（后端也是记录优先）。
   *
   * 进程已经在跑时直接返回 true（幂等）：`openConversation` 之后紧接着发送是常态，
   * 那条路径不该再发一次 `POST /api/session`。
   */
  startSession: (id: string, mode?: SessionMode, permissionMode?: string) => Promise<boolean>;
  renameConversation: (id: string, title: string) => Promise<boolean>;
  /**
   * 归档 / 取消归档。
   *
   * `force` 只在「确认过要打断正在跑的工作」之后传：不带它时后端对一条还有活的
   * 对话回 409（`conversation/active`），这里会按 `askConfirm` 问一句再带 `force`
   * 重发。调用方（侧栏 / 历史记录页）因此不需要各自记得先确认。
   */
  archiveConversation: (id: string, archived: boolean, force?: boolean) => Promise<boolean>;
  /**
   * 给一条对话**续保留期**：把转录文件的 mtime 推到现在，倒计时按**当前保留期**
   * 从头再走一遍（180 天档就再有 180 天，不是「+30 天」）。
   *
   * 为什么动文件而不是在应用里记一个「延到某天」：claude 的清理 sweep 只认转录的
   * **文件 mtime**（见坑库 persistence-replay 4.4.2），应用侧多存一个到期时间只是
   * 一块没有执法者的牌子——sweep 该删还是删。所以续期就是 `os.Chtimes`。
   *
   * 没有转录的条目（新建的空对话 / 已被 claude 清掉的空壳）后端回 404：它们没有
   * 可续期的文件，这里返回 false，让调用方提示原因。
   */
  extendConversation: (id: string) => Promise<boolean>;
  pinConversation: (id: string, pinned: boolean) => Promise<boolean>;
  /**
   * 从一条对话复制出新会话并打开它。
   *
   * @param title 列表里显示的「原名（N）」（见 lib/forkTitle）。
   * @param atSeq 转录行号（`Item.row`）；给了就只复制到那一行（含），
   *   省略 / 0 表示复制整份。
   */
  forkConversation: (id: string, title?: string, atSeq?: number) => Promise<boolean>;
  /**
   * 删除一条对话。
   *
   * `skipRefresh` 只给批量删除用：逐条刷新会让 `/api/conversations` 被调 N 次，
   * 后端每删一份转录都要整份回写摘要缓存（400 条约 177 KB/次）。批量路径由
   * `deleteConversations` 在循环结束后统一刷一次。
   */
  deleteConversation: (id: string, opts?: { skipRefresh?: boolean }) => Promise<boolean>;
  /**
   * 批量删除（历史记录页的多选）。逐条串行走 `deleteConversation`，
   * 返回成功删除的条数；失败的留在列表里。
   */
  deleteConversations: (ids: string[]) => Promise<number>;
  closeSession: (id: string) => Promise<void>;
  /** 让切换后的推理等级对已在跑的会话生效（必要时按同一 id 重开进程）。 */
  applyEffortChange: (id: string, effort: string) => Promise<void>;
  /** 关掉进程再按同一 id `--resume` 拉起来，上下文留在转录里。 */
  restartSession: (id: string, mode?: SessionMode) => Promise<boolean>;
  setActive: (id: string | null) => void;
  /**
   * 当前打开的那条对话在**别处**被归档 / 删除了：断开、清桶、换落点、说一句话。
   *
   * 只由 `refreshConversations` 在检测到那条转移时调用（判据见
   * `lib/liveReconcile.activeConversationFate`）——它不是用户动作，不该被别处调用。
   */
  handleActiveFate: (id: string, kind: "archived" | "deleted") => void;
  /** 回到「还没开始的新对话页」（`activeId` 置空，并记住这个意图供刷新后恢复）。 */
  openNewChatDraft: () => void;
  connect: (id: string) => void;
  disconnect: (id: string) => void;

  sendPrompt: (
    text: string,
    attachments?: WireAttachment[],
    attachmentLabel?: string,
    opts?: { priority?: "now" },
  ) => Promise<boolean>;
  /**
   * 只入队，不立刻写给 claude。回合进行中按 Enter 走这里；空闲时 Enter 语义不变
   * （入队后立刻发队首）。返回 false 表示没入队（满了 / 没有活动对话）。
   */
  enqueuePrompt: (text: string, attachments?: WireAttachment[], attachmentLabel?: string) => boolean;
  /** 从待发送里删掉一条。 */
  dropQueued: (id: string) => void;
  /** 改一条待发送的正文/附件（位置不变）；正文与附件都空等于删掉它。 */
  editQueued: (id: string, text: string, attachments?: WireAttachment[]) => void;
  /**
   * 标记「正在编辑哪一条待发送」。命中的那条在队首时按住自动发送——
   * 否则用户改到一半，这一轮结束就会把**旧文本**发出去、改动一起丢了。
   */
  setEditingQueued: (id: string | null) => void;
  /** 立刻把一条待发送消息写进 stdin（回合进行中就是插话）。失败放回队首。 */
  steerQueued: (id: string) => Promise<boolean>;
  /**
   * 把队首发出去。**只由「这一轮结束」的 result 事件触发**（见 applyEvent）：
   * 切对话、重连、状态变 ready 都不自动发——那会把「被中断后暂停的队列」偷偷放出去。
   */
  flushQueued: (sid: string) => Promise<boolean>;
  interrupt: () => void;
  setPermissionMode: (mode: string) => void;
  /**
   * 切换权限档位并**重开当前这条会话**，让沙箱那一半跟着换。
   *
   * 为什么要重启：沙箱配置（`sandbox.filesystem.denyWrite` / `allowUnsandboxedCommands`）
   * 是 claude 的**进程启动参数**（`--settings`），CLI 没有改它的控制请求。运行中
   * `set_permission_mode` 只改得了「Write/Edit 这类工具按哪一档判」——实测以
   * acceptEdits+沙箱启动、中途切 dontAsk，工作区内 Bash 写文件照样成功。
   * 也就是说只切档不重启，界面写着「仅查看」而进程仍能写，比少一个功能更糟。
   *
   * **只重开当前这条**，不是所有在跑的会话：档位是逐对话的（`conversations.json`
   * 的 `permission_mode`），在 A 里切档不该把 B 里正在跑的一轮打断；别的对话下次
   * 被拉起时按它自己记录的档位起，本来就各是各的。
   */
  switchPermissionModeAndRestart: (mode: string) => Promise<void>;
  /** 在右侧栏打开某个子代理的对话。 */
  showSubagent: (agentId: string, label: string) => void;
  /** 右侧栏消费掉「查看子代理对话」请求后清空它（见 subagentView 注释）。 */
  clearSubagentView: () => void;
  /** 停止一个后台任务（子代理 / 后台命令）。 */
  stopTask: (taskId: string) => Promise<void>;
  replyPermission: (
    req: PermissionPayload,
    allow: boolean,
    updatedInput?: unknown,
    updatedPermissions?: unknown,
    message?: string,
  ) => void;

  applyEvent: (sid: string, ev: WireEvent) => void;
  clearError: () => void;
  /** 弹一条轻提示（覆盖上一条并重新计时）。 */
  showToast: (text: string, opts?: { aboveModal?: boolean }) => void;
  clearToast: () => void;
  /**
   * 快捷键速查面板开着没有。
   *
   * 放 store 而不是 `AppShell` 的局部 state：设置 → 通用那一行也要能打开它，
   * 而设置抽屉是懒加载的一整棵子树，把开关当成 prop 一路传下去只为叫出一个
   * 全局面板并不划算。**不落盘**（`ccweb-*` 里没有它）：这是个瞬时视图，
   * 刷新之后重新按 `Mod+/` 就够了。
   */
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
}

const clients = new Map<string, ClaudeClient>();
/** 系统通道：与会话无关的应用级事件（目前只有 claude 有新版本）。
 *
 *  独立一条 WS，而不是复用会话连接：会话连接随对话开关（关对话、换工作区、删对话
 *  都会断），而「有新版本」跟对话无关——没有打开任何对话时也要收得到。
 *  复用 /ws 而不是再加一条 SSE：鉴权（?token=）、心跳、指数重连都已经在这里，
 *  而且 WS 已经过前置网关注入的验证。 */
let systemClient: ClaudeClient | null = null;
/** Git 面板当前盯着的仓库绝对路径；空串 = 不盯。
 *
 *  放在模块级而不是 store state：它只描述「系统通道该订阅什么」，没有任何组件
 *  会因为它的变化重渲染。断线重连后要照这个值重新订阅（服务端订阅跟着连接走，
 *  连接一断就取消了）。 */
/**
 * 每个会话已处理到的事件序号水位（`WireEvent.seq`）。
 *
 * 断线期间后端照样在产出事件（CLI 不会因为浏览器断开就停下），而 WS 只发给当前
 * 订阅者。重连后用 `sync {since: 水位, epoch}` 把这中间的缺口补回来——没有它，
 * 「断开期间跑完的那一轮」的正文、工具结果与结束时的 result（含本轮用量与速度）
 * 全部丢失，只有整页刷新（重建 store → 整份转录回放）才恢复。
 */
const eventSeq = new Map<string, number>();
/**
 * 每个会话记下的「会话对象身份」（`session.Session.Epoch`）。
 *
 * 进程被空闲回收 / 换档位重启后再用同一个 UUID `--resume`，后端的 seq 会从头开始。
 * 只比 seq 会把新进程的前几条当成老进程的续集拼上去，消息流彻底对不上，
 * 所以两者一起带上；对不上就整份重放转录。
 */
const eventEpoch = new Map<string, string>();
/**
 * 已应用过的事件序号，用来去重「补发帧」与「实时广播」的重叠。
 *
 * 补发帧（`session.replay`）与实时广播是两条独立的路：从「后端生成快照 → 前端发
 * sync → 后端回 replay」之间进来的实时事件会先落地，而它们同时也在补发的那一段里。
 * 只按「水位」跳过会把补发整段丢掉（早于水位的那几条恰恰是缺口本身），
 * 不去重则同一段正文出现两遍。所以逐条按序号认。
 *
 * 只留最近一段：序号单调递增，被淘汰的序号不会再出现（补发跨度受后端缓冲上限约束）。
 */
const appliedSeq = new Map<string, Set<number>>();
/**
 * 「这个会话的对齐窗口是被 1 秒兜底冲掉的」。
 *
 * 兜底会把压着的实时事件先应用掉，而它们可能比补发段更晚。此后迟到的补发帧
 * 再逐条追加，就会把开场白塞到结论后面（`items` 按到达顺序排，不按 seq），
 * 于是 turnSpans / replyDividerIds / 「仅最终回答」全跟着错。
 *
 * **只认兜底这一条路**：`endSyncWindow` 还会被正常补发帧、resync、reset 调用，
 * 那些情况下补发内容是新鲜的，必须照常应用。所以由兜底计时器自己置位。
 */
const windowTimedOut = new Set<string>();
/**
 * 本次页面生命周期里已经回放过转录的会话。
 *
 * **不要用 `items[id].length > 0` 判断「要不要回放」**：用户点开一条正在跑的
 * 对话时，WS 先落地几条实时帧就足以让 items 非空——按它跳过回放，更早的历史就
 * 永久缺了（界面上只剩进入之后的内容，标题也退回「新对话」，因为标题是从 items
 * 的首条用户消息推出来的）。只有刷新整页（store 重建、这张表清空）才恢复。
 */
const hydrated = new Map<string, number>();

/** 一条对话的历史分页状态（见 `historyPages`）。 */
export interface HistoryPage {
  /**
   * 下一页的 `before` 游标：当前已加载部分**第一行的物理行号**。
   *
   * 0 表示已经到文件头（没有更早的了）。后端按这个值往前取，所以它是
   * 「已加载范围的左边界」，不是「下一页的第一行」。
   */
  before: number;
  /** 还有没有更早的（后端 `more_before`）。 */
  more: boolean;
  /** **整份**轮清单（与已加载的行无关）。刻度条、跳转都靠它。 */
  turns: TurnOutline[];
  /** 正在拉更早的一页（防重复点、给按钮上 loading）。 */
  loading: boolean;
}
/**
 * 首次连上一条**正在跑**的会话时，重新读一次转录，把「回放快照」与「订阅建立」
 * 之间的空隙补上。
 *
 * 打开对话时转录回放与 `POST /api/session` 是并行的：回放读到 t0，握手完成后才
 * connect（t1）。t0..t1 之间 CLI 产生的内容既不在那份转录快照里、也不会被补发
 * （第一次连上时本地没有水位可补）——界面上就是「少了几条思考 / 工具」。
 * 转录是磁盘上的权威版本，重读一次就能补回来。
 *
 * 值是订阅那一刻的快照序号：读完之后只放行 `seq > floor` 的实时事件，
 * `seq <= floor` 的内容已经在刚读到的转录里，再应用一遍就是重复。
 */
const historyRefresh = new Map<string, number>();

/** 记录一条已应用的事件；返回 false 表示这条之前已经处理过（重复投递）。 */
function markApplied(sid: string, seq: number): boolean {
  let set = appliedSeq.get(sid);
  if (!set) {
    set = new Set<number>();
    appliedSeq.set(sid, set);
  }
  if (set.has(seq)) return false;
  set.add(seq);
  if (set.size > 4096) {
    // 只做一次线性扫描：序号单调，低于「最大序号 - 2048」的不会再出现。
    let high = 0;
    for (const v of set) if (v > high) high = v;
    for (const v of set) if (v <= high - 2048) set.delete(v);
  }
  return true;
}

/**
 * 换会话对象（`epoch` 变了）时把水位与去重集合一起重置。
 *
 * 新进程的序号从 1 重新开始，而旧集合里装的是上一个进程的 1..N：不清的话新进程的
 * 前 N 条事件全部命中「已处理」被丢掉——正是「重启之后那一轮只剩后半截」。
 * 缓冲里的实时事件同理，它们属于旧 epoch 的序号空间，留着会按旧水位乱序应用。
 */
function resetSyncWatermark(sid: string, seq: number, epoch: string): void {
  eventSeq.set(sid, seq);
  eventEpoch.set(sid, epoch);
  appliedSeq.delete(sid);
  pendingLive.delete(sid);
  // 攒着的增量属于旧 epoch：新进程的序号从 1 重新开始，它们落地时会命中新的
  // 去重集合，与「重启之后那一轮只剩后半截」是同一类问题。
  dropStreamQueue(sid);
  windowTimedOut.delete(sid);
  endSyncWindow(sid);
}

/**
 * 流式增量的按帧合并队列（消费方是 `applyEvent` 的入队分支与 `flushStreamQueue`）。
 *
 * `--include-partial-messages` 下每个 token 都是一帧，而浏览器一帧只画一次——
 * 中间那些渲染纯属白算。这里把**同一会话**的 `content_block_delta` 攒到下一次
 * `requestAnimationFrame`，一次 `set` 全部落地。
 *
 * **只有 `content_block_delta` 能进这个队列**：
 *   - `assistant` 到达时 `applyAssistant` 会「摘掉所有流式气泡再按内容块重建」，
 *     它抢在一批增量之前落地的话，那些增量会被补到错误的位置；
 *   - `result` 要立刻 `settleStreaming` 收光标；
 *   - `can_use_tool`（审批）晚一帧都能让用户觉得「点了没反应」；
 *   - `system/task_*` 参与轮次切分与收尾判定。
 * 所以其余帧在 `applyEvent` 里**先把队列 flush 掉**再同步应用。
 *
 * 队列里存的是**原始帧**而不是合并后的文本：`applyCLI` 的增量分支只认
 * `event.delta.{type,text|thinking}`，攒成一批逐条应用与逐帧应用结果完全等价
 * （每帧只是往末尾那条气泡上追加），所以不需要另写一套合并逻辑。
 */
const streamQueue = new Map<string, WireEvent[]>();
/** 该会话的 flush 是否已经排进下一帧（避免一帧里重复排）。 */
const streamQueued = new Set<string>();
/**
 * 正在把队列里的增量逐条交给 `applyEvent` 的标志。
 *
 * 没有它就是一个死循环：`flushStreamQueue` 逐条调用 `applyEvent`，而每条都是
 * `content_block_delta`，会再次命中入队分支又排一帧。置位期间直接走正常路径
 * （去重、水位、`applyCLI` 全都在那里）。
 */
let flushingStream = false;

/**
 * 一帧最多应用多少条增量。
 *
 * 正常 60fps 下一帧只攒得下几条；但后台标签页的 rAF 会被浏览器降频到 1Hz 甚至
 * 完全暂停，回来时可能一次攒几百条。逐条 `applyCLI` 是 O(1) 的（只改末尾一条），
 * 几百条也不至于卡，这个上限只是兜底：超了就先落一批，剩下的排下一帧，
 * 免得一次 `set` 里跑几千次。
 */
const STREAM_BATCH_MAX = 600;

/** 这一帧是不是流式增量（唯一允许进合并队列的帧）。 */
function isStreamDelta(ev: WireEvent): boolean {
  if (ev.kind !== "cli") return false;
  const data = ev.data as { type?: unknown; event?: unknown } | undefined;
  if (!data || data.type !== "stream_event") return false;
  const event = data.event as { type?: unknown } | undefined;
  return event?.type === "content_block_delta";
}

/**
 * 把某个会话攒下的增量一次性应用掉。
 *
 * **去重与水位必须逐条登记**（`markApplied`）：只登记最后一条的话，重连补发会把
 * 整批当成「已处理」跳过，断线期间那一段就永久缺了。
 */
function flushStreamQueue(sid: string): void {
  const queued = streamQueue.get(sid);
  streamQueue.delete(sid);
  streamQueued.delete(sid);
  if (!queued || queued.length === 0) return;
  const apply = useAppStore.getState().applyEvent;
  // 置位期间 `applyEvent` 不再把这些帧重新入队（否则自己排自己，永远落不了地）。
  flushingStream = true;
  try {
    for (const ev of queued) apply(sid, ev);
  } finally {
    flushingStream = false;
  }
}

/** 排一次 flush；同一会话一帧只排一次。 */
function scheduleStreamFlush(sid: string): void {
  if (streamQueued.has(sid)) return;
  streamQueued.add(sid);
  // `requestAnimationFrame` 在后台标签页里会被降频/暂停，`setTimeout` 兜底：
  // 两条路都排着，谁先到谁 flush（`flushStreamQueue` 自己会清标记，重复调用无害）。
  const run = () => {
    if (!streamQueued.has(sid)) return;
    flushStreamQueue(sid);
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  window.setTimeout(run, 32);
}

/** 丢弃某个会话攒着的增量（会话被删 / 进程结束 / 换 epoch）。 */
function dropStreamQueue(sid: string): void {
  streamQueue.delete(sid);
  streamQueued.delete(sid);
}

/**
 * 已经发出 `sync`、还没收到 `session.replay` 的会话。
 *
 * 这段时间里到达的实时事件**不能立即应用**：它可能比补发的那一段还晚，先落地就会
 * 让消息流的顺序颠倒（例如 result 抢在它对应的助手正文前面）。所以先压进
 * `pendingLive`，等补发帧到了再把两边按序号合起来统一应用。
 */
const awaitingReplay = new Set<string>();
/** 对齐窗口里暂存的实时事件（见 awaitingReplay）。 */
const pendingLive = new Map<string, WireEvent[]>();
/** sync 发出后的兜底计时器：后端没回补发帧时也不能让消息流一直卡着。 */
const syncTimers = new Map<string, number>();

/** 结束一次对齐窗口：清掉缓冲与计时器。 */
function endSyncWindow(sid: string): void {
  awaitingReplay.delete(sid);
  const timer = syncTimers.get(sid);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    syncTimers.delete(sid);
  }
}

/** 把缓冲住的实时事件按序号顺序应用掉（兜底路径 / 补发帧之后的余量）。 */
function flushLive(sid: string): void {
  const buffered = pendingLive.get(sid) ?? [];
  pendingLive.delete(sid);
  // 按 seq 排序再应用：缓冲里是到达顺序，不是产生顺序（补发帧之后还可能追进来）。
  buffered.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  for (const ev of buffered) useAppStore.getState().applyEvent(sid, ev);
}

/**
 * 正在**回放历史**的对话（`openConversation`）。同一 id 被并发打开时第二次只等它。
 *
 * **只装回放，不装起进程**：`openConversation` 现在不 spawn（见那里的注释），而
 * `startSession` 要起进程——两者混用一张表的话，「点开一条对话、趁转录还在读就发消息」
 * 会命中这条回放的 promise、拿到 true，但进程根本没起（随后 `waitForOpen` 超时，
 * 界面报「连接尚未就绪」）。见下面 `spawnPromises`。
 */
const resumePromises = new Map<string, Promise<boolean>>();
/**
 * 正在**起进程**的对话（`startSession`）。
 *
 * 与 `resumePromises` 分开的理由见上：一张表同时表示「历史在读」与「进程在起」，
 * 调用方分不清等来的是哪一件事。这里只给 `startSession` 用。
 */
const spawnPromises = new Map<string, Promise<boolean>>();
/** 正在重开的会话：连点两次模型菜单、或档位重开与手动重启撞在一起时只做一次。 */
const restartPromises = new Map<string, Promise<boolean>>();
/** 正在发待发送队首的会话：结果事件与 ready 事件可能挨着到，不加锁会连发两条。 */
const flushing = new Set<string>();
/** 正在编辑的那条待发送（只可能有一条：输入框上方的面板同一时刻只展开一个编辑框）。 */
let editingQueuedId: string | null = null;
/**
 * 开始编辑时所在的会话。
 *
 * 结束编辑要补发「被跳过的那次自动发送」，而 `flushPending` 是按会话记的：
 * 用结束时的 `activeId` 会补错地方——切对话时 Composer 的清理 effect 在新对话上
 * 调一次 `onEditingQueued(null)`，那里删的是新会话（本来就没记过），
 * 老会话那条永远留着，队首再也不会自动发出去。
 */
let editingSessionId: string | null = null;
/** 因为「正在编辑」被跳过的那次自动发送，编辑结束后补上。 */
const flushPending = new Set<string>();
/**
 * 每条对话最近一次「审批条数推送」到达的时刻（`session.attention`）。
 *
 * 列表刷新是整份快照，但它在 NAS 上要重扫全部转录、慢到一两秒：请求发出之后才
 * 到的推送比这份快照新，不能被它盖回旧计数（见 refreshConversations）。
 */
const attentionAt = new Map<string, number>();

/**
 * 列表刷新在途期间到达的「单行补丁」（`conversation.state` / `conversation.title`）。
 *
 * 与 `attentionAt` 同一个问题：`GET /api/conversations` 在 NAS 上要重扫全部转录、
 * 慢到一两秒，而它在**发出那一刻**就定下了 live/state。这期间后端推来「这条开始跑了」
 * 之后，那份旧快照回来会把刚写上去的 `busy` 盖回 `ready`——侧栏转圈闪一下就不见了，
 * 而这一轮其实还在跑。对齐 DSH 的 `listMutations`（在途补丁，回包到达时叠加）。
 *
 * 请求发出时记下序号，回包落地时只应用「发出之后」到达的那些。
 */
const conversationPatches = new Map<string, { at: number; patch: Partial<ConversationInfo> }>();

/** 记一条「列表快照发出之后到达的单行事实」，回包落地时叠加。 */
function noteConversationPatch(id: string, patch: Partial<ConversationInfo>) {
  const cur = conversationPatches.get(id);
  conversationPatches.set(id, { at: Date.now(), patch: { ...cur?.patch, ...patch } });
}

/**
 * 补丁的保留上限。
 *
 * 留着是为了「那一行还没进本机列表」（别的设备刚新建，`conversations.changed`
 * 与这条推送同时在路上）：这时它不能丢，下一次刷新落地时要叠上去。但也不能永远留着
 * ——那条对话可能已经被删掉，patch 就成了一条再也不会被消费的残项。
 */
const CONVERSATION_PATCH_TTL_MS = 10 * 60 * 1000;

/** 丢掉过期的补丁（每次列表落地时顺手做一次）。 */
function pruneConversationPatches(now: number) {
  for (const [id, pushed] of [...conversationPatches]) {
    if (now - pushed.at > CONVERSATION_PATCH_TTL_MS) conversationPatches.delete(id);
  }
}

/** 从对话列表里抽出「哪几条在等用户处理」（`pending > 0`，其余不占键）。 */
function seedAttention(list: readonly ConversationInfo[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of list) {
    const n = Math.max(0, c.pending ?? 0);
    if (n > 0) out[c.id] = n;
  }
  return out;
}

/** toast 的停留时间：够看完一句「先取消归档」，又不至于挡着下面接着点。 */
export const TOAST_MS = 4000;
let toastSeq = 0;
let toastTimer: number | null = null;

// openSeq 记录「用户最近一次想打开/切换对话」的序号。openConversation 里有多段 await，
// 迟到的旧请求不能在结束时把 activeId 改回它自己 —— 用户看到的是他最后点的那条。
//
// **新建 / 归档 / 删除也要递增它**：它们同样改 `activeId`。不参与这套序号的后果是
// 「冷启动 --resume 期间点新对话，几秒后旧对话的回包又把用户抢回去」，甚至把刚归档
// 的对话重新拉起来（那条 open 的 connect 不在 seq 保护里）。
let openSeq = 0;

// startingCount 是 `starting` 的来源：新建与起进程可能同时进行（用户在启动期间点了别的
// 对话），布尔值会互相覆盖——一方结束就把另一方的「启动中」也关掉，或者反过来永久
// 卡在 true（输入框与「新对话」按钮一起禁用，只能靠再开一条对话自愈）。
//
// **`starting` 只表示「claude 进程在起」**，界面据此写「正在启动 Claude…」。打开一条
// 已有对话**不算**：那条路径只回放磁盘上的转录、不 spawn（见 `openConversation`），
// 挂上它会让「进入一条已停止的对话」先闪一句「正在启动 Claude…」——进程压根没起来。
// 回放中那一档是另一个状态（`replayingHistory`，只压布局、不禁用输入框）。
let startingCount = 0;

/**
 * 每条正在打开的对话「历史已经铺好」的那个 promise。
 *
 * 同一个 id 被并发打开时，第二次走的是「已经在开」的分支：它只等转录那一步，
 * 不重复发请求。历史记录页靠它先收起自己。
 */
const historyPromises = new Map<string, Promise<void>>();

/**
 * 清掉某个会话在 store 里的**全部**痕迹：state 桶 + 模块级那一堆按 id 存的表。
 *
 * 删除/关闭对话后不清，这些数组（含整份 tool 结果）会一直常驻内存；模块级那些更隐蔽
 * ——水位、补发缓冲、`hydrated` 都按 id 记账，不清就随对话数量线性长，
 * 而且同一 id 被重新建出来（分叉/恢复）时会带着上一条对话的残留。
 *
 * **state 桶的清单在 `lib/sessionBuckets`**（`SessionBuckets` 类型 + 直测）；
 * 这里只负责模块级那些进不了纯函数的东西。
 */
function purgeSession(state: SessionBuckets, id: string) {
  purgeSessionBuckets(state, id);
  forgetSilence(id);
  eventSeq.delete(id);
  eventEpoch.delete(id);
  appliedSeq.delete(id);
  pendingLive.delete(id);
  historyRefresh.delete(id);
  hydrated.delete(id);
  // 攒着还没落地的流式增量：会话没了，它们落下去只会往一个空列表里写半句话。
  dropStreamQueue(id);
  endSyncWindow(id);
}

/**
 * 模型提问卡片的草稿跟着请求走：请求有结论（本机提交 / 别的设备答掉 / CLI 自己收尾 /
 * 进程结束 / 中断）就把它清掉，否则下次同 id 的卡片会带着一份过期答案回填。
 */
function dropAskDrafts(perms: readonly { request_id: string }[] | undefined) {
  for (const p of perms ?? []) clearAskProgress(p.request_id);
}

/** 正在创建的新对话；此时发送必须等它落定，不能发到上一个 active。 */
let createTask: Promise<SessionInfo | null> | null = null;
const ACTIVE_KEY = "ccweb-active-session";
let bootstrapPromise: Promise<void> | null = null;
/** 安装进度轮询句柄；同一时刻只允许一条轮询链。 */
let claudePollTimer: number | null = null;

function token(): string {
  try {
    return localStorage.getItem("ccweb-token") ?? "";
  } catch {
    return "";
  }
}

/** 把 `AppState` 折成 `lib/providerForm.capacityRestartNeeded` 的入参。
 *
 *  判定逻辑本身在 lib 里（与 `ChatPane` 共用同一份，两边答案必须一致）；这里只负责
 *  从 store 里取出「这条会话此刻的状态与进程报的模型」。**旧值取 `sess`（进程报的）
 *  而不是 `conversations.json` 的记录**：记录可能已经被这次操作写过，拿它当旧值等于
 * 新旧相同、永远判不出要重启。 */
function capacityRestartNeededFor(
  s: AppState,
  id: string,
  sess: SessionInfo,
  provider: string,
  model: string,
): boolean {
  return capacityRestartNeeded({
    settings: s.settings,
    state: s.states[id],
    sessionState: sess.state,
    fromProvider: sess.provider ?? "",
    fromModel: sess.model ?? "",
    toProvider: provider,
    toModel: model,
  });
}

/**
 * 合成三类托管运行时的「缺 / 需要更新」状态，更新横幅与首次提示。
 *
 * 三个来源（语言运行时 `/api/runtimes`、内置浏览器 `/api/browser`、内置 Office
 * `/api/office`）各自更新自己那一位，判定与「只提示一次」的语义只有这一份。
 * 设置页 / 首屏都拿同一套状态回写，否则装完之后横幅还挂着、要刷新才消失。
 */
function applyRuntimeNotice(
  patch: Partial<
    Pick<AppState, "runtimeCoreMissing" | "runtimeCoreOutdated" | "runtimeBrowserOutdated" | "runtimeOfficeOutdated">
  >,
  set: (p: Partial<AppState>) => void,
  get: () => AppState,
): void {
  const coreMissing = patch.runtimeCoreMissing ?? get().runtimeCoreMissing;
  const coreOutdated = patch.runtimeCoreOutdated ?? get().runtimeCoreOutdated;
  const browserOutdated = patch.runtimeBrowserOutdated ?? get().runtimeBrowserOutdated;
  const officeOutdated = patch.runtimeOfficeOutdated ?? get().runtimeOfficeOutdated;
  const missing = coreMissing || browserOutdated || officeOutdated;
  const outdated = coreOutdated || browserOutdated || officeOutdated;
  const prev = get().runtimesMissing;
  set({
    ...patch,
    runtimesMissing: missing,
    runtimesOutdated: missing && outdated,
  });
  // 与沙箱同一条策略：**只在本次页面生命周期里第一次发现时弹一次**。
  // 设置页会反复轮询这个状态，每次都弹就是噪音；常驻的那份提示
  // 交给对话页顶部的横幅（ChatPane 的 runtimesMissing）。
  if (missing && !prev) {
    get().showToast(
      outdated
        ? tr(
            get().settings?.locale,
            "本应用升级后，部分托管运行时需要更新，相关功能暂不可用（设置 → 运行时 / 设置 → MCP 可更新）",
            "The app was upgraded, so some hosted runtimes need an update and their features are unavailable (update under Settings → Runtimes / Settings → MCP)",
          )
        : tr(
            get().settings?.locale,
            "托管运行时未安装：内置浏览器与 Office 暂不可用（设置 → 运行时 可安装）",
            "Hosted runtimes are not installed, so the built-in browser and Office are unavailable (install under Settings → Runtimes)",
          ),
    );
  }
}

/** 用一份语言运行时状态更新「缺不缺 / 需要更新」的判定位。 */
function setRuntimesMissing(
  st: RuntimesStatus,
  set: (p: Partial<AppState>) => void,
  get: () => AppState,
): void {
  // 平台不支持时不提示「去装」——那按钮点了必然失败，只说事实（这一句
  // 由设置页负责），对话页不必挂横幅。
  const missing = st.supported && st.needed;
  // 磁盘上有旧托管版本（升级 ccweb 之后钉的版本变了）不算「未安装」：
  // 能力虽然同样不可用，但用户装过、只是要更新，文案说错会让人以为东西丢了。
  const outdated = missing && Boolean(st.node.outdated_version || st.python.outdated_version);
  applyRuntimeNotice({ runtimeCoreMissing: missing, runtimeCoreOutdated: outdated }, set, get);
}

/** 升级后旧版本的目录还在、当前版本没装：算「需要更新」而不是「未安装」。 */
function staleUpgrade(st: { installed: boolean; stale_versions?: string[] }): boolean {
  return !st.installed && (st.stale_versions ?? []).length > 0;
}

/** 打开系统通道（幂等）。系统通道只收应用级事件（claude 更新、对话列表变化），事件交给 applyEvent 统一处理。 */
function openSystemChannel(): void {
  if (systemClient) return;
  let firstOpen = true;
  const client = new ClaudeClient("", token(), {
    // 只放行应用级事件：别的 kind 落到 applyEvent 会带着空 sid 写进各会话的桶里。
    onEvent: (ev) => {
      // 自动化任务可能在没人看屏幕时新建对话，这里收到就刷新列表。
      // `session.attention` 也要放行：那条载荷自带会话 id，与「打开着哪条」无关。
      if (
        ev.kind === "claude.update" ||
        ev.kind === "conversations.changed" ||
        ev.kind === "conversation.title" ||
        ev.kind === "conversation.mode" ||
        // 「用户的最后一句消息时间推进了」：别的设备 / IM 机器人 / 定时任务往已有
        // 对话里发消息时，侧栏那一行要立刻按新时间重排（折叠在「展开其余」里也要
        // 跳到顶部），不能等本轮结束的整份列表刷新。
        ev.kind === "conversation.activity" ||
        ev.kind === "conversation.state" ||
        // 「这条对话还有几个后台活在跑」：主任务收尾后子代理仍在跑时，`state` 已经
        // 回到 ready，侧栏那一行只能靠这条把转圈点上 / 收掉（见 conversationStatus）。
        ev.kind === "conversation.agents" ||
        // host 结算后的用量投影（上下文占用 / 会话累计 / decode 速度）。
        ev.kind === "conversation.usage" ||
        ev.kind === "git.changed" ||
        ev.kind === "session.attention" ||
        ev.kind === "settings.changed" ||
        // 「自动化任务列表变了」：别的设备增删改、到点投递记账、模型通过
        // mcp-ccweb 建任务，都要让开着这一页的设备重拉一次（见坑库 schedule-titles）。
        ev.kind === "schedules.changed" ||
        // 模型 terminal_open 打开的 agent 终端：载荷自带对话 id，切到那条对话时补开标签。
        ev.kind === "terminal.open"
      ) {
        useAppStore.getState().applyEvent("", ev);
      }
    },
    onStatus: (status) => {
      if (status !== "open") return;
      // 服务端的订阅跟着连接走，旧连接一断就没了：每次连上都要把发送函数重新
      // 绑给这条连接，再整份补发一次（`sent` 集合在断开时已经清空）。
      bindGitWatchSender((cmd) => client.send(cmd));
      sendGitWatch(true);
      // 首次连接后的状态由 bootstrap 自己拉；重连成功后补一次——断线期间可能有新版，
      // 也可能有自动化任务新建/跑完了一条对话（不补拉的话侧栏停在「新对话 + 转圈」）。
      if (firstOpen) {
        firstOpen = false;
        return;
      }
      void useAppStore.getState().loadClaudeStatus();
      void useAppStore.getState().refreshConversations();
      // 断线期间别的设备改的设置（新增提供商 / 换模型）不会有推送补上，重连后补拉一次。
      void useAppStore.getState().loadSettings();
      // 自动化任务同理：断线期间的增删改与投递记账都不会补推。
      void useScheduleStore.getState().load();
      // 断线期间的仓库变化不会有推送补上，重新连上时主动把每个订阅的仓库刷一次。
      for (const cwd of watchedGitCwds()) notifyGitChanged(cwd);
    },
    // 系统通道不设次数上限：它跟对话无关，长期离线（NAS 关机、手机在飞行模式）时
    // 也必须在恢复之后自己接上，否则「有新版本 / 别的设备新建了对话」永远收不到。
    // **会话通道现在也是无限的**（见 `SESSION_RETRY`）：那条的「用尽即停」原本靠一条
    // 早就被删掉的红条兜着，剩下的只有「永远不再重试」。界面的正确性改由
    // `reconcileLive` 用 HTTP 负责，WS 只管实时流。
  }, SYSTEM_RETRY);
  systemClient = client;
  client.connect();
  // 可见性只在系统通道打开后才有意义（订阅本身挂在它上面）：挂一次，进程内常驻。
  attachGitWatchVisibility();
}

function readActiveId(): string {
  try {
    return localStorage.getItem(ACTIVE_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeActiveId(id: string | null): void {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
  } catch {
    // 隐私模式忽略
  }
}

/**
 * 「用户此刻停在一张还没开始的新对话页上」这个状态的持久化标记。
 *
 * 为什么需要它：新对话页是 `activeId === null`，而 `null` 同时也可以表示「什么都没有」。
 * 首屏 `bootstrap` 分不清这两者，于是会去打开当前工作区最近的一条对话——用户按了
 * 「新对话」、刷新一下就被拉进一条旧对话里，白等一次 `--resume` 冷启动。
 *
 * 存 `ACTIVE_KEY` 本身不行：那个键的值要么是会话 id、要么没有，写不进「新」这个语义。
 * 所以单独一个键，与 `ACTIVE_KEY` **互斥写入**：`setActive(id)` 时清掉它，
 * 进新对话页时只置它。
 */
const DRAFT_NEW_KEY = "ccweb-new-chat";

function readDraftNewChat(): boolean {
  try {
    return localStorage.getItem(DRAFT_NEW_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDraftNewChat(on: boolean): void {
  try {
    if (on) localStorage.setItem(DRAFT_NEW_KEY, "1");
    else localStorage.removeItem(DRAFT_NEW_KEY);
  } catch {
    // 隐私模式忽略
  }
}

/**
 * 把子代理的**身份、累计消耗与收尾状态**从后端补齐。
 *
 * 两个调用时机，缺一个就是一类用户可见的症状：
 *
 * ① **回合结束时**（`isTurnResult`）：实时流里 CLI 只给「最后一次请求的上下文有多大」，
 *    累计值只能扫子代理转录。前端跑着的时候按 `tool_uses` 的增长估算，但**没有工具
 *    调用的纯思考请求不发进度帧**，那些 token 估算数不到（实测 236K vs 转录真值 252K）。
 * ② **打开对话 / 重进前端时**（`openConversation` 回放之后）：运行中的子代理在转录里
 *    **还没有 `tool_result`**，所以回放出来的 Agent 卡片上什么都没有——页头的
 *    「子智能体 N」、卡片上的「查看对话」与「停止」、累计用量全都读 `subagent`，
 *    于是一起重进之后就整块消失，直到子代理吐出下一帧才出现（用户截图报过）。
 *    这一趟把后端已经知道的身份与累计量补上去，界面不用等下一帧。
 *
 * 只走 `/api/history/subagent-usage`（只扫 `subagents/` 目录，带 mtime 缓存），
 * **不重读整份主转录**——那要几 MB / 两万行，为几个 token 数不值得。
 *
 * 失败静默：估算值仍在界面上，只是没那么准；下次回合结束 / 打开对话会再试一次。
 */
export async function refreshSubagentUsage(id: string): Promise<void> {
  let states: SubagentState[] | undefined;
  try {
    const res = await apiFetch<{ subagents?: SubagentState[] }>(
      `/api/history/subagent-usage?id=${encodeURIComponent(id)}`,
    );
    states = res.subagents;
  } catch {
    return;
  }
  if (!states || states.length === 0) return;
  useAppStore.setState((s) => {
    const cur = s.items[id];
    if (!cur) return {};
    const next = settleSubagents(cur, states);
    return next === cur ? {} : { items: { ...s.items, [id]: next } };
  });
}

/**
 * 把「这一轮实时跑出来的条目」的转录行号补齐（`at_seq` 只能走行号）。
 *
 * 为什么非补不可：回答刚输出完时那颗「从这条回复分叉」按钮不出现，要刷新页面才出现
 * （用户报的原话）。原因是行号只有转录回放才知道，而实时造出来的条目那时还没落盘。
 *
 * 只查缺行号的那几个 key（`pendingRowKeys`），拿到就按 `rowKey` 折回去。**不重读整份
 * 转录**：那要重排顺序 / 时间戳 / 用量，是这套代码最容易出错的地方，而这里只需要
 * 几个整数。
 *
 * 失败静默：下一轮结束或重开对话时会再试；界面只是少一颗按钮，没有别的损失。
 */
async function locateRows(id: string): Promise<void> {
  const cur = useAppStore.getState().items[id];
  if (!cur || cur.length === 0) return;
  const keys = pendingRowKeys(cur);
  if (keys.length === 0) return;
  let rows: Record<string, number> = {};
  try {
    for (let i = 0; i < keys.length; i += LOCATE_BATCH) {
      const batch = keys.slice(i, i + LOCATE_BATCH);
      const res = await apiFetch<{ rows?: Record<string, number> }>(
        `/api/history/rows?id=${encodeURIComponent(id)}&keys=${encodeURIComponent(batch.join(","))}`,
      );
      if (res?.rows) rows = { ...rows, ...res.rows };
    }
  } catch {
    return;
  }
  if (Object.keys(rows).length === 0) return;
  useAppStore.setState((s) => {
    const live = s.items[id];
    if (!live) return {};
    const next = applyRows(live, rows);
    return next === live ? {} : { items: { ...s.items, [id]: next } };
  });
}

/**
 * 回合结束时补读一次磁盘转录，把**刚写下的**「只在磁盘上」的那几行接进消息流。
 *
 * 为什么需要它：`/goal` 的判定横幅与「停止检查失败」**刷新之后才出现**，不刷新永远
 * 看不到（实测截图报的就是这两个）。根源是 stream-json 根本不下发 `goal_status`
 * 与 `stop_hook_summary`（判定成功与失败的会话都实测过，带 `--include-hook-events`
 * 也一样），那份数据只在磁盘转录里。它们又恰好写在回合彻底结束的那一刻，所以这是
 * 唯一能拿到它们的时机。
 *
 * 与 `locateRows` 一样只读、只补，**不重读整份转录**：整份重放要重排顺序 / 时间戳 /
 * 用量，是这套代码最容易出错的地方。这里只取末尾的判定结果，接在本地流后面。
 *
 * 失败静默：下一轮结束或重开对话时会再试；界面只是少一条横幅，没有别的损失。
 */
async function attachTailGoal(id: string): Promise<void> {
  const cur = useAppStore.getState().items[id];
  if (!cur || cur.length === 0) return;
  let lines: unknown[];
  try {
    const res = await apiFetch<{ lines?: unknown[] }>(
      `/api/history/goal-tail?id=${encodeURIComponent(id)}`,
    );
    lines = res?.lines ?? [];
  } catch {
    return;
  }
  if (lines.length === 0) return;
  useAppStore.setState((s) => {
    const live = s.items[id];
    if (!live) return {};
    const add = tailGoalItems(lines, live);
    if (add.length === 0) return {};
    // 正在跑下一轮时别把横幅插到它中间：只在「本地流末尾」追加，seq 接着排。
    // 这段很短的窗口里用户已经发了下一条消息的话，横幅会落在那条消息之后——
    // 那是它的真实时刻，不该硬挪到前面。
    let seq = live.reduce((max, it) => Math.max(max, it.seq ?? 0), 0) + 1;
    return { items: { ...s.items, [id]: [...live, ...add.map((it) => ({ ...it, seq: seq++ }))] } };
  });
}

/**
 * 一轮开始时**轮询**磁盘转录，把这一轮刚写下的上下文注入接进消息流。
 *
 * **必须轮询，不能读一次**（实测 2.1.337，这是第一版踩的坑）：`system/init` 到达的
 * 那一瞬间（0.483s）转录里 **attachment 是 0 条**，10 条注入要到 0.574s 才落盘——
 * init 比它们早约 90ms。读一次必然读到空，然后永久放弃，于是「刷新之后才看得见」。
 *
 * 时间线（同一份转录实测）：
 *
 *	0.483s  system/init 到达      ← 此刻读：只有 api-request-route 一行
 *	0.574s  10 条 attachment 落盘  ← 这里才有东西
 *	3.19s   第一个 stream_event    ← 模型开始吐字
 *
 * 所以注入仍然比正文早 2.6 秒，只要等到它落盘就能立刻显示。
 *
 * 轮询策略：50ms 一次、最多 3 秒（60 次），**一拿到非空结果就停**。60 次是因为
 * 首轮注入要等 CLI 拼完整个 system prompt（实测 0.57s），压缩后重建会慢一点；
 * 3 秒之后还没等到就当这一轮没有——那通常是真的没有（60% 的后续轮复用上一轮）。
 *
 * 为什么不能只靠 init 帧的内容：init 里只有能力清单（22 个技能**名字**、38 个工具名），
 * 而注入是「这次真塞了什么」——`instructions`（AGENTS.md 全文）、`sandbox_instructions`
 * 在 init 里一个字都没有。
 */
async function attachInjections(id: string): Promise<void> {
  // 同一轮里 init 可能来两次（插话交棒），别开两条轮询抢着往同一个列表里塞。
  if (injectPolls.has(id)) return;
  injectPolls.add(id);
  try {
    const started = Date.now();
    while (Date.now() - started < INJECT_POLL_TIMEOUT_MS) {
      if (!useAppStore.getState().items[id]) return; // 会话已被关掉
      const added = await fetchInjectionAdded(id);
      if (added.length > 0) {
        applyInjections(id, added);
        return;
      }
      await sleep(INJECT_POLL_INTERVAL_MS);
    }
  } finally {
    injectPolls.delete(id);
  }
}

/** 一次补读最多等多久（毫秒）。 */
const INJECT_POLL_TIMEOUT_MS = 3_000;
/** 轮询间隔（毫秒）：注入在 init 之后约 90ms 落盘，50ms 够它在第一次或第二次命中。 */
const INJECT_POLL_INTERVAL_MS = 50;

/** 正在轮询的会话 id，防同一轮里重复起轮询。 */
const injectPolls = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function fetchInjectionAdded(id: string): Promise<InjectionSummary[]> {
  try {
    const res = await apiFetch<{ sets?: InjectionSet[] }>(
      `/api/history/injections?id=${encodeURIComponent(id)}`,
    );
    return flattenInjectionSets(res?.sets ?? []);
  } catch {
    return [];
  }
}

/** 把补读到的注入接进消息流（已经有的行号跳过）。 */
function applyInjections(id: string, added: InjectionSummary[]): void {
  useAppStore.setState((s) => {
    const live = s.items[id];
    if (!live) return {};
    // 已经有的行号不重复插：轮询命中的那一批里可能包含上一轮的就绪状态。
    const known = new Set(live.filter((it): it is InjectItem => it.kind === "inject").map((it) => it.row));
    const fresh = added.filter((inj) => !known.has(inj.row));
    if (fresh.length === 0) return {};
    // 插在**消息流末尾**而不是按 row 归位：实时流里这一轮的 user 气泡刚由本地乐观
    // 插入，而注入的 row 是磁盘行号、比本地条目的行号大得多，按 row 插会一路插到最后
    // ——结果一样，但中间那条判断会让人以为要归位。这里直接追加更直白。
    let seq = live.reduce((max, it) => Math.max(max, it.seq ?? 0), 0) + 1;
    const items: InjectItem[] = fresh.map((inj) => ({
      id: nextId(),
      seq: seq++,
      ts: Date.now(),
      kind: "inject",
      row: inj.row,
      injectType: inj.type,
      role: inj.role,
      size: inj.size,
      names: inj.names,
    }));
    return { items: { ...s.items, [id]: [...live, ...items] } };
  });
}

/**
 * 等 WS 真正 open；新建会话后立刻发送消息时不能只看 HTTP 返回。
 *
 * 上限只包住「这一次发送」：握手正常只有几十毫秒，6 秒还连不上就说明不是慢、而是
 * 断开了，让调用方把「连接尚未就绪，请再发送一次」这条结论交出去（消息与附件都还在
 * 输入框里）。**不要指望客户端自己停下来**：会话通道现在是不限次数重连（见
 * `SESSION_RETRY`），这里必须自己给一个上限，否则一次发送会一直挂着。
 */
function waitForOpen(id: string, timeoutMs = 6_000): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const client = clients.get(id);
      if (client?.ready) return resolve(true);
      if (!client || client.status === "failed" || client.status === "closed") return resolve(false);
      if (Date.now() - started > timeoutMs) return resolve(false);
      window.setTimeout(tick, 60);
    };
    tick();
  });
}

/**
 * 归档时丢掉这条对话的待发送队列。
 *
 * 后端归档会结束进程，队列里那几条**再也不会被发出去**：自动发送只由「本轮正常
 * 结束的 result」触发，而这个进程已经没有下一轮了。留着它们的话，用户取消归档
 * 重开对话时会看见一屏从没发出去的旧消息，点箭头也只会发到一条刚起的会话里——
 * 那是另一条时间线。清掉并在有内容时提一句，别让它静默消失。
 */
function dropArchiveQueue(id: string) {
  const state = useAppStore.getState();
  const pending = state.queued[id] ?? [];
  if (pending.length === 0) return;
  useAppStore.setState((s) => ({ queued: { ...s.queued, [id]: [] } }));
  state.showToast(
    tr(
      state.settings?.locale,
      `归档时丢弃了 ${pending.length} 条待发送消息`,
      `Dropped ${pending.length} queued message(s) when archiving`,
    ),
  );
}

/**
 * 重连补不齐时整份重放转录（`session.resync` 的响应）。
 *
 * 与 `openConversation` 里的回放**不是同一份**：那里还负责起会话、切工作区、
 * 处理失败；这里只做「把磁盘上的历史读回来，跟本地合并」，不碰进程。
 * 也不能复用那里的短路（本地已有 items 就直接返回）——正是因为它有一份残缺的
 * 本地列表才需要重建。
 */
/**
 * 用一次转录响应刷新某条对话的**整份轮清单**，**不动分页游标**。
 *
 * 给整份重读的两条路径用（`replayTranscript` / `refreshHistoryAfterAttach`）：它们
 * 拉的就是默认尾部窗口，「已加载到哪一行」（`before` / `more`）与本地那份可能已经
 * 不同了（用户可能翻过更早的页），覆盖游标会让「加载更早」重复拉同一段。
 * 只借它的 `turns`——那是整份的，与窗口无关，刷新它只为让底栏的轮数跟得上。
 *
 * 之前没有这一格（`historyPages[sid]` 只在 `openConversation` 第一次回放时写）：
 * 断线重连 / resync 之后轮数会退回「已加载的几轮」，与用量同一条毛病的另一面。
 */
function withTurns(
  pages: Record<string, HistoryPage>,
  id: string,
  tr: TranscriptPayload,
): Record<string, HistoryPage> {
  const prev = pages[id];
  // **空清单不覆盖已有的**：转录刚建、第一次请求还没落盘时 `turns` 会缺席或为空，
  // 用它顶掉手里那份整份清单，底栏轮数会从 22 掉回 0。
  const turns = tr.turns && tr.turns.length > 0 ? tr.turns : prev?.turns ?? [];
  // 这两条路径（replayTranscript / refreshHistoryAfterAttach）替换的是默认尾部窗口，
  // 本地已加载的更早页会被 mergeReplayed 丢掉——分页游标必须跟着回落到这份响应，
  // 否则「加载更早」还拿着旧页的 before，会跳过中间一段或永远不再出现。
  return {
    ...pages,
    [id]: {
      before: tr.first_row ?? prev?.before ?? 0,
      more: Boolean(tr.more_before ?? prev?.more ?? false),
      turns,
      loading: false,
    },
  };
}

/**
 * host 用量投影的合并：带 `updatedAt` 时只接受不更旧的快照。
 *
 * 系统通道的 `conversation.usage` 与 HTTP 快照（transcript / 列表 / session.snapshot）
 * 是两条路，可能交错到达；旧快照回来时不能把新状态盖回去（对齐 DSH 的投影按日志
 * 顺序推进，不靠到达顺序）。
 */
function newerUsage(prev: UsageSnapshot | undefined, next: UsageSnapshot | undefined): UsageSnapshot | undefined {
  if (!next) return prev;
  if (!prev) return next;
  const a = next.updatedAt ?? 0;
  const b = prev.updatedAt ?? 0;
  if (a !== 0 && b !== 0 && a < b) return prev;
  return next;
}

/** 会话此刻在不在跑：`states` 优先，`sessions` 列表快照兜底（与 `MessageList` 同一口径）。 */
function runningNow(s: AppState, id: string): boolean {
  return sessionRunning(s.states[id], s.sessions.find((row) => row.id === id)?.state);
}

async function replayTranscript(id: string, get: () => AppState): Promise<void> {
  try {
    const tr = await apiFetch<TranscriptPayload>(`/api/history/transcript?id=${encodeURIComponent(id)}`);
    // 还在跑：最后一轮不盖轮末用量（见 `normalize.attachTurnUsage`）。
    const next = itemsFromTranscript(tr, runningNow(get(), id));
    // 用量投影由 host 折好随转录一起下发；带 updatedAt 的只接受不更旧的那份。
    const usage = tr.usage;
    useAppStore.setState((s) => ({
      items: { ...s.items, [id]: mergeReplayed(next, s.items[id] ?? [], true) },
      // **轮清单跟着一起更新**：底栏「N 轮」读它（`lib/turns.totalTurnCount`），
      // 不更新的话断线重连 / resync 之后轮数会退回「已加载的几轮」——那正是
      // 「刷新之后轮数又变了」的另一半（见 `HistoryPage` 的注释）。
      ...(tr.turns ? { historyPages: withTurns(s.historyPages, id, tr) } : {}),
      ...(usage ? { usage: { ...s.usage, [id]: newerUsage(s.usage[id], usage)! } } : {}),
    }));
  } catch {
    // 转录还没落盘（刚新建的对话）：本地那份就是全部，保持不动。
  }
}

/**
 * 首次连上**正在跑**的会话：重读转录，补掉「回放快照 → 订阅建立」之间产生的内容。
 *
 * 只在本次打开确实回放过转录（`hydrated`）时才走这条路——没回放过的会话（例如
 * 子代理标签直接连）本地消息流就是全部，重读反而会盖掉它。
 */
/**
 * 收掉重读窗口：只放行 `seq > floor` 的实时事件（`seq <= floor` 的内容已经在快照 /
 * 转录里），正在等补发帧则交给 replay 的收尾路径按序号统一应用。
 */
function settleBuffered(id: string, floor: number): void {
  const buffered = (pendingLive.get(id) ?? []).filter(
    (ev) => typeof ev.seq !== "number" || ev.seq > floor,
  );
  if (buffered.length > 0) pendingLive.set(id, buffered);
  else pendingLive.delete(id);
  if (!awaitingReplay.has(id)) flushLive(id);
}

async function refreshHistoryAfterAttach(id: string, floor: number): Promise<void> {
  if (historyRefresh.has(id)) return;
  historyRefresh.set(id, floor);
  try {
    const tr = await apiFetch<TranscriptPayload>(`/api/history/transcript?id=${encodeURIComponent(id)}`);
    // 这条路径只在会话还在跑时进来（见调用处），最后一轮不盖轮末用量。
    const next = itemsFromTranscript(tr, runningNow(useAppStore.getState(), id));
    if (next.length > 0) {
      /**
       * **先把重读窗口里压着的实时帧落到本地，再和转录合并。**
       *
       * 顺序反过来（先合并、再把缓冲冲进 store）两边就没有交汇点：同一段内容在
       * 转录里一份、在冲进来的实时帧里又是一份，而 `applyCLI` 只按内容块重建、
       * 不跟已有历史比——界面上就是同一条回答出现两遍。压着它们的这段时间正好
       * 提供了交汇点，交给 `mergeReplayed` 在交界处按内容去重。
       *
       * 正在等补发帧时自己收窗口：那条路径会按序号统一应用，两边同时冲会把顺序
       * 打乱；此时也跳过合并之外的额外动作（补发帧之后紧跟的 resync 会整份重放）。
       */
      historyRefresh.delete(id);
      settleBuffered(id, floor);
      const usage = tr.usage;
      useAppStore.setState((s) => ({
        // `settle` 必须是 false：这条会话**还在跑**，此刻的流式气泡是正在进行的那条
        // 消息，不是「上一轮留下的光标」。收掉它的话，同一段正文被转录里的完整版本
        // 顶掉之前会先闪一下空白。
        items: { ...s.items, [id]: mergeReplayed(next, s.items[id] ?? []) },
        // 轮清单同上（见 `withTurns`）：不刷新的话这条路径重读完，底栏轮数会退回
        // 「已加载的几轮」。
        ...(tr.turns ? { historyPages: withTurns(s.historyPages, id, tr) } : {}),
        ...(usage ? { usage: { ...s.usage, [id]: newerUsage(s.usage[id], usage)! } } : {}),
      }));
    }
  } catch {
    // 读不到（转录还没落盘 / 被删）：保持现有消息流，别让界面空掉。
  } finally {
    historyRefresh.delete(id);
    // 走到这里还压着事件，只可能是上面没走到合并（转录读不到 / 为空）：按同一口径
    // 放行一次，别让消息流停在那里。
    settleBuffered(id, floor);
  }
}

/**
 * 收到 `session.snapshot` 之后决定要不要补拉断线期间漏掉的事件。
 *
 * 分三种情况：
 *   ① 本地没记过身份（第一次连这条会话 / 刚换进程）：把水位对齐到快照里的序号，
 *      不补——消息流刚由转录回放铺好，再补一遍会叠成两份。
 *   ② 身份变了（进程被回收/重启后用同一 UUID 又起来了，序号从头开始）：光比序号
 *      会把新进程的前几条当成老进程的续集拼上去，直接整份重放转录。
 *   ③ 身份一致、序号有缺口：发 sync 把那段补回来。
 */
function syncMissedEvents(
  sid: string,
  epoch: string | undefined,
  seq: number | undefined,
  busy: boolean,
): void {
  if (!epoch || typeof seq !== "number") return;
  const knownEpoch = eventEpoch.get(sid);
  const knownSeq = eventSeq.get(sid);
  if (knownEpoch !== undefined && knownEpoch !== epoch) {
    // 会话对象换过了（进程被回收/重启后用同一个 UUID 又起来了）：旧 epoch 的序号
    // 没有可比性。水位对齐到新值，**去重集合也要清掉**——新进程的序号从 1 重新
    // 开始，而旧集合里全是 1..N，不清的话新进程的前 N 条事件会被当成「已经处理过」
    // 直接丢掉，界面上就是「重启之后那一轮只有后半截」。
    resetSyncWatermark(sid, seq, epoch);
    // 补不齐就整份重放转录：本地那份消息流属于上一个进程，接不上。
    void replayTranscript(sid, () => useAppStore.getState());
    return;
  }
  eventEpoch.set(sid, epoch);
  if (knownEpoch === undefined || knownSeq === undefined) {
    eventSeq.set(sid, seq);
    // 第一次连上、且这条会话是本次刚回放过转录的：回放读的是磁盘快照，订阅是
    // 之后才建立的，中间那段（冷启动时能有几秒）既不在快照里也没人补。
    // 只在会话还在跑时重读：空闲的会话转录已经写完了，多读一遍纯属浪费。
    const hydratedAt = hydrated.get(sid);
    // 「正在跑」一定要补；已经跑完但握手超过 300ms（冷启动 spawn + initialize 要几秒）
    // 的也要补——回放读完之后转录可能又写进去了几行。本机热打开握手只有几十毫秒，
    // 不值得为它再多解析一遍 jsonl。
    const staleAttach = hydratedAt !== undefined && Date.now() - hydratedAt > 300;
    if (hydratedAt !== undefined && (busy || staleAttach)) void refreshHistoryAfterAttach(sid, seq);
    return;
  }
  if (seq <= knownSeq) return;
  // 对齐窗口：补发帧到达前，实时事件先压着（见 awaitingReplay 的注释）。
  // 上一次窗口的计时器要先撤掉：它会看到 awaitingReplay 里还有这个 sid
  // （新窗口的），提前把缓冲冲掉。
  const previousTimer = syncTimers.get(sid);
  if (previousTimer !== undefined) window.clearTimeout(previousTimer);
  awaitingReplay.add(sid);
  // 兜底：后端没回补发帧（连接又断了 / 版本不匹配）时，1 秒后自己把缓冲的实时事件
  // 应用掉，别让界面一直卡在「已经连上但消息不动」。
  const timer = window.setTimeout(() => {
    if (!awaitingReplay.has(sid)) return;
    windowTimedOut.add(sid);
    endSyncWindow(sid);
    flushLive(sid);
  }, 1000);
  syncTimers.set(sid, timer);
  clients.get(sid)?.send({ kind: "sync", since: knownSeq, epoch });
}

/**
 * 把「后端已经没有这个进程了」这个事实落到界面上。
 *
 * 这是「锁屏回来计时器还在走」那一类症状的收口点，所以它必须**同一次同步段**做完
 * 四件事（分几次 set 的话中间会露出一帧「已经关了但还在转」的界面）：
 *
 *   ① `states[sid]` → `closed`。计时器（`ChatPane` 的 `busy`）、输入框禁用与否、
 *      侧栏那一行的绿点全都读它，这一条落地界面上就不再假装在跑。
 *   ② 悬着的流式气泡收尾（`settleStreaming`）：进程没了，不会再有 result，
 *      留着就是一个永远在闪的光标。
 *   ③ 挂起的审批清空：进程已退出，那张卡片再也批准不了，点下去只会得到一条失效回包。
 *   ④ 断掉那条永远握不上手的 WS——**不然它会一直按退避重连**，并且每次 open 都
 *      再触发一轮 `refreshSessions`。
 *
 * **只动 `gone` 的那些**：`gone: false`（后端报 `ready`，本地还以为在跑）只改状态，
 * 收尾动作交给那条连接自己的 `session.state` 帧——它还在，流式气泡可能真的在写。
 *
 * **不重读转录**：`replayTranscript` 会整份覆盖消息流并重新走一遍 `mergeReplayed`，
 * 而这条路可能是「空闲回收回收了一条空闲会话」（本地那份历史本来就是全的）。
 * 真正需要补尾巴的情形由 `session.snapshot` 的 epoch/seq 判定负责，那是另一条路。
 */
function applyLiveFixes(get: () => AppState, fixes: LiveStateFix[]): void {
  const gone = fixes.filter((f) => f.gone);
  if (fixes.length === 0) return;
  for (const f of gone) {
    // 先关连接：它的 `onStatus("closed")` 会写一次 conns，但那只是展示用的状态。
    const client = clients.get(f.id);
    if (client) {
      client.close();
      clients.delete(f.id);
    }
    dropAskDrafts(get().perms[f.id]);
  }
  useAppStore.setState((s) => {
    const next: Partial<AppState> = {};
    const states = { ...s.states };
    for (const f of fixes) states[f.id] = f.state;
    next.states = states;
    const goneIds = new Set(gone.map((f) => f.id));
    if (goneIds.size > 0) {
      const conns = { ...s.conns };
      const items = { ...s.items };
      const perms = { ...s.perms };
      const conversations = s.conversations.map((c) =>
        goneIds.has(c.id) ? { ...c, live: false, state: "closed" } : c,
      );
      for (const id of goneIds) {
        conns[id] = { state: "closed" };
        const cur = items[id];
        if (cur) items[id] = settleStreaming(cur);
        perms[id] = [];
      }
      next.conns = conns;
      next.items = items;
      next.perms = perms;
      next.conversations = conversations;
    }
    return next;
  });
}

/**
 * 核对一遍「本机以为在跑的那些，后端还认不认」。
 *
 * 三个触发点，缺一不可：
 *   - **WS 重连成功后**（`connect` 的 `onStatus("open")`）：最常见的修复路径；
 *   - **页面重新可见 / 网络恢复**（`bindLiveReconcile`）：锁屏回来往往连
 *     `session.snapshot` 都还没到，而用户第一眼看到的就是那个走了几分钟的计时器；
 *   - **`conversations.changed` 推送**：别的设备归档/删除之后，列表刷新会走这条。
 *
 * `connected` / `pending` 两个豁免在这里算出来：WS 刚 open 的那条是权威（它的
 * 快照就是后端此刻的状态，`states` 由快照写），正在起的那几条 `POST /api/session`
 * 还没把进程登记进 manager——把它们算进来就是「刚发消息就被判成进程没了」。
 */
async function reconcileLive(get: () => AppState): Promise<void> {
  if (reconciling) return;
  reconciling = true;
  try {
    const r = await apiFetch<{ sessions: SessionInfo[] }>("/api/sessions");
    const list = r.sessions ?? [];
    const live = list.map((s) => ({ id: s.id, state: s.state ?? "" }));
    // **用 `alive` 而不是 `status === "open"`**：半开的连接（`readyState` 还是 OPEN，
    // 但锁屏之后一个字节都不过）不能算「有权威快照」——而它恰恰是这条报障里最常见的
    // 形态，按 `open` 豁免就等于把要修的那个症状豁免掉了。
    const connected = [...clients.values()].filter((c) => c.alive).map((c) => c.id);
    const pending = [...spawnPromises.keys(), ...restartPromises.keys()];
    const fixes = reconcileLiveStates({
      states: get().states,
      live,
      connected,
      pending,
    });
    // 后端已经没有这条会话的进程，但本机还留着一条 WS 客户端（典型：锁屏期间后端
    // 重启/回收，旧连接对 /ws 一直 404 无限重连）。不收掉的话 sendPrompt 看到
    // `clients.get(id)` 存在就跳过 startSession，永远发不出消息。这里统一收口：
    // 关连接、删表，并按 gone 走一次状态收尾。
    const fixed = new Set(fixes.map((f) => f.id));
    const liveIDs = new Set(live.map((s) => s.id));
    for (const [id, client] of [...clients.entries()]) {
      if (liveIDs.has(id) || pending.includes(id) || fixed.has(id)) continue;
      client.close();
      clients.delete(id);
      fixes.push({ id, state: "closed", gone: true });
      fixed.add(id);
    }
    // 会话列表整份对齐：它同时是侧栏 live/state 的回落来源（`sessionRunning`）。
    useAppStore.setState({ sessions: list });
    adoptLiveSession(get);
    applyLiveFixes(get, fixes);
  } catch {
    // 网络没恢复：WS 那边会继续按退避重试，下一轮 `open` 会再核对一次。
  } finally {
    reconciling = false;
  }
}

/**
 * 当前打开的那条对话在**后端有进程、本机却没接实时流**时，把 WS 接上。
 *
 * 为什么需要它：`openConversation` 决定「要不要 connect」曾经只读本地 `sessions`
 * 快照，而这条对话的进程完全可能是**在那份快照之后**才起来的——别的设备发消息
 * （`POST /api/session`）、IM 机器人（`DeliverBotChat`）、自动化任务
 * （`DeliverScheduledTask`）都不经过本机。本机那份 `sessions` 里没有它，于是
 * 打开这条对话时一条 WS 都没连：
 *
 *   - 转录回放是磁盘上那一刻的样子，**之后**模型吐的正文、那条 `result`、
 *     以及后端广播的 `prompt.echo`（别处发的那句话）一条都收不到；
 *   - `states` 停在会话列表带来的 `busy`，计时器自己往上走，界面上就是
 *     「只有计时器，多少秒没有响应」，要刷新整页（重建 store → 重放转录）才看见。
 *
 * 判据用 `alive` 而不是 `ready`：半开的连接（锁屏 / 切网之后 `readyState` 还是
 * OPEN、一个字节都不过）在这里等于没连——`clients.has` 会把它当成「已经连上了」，
 * 而它收不到任何东西。关掉再重连是唯一能自救的动作。
 *
 * **只处理 `activeId`**：别的对话等用户打开时再连（`openConversation` 自己会判），
 * 否则每个后台任务都会挂一条 WS。
 */
function adoptLiveSession(get: () => AppState): void {
  const id = get().activeId;
  if (!id) return;
  if (!get().sessions.some((s) => s.id === id)) return;
  ensureLiveConnection(get, id);
}

/**
 * 给一条**确认有进程**的对话接上实时流（幂等）。
 *
 * 调用方负责证明进程存在（`sessions` 里有它，或系统通道的 `conversation.state`
 * 报 `live: true`）。**不能无条件调用**：给一条没有进程的对话连 WS，后端回
 * 404，`ClaudeClient` 会按退避无限重连下去。
 *
 * 三种情形分开处理，**不要一律「关掉重连」**：
 *
 *   - **健康连接**（open 且最近有过呼吸）：什么都不做。这条路径每轮状态迁移都会
 *     走一次（busy → ready → busy），无条件重连等于每轮把实时流打断两次。
 *   - **正在连 / 正在重连**：也不动它。`ClaudeClient` 自己会接上，这里插一脚只是
 *     把退避计数清零、把刚发出去的那次握手扔掉。
 *   - **半开 / 已关闭 / 已放弃**：摘掉重连。半开（`readyState` 还是 OPEN、一个字节
 *     都不过，锁屏与切网之后最常见）是最阴的一种——`clients.has` 会把它当成
 *     「已经连上了」，于是**永远没人再连**，界面就那么停着。
 */
function ensureLiveConnection(get: () => AppState, id: string): void {
  const client = clients.get(id);
  if (client) {
    if (client.alive) return;
    // 正在连的那次自己会接上；`failed` / `closed` / 半开的才需要摘掉。
    if (client.status === "connecting" || client.status === "reconnecting") return;
    client.close();
    clients.delete(id);
  }
  get().connect(id);
}

/**
 * 问一次后端：这条对话此刻有没有常驻进程。顺手把 `sessions` 对齐成最新那份。
 *
 * 与 `reconcileLive` 的分工：那边是「整份核对 + 收陈旧状态」，代价是一次
 * `GET /api/sessions` 与全量状态比较；这里只回答「打开这条要不要连 WS」，
 * 而且结果顺手写回 `sessions`（它就是同一个接口的同一份数据，不写回反而让
 * 下一处判断又回到旧快照上）。
 *
 * 失败按「没进程」处理：连一条 404 的 WS 只会让客户端按退避无限重连，
 * 比「这一轮看不到实时流、刷新一下就有」更糟。
 */
async function sessionLiveOnServer(id: string): Promise<boolean> {
  try {
    const r = await apiFetch<{ sessions: SessionInfo[] }>("/api/sessions");
    const list = r.sessions ?? [];
    useAppStore.setState({ sessions: list });
    return list.some((s) => s.id === id);
  } catch {
    return false;
  }
}

/**
 * 仅用于测试：直接触发一次核对（真实触发点是 WS open / 页面重新可见 / 系统通道推送，
 * 单测里都不跑完整的事件循环）。
 */
export async function __reconcileLiveForTest(): Promise<void> {
  await reconcileLive(() => useAppStore.getState());
}

/** 正在核对；同一时刻只跑一份（三个触发点常常一起到）。 */
let reconciling = false;

/** 可见性 / 在线状态的监听挂没挂（进程内只挂一次）。 */
let reconcileBound = false;
/** 已挂上的监听本身：拆的时候要用同一个函数引用，否则 `removeEventListener` 空转。 */
let reconcileRun: (() => void) | null = null;

/**
 * 把「页面重新可见 / 网络恢复 → 核对 + 催一次 WS」挂上（幂等，进程内常驻）。
 *
 * **不能只靠 `ClaudeClient` 内部那两条监听**：它只处理自己那条 socket，而这里要做的
 * 是「拿 HTTP 问一句后端这条对话还在不在」。两者是两件事：WS 的 `retryNow` 负责
 * 「把实时流接回来」，这条负责「把界面上那个谎收掉」——即使 socket 半开、握手还
 * 没失败，`/api/sessions` 一样能立刻给出真相。
 */
export function bindLiveReconcile(get: () => AppState): void {
  if (reconcileBound || typeof document === "undefined") return;
  reconcileBound = true;
  const run = (): void => {
    if (document.visibilityState !== "visible") return;
    void reconcileLive(get);
    for (const client of clients.values()) client.retryNow();
  };
  reconcileRun = run;
  document.addEventListener("visibilitychange", run);
  if (typeof window !== "undefined") window.addEventListener("online", run);
}

/**
 * 仅用于测试：拆掉上面的监听并清掉在途标记。
 *
 * **必须真的 `removeEventListener`**：只把 `reconcileBound` 置回 false 的话，下一个
 * 用例再 `bindLiveReconcile` 会挂上**第二个**监听，而 `get` 闭包指向的是上一个用例
 * 的 store 快照——表现为「跑单个文件通过、整个 suite 一起跑就乱」。
 */
export function __resetLiveReconcile(): void {
  if (reconcileRun) {
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", reconcileRun);
    if (typeof window !== "undefined") window.removeEventListener("online", reconcileRun);
    reconcileRun = null;
  }
  reconcileBound = false;
  reconciling = false;
}

/**
 * 「查看子代理对话」请求的序号，跨请求单调递增。
 *
 * 放在模块级而不是 state 里：请求消费后 `subagentView` 会清空，若从 state 里
 * 读上一次的 nonce 就会归零，重复点同一个子代理时 nonce 又回到 1。
 */
let subagentViewSeq = 0;

/**
 * 「引用到对话」的请求序号：只存路径的话，同一个文件点第二次值没变，
 * Composer 的 effect 不会重跑（与右侧栏 `openRequest` 同一个坑）。
 */
let mentionRequestSeq = 0;

/** 「引用选中文本」的序号：同一段文字连引两次值没变（同 `mentionRequestSeq`）。 */
let quoteRequestSeq = 0;

/** 轨迹面板「跳到某一步」的序号：同一步点第二次值没变，只有 seq 能触发重放。 */
let scrollRequestSeq = 0;

/** 「聚焦输入框」的序号：连按两次都要生效（中间可能已经点走了）。 */
let focusRequestSeq = 0;

/**
 * 对话列表请求的序号：`refreshConversations` 只认最后一次发出去的结果。
 *
 * 它被系统通道、`conversations.changed` 推送、WS 重连一起调用，并发很常见——
 * 先发的那次（比如删除前）晚回来，会把已经删掉的对话又摆回侧栏。
 */
let conversationsSeq = 0;

/**
 * 设置请求的序号：`loadSettings` 只认最后一次发出去的结果，保存成功时也要 +1。
 *
 * 两条通道会同时改 store 里的 `settings`：`PUT` 的回包（本设备保存）与
 * `settings.changed` 推送触发的 `GET`。没有序号的话，保存时恰好有一条 GET 在
 * 路上，它回来就会把刚保存的提供商列表盖回旧的那份——用户看到「保存成功」，
 * 界面却退回了保存前。
 */
let settingsSeq = 0;

/**
 * 当前视图要不要「被 `/clear` 取代的旧历史」（历史记录页 = true，其余 = false）。
 *
 * 让它是个记忆着上次选择的值，而不是每次调用都必传：这个函数**还会被推送和重连
 * 无参调用**（`conversations.changed`、WS 重连、删除之后）。用户在历史记录页上时
 * 来一条推送，无参那次按「侧栏视图」去拉，就会把那几行从他眼皮底下抹掉——而它们
 * 一条都没少。所以：**显式传参 = 切视图（并记住），不传 = 沿用当前视图**。
 */
let conversationsIncludeSuperseded = false;

/**
 * 上一次**服务端回包**里出现过的对话 id（本地乐观插入的不算）。
 *
 * 只用来回答一个问题：「用户正看着的这条，是这次才从服务端清单里消失的，还是一直
 * 就没在清单里」。判据必须落在服务端回包上，不能用本地 `conversations`：刚新建的
 * 对话由 `upsertConversation` 先插进本地列表，而它要过一会儿才出现在回包里
 * （判据与理由见 `lib/liveReconcile.activeConversationFate`）。
 */
const serverConversations = new Set<string>();

/**
 * 本机正在自己归档 / 删除的对话 id。
 *
 * `refreshConversations` 是「当前这条在别处没了」的唯一发现点，而用户在本机删 / 归档时
 * 走的**也是同一个列表刷新**：不挡的话，用户自己删掉一条对话会收到一句「这条对话在
 * 别处被删除了」，然后落点被选两次（`deleteConversation` 自己会挑一次，这里再挑一次）。
 * 所以本机动作在发请求期间把 id 记在这里，判「别处」时跳过。
 */
const selfMutating = new Set<string>();

/**
 * 这条新对话页最终会用哪一档起进程。
 *
 * 优先级与 `createSession` 完全一致（显式参数 → `newChatMode` → 本机偏好），
 * 两处必须同源：胶囊显示的档位、发消息前那次「空壳要不要重开」的判断、
 * 真正发给后端的 `mode` 只要有一处走岔，界面就会写着极简而进程跑着全量工具。
 */
function resolveNewChatMode(explicit?: SessionMode | null): SessionMode {
  return normalizeSessionMode(explicit ?? useAppStore.getState().newChatMode ?? sessionModePref());
}

/**
 * 「新建对话时用哪一档权限」：设置里**按当前沙箱开关**取对应的那一份默认。
 *
 * 两份各存各的（`permission_mode` 沙箱开 / `permission_mode_no_sandbox` 沙箱关，
 * 见 `lib/permissionModes.newSessionPermissionMode`）。折回组合档位时用它当
 * 「界面上选的那一档」，而不是硬取 `settings.permission_mode`——沙箱关着时那一份
 * 里躺着的可能是 `workspaceEdit` / `readOnly`，拿它折不出来。
 */
function defaultPermissionModeFor(settings: PublicSettings | null | undefined): string {
  return newSessionPermissionMode(settings, settings?.sandbox_enabled ?? true);
}

/**
 * 把一条对话**就地**写进列表（不在就插到最前）。列表那一行必须在刷新回来之前
 * 就已经存在，否则侧栏会空一拍——`materializeNewChat` 用它接住「草稿行撤掉、
 * 真实行还没到」的那个窗口（理由写在那里）。
 *
 * **不走 `conversationsSeq`**：这不是一次列表快照，只是一行的即时投影。后续
 * `refreshConversations` 会整份覆盖它（那时标题、消息数才准）。
 *
 * 已存在时只补空字段、不覆盖：`conversations.changed` 推送与刷新可能同时在路上，
 * 谁也不该把更全的那份盖成「标题为空、消息数为 0」。
 */
function upsertConversation(id: string, row: ConversationInfo) {
  useAppStore.setState((s) => {
    const at = s.conversations.findIndex((c) => c.id === id);
    if (at < 0) return { conversations: [row, ...s.conversations] };
    const cur = s.conversations[at];
    const merged: ConversationInfo = {
      ...cur,
      title: cur.title || row.title,
      messages: Math.max(cur.messages ?? 0, row.messages ?? 0),
      live: row.live ?? cur.live,
      state: row.state ?? cur.state,
      cwd: cur.cwd || row.cwd,
      provider: cur.provider ?? row.provider,
      model: cur.model ?? row.model,
      effort: cur.effort ?? row.effort,
      mode: cur.mode ?? row.mode,
      permission_mode: cur.permission_mode ?? row.permission_mode,
    };
    const next = [...s.conversations];
    next[at] = merged;
    return { conversations: next };
  });
}

/** 正在跑的那条「把新对话页的档位落到进程上」的收敛任务（见 `applyBlankChatMode`）。 */
let modeSyncTask: Promise<void> | null = null;

/**
 * 正在拉磁盘技能的工作区（`loadDiskSkills` 的并发去重）。
 *
 * `ChatPane` 的 effect 会随 `init` 变化重跑，`init` 到位之前连着翻几页就会各发一次
 * 同一份请求；后回来的那个只是把同样的内容再写一遍。放模块级而不是 state：它不参与
 * 渲染，进了 state 就是每次存取都触发一轮无关的重渲染。
 */
const inflightDiskSkills = new Set<string>();

/**
 * 把新对话页上刚选的那一档**立刻**落到进程上（按同一个对话 id 重开）。
 *
 * 为什么不在「发第一条消息」时才做：新对话页几乎总已经站着一条空壳——首屏
 * bootstrap 与点「+」都按「设置里那一档」把进程起好了。胶囊改档只写
 * `newChatMode`，而把 `mode` 发给后端的只有 `createSession`，那时它根本不会再跑
 * 一次：发消息走的是这条**已经在跑的标准进程**。界面写着「极简模式」，模型却能调
 * MCP——模式是 `--bare` 这种启动参数，不重开进程就等于没选。
 *
 * 放在点选的这一刻，而不是发送那一刻：用户刚在胶囊上动手，输入框立刻显示
 * 「正在启动 Claude…」，因果就贴在一起了。等到按回车才重启，第一条消息会莫名慢
 * 几秒，而用户根本不知道刚才那一下点选做了什么。
 *
 * 用 `restartSession`（同一 id）而不是 `createSession`：后者会把这条空壳当
 * 「别处的空壳」收掉再新建一条，对话 id 就变了——而草稿此刻正按这个 id 存
 * （`draftKeyFor(activeId, …)`），换 id 等于把用户刚打完的那段话弄丢。
 * 空对话本来也没有任何内容可丢，按同一 id 重开是干净的。
 *
 * 只在「还是新对话」时动手：已经有内容说明模式早就定死，那时悄悄换掉它
 * 等于把用户正在跑的对话改了形态（`isNewChat` 与居中布局、侧栏 blank 行同一套判据）。
 */
async function applyBlankChatMode(get: () => AppState): Promise<void> {
  // 同一时刻只跑一条收敛循环：连点两档时，第二次不能另起一轮（两轮各自重开会
  // 互相把对方刚起的进程关掉，`restartSession` 的按 id 去重也挡不住这种交叉）。
  // 在跑的那一轮每轮开头都重新读「此刻用户想要哪一档」，所以后点的那一档会被
  // 它接过去——第二次调用只需要等它跑完。
  if (modeSyncTask) return modeSyncTask;
  const task = (async () => {
    /**
     * 收敛到「此刻用户想要的那一档」为止，而不是「重开一次就完事」。
     *
     * 每一轮都重新读 `newChatMode`（而不是在开头算一次 `want`）：用户可能在这一轮
     * 重启的几秒里又改了主意，按开头那份判断就会把它停在上一个档位上，而界面
     * 已经写着新的——正是这次要修的那个「界面与进程不一致」。
     *
     * 上限 3 次：每次都要先关进程再等握手，反复重试只会让用户盯着「正在启动」。
     */
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = get().activeId;
      // 草稿态新对话页（没有 id、也没有进程）：模式会在 `materializeNewChat` 落地时
      // 由 `resolveNewChatMode()` 带给后端，这里什么都不用做——切档天然零成本。
      // 下面这条分支只服务**遗留空壳**（旧版本建出来的、带着活进程的那种）。
      if (!id) return;
      const conv = get().conversations.find((c) => c.id === id);
      // 只在「还是新对话」时动手：已经有内容说明模式早就定死，那时悄悄换掉它
      // 等于把用户正在跑的对话改了形态（`isNewChat` 与居中布局、侧栏 blank 行同一套判据）。
      if (!isNewChat(conv, contentItemCount(get().items[id]))) return;
      /**
       * **没有存活进程就什么都不用做**：模式是进程启动参数，没有进程就没有要改的东西。
       * 这一档会在真正起进程时带下去（`startSession` 的 `mode`，见 `sendPrompt`），
       * 所以「切档 → 再发消息」起出来的就是新那一档，中间不必为了一个还不存在的
       * 进程先 spawn 一个再重启一次。
       */
      if (!get().sessions.some((s) => s.id === id)) return;
      const want = resolveNewChatMode();
      // 空对话按约定不落元数据，那时以进程报的那份为准（与 sendPrompt 里的判断同源）。
      if (normalizeSessionMode(conv?.mode ?? get().sessions.find((s) => s.id === id)?.mode) === want) return;
      if (!(await get().restartSession(id, want))) return;
      // 重开成功也要核对**进程实际报的那一份**：老版本 claude 不认识 `--bare` 时
      // manager 会按标准模式起（见 supportsFlag），`Info.Mode` 也如实报 standard。
      // 这时界面继续写着「极简」就是骗人——下一轮的判断会再试一次，试满就报原因。
      if (resolveNewChatMode() !== want) continue; // 用户又改了：接着收敛
      const after = get().conversations.find((c) => c.id === id);
      const running = normalizeSessionMode(after?.mode ?? get().sessions.find((s) => s.id === id)?.mode);
      if (running === want) return;
      // 要的是极简 / 聊天而进程没起来那一档：重试也不会有别的结果（`--bare` 或
      // `--tools` 探测不过时 manager 恒按标准起），直接收尾报事实。用户又改主意的
      // 情形已经在上面 `resolveNewChatMode() !== want` 那一行接走了。
      if (want === "minimal" || want === "chat") break;
    }
    // 收敛不上：把**观察到的事实**说出来，别猜原因。
    //
    // 至少有两条路径会走到这里，前端分辨不出来：
    //   1. 老版本 claude 不认识 `--bare`（聊天模式还要 `--tools`），manager 按标准起
    //      （`supportsFlag`）；
    //   2. 这条对话在 `conversations.json` 里已经有记录，而后端 resume 时**记录里
    //      的模式优先于请求里的**（见 `handleCreateSession` 那段）——空对话本来按
    //      约定不落记录，但转录被删、或记录先于 mode 字段建立时会有残留。
    // 猜错原因比不说更糟：用户会去升级 claude，然后发现还是不行。
    const id = get().activeId;
    const conv = id ? get().conversations.find((c) => c.id === id) : undefined;
    const want = resolveNewChatMode();
    if (!id || normalizeSessionMode(conv?.mode ?? get().sessions.find((s) => s.id === id)?.mode) === want) return;
    useAppStore.setState({
      error:
        want === "minimal"
          ? "本条对话未能切换到极简模式，进程仍按标准模式运行。可新建一条对话再试；若仍不行，请在「设置 → 部署」确认 claude 版本支持 --bare"
          : want === "chat"
            ? "本条对话未能切换到聊天模式，进程仍按标准模式运行。可新建一条对话再试；若仍不行，请在「设置 → 部署」确认 claude 版本支持 --bare 与 --tools"
            : "本条对话未能切回标准模式，请新建一条对话再试",
    });
  })();
  modeSyncTask = task;
  try {
    await task;
  } finally {
    if (modeSyncTask === task) modeSyncTask = null;
  }
}

/** 后端 `prompt.echo` 的线上载荷（图片字段是 snake_case 的 `media_type`）。 */
interface WirePromptEcho {
  id?: string;
  text?: string;
  files?: string[];
  images?: { name?: string; media_type?: string; data?: string }[];
  interjected?: boolean;
  at?: number;
}

/** 把线上 `prompt.echo` 载荷折成 `appendPromptEcho` 的入参。 */
function promptEchoFromWire(data: WirePromptEcho | undefined) {
  const raw = data ?? {};
  return {
    id: typeof raw.id === "string" ? raw.id : undefined,
    text: raw.text,
    files: raw.files,
    interjected: raw.interjected,
    at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : undefined,
    images: (raw.images ?? []).map((img) => ({
      name: typeof img?.name === "string" ? img.name : "",
      mediaType: typeof img?.media_type === "string" ? img.media_type : "",
      data: typeof img?.data === "string" ? img.data : "",
    })),
  };
}

/**
 * 把 `session.snapshot` 带来的 `prompt_echoes` 补进消息流。
 *
 * 为什么不在实时广播那条路上等：进程刚被拉起时（IM 投递 / 自动化任务 / 空闲回收
 * 后再投递），前端要等 `conversation.state` 推送才去连会话 WS，广播往往早于订阅
 * 建立——用户在正开着的对话里看不到自己刚发的那句话，模型却在回答，刷新页面
 * （转录回放）才看见。快照里带上最近几条 echo，按 uuid（`id`）与本机气泡 / 转录行
 * 去重，既不丢也不重。
 *
 * 快照与实时帧有窄竞态（个别 assistant 帧先落地）：补进来的气泡按 `ts` 插回原位
 * 并重排 `seq`（`lib/turns` 把 seq 当轮次刻度标识，不能倒挂）。
 */
function appendSnapshotEchoes(items: Item[], echoes: WirePromptEcho[], label: string): Item[] {
  let cur = items;
  for (const raw of echoes) {
    const next = appendPromptEcho(cur, promptEchoFromWire(raw), label);
    if (next === cur) continue;
    // 命中了本机气泡（只补记 rowKey、条数不变）时没有新条目要排位。
    if (next.length === cur.length) {
      cur = next;
      continue;
    }
    const added = next[next.length - 1];
    let at = next.length - 1;
    while (at > 0 && (next[at - 1].ts ?? 0) > (added.ts ?? 0)) at -= 1;
    if (at === next.length - 1) {
      cur = next;
      continue;
    }
    const out = [...next.slice(0, at), added, ...next.slice(at, -1)];
    cur = out.map((it, index) => (it.seq === index ? it : { ...it, seq: index }));
  }
  return cur;
}

export const useAppStore = create<AppState>()((set, get) => ({
  info: null,
  settings: null,
  settingsSaving: false,
  claude: null,
  claudeError: null,
  sandbox: null,
  runtimesMissing: false,
  runtimesOutdated: false,
  runtimeCoreMissing: false,
  runtimeCoreOutdated: false,
  runtimeBrowserOutdated: false,
  runtimeOfficeOutdated: false,
  diskSkills: {},
  workspaces: [],
  workspaceRoot: "",
  currentWorkspace: "",
  workspaceBusy: false,
  starting: false,
  // 历史回放在途的会话（见 `replayingHistory` 的注释）。
  replayingHistory: {},
  // 分页游标与整份轮清单，见 `historyPages` 的注释。**不进 localStorage**：
  // 它描述的是「这一份转录现在加载到哪」，刷新后重新拉首屏就对了。
  historyPages: {},
  projects: [],
  sessions: [],
  conversations: [],
  supersededConversations: [],
  activeId: null,
  items: {},
  subagentItems: {},
  subagentTokens: {},
  subagentView: null,
  perms: {},
  attention: {},
  inits: {},
  states: {},
  liveTasks: {},
  conns: {},
  blocked: {},
  queued: {},
  doneIds: {},
  modes: {},
  // null = 没在新对话页上临时选过，用设置里那一档（见 `newChatMode` 的注释）。
  newChatMode: null,
  // null = 没在新对话页上临时选过权限档位，用设置里那一份默认（见 `newChatPermission`）。
  newChatPermission: null,
  // 草稿态新对话页开着没有（见 `newChatDraft` 的注释）。首屏由 bootstrap 决定。
  newChatDraft: false,
  usage: {},
  loading: false,
  error: null,
  toast: null,

  /**
   * 在新对话页上改这一档（只改本地，不落 localStorage）。
   *
   * 除了记下选择，还要**立刻**把它落到已经站着的那条空壳上（见
   * `applyBlankChatMode`）：不落下去的话，界面写着极简、进程却还是按标准起的，
   * 要等到发第一条消息才被发现。重开是异步的，但界面不用等它——`restartSession`
   * 自己会把状态摆成「正在启动」，输入框照旧禁用。
   */
  setNewChatMode: (mode) => {
    const next = mode === null ? null : normalizeSessionMode(mode);
    set({ newChatMode: next });
    if (next !== null) void applyBlankChatMode(get);
  },

  setNewChatPermission: (mode) => set({ newChatPermission: mode || null }),

  clearError: () => set({ error: null }),

  showToast: (text, opts) => {
    const seq = ++toastSeq;
    set({ toast: { seq, text, ...(opts?.aboveModal ? { aboveModal: true } : {}) } });
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastTimer = null;
      // 期间又弹了一条就不收：那条有自己的计时器。
      if (get().toast?.seq === seq) set({ toast: null });
    }, TOAST_MS);
  },

  clearToast: () => {
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    set({ toast: null });
  },

  shortcutsOpen: false,

  setShortcutsOpen: (open) => set({ shortcutsOpen: open }),

  bootstrap: async () => {
    if (bootstrapPromise) return bootstrapPromise;
    // 页面重新可见 / 网络恢复时的核对监听：**在首屏请求之前就挂**。
    // 挂在下面对 `claude_installed === false` 的早退之后的话，那种部署里
    // （以及首屏请求失败时）就再也没有入口把它装上了。
    bindLiveReconcile(get);
    bootstrapPromise = (async () => {
      set({ loading: true, error: null });
      try {
        const info = await apiFetch<InfoResponse>("/api/info");
        const [settings, ws, sessions, conversationsRes] = await Promise.all([
          apiFetch<PublicSettings>("/api/settings").catch(() => null),
          apiFetch<WorkspacesPayload>("/api/workspaces").catch(() => null),
          apiFetch<{ sessions: SessionInfo[] }>("/api/sessions").catch(() => ({ sessions: [] })),
          apiFetch<{ conversations: ConversationInfo[] }>("/api/conversations").then(
            (r) => ({ ok: true as const, conversations: r.conversations ?? [] }),
            (err) => ({ ok: false as const, error: err }),
          ),
        ]);
        const workspacePayload: WorkspacesPayload = ws ?? {
          workspaces: [],
          current: info.current_workspace ?? "",
          root: info.projects_root ?? "",
        };
        if (!conversationsRes.ok) {
          // 列表请求失败不能当成「没有对话」：那样会清掉 ccweb-active-session 并摆
          // 到草稿态新对话页，用户刷新后也回不到原对话。保留本地标记、如实报错。
          set({
            info,
            settings: normalizeSettings(settings),
            workspaces: workspacePayload.workspaces ?? [],
            workspaceRoot: workspacePayload.root ?? info.projects_root ?? "",
            currentWorkspace: workspacePayload.current ?? "",
            sessions: sessions.sessions ?? [],
            conversations: [],
            attention: {},
            loading: false,
            error: errText(conversationsRes.error),
          });
          return;
        }
        const conversationList = conversationsRes.conversations;
        set({
          info,
          settings: normalizeSettings(settings),
          workspaces: workspacePayload.workspaces ?? [],
          workspaceRoot: workspacePayload.root ?? info.projects_root ?? "",
          currentWorkspace: workspacePayload.current ?? "",
          sessions: sessions.sessions ?? [],
          conversations: conversationList,
          // 首屏就把「哪几条对话在等审批」铺上：刷新页面时本机还没有任何会话
          // 连接，收不到 `permission` 事件，列表里的 pending 是唯一来源。
          attention: seedAttention(conversationList),
          loading: false,
        });
        // 首屏列表也要写进「服务端曾经列出过」基线：否则第一次 refreshConversations
        // 时 known=false、判不出「当前这条已被别处删除/归档」，之后基线更新就永远漏掉。
        serverConversations.clear();
        for (const c of conversationList) serverConversations.add(c.id);

        // 部署状态独立拉取：失败不影响主流程（离线时只是拿不到「有更新」提示）。
        void get().loadClaudeStatus();
        // 沙箱依赖同理：它决定权限菜单给哪一套档位，拿不到就按「不可用」处理，
        // 菜单会退回原生那几档（那是能跑的那一套）。
        void get().loadSandboxStatus();
        // 托管运行时（Node.js + Python）：缺了不会让面板坏掉，但内置浏览器与
        // Office 会静默不可用。与沙箱同一形态——首屏查一次，缺了挂横幅。
        void get().loadRuntimesStatus();
        // 后端每小时查一次新版本，有更新就通过系统通道推过来。
        openSystemChannel();

        // 没有可用的 claude 时不要自动建会话：后端必然失败，只会弹一条红条，
        // 而首屏的安装引导已经把话说清楚了。
        if (info.claude_installed === false) return;

        // 只恢复**上次打开的那条**（`ccweb-active-session`），且必须仍未归档。
        //
        // **没有「回落到当前工作区最近一条」这一步**：那条回落会让「记忆里的对话已经
        // 不存在/被归档/被删」变成「悄悄站进另一条旧对话」，用户在里面接着说的时候
        // 上下文是别人的。首屏说不清「你上次在哪」就摆新对话页——那是唯一一个
        // 「什么都没替你猜」的状态，要进旧对话用户自己点一下就行。
        // `ensureSession` 的「打开该目录最近一条」是另一回事（切工作区顺手接上），
        // 别把两条混起来。
        //
        // **先看「上次停在草稿态新对话页」这个标记**：它比 `saved` 优先，否则用户
        // 按了「新对话」、刷新一下就被旧对话接走（`openNewChatDraft` 同时清掉了
        // `ACTIVE_KEY`，不认这个标记的话 `saved` 为空也会走到下面同样的结果，
        // 但语序上必须先判它：将来若有人把回落加回来，这里也不能被绕过）。
        // 这个标记只在我们自己摆出草稿态时写（`openNewChatDraft`），站到任何一条真实
        // 对话上就清掉（`setActive`），所以两者不会互相干扰。
        if (readDraftNewChat()) {
          get().openNewChatDraft();
          return;
        }
        const savedConv = conversationList.find((c) => c.id === readActiveId() && !c.archived);
        if (savedConv) {
          await get().openConversation(savedConv.id);
          return;
        }
        // 没有可恢复的对话（首次使用 / 上次那条已归档或删除）：摆出新对话页，
        // **不 spawn**——等用户发第一条消息。
        if (workspacePayload.current) get().openNewChatDraft();
      } catch (e) {
        set({ loading: false, error: errText(e) });
      } finally {
        bootstrapPromise = null;
      }
    })();
    return bootstrapPromise;
  },

  loadSettings: async () => {
    // 只认最后一次发出去的结果：这条现在会被 `settings.changed` 推送、WS 重连
    // 一起调用，而且**保存的 PUT 回包与在途的 GET 会撞车**——用户保存提供商时，
    // 恰好有一条推送触发的 GET 还在路上，它回来就会把刚保存的值盖回旧的那份。
    const seq = ++settingsSeq;
    try {
      const s = normalizeSettings(await apiFetch<PublicSettings>("/api/settings"));
      if (seq !== settingsSeq) return;
      set({ settings: s });
    } catch (e) {
      if (seq !== settingsSeq) return;
      set({ error: errText(e) });
    }
  },

  loadInfo: async () => {
    try {
      set({ info: await apiFetch<InfoResponse>("/api/info") });
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  logout: async () => {
    // 后端不可达也要退出：本地凭据必须清掉，否则用户以为已经注销。
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* 忽略：本地照样清 */
    }
    setToken("");
    // 整页重载最干净：顺带断掉所有 WS、清空内存里的会话状态，回到鉴权页。
    window.location.reload();
  },

  saveSettings: async (patch) => {
    set({ settingsSaving: true, error: null });
    try {
      const s = await apiFetch<PublicSettings>("/api/settings", {
        method: "PUT",
        body: JSON.stringify(patch),
      });
      // 作废在途的 `loadSettings`：它的回包比这次 PUT 旧（见 `settingsSeq`）。
      settingsSeq += 1;
      set({ settings: normalizeSettings(s), settingsSaving: false });
      return true;
    } catch (e) {
      set({ settingsSaving: false, error: errText(e) });
      return false;
    }
  },

  // 切换模型 / 推理等级。
  //
  // **模型是逐对话的**：全局 `settings.selected` 只决定**新建对话**用哪个模型。
  // 在一条已有对话里选模型只改这一条（落进 conversations.json、必要时重开它的
  // 进程），绝不写回全局——写全局的话，所有对话的输入框都会跟着显示新模型，
  // 用户看到的就是「切换模型时列表所有对话的模型都同步切换了」（踩过）。
  //
  // 新对话页（没有对话、或者还没发过消息的空壳）相反：这里选的就是「新建时用
  // 哪一档」，写进全局设置；空壳已经起了进程的，按新选择重开同一条。
  selectModel: async (provider, model, effort) => {
    const id = get().activeId;
    const conv = id ? (get().conversations.find((c) => c.id === id) ?? null) : null;
    const items = id ? (get().items[id] ?? []) : [];
    // `isNewChat` 与「新对话页」、空壳复用共用同一套判据（见 lib/newChat）。
    if (!id || isNewChat(conv, contentItemCount(items))) {
      const ok = await get().saveSettings({ selected: { provider, model, effort } });
      if (!ok || !id) return; // 没有活动会话：新会话会用新选择，不必做什么
      const sess = get().sessions.find((s) => s.id === id);
      if (!sess) return; // 空壳已被回收：下次新建自然按新设置起
      // 同一提供商：模型只是请求参数，热切换即可。
      if ((sess.provider ?? "") === provider) {
        clients.get(id)?.send({ kind: "model", model });
        await get().refreshSessions();
        // 服务端 meta 由那条控制请求更新，但 refreshSessions 可能抢在它之前返回；
        // 本机先把显示补上，否则输入框会退回旧模型直到下次刷新。
        set((s) => ({
          sessions: s.sessions.map((x) => (x.id === id ? { ...x, provider, model } : x)),
        }));
        // 空壳同样要判容量：它可能已经起了进程（新建后还没发消息但进程在跑），
        // 那时换到容量不同的模型，热切换只会换模型名、窗口仍是旧的。
        if (capacityRestartNeededFor(get(), id, sess, provider, model)) {
          await get().restartSession(id);
          return;
        }
        await get().applyEffortChange(id, effort ?? "");
        return;
      }
      // 提供商不同（含「会话创建时还没选模型」这种 provider 为空的情况）：
      // 重开同一 id。空对话没有记录，后端按更新后的全局设置起。
      await get().restartSession(id);
      return;
    }

    // 已有对话：先把这次选择落进它自己的记录，再决定怎么让它生效。
    // 顺序不能反：重启时后端读的是记录（全局设置不参与），先重启再写会起回旧模型。
    const curSess = get().sessions.find((s) => s.id === id);
    // 没传 effort = 沿用这条对话当前的档位（调用方只换模型时不能顺手把它清回默认）。
    const nextEffort = effort ?? curSess?.effort ?? conv?.effort ?? "";
    try {
      await apiFetch("/api/conversations", {
        method: "PATCH",
        body: JSON.stringify({ id, provider, model, effort: nextEffort }),
      });
    } catch (e) {
      set({ error: errText(e) });
      return;
    }
    // 同时更新「新建对话的默认值」：在 A 里选的模型就是下一张新对话页默认用的
    // 那一档。**已有对话不受影响**——B/C 各自读自己的记录，这正是它与旧行为的
    // 区别（旧行为靠全局 Selected 重开所有人）。
    await get().saveSettings({ selected: { provider, model, effort: nextEffort } });
    // 输入框下一次渲染就从这条记录取值；进程还没重启时至少显示意图。
    set((s) => ({
      conversations: s.conversations.map((c) => (c.id === id ? { ...c, provider, model, effort: nextEffort } : c)),
    }));

    // 没有存活的进程：记录已经写好，下次打开这条对话时按它起。
    // **不要在这里顺手 spawn 一个**——用户可能只是在看历史，切个模型不该把
    // claude 拉起来（以前 `if (!sess) return` 也是这个语义）。
    if (!curSess) return;
    // 同一提供商：模型热切换；档位或容量变了则按记录重开。
    if ((curSess.provider ?? "") === provider) {
      clients.get(id)?.send({ kind: "model", model });
      await get().refreshSessions();
      // 同新对话那条：refreshSessions 可能抢在服务端更新 meta 之前回来。
      set((s) => ({
        sessions: s.sessions.map((x) => (x.id === id ? { ...x, provider, model } : x)),
      }));
      // 上下文窗口 / 最大输出是进程启动参数（`CLAUDE_CODE_MAX_*_TOKENS`），热切换
      // 只换了模型名：CLI 仍按旧模型的窗口压缩、`modelUsage.contextWindow` 也照旧
      // 报旧值。与档位同理，只能按同一 id 重开——界面在调用前已二次确认。
      if (capacityRestartNeededFor(get(), id, curSess, provider, model)) {
        await get().restartSession(id);
        return;
      }
      await get().applyEffortChange(id, nextEffort);
      return;
    }
    // 跨提供商：按同一 id 重开，后端从记录里读到新的选择。
    await get().restartSession(id);
  },

  applyProxy: (url, npmMirror) =>
    get().applyRestartAll("/api/settings/proxy", npmMirror === undefined ? { proxy_url: url } : { proxy_url: url, npm_mirror: npmMirror }),

  applySandbox: (enabled) => get().applyRestartAll("/api/sandbox/config", { enabled, restart: true }),

  /**
   * 「改进程启动参数 → 后端把所有存活会话重开一遍」这一类的共用后半段
   * （代理、命令沙箱）：保存设置、按**对话 id**重新接上 WS、刷新列表。
   *
   * 抽出来是因为两处各写一遍必然漂移——尤其「重开之后 activeId 指向哪」这条：
   * 旧连接会广播 `closed`，不主动断开的话界面会先把那条对话标成「已结束」。
   *
   * **一个会话都没被重开时（重启前就没有存活的）不碰 activeId**：那种情况
   * `res.sessions` 是空数组，按「列表里挑一个」的写法会把它清成 null，用户正在
   * 看的那条对话被踢回新对话页——而它根本没被动过（`activeId` 指向的对话可以
   * 是已结束、只是被打开着的）。
   */
  applyRestartAll: async (path, body) => {
    set({ settingsSaving: true, error: null });
    const oldActive = get().activeId;
    const oldCwd =
      get().conversations.find((c) => c.id === oldActive)?.cwd ||
      get().sessions.find((s) => s.id === oldActive)?.cwd ||
      get().currentWorkspace;
    const hadSessions = get().sessions.length > 0;
    try {
      const res = await apiFetch<{ settings: PublicSettings; sessions: SessionInfo[]; warning?: string }>(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      // 作废在途的 `loadSettings`：它的回包比这次保存旧（见 `settingsSeq`）。
      settingsSeq += 1;
      set({
        settings: normalizeSettings(res.settings),
        sessions: res.sessions ?? [],
        settingsSaving: false,
        error: res.warning || null,
      });
      const list = res.sessions ?? [];
      if (!hadSessions && list.length === 0) {
        // 重启前就没有存活的会话、后端也没起出任何一条：什么都没被动过，
        // 别去碰 activeId（那个值可以指向一条已结束、只是被打开着的对话）。
        await get().refreshConversations();
        return { ok: !res.warning, warning: res.warning };
      }
      // 旧进程被关掉了：它那条 WS 会广播 closed，收下等于把界面标成「已结束」。
      // 先主动断开，再按对话 id 重新接上（后端已经用同一个 id resume 过了）。
      if (oldActive) {
        clients.get(oldActive)?.close();
        clients.delete(oldActive);
      }
      const next =
        list.find((s) => s.id === oldActive) ??
        list.find((s) => s.cwd === oldCwd) ??
        list[0] ??
        null;
      get().setActive(next?.id ?? null);
      if (next) get().connect(next.id);
      await get().refreshConversations();
      return { ok: !res.warning, warning: res.warning };
    } catch (e) {
      set({ settingsSaving: false, error: errText(e) });
      return { ok: false, warning: errText(e) };
    }
  },

  loadSandboxStatus: async () => {
    try {
      const st = await apiFetch<SandboxStatus>("/api/sandbox");
      const prev = get().sandbox;
      set({ sandbox: st });
      // 依赖缺失只提示一次：启动时后端已经把沙箱自动关掉了（缺 bwrap 会让 claude
      // 拒绝启动），用户需要知道「工作区那两档权限为什么不见了」以及去哪装。
      //
      // 判据是「本次页面生命周期里第一次拿到状态」（`prev` 为空）：部署页打开、
      // 安装后重探都会再进这个函数，每次都弹就是噪音。**不用 localStorage 去重**
      // ——那样第一次弹完之后就再也不提，而这件事需要一直可见；常驻的那份提示
      // 交给对话页顶部的横幅（`ChatPane` 的 `sandboxMissing`）。
      if (!st.available && !prev) {
        get().showToast(
          tr(
            get().settings?.locale,
            "沙箱环境未安装，已自动关闭命令沙箱（设置 → 部署 可安装）",
            "The sandbox dependency is not installed, so the command sandbox was turned off (install it under Settings → Deploy)",
          ),
        );
      }
    } catch {
      // 静默：拿不到状态只影响「部署页能不能显示依赖」，不该弹错误条。
      // 沙箱开没开由 settings.sandbox_enabled 说了算，与这里的探测无关。
    }
  },

  loadRuntimesStatus: async () => {
    // 三路分别拉、分别回写：任何一路失败只影响它对应的判定，不该弹错误条。
    // 浏览器与 Office 的「升级后旧版本还在」也和语言运行时一样合进这条横幅，
    // 否则首屏只会看到 Node/Python 的提示，内置浏览器的另一条提示藏在设置里。
    const [runtimes, browser, office] = await Promise.allSettled([
      apiFetch<RuntimesStatus>("/api/runtimes"),
      apiFetch<BrowserStatus>("/api/browser"),
      apiFetch<OfficeStatus>("/api/office"),
    ]);
    if (runtimes.status === "fulfilled") get().setRuntimesMissing(runtimes.value);
    if (browser.status === "fulfilled") get().setBrowserRuntimeStatus(browser.value);
    if (office.status === "fulfilled") get().setOfficeRuntimeStatus(office.value);
  },

  /**
   * 用一份**已经拿到**的运行时状态更新横幅（设置页的 store 直接调它）。
   *
   * 为什么不复用 `loadRuntimesStatus`：设置页那一路本来就是靠轮询 `/api/runtimes`
   * 拿状态的，再打一次接口既浪费、又可能让横幅比安装进度慢一拍。共用这个方法
   * 才能保证「缺不缺」的判定与「第一次发现弹一次」的语义只有一份。
   */
  setRuntimesMissing: (st: RuntimesStatus) => {
    setRuntimesMissing(st, set, get);
  },

  setBrowserRuntimeStatus: (st: BrowserStatus) => {
    applyRuntimeNotice({ runtimeBrowserOutdated: staleUpgrade(st) }, set, get);
  },

  setOfficeRuntimeStatus: (st: OfficeStatus) => {
    applyRuntimeNotice({ runtimeOfficeOutdated: staleUpgrade(st) }, set, get);
  },

  loadDiskSkills: async (cwd, force = false) => {
    // 没有 cwd（还没选工作区）就没法算项目技能；个人技能照理能读，但菜单上的技能
    // 本来就要跟着工作区走，为一个空工作区去读一份再换掉只是多一次闪烁。
    if (!cwd) return;
    if (!force && get().diskSkills[cwd] !== undefined) return;
    // 同一个 cwd 的并发请求要合并：`ChatPane` 的 effect 会随 `init` 变化重跑，
    // 而 `init` 到位之前连着翻几页就会各发一次，最后一个回来的覆盖前面的，
    // 中间那几次纯属浪费（NAS 上读盘不算快）。
    if (inflightDiskSkills.has(cwd)) return;
    inflightDiskSkills.add(cwd);
    try {
      // 不带 cwd 时后端只回个人 + synced；带上才连同 `<cwd>/.claude/skills` 一起读。
      // 与「设置 → 技能」走同一个接口（`internal/gateway.skills_api`），它已经过了
      // `authorizedCwd`——cwd 没授权时后端会 4xx，这里静默吞掉即可。
      const data = await apiFetch<SkillsPayload>(`/api/skills?cwd=${encodeURIComponent(cwd)}`);
      const all = [...(data.personal ?? []), ...(data.synced ?? []), ...(data.project ?? [])];
      set((s) => ({ diskSkills: { ...s.diskSkills, [cwd]: diskSkillCommands(all) } }));
    } catch {
      // 静默：这是给 `/` 菜单兜底的数据源，读不到就只剩白名单那几条内置指令（改造前就是这样）。
      //
      // **失败不写缓存**：最常见的失败是「目录还没授权」（`authorizedCwd` 回 4xx），
      // 而那是**可恢复**的——用户添加工作区之后应该还能读出来。写进空数组就等于
      // 把结论钉死，而 `cwd` 没变、effect 不会重跑，只能刷新页面才恢复。
      // 不写缓存也不会打爆接口：`ChatPane` 那个 effect 的依赖是
      // `[cwdOfPane, hasInit, loadDiskSkills]`，失败后三者都没变，它不会重跑。
    } finally {
      inflightDiskSkills.delete(cwd);
    }
  },

  installSandbox: async () => {
    try {
      const st = await apiFetch<SandboxStatus>("/api/sandbox/install", { method: "POST" });
      set({ sandbox: st });
      if (!st.available) {
        get().showToast(
          tr(get().settings?.locale, "沙箱依赖装好了，但没能跑起来", "Installed, but it does not run"),
        );
        return false;
      }
      // 装好之后把沙箱打开：用户点「安装」的意图就是「我要用这个功能」，
      // 装完还要再去拨一次开关是多余的一步。
      //
      // 打开等于「切到沙箱那套权限档位」，而沙箱是**进程启动参数**——所以和
      // `CliSettings` 那颗开关走同一条路（`applySandbox`：保存 + 重开存活会话）。
      // 有会话在跑时先问一句：安装这个动作本身不暗示「可以打断我手上的活」。
      //
      // **本来就是开着的（点的是「重新安装」）就到此为止**：开关没变，没有任何
      // 进程需要重开，再走一次 applySandbox 只是白打断一轮，而「仍关闭」那句
      // 提示在用户取消时还会说谎。
      if (get().settings?.sandbox_enabled ?? true) return true;
      if (get().sessions.length > 0) {
        const ok = await askConfirm({
          title: tr(get().settings?.locale, "开启命令沙箱并重开会话？", "Enable the sandbox and reopen sessions?"),
          message: tr(
            get().settings?.locale,
            `沙箱是进程启动参数，开启后要重开 ${get().sessions.length} 个正在运行的会话。这一轮正在进行的工作会被中断，对话记录保留并自动恢复。`,
            `The sandbox is a process startup setting, so enabling it reopens ${get().sessions.length} running session(s). Work in progress is interrupted; conversations are kept and resumed.`,
          ),
          confirmText: tr(get().settings?.locale, "继续并重开", "Continue and reopen"),
          cancelText: tr(get().settings?.locale, "取消", "Cancel"),
        });
        if (!ok) {
          get().showToast(
            tr(get().settings?.locale, "依赖已安装，命令沙箱仍关闭", "Installed; the command sandbox stays off"),
          );
          return true;
        }
      }
      const res = await get().applySandbox(true);
      get().showToast(
        res.warning
          ? res.warning
          : tr(get().settings?.locale, "命令沙箱已启用", "Command sandbox enabled"),
      );
      return true;
    } catch (e) {
      get().showToast(errText(e));
      void get().loadSandboxStatus();
      return false;
    }
  },

  loadClaudeStatus: async () => {
    try {
      const st = await apiFetch<ClaudeStatus>("/api/claude/status");
      set({ claude: st, claudeError: null });
      // /api/info 里的安装状态是启动时算的：装完/切版本后要同步，
      // 否则「未安装」弹窗和侧栏更新标记会一直停在旧值。
      const cur = get().info;
      const usable = st.installed.length > 0;
      if (cur && (cur.claude_installed !== usable || cur.claude_active !== st.active)) {
        set({
          info: {
            ...cur,
            claude_installed: usable,
            claude_active: st.active,
            claude_version: st.active || cur.claude_version,
          },
        });
      }
    } catch (e) {
      set({ claudeError: errText(e) });
    }
  },

  checkClaudeUpdate: async () => {
    set({ claudeError: null });
    try {
      const res = await apiFetch<ClaudeCheck>("/api/claude/check", { method: "POST" });
      await get().loadClaudeStatus();
      return res;
    } catch (e) {
      set({ claudeError: errText(e) });
      return null;
    }
  },

  installClaude: async (version, source) => {
    set({ claudeError: null });
    try {
      const st = await apiFetch<ClaudeStatus>("/api/claude/install", {
        method: "POST",
        body: JSON.stringify({ version, source: source ?? "" }),
      });
      set({ claude: st });
    } catch (e) {
      set({ claudeError: errText(e) });
      return false;
    }
    // 后台安装：轮询到终态为止。失败也停在 claude.job.error 上，由部署页展示。
    return new Promise<boolean>((resolve) => {
      if (claudePollTimer !== null) window.clearTimeout(claudePollTimer);
      const tick = async () => {
        claudePollTimer = null;
        try {
          const st = await apiFetch<ClaudeStatus>("/api/claude/status");
          set({ claude: st });
          const phase = st.job?.phase;
          if (phase === "done" || phase === "error" || phase === "cancelled") {
            await get().loadClaudeStatus();
            if (phase === "error") set({ claudeError: st.job?.error ?? "安装失败" });
            resolve(phase === "done");
            return;
          }
        } catch {
          // 轮询期间的网络抖动不当作失败，继续下一轮
        }
        claudePollTimer = window.setTimeout(() => void tick(), 800);
      };
      claudePollTimer = window.setTimeout(() => void tick(), 400);
    });
  },

  cancelClaudeInstall: async () => {
    set({ claudeError: null });
    try {
      const st = await apiFetch<ClaudeStatus>("/api/claude/cancel", { method: "POST" });
      set({ claude: st });
      return true;
    } catch (e) {
      set({ claudeError: errText(e) });
      return false;
    }
  },

  clearClaudeJob: async () => {
    set({ claudeError: null });
    try {
      const st = await apiFetch<ClaudeStatus>("/api/claude/job/clear", { method: "POST" });
      set({ claude: st });
      return true;
    } catch (e) {
      set({ claudeError: errText(e) });
      return false;
    }
  },

  deleteClaudeVersion: async (version) => {
    set({ claudeError: null });
    try {
      const st = await apiFetch<ClaudeStatus>(`/api/claude/version?version=${encodeURIComponent(version)}`, {
        method: "DELETE",
      });
      set({ claude: st });
      return true;
    } catch (e) {
      set({ claudeError: errText(e) });
      return false;
    }
  },

  setClaudeActive: async (version) => {
    set({ claudeError: null });
    try {
      const st = await apiFetch<ClaudeStatus>("/api/claude/active", {
        method: "POST",
        body: JSON.stringify({ version }),
      });
      set({ claude: st });
      await get().loadClaudeStatus();
      return true;
    } catch (e) {
      set({ claudeError: errText(e) });
      return false;
    }
  },

  setClaudeSource: async (source) => {
    set({ claudeError: null });
    try {
      const st = await apiFetch<ClaudeStatus>("/api/claude/source", {
        method: "POST",
        body: JSON.stringify({ source }),
      });
      set({ claude: st });
      return true;
    } catch (e) {
      set({ claudeError: errText(e) });
      return false;
    }
  },

  refreshSessions: async () => {
    try {
      const r = await apiFetch<{ sessions: SessionInfo[] }>("/api/sessions");
      const list = r.sessions ?? [];
      set({ sessions: list });
      // 列表里有进程、而本机没接上实时流的那几条，要顺手接上。
      //
      // **这是「别处起进程之后，界面只看到计时器」的收口点**：`openConversation`
      // 建不建 WS 曾经只读本地 `sessions` 快照，而进程完全可能在那份快照之后才起来
      // （别的设备发消息、IM 机器人、自动化任务都不经过本机）——本机列表里没有它，
      // 于是打开这条对话时**一条 WS 都没连**：转录回放是磁盘上那一刻的样子，
      // 之后模型吐的正文、那条 `result`、别处发的那句话一条都收不到，界面上只剩
      // 一个自己走字的计时器，要刷新整页（重放转录）才看见。
      //
      // 只接**用户正看着的那条**：别的对话等打开时再连（`openConversation` 自己会判）。
      // 不设这个限制就是给每个后台任务都挂一条 WS。
      adoptLiveSession(get);
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  refreshConversations: async (includeSuperseded?: boolean) => {
    // 显式传参就是「切视图」：干掉历史页时由它的卸载 effect 传 `false` 切回去。
    // 不传沿用当前视图，理由见 `conversationsIncludeSuperseded` 的注释。
    if (includeSuperseded !== undefined) conversationsIncludeSuperseded = includeSuperseded;
    const wantSuperseded = conversationsIncludeSuperseded;
    // 每次请求带一个单调序号，只认最后一次发出去的结果。
    // 这个函数现在被系统通道、`conversations.changed`、WS 重连一起调用，很容易并发：
    // 先发的那次（比如删除前）晚回来，就会把已经删掉的对话又摆回侧栏。
    const seq = ++conversationsSeq;
    const askedAt = Date.now();
    try {
      const r = await apiFetch<{ conversations: ConversationInfo[] }>(
        wantSuperseded ? "/api/conversations?include_superseded=1" : "/api/conversations",
      );
      if (seq !== conversationsSeq) return;
      // 同一份回包里按 `superseded_by` 拆两路：侧栏只认清空后的那条，历史页两条都要。
      // 拆在这里（唯一写入点）而不是让各组件的 filter 各自记一遍规则。
      const all = r.conversations ?? [];
      const list = wantSuperseded ? all.filter((c) => !c.superseded_by) : all;
      const superseded = wantSuperseded ? all.filter((c) => c.superseded_by) : [];
      // 审批条数跟着列表整份对齐：列表是唯一知道「从没打开过的对话」的地方。
      // 但请求发出之后到达的 `session.attention` 比这份快照新，逐条比对时刻后
      // 保留较新的那份；列表里没有的 id 顺手丢掉（对话被删/归档之后不留残值）。
      const prev = get().attention;
      const ids = new Set(list.map((c) => c.id));
      const next: Record<string, number> = {};
      for (const c of list) {
        const fromList = Math.max(0, c.pending ?? 0);
        const pushedAt = attentionAt.get(c.id) ?? 0;
        const kept = pushedAt >= askedAt && prev[c.id] !== undefined ? prev[c.id] : fromList;
        if (kept > 0) next[c.id] = kept;
      }
      for (const id of [...attentionAt.keys()]) {
        if (!ids.has(id)) attentionAt.delete(id);
      }
      // 同一份回包里的 live/state 是**请求发出那一刻**算的：这期间到达的
      // `conversation.state` / `conversation.title` 比它新，不能被盖回去——否则
      // 「别的设备刚开始跑」的转圈会闪一下就不见、刚生成的标题又退回首条消息
      // （见 conversationPatches）。
      for (const c of list) {
        const pushed = conversationPatches.get(c.id);
        if (!pushed || pushed.at < askedAt) continue;
        Object.assign(c, pushed.patch);
      }
      // 比这份快照更旧的补丁已经作废（快照里那份就是它的结果）。
      // 更新那些留着：那一行可能还不在这份回包里（别的设备刚新建），
      // 下一次刷新时再叠。
      for (const [id, pushed] of [...conversationPatches]) {
        if (pushed.at < askedAt) conversationPatches.delete(id);
      }
      pruneConversationPatches(Date.now());
      // **当前打开的那条在别处被归档 / 删除了**：只更新列表而不收口「打开着的那一页」
      // 的话，用户停在一条后端已经不认的对话上——能看见历史、输入框也可用，
      // 但按发送只会得到一条「对话不存在」，而计时器可能还在走（见 liveReconcile）。
      //
      // 判据是「**服务端回包**曾经列出过它 → 这次不列了 / 变成归档」这种转移，
      // 不是「本地列表里没有它」（理由见 `activeConversationFate`）。
      const active = get().activeId;
      const fate = activeConversationFate({
        activeId: active,
        // 本机正在删 / 归档的那条由它自己的入口收口，不走「别处」这条路。
        known: active !== null && serverConversations.has(active) && !selfMutating.has(active),
        after: all,
        keep: all.filter((c) => c.superseded_by).map((c) => c.id),
      });
      // 判定基准**只由侧栏视图（不带 include_superseded）的回包维护**。
      //
      // 拿历史页那份回包更新的话会污染基准：历史页会带回被 `/clear` 取代的墓碑，
      // 而侧栏那份**永远**不含墓碑——用户从历史页点开一条墓碑对话、切回侧栏时，
      // 按「基准里有它、这次不在」就会判成「刚被别处删除」，把用户从一份还在磁盘上的
      // 历史里踢走。反过来，历史页开着时用侧栏那份基准判「普通对话被别处删了」仍然
      // 成立（`after` 用的是这次的 `all`，墓碑那几条有 `keep` 兜着）。
      if (!wantSuperseded) {
        serverConversations.clear();
        for (const c of all) serverConversations.add(c.id);
      }
      set((s) => {
        // 列表行带的 host 用量投影同步进 usage map：断线期间漏掉的推送靠这次重拉补上
        // （实时更新仍走 `conversation.usage` 单行推送）。
        let usage = s.usage;
        for (const c of all) {
          if (!c.usage) continue;
          const merged = newerUsage(usage[c.id], c.usage);
          if (merged && merged !== usage[c.id]) {
            if (usage === s.usage) usage = { ...s.usage };
            usage[c.id] = merged;
          }
        }
        return { conversations: list, supersededConversations: superseded, attention: next, usage };
      });
      if (fate) get().handleActiveFate(fate.id, fate.kind);
    } catch (e) {
      if (seq !== conversationsSeq) return;
      set({ error: errText(e) });
    }
  },

  refreshWorkspaces: async () => {
    try {
      const r = await apiFetch<WorkspacesPayload>("/api/workspaces");
      set({
        workspaces: r.workspaces ?? [],
        currentWorkspace: r.current ?? "",
        workspaceRoot: r.root ?? get().workspaceRoot,
      });
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  addWorkspace: async (path, open = true) => {
    set({ workspaceBusy: true, error: null });
    try {
      const r = await apiFetch<WorkspacesPayload>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ path }),
      });
      set({
        workspaces: r.workspaces ?? [],
        currentWorkspace: r.current ?? "",
        workspaceRoot: r.root ?? get().workspaceRoot,
      });
      if (open) await get().ensureSession(r.current, false);
      else await get().refreshConversations();
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    } finally {
      set({ workspaceBusy: false });
    }
  },

  removeWorkspace: async (path) => {
    set({ workspaceBusy: true, error: null });
    const previous = get().currentWorkspace;
    try {
      const r = await apiFetch<WorkspacesPayload>(`/api/workspaces?path=${encodeURIComponent(path)}`, {
        method: "DELETE",
      });
      set({
        workspaces: r.workspaces ?? [],
        currentWorkspace: r.current ?? "",
        workspaceRoot: r.root ?? get().workspaceRoot,
      });
      // 只有移除的正好是当前工作区时才自动拉起下一个；移除别的目录
      // 不应打断用户当前会话。
      if (r.current && r.current !== previous) {
        await get().ensureSession(r.current, false);
      } else if (!r.current && previous) {
        const active = get().activeId;
        if (active) get().disconnect(active);
        get().openNewChatDraft();
      }
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    } finally {
      set({ workspaceBusy: false });
    }
  },

  renameWorkspace: async (path, name) => {
    set({ workspaceBusy: true, error: null });
    try {
      const r = await apiFetch<WorkspacesPayload>("/api/workspaces/rename", {
        method: "POST",
        body: JSON.stringify({ path, name }),
      });
      set({
        workspaces: r.workspaces ?? [],
        currentWorkspace: r.current ?? get().currentWorkspace,
        workspaceRoot: r.root ?? get().workspaceRoot,
      });
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    } finally {
      set({ workspaceBusy: false });
    }
  },

  startConversationIn: async (path, opts) => {
    const target = path || get().currentWorkspace;
    if (!target) {
      set({ error: "请先添加并选择一个授权目录" });
      return;
    }
    /**
     * 站在**新对话页**用工作区胶囊换工作区时，草稿跟着走（对齐 DSH 的
     * `selectWorkspace`，`dsh-client-ui-conversation/src/client/apply.ts:367`）：
     *   - 正文/引用：源非空就覆盖目标那份，源清空；源空则目标原样不动；
     *   - 附件：合并（目标原有的留着，源的接在后面；同内容地址去重）；
     *   - 只在「站在新对话页」时搬（`activeId === null`，草稿键是 `ws:<工作区>`）。
     *     新对话页没有进程、没有在途提交，所以不必再判 busy。
     *
     * 侧栏「+」（不传 `carryDraft`）不搬：那是「换一个工作区开新对话」，与
     * `draftKeyFor` 的按工作区分桶一致——A 的字留在 A。
     */
    // 先切当前工作区，否则侧栏高亮和会话归属会跟新对话错位。
    if (target !== get().currentWorkspace) {
      set({ workspaceBusy: true, error: null });
      try {
        const r = await apiFetch<WorkspacesPayload>("/api/workspaces/current", {
          method: "POST",
          body: JSON.stringify({ path: target }),
        });
        // 搬迁的判据在 await 之后重新取：切工作区的往返期间用户可能已经进了
        // 某条对话（`activeId` 不再是空），那时就不该搬草稿了。
        const nextWorkspace = r.current ?? target;
        const fromKey = draftKeyFor(get().activeId, get().currentWorkspace);
        const toKey = draftKeyFor(null, nextWorkspace);
        // **搬迁必须和 `set({ currentWorkspace })` 在同一个同步段里、且排在它前面**：
        // Composer 的 `draftKey` 一变就会重读草稿（`useEffect([draftKey])`），先 set
        // 再搬的话界面会先读到目标那份旧的（或空），搬完也不会再读一次。
        if (opts?.carryDraft === true && get().activeId === null && fromKey !== toKey) {
          // 正文/引用：源有内容就覆盖目标那份并清空源；源空不动目标。
          carryDraft(fromKey, toKey);
          // 附件：清单合并（目标原有的留着，源的接在后面，同内容地址去重）；
          // 服务端引用账同步搬。
          moveDraftAttachments(fromKey, toKey);
          void rebindDraftAttachments(fromKey, toKey);
        }
        set({
          workspaces: r.workspaces ?? [],
          currentWorkspace: nextWorkspace,
          workspaceRoot: r.root ?? get().workspaceRoot,
        });
      } catch (e) {
        set({ error: errText(e) });
        return;
      } finally {
        set({ workspaceBusy: false });
      }
    }
    await get().createSession(target);
  },

  openWorkspaceInFiles: async (path) => {
    const r = await openFnosFileManager(path);
    if (r.ok) return;
    set({
      error:
        r.reason === "standalone"
          ? "当前不在飞牛宿主中，无法打开文件管理器"
          : r.reason === "bridge"
            ? "飞牛宿主连接不可用，无法打开文件管理器"
            : `打开目录失败：${r.reason ?? "未知错误"}`,
    });
  },

  probeDir: async (path) => {
    return apiFetch<FsAccess>("/api/fs/access", {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  },

  authorizeWorkspace: async (path) => {
    const target = path.trim();
    if (!target) return { state: "denied", reason: "目录为空" };
    // 不能直接登记：应用以独立用户运行，**能浏览 ≠ 能读写**。先探测这一层能不能
    // 真落一个文件（`project.CheckWritable`），能写就直接登记——应用自己的数据目录、
    // 已授权过的共享、刚建的空文件夹都属于这种，再弹一次飞牛确认框是纯噪音。
    let writable = false;
    try {
      writable = (await get().probeDir(target)).writable;
    } catch {
      // 探测失败按「未授权」处理：交给飞牛授权兜底，不要因为探测挂了就加不了目录。
      writable = false;
    }
    if (!writable) {
      // 写不进去才请飞牛把 ACL 授予应用用户：ACL 没写进去，claude 起来后读写真目录
      // 会被 trim_acl 拒掉（表现为一切都没权限）。
      // 宿主内走 authorizeUserFile 桥接；独立 Web（挂在飞牛网关下）走路由授权页。
      const verdict = await authorizeFnosDir(target, { appName: get().info?.trim_app });
      if (verdict.state === "denied") {
        return {
          state: "denied",
          reason:
            verdict.reason === "cancel"
              ? "已取消飞牛目录授权，未添加工作区。"
              : `飞牛目录授权失败：${verdict.message}`,
        };
      }
      // skipped = 不在飞牛宿主里（直连端口 / 本地开发）：按旧行为继续，不阻塞添加。
    }
    const ok = await get().addWorkspace(target, false);
    // 登记失败的原因已经由 `addWorkspace` 写进全局错误条：这里再回一句 `reason`，
    // 调用方照着弹 toast / 内联提示就是同一句话说两遍。所以只报「该不该由调用方
    // 说话」——`shown: true` 表示原因已经上屏了，调用方安静收场。
    if (!ok) return { state: "denied", shown: true };
    return { state: "added" };
  },

  readHostFile: async (path) => {
    return apiFetch<HostFile>("/api/fs/host-file", {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  },

  completePaths: async (cwd, query, signal) => {
    const params = new URLSearchParams({ cwd, q: query });
    return apiFetch<FsListing>(`/api/fs/complete?${params.toString()}`, { signal });
  },

  mentionRequest: null,

  requestMention: (path, kind) => {
    mentionRequestSeq += 1;
    set({ mentionRequest: { seq: mentionRequestSeq, path, kind } });
  },

  consumeMentionRequest: () => set({ mentionRequest: null }),

  quoteRequest: null,

  requestQuote: (text) => {
    // 空白选区没有可引的内容：调用方（`SelectionQuote`）已经挡过一道，这里再挡一次
    // 是因为它是公共入口，别让一条空请求在输入卡上顶出一枚空 chip。
    if (text.trim() === "") return;
    quoteRequestSeq += 1;
    set({ quoteRequest: { seq: quoteRequestSeq, text } });
  },

  consumeQuoteRequest: () => set({ quoteRequest: null }),

  scrollRequest: null,

  requestScrollToItem: (itemId) => {
    if (!itemId) return;
    scrollRequestSeq += 1;
    set({ scrollRequest: { seq: scrollRequestSeq, itemId } });
  },

  focusRequest: 0,

  requestFocusComposer: () => {
    focusRequestSeq += 1;
    set({ focusRequest: focusRequestSeq });
  },

  mkdirDir: async (parent, name) => {
    const r = await apiFetch<{ path: string }>("/api/fs/mkdir", {
      method: "POST",
      body: JSON.stringify({ path: parent, name }),
    });
    return r.path;
  },

  browseDirs: async (path, hidden) => {
    const q = new URLSearchParams();
    if (path) q.set("path", path);
    if (hidden) q.set("hidden", "1");
    return apiFetch<FsPickListing>(`/api/fs/list?${q.toString()}`);
  },

  ensureSession: async (cwd, createIfEmpty = true) => {
    const dir = cwd || get().currentWorkspace;
    if (!dir) {
      set({ error: "请先添加并选择一个授权目录" });
      return null;
    }
    let latest = latestConversation(dir, get().conversations);
    if (!latest) {
      // 新添加/切换到的目录可能已有历史对话，但本地列表还没拉过。
      await get().refreshConversations();
      latest = latestConversation(dir, get().conversations);
    }
    if (latest) {
      const ok = await get().openConversation(latest.id);
      if (!ok) return null;
      const id = get().activeId;
      if (!id) return null;
      return get().sessions.find((s) => s.id === id) ?? { id, cwd: latest.cwd, state: "starting" };
    }
    if (!createIfEmpty) {
      // 切到一个还没有对话的工作区：保持空态，由用户点「+」或直接输入消息再创建。
      get().openNewChatDraft();
      return null;
    }
    // 没有历史对话、也不该保持空态（`createIfEmpty`）：进入草稿态新对话页。
    // **不再 spawn**——「切到一个空工作区」本来就不该起一个没人用的进程。
    // 返回 null 是正确的：此刻确实没有会话，调用方（`addWorkspace` /
    // `removeWorkspace`）只关心界面落在哪里。
    await get().createSession(dir);
    return null;
  },

  createSession: async (cwd, mode) => {
    /**
     * 「新对话」= 进入一张**还没有 claude 进程、也还没有会话 id** 的新对话页。
     *
     * 以前这里会立刻 `POST /api/session` 把进程起起来。代价有三块，现在都不再付：
     *   ① 每按一次「+」就 spawn 一个约 176MB 的常驻进程，只为等一句还没打的消息；
     *      它占「常驻会话数」的一格，关标签页之后变成没人管的空壳（实测库里攒下了
     *      6 条无转录、无标题、无消息时间的记录）；
     *   ② 起进程就得定下**四个进程启动参数**（模型 / 提供商 / 推理档位 / 权限档位 /
     *      会话模式），于是在这张页上每动一次选择器都触发 `restartSession`——先关
     *      进程再重启，几秒钟白等，还可能打断别的东西；
     *   ③ 空对话不落元数据（见 AGENTS「空对话不要落元数据」），可一旦拿到 id，
     *      权限档位那类 PATCH 就会把它写成一条 `--resume` 不起来的幽灵记录。
     *
     * 现在只有**发第一条消息**才落地（见 `materializeNewChat`）。在那之前：没有进程、
     * 没有 id、选择器只写全局设置（`selectModel` / `setPermissionMode` 本来就有
     * 「没有活跃会话就只存设置」那条分支），于是切档完全不重启——因为没东西可重启。
     *
     * **已有的空壳仍然复用**（旧版本留下的）：它们带着一个活进程，不进去的话用户
     * 会同时看到两条「新对话」。这条路径会自然消亡——新版本不再产生空壳。
     */
    const sessionMode = resolveNewChatMode(mode);
    // 连点「新对话」或「新建等待中再次点击」：等落地任务收尾，避免两次 POST 起两个进程。
    if (createTask) {
      const created = await createTask.catch(() => null);
      const dir = cwd || get().currentWorkspace;
      if (created && (!dir || created.cwd === dir) && get().activeId) return;
    }
    const dir = cwd || get().currentWorkspace;
    if (!dir) {
      set({ error: "请先添加并选择一个授权目录" });
      return;
    }
    const previousId = get().activeId;
    // 判「本机有没有内容」用 `contentItemCount` 而不是条数：一条 error / system
    // 提示不是谁说过话，按它算的话空对话挨过一次红字就再也复用不到。
    const itemCount = (id: string) => contentItemCount(get().items[id]);
    const { reusable, stale: staleAll } = blankConversations(dir, get().conversations, itemCount);
    /**
     * 空壳的模式与本机偏好不一致时**不能复用**它：模式是进程启动参数，复用等于
     * 「进了那条按另一个模式起的对话」，用户在新对话页选的档位会被静默忽略。
     */
    const reusableMode = normalizeSessionMode(reusable?.mode);
    const stale = reusable && reusableMode !== sessionMode ? [...staleAll, reusable] : staleAll;
    const reuse = reusable && reusableMode === sessionMode ? reusable : null;
    /**
     * 别的工作区留下的空壳：进新对话页时一并收掉（它们没有转录、收掉等于消失）。
     *
     * **只关 `live` 的那些**：这条路径发的是 `DELETE /api/session`，它只能结束进程。
     * 没有进程的空壳（后端重启过、被空闲回收过，或者压根是别的设备 / 旧版本留下的
     * 记录）发了必定 404，而且**关不掉**——列表里那一行由转录与元数据决定，跟进程
     * 无关，下一次点「新对话」它还会被算进 stale，于是同一个 id 反复被点名、反复
     * 报错。`live` 为假的空壳本来就不该出现在侧栏（`handleListConversations` 跳过
     * 「无转录 + 无标题 + 没在跑」），留着也无害。
     */
    const reclaim = () => {
      for (const c of stale) {
        if (c.id !== get().activeId && c.live) void get().closeSession(c.id);
      }
    };
    if (reuse) {
      // 已经站在这条空对话上：再点一次是 no-op（不然会先关连接再重连，界面闪一下）。
      if (reuse.id === previousId && clients.get(reuse.id)?.ready) {
        reclaim();
        // 临时选的两档都只属于「上一张新对话页」：进这条空壳之后它们不再生效
        // （空壳的档位走 `setPermissionMode` 的 blank 分支，见那里）。
        set({ newChatMode: null, newChatPermission: null });
        return;
      }
      // 站在「新对话页」（草稿按工作区分桶）打过的字不能因为这次换来一个 id 就看不见。
      moveDraft(draftKeyFor(null, dir), reuse.id);
      // 附件清单与草稿键一起搬（清单在 localStorage，字节的引用账在服务端）。
      // 只搬正文不搬附件 = 「新对话页粘的图，进了会话就没了」。
      moveDraftAttachments(draftKeyFor(null, dir), reuse.id);
      void rebindDraftAttachments(draftKeyFor(null, dir), reuse.id);
      // 与新建那条同一条规矩：先把「新对话页」摆出来再等后端（openConversation 要
      // `--resume`，进程被回收过时还有冷启动握手）。
      if (previousId && previousId !== reuse.id) get().openNewChatDraft();
      const opened = await get().openConversation(reuse.id);
      // 起不来就放回原来那条：别把原对话藏起来。
      if (!opened && previousId && get().activeId === null) get().setActive(previousId);
      if (opened) reclaim();
      set({ newChatMode: null, newChatPermission: null });
      return;
    }
    /**
     * 纯草稿态：**什么都不 spawn**。
     *
     * 正在进行的 open 必须作废，否则慢 `--resume` 回来会把 activeId 又设回去、
     * `connect` 上去，用户看到的是「点了新对话，几秒后却跳进旧对话」。
     */
    openSeq += 1;
    get().openNewChatDraft();
    // 草稿、`@` 补全的根跟着变（`draftKeyFor(null, dir)`），首条消息落地时迁到新 id。
    reclaim();
    set({ error: null });
  },

  /**
   * 把「草稿态新对话页」变成一条真正的会话：**发第一条消息时**才走这里。
   *
   * 五个进程启动参数在这一刻才定下来，全部来自当前状态，所以在这之前无论用户
   * 怎么改选择器都不需要重启（也没有东西可重启）：
   *   - `cwd` / `mode`：`currentWorkspace` 与 `resolveNewChatMode()`（新对话页的胶囊）；
   *   - 模型 / 提供商 / 推理档位 / 权限档位：**已经在全局设置里**——新对话页上的
   *     选择器走的是 `saveSettings`（没有活跃会话时的既有分支），后端 `createWith`
   *     在没有 `ref.Set` 时正是从 `settings` 取这几项。所以请求体不需要多带字段。
   *
   * 返回新会话 id；失败返回 null（错误已写进 `error`）。
   */
  materializeNewChat: async () => {
    const live = get().activeId;
    if (live) return live;
    // 已经有一次落地在跑：等它，别起第二个进程。
    if (createTask) {
      const info = await createTask.catch(() => null);
      if (info?.id) return info.id;
    }
    const dir = get().currentWorkspace;
    if (!dir) {
      set({ error: "请先添加并选择一个授权目录" });
      return null;
    }
    const sessionMode = resolveNewChatMode();
    // 新对话页上临时选的权限档位（`newChatPermission`）：**只管这一次新建**，
    // 没选过就不带——后端按设置里那一份默认（沙箱开 / 关各一份）起。
    //
    // 写进请求而不是设置：用户在草稿页换一档不该改掉「新建对话的默认权限」，
    // 那只有设置页「默认权限」那一行能动（见 `setPermissionMode` 的注释）。
    // 请求里的值只在**没有记录**时才被后端采用（`handleCreateSession` 记录优先），
    // 而这正是草稿态的情形：空对话按约定不落元数据。
    const permissionMode = get().newChatPermission || "";
    startingCount += 1;
    set({ starting: true, error: null });
    const task = (async (): Promise<SessionInfo | null> => {
      try {
        const info = await apiFetch<SessionInfo>("/api/session", {
          method: "POST",
          body: JSON.stringify({
            cwd: dir,
            mode: sessionMode,
            ...(permissionMode ? { permission_mode: permissionMode } : {}),
          }),
        });
        // 会话列表要重建（新会话 live）；对话列表也要（后端在首条消息前后会推）。
        // 只等会话列表：对话列表在 NAS 上要重扫全部转录（秒级），首条消息不该等它。
        await get().refreshSessions();
        // 草稿键从「按工作区分桶」迁到新 id，否则输入框里的字会被新 id 的空草稿顶掉。
        moveDraft(draftKeyFor(null, dir), info.id);
        // 右侧栏同理：新对话页那一排标签（可能已经有终端在跑）搬到新 id 下，
        // 否则 activeId 一变，右栏作用域从 `c:<cwd>` 换成 `s:<id>`，那排当场消失。
        adoptDraftRightTabsScope(info.cwd || dir, info.id);
        // 附件清单与服务端的引用账一起迁：首条消息往往就带着那张截图，不迁的话
        // 发出去之后切回来，图会从输入框里消失（清单还在旧键下）。
        moveDraftAttachments(draftKeyFor(null, dir), info.id);
        void rebindDraftAttachments(draftKeyFor(null, dir), info.id);
        // 先 `setActive`：它把草稿行撤掉（`newChatDraft` → false），紧接着下面那行
        // 补上真实的一行。两步在同一个同步段里，中间不渲染——顺序反了会有一帧
        // 两条「新对话」并排（草稿行还在，真实行已经插进去）。
        get().setActive(info.id);
        /**
         * **乐观插入这一行**，不等 `/api/conversations`：它是唯一权威来源，但一次
         * 往返（NAS 上要重扫全部转录，实测几百毫秒到秒级）期间列表里什么都没有。
         * 草稿行已经撤掉、真实那一行又还没到，用户看到的就是「新对话」原地消失、
         * 过一会儿再冒出一行标题，中间那一帧工作区组还会写「暂无对话」。
         *
         * 标题与「有没有消息」都先按空的算（新对话就是空的），随后那次
         * `refreshConversations` 会整份覆盖成后端那份（标题来自转录首条消息）。
         */
        upsertConversation(info.id, {
          id: info.id,
          cwd: info.cwd || dir,
          title: "",
          created_at: info.created_at ?? new Date().toISOString(),
          last_active: info.last_active ?? new Date().toISOString(),
          messages: 0,
          archived: false,
          live: true,
          state: info.state,
          provider: info.provider,
          model: info.model,
          effort: info.effort,
          mode: info.mode ?? sessionMode,
          permission_mode: info.permission_mode,
        });
        void get().refreshConversations();
        get().connect(info.id);
        return info;
      } catch (e) {
        // 起不来就退回草稿态（用户还在那张页上，字也还在），别把他扔到一个空页上
        // 连错误都看不懂。
        set({ error: errText(e) });
        return null;
      } finally {
        startingCount = Math.max(0, startingCount - 1);
        // 临时选的两档都只属于这一次新建：落地结束就复位，下一张新对话页回到设置里
        // 那两份默认（`newChatPermission` 同理，见 `setPermissionMode`）。
        if (startingCount === 0) set({ starting: false, newChatMode: null, newChatPermission: null });
      }
    })();
    createTask = task;
    try {
      const info = await task;
      return info?.id ?? null;
    } finally {
      if (createTask === task) createTask = null;
    }
  },

  openConversation: async (id, force = false, onHistory) => {
    const seq = ++openSeq;
    // 新对话还在创建时先等它落定，避免创建完成后的 setActive 覆盖用户新选的对话。
    if (createTask) await createTask.catch(() => null);
    // **两份列表都要查**：被 `/clear` 取代的旧历史只存在于 `supersededConversations`
    // （历史记录页那一份），而「点开它」正是恢复动作——后端 `Touch` 会把墓碑清掉，
    // 它随后自己回到侧栏。只查 `conversations` 的话这里会报「对话不存在或已被删除」，
    // 于是历史页里那唯一一条找回入口点了没反应。
    const conv =
      get().conversations.find((c) => c.id === id) ??
      get().supersededConversations.find((c) => c.id === id);
    if (!conv) {
      set({ error: "对话不存在或已被删除" });
      return false;
    }
    // 已归档的对话不能进入：它已经从当前视图收起了，打开等于把用户刚收起的那条
    // 又拉回来（还会起一个进程）。判断放在这里而不是各个入口，是因为入口不止两个
    // ——侧栏、历史记录页、定时任务页、断线重试都能走到这条路上。
    if (conv.archived) {
      const locale = get().settings?.locale;
      get().showToast(tr(locale, ARCHIVED_NOTICE_ZH, ARCHIVED_NOTICE_EN));
      return false;
    }

    // 对话可能属于另一个授权工作区：先把「当前工作区」切过去。
    const wsPath = workspaceFor(conv.cwd, get().workspaces);
    if (wsPath && wsPath !== get().currentWorkspace) {
      try {
        const r = await apiFetch<WorkspacesPayload>("/api/workspaces/current", {
          method: "POST",
          body: JSON.stringify({ path: wsPath }),
        });
        // 期间用户已经点了别的对话：旧请求的响应不能把工作区/active 改回去。
        if (seq !== openSeq) return false;
        set({
          workspaces: r.workspaces ?? get().workspaces,
          currentWorkspace: r.current ?? wsPath,
          workspaceRoot: r.root ?? get().workspaceRoot,
        });
      } catch (e) {
        if (seq === openSeq) set({ error: errText(e) });
        return false;
      }
    }
    if (seq !== openSeq) return false;
    get().setActive(id);
    // 打开 = 一次最近打开（后端 `touch` 只刷新 `last_active`，即「默认恢复哪一条」）。
    // **它不推进侧栏那一行的时间**：那条时间由 `last_message_at` 决定，只有用户真的
    // 发了消息才动。所以打开一条三个月前的对话，它仍然显示「3 个月前」、也仍然留在
    // 原来的位置，不会被顶到列表最前。
    //
    // 空的新对话等首条消息再落元数据，避免重启后出现「有列表项但没有转录、
    // --resume 必然失败」的幽灵对话。判「本机有内容」同样只看对话内容：一条
    // error / system 提示不是谁说过话，按它 touch 等于给空对话补一条元数据
    // （AGENTS 4.4 的幽灵条目）。
    if (conv.messages > 0 || conv.title || contentItemCount(get().items[id]) > 0) {
      /**
       * 只有「墓碑」需要回列表：后端 `Touch` 会清掉 `superseded_by`，这条被 `/clear`
       * 取代的旧历史要重新出现在侧栏里，所以得重拉一次。
       *
       * 其余情况一次 `touch` 只改 `last_active`，而那份时间**前端不显示、也不参与
       * 排序**（侧栏那一行的时间与顺序走 `lib/conversations.conversationTime()`）。
       * 无条件刷新换不到界面上任何变化，代价却是每次打开对话都多打一次
       * `/api/conversations`——后端那条要扫一遍转录目录、逐份 stat；冷启动时它紧跟在
       * 首屏那次列表请求后面，等于把同一份列表取两遍。
       */
      const wasSuperseded = Boolean(conv.superseded_by);
      void apiFetch("/api/conversations", { method: "PATCH", body: JSON.stringify({ id, touch: true }) })
        .then(() => {
          if (wasSuperseded) get().refreshConversations();
        })
        .catch(() => undefined);
    }

    // 「历史已经铺好」只报一次：本地已有 items、转录落定、转录读不到（新对话 / 404）
    // 都算这个时刻——调用方（历史记录页）据此收起自己，剩下的最多是进程还没握手。
    let historyNotified = false;
    const notifyHistory = () => {
      if (historyNotified) return;
      historyNotified = true;
      onHistory?.();
    };

    const loadTranscript = async () => {
      try {
        // **只认「这次页面生命周期里回放过没有」**，不要看 items 是否为空：
        // 用户点开一条别的设备正在跑的对话时，WS 先落几条实时帧就足以让 items 非空，
        // 按它跳过回放等于把更早的历史（包括那一轮的用户消息）永久丢掉——界面上
        // 只剩进入之后的内容，标题也退回「新对话」。
        // 「已经回放过」还要 items 还在：测试或外部清空 items 之后必须能重新回放。
        if (hydrated.has(id) && (get().items[id] ?? []).length > 0) return;
        // 也不用元数据预判「有没有转录」：本机的对话列表可能比磁盘旧（另一台设备
        // 刚发的消息、还没刷新到的 `messages`/`title`），那样会把整份历史跳过去。
        // 真没有转录时后端回 404，一次请求的代价远小于丢一段对话。
        try {
          // **分页**：后端只回尾部几轮（`DEFAULT_PAGE_TURNS`），更早的按需再要。
          // 不带参数就是「最近几轮 + 整份轮清单」——首屏要的就是这个。
          const tr = await apiFetch<TranscriptPayload>(`/api/history/transcript?id=${encodeURIComponent(id)}`);
          if ((get().items[id] ?? []).length > 0 && hydrated.has(id)) return;
          const next = itemsFromTranscript(tr, runningNow(get(), id));
          const snap = tr.usage ?? conv.usage;
          // 分页游标与轮清单：**即使这一页为空也要记**（空对话的 more 是 false，
          // 记下来才能立刻知道「没有更早的了」，不必等用户点一次才发现）。
          const page: HistoryPage = {
            before: tr.first_row ?? 0,
            more: Boolean(tr.more_before),
            turns: tr.turns ?? [],
            loading: false,
          };
          if (next.length > 0) {
            set((s) => ({
              // 已经由实时帧落地的那几条也并进来：转录为主，本地更晚的条目接在后面。
              items: { ...s.items, [id]: mergeReplayed(next, s.items[id] ?? []) },
              historyPages: { ...s.historyPages, [id]: page },
              ...(snap ? { usage: { ...s.usage, [id]: newerUsage(s.usage[id], snap)! } } : {}),
            }));
            hydrated.set(id, Date.now());
          } else {
            // 转录为空（刚建的对话还没有内容）时不记 `hydrated`：下一次进入再试一次。
            // 但分页状态要记——它带着整份轮清单，界面靠它判断「有没有更早的」。
            set((s) => ({ historyPages: { ...s.historyPages, [id]: page } }));
          }
        } catch {
          // 新对话还没有转录；实时 WS 会补上后续消息。不记 `hydrated`——下次打开
          // 转录已经存在（另一台设备发过消息），那时必须回放。
        }
      } finally {
        notifyHistory();
      }
      /**
       * **回放之后再补一次子代理状态**（不管转录读没读到）。
       *
       * 运行中的子代理在主转录里**还没有 `tool_result`**，所以回放出来的 Agent 卡片
       * 上没有 `subagent`——而页头的「子智能体 N」、卡片上的「查看对话」「停止」、
       * 累计用量全都读它。不补的话，重进前端之后这几块一起消失，直到子代理吐出
       * 下一帧才突然出现，而且累计用量从 0 重新算（用户截图报过）。
       *
       * 放在 `finally` 里是因为「转录为空」也可能有子代理在跑（首条消息刚派出去）；
       * 后端那条接口只扫 `subagents/`，代价很小。
       */
      void refreshSubagentUsage(id);
    };

    if (!force && clients.get(id)?.ready) {
      await loadTranscript();
      get().connect(id);
      return true;
    }

    // 上一次打开曾因「目录未授权」失败：这次先撤掉那条结论，真失败了会重新写回。
    // 不撤的话，用户在别处（设置 → 目录 / 添加授权目录）把目录加回来之后，
    // 横幅会一直挂在这条对话上，而进程其实早就能起来了。
    if (get().blocked[id]) {
      set((s) => {
        const next = { ...s.blocked };
        delete next[id];
        return { blocked: next };
      });
    }

    const pending = resumePromises.get(id);
    if (pending) {
      // 同一条对话正在回放：历史由那次负责。这里只等**转录落定**就回调。
      const history = historyPromises.get(id);
      if (history) await history.catch(() => undefined);
      notifyHistory();
      const ok = await pending;
      // 并发打开同一条时，第一次的 seq 可能已被第二次顶掉而跳过 setActive/connect；
      // 由最后一次意图在这里补上（否则 activeId 有值却没有 WS）。
      if (ok && seq === openSeq) {
        get().setActive(id);
        let live = get().conversations.find((c) => c.id === id)?.live || get().sessions.some((s) => s.id === id);
        if (!live) live = await sessionLiveOnServer(id);
        if (seq === openSeq && live) get().connect(id);
      }
      return ok;
    }
    /**
     * 要不要摆出 `settling`（历史回放中，先别下结论）。
     *
     * 豁免条件对齐 DSH 的 `summaryBlank === true`：对话列表**已经**证明这条是空对话
     * （`messages === 0` 且没有标题、本机也没有消息流）时，它只可能落在新对话页上，
     * 压住不回放只会让整列白等一次往返——那正是「启动时自动选中」的闪烁。
     */
    const proveBlank = isNewChat(conv, contentItemCount(get().items[id]));
    const promise = (async () => {
      // **不点亮 `starting`**：它表示「claude 进程在起」，而这条路径不 spawn。
      // 挂上它的话，进入一条已停止的对话会先闪一句「正在启动 Claude…」（输入框与
      // 「新对话」按钮还会跟着禁用），而进程其实要等用户发消息才起。
      // 回放中那一档由 `replayingHistory` 表达（只压布局），见下面的 set。
      set((s) => ({
        error: null,
        ...(proveBlank ? {} : { replayingHistory: { ...s.replayingHistory, [id]: true } }),
      }));
      try {
        // **只回放历史，不起进程**：打开一条对话是「看」，不是「跑」。
        //
        // 以前这里会 `POST /api/session {resume}` 把 claude 拉起来，代价是每点开一条
        // 历史对话就 spawn 一个约 176MB 的常驻进程（切十次对话就是十个，都占着常驻
        // 槽位），而用户可能只是想翻一眼三个月前那段对话。进程现在只在**发消息**时
        // 起（`sendPrompt` → `startSession`），或用户显式点「重开」。
        //
        // 唯一需要接 WS 的情形是**进程已经在跑**（别的设备刚起过、本机还没关过）：
        // 那时接上去才能看到这一轮的实时流，否则界面只有磁盘上的历史。
        const transcript = loadTranscript();
        historyPromises.set(id, transcript);
        await transcript;
        /**
         * 这条对话现在有没有进程。
         *
         * 三个来源依次退让，**都不能只看 `sessions`**：
         *   ① `conv.live`：对话列表里那一份，后端每次现算（`Manager.List()`），
         *      而且「别处起进程」会由 `conversation.state` 推送即时写到它上面。
         *      这是最便宜、也最不容易过期的一份。
         *   ② 本地 `sessions` 快照：只有发消息 / 重启 / 刚连上过才会更新，
         *      机器人与自动化任务起进程时**不会**动它。
         *   ③ 问一次后端：`conv.live` 也可能过期（推送丢过、本机列表是旧的）。
         *
         * 漏掉 ①③ 的后果（用户报的）：IM 机器人或**别的设备**在没人看着的时候
         * 起了进程，本机按旧 `sessions` 判成「没进程」，于是**一条 WS 都不连**——
         * 之后模型吐的正文、`result`、`prompt.echo` 全部收不到，界面上只剩一个
         * 自己走字的计时器，要刷新整页才看见。
         */
        let live = conv.live || get().sessions.some((s) => s.id === id);
        if (!live) live = await sessionLiveOnServer(id);
        // 只有这仍是用户最后一次意图时才改 activeId / 建连接：用户可能已经点了别的
        // 对话、新建了一条、或者把这条归档了。
        if (seq === openSeq) {
          get().setActive(id);
          if (live) get().connect(id);
        }
        return true;
      } catch (e) {
        // 转录读不到（磁盘故障 / 权限）不等于对话没了：报出来，但界面仍停在
        // 这条对话上（activeId 已经设过），用户可以点「添加为工作区」之类补救。
        if (seq === openSeq) set({ error: errText(e) });
        return false;
      } finally {
        resumePromises.delete(id);
        historyPromises.delete(id);
        // 只撤回放标记，不碰 `starting`（这次没点亮它；碰了会把别处正在起的那次关掉）。
        set((s) => {
          const next = { ...s.replayingHistory };
          delete next[id];
          return { replayingHistory: next };
        });
      }
    })();
    resumePromises.set(id, promise);
    return promise;
  },

  loadOlderPage: async (id) => {
    /**
     * 往前再要一页（分页的「加载更早」）。
     *
     * 三个必须处理的点：
     *   ① **游标来自 store，不来自 dom**：`historyPages[id].before` 是已加载部分的
     *      左边界。用错（比如拿 `items[0].row`）就会重复拉同一段，表现是「点了
     *      半天，内容原地踏步」。
     *   ② **追加而不是替换**：新页接在 `items[id]` 前面，`seq` 要重排（见
     *      `prependOlderPage`）——两套从 0 起的编号混在一起会让刻度条指错轮。
     *   ③ **去重按 `row`**：交界处那一轮可能被分到两页（后端按轮切，但插话 /
     *      attachment 之类的零散行可能落在边界两侧），按行号去重最直接。
     *
     * 失败不弹红条：这是「往上翻」的附带动作，用户还可以重试；错误留在 console
     * 就够，横幅会打断阅读（与滚动加载一贯的做法一致）。
     */
    const page = get().historyPages[id];
    if (!page || page.loading) return 0;
    // `before === 0` 表示已经到文件头。不挡的话每次点都会把整个文件重扫一遍、
    // 回一份和现在一样的页。
    if (page.before === 0 || !page.more) return 0;

    set((s) => ({ historyPages: { ...s.historyPages, [id]: { ...page, loading: true } } }));
    try {
      const tr = await apiFetch<TranscriptPayload>(
        `/api/history/transcript?id=${encodeURIComponent(id)}&before=${page.before}`,
      );
      const older = itemsFromTranscript(tr);
      const olderSeqs = new Set(tr.rows ?? []);
      set((s) => {
        const existing = s.items[id] ?? [];
        // 交界处去重：新页里那些行号已经在本地的条目不要重复插进来。`row` 是物理
        // 行号（`itemsFromTranscript` 逐行写上的），比按内容比可靠。
        const deduped = existing.filter((it) => it.row === undefined || !olderSeqs.has(it.row));
        const nextPage: HistoryPage = {
          before: tr.first_row ?? 0,
          more: Boolean(tr.more_before),
          // 轮清单永远是整份的，这里直接覆盖（后端每页都回全量）。
          turns: tr.turns ?? page.turns,
          loading: false,
        };
        // 一页都没拉到（后端说没有更早的了）：把游标归零，免得下次再点同一个请求。
        if (older.length === 0) nextPage.before = 0;
        return {
          items: { ...s.items, [id]: prependOlderPage(older, deduped) },
          historyPages: { ...s.historyPages, [id]: nextPage },
        };
      });
      return older.length;
    } catch {
      set((s) => ({ historyPages: { ...s.historyPages, [id]: { ...page, loading: false } } }));
      return 0;
    }
  },

  startSession: async (id, mode, permissionMode) => {
    /**
     * 按对话 id 把进程拉起来（**发送消息时**才走到这里）。
     *
     * 与 `openConversation` 的分工：那边只管历史（磁盘上的 jsonl），这边才 spawn。
     * 两条理由：① 打开历史不该占常驻槽位（见 `openConversation` 的注释）；
     * ② 起进程要定下五个启动参数（cwd / 模型 / 提供商 / 推理档位 / 权限档位 / 模式），
     *    用户可能只是在翻旧对话，没理由为它做这些决定。
     *
     * 幂等：进程已经在跑就直接接上 WS 返回 true——`openConversation` 之后紧接着发送
     * 是常态，那条路径不该再发一次 `POST /api/session`。
     */
    const conv =
      get().conversations.find((c) => c.id === id) ?? get().supersededConversations.find((c) => c.id === id);
    if (!conv) {
      set({ error: "对话不存在或已被删除" });
      return false;
    }
    // 进程已经在跑（`sessions` 是后端的存活会话列表）：直接接上，不重复 spawn。
    if (get().sessions.some((s) => s.id === id)) {
      if (!clients.get(id)) get().connect(id);
      return true;
    }
    // 同一条对话正在起：等那次的结果，别起第二个进程。
    //
    // **查 `spawnPromises` 而不是 `resumePromises`**：后者装的是「历史正在读」，
    // 拿到 true 只说明转录铺好了、进程一个都没起。混用的话，「点开一条对话、
    // 趁转录还在读就发消息」会静默不发（随后 `waitForOpen` 超时报「连接尚未就绪」）。
    const pending = spawnPromises.get(id);
    if (pending) return pending;
    // 起之前先撤掉旧的「目录未授权」结论：真起不来会重新写回。
    if (get().blocked[id]) {
      set((s) => {
        const next = { ...s.blocked };
        delete next[id];
        return { blocked: next };
      });
    }
    const promise = (async () => {
      startingCount += 1;
      set({ starting: true, error: null });
      try {
        /**
         * 权限档位同样只在**空对话**时带（与 `mode` 同一条规矩）：有记录的对话后端
         * 一律按记录起，带了也不会生效。空壳（新建后还没发过消息、按约定不落
         * 元数据）在列表里看着是有 id 的，所以判据用 `isNewChat` 而不是「有没有 id」。
         */
        const draftPermission = isNewChat(conv, contentItemCount(get().items[id]))
          ? permissionMode || get().newChatPermission || ""
          : "";
        const info = await apiFetch<SessionInfo>("/api/session", {
          method: "POST",
          // 带上这条对话的模式：后端以 conversations.json 里记的为准，**没有记录时**
          // （还没发过消息的空对话——它按约定不落元数据）才用这里这个。
          body: JSON.stringify({
            cwd: conv.cwd,
            resume: id,
            mode: mode ?? conv.mode,
            ...(draftPermission ? { permission_mode: draftPermission } : {}),
          }),
        });
        await Promise.all([get().refreshSessions(), get().refreshConversations()]);
        // 用户可能已经切走：仍然接上（发送方还在等这条连接），但不去抢 activeId。
        get().connect(info.id);
        return true;
      } catch (e) {
        const reason = errText(e);
        // 「目录未授权」要摆成对话区里那条带入口的横幅，**不是**一条转瞬即逝的
        // 全局错误条：它不会自己好，用户必须把目录加进工作区，而那条横幅上就有
        // 按钮。其余原因（claude 未安装 / 409）照旧走错误条。
        if (reason.includes(UNAUTHORIZED_CWD_MARKER)) {
          set((s) => ({
            blocked: {
              ...s.blocked,
              [id]: {
                cwd: conv.cwd,
                text: tr(get().settings?.locale, UNAUTHORIZED_CWD_NOTICE_ZH, UNAUTHORIZED_CWD_NOTICE_EN),
              },
            },
          }));
        } else {
          set({ error: reason });
        }
        return false;
      } finally {
        spawnPromises.delete(id);
        startingCount = Math.max(0, startingCount - 1);
        if (startingCount === 0) set({ starting: false });
      }
    })();
    spawnPromises.set(id, promise);
    return promise;
  },

  renameConversation: async (id, title) => {
    try {
      await apiFetch("/api/conversations", {
        method: "PATCH",
        body: JSON.stringify({ id, title }),
      });
      await get().refreshConversations();
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    }
  },

  /** 置顶/取消置顶：纯列表偏好，不动进程、不动归档状态。 */
  pinConversation: async (id, pinned) => {
    try {
      await apiFetch("/api/conversations", {
        method: "PATCH",
        body: JSON.stringify({ id, pinned }),
      });
      await get().refreshConversations();
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    }
  },

  /**
   * 分叉会话（对齐 DSH）：后端把原转录复制成新 id 的一份（**起进程之前**，
   * 见 `manager.ForkWithModel`），新 id 由后端生成并落元数据，回来后直接打开新对话。
   *
   * `atSeq > 0` 表示「从某条回答处分叉」：只复制到那一行为止（转录行号，见
   * `Item.row`）。省略或 0 = 复制整份（侧栏菜单）。
   *
   * 新会话要「继承」的是上下文，不是权限：fork 是独立进程，会话级授权要重新审批。
   */
  forkConversation: async (id, title, atSeq) => {
    try {
      const res = await apiFetch<{ id?: string }>("/api/conversations/fork", {
        method: "POST",
        body: JSON.stringify(atSeq && atSeq > 0 ? { id, title, at_seq: atSeq } : { id, title }),
      });
      await get().refreshConversations();
      // 没有新 id 等于分叉没成（正常情况下后端一定给）：别让调用方以为开了一条新对话。
      if (!res?.id) {
        set({ error: "分叉失败：后端没有返回新会话 id" });
        return false;
      }
      // 用 openConversation 的结果：它可能因为 cwd 未授权 / 会话起不来而失败，
      // 那时它自己已经写了 error，这里再返回 true 就和界面不一致了。
      return await get().openConversation(res.id);
    } catch (e) {
      set({ error: errText(e) });
      return false;
    }
  },

  archiveConversation: async (id, archived, force = false) => {
    /**
     * 乐观更新那一半：先就地改这一行、归档当前对话时立刻回「新对话」页。
     *
     * **不碰连接与队列**：那两件事只在请求真的成功之后才做（见 `finalize`）——
     * 请求被 409 挡回来或者网络失败时，队列里那几条还得留着。
     */
    const optimistic = (wasActive: boolean) => {
      // 作废在途的列表刷新：归档请求发出前发出、之后才回来的那一份会把
      // `archived:false` 又写回来（「隐藏已归档」下那一行重新冒出来）。
      conversationsSeq += 1;
      set((s) => ({
        // 归档时后端会顺手结束进程：`live` 一起改掉，否则「显示已归档」的行仍按
        // conversationStatus 画「进行中」绿点，一直到后台那次刷新回来。
        conversations: s.conversations.map((c) => (c.id === id ? { ...c, archived, ...(archived ? { live: false } : {}) } : c)),
      }));
      // 归档当前对话后回「新对话」页，不替用户挑下一条打开：那个「下一条」是按最近活跃
      // 猜的，用户归档完想停下时却会被拉进另一个对话、又起一个 claude 进程。
      // 同时作废在途的 open：慢 `--resume` 回来时会把这条刚归档的对话又设成 active
      // 并 `connect` 上去，等于把用户刚收起的对话重新拉起来。
      if (archived && wasActive) {
        openSeq += 1;
        get().openNewChatDraft();
      }
    };
    /**
     * 请求成功之后的收尾：断连接、丢掉待发送队列、后台重建列表。
     *
     * 两个成功分支共用（确认之后重发、静默归档），各写一遍必然漂移。
     */
    const finalize = () => {
      // 归档时后端顺手结束了进程，本机这条连接跟着断。
      get().disconnect(id);
      if (archived) dropArchiveQueue(id);
      // 列表重建（live/state、最近活跃）放到后台：它只是对齐状态，不挡这一刻的交互。
      void get().refreshConversations();
    };
    /**
     * 问一句「这条对话还有活在跑，确认停止并归档吗」。
     *
     * 归档在这里等价于杀进程：这一轮（含工具、子代理、后台命令）作废，而且
     * **不会自动继续**。文案由 `archiveWarning` 从活动清单生成，来源有两个（本机状态、
     * 后端 409），形状相同所以只有一份。
     */
    const confirmStop = async (activity: ArchiveBlocker[]): Promise<boolean> => {
      const locale = get().settings?.locale;
      return askConfirm({
        title: tr(locale, "停止并归档这条对话？", "Stop and archive this conversation?"),
        message: archiveWarning(activity, locale),
        danger: true,
        confirmText: tr(locale, "停止并归档", "Stop and archive"),
      });
    };
    // **本机先判**：归档一条还有活在跑的对话要先问一句。判据本机就有时当场问，
    // 不必先发一次注定被拒的请求（后端要 `Manager.Close` 等进程退出，往返不便宜）。
    // 判不出来（别人的设备上在跑、状态还没同步过来）照常发，由后端的 409 兜底。
    if (archived && !force) {
      const local = localArchiveBlockers({
        state: get().states[id],
        pending: get().perms[id]?.length,
        tasks: get().liveTasks[id],
      });
      if (local.length > 0) {
        if (!(await confirmStop(local))) return false;
        force = true;
      }
    }
    // **乐观更新**：先把这一行改掉（「隐藏已归档」的筛选、行上的归档态跟着立刻变），
    // 请求发出去之后不等回包——回包后面那次 `refreshConversations()` 会把
    // `~/.claude/projects` 下每一份转录重扫一遍（NAS 上可到秒级），等它等于让一次
    // 勾选动作卡住一屏。失败再把这一行改回来。
    const target = get().conversations.find((c) => c.id === id);
    const wasArchived = target?.archived ?? !archived;
    const wasLive = target?.live ?? false;
    const wasActive = get().activeId === id;
    optimistic(wasActive);
    selfMutating.add(id);
    try {
      await apiFetch("/api/conversations", {
        method: "PATCH",
        body: JSON.stringify({ id, archived, ...(force ? { force: true } : {}) }),
      });
      finalize();
      return true;
    } catch (e) {
      // **409 兜底**：本机判不出来（挂在别的设备上的那一轮、刚同步过来的后台任务）
      // 时后端会把请求挡回来，并附上它看到的活动清单。这时先回滚刚才那次乐观更新，
      // 把清单问给用户；确认之后带 force 重发。
      const activity = archived && !force ? archiveBlockersOf(e) : null;
      conversationsSeq += 1; // 回滚同样要压住在途的那份列表
      set((s) => ({
        conversations: s.conversations.map((c) => (c.id === id ? { ...c, archived: wasArchived, live: wasLive } : c)),
      }));
      if (activity) {
        if (!(await confirmStop(activity))) {
          // 用户选了取消：这一行已经回滚，不该再留在「新对话」页上。
          if (archived && wasActive && get().activeId === null) get().setActive(id);
          return false;
        }
        return get().archiveConversation(id, archived, true);
      }
      // 归档失败时把用户放回原来那条对话（只在没人抢先切走时）：让他停在一个
      // 空的「新对话」页上、原来那段对话不见了，比报个错更让人困惑。
      if (archived && wasActive && get().activeId === null) get().setActive(id);
      set({ error: errText(e) });
      return false;
    } finally {
      selfMutating.delete(id);
    }
  },

  extendConversation: async (id) => {
    try {
      await apiFetch("/api/conversations", {
        method: "PATCH",
        body: JSON.stringify({ id, extend: true }),
      });
      // 列表整份重拉：倒计时是从**后端下发的 `file_mod_time`** 算的，本地没有别的
      // 途径知道新的 mtime。不发乐观更新是因为它本来就没有「先改一行」的余地——
      // 唯一会变的就是那个时间戳。
      await get().refreshConversations();
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    }
  },

  deleteConversation: async (id, opts) => {
    const conv = get().conversations.find((c) => c.id === id);
    selfMutating.add(id);
    try {
      await apiFetch(`/api/conversations?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      get().disconnect(id);
      // 对话没了，草稿也别留在 localStorage 里（它按会话 id 存）。
      dropDraft(id);
      // 右侧栏那份标签（连同里面挂着的终端）也按会话 id 记：对话都没了，
      // 留着它只会让一个 shell 在后台跑到页面关闭。
      dropRightTabsScope(id);
      // 时间线视图缓存也按会话 id 分桶，对话没了就一起清。
      dropTimelineEntry(id);
      // 附件清单同理；服务端的字节也要释放引用（没有别的草稿引用它时后端就地删掉，
      // 不然一份截图会一直躺在附件目录里——不自动清理之后它再没人来收）。
      dropDraftAttachments(id);
      void dropDraftAttachmentsOnServer(id);
      set((s) => {
        const buckets = {
          items: { ...s.items },
          subagentItems: { ...s.subagentItems },
          subagentTokens: { ...s.subagentTokens },
          perms: { ...s.perms },
          attention: { ...s.attention },
          states: { ...s.states },
          inits: { ...s.inits },
          conns: { ...s.conns },
          usage: { ...s.usage },
          doneIds: { ...s.doneIds },
          modes: { ...s.modes },
          queued: { ...s.queued },
          liveTasks: { ...s.liveTasks },
          blocked: { ...s.blocked },
          historyPages: { ...s.historyPages },
        };
        purgeSession(buckets, id);
        return buckets;
      });
      if (opts?.skipRefresh) {
        // 批量路径：先在本地摘掉这一行，循环结束后由 `deleteConversations` 统一刷新。
        // 这样界面上那一行立刻消失，而列表接口与摘要缓存都只重建一次。
        set((s) => ({ conversations: s.conversations.filter((c) => c.id !== id) }));
      } else {
        await get().refreshConversations();
      }
      if (get().activeId === id) {
        openSeq += 1; // 同归档：作废在途的 open
        const root = conv ? workspaceFor(conv.cwd, get().workspaces) || conv.cwd : get().currentWorkspace;
        const next = get()
          .conversations.filter((c) => c.id !== id && !c.archived && belongs(c.cwd, root))
          .sort((a, b) => timeValue(conversationTime(b)) - timeValue(conversationTime(a)))[0];
        if (next) await get().openConversation(next.id);
        else get().openNewChatDraft();
      }
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    } finally {
      // 请求结束（成功或失败）就不再算「本机在动它」：失败时那一行还在列表里，
      // 下次刷新照常按「别处」判定（用户可能在另一台设备上刚删掉它）。
      selfMutating.delete(id);
    }
  },

  /**
   * 批量删除（历史记录页的多选）。
   *
   * **逐条串行调用 `deleteConversation`**，不另开一条并发路径：
   * - 后端 `DELETE` 本身要等 `Manager.Close`（进程真正退出）才返回，并发发出去只是
   *   让几条 `Manager.Close` 抢同一把锁，快不了多少；
   * - 每一条都要走「disconnect → purgeSession → 落点重选」那一整套，重写一遍必然漂移。
   *
   * **落点只算一次**：`deleteConversation` 在 `activeId` 被删掉时会自己打开同工作区的
   * 下一条；批量时那条「下一条」可能也在这次要删的名单里，于是它被打开又立刻删掉，
   * 界面上闪一下、还多起一个 claude 进程。所以先把当前对话切走（或置空），再逐条删。
   *
   * 返回成功删除的条数；失败的留在列表里（`error` 已经由单条路径设过）。
   */
  deleteConversations: async (ids) => {
    const targets = [...new Set(ids.filter(Boolean))];
    if (targets.length === 0) return 0;
    const wasActive = get().activeId;
    if (wasActive && targets.includes(wasActive)) {
      // 先选好落点：同工作区里第一条**不在删除名单里**的未归档对话。
      openSeq += 1; // 作废在途的 open
      const conv = get().conversations.find((c) => c.id === wasActive);
      const root = conv ? workspaceFor(conv.cwd, get().workspaces) || conv.cwd : get().currentWorkspace;
      const next = get()
        .conversations.filter((c) => !targets.includes(c.id) && !c.archived && belongs(c.cwd, root))
        .sort((a, b) => timeValue(conversationTime(b)) - timeValue(conversationTime(a)))[0];
      if (next) await get().openConversation(next.id);
      else get().openNewChatDraft();
      // 落点没打开成功（进程起不来等）时 activeId 还停在要删的那条上：
      // 直接置空，别让后面每一轮 `deleteConversation` 各自再挑一次下一条
      // （挑出来的可能也在名单里，等于白起一个进程再删掉）。
      const still = get().activeId;
      if (still && targets.includes(still)) get().openNewChatDraft();
    }
    let done = 0;
    for (const id of targets) {
      if (await get().deleteConversation(id, { skipRefresh: true })) done += 1;
    }
    // **整批只刷一次**：逐条刷新会让后端每删一份转录都整份回写摘要缓存，
    // 50 条就是 50 次 `/api/conversations` + 50 次 ~177 KB 的写。
    await get().refreshConversations();
    return done;
  },

  closeSession: async (id) => {
    try {
      await apiFetch(`/api/session?id=${encodeURIComponent(id)}`, { method: "DELETE" });
    } catch (e) {
      // 「会话不存在」（404）不是失败：结束一个已经不在跑的进程，结果就是它不在跑。
      // 这条路径有两个常客——空闲回收 / 别的设备已经关掉，以及**从来没起过进程**的
      // 空壳（`reclaim` 会挨个点名）。以前一律报红条，于是点一次「新对话」就弹一条
      // `manager: 会话 … 不存在`，而那条空壳下次还会被算进 stale，反复报。
      // `restartSession` 早就按同一口径处理（见那里 DELETE 那段的注释）。
      if (httpStatusOf(e) !== 404) set({ error: errText(e) });
    }
    get().disconnect(id);
    // 进程已经结束：审批、状态、用量快照都作废；消息历史保留（下次打开会重新回放）。
    dropAskDrafts(get().perms[id]);
    set((s) => ({
      perms: { ...s.perms, [id]: [] },
      states: { ...s.states, [id]: "closed" },
      conns: { ...s.conns, [id]: { state: "closed" } },
    }));
    await Promise.all([get().refreshSessions(), get().refreshConversations()]);
  },

  // 切档位之后让它在**当前**会话生效：claude 的控制协议里没有 set_effort，
  // `--effort` 只在进程启动时固定，所以按同一 id 关掉进程再 --resume 拉起来
  // （上下文在转录里，对话 id 不变）。
  //
  // **不延迟到「这一轮结束」**：档位是全局设置，而延迟重开是逐会话的状态——两者
  // 一叠加，别的对话也会挂上一条「将在重开会话后生效」的提示（曾经就是这个症状）。
  // 是否打断正在进行的一轮由界面在调用前二次确认（ChatPane 的 onSelectEffort）。
  applyEffortChange: async (id, effort) => {
    const sess = get().sessions.find((s) => s.id === id);
    if (!sess) return;
    const state = get().states[id] ?? sess.state;
    if (effortApply(state, sess.effort, effort) === "none") return;
    await get().restartSession(id);
  },

  restartSession: async (id, mode) => {
    // 同一 id 只跑一份：切提供商与切档位都会走到这里，连点两次模型菜单时
    // 两次 DELETE + POST 会互相把对方刚起的进程关掉。
    const running = restartPromises.get(id);
    if (running) return running;
    const task = (async (): Promise<boolean> => {
      const sess = get().sessions.find((s) => s.id === id);
      const conv = get().conversations.find((c) => c.id === id);
      const cwd = sess?.cwd || conv?.cwd;
      if (!cwd) return false;
      /**
       * 权限档位：**空对话（还没落元数据）也要重开成用户刚选的那一档**。
       *
       * 已有记录时不用带——后端 `handleCreateSession` 里记录优先于请求，带了也没用。
       * 但草稿态空对话按约定不落元数据（AGENTS 4.4），后端那边只有 `req.PermissionMode`
       * 这一条路，漏了就是「界面上切到仅查看、重开之后进程仍是工作区内修改」
       * （沙箱配置是启动参数，这一下没带上就整段失效）。
       *
       * 判据用 `isNewChat`（与居中布局、侧栏 blank 行同一套）：空壳在列表里是有的
       * （后端把 live 会话也列出来），不能只看 `conv` 在不在。
       */
      const blank = isNewChat(conv, contentItemCount(get().items[id]));
      const draftPermission = blank ? get().newChatPermission || "" : "";
      // 先断开自己的 WS：重开前旧进程会广播 closed，收下它等于把界面标成已结束。
      // 同时把连接标成 connecting：重开期间发送按钮必须禁用，否则消息会写进旧管道。
      //
      // 主动断开之后 **不会** 再收到那条 `closed`（见 applyEvent 的 closed 分支），
      // 所以这里要自己把「进程没了」的收尾做掉：悬着的流式光标、挂起审批、本回合用量、
      // 本地「正在压缩 / hook 在跑」的状态。少了这一步，切提供商 / 主动重启时正在跑的
      // 那一轮会留下一个永远在闪的光标，审批卡片也会一直挂到下次快照。
      get().disconnect(id);
      const cur = get().items[id];
      dropAskDrafts(get().perms[id]);
      // 沉默计时与「本地在干什么」一起清掉：新进程还没出声，留着上一轮的旧时刻会让
      // 计时行一上来就报「上游 Ns 没有响应」（沉默取「本轮起点」与「最后有声」的更晚者）。
      forgetSilence(id);
      set((s) => ({
        ...(cur ? { items: { ...s.items, [id]: settleStreaming(cur) } } : {}),
        perms: { ...s.perms, [id]: [] },
        conns: { ...s.conns, [id]: { state: "connecting" } },
        states: { ...s.states, [id]: "starting" },
      }));
      // DELETE 的「会话不存在」不是错误：进程可能已经被空闲回收 / 别的设备关掉了，
      // 那时我们要做的仍然是把它按同一 id 拉起来。只有真的失败才中止。
      try {
        await apiFetch(`/api/session?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      } catch {
        /* 进程已经不在了：继续重开 */
      }
      try {
        // **同一个 id** 重新拉起：有转录走 `--resume`；还没发过消息的空对话没有转录，
        // 后端会改用 `StartFresh` 用同一个 UUID `--session-id` 新建（见根 AGENTS 4.4）。
        // 不要在这里换成新 id：那会凭空多出一条「新对话」，用户正在看的这条却被丢下。
        const info = await apiFetch<SessionInfo>("/api/session", {
          method: "POST",
          // 带上这条对话的模式：切换提供商 / 推理强度要重开进程，重开之后必须还是
          // 原来那一档（否则一次切档就把极简对话换成了标准，模型突然能调 MCP）。
          //
          // `mode` 参数只给「新对话页换档」用（那条空对话还没有转录，用户刚在胶囊上
          // 选了另一档，重开就该按新的来）。普通重启不传，沿用 `conv.mode`。
          //
          // `permission_mode` 只给空对话带（见上面 `draftPermission` 那段）：有记录的
          // 对话后端一律按记录起，带了也不会生效。
          body: JSON.stringify({
            cwd,
            resume: id,
            mode: mode ?? conv?.mode,
            ...(draftPermission ? { permission_mode: draftPermission } : {}),
          }),
        });
        await Promise.all([get().refreshSessions(), get().refreshConversations()]);
        get().connect(info.id);
        return true;
      } catch (e) {
        // 起不来就把界面从「正在启动」放下来，否则输入框会一直禁用、连接横幅一直转：
        // 那个状态只由新的 connect 收掉，而这次根本没连上。
        set((s) => ({
          error: errText(e),
          states: { ...s.states, [id]: "closed" },
          conns: { ...s.conns, [id]: { state: "closed" } },
        }));
        return false;
      }
    })();
    restartPromises.set(id, task);
    try {
      return await task;
    } finally {
      if (restartPromises.get(id) === task) restartPromises.delete(id);
    }
  },

  setActive: (id) => {
    set((s) => {
      if (!id || !s.doneIds[id]) return { activeId: id };
      const next = { ...s.doneIds };
      delete next[id];
      return { activeId: id, doneIds: next };
    });
    writeActiveId(id);
    // 两个标记互斥：站在一条真实对话上就不能再是「新对话页」。
    writeDraftNewChat(false);
    if (id) set({ newChatDraft: false });
  },

  /**
   * 用户当前正看着的那条对话，在**别处**（别的设备 / 别的标签页）被归档或删除了。
   *
   * 一收到列表就收口，不要等用户按了发送才发现「对话不存在」：
   *   - **归档**：和本机归档同一条落点——回草稿态新对话页（`openNewChatDraft`）。
   *     不替用户挑下一条：那一条是按最近活跃猜的，可能把他拉进一段陌生上下文里。
   *   - **删除**：同 `deleteConversation` 的落点——同工作区里最近的一条（不含归档），
   *     没有了就摆新对话页。
   *
   * 三件事一件都不能省：断开那条 WS（后端已经没有这个会话，它会 404 → 无脑重试）、
   * 清掉本机按 id 存的桶（消息流 / 审批 / 状态），以及**说一句话**——这条对话是
   * 用户正看着的东西，它无声消失比报错更让人以为是自己点错了。
   */
  handleActiveFate: (id, kind) => {
    // 只在用户还没切走时才动界面：列表刷新可能晚到（NAS 上一两秒很常见），
    // 那期间他可能已经点开别的对话了。
    if (get().activeId !== id) return;
    openSeq += 1; // 作废在途的 open，别让慢 `--resume` 把它又拉回来
    get().disconnect(id);
    set((s) => {
      const buckets = {
        items: { ...s.items },
        subagentItems: { ...s.subagentItems },
        subagentTokens: { ...s.subagentTokens },
        perms: { ...s.perms },
        attention: { ...s.attention },
        states: { ...s.states },
        inits: { ...s.inits },
        conns: { ...s.conns },
        usage: { ...s.usage },
        doneIds: { ...s.doneIds },
        modes: { ...s.modes },
        queued: { ...s.queued },
        liveTasks: { ...s.liveTasks },
        blocked: { ...s.blocked },
        historyPages: { ...s.historyPages },
      };
      purgeSession(buckets, id);
      return buckets;
    });
    // 在别处被**删除**：本机右栏那份标签（连同挂着的终端）也一起丢，与
    // `deleteConversation` 同一条落点。**归档不丢**：那条对话还能从历史记录页打开，
    // 它的标签该留着（归档只是不进侧栏列表，不代表用户不想再回来）。
    if (kind === "deleted") {
      dropRightTabsScope(id);
      dropTimelineEntry(id);
    }
    const locale = get().settings?.locale;
    if (kind === "archived") {
      get().openNewChatDraft();
      get().showToast(tr(locale, ARCHIVED_ELSEWHERE_ZH, ARCHIVED_ELSEWHERE_EN));
      return;
    }
    get().showToast(tr(locale, DELETED_ELSEWHERE_ZH, DELETED_ELSEWHERE_EN));
    const conv = get().conversations.find((c) => c.id === id);
    const root = conv ? workspaceFor(conv.cwd, get().workspaces) || conv.cwd : get().currentWorkspace;
    const next = get()
      .conversations.filter((c) => c.id !== id && !c.archived && belongs(c.cwd, root))
      .sort((a, b) => timeValue(conversationTime(b)) - timeValue(conversationTime(a)))[0];
    if (next) void get().openConversation(next.id);
    else get().openNewChatDraft();
  },

  /**
   * 回到「还没开始的新对话页」：`activeId` 置空 + 记住这个意图（刷新后还停在这儿）。
   *
   * 不要直接 `setActive(null)` 代替它：那样刷新一次就会被 `bootstrap` 的
   * 「打开最近一条」接走（见 `DRAFT_NEW_KEY` 的注释）。
   */
  openNewChatDraft: () => {
    // `newChatDraft` 是给侧栏看的（它据此插一条虚拟的「新对话」行）；localStorage 那份
    // 是给刷新之后看的。两者必须在同一处写，否则「刷新前有那行、刷新后没有」。
    //
    // `newChatPermission` 一起清掉：上一次在新对话页上临时选的权限档位不该跟到
    // 这张新的上来（它只属于那一次新建，与 `newChatMode` 同一条规矩）。
    set({ activeId: null, newChatDraft: true, newChatPermission: null, newChatMode: null });
    writeActiveId(null);
    writeDraftNewChat(true);
  },

  connect: (id) => {
    const existing = clients.get(id);
    if (existing) {
      // 只有彻底停掉（failed/closed）的旧客户端才替换；connecting/reconnecting/open
      // 都交给它自己（重连会恢复）。不替换 closed 的话显式 disconnect 后再 connect
      // 会被这里的早退挡住。
      if (existing.status !== "failed" && existing.status !== "closed") return;
      existing.close();
      clients.delete(id);
    }
    set((s) => ({ conns: { ...s.conns, [id]: { state: "connecting" } } }));
    const client = new ClaudeClient(id, token(), {
      onEvent: (ev) => get().applyEvent(id, ev),
      onStatus: (status, detail) => {
        set((s) => ({ conns: { ...s.conns, [id]: { state: status, ...detail } } }));
        if (status === "open") {
          // 重连后服务端可能已经重启并换了会话 id：核对一次。
          //
          // 断线期间漏掉的事件不在这里补：要等 session.snapshot 给出「会话对象身份 +
          // 当前序号」之后才知道能不能补（见 applyEvent 的 session.snapshot 分支）。
          // 提前按本地水位发 sync 会有两个问题：新页面第一次连上时水位是空的，
          // 补回来的事件会和刚回放的转录叠成两份。
          //
          // **核对走 `reconcileLive`**（以前是「刷新列表 → 不在就 `recoverSession`」）：
          // 那条路径在「会话还在、只是这一轮已经结束」时什么都不做，于是本地停在
          // `busy` 的那份状态没人收——锁屏期间在别的设备上跑完／被归档／被删除之后，
          // 计时器会一直走下去。现在它一次对齐整份会话列表，并把陈旧的 running 状态
          // 一起收口（见 `reconcileLiveStates`）。
          void reconcileLive(get);
        }
        // 断线重连本身不再「用尽即放弃」（`SESSION_RETRY` 是无限、退避顶到 10 秒），
        // 所以这里没有 `failed` 收事的分支。连不上也不该在这里重起进程——那只说明
        // 这条 WS 没握手成，进程还在不在由 `reconcileLive` 用 HTTP 回答。
        // 早先这里会 `--resume` 把进程拉起来，等于「看一眼旧对话就在后台 spawn 一个」。
      },
    });
    clients.set(id, client);
    client.connect();
  },

  disconnect: (id) => {
    clients.get(id)?.close();
    clients.delete(id);
  },

  // 返回「这条消息是否真的发出去了」：输入框据此决定要不要清空草稿。
  // 之前是 void，发送失败（WS 重连中）也照样清空，用户的提示词与附件就没了。
  sendPrompt: async (text, attachments = [], attachmentLabel = "附件：", opts) => {
    if (!text.trim() && attachments.length === 0) return false;
    // 这一档必须在**任何**落地之前读出来：落地结束时会把 `newChatMode` 清回 null
    // （临时选择只属于一次新建），之后再读就只剩本机偏好了。
    const want = resolveNewChatMode();
    // 刚点「新对话」时 active 还没切过去：等创建完成，避免把消息发给上一个对话。
    if (createTask) {
      const created = await createTask.catch(() => null);
      if (!created) return false;
    }
    let id = get().activeId;
    if (!id) {
      /**
       * 站在「新对话页」上发首条消息 = **现在才落地**（spawn + 生成 id）。
       *
       * `materializeNewChat` 而不是 `createSession`：后者只负责把界面摆到草稿态
       * （不 spawn）。也不能走 `ensureSession()`——它的第一步是「打开该目录最近一条
       * 对话」，于是归档后输入的第一句话会被静默投进旧对话（曾经的 bug）。
       */
      id = await get().materializeNewChat();
    }
    if (!id) return false;
    /**
     * 兜底：把这一档落到进程上。
     *
     * 两条路分开：
     *   - **没有存活进程**（常态：打开一条已停止的对话只回放了历史）：不需要重开，
     *     直接把这一档交给 `startSession` 带下去——它就是「起进程」的那一刻。
     *   - **有存活进程**（遗留空壳：旧版本点「+」时就 spawn 了）：进程按当时偏好起，
     *     用户在胶囊上改档之后它的 `--bare` 与界面不符，只能按同一 id 重开一次。
     *     判据与主路径同一套（`isNewChat` + 进程报的模式）：已经有内容的对话模式早已
     *     定死，那时悄悄换掉它等于把用户正在跑的对话改了形态。
     */
    const conv = get().conversations.find((c) => c.id === id);
    const blank = isNewChat(conv, contentItemCount(get().items[id]));
    // 空对话要用哪一档起：新对话页上选的那一档（`want`），否则沿用记录里的。
    let startMode: SessionMode | undefined;
    // 权限档位必须在下面清空 `newChatPermission` 之前拿出来：遗留空壳（有 id、
    // 没进程）走的是 `startSession`，清完再读就只剩空串、进程按默认档起。
    let startPermission: string | undefined;
    if (blank) {
      startPermission = get().newChatPermission || undefined;
      const running = get().sessions.some((s) => s.id === id);
      const reported = normalizeSessionMode(conv?.mode ?? get().sessions.find((s) => s.id === id)?.mode);
      if (reported !== want) {
        if (running) {
          await applyBlankChatMode(get);
          // 还是没换过来（重开失败 / 版本不支持 `--bare`）：别把消息喂进那条档位
          // 不对的进程——界面上写着极简，模型却拿着 MCP 与全量工具。原因已经由
          // `applyBlankChatMode` 放进 error 了。
          const now = get().conversations.find((c) => c.id === id);
          if (normalizeSessionMode(now?.mode ?? get().sessions.find((s) => s.id === id)?.mode) !== want) {
            return false;
          }
        } else {
          // 没有进程可重开：这一档等会儿起进程时带下去。
          startMode = want;
        }
      }
      // 这一档（连同权限档位）只属于刚刚那次新建：用完清回 null，下一张新对话页
      // 才会回到设置里那份默认（与 `createSession` 的 finally 同一条规矩）。
      //
      // **权限档位也要清**：它由 `startSession` 当作 `permission_mode` 带给后端
      // （`setPermissionMode` 在空对话上只写这一格），留着的话用户下一次在这条
      // 已落地的对话上再切档，会有一条过期的草稿值被顺手带上。
      set({ newChatMode: null, newChatPermission: null });
    }
    if (!clients.get(id)) {
      /**
       * **进程还没起**（打开一条已停止的对话 = 只回放了历史，见 `openConversation`）：
       * 发送这一刻才 spawn。
       *
       * 走 `startSession` 而不是 `openConversation(id, true)`：后者现在是「回放历史」，
       * 里面不再有 `POST /api/session`（那是「看一眼旧对话就 spawn 一个进程」的来源）。
       */
      const ok = await get().startSession(id, startMode, startPermission);
      if (!ok) return false;
    }
    if (!clients.get(id)?.ready) {
      // 刚 resume / 新建的会话，HTTP 已经返回但 WS 还在握手；等它真正 open 再发。
      let ok = await waitForOpen(id);
      if (!ok && clients.get(id)) {
        // 可能是一条残留连接（后端进程早已回收/重启，WS 一直 404 无限重连）：
        // 核对一次后端；确认进程没了就清掉旧连接、按同一 id 重新拉起再等握手。
        await reconcileLive(get);
        if (!clients.get(id)) {
          const started = await get().startSession(id, startMode, startPermission);
          if (!started) return false;
          ok = await waitForOpen(id);
        }
      }
      if (!ok) {
        set({ error: "连接尚未就绪，请再发送一次重试" });
        return false;
      }
    }
    const client = clients.get(id);
    const frame = {
      kind: "prompt" as const,
      text,
      attachments: attachments.length > 0 ? attachments : undefined,
      priority: opts?.priority,
    };
    if (!client?.send(frame)) {
      set({ error: "发送失败：连接已断开" });
      return false;
    }
    // 图片进气泡本体（可点开预览），其余附件仍以「附件：名字」的正文出现。
    const bubble = userBubblePayload(text, attachments, attachmentLabel);
    const now = new Date().toISOString();
    // `priority=now` 是插话：它并入当前回合，**不切轮**（切了会把这一轮的思考与工具
    // 劈成两半，前半截被当成「已完成」收起来）。
    const interjected = opts?.priority === "now";
    notePrompt(id);
    // 乐观更新**只推进 `last_message_at`**（侧栏显示与排序用的那条时间轴）：
    // 用户刚发了一句话，这条对话确实是最新的。`last_active`（打开时间）不动——
    // 它不是「这一行显示什么时间」的依据，改它反而会让打开的旧对话跳字。
    // 后端随后会用 `NoteMessage` 记下真正的时间，600ms 后那次刷新会覆盖这里的值。
    set((s) => ({
      items: { ...s.items, [id!]: appendUser(s.items[id!] ?? [], bubble.text, bubble.images, interjected) },
      // 发送成功就立刻乐观标 busy：后端要等 prompt 帧到达、拍完轮初基线、写进 stdin
      // 才推 `session.state=busy`，那之前 `states[id]` 还停在 ready。这一小段里
      // 新插入的用户消息会让 `turnSpans` 把新一轮误判成「已结束」，轮末改动卡的
      // `useGitTurnChanges` 会立刻去问 `/api/session/turn-changes`——后端若在那一
      // 下把轮初（空）的结果算出来冻结，整轮结束后的卡片就会拿着空结果把本轮改动
      // 全部丢掉（「已编辑」闪现一下之后自动隐藏）。真正的状态仍以 CLI 的
      // `session.state` 为准（写失败时后端会推回原状态）。
      states: { ...s.states, [id!]: "busy" },
      conversations: s.conversations.map((c) => (c.id === id ? { ...c, last_message_at: now } : c)),
    }));
    window.setTimeout(() => void get().refreshConversations(), 600);
    return true;
  },

  enqueuePrompt: (text, attachments = [], attachmentLabel = "附件：") => {
    const id = get().activeId;
    if (!id) return false;
    const next = pushQueued(get().queued[id] ?? [], text, attachments, attachmentLabel);
    if (!next) {
      set({ error: `待发送最多 ${MAX_QUEUED} 条，先发掉或删掉一条` });
      return false;
    }
    set((s) => ({ queued: { ...s.queued, [id]: next } }));
    // 空闲时 Enter 本来就是「发送」：入队后立刻发队首，语义与原来一致。
    // 回合进行中 flushQueued 会自己按掉，留给回合结束事件触发。
    if ((get().states[id] ?? "") !== "busy") void get().flushQueued(id);
    return true;
  },

  dropQueued: (qid) => {
    const id = get().activeId;
    if (!id) return;
    set((s) => ({ queued: { ...s.queued, [id]: removePrompt(s.queued[id] ?? [], qid) } }));
  },

  editQueued: (qid, text, attachments) => {
    const id = get().activeId;
    if (!id) return;
    set((s) => ({ queued: { ...s.queued, [id]: updatePrompt(s.queued[id] ?? [], qid, text, attachments) } }));
  },

  setEditingQueued: (qid) => {
    editingQueuedId = qid;
    if (qid) {
      // 记下「这次编辑是在哪条会话上开始的」：结束编辑时用户可能已经切到别的对话了。
      editingSessionId = get().activeId;
      return;
    }
    // 编辑结束：把刚才因为编辑而跳过的那一次自动发送补上。
    //
    // **必须补在开始编辑的那条会话上，不是此刻的 activeId**：切对话时 Composer 的
    // 清理 effect 会在**新**对话上调用一次 `onEditingQueued(null)`，用 activeId 的话
    // `flushPending.delete(新会话)` 删了个空，老会话那条永远留着——那一轮结束之后
    // 队首再也不会自动发出去，用户只能手动点箭头。
    const sid = editingSessionId ?? get().activeId;
    editingSessionId = null;
    if (sid && flushPending.delete(sid)) void get().flushQueued(sid);
  },

  steerQueued: async (qid) => {
    const id = get().activeId;
    if (!id) return false;
    const item = (get().queued[id] ?? []).find((q) => q.id === qid);
    if (!item) return false;
    // 先摘出队列再发：发送期间又点一次「立即插话」不该把同一条发两遍。
    set((s) => ({ queued: { ...s.queued, [id]: removePrompt(s.queued[id] ?? [], qid) } }));
    /**
     * priority=now 只在这一轮确实在跑时才是「插话」。
     *
     * 空闲时同一个箭头按钮的文案是「发送这条 / Send this now」（Composer 按 busy 切换），
     * 那是「中断之后逐条把队列发出去」的正常路径——它开的是**新的一轮**。
     * 无条件标 now 的话，sendPrompt 会给这条消息打上 `interjected: true`，
     * 结果两轮被压成一整轮（`turnsOf` / `turnSpans` 各少一格、ChatPane 的「N 轮」少一格、
     * 计时行取到上一轮的提问时间），而「仅最终回答」那一档会按合并后的轮切，
     * 把上一轮真正的结论藏掉。这不是启发式误判，是必然发生的逻辑错误。
     */
    const busy = (get().states[id] ?? "") === "busy" || (get().states[id] ?? "") === "starting";
    const ok = await get().sendPrompt(item.text, item.attachments, item.label, busy ? { priority: "now" } : undefined);
    if (!ok) set((s) => ({ queued: { ...s.queued, [id]: [item, ...(s.queued[id] ?? [])] } }));
    return ok;
  },

  flushQueued: async (sid) => {
    if (!sid || flushing.has(sid)) return false;
    // 队列跟着对话走：用户切到别的对话时不替他发，切回来再说（面板上仍然可以手动发）。
    if (get().activeId !== sid) return false;
    const state = get().states[sid] ?? "";
    if (state === "busy" || state === "starting") return false;
    const head = headPrompt(get().queued[sid] ?? []);
    if (!head) return false;
    // 队首正在被编辑：先按住，等编辑结束再发，别把改到一半的旧文本发出去。
    if (head.id === editingQueuedId) {
      flushPending.add(sid);
      return false;
    }
    flushing.add(sid);
    set((s) => ({ queued: { ...s.queued, [sid]: removePrompt(s.queued[sid] ?? [], head.id) } }));
    try {
      const ok = await get().sendPrompt(head.text, head.attachments, head.label);
      // 发失败（连接断开等）：放回队首，消息不能凭空消失。
      if (!ok) set((s) => ({ queued: { ...s.queued, [sid]: [head, ...(s.queued[sid] ?? [])] } }));
      return ok;
    } finally {
      flushing.delete(sid);
    }
  },

  interrupt: () => {
    const id = get().activeId;
    if (!id) return;
    clients.get(id)?.send({ kind: "interrupt" });
    // 中断之后这轮的审批请求就作废了：不清掉的话卡片会一直挂在输入框上方，
    // 点「允许」只会把一条 request_id 早已失效的 control_response 写进 CLI。
    dropAskDrafts(get().perms[id]);
    set((s) => ({ perms: { ...s.perms, [id]: [] } }));
  },

  setPermissionMode: (mode) => {
    if (!mode) return;
    const id = get().activeId;
    const client = id ? clients.get(id) : undefined;
    /**
     * **空对话（草稿态新对话页 / 还没落元数据的空壳）另走一条路**：用户这次选择
     * 只作用于**这一次新建**，记在 `newChatPermission`。
     *
     * 为什么不写设置：`settings.permission_mode` / `permission_mode_no_sandbox` 是
     * 「新建对话时默认用哪一档」，只有设置页「默认权限」那一行能动它。这里曾经在
     * 没有活进程时顺手 `saveSettings`，于是用户在某条对话里（或新对话页上）切一次档，
     * 以后所有新建对话的默认值都跟着变了——用户报的正是这个。
     *
     * 为什么不 PATCH 记录：空对话按约定不落元数据（AGENTS 4.4），PATCH 会回 404。
     * 这一档由 `materializeNewChat` / `startSession` / `restartSession` 在起进程时
     * 作为 `permission_mode` 带给后端（后端只在没有记录时采用）。
     *
     * 判据用 `isNewChat`（与居中布局、侧栏 blank 行、空壳复用同一套）：空壳在列表里
     * 是有 id 的，光看「有没有 id / 有没有记录」会把它们当成已有对话。
     */
    const blank = isNewChat(
      id ? get().conversations.find((c) => c.id === id) ?? null : null,
      id ? contentItemCount(get().items[id]) : 0,
    );
    if (blank) {
      // 空壳可能已经有活进程（首屏 / 旧版本建出来的），那条控制请求照发——它让这一轮
      // 的工具判定立刻对，而 `newChatPermission` 负责「进程被重开之后还是这一档」。
      //
      // **即使没有活进程也要同步 modes / conversations**：遗留空壳（列表里有 id、
      // 但没有 WS 连接）的权限菜单读的是 `modes[id]` 与记录里的 permission_mode，
      // 只写 newChatPermission 的话界面不显示、发送时又被清掉。
      set((s) => ({
        newChatPermission: mode,
        ...(id
          ? {
              modes: { ...s.modes, [id]: mode },
              conversations: s.conversations.map((c) => (c.id === id ? { ...c, permission_mode: mode } : c)),
            }
          : {}),
      }));
      if (id && client) {
        client.send({ kind: "permission_mode", mode });
      }
      return;
    }
    if (id && client) {
      // 先乐观更新：控制请求的回包在几百毫秒内就到，CLI 的 system/status 会再校正一次。
      //
      // **同时改 conversations 里这条的 permission_mode**：界面「当前选中哪一档」
      // 读的是它（见 ChatPane），只改 `modes` 的话下一次重连 / 刷新页面又会退回旧值。
      // 后端在 `set_permission_mode` 成功之后也会落盘（ws.go 的 permission_mode 分支），
      // 这里只是把界面提前对齐，省掉一次「点了没反应」。
      set((s) => ({
        modes: { ...s.modes, [id]: mode },
        conversations: s.conversations.map((c) => (c.id === id ? { ...c, permission_mode: mode } : c)),
      }));
      client.send({ kind: "permission_mode", mode });
      return;
    }
    /**
     * 已有对话但进程没在跑：没有 control_request 可发，档位只能落进**这条对话**的
     * 记录，下一次拉起进程时按它起。
     *
     * **只写对话记录，不写设置**：两份默认各存各的（`permission_mode` /
     * `permission_mode_no_sandbox`），要改默认值请去设置页。
     */
    if (id) {
      set((s) => ({
        modes: { ...s.modes, [id]: mode },
        conversations: s.conversations.map((c) => (c.id === id ? { ...c, permission_mode: mode } : c)),
      }));
      if (get().conversations.some((c) => c.id === id)) {
        void apiFetch("/api/conversations", {
          method: "PATCH",
          body: JSON.stringify({ id, permission_mode: mode }),
        }).catch((e) => set({ error: errText(e) }));
      }
    }
  },

  switchPermissionModeAndRestart: async (mode) => {
    if (!mode) return;
    // 1) 先落到当前这条对话：切档本身要发给 CLI（它决定 Write/Edit 怎么判）。
    get().setPermissionMode(mode);
    const id = get().activeId;
    if (!id) return;
    // 2) **等档位真的写进 conversations.json 再重开**。
    //
    // 后端 `handleCreateSession` 的顺序是「记录优先于请求里带的值」（那是那条对话
    // 的用户选择，不能被一次带默认值的 resume 盖掉），而 `set_permission_mode`
    // 的落盘在 WS 的另一条 goroutine 里、要等 CLI 回包（最长 ModeTimeout = 10s）。
    // 所以「发完切档命令 → 睡 150ms → DELETE/POST」是一场竞速：记录还没写完时
    // 重开拿到的是**旧档位**，重启出来一个沙箱配置不对的进程，而界面写着新档位。
    // 这里直接 PATCH 一次并等回包，顺序就确定了；WS 那条落盘留着做幂等兜底
    // （它同时也覆盖「运行中切档但不重启」的路径）。
    //
    // **空对话（草稿态 / 还没落元数据）没有记录可 PATCH**：按约定空对话不落元数据
    // （AGENTS 4.4），PATCH 会回 404。那一档走 `newChatPermission`，由
    // `restartSession` 在起进程时作为 `permission_mode` 带给后端——它自己也只在
    // 没有记录时才采用请求里那份。
    const blank = isNewChat(
      get().conversations.find((c) => c.id === id) ?? null,
      contentItemCount(get().items[id]),
    );
    if (!blank && get().conversations.some((c) => c.id === id)) {
      try {
        await apiFetch("/api/conversations", {
          method: "PATCH",
          body: JSON.stringify({ id, permission_mode: mode }),
        });
      } catch (e) {
        // 写不进记录就别重开了：重开出来一定是旧档位，那比不重开更糟
        // （界面已经显示新档位，而进程按旧的跑）。
        set({ error: errText(e) });
        return;
      }
    }
    // 3) 重开**当前这条**会话，让沙箱配置按新档位重新推导。
    //
    // 只动当前这条：档位是逐对话的（`conversations.json` 的 permission_mode），
    // 用户在 A 里切档不该把 B 里正在跑的一轮打断。别的对话下次被拉起时
    // 按它自己记录的档位起，本来就各是各的。
    //
    // **没有存活进程就不重开**：沙箱配置是进程启动参数，没有进程就没有要改的东西；
    // 档位已经落进记录，下次 `startSession` 起进程时自然按它来。反过来做的话，
    // 「在一条已停止的对话上切档」会凭空 spawn 一个进程——与「只在发消息时起进程」
    // 的约定冲突。
    if (!get().sessions.some((s) => s.id === id)) return;
    await get().restartSession(id);
  },

  showSubagent: (agentId, label) => {
    if (!agentId) return;
    // 序号走模块级计数器：请求被消费后 subagentView 会置空，从 0 重新数的话
    // 同一个子代理点第二次会拿到和上次相同的 nonce，被右侧栏当成重复请求丢掉。
    subagentViewSeq += 1;
    set({ subagentView: { agentId, label: label || "subagent", nonce: subagentViewSeq } });
  },

  clearSubagentView: () => set({ subagentView: null }),

  stopTask: async (taskId) => {
    const id = get().activeId;
    if (!id || !taskId) return;
    try {
      await apiFetch("/api/session/task", {
        method: "POST",
        body: JSON.stringify({ id, action: "stop", task_id: taskId }),
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : "停止任务失败" });
    }
  },

  replyPermission: (req, allow, updatedInput, updatedPermissions, message) => {
    const id = get().activeId;
    if (!id) return;
    const sent = clients.get(id)?.send({
      kind: "permission",
      request_id: req.request_id,
      allow,
      updated_input: updatedInput,
      updated_permissions: updatedPermissions,
      message,
    });
    if (!sent) {
      // 连接已经断了（重连中 / 重连用尽）：帧根本没发出去。保留卡片，否则用户以为批准了，
      // 而 CLI 仍挂在 can_use_tool 上，界面上再也点不到。
      set({ error: "连接已断开，重连之后再批准一次" });
      return;
    }
    clearAskProgress(req.request_id);
    set((s) => ({
      perms: { ...s.perms, [id]: (s.perms[id] ?? []).filter((p) => p.request_id !== req.request_id) },
    }));
  },

  applyEvent: (sid, ev) => {
    // 对齐窗口里到达的实时事件先压着：它可能比正在补发的那一段还晚，先落地就会
    // 让消息流顺序颠倒（result 抢在它对应的正文前面）。补发帧到达后一并按序号应用。
    // 补发帧 / resync 自己不受这条限制（它们是这个窗口的收尾者）。
    // 重读转录（`historyRefresh`）走的是同一套：读盘期间到达的实时帧要先和转录
    // 合并成一份，不能抢在转录前面各自落地。
    const closing = ev.kind === "session.replay" || ev.kind === "session.resync";
    if (sid && !closing && typeof ev.seq === "number" && (awaitingReplay.has(sid) || historyRefresh.has(sid))) {
      const buffered = pendingLive.get(sid) ?? [];
      buffered.push(ev);
      pendingLive.set(sid, buffered);
      return;
    }
    /**
     * **流式增量按帧合并**（见 `streamQueue` 上的注释）。
     *
     * 队列里攒着增量时，先把它应用掉再处理这一帧——顺序必须与产生顺序一致，
     * 否则 `applyAssistant` 重建气泡时会把还没落地的增量补到错的位置。
     *
     * 进队列的帧**不在这里登记水位**：`markApplied` 与 `eventSeq` 都推迟到真正
     * 应用时逐条做（在 `flushStreamQueue` 里），否则这一帧等于被标成「已处理」
     * 却还没落到消息流上，补发帧一到就被当成重复丢掉。
     *
     * 也要跳过去重判定：同一个 seq 可能在补发帧里也出现过，那时它已经在
     * `appliedSeq` 里了，`markApplied` 会返回 false——而这里要的是「先入队」，
     * 去重交给 flush 那一刻。
     */
    if (sid && !flushingStream && isStreamDelta(ev)) {
      const queued = streamQueue.get(sid) ?? [];
      if (queued.length >= STREAM_BATCH_MAX) {
        flushStreamQueue(sid);
        queued.length = 0;
      }
      queued.push(ev);
      streamQueue.set(sid, queued);
      scheduleStreamFlush(sid);
      return;
    }
    // 非增量帧：先把攒着的增量落地，再同步处理这一帧。
    if (sid) flushStreamQueue(sid);
    // 序号是**会话内**单调的：先记水位（下次重连补这之后的部分），再按序号去重
    // （同一条事件可能既在补发帧里、又在实时广播里）。网关自己发的事件
    // （pong / 本地回错）没有 seq，直接放行。
    if (sid && typeof ev.seq === "number") {
      if (!markApplied(sid, ev.seq)) return;
      const prev = eventSeq.get(sid) ?? 0;
      if (ev.seq > prev) eventSeq.set(sid, ev.seq);
    }
    // 任何一条会话帧都算「上游出声了」：正文 / 思考 / 工具 / 结果 / 审批 / 状态流转
    // 都说明这条链路是活的。放在去重之后、switch 之前，是因为下面每个分支都会
    // `return`，而这一条对所有分支都成立。
    // 后端已经把 `keep_alive` 单独丢掉了（AGENTS 4.2.3），到这里就说明确实有内容。
    if (sid) noteFrame(sid);
    switch (ev.kind) {
      case "claude.update": {
        // 系统通道推来的「有新版」信号。推送只带版本号，完整状态照旧走
        // /api/claude/status（已安装列表、生效版本、安装进度都在那里），
        // 免得两处各维护一份解析。
        void get().loadClaudeStatus();
        return;
      }
      case "conversations.changed": {
        // 定时任务在后台新建/改动了对话：拉一次列表，别让侧栏停在旧状态。
        //
        // **顺手核对一次会话列表**：这条推送同样会由「别的设备归档 / 删除 / 跑完一轮」
        // 触发，而那些动作往往伴随进程结束。只刷对话列表的话，本机 `states[sid]` 会
        // 一直停在 `busy`——计时器照走、输入框不可用（用户报的就是这个）。两条请求
        // 都是轻量的 GET，`reconcileLive` 内部也有并发闸门。
        void get().refreshConversations();
        void reconcileLive(get);
        return;
      }
      case "settings.changed": {
        // 别的设备（或本机另一条通道，如内置搜索的保存）改了设置：重拉一份。
        //
        // 以前设置只在 `bootstrap` 里拉一次，本设备保存靠 `PUT` 的回包写回——于是
        // 「A 设备加了提供商」在 B 设备上永远看不见（模型页停在旧列表，对话区的
        // 模型下拉也没有新模型），只能整页刷新。与 `conversations.changed` 同一条
        // 理由：别的设备发生了什么，必须由后端说一声。
        void get().loadSettings();
        return;
      }
      case "schedules.changed": {
        // 自动化任务列表变了（别的设备增删改 / 到点投递记账 / 模型通过 mcp-ccweb
        // 建了任务）：重拉一次。不接的话那一页只在打开时拉一次，之后永远停在旧数据上
        // （用户报的「另一台设备改了任务这边不刷新」）。
        //
        // 走 store 自身的动作而不是在 SchedulePage 里接：这一页可能根本没打开，
        // 而下次打开时 `load()` 会再拉一次；开着的时候收到就刷新。
        void useScheduleStore.getState().load();
        return;
      }
      case "conversation.title": {
        // 后端自动标题只改一行。与 `conversations.changed` 分开：every-prompt
        // 下标题可能频繁变化，让所有连接重扫全部转录太贵（见坑库 schedule-titles）。
        const data = ev.data as { id?: string; title?: string } | undefined;
        const id = data?.id?.trim();
        const title = data?.title?.trim();
        if (!id || !title) return;
        noteConversationPatch(id, { title });
        set((s) => ({
          conversations: s.conversations.map((c) => (c.id === id ? { ...c, title } : c)),
        }));
        return;
      }
      case "conversation.mode": {
        // 后端把 CLI 报上来的权限模式并进了对话记录。与 `conversations.changed`
        // 分开：模式可能在模型自己 EnterPlanMode / ExitPlanMode 时变化，让所有连接
        // 重扫全部转录太贵（同 `conversation.title` 那条的理由）。
        //
        // 只改记录那一份；「当前显示的档位」仍以 `modes`（会话 topic 的
        // `session.state`）为准——两条路都能到，但这条让**没打开该对话**的标签页
        // 也不会停在旧档位。
        const data = ev.data as { id?: string; permission_mode?: string } | undefined;
        const id = data?.id?.trim();
        const mode = data?.permission_mode?.trim();
        if (!id || !mode) return;
        set((s) => ({
          conversations: s.conversations.map((c) => (c.id === id ? { ...c, permission_mode: mode } : c)),
        }));
        return;
      }
      case "conversation.activity": {
        // 别的设备 / IM 机器人 / 定时任务往这条已有对话里发了消息：只改
        // `last_message_at`（侧栏显示与排序那条时间轴），不重扫转录。收到之后分组
        // 重算，原来折叠在「展开其余 N 个会话」里的那条会立刻出现在组首 / 顶部。
        //
        // 只前进不后退：本机刚发过消息时已有乐观时间，迟到的旧事件不能把它盖回去；
        // 与后端 `NoteMessage` 同一口径。同时记进在途补丁——列表快照是请求发出那一刻
        // 算的，回来时不能把刚推进的时间盖回旧值。
        const data = ev.data as { id?: string; last_message_at?: string } | undefined;
        const id = data?.id?.trim();
        const at = data?.last_message_at?.trim();
        if (!id || !at) return;
        const cur = get().conversations.find((c) => c.id === id);
        if (cur && timeValue(at) <= timeValue(cur.last_message_at)) return;
        noteConversationPatch(id, { last_message_at: at });
        set((s) => ({
          conversations: s.conversations.map((c) => (c.id === id ? { ...c, last_message_at: at } : c)),
        }));
        return;
      }
      case "git.changed": {
        // 后端盯着的仓库变了（agent 改了源码、终端里 commit/pull 都在内）。
        // 状态/分支/历史由右侧栏 store 自己刷新，这里只转达 cwd 供它比对。
        const data = ev.data as { cwd?: string } | undefined;
        notifyGitChanged(data?.cwd ?? "");
        return;
      }
      case "session.snapshot": {
        const data = ev.data as
          | {
              init?: InitPayload;
              info?: { state?: string; mode?: string };
              permissions?: PermissionPayload[];
              tasks?: LiveTask[];
              // 「CLI 在自己进程里干活」的状态（压缩中 / hook 在跑）。压缩途中刷新页面
              // 拿不到那条 `status: compacting`（只发一次、不进转录），靠它补上。
              // hook 的每一项是 `{id, name}`：id 只用来配对结束，显示的是 name。
              busy?: { compacting?: boolean; hooks?: { id?: string; name?: string }[] };
              seq?: number;
              epoch?: string;
              prompt_echoes?: WirePromptEcho[];
              // host 结算后的用量投影（上下文占用 / 会话累计 / decode 速度）。
              usage?: UsageSnapshot;
            }
          | undefined;
        // 快照是**这一刻**的权威状态，与上面那张后台任务表同一条规矩：`busy` 缺席
        // 也按「没有本地活」处理——本地那份是过程态（压缩中的心跳、hook 的起止），
        // 跨连接之后本来就该以后端为准，留着旧值只会让「正在压缩」永远挂着。
        setLocalWork(sid, {
          compacting: data?.busy?.compacting === true,
          // 快照里没有这个数（后端不记它，它只是「摘要正在写」的进度提示），
          // 刷新之后从 0 重新开始，下一次 `status: compacting` 会补上真实的数。
          compactChars: 0,
          hooks: Array.isArray(data?.busy?.hooks)
            ? data!.busy!.hooks!
                .filter((h) => h && typeof h.id === "string" && h.id !== "")
                .map((h) => ({ id: h.id!, name: typeof h.name === "string" && h.name !== "" ? h.name : h.id! }))
            : [],
        });
        if (data?.init) set((s) => ({ inits: { ...s.inits, [sid]: data.init! } }));
        if (data?.usage) {
          const incoming = data.usage;
          set((s) => ({
            usage: { ...s.usage, [sid]: newerUsage(s.usage[sid], incoming)! },
            conversations: s.conversations.map((c) =>
              c.id === sid ? { ...c, usage: newerUsage(c.usage, incoming) } : c,
            ),
          }));
        }
        // info.mode 是会话**此刻**的模式（后端记录 CLI 最近一次上报的值）；
        // init 里那份只是启动时的快照，重连后不能拿它顶替。
        //
        // **要折回组合档位**：CLI 只会报它认识的原生值（`dontAsk`），而那一档不在
        // 沙箱那套集合里——直接写进 modes，下拉就是个列表里没有的 value。
        // 后端 `session.resolveReportedMode` 已经折过一道，这里兜的是「刷新页面后
        // 只拿到 init」的情况（那时 modes 是空的，init 是唯一来源）。
        const reported = data?.info?.mode || data?.init?.current_permission_mode;
        if (reported) {
          // 「界面上选的那一档」取**这条对话的**记录，不是全局默认（见 ChatPane 里那段）。
          // 没有记录（草稿态空壳）才回落到设置里**当前开关对应那一份**默认：
          // 沙箱关着时 `permission_mode` 里躺着的可能是组合档，拿它折不出来。
          const wanted =
            get().conversations.find((c) => c.id === sid)?.permission_mode ??
            defaultPermissionModeFor(get().settings);
          const mode = foldReportedMode(reported, wanted);
          // 只在真的变了时写：这个分支在每次重连都会跑，无条件 set 会触发无谓渲染。
          if (get().modes[sid] !== mode) set((s) => ({ modes: { ...s.modes, [sid]: mode } }));
        }
        // 后端会把「还没决定」的审批一起发过来：重连/刷新后必须能继续点，
        // 否则 CLI 一直挂着等回包，而界面上找不到入口。
        if (data?.permissions) {
          const pending = data.permissions.filter((p) => p?.request_id);
          set((s) => ({ perms: { ...s.perms, [sid]: pending } }));
        }
        // 还没结束的后台任务：补 task_id（只在实时 task_started 里出现，转录回放没有）。
        // 空数组也要覆盖——那条路径代表「确实一个都没在跑」，留着旧值会让中止入口
        // 指向早就不存在的任务。
        //
        // **顺手把后台活计数对齐到列表那一行**：侧栏判断「还要不要转圈」读的是
        // `conversations[].agents/jobs`（见 `conversationStatus`），而那是列表接口算的
        // 快照。刚打开/刚重连时它可能还是旧的（子代理刚起来、那条推送还没到），
        // 快照这里正好是最新的一份。口径与后端 `session.ActivityCounts` 一致：
        // `local_agent` 是子代理、其余是后台活、`ambient` 不算。
        const tasks = data?.tasks ?? [];
        let agents = 0;
        let jobs = 0;
        for (const t of tasks) {
          if (t.ambient) continue;
          if (t.task_type === "local_agent") agents += 1;
          else jobs += 1;
        }
        set((s) => ({
          liveTasks: { ...s.liveTasks, [sid]: tasks },
          conversations: s.conversations.map((c) => (c.id === sid ? { ...c, agents, jobs } : c)),
        }));
        if (data?.info?.state) {
          const state = data.info.state;
          set((s) => ({
            states: { ...s.states, [sid]: state },
            conversations: s.conversations.map((c) => (c.id === sid ? { ...c, live: true, state } : c)),
          }));
        }
        // 广播可能早于订阅建立（进程刚被拉起时前端才连 WS）：后端把最近几条
        // prompt.echo 随快照带上，这里补出用户气泡（按 uuid 去重，见 appendSnapshotEchoes）。
        const echoes = Array.isArray(data?.prompt_echoes) ? data!.prompt_echoes! : [];
        if (echoes.length > 0) {
          const label = get().settings?.locale === "en" ? "File: " : "附件：";
          set((s) => {
            const cur = s.items[sid] ?? [];
            const next = appendSnapshotEchoes(cur, echoes, label);
            return next === cur ? {} : { items: { ...s.items, [sid]: next } };
          });
        }
        syncMissedEvents(sid, data?.epoch, data?.seq, data?.info?.state === "busy");
        return;
      }
      case "session.replay": {
        // 断线期间漏掉的事件：按原顺序逐条喂回同一条 apply 路径（补发的那几条里可能
        // 就有本轮结束的 result，它的 duration/usage 只能从这条路径落到 items 上）。
        // 逐条的 seq 去重在 applyEvent 头部，与这段时间里已经抢到的实时广播重叠时跳过。
        //
        // **补发帧迟到时不能直接追加**：1 秒兜底（syncMissedEvents 的 syncTimers）会
        // 先放行窗口里压着的实时事件，它们已经落到 items 尾部；这时补发帧带着更早的
        // 序号到来，逐条 apply 会把开场白插到结论**后面**——`items` 按到达顺序排，
        // 不是按 seq。`turnSpans` / `replyDividerIds` / 「仅最终回答」全按列表顺序算，
        // 顺序一乱后面全乱。
        //
        // 所以补发段之前先看它的起点是否已经落地：起点比分发水位还小，说明这段
        // 内容早已被兜底路径放过（或者本来就重叠），整帧跳过；否则按原顺序应用。
        endSyncWindow(sid);
        const data = ev.data as { events?: { kind?: string; seq?: number; data?: unknown }[] } | undefined;
        const replayed = data?.events ?? [];
        // **补发段整体已经被越过** = 这帧迟到了：1 秒兜底把窗口里压着的更高序号
        // 实时事件先放行了（它们落在 items 尾部），这时再把更早的这几条追加进去
        // 就是乱序——`items` 按到达顺序排，不按 seq。
        //
        // **只在这个窗口是被兜底冲掉的时候才怀疑顺序**。正常补发（窗口还在、补发准时）
        // 一律照常应用——那条路径的顺序本来就是对的。
        //
        // 兜底把压着的实时事件先放行了，它们可能比补发段更晚；这时迟到的补发帧
        // 再逐条追加，会把开场白塞到结论后面。判据：整段补发都在已落地水位之下
        // （`high <= ahead`，正常补发必然含高于水位的序号），且水位非零。
        //
        // 顺序一旦乱了，`turnSpans` / `replyDividerIds` / 「仅最终回答」全都跟着错，
        // 唯一的自愈办法是整份重放转录。
        const ahead = eventSeq.get(sid) ?? 0;
        const high = replayed.reduce<number>((max, e) => {
          const n = typeof e?.seq === "number" ? e.seq : -Infinity;
          return n > max ? n : max;
        }, -Infinity);
        if (windowTimedOut.has(sid) && Number.isFinite(high) && ahead > 0 && high < ahead) {
          windowTimedOut.delete(sid);
          void replayTranscript(sid, get);
          return;
        }
        windowTimedOut.delete(sid);
        for (const e of replayed) {
          if (!e?.kind) continue;
          get().applyEvent(sid, { kind: e.kind, data: e.data, seq: e.seq });
        }
        // 补发段之后的实时事件（窗口期间压住的那些）再接上。
        flushLive(sid);
        return;
      }
      case "session.resync": {
        // 补不齐了（缓冲淘汰 / 进程重开过）：本地那份消息流中间有缺口，只能整份重放
        // 转录。水位对齐到后端当前序号——不对齐的话下次重连还拿同一个过时的 since
        // 去问，又被判为补不齐，来回 resync。
        //
        // `epoch` 变了（后端换过会话对象）时去重集合也要清：新进程的序号从 1 重新
        // 开始，旧集合里的 1..N 会把它们全判成重复。缓冲里压着的实时事件同属旧序号
        // 空间，一并丢掉——它们要么会从转录里回来，要么本来就对不上。
        endSyncWindow(sid);
        historyRefresh.delete(sid);
        // 窗口里压着的实时事件直接丢掉：它们的内容已经在刚重放的转录里（转录是磁盘上
        // 的权威版本，断线期间产生的都写了进去），再应用一遍就是同一段正文出现两三遍。
        // 不丢的话它们还会留在 `pendingLive` 里，等下一次补发帧到达时一起被冲出去。
        pendingLive.delete(sid);
        const data = ev.data as { seq?: number; epoch?: string } | undefined;
        if (typeof data?.seq === "number") {
          if (data.epoch && data.epoch !== eventEpoch.get(sid)) {
            resetSyncWatermark(sid, data.seq, data.epoch);
          } else {
            eventSeq.set(sid, data.seq);
          }
        }
        if (data?.epoch) eventEpoch.set(sid, data.epoch);
        // **不 flushLive**：窗口里压着的那些实时事件，内容已经在刚重放的转录里了
        // （转录是磁盘上的权威版本，断线期间产生的都写了进去）。再应用一遍就是同一段
        // 正文出现两三遍。缓冲本身也在上面 `endSyncWindow` 之后被丢弃了——
        // 它们属于「补不齐」的那段序号空间，留着只会叠。
        void replayTranscript(sid, get);
        return;
      }
      case "session.replaced": {
        // CLI 换了会话 id（`/clear` 之后它会新开一份转录）。后端已经把
        // conversations.json 的记录迁过去了，这里把本机状态跟着换。
        //
        // **哪些搬、哪些不搬是分开判断的**，因为 /clear 的语义是「上下文从头开始」：
        //   - 搬：状态机、init（命令/模型）、权限模式、待发送队列、后台任务、未读标记。
        //     它们描述的是**同一个正在跑的进程**，与上下文无关。
        //   - 不搬：消息流、子代理消息、用量快照。它们描述的是**被清掉的那段对话**；
        //     搬过去的话，界面上新会话会显示「清空前的历史 + 满格的上下文占用」，
        //     而 claude 那边的上下文是空的——两边对不上，这正是 /clear 要避免的。
        //     旧转录仍在磁盘上（历史记录里还能翻到），不丢任何东西。
        //   - 丢：挂起的审批。旧会话的挂起表在 clear 之后已经作废。
        const data = ev.data as { from?: string; to?: string } | undefined;
        const to = data?.to;
        if (!to || to === sid) return;
        const old = sid;
        // 浏览器里存的那份 active id 也要跟着换：不换的话刷新页面会按旧 id 恢复，
        // 后端那边对话已经在新 id 上，界面就落回一条「用户以为已经清空」的旧转录。
        if (readActiveId() === old) writeActiveId(to);
        // 右侧栏那排标签也是「按会话 id 记的」：存档与内存里那份一起搬到新 id 下，
        // 不搬的话 `/clear` 之后右栏会空掉，而那个终端还在后台跑着——用户既看不到
        // 也关不掉它。（见 `lib/rightTabs` 的 `rekeyRightTabsScope`。）
        rekeyRightTabsScope(old, to);
        // 时间线缓存也按会话 id 分桶：跟着 /clear 搬到新 id。
        rekeyTimelineEntry(old, to);
        // 旧 id 的连接必须断开：它订阅的是旧 topic，继续留着只会在恢复时
        // 又去 resume 一份用户已经清空的转录。
        clients.get(old)?.close();
        clients.delete(old);
        // 沉默计时按旧 id 记的那条也要清：不清的话每 /clear 一次就留一条永远不用的
        // 记录（这张表只在 purgeSession 里删），而且新 id 第一次等待会去读它。
        forgetSilence(old);
        set((s) => ({
          states: moveKey(s.states, old, to),
          inits: moveKey(s.inits, old, to),
          modes: moveKey(s.modes, old, to),
          queued: moveKey(s.queued, old, to),
          liveTasks: moveKey(s.liveTasks, old, to),
          doneIds: moveKey(s.doneIds, old, to),
          perms: { ...s.perms, [old]: [] },
          // 新会话从空的消息流与空的上下文占用开始（见上面那段取舍）。
          // 旧桶直接丢掉：它描述的是被清掉的那段对话，留着只会在切回旧 id
          // （比如从历史记录点进来）时把清空前的消息重新铺出来。真正的历史
          // 在旧转录里，重新打开时由 `/api/history/transcript` 回放。
          items: { ...dropKey(s.items, old), [to]: [] },
          usage: dropKey(s.usage, old),
          subagentItems: dropKey(s.subagentItems, old),
          subagentTokens: dropKey(s.subagentTokens, old),
          // 分页状态跟着丢：新转录是**另一份文件**，旧 id 的游标（`before` 是旧文件的
          // 行号）对它毫无意义，而轮清单描述的是被清掉的那段对话。留着的话，底栏
          // 「N 轮」会拿旧对话的整份清单报数（`lib/turns.totalTurnCount` 读它），
          // 新会话一开始就显示「22 轮」。新转录的回放会重新写这一格。
          historyPages: dropKey(s.historyPages, old),
          activeId: s.activeId === old ? to : s.activeId,
          sessions: s.sessions.map((x) => (x.id === old ? { ...x, id: to } : x)),
        }));
        // 新 id 要连上自己的 WS 才能收后续事件。
        void get().connect(to);
        // 侧栏列表里那条对话的 id 已经变了，重拉一次拿到新 id 与标题。
        void get().refreshConversations();
        return;
      }
      case "timeline.changed": {
        if (sid) void useTimelineStore.getState().load(sid);
        return;
      }
      case "terminal.open": {
        const data = ev.data as { id?: string; title?: string } | undefined;
        const conv = sid || ev.sid || "";
        if (conv && data?.id) useSidebarStore.getState().requestOpenTerminal(conv, data.id, data.title);
        return;
      }
      case "session.ready": {
        const data = ev.data as { init?: InitPayload; mode?: string } | undefined;
        if (data?.init) {
          // 后端从 batch3 起在 ready 里带折算后的 mode（组合档位在 initialize 阶段
          // 就会被折回 readOnly / workspaceEdit）；老后端没有这个字段时回落 init。
          const mode = data.mode || data.init.current_permission_mode;
          set((s) => ({
            inits: { ...s.inits, [sid]: data.init! },
            ...(mode ? { modes: { ...s.modes, [sid]: mode } } : {}),
          }));
        }
        set((s) => ({
          states: { ...s.states, [sid]: "ready" },
          conversations: s.conversations.map((c) => (c.id === sid ? { ...c, live: true, state: "ready" } : c)),
        }));
        return;
      }
      case "session.title": {
        // 别处改了会话名（终端 /rename、IDE 插件、--name）：后端已经把名字并进
        // conversations.json，这里只把本机列表与页头对齐，别等下一次全量刷新——
        // 用户很可能正看着这条对话。
        //
        // 不整份重拉列表：改名只改一行，`GET /api/conversations` 要重扫全部转录。
        const data = ev.data as { title?: string; session_id?: string } | undefined;
        const title = data?.title?.trim();
        if (!title) return;
        const target = data?.session_id || sid;
        set((s) => ({
          conversations: s.conversations.map((c) => (c.id === target ? { ...c, title } : c)),
        }));
        return;
      }
      case "conversation.state": {
        // 后端推来的「某条对话的进程状态变了」（`{id, live, state}`）。
        //
        // **为什么必须有这一条**：`conversations.changed` 只在新建 / 回合结束 /
        // 进程起落 / 改名归档时推，于是第二轮及以后的回合开始时，没打开这条对话的
        // 设备一条通知都收不到——它侧栏那一行停在 `ready`，转圈永远不出现，用户
        // 得手动刷新才看得到「在跑」。对齐 DSH 的 `api-session/status`。
        //
        // 与 `conversation.title` / `conversation.mode` 同一条取舍：只改一行，
        // 不走 `conversations.changed`（那会让每个连接重扫一遍全部转录）。
        //
        // **同时写 `states`**：`MessageList` 与 `TracePanel` 的「这一轮在不在跑」
        // 读的是 `states[sid]`（`sessions` 那份只是回落），只改列表那一行的话，
        // 打开着的对话仍然不知道它在跑。两条路（这条与 `session.state` 帧）带的是
        // 同一次迁移的同一个值，谁先到结果都一样。
        const data = ev.data as { id?: string; live?: boolean; state?: string } | undefined;
        const id = data?.id?.trim();
        const state = data?.state?.trim();
        if (!id || !state) return;
        const live = data?.live ?? state !== "closed";
        noteConversationPatch(id, { live, state });
        set((s) => ({
          // `states` 无条件写：它按会话 id 索引，本机没有那一行也不影响
          // （`MessageList` / `TracePanel` 读的就是它）。
          states: { ...s.states, [id]: state },
          // 列表那一行不在本机时**不插空行**：`conversations.changed` 会带着
          // 完整的一行（标题、消息数）来，凭一条状态推送先插一行「新对话」反而
          // 会让 `isNewChat` 把它当成草稿。补丁记在 `conversationPatches` 里，
          // 等那份回包落地时叠上去。
          conversations: s.conversations.map((c) => (c.id === id ? { ...c, live, state } : c)),
        }));
        /**
         * **`live: true` 且用户正看着这条 → 把实时流接上。**
         *
         * 这条推送是「**别处**起了进程」唯一会即时到达本机的信号——别的设备发消息、
         * IM 机器人、自动化任务都不经过本机的 HTTP，也不会更新本地 `sessions` 快照。
         * 用户此刻可能正开着这条对话看历史：不接 WS 的话，转录回放之后模型吐的正文、
         * `result`、以及后端广播的 `prompt.echo`（别处发的那句话）一条都收不到，
         * 界面上只剩一个自己走字的计时器——用户报的「只有计时器、多少秒未响应，
         * 要刷新才看见」就是这个。
         *
         * 只接当前打开的那条：别的对话等打开时再连（`openConversation` 会判）。
         * 连接本身幂等（`ensureLiveConnection`）。
         */
        if (live && get().activeId === id) ensureLiveConnection(get, id);
        return;
      }
      case "session.state": {
        // 同一个事件既承载状态机流转，也承载 CLI 报上来的权限模式（system/status）。
        //
        // 同样要折回组合档位：后端 `resolveReportedMode` 只在「报回来的值正好是
        // 上一次请求的折算结果」时才折，而模型自己 ExitPlanMode 之后界面该信 CLI。
        // 前端这层用同一套规则再折一次，两处判据一致，不会出现「后端折了前端又改回去」。
        const data = ev.data as { state?: string; mode?: string } | undefined;
        if (data?.mode) {
          const wanted =
            get().conversations.find((c) => c.id === sid)?.permission_mode ??
            defaultPermissionModeFor(get().settings);
          const mode = foldReportedMode(data.mode, wanted);
          set((s) => ({ modes: { ...s.modes, [sid]: mode } }));
        }
        if (data?.state) {
          const state = data.state;
          set((s) => ({
            states: { ...s.states, [sid]: state },
            conversations: s.conversations.map((c) => (c.id === sid ? { ...c, live: state !== "closed", state } : c)),
          }));
        }
        return;
      }
      case "conversation.usage": {
        // 系统通道推来的「某条对话的用量投影变了」（`{id, usage}`）：host 在每条
        // 已结算请求 / 压缩边界 / result 窗口变化时推一份完整快照，前端只覆盖。
        // 与 `conversation.state` 同一条取舍：单行更新，不重扫转录；`updatedAt` 防
        // 迟到的旧快照盖回新值。
        const data = ev.data as { id?: string; usage?: UsageSnapshot } | undefined;
        const id = data?.id?.trim();
        const incoming = data?.usage;
        if (!id || !incoming) return;
        const prev = get().usage[id];
        const merged = newerUsage(prev, incoming);
        if (merged === prev) return;
        noteConversationPatch(id, { usage: merged });
        set((s) => ({
          usage: { ...s.usage, [id]: merged! },
          conversations: s.conversations.map((c) => (c.id === id ? { ...c, usage: merged } : c)),
        }));
        return;
      }
      case "conversation.agents": {
        // 系统通道推来的「某条对话还有几个后台活在跑」（`{id, agents, jobs}`）。
        //
        // **为什么必须有这一条**：主任务把活交给后台子代理之后 CLI 会把主会话标回
        // `ready`，于是 `conversation.state` 一路都是 ready——没打开这条对话的设备上
        // 侧栏那一行会显示「空闲」，而子代理还在干活（用户报的「主对话已停止，子代理
        // 还在跑，左边的转圈没出现」）。`live` 也区分不出来：子代理跑在主会话的同一个
        // 进程里。判断落到 `conversationStatus` 的 `agents` / `jobs`。
        //
        // 与 `conversation.state` 同一条取舍：只改一行、记进在途补丁（列表快照可能比
        // 这条推送旧，回来时不能把刚点上的转圈盖掉），不重扫转录。
        const data = ev.data as { id?: string; agents?: number; jobs?: number } | undefined;
        const id = data?.id?.trim();
        if (!id) return;
        const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
        const agents = count(data?.agents);
        const jobs = count(data?.jobs);
        noteConversationPatch(id, { agents, jobs });
        set((s) => ({
          conversations: s.conversations.map((c) => (c.id === id ? { ...c, agents, jobs } : c)),
        }));
        return;
      }
      case "session.attention": {
        // 系统通道推来的「这条对话现在有几条审批挂起」。**不能交给 sid 分桶的那套**
        // （`permission` 分支会写进 `perms[""]`）：它说的是**别的**对话，载荷里自带 id。
        const data = ev.data as { id?: string; pending?: number } | undefined;
        const id = data?.id;
        if (!id) return;
        const raw = typeof data?.pending === "number" && Number.isFinite(data.pending) ? data.pending : 0;
        const pending = Math.max(0, Math.floor(raw));
        // 记下推送时刻：列表刷新是整份快照，但它可能比这条推送更旧（NAS 上重扫
        // 转录要一两秒），别用旧计数把刚到的新计数盖回去（见 refreshConversations）。
        attentionAt.set(id, Date.now());
        set((s) => ({ attention: { ...s.attention, [id]: pending } }));
        return;
      }
      case "permission": {
        const p = ev.data as PermissionPayload | undefined;
        if (p?.request_id) {
          // 按 request_id 去重：重连快照与实时事件可能把同一条审批送两遍。
          set((s) => ({
            perms: {
              ...s.perms,
              [sid]: [...(s.perms[sid] ?? []).filter((x) => x.request_id !== p.request_id), p],
            },
          }));
        }
        return;
      }
      case "permission.resolved": {
        // 这条审批已经有结论了（很可能是别的设备/标签做掉的）。审批是会话级状态，
        // 后端在回包之后会广播一次；不处理的话本机卡片会一直挂着、一轮里越攒越多。
        const data = ev.data as { request_id?: string } | undefined;
        const rid = data?.request_id;
        if (!rid) return;
        clearAskProgress(rid);
        set((s) => ({
          perms: { ...s.perms, [sid]: (s.perms[sid] ?? []).filter((p) => p.request_id !== rid) },
        }));
        return;
      }
      case "error": {
        const data = ev.data as { message?: string } | undefined;
        set((s) => ({
          items: { ...s.items, [sid]: appendError(s.items[sid] ?? [], data?.message ?? "未知错误") },
        }));
        return;
      }
      case "prompt.echo": {
        // 别的设备/标签发出的提示词：CLI 不回显 stdin，本机又没做这次乐观插入，
        // 不补这条气泡的话界面上就只剩模型突然开始思考。
        const data = ev.data as WirePromptEcho | undefined;
        if (!data) return;
        const echo = promptEchoFromWire(data);
        set((s) => ({
          items: { ...s.items, [sid]: appendPromptEcho(s.items[sid] ?? [], echo, s.settings?.locale === "en" ? "File: " : "附件：") },
        }));
        return;
      }
      case "closed": {
        dropAskDrafts(get().perms[sid]);
        // 进程没了，「本地在干什么」的旧状态必须一起清掉：压缩中被杀 / hook 挂着被杀时
        // 不清的话，重连之后界面会一直以为还在压缩，沉默提示也跟着永久失效。
        //
        // **只清这一份**（不是 `forgetSilence`）：这条 `closed` 帧本身已经记成
        // 「刚才有声」，沉默要接着从进程退出那一刻算——两件一起清会让 `lastSound`
        // 变成 `undefined`，`silentFor` 退回本轮起点，沉默时长凭空虚长。
        forgetLocalWork(sid);
        set((s) => {
          const cur = s.items[sid];
          return {
            // 进程没了，这一轮不会再有 result：悬着的流式气泡必须收尾，
            // 否则界面会一直显示「还在写」的光标。
            ...(cur ? { items: { ...s.items, [sid]: settleStreaming(cur) } } : {}),
            states: { ...s.states, [sid]: "closed" },
            conns: { ...s.conns, [sid]: { state: "closed" } },
            // 进程已退出，挂起的审批永远不可能被批准：留着只会让人点到一条失效回包。
            perms: { ...s.perms, [sid]: [] },
            conversations: s.conversations.map((c) => (c.id === sid ? { ...c, live: false, state: "closed" } : c)),
          };
        });
        // 会话进程已退出，WS 再留着只会让界面显示「已连接」却发不出消息。
        clients.get(sid)?.close();
        clients.delete(sid);
        return;
      }
      case "cli": {
        // 子代理内部的帧（parent_tool_use_id 非空）单独归桶：它们既不能进主消息流，
        // 也不能污染主会话的用量统计。
        const sub = subagentFrame(ev.data);
        if (sub) {
          // **子代理的帧不改写「本地在干活」的状态**：`localWorkFrom` 把 `assistant`
          // 当成「上游出声了，压缩早已结束」，而子代理的正文恰恰也是 assistant 帧。
          // 压缩发生在主链上，子代理跑着的时候主会话仍在压缩——按子代理的帧清掉，
          // 计时行就会在压缩途中退回「上游 Ns 没有响应」。
          const tokens = messageTokens(ev.data);
          set((s) => {
            const byAgent = s.subagentItems[sid] ?? {};
            const prev = byAgent[sub.agentId] ?? [];
            return {
              subagentItems: {
                ...s.subagentItems,
                [sid]: { ...byAgent, [sub.agentId]: applyCLI(prev, ev.data) },
              },
              // 同一条帧顺手记实时用量：子代理的进度事件要等它调用过工具才来，
              // 只靠它的话列表上的 token 会一直空到任务结束。
              //
              // 这是**最后一次请求**的口径（CLI 的 subagent_tokens），不是累计消耗：
              // 累计值只能靠后端扫子代理转录（见 refreshSubagentUsage），转发帧在
              // 不少中转上 usage 全是 0，也没法用来累加。
              ...(tokens !== undefined
                ? {
                    subagentTokens: {
                      ...s.subagentTokens,
                      [sid]: { ...(s.subagentTokens[sid] ?? {}), [sub.agentId]: tokens },
                    },
                  }
                : {}),
            };
          });
          return;
        }
        // 「CLI 在自己干活」的状态要跟着每条帧更新（压缩中 / hook 在跑），
        // 它决定 TurnTimer 要不要说「上游 Ns 没有响应」——压缩与 hook 压根不等上游。
        // 必须放在子代理分流**之后**（见上一条：子代理的 assistant 帧会误清压缩态）。
        const work = localWorkFrom(localWork(sid), ev.data);
        if (work !== localWork(sid)) setLocalWork(sid, work);
        // 斜杠命令列表的中途变更（会话里发现新技能、加载了插件）：
        // CLI 的语义是「用这份**替换**你缓存的整份列表」。不接的话，会话中途装的
        // 技能永远不会出现在 `/` 菜单里，用户只能重开会话。
        const cmds = commandsChanged(ev.data);
        if (cmds) {
          set((s) => {
            const prev = s.inits[sid];
            if (!prev) return {};
            return { inits: { ...s.inits, [sid]: { ...prev, commands: cmds } } };
          });
          return;
        }
        // 一轮结束时给「没在看的对话」打上完成标记：正在看的对话结果就在眼前，
        // 再挂一个绿点只会让人以为自己漏了什么。
        //
        // **插话交棒那种 result 不算**：CLI 手上还压着用户的消息（`queued_turn_count > 0`），
        // 几十毫秒后就开新一轮。按它打标记的话，侧栏那行会在插话的瞬间闪一下绿点、
        // 随后被 init 推回「进行中」——与对话区收起行闪「已完成」是同一个根因。
        const finished = get().activeId !== sid && isTurnResult(ev.data) && !moreTurnsQueued(ev.data);
        // 新的一轮开始（`system/init`）：启动注入补读。
        //
        // **init 只是个起跑信号，不能就地读一次**：init 到达那一刻（0.483s）转录里
        // attachment 还是 0 条，10 条注入要到 0.574s 才落盘——早约 90ms。读一次就
        // 放弃的话，用户永远只能刷新之后才看见注入（第一版就是这么错的）。所以
        // `attachInjections` 内部是轮询：「等到落盘」而不是「读到就完」。
        //
        // 为什么不等 `result`：第一个 `stream_event` 要 3.19s 才来，注入比它早 2.6 秒。
        // 等 result（那一轮结束）等于让「这一轮准备了什么」整整晚一轮出现。
        //
        // **不挂在 WS 连上时**：`session.snapshot` 那条路径已经有整份转录回放
        // （`injection_sets` 就在里面），再补读一次只是重复扫一遍文件。
        if (isTurnInit(ev.data)) void attachInjections(sid);
        // 用量投影由 host 结算并经 `conversation.usage` 推送（见 backend usage_state.go），
        // 这里只管把消息帧归一化进消息流——不再从流式估算里攒用量。
        set((s) => ({
          items: { ...s.items, [sid]: applyCLI(s.items[sid] ?? [], ev.data, Date.now()) },
          ...(finished ? { doneIds: { ...s.doneIds, [sid]: true } } : {}),
        }));
        // 子代理的累计消耗只有后端扫转录才准（实时那条是估算，见 refreshSubagentUsage）。
        if (isTurnResult(ev.data)) void refreshSubagentUsage(sid);
        // 回合结束就有转录了：把这一轮实时条目的行号补齐，「从这条回复分叉」
        // 立刻可用，不必等用户刷新页面（见 store/rowLocate）。
        if (isTurnResult(ev.data)) void locateRows(sid);
        // `/goal` 的判定结果、Stop hook 的失败汇总都只写在磁盘转录里（stream-json
        // 不下发这两档，见 `tailGoalItems` 的注释），而它们就产生在这一刻——不补读
        // 的话「目标已达成 / 停止检查失败」要刷新页面才出现。
        if (isTurnResult(ev.data)) void attachTailGoal(sid);
        // 这一轮正常结束：把待发送的队首发出去。被中断 / 出错时留在队列里
        // （shouldFlushAfter 的判定与理由见 lib/queue.ts）。
        if (shouldFlushAfter(ev.data)) void get().flushQueued(sid);
        return;
      }
      default:
        return;
    }
  },
}));

/** 供 UI 读取当前会话连接状态。 */
export function connState(s: AppState, id: string | null): ConnInfo {
  if (!id) return { state: "idle" };
  return s.conns[id] ?? { state: "idle" };
}

/**
 * 仅供测试：直接触发一次「注入补读」。轮询由 `system/init` 帧驱动，而 store 的
 * 单测不跑完整的 WS 事件循环，所以把入口开出来。
 */
export async function __attachInjectionsForTest(id: string): Promise<void> {
  await attachInjections(id);
}

/**
 * 仅用于测试：清掉模块级的**全部**可变状态。
 *
 * 它们按会话 id 存在模块作用域里（不进 state：组件不会因为水位变化重渲染）。
 * 同一个测试文件里多个用例复用同一个 id 时，前一个用例残留的水位 / 缓冲 / 闸门
 * 会漏到下一个，让「首次快照只对齐不补发」这类断言失效——更糟的是**按执行顺序
 * 时好时坏**，看不出是哪里漏了。
 *
 * **新加模块级状态时要补进来**：漏一个就是这个文件的下一个 flaky 来源，而症状
 * 通常长得像业务 bug（见下面每一条的注释）。
 */
/** 仅测试用：往会话连接表里塞/查/删一条假客户端（reconcileLive 收口用例）。 */
export function __putClientForTest(id: string, client: unknown): void {
  clients.set(id, client as ClaudeClient);
}
export function __hasClientForTest(id: string): boolean {
  return clients.has(id);
}
export function __clearClientsForTest(): void {
  clients.clear();
}

export function __resetSyncState(): void {
  for (const id of [...eventSeq.keys()]) endSyncWindow(id);
  eventSeq.clear();
  eventEpoch.clear();
  appliedSeq.clear();
  pendingLive.clear();
  syncTimers.clear();
  awaitingReplay.clear();
  historyRefresh.clear();
  hydrated.clear();
  // 兜底计时器已经放行过的会话：漏清的话，下一个用例里**迟到的补发帧**会被当成
  // 「窗口被兜底冲掉了」而改走整份重放转录——而那个用例可能根本没打算测这条路径。
  windowTimedOut.clear();
  // 攒着还没落地的流式增量：漏清的话，上一个用例的增量会在下一个用例的第一次
  // set 之后突然冒出来（或者被 flush 进一个别的会话的消息流）。
  streamQueue.clear();
  streamQueued.clear();
  flushingStream = false;
  // 打开中 / 重开中的会话闸门：留下一个 pending 的 promise，下一个用例走
  // 「这条已经在起了」的分支，于是根本不发请求、断言拿不到调用记录。
  resumePromises.clear();
  spawnPromises.clear();
  restartPromises.clear();
  // 正在发待发送队首：留下的标记会让下一次 flushQueued 直接 return false。
  flushing.clear();
  flushPending.clear();
  editingQueuedId = null;
  editingSessionId = null;
  // 「这条对话最近一次审批条数推送」：列表刷新靠它比新旧，残留会让新用例的推送被旧时刻盖掉。
  attentionAt.clear();
  // 同上：在途单行补丁残留会让新用例的列表被上一轮的 live/state 覆盖。
  conversationPatches.clear();
  // 打开/新建的意图序号与「启动中」计数：不清的话序号接着上个用例长，
  // 而用例里的 `seq === openSeq` 判定依赖它从同一起点出发。
  openSeq = 0;
  startingCount = 0;
  createTask = null;
  bootstrapPromise = null;
  conversationsSeq = 0;
  settingsSeq = 0;
  conversationsIncludeSuperseded = false;
  serverConversations.clear();
  // 残留的会话客户端会在下一个用例的 reconcileLive 里被当成「后端没了」或反过来
  // 挡住 startSession；测试间必须清掉。
  clients.clear();
  modeSyncTask = null;
  // 几种「请某某做一件事」的请求序号：只增不减，跨用例不清没有害处，
  // 但清了才与「刚进页面」的状态一致（`scrollRequest` 这类值本身也由各用例 setState 置空）。
  subagentViewSeq = 0;
  mentionRequestSeq = 0;
  quoteRequestSeq = 0;
  scrollRequestSeq = 0;
  focusRequestSeq = 0;
  // 注入轮询的「正在跑」标记：残留会让下一个用例的 attachInjections 直接 return，
  // 而那个用例正是在验「轮询会不会真的等到东西」。
  injectPolls.clear();
  // toast 的计时器要真的撤销，否则它会在这个文件跑完之后还挂着一条 setTimeout。
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastSeq = 0;
  // 安装进度轮询同理：不撤的话会继续对着（已 mock 掉的）apiFetch 打请求。
  if (claudePollTimer !== null) {
    window.clearTimeout(claudePollTimer);
    claudePollTimer = null;
  }
  __resetLiveState();
  // 「页面重新可见 → 核对」那对监听：真的要解绑，否则下一个用例再挂一次就有了两份，
  // 而其中一份闭包指着上一个用例的 store 快照。
  __resetLiveReconcile();
}
