import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";
import { Composer } from "./Composer";
import { TaskPanel } from "./TaskPanel";
import { OpenTimelineContext } from "./openTimeline";
import { TimelineDock } from "../timeline/TimelineDock";
import { MessageList } from "./MessageList";
import { OpenReviewContext } from "./openReview";
import { HistoryLoading } from "./HistoryLoading";
import { SelectionQuote } from "./SelectionQuote";
import { TurnTimer } from "./TurnTimer";
import { ModePicker, WorkspacePicker } from "./WorkspacePicker";
import { UsageStats } from "./UsageStats";
import { TopBar } from "../layout/TopBar";
import { DOCK_MIN } from "../right/RightSidebar";
import { PermissionPanel } from "../permission/PermissionPanel";
import { AskUserQuestionPanel } from "../permission/AskUserQuestionPanel";
import type { CommandInfo, ModelSpec, PermissionPayload } from "../../transport/types";
import { conversationTitle } from "../../lib/labels";
import { foldReportedMode, resolvePermissionMode, sandboxModesUsable, newSessionPermissionMode } from "../../lib/permissionModes";
import { workspaceFor } from "../../lib/conversations";
import { waitingConversations, waitingNoticeParts } from "../../lib/attention";
import { canRevealInFnos, fnosHostAvailable } from "../../lib/fnos";
import { isNewChat } from "../../lib/newChat";
import { visibleCommands } from "../../lib/commands";
import { isChatMode, isMinimalMode, normalizeSessionMode, useSessionModePref } from "../../lib/sessionMode";
import { contentItemCount } from "../../lib/titles";
import { isTurnHead } from "../../lib/model";
import { totalTurnCount } from "../../lib/turns";
import type { Item } from "../../lib/model";
import { capacityApply, effortApply, effortFor, effortName, findOption, modelOptionsFromSettings } from "../../lib/providerForm";
import { sessionToMarkdown } from "../../lib/sessionExport";
import { copyText } from "../../lib/clipboard";
import { downloadFile, sessionLogName } from "../../lib/download";
import { useLocale, useT } from "../../lib/i18n";
import { BrandMark, brandMarkWidth, IconAlert } from "../common/Icons";
import { askConfirm } from "../common/SystemDialogs";
import { backgroundTasks, subagentsOnly } from "../../lib/backgroundTasks";
import { runningTool } from "../../lib/process";
import { formatTokens, type UsageSnapshot } from "../../lib/usage";
import { draftKeyFor } from "../../lib/drafts";
import { useBusyEnter } from "../../lib/busyEnter";
import { useSubagentUsagePoll } from "../../lib/useSubagentUsagePoll";
import { linkOpen, opensInBrowserTab } from "../../lib/linkOpen";
import { MarkdownLinkContext, MarkdownMediaContext, type MarkdownMedia } from "../common/Markdown";
import { ImageLightbox } from "./ImageLightbox";
import { ToolCwdContext, ToolEditDiffContext, ToolOpenFileContext, type ToolEditDiffTarget } from "../tools/ToolFileRow";
import { HeroDotsBackdrop } from "./HeroDotsBackdrop";

interface Props {
  onToggleSidebar: () => void;
  onAddWorkspace: () => void;
  rightOpen: boolean;
  onToggleRight: () => void;
}

/**
 * 「这条会话还没有消息」的空数组。
 *
 * 必须是**模块级常量**：selector 里现造 `[]` 会让每次 store 变更都得到一个
 * 新引用，`useMemo` 与 zustand 的相等判定双双失效（同 `TopBar` 的 `EMPTY_ACTIONS`）。
 */
const EMPTY_ITEMS: Item[] = [];

/**
 * 「这个工作区没有磁盘技能」的空数组。
 *
 * 与 `EMPTY_ITEMS` 同一条理由：selector 里现造 `[]` 会让每次 store 变更都得到
 * 一个新引用，`visibleCommands` 与下游的 `useMemo` 全部失效（菜单高亮也会被重置）。
 */
const EMPTY_COMMANDS: CommandInfo[] = [];

/**
 * 新对话页那句口号左侧品牌图标的高度（`pointer-coarse` 下不放大：它和标题同排，
 * 图标一变大标题那一行就跟着长高、整块居中内容往下走）。
 *
 * 变量在这里是因为**同一行里还要留一块等宽的空位**（见下面的 `brandMarkWidth`）。
 */
const HERO_MARK_SIZE = 30;

export function ChatPane({ onToggleSidebar, onAddWorkspace, rightOpen, onToggleRight }: Props) {
  const t = useT();
  const locale = useLocale();
  // 底栏那行操作提示跟着「繁忙时的发送行为」（设置 → 通用）走：Enter 与发送按钮一档、
  // Ctrl/⌘+Enter 另一档，提示必须与 Composer 里真的会发生的投递一致。
  const busyEnter = useBusyEnter();
  const activeId = useAppStore((s) => s.activeId);
  const sessions = useAppStore((s) => s.sessions);
  const conversations = useAppStore((s) => s.conversations);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const workspaces = useAppStore((s) => s.workspaces);
  const startConversationIn = useAppStore((s) => s.startConversationIn);
  const showSubagent = useAppStore((s) => s.showSubagent);
  /**
   * 只订阅**当前这条会话**的消息数组。
   *
   * 订阅整份 `s.items` 时，别的会话（子代理、后台跑着的另一条对话）每来一帧都会
   * 换掉外层 Record 的引用，这里跟着重渲染一遍。数组引用只在本会话真的变了时才换，
   * 所以这一条同时也保住了 `useMemo` 的下游（`subs` / `bgTasks` / `runningTool`…）。
   *
   * `EMPTY_ITEMS` 是模块级常量：selector 现造 `[]` 会让「没有消息」这个状态
   * 每次都是一个新引用，`useMemo` 与 zustand 的相等判定双双失效。
   */
  const itemList = useAppStore((s) => (s.activeId ? s.items[s.activeId] : undefined)) ?? EMPTY_ITEMS;
  /**
   * 当前这条对话里有没有还在跑的子代理。
   *
   * 用来驱动子代理累计用量的定时补刷（见 `useSubagentUsagePoll`）：`context: fork`
   * 的技能子代理没有 `task_progress`、转发帧也没有 usage，不轮询的话运行期间那一栏
   * 永远没有数字，要等主回合结束 / 刷新之后才跳出来。
   */
  const hasRunningSubagent = useMemo(
    () => itemList.some((it) => it.kind === "tool" && it.subagent?.status === "running"),
    [itemList],
  );
  useSubagentUsagePoll(activeId, hasRunningSubagent);
  /**
   * **整份**轮清单（与分页窗口无关）：底栏「N 轮」按它算。
   *
   * 只订阅当前这条对话的那一格，不是整份 `historyPages`：别的对话翻页时不该让
   * 这一页重渲染（与 `itemList` 同一条理由）。
   */
  const turnOutline = useAppStore((s) => (s.activeId ? s.historyPages[s.activeId]?.turns : undefined));
  const perms = useAppStore((s) => s.perms);
  const inits = useAppStore((s) => s.inits);
  const states = useAppStore((s) => s.states);
  const modes = useAppStore((s) => s.modes);
  const blockedRef = useAppStore((s) => s.blocked);
  const replayingHistory = useAppStore((s) => s.replayingHistory);
  const settings = useAppStore((s) => s.settings);
  const timelineEnabled = useAppStore((s) => Boolean(s.settings?.timeline_active));
  const usage = useAppStore((s) => s.usage);
  const starting = useAppStore((s) => s.starting);
  const queuedMap = useAppStore((s) => s.queued);
  const sendPrompt = useAppStore((s) => s.sendPrompt);
  const enqueuePrompt = useAppStore((s) => s.enqueuePrompt);
  const dropQueued = useAppStore((s) => s.dropQueued);
  const editQueued = useAppStore((s) => s.editQueued);
  const setEditingQueued = useAppStore((s) => s.setEditingQueued);
  const steerQueued = useAppStore((s) => s.steerQueued);
  const interrupt = useAppStore((s) => s.interrupt);
  const selectModel = useAppStore((s) => s.selectModel);
  const setPermissionMode = useAppStore((s) => s.setPermissionMode);
  // 新对话页上临时选过的权限档位（只作用于这一次新建，见 `newChatPermission`）。
  // 订阅而不是 getState：在那一页上换档要立刻反映到下拉的选中项。
  const newChatPermission = useAppStore((s) => s.newChatPermission);
  const replyPermission = useAppStore((s) => s.replyPermission);
  const info = useAppStore((s) => s.info);
  const openWorkspaceInFiles = useAppStore((s) => s.openWorkspaceInFiles);
  const openConversation = useAppStore((s) => s.openConversation);
  const authorizeWorkspace = useAppStore((s) => s.authorizeWorkspace);
  const workspaceBusy = useAppStore((s) => s.workspaceBusy);
  const showToast = useAppStore((s) => s.showToast);

  const conversation = useMemo(() => conversations.find((c) => c.id === activeId) ?? null, [conversations, activeId]);
  // 活着的会话才带着「进程启动时固定的」模型与推理强度；下面据此判断改了强度要不要提示。
  const liveSession = useMemo(() => sessions.find((s) => s.id === activeId) ?? null, [sessions, activeId]);
  // 还没开始的新对话（点了「新对话」但一条消息都没发）也用居中布局，
  // 否则新建后立刻掉回贴底布局，工作区选择器也跟着消失。
  //
  // 第二个参数用 `contentItemCount` 而不是 `itemList.length`：一条 error / system
  // 提示不是对话内容，按它算「已经有消息」的话，空对话挨过一次红字就会掉回贴底
  // 布局，而它其实还没开始（与侧栏 blank 行、store 的复用判定同一套口径）。
  /**
   * 历史还在回放：**先别下结论说这是新对话**（对齐 DSH 的 `settling`）。
   *
   * 转录是异步拉的，回来之前 `itemList` 是空的，`isNewChat` 会把一条有内容的旧
   * 对话误判成空对话——界面先闪一下居中的新对话页，再「啪」地跳回贴底布局。
   * 这一档由 `store.openConversation` 维护，并且**对已证明是空对话的豁免**
   * （那种对话只可能落在新对话页上，压住只会白等一次往返）。
   */
  const settling = Boolean(activeId && replayingHistory[activeId]);
  const newChat = !settling && isNewChat(conversation, contentItemCount(itemList));
  /**
   * 布局用哪一套：**只有真正的新对话页**用居中外壳。
   *
   * `settling`（历史还在回放）刻意**不**居中：居中外壳把输入框摆在页面正中，而回放
   * 一结束就切到贴底布局——用户打开一条旧对话时，输入框先出现在最上面、再「啪」地
   * 掉到最下面。回放通常只有几十毫秒到一两百毫秒，这一跳比「先闪一下新对话页」更刺眼。
   * 现在回放期间直接用贴底外壳、消息区留空，落定后消息一次性铺上来，输入框原地不动。
   */
  const centered = newChat;
  /**
   * 这一页当前是哪一档会话模式（新对话页用胶囊里的临时选择 / 本机偏好，已有对话读
   * 它自己那份）。界面上的模式相关开关（`/` 指令、`@` 文件引用）按它算——新对话页
   * 与已有对话同一套判据，别两处各写一遍。
   */
  const newChatMode = useAppStore((s) => s.newChatMode);
  const sessionModePref = useSessionModePref();
  const pageMode = normalizeSessionMode(
    newChat ? (newChatMode ?? sessionModePref) : (conversation?.mode ?? liveSession?.mode),
  );
  const bareMode = isMinimalMode(pageMode) || isChatMode(pageMode);
  /**
   * 这一页的会话信息：有常驻进程就用进程报的那份，否则用列表行投影一份。
   *
   * 投影里只留**这一页真的会读**的字段（cwd / state / 模型三件套）。不要顺手把
   * `last_active` 也塞进来：那是「打开时间」，侧栏的时间与排序走
   * `conversationTime()`（`max(created_at, last_message_at)`），这里放一份没人读的
   * 副本只会让下一个人以为它参与了什么。
   */
  const session = useMemo(() => {
    if (liveSession) return liveSession;
    if (!conversation) return null;
    return {
      id: conversation.id,
      cwd: conversation.cwd,
      state: conversation.state ?? "idle",
      provider: conversation.provider,
      model: conversation.model,
      effort: conversation.effort,
    };
  }, [liveSession, conversation]);
  /**
   * 这一页的 cwd：技能读取与 `/` 补全的根都用它。
   *
   * 新对话还没 cwd 时用当前工作区——草稿与工作区选择器本来就是按它分桶的，技能也
   * 该是「我选中的这个工作区有哪些」。
   */
  const cwdOfPane = session?.cwd ?? currentWorkspace;
  // 正文图片的放大查看：会话 cwd 决定相对路径的解析基准，图片本体走 /api/fs/raw。
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; rel?: string } | null>(null);
  const requestOpenFile = useSidebarStore((s) => s.requestOpenFile);
  const requestOpenUrl = useSidebarStore((s) => s.requestOpenUrl);
  const requestOpenReview = useSidebarStore((s) => s.requestOpenReview);
  const requestOpenEditDiff = useSidebarStore((s) => s.requestOpenEditDiff);
  const requestOpenTimeline = useSidebarStore((s) => s.requestOpenTimeline);
  /**
   * 「在右侧栏打开这个工作区文件」的唯一落点（正文灯箱的「在右侧栏打开」、
   * 工具卡片里的文件路径、正文里的文件引用都走它）。
   *
   * 顺序是「先登记请求、再开侧栏」：`RightSidebarDock` 要 open 才挂载，挂载之后
   * 才读 store 里的那条请求，倒过来就什么都不发生。
   */
  const openFileInSidebar = useCallback((path: string, opts?: { host?: boolean }) => {
    requestOpenFile(path, opts);
    if (!rightOpen) onToggleRight();
  }, [requestOpenFile, rightOpen, onToggleRight]);
  /** 让正文 context 拿到最新回调，同时不因为侧栏开合换掉 context 引用（会重渲染整屏 Markdown）。 */
  const openFileRef = useRef(openFileInSidebar);
  openFileRef.current = openFileInSidebar;
  const media = useMemo<MarkdownMedia | null>(() => {
    const cwd = session?.cwd;
    if (!cwd) return null;
    return {
      cwd,
      open: (image) => setLightbox(image),
      openFile: (path) => openFileRef.current(path),
    };
  }, [session?.cwd]);

  /**
   * 正文里的链接 → **右侧栏的「浏览器」标签**（不是新标签页、也不是系统浏览器）。
   *
   * 与 `openFileInSidebar` 同一条顺序：先登记请求、再开侧栏——`RightSidebarDock`
   * 要 open 才挂载，挂载之后才消费那条请求，倒过来就什么都不发生。
   *
   * **设置 → 通用 →「链接打开方式」关掉时走另一条**：返回 `false`，让正文里的
   * `<a>` 按它自己的 `target=_blank` 走浏览器新标签页（改造之前的行为）。
   *
   * 返回 `false` 时正文里的 `<a>` 会按原样走浏览器（相对路径、`mailto:`、
   * 认不出的地址也归那条路，见 `Markdown` 的 `InlineLink`）。
   */
  const openLinkInBrowser = useCallback((url: string) => {
    if (!url) return false;
    if (!opensInBrowserTab(linkOpen())) return false;
    requestOpenUrl(url);
    if (!rightOpen) onToggleRight();
    return true;
  }, [requestOpenUrl, rightOpen, onToggleRight]);

  /**
   * 轮末改动卡点一行 → 右侧栏「本轮改动」审阅标签。
   *
   * 与 `openFileInSidebar` 同一条顺序：先登记请求、再打开侧栏。**移动端默认侧栏
   * 是收着的**，只登记不打开的话 `RightSidebarDock` 不会挂载、请求没人消费，点
   * 列表行毫无反应（用户报过）。
   */
  const openReviewInSidebar = useCallback((sessionId: string, path: string) => {
    requestOpenReview(sessionId, path);
    if (!rightOpen) onToggleRight();
  }, [requestOpenReview, rightOpen, onToggleRight]);

  /**
   * 思考链里改文件工具的路径 → 右侧栏「编辑改动」标签（这次调用自己的补丁）。
   *
   * 与上面两条同一条顺序：先登记请求、再打开侧栏——侧栏收着时没有组件消费请求。
   * 用在**本轮改动 review 不可用**的轮次（进行中 / 历史轮 / 后端没有基线）。
   */
  const openEditDiffInSidebar = useCallback((sessionId: string, target: ToolEditDiffTarget) => {
    requestOpenEditDiff(sessionId, target);
    if (!rightOpen) onToggleRight();
  }, [requestOpenEditDiff, rightOpen, onToggleRight]);
  /** 打开右侧栏的「时间线」标签：与上面几条同样是「先登记请求、再开侧栏」。 */
  const openTimelineInSidebar = useCallback(() => {
    requestOpenTimeline();
    if (!rightOpen) onToggleRight();
  }, [requestOpenTimeline, rightOpen, onToggleRight]);
  // 模型 terminal_open 打开的终端：请求先落进 useSidebarStore；桌面停靠态（视口 ≥
  // `DOCK_MIN`）右侧栏收着时先把它展开，否则 `RightSidebarDock` 还没挂载，队列里的
  // 请求没人消费，模型开了终端界面上毫无反应。
  // 移动窄屏（浮层态）**不自动展开**：那一栏是全屏抽屉，自动弹出会直接盖住对话；
  // 请求留在队列里，等用户自己打开右侧栏时由 `RightSidebar` 消费开标签，也不弹提示。
  const openTerminalRequests = useSidebarStore((s) => s.openTerminalRequests);
  useEffect(() => {
    if (!activeId || rightOpen) return;
    if (typeof window !== "undefined" && window.innerWidth < DOCK_MIN) return;
    if (openTerminalRequests.some((req) => req.sessionId === activeId)) onToggleRight();
  }, [activeId, openTerminalRequests, rightOpen, onToggleRight]);
  // 切对话时收起灯箱：它是"上一个对话里那张图"的临时状态，留着会盖住新对话。
  useEffect(() => setLightbox(null), [activeId]);
  /**
   * 「选中正文 → 引用文本」的作用域（只有消息区里的选区才算）。
   *
   * 挂在这一层（而不是 `MessageList` 内部）是**故意的**：`MessageList` 是 memo 化的，
   * 给它加一个会变的 prop 等于把整屏消息重建一次；而这一层本来每次渲染都在。
   */
  const quoteScope = useRef<HTMLDivElement>(null);
  const requestQuote = useAppStore((s) => s.requestQuote);
  // 待发送队列跟着对话走：换对话就换一批（后端在回合结束时自动发队首）。
  const queued = activeId ? (queuedMap[activeId] ?? []) : [];
  // 页头两个入口：子代理（有对话可看）与后台操作（只能中止），都从消息流现算。
  // 后台操作还要后端那份 liveTasks 补 task_id（中途接入的设备没有 task_started）。
  const subs = useMemo(() => subagentsOnly(itemList), [itemList]);
  const liveTasks = useAppStore((s) => (activeId ? s.liveTasks[activeId] : undefined));
  const bgTasks = useMemo(() => backgroundTasks(itemList, liveTasks), [itemList, liveTasks]);
  const stopTask = useAppStore((s) => s.stopTask);
  const init = activeId ? inits[activeId] : undefined;
  /**
   * 这个工作区磁盘上的技能——只在 `init` 缺席时给 `/` 菜单兜底。
   *
   * 订阅的是**这一格**（`diskSkills[cwd]`），不是整份 Record：别的设备在别的工作区
   * 装技能时不该把这一页重渲染一遍。
   */
  const diskSkills = useAppStore((s) => (cwdOfPane ? s.diskSkills[cwdOfPane] : undefined)) ?? EMPTY_COMMANDS;
  const loadDiskSkills = useAppStore((s) => s.loadDiskSkills);
  // 依赖只看「有没有回包」，不看 `init` 对象本身：那一份会在流式期间被整体替换，
  // 按对象做依赖就是每来一帧跑一次这个 effect（虽然里面第一条就 return，但没必要）。
  const hasInit = init !== undefined;
  useEffect(() => {
    // 已经有 CLI 回包就不必读盘：那份才是真源（还带着插件技能与开关状态）。
    // 等哪个会话真的把 init 丢了（换工作区、重开），这个 effect 会再来一次。
    if (hasInit) return;
    if (!cwdOfPane) return;
    // 缓存命中时 store 里会直接返回，不发请求——所以这里不必自己判 `undefined`。
    void loadDiskSkills(cwdOfPane);
  }, [cwdOfPane, hasInit, loadDiskSkills]);
  // 这个会话里连不上的 MCP 服务。**只在这里说**：设置 → MCP 的探测只回答
  // 「这条配置能不能起来」，回答不了「这个会话实际用了哪些、哪个没连上」——
  // 少了这条，用户只能从「工具调不通」倒推。
  const brokenMcp = useMemo(() => {
    const list = init?.mcp_servers ?? [];
    return list.filter((s) => s.status !== "connected" && s.status !== "disabled");
  }, [init]);

  // 沙箱依赖没装：这一条是**常驻**的，不是 toast。缺 bwrap 时后端会在启动时把
  // 命令沙箱关掉，于是权限菜单只剩原生那几档——用户每次进来都该看到「为什么」，
  // 以及一条去装的入口。toast 只在本次会话第一次探测到时弹一次，那不是提示，
  // 只是「刚发现」的回执。
  //
  // 订阅而不是 getState：探测结果异步到达，用 getState 时这一页不会跟着重渲染。
  const sandbox = useAppStore((s) => s.sandbox);
  const sandboxMissing = sandbox?.available === false;
  // 托管运行时（Node.js + Python）缺失：内置浏览器与 Office 会静默不可用
  // （它们的工具还在列表里，调用时报「找不到 node」）。与沙箱那条同形态——
  // 说的都是「环境少了一块，某个能力已经退化」，而不是「有个操作失败了」。
  const runtimesMissing = useAppStore((s) => s.runtimesMissing);
  const runtimesOutdated = useAppStore((s) => s.runtimesOutdated);

  // cwd 不在任何授权工作区里：没有进程、没有连接，所以单独一条横幅说清原因 +
  // 一个「添加为工作区」。见 store 的 `blocked`。
  //
  // **这一页没有任何连接横幅**：打开一条对话不再起进程（见 store 的
  // `openConversation`），所以「连不上」不是这里会遇到的常态——进程要么在发消息时
  // 刚起、要么压根没起。`closed` 是「这条对话的进程没在跑」，那是**正常状态**
  // （用户只是打开看历史），不是错误；要跑就发一条消息。
  const blocked = activeId ? blockedRef[activeId] : undefined;
  const state = activeId ? (states[activeId] ?? session?.state ?? "idle") : "idle";
  const busy = state === "busy";
  // 本回合的起点取「最后一条用户消息的时间」：local 插入与转录回放都带时间戳，
  // 不再另存一份「回合开始时间」，免得重连、切对话后两份状态对不上。
  // **插话不是起点**：它并进当前回合（与 `lib/process.turnSpans` 同一套锚点），
  // 按它算会让计时在插一句之后倒回去，像「刚才等的那几十秒白等了」。
  // **唤醒通知是本轮的起点**：子代理回报之后主任务重新开工，那一轮从「子代理已返回」
  // 那一刻起算；按上一条人类消息算的话，计时行会把等待子代理的那十几分钟也报成
  // 「这一轮跑了多久」。
  const turnStartedAt = useMemo(() => {
    if (!busy) return 0;
    for (let i = itemList.length - 1; i >= 0; i -= 1) {
      const it = itemList[i];
      if (isTurnHead(it)) return it.ts;
    }
    return 0;
  }, [busy, itemList]);
  // 有工具正在跑时不算「上游不响应」：本地命令、子代理、MCP 调用都在自己这边耗时间，
  // CLI 那时本来就不会发上游帧（`tool_progress` 是它的进度，不是上游的字节）。
  // 只看「最后一条帧」，一个跑了 3 分钟的 bash 会被误报成「上游 180s 没有响应」。
  const waitingUpstream = useMemo(() => runningTool(itemList) === undefined, [itemList]);
  const title = session || conversation
    ? conversationTitle(conversation?.title, itemList, locale, conversation?.messages ?? 0)
    : t("新对话", "New chat");

  // 标题栏跟着这一页的名字走，**包括新对话页**：没有进程时旧写法回落到品牌名
  // 「Claude Code」，于是刚点「新建对话」看到的页头/标签页是产品名，而不是
  // 「新对话」——与居中页面上那句「新对话」自相矛盾（`title` 那边已经算好了）。
  useEffect(() => {
    document.title = title;
  }, [title]);

  // 只认 store 里的 perms：回复成功才会从那里删掉，失败时卡片保留。
  // 组件里再存一份 dismissed 曾导致「跨会话共享 request_id 就永久吞掉新审批」。
  const pending = activeId ? (perms[activeId] ?? []) : [];

  // 别的对话在等审批（当前这条除外）。`attention` 覆盖「从没打开过」的那些：
  // 定时任务投递的、别的设备上新建的对话，本机一条会话事件都不会收到。
  const attention = useAppStore((s) => s.attention);
  const waiting = useMemo(
    () => waitingConversations({ conversations, activeId, perms, attention, locale }),
    [conversations, activeId, perms, attention, locale],
  );
  // 横幅的三段（固定前文 / 标题 / 固定后文）：标题可以被省略，固定文案不能。
  const firstWaiting = waiting[0];
  const notice = useMemo(() => waitingNoticeParts(waiting, locale), [waiting, locale]);

  /**
   * 收起的模型提问按 request_id 记，**状态放在这一层**：
   *
   * 收起之后它要离开浮层、进文档流（见下面 `collapsedPending`）。浮层是
   * `absolute bottom-full` 盖在消息区上的，收起只是把卡片自己变矮，被盖住的最后几行
   * 正文一行都不会露出来——而「先读上面那段，回头再答」正是收起这个动作的全部目的。
   * 但「这一行占不占消息区的位置」只有布局的拥有者（这里）能决定，卡片自己做不到。
   */
  const [collapsedAsks, setCollapsedAsks] = useState<Record<string, boolean>>({});
  const askCollapsed = (p: PermissionPayload) => p.tool_name === "AskUserQuestion" && collapsedAsks[p.request_id] === true;
  const collapsedPending = pending.filter(askCollapsed);
  const overlayPending = pending.filter((p) => !askCollapsed(p));

  const handleReply = (
    perm: PermissionPayload,
    opts: { allow: boolean; updatedInput?: unknown; updatedPermissions?: unknown; message?: string },
  ) => {
    if (opts.allow && opts.updatedPermissions && (opts.updatedPermissions as { type?: string }).type === "setMode") {
      const next = (opts.updatedPermissions as { mode?: string }).mode;
      if (next) setPermissionMode(next);
    }
    // 这条提问的收起状态随回包一起丢掉：request_id 是一次性的，留着只是让这张表越来越长。
    setCollapsedAsks((prev) => {
      if (!(perm.request_id in prev)) return prev;
      const next = { ...prev };
      delete next[perm.request_id];
      return next;
    });
    replyPermission(perm, opts.allow, opts.updatedInput, opts.updatedPermissions, opts.message);
  };

  // 当前权限模式以会话为准：CLI 报上来的值存在 store.modes（模型自己 ExitPlanMode、
  // 切模式回包被拒、重开后进程换了模式，都只有 CLI 知道）；没有活着的会话就看默认权限。
  //
  // **必须过 foldReportedMode**：CLI 只会报它认识的原生值（切到「仅查看」时是
  // `dontAsk`），而那一档不在沙箱开启那套集合里，直接给 Select 就是一个列表里
  // 没有的 value——下拉显示不出选中项（截图复现过）。
  //
  // `wanted` 必须是**这条对话自己的**档位（`conversation.permission_mode`），
  // 不是设置里的全局默认。两者本来就允许不同——默认只决定新建时用哪一档。
  // 用全局默认的话，在 A 里选「仅查看」而全局默认是别的档时，折不出来、
  // 选中项就空了（用户截图报的正是这个）。
  //
  // 新对话页（草稿态、还没有 id）另有一份**临时选择**（`newChatPermission`）：
  // 用户在那一页上换档，只作用于这一次新建，不写设置（见 `setPermissionMode`）。
  // 没有它的话，这一页上换过的档位在 UI 上无处可读，下拉会退回设置里的默认值。
  //
  // 两份默认里该取哪一份由沙箱**开关**决定（`newSessionPermissionMode`）：关掉
  // 沙箱后 `settings.permission_mode` 里躺着的 `workspaceEdit` 无从兑现，拿它当
  // 默认会显示成回落值、而下一次新建仍按它起。缺依赖是另一回事——那由下面
  // `resolvePermissionMode` 的可用性回落兜住，不该把用户为沙箱那套选的档位
  // 换成另一套的名字。
  const sandboxOn = settings?.sandbox_enabled ?? true;
  const usable = sandboxModesUsable(sandboxOn, sandbox?.available);
  const autoModeOn = settings?.auto_mode_enabled ?? false;
  const wantedMode = conversation?.permission_mode;
  const draftWanted = newChat && activeId === null ? newChatPermission : null;
  const defaultMode = newSessionPermissionMode(settings, sandboxOn);
  // 自动审查开关关掉后，草稿上遗留的 auto 选择不能再起新会话；已有对话的 auto 记录
  // 仍按真实档位显示（进程跑的就是它），用户可自行切走。
  const effectiveDraft = draftWanted === "auto" && !autoModeOn ? null : draftWanted;
  const mode = activeId
    ? foldReportedMode(modes[activeId] ?? init?.current_permission_mode, wantedMode) || wantedMode || defaultMode || ""
    : effectiveDraft || defaultMode || "";
  // 最后再按**当前可用的那套集合**回落一次：沙箱被关掉（或依赖没装上）之后，
  // 一条老对话记录里仍可能是 `workspaceEdit` / `readOnly`，而菜单里已经没有它们
  // ——`Select` 拿到列表外的 value 就不显示选中项，下拉看上去是空的。
  //
  // 回落只影响**显示**，不回写记录：用户把沙箱关掉之后再打开，这条对话仍然按它
  // 原来那一档起来（那才是他当初的选择）。
  const shownMode = resolvePermissionMode(mode, usable, autoModeOn);

  const modelOptions = useMemo(() => modelOptionsFromSettings(settings), [settings]);
  /**
   * 这条对话用的模型。
   *
   * **已有对话读它自己那一份**（进程报的 → conversations.json 里的记录），不是设置里的
   * 全局 `selected`——后者只决定**新建对话**用哪个模型。读全局的话，在 A 里换一次模型，
   * 列表里每一条对话的输入框都会跟着显示新模型（用户报的「所有对话的模型都同步切换」）。
   *
   * 新对话页（还没开始、也没有存活进程）才用全局那份：它就是「新建时用哪一档」的入口。
   */
  const conversationSelection =
    !newChat && conversation
      ? {
          provider: conversation.provider ?? "",
          model: conversation.model ?? "",
          effort: conversation.effort ?? "",
        }
      : null;
  const ownSelection = liveSession
    ? {
        // 进程报的是事实；缺项（老记录 / 会话创建时还没选模型）才拿记录补。
        provider: liveSession.provider || conversationSelection?.provider || "",
        model: liveSession.model || conversationSelection?.model || "",
        effort: liveSession.effort ?? conversationSelection?.effort ?? "",
      }
    : conversationSelection;
  const selected = ownSelection ?? settings?.selected;
  const selectedKey = selected && selected.provider && selected.model ? `${selected.provider}/${selected.model}` : "";
  const selectedOption = findOption(modelOptions, selected?.provider ?? "", selected?.model ?? "");
  const selectedEffort = effortFor(selectedOption?.spec, selected?.effort);

  /** 提供商显示名（找不到就用 id）：确认框里要让人认得出是从哪家换到哪家。 */
  const providerName = (id?: string) => {
    if (!id) return t("未选择", "None");
    return modelOptions.find((o) => o.provider === id)?.providerName || id;
  };

  /** 档位显示名（空串是「默认」）。 */
  const effortLabel = (effort: string) => effortName(effort) || t("默认", "Default");

  /**
   * 跨提供商切换必须重启进程：地址与密钥在进程启动时通过环境变量固定，CLI 没有
   * 能改它们的控制请求。对话 id 与转录不变（`restartSession` 按同一 id resume），
   * 但正在进行的一轮会被中断，所以这一步要二次确认。
   */
  const confirmProviderRestart = (from: string | undefined, to: string) =>
    askConfirm({
      title: t("切换提供商", "Switch provider"),
      message: busy
        ? t(
            `当前会话的进程是用「${providerName(from)}」启动的，切换到「${providerName(to)}」需要重启 claude 进程才能生效。对话记录与上下文都会保留，正在进行的一轮会被中断。`,
            `This session was started with "${providerName(from)}"; switching to "${providerName(to)}" requires restarting the claude process. The conversation and its context are kept, but a running turn will be interrupted.`,
          )
        : t(
            `当前会话的进程是用「${providerName(from)}」启动的，切换到「${providerName(to)}」需要重启 claude 进程才能生效。对话记录与上下文都会保留。`,
            `This session was started with "${providerName(from)}"; switching to "${providerName(to)}" requires restarting the claude process. The conversation and its context are kept.`,
          ),
      confirmText: t("重启并切换", "Restart and switch"),
    });

  /**
   * 推理等级同样只在进程启动时固定（CLI 没有 `set_effort`），要生效只能重启进程。
   *
   * **不能像以前那样「等这一轮结束自动重开」**：档位是全局设置，延迟重开是逐会话的
   * 状态，两者一叠加，在 A 里改完档位之后 B 的底栏也会挂上一条「将在重开会话后生效」
   * 的提示（截图复现过）。所以和切提供商一样：确认就立刻重开，不确认就什么都不改。
   */
  const confirmEffortRestart = (from: string, to: string) =>
    askConfirm({
      title: t("切换推理等级", "Switch reasoning level"),
      message: busy
        ? t(
            `推理等级从「${effortLabel(from)}」改到「${effortLabel(to)}」需要重启 claude 进程才能生效。对话记录与上下文都会保留，正在进行的一轮会被中断。`,
            `Changing the reasoning level from "${effortLabel(from)}" to "${effortLabel(to)}" requires restarting the claude process. The conversation and its context are kept, but a running turn will be interrupted.`,
          )
        : t(
            `推理等级从「${effortLabel(from)}」改到「${effortLabel(to)}」需要重启 claude 进程才能生效。对话记录与上下文都会保留。`,
            `Changing the reasoning level from "${effortLabel(from)}" to "${effortLabel(to)}" requires restarting the claude process. The conversation and its context are kept.`,
          ),
      confirmText: t("重启并切换", "Restart and switch"),
    });

  /**
   * 换模型之后要重启进程才能让新的上下文窗口 / 最大输出生效。
   *
   * 这两个容量是进程启动参数（`settings.Env()` 里的 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`
   * 与 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`），CLI 没有能改它们的控制请求。不重启的话，
   * 同一提供商内换模型只是换了个模型名：CLI 仍按旧模型的窗口决定什么时候压缩，
   * `modelUsage.contextWindow` 也照旧报旧值——界面上的「已用 / 窗口」分母是老的，
   * 占用百分比与压缩时机一起错。所以和切档位一样，确认即重开。
   */
  const confirmCapacityRestart = (from: ModelSpec | undefined, to: ModelSpec | undefined) => {
    // 只写数字、不重复「窗口」：文案里已经说了「容量」，两边都补前缀会读成
    // 「窗口 200K → 窗口 1M」。最大输出同时声明时才单独标出来（它是另一个变量）。
    // 用 `formatTokens`（展示口径，可近似）而不是输入框的 `formatCapacity`：
    // 后者为了回显不漂移会把非整千的值原样写出来（1024000），这里是在讲给人听，
    // 跟底栏的「已用 / 窗口」保持同一套写法。
    const capacity = (spec: ModelSpec | undefined) => {
      const parts = [spec?.context_window ? formatTokens(spec.context_window) : ""];
      const out = spec?.max_output_tokens ? formatTokens(spec.max_output_tokens) : "";
      if (out) parts.push(t(`输出 ${out}`, `output ${out}`));
      return parts.filter(Boolean).join(" / ") || t("未声明", "not declared");
    };
    return askConfirm({
      title: t("切换模型", "Switch model"),
      message: busy
        ? t(
            `新模型的容量（${capacity(from)} → ${capacity(to)}）需要重启 claude 进程才能生效。对话记录与上下文都会保留，正在进行的一轮会被中断。`,
            `The new model's capacity (${capacity(from)} → ${capacity(to)}) requires restarting the claude process. The conversation and its context are kept, but a running turn will be interrupted.`,
          )
        : t(
            `新模型的容量（${capacity(from)} → ${capacity(to)}）需要重启 claude 进程才能生效。对话记录与上下文都会保留。`,
            `The new model's capacity (${capacity(from)} → ${capacity(to)}) requires restarting the claude process. The conversation and its context are kept.`,
          ),
      confirmText: t("重启并切换", "Restart and switch"),
    });
  };

  /**
   * 「添加为工作区」：把这条对话的 cwd 登记成授权目录，然后重新打开它。
   *
   * 走 store 的 `authorizeWorkspace`（探测 → 写不进去才请飞牛授权 → 登记），与
   * 历史记录页同一套；成功后 `openConversation` 会把 `blocked` 撤掉（历史本来就在
   * 屏幕上，进程仍然等用户发消息时才起）。
   * 失败原因**只说一次**：飞牛授权被取消 / 宿主报错由这里 toast，登记本身失败时
   * `addWorkspace` 已经把原因写进全局错误条（`shown`），这里安静收场。
   */
  const adoptBlockedCwd = async (path: string) => {
    const res = await authorizeWorkspace(path);
    if (res.state === "denied") {
      if (!res.shown) showToast(res.reason ?? t("添加工作区失败", "Failed to add the workspace"));
      return;
    }
    if (activeId) await openConversation(activeId, true);
  };

  const canSend = Boolean(activeId || currentWorkspace);
  const disabled = starting || !canSend;
  /**
   * 发送被挡住的原因——**只有「目录未授权」这一种**。
   *
   * 以前还包含「WS 没连上」，因为打开对话就会起进程、连接状态决定能不能写 stdin。
   * 现在打开对话不起进程（见 store 的 `openConversation`），`conns[id]` 缺席是
   * **常态**：进程要么还没起、要么起于发消息那一刻。那时发送必须**可点**——点下去
   * `sendPrompt` 会先 `startSession` 再发。按连接状态禁用等于「永远发不出第一条消息」。
   */
  const sendBlocked = Boolean(activeId) && Boolean(blocked);
  /**
   * 「为什么发不出去」的那句话。**只有真挡住发送时才说**：`sendBlocked` 只认目录未授权，
   * 所以这里也只可能是那一句。进程没在跑不是理由（发送会自动把它拉起来），写成
   * 提示会让用户以为要先做点什么。
   */
  const connHint = blocked ? blocked.text : undefined;
  const placeholder = !currentWorkspace
    ? t("先添加一个工作区", "Add a workspace first")
    : starting
      ? t("正在启动 Claude…", "Starting Claude…")
      : newChat
        ? t("输入消息即可开始", "Type a message to start")
        : sendBlocked
          ? connHint
          : undefined;

  /**
   * 底栏那三格统计（轮数 / 工具数 / 事件数）与「最后一条 result 上的用量」。
   *
   * 以前是四趟独立扫描（`filter` 两次、`[...itemList].reverse()` 一次、再加上
   * `itemList.length`），每来一帧流式增量就全跑一遍。合成一趟、并用 `useMemo`
   * 挂在 `itemList` 上：流式追加只改数组里最后一条对象，`itemList` 的引用变了，
   * 但这一趟本来就该重算（长度在变）；真正省下的是**别的会话的帧**——
   * `itemList` 现在只订阅当前会话，别的会话动它时这里一次都不进。
   *
   * **轮数不在这里数**（见下面那行 `turns`）：它要走整份轮清单，与分页无关。
   * 工具数与事件数只能数已加载的部分（后端没有整份投影），翻更早的页时会涨——
   * 这两个数本来就是「这一页里有什么」的性质，不是会话统量。
   */
  const stats = useMemo(() => {
    let tools = 0;
    let lastResult: UsageSnapshot | undefined;
    for (const it of itemList) {
      if (it.kind === "tool") tools += 1;
      // **最后一条 result 说了算**，哪怕它没带 usage 也要覆盖掉前面那条——
      // 与原来的 `[...itemList].reverse().find(i => i.kind === "result")?.usage`
      // 逐字等价。`applyResult` 里 `usage` 是可能为 undefined 的（上游没给数），
      // 写成「最后一条带 usage 的 result」会在这种情况下退回去拿更早那一轮的数，
      // 底栏就会显示一份已经过时的用量。
      if (it.kind === "result") lastResult = it.usage;
    }
    return { tools, events: itemList.length, lastResultUsage: lastResult };
  }, [itemList]);

  // 用量只显示 host 投影（经 conversation.usage / snapshot / transcript 下发，
  // 见 backend usage_state.go）；仅在投影缺席时退回最后一条 result 挂的那份。
  const liveUsage = activeId ? usage[activeId] : undefined;
  /**
   * 上下文窗口取**当前这个模型在设置里声明的那个**，CLI 报的作兜底。
   *
   * 优先级反过来（CLI 优先）会有一个用户看得见的 bug：窗口是进程启动参数
   * （`CLAUDE_CODE_MAX_CONTEXT_TOKENS`，见 `settings.Env()`），同一提供商内换模型走的是
   * `set_model` 热切换，进程环境不跟着变，CLI 会一直报旧模型的窗口——界面上就是
   * 「换了模型，上下文占用的分母还是老的」。快照还会随对话存进 `conversations.json`，
   * 刷新之后照样是旧值。声明值代表用户此刻的选择，它才是该显示的那个数。
   *
   * 没声明时（大多数第三方模型）仍旧用 CLI 给的：那是它对模型名的判断，比我们准。
   */
  const windowFromSettings = selectedOption?.spec.context_window;
  const base = liveUsage ?? stats.lastResultUsage;
  const snap = base && windowFromSettings ? { ...base, contextWindow: windowFromSettings } : base;
  // 「轮」用轮锚点数：重开对话时转录里没有 result 行，用 result 计数会归零。
  // **插话不算一轮**（与 `lib/turns.turnsOf`、`lib/process.turnSpans` 同一套锚点）：
  // 它并进当前回合，算进去的话底栏写着「2 轮」、右侧刻度却只有一格。
  // **后台任务的唤醒通知算一轮**：CLI 自己就这么记（turnPosition.turnIndex 递增），
  // 不算的话等待子代理的三段会被并进上一轮，底栏轮数与收起行就对不上。
  //
  // **轮数取整份轮清单，不是数已加载的 `items`**（见 `lib/turns.totalTurnCount`）：
  // 回放只下发尾部几轮，数 `items` 的话底栏永远是「8 轮」，要往上翻才一格一格涨；
  // 而同一个界面的轨迹面板报的是整份的轮数，两处对不上（用户截图报的正是这个）。
  // 与「会话累计 token」同一条规矩：能整份下发的整量，就别拿这一页算。
  const { tools, events } = stats;
  const turns = useMemo(() => totalTurnCount(turnOutline, itemList), [turnOutline, itemList]);

  /**
   * 繁忙时那行提示的措辞：Enter 与 Ctrl/⌘+Enter 各用一档（哪一档在 `busyEnter` 里）。
   *
   * 只有桌面端看得到这一格：手机上没有键盘组合键可打，说了也是「按不到的键」。
   */
  const busyHint =
    busyEnter === "steer"
      ? {
          chord: "Enter 插话 · Ctrl+Enter 排队",
          chordEn: "Enter steers · Ctrl+Enter queues",
        }
      : {
          chord: "Enter 排队 · Ctrl+Enter 立即插话",
          chordEn: "Enter queues · Ctrl+Enter interjects",
        };

  const footer = (
    <>
      {/* 左边这格是操作提示，**手机上整格不渲染**（`hidden sm:inline`）：手机上没有键盘
          组合键，提示说的是「回车在做什么」，而那里回车是换行；「正在启动 / N 条待发送」
          也各有别的出口（输入框占位文字、待发送那一栏自己就写着条数）。留着的结果是
          底栏左边一段小字、右边用量挤在角落，两侧都不好看——现在手机上这一行只剩用量，
          居中放大（见 `Composer` 的 footer 容器）。
          `min-w-0` + truncate 是桌面端要的：没有 `min-w-0` 时 flex 子项按内容宽度撑开，
          右侧用量行会被挤出屏幕。 */}
      <span className="hidden min-w-0 flex-1 truncate sm:inline">
        {starting ? t("正在启动 Claude…", "Starting Claude…")
          : busy ? (
              // 「Claude 正在工作」不写：这一行左边是操作提示、右边是用量，而「在不在跑」
              // 已经由上面的计时行（少女祈祷中）和发送键的形态说清楚了，再挂一遍只是噪音。
              t(
                queued.length > 0 ? `${queued.length} 条待发送 · ${busyHint.chord}` : busyHint.chord,
                queued.length > 0 ? `${queued.length} queued · ${busyHint.chordEn}` : busyHint.chordEn,
              )
            ) : (
              t("Enter 发送 · Shift+Enter 换行", "Enter to send · Shift+Enter for newline")
            )}
      </span>
      {/* 轮数 / 总量 / 速度 / 占用**整块一个按钮**（见 UsageStats）：以前只有那颗小圈能点，
          想看一眼总数得先瞄准右边，点偏了没反应。 */}
      <span className="flex shrink-0 items-center">
        <UsageStats snap={snap} turns={turns} tools={tools} events={events} />
      </span>
    </>
  );

  // 「在飞牛打开工作区」：目标是会话所属的工作区根目录（最长匹配），
  // 没有会话时退回落当前工作区。端口访问 / 不在宿主里时按钮不出现——
  // 那两种情况下函数调用只会得到「当前不在飞牛宿主中」。
  const revealPath = session ? workspaceFor(session.cwd, workspaces) || session.cwd : currentWorkspace;
  const showReveal = canRevealInFnos({ path: revealPath, channel: info?.channel, inHost: fnosHostAvailable() });

  /** 导出原始日志：zip 里是 claude 自己写的转录（含子代理），不经后端二次加工。 */
  const downloadSession = async (): Promise<boolean> => {
    if (!session) return false;
    try {
      await downloadFile(
        `/api/history/export?id=${encodeURIComponent(session.id)}`,
        sessionLogName(session.id),
      );
      return true;
    } catch {
      return false;
    }
  };

  const copySession = async (): Promise<boolean> => {
    if (!session) return false;
    const markdown = sessionToMarkdown({
      title,
      cwd: session.cwd,
      items: itemList,
      locale,
    });
    return copyText(markdown);
  };

  return (
    <MarkdownMediaContext.Provider value={media}>
    <MarkdownLinkContext.Provider value={openLinkInBrowser}>
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <TopBar
        session={session}
        subagents={subs}
        onOpenSubagent={showSubagent}
        backgroundTasks={bgTasks}
        onStopTask={stopTask}
        title={title}
        // 页头那枚只读模式标签的取值：**已有对话**才给。新对话页不给——那里已有
        // `ModePicker`（用户的**选择**），页头再写一份就是同一件事两个来源，而它们
        // 此刻正好可能不同（胶囊刚改、进程还没重开）。
        // 取法沿用「记录优先、再落到进程报的」：与列表接口、`/` 指令过滤同一套口径。
        mode={newChat ? undefined : (conversation?.mode ?? liveSession?.mode)}
        onToggleSidebar={onToggleSidebar}
        onDownloadSession={downloadSession}
        onCopySession={copySession}
        rightOpen={rightOpen}
        onToggleRight={onToggleRight}
        showReveal={showReveal}
        onRevealWorkspace={() => void openWorkspaceInFiles(revealPath)}
      />

      {/* cwd 未授权：**不是**断线。这类对话（测试期留下的、工作区被移除之后的历史）
          发消息时 `POST /api/session` 必然 403，进程起不来——不说这一条的话，用户
          只会看到「发送失败」，界面里没有任何可点的东西。
          只给一个入口：把目录登记成工作区（走与历史记录页同一套探测 / 飞牛授权），
          登记完照常打开。**不自动登记**：点开一条旧对话就把目录加回白名单
          等于绕过用户的意图，这个按钮才是最清楚的问法。 */}
      {activeId && blocked && (
        <div className="flex shrink-0 items-center gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 chat-tertiary text-warn md:px-4 dark:border-amber-900/50 dark:bg-amber-950/25">
          <IconAlert size={13} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate" title={blocked.cwd}>
            {blocked.text}
            <span className="ml-1 opacity-70">{blocked.cwd}</span>
          </span>
          <button
            type="button"
            onClick={() => void adoptBlockedCwd(blocked.cwd)}
            disabled={starting || workspaceBusy}
            className="ml-auto flex shrink-0 items-center gap-1 rounded-full border border-current/20 px-2 py-0.5 font-medium hover:bg-black/5 disabled:opacity-50"
          >
            {t("添加为工作区", "Add as workspace")}
          </button>
        </div>
      )}

      {/* 别的对话卡在审批/提问上（当前打开的不是那一条）。与上面几条的分工：
          上面几条说的都是**这一条**对话出了什么事，这一条说的是「别处有人在等你」。
          用横幅而不是 toast：审批挂起时 CLI 不会超时，空闲回收也不碰 busy 的会话
          （见 backend AGENTS 4.19.1）——它一直卡着，提示也必须一直在，而 toast
          几秒就没了，等于没说。
          **不做自动跳转**：切走用户正在看的对话是打断，给一个按钮由他自己决定。
          也不给关闭键：关掉之后这条事实仍然成立（审批还在等），收掉它只会让人以为
          已经处理过了。 */}
      {/* 两个条件其实等价（`notice` 只在列表非空时非空），并列写是为了让 TS 收窄
          `firstWaiting`，省掉下面的非空断言。 */}
      {notice && firstWaiting && (
        <div className="flex shrink-0 items-center gap-2 border-b border-brand/30 bg-brand-soft px-3 py-1.5 chat-tertiary text-brand md:px-4">
          <IconAlert size={13} className="shrink-0" />
          {/* 三段分开排：只有**标题**那一段让位（`min-w-0 truncate`），
              前后的固定文案 `shrink-0`。整句一起 `truncate` 时，标题（首条用户消息，
              最长 48 字）会把固定文案吃掉，横幅变成一句没说完的话——看不出它在等什么
              （见 `lib/attention.waitingNoticeParts`）。固定文案本身也刻意写得短：
              它占的每一像素都是从标题里扣的。 */}
          <span className="flex min-w-0 flex-1 items-baseline">
            <span className="shrink-0">{notice.lead}</span>
            <span className="min-w-0 truncate" title={firstWaiting.title}>
              {notice.title}
            </span>
            <span className="shrink-0">{notice.trail}</span>
          </span>
          <button
            type="button"
            onClick={() => void openConversation(firstWaiting.id)}
            className="ml-auto flex shrink-0 items-center gap-1 rounded-full border border-current/20 px-2 py-0.5 font-medium hover:bg-brand/10"
          >
            {t("过去处理", "Open")}
          </button>
        </div>
      )}

      {/* `settling`（历史回放中）：消息区**照样占位**（`flex-1` 的空盒子），只是不画
          消息——既不摆居中 hero（那是有内容旧对话的错误结论），也不摆 MessageList
          （它会显示「开始新的对话」这句同样错误的话）。
          **占位这一格不能省**：贴底布局靠它把输入框推到底部，不渲染的话输入框会直接
          贴在页头下面（「打开历史对话，输入框跑到最上面」正是这么来的）。
          回放期间**给一句话**（`HistoryLoading`，延迟 200ms 才出现）：一条 6 MB 的
          转录要等本机读盘 + 传输 + 归化，端口通道还没有前置 nginx 压缩，这段白等
          以前是彻底无声的。快过 200ms 的不显示，避免每次打开都闪一下。 */}
      {activeId && !newChat && (
        <div className="min-h-0 flex-1 overflow-hidden" ref={quoteScope}>
          {settling ? (
            <HistoryLoading />
          ) : (
            /* 工具卡片里的文件路径：登记请求 + **打开右侧栏**。只登记不打开的话，
               侧栏收着时没有人消费那条请求（`RightSidebarDock` 要 open 才挂载），
               用户点了一个看起来能点的路径却什么都没发生。 */
            <ToolOpenFileContext.Provider value={openFileInSidebar}>
              <OpenReviewContext.Provider value={openReviewInSidebar}>
                <ToolEditDiffContext.Provider value={openEditDiffInSidebar}>
                  <OpenTimelineContext.Provider value={openTimelineInSidebar}>
                    <MessageList items={itemList} resetKey={activeId ?? undefined} empty={t("开始新的对话", "Start a new conversation")} />
                  </OpenTimelineContext.Provider>
                </ToolEditDiffContext.Provider>
              </OpenReviewContext.Provider>
            </ToolOpenFileContext.Provider>
          )}
        </div>
      )}

      {/* 沙箱依赖缺失：常驻在页面最上方，与下面那条 MCP 横幅同一形态（一行正文、
          不给关闭键）。它说的是「环境少了一个可执行文件」，而权限菜单已经因此退出
          原生那几档——不说清的话，用户只会觉得「工作区内修改这个选项怎么没了」。 */}
      {sandboxMissing && (
        <div className="mx-auto flex w-full max-w-[820px] items-start gap-2 px-4 pb-1 chat-tertiary text-warn md:px-6">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0">
            {t(
              "未安装命令沙箱依赖 bubblewrap，工作区内免审批已关闭。请到「设置 → 部署」里安装。",
              "The command sandbox dependency bubblewrap is not installed, so workspace auto-approval is off. Install it under Settings → Deploy.",
            )}
          </span>
        </div>
      )}

      {/* 托管运行时缺失：常驻在沙箱那条下面，同样一行正文、不给关闭键。
          为什么必须常驻：用户看不到「浏览器打不开」「Office 生成不了」的**原因**，
          只会以为工具坏了。而这两个能力是装完一次就一直好、卸载之后反复坏的，
          「去设置里装」这句话得一直挂在那儿。 */}
      {runtimesMissing && (
        <div className="mx-auto flex w-full max-w-[820px] items-start gap-2 px-4 pb-1 chat-tertiary text-warn md:px-6">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0">
            {runtimesOutdated
              ? t(
                  "本应用升级后，部分托管运行时需要更新，相关功能暂不可用。请到「设置 → 运行时」或「设置 → MCP」里更新。",
                  "The app was upgraded, so some hosted runtimes need an update and their features are unavailable. Update them under Settings → Runtimes or Settings → MCP.",
                )
              : t(
                  "托管运行时未安装（Node.js / Python）：内置浏览器与 Office 暂不可用。请到「设置 → 运行时」里安装。",
                  "Hosted runtimes (Node.js / Python) are not installed, so the built-in browser and Office are unavailable. Install them under Settings → Runtimes.",
                )}
          </span>
        </div>
      )}

      {/* 这个会话里连不上的 MCP 服务。MCP 是会话启动时连接的，改完配置要重开会话，
          所以这里不给「重试」，只说清是哪个、什么状态。 */}
      {brokenMcp.length > 0 && (
        <div className="mx-auto flex w-full max-w-[820px] items-start gap-2 px-4 pb-1 chat-tertiary text-warn md:px-6">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0">
            {t(
              `${brokenMcp.map((s) => `${s.name}（${s.status}）`).join("、")} 未连接，这些服务提供的工具本会话不可用。改完配置需要重开会话。`,
              `${brokenMcp.map((s) => `${s.name} (${s.status})`).join(", ")} not connected; their tools are unavailable in this session. Reopen the session after fixing the config.`,
            )}
          </span>
        </div>
      )}

      {/* 新对话（含刚点「新对话」、一条消息都没发的空会话）：输入框居中（参照 DSH
          的新对话页），上方是品牌与工作区选择器；已经有消息时才回到贴底布局。
          历史回放中（`settling`）**也用贴底那一套**：居中外壳会在回放结束时把输入框
          从页面正中甩到最下面，而回放往往只有几十毫秒，那一跳比什么都显眼。 */}
      <div
        className={
          centered
            ? "dsh-scroll relative flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-[calc(var(--ccweb-safe-bottom)+24px)] pt-6 md:px-6"
            : "relative shrink-0 px-3 pb-[calc(var(--ccweb-safe-bottom)+8px)] pt-2 md:px-6 md:pb-4"
        }
      >
        {/* 新对话页的背景人像：一张立绘转出来的点阵（`HeroDotsBackdrop`）。
            只在新对话页出现——已经有消息时它是噪音，而且消息区是滚动容器，
            绝对定位的背景会跟着内容跑。 */}
        {newChat ? <HeroDotsBackdrop /> : null}
        {/* 待审批 / 提问卡片吸附在输入框上方并**覆盖**对话区（不再占布局高度）。
            新对话页不会有待审批：还没有回合就不会有 can_use_tool，所以这里不必为
            「居中输入框」的布局单独算位置（真出现时这张卡会贴在容器上沿之外，不会被看到）。
            卡片一出现就把消息区顶上去会让正在读的位置跳一下，长卡片（模型提问最多 4 题）
            还会把输入框挤出屏幕。外层 pointer-events-none，只有卡片本身接收点击/滚轮，
            空白处的点击照常落到下面的消息上。

            **收起成一行标题的提问除外**（`collapsedPending`，下面单独渲染）：浮层不占
            高度，卡片收得再矮，被压在下面的那几行正文照样看不见——而「收起先读上面那段」
            正是这个动作的目的。收起态的卡片改成一枚正文流里的贴底横条。 */}
        {overlayPending.length > 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-full z-20 px-3 pb-2 md:px-6">
            <div className="thin-scroll mx-auto max-h-[64dvh] w-full max-w-[820px] overflow-y-auto">
              {/* 审批卡里的文件路径也要能点开（`Read` / `Edit` / `Write` 的审批就是
                  「要不要动这个文件」）——**这一层必须自己提供两个 context**：
                  它挂在 `MessageList` 之外，而 `ToolCwdContext` 是 `MessageList` 内部
                  提供的。不给的话路径只能显示、点不动，而这两项的其余用法一字不差。 */}
              <ToolCwdContext.Provider value={session?.cwd ?? ""}>
              <ToolOpenFileContext.Provider value={openFileInSidebar}>
              <div className="pointer-events-auto space-y-2">
                {overlayPending.map((p) =>
                  // 提问不是审批：它有自己的翻页 / 单选多选 / 提交自检（见 AskUserQuestionPanel）。
                  // 结构解析失败时那张卡片自己回落到通用审批面板。
                  p.tool_name === "AskUserQuestion" ? (
                    <AskUserQuestionPanel
                      key={p.request_id}
                      perm={p}
                      collapsed={false}
                      onToggleCollapsed={(v) => setCollapsedAsks((prev) => ({ ...prev, [p.request_id]: v }))}
                      onReply={(opts) => handleReply(p, opts)}
                    />
                  ) : (
                    <PermissionPanel key={p.request_id} perm={p} onReply={(opts) => handleReply(p, opts)} />
                  ),
                )}
              </div>
              </ToolOpenFileContext.Provider>
              </ToolCwdContext.Provider>
            </div>
          </div>
        )}
        {/* 收起态的提问：**进文档流**，占住输入框上方这一行，正文不再被压住。
            与浮层同一套卡片组件，只是 `collapsed` 受控为 true——草稿、页码都在 progress
            里，点一下「展开」就回到浮层（那里才有 64dvh 的高度预算）。 */}
        {collapsedPending.length > 0 && (
          <div className="mx-auto mb-1.5 w-full max-w-[820px] space-y-2">
            {collapsedPending.map((p) => (
              <AskUserQuestionPanel
                key={p.request_id}
                perm={p}
                collapsed
                onToggleCollapsed={(v) => setCollapsedAsks((prev) => ({ ...prev, [p.request_id]: v }))}
                onReply={(opts) => handleReply(p, opts)}
              />
            ))}
          </div>
        )}
        <div className="mx-auto my-auto w-full max-w-[820px]">
          {newChat && (
            <div className="mb-6 flex flex-col items-center gap-2 text-center">
              <div className="flex items-center justify-center gap-2.5">
                <BrandMark size={HERO_MARK_SIZE} />
                {/* 顶栏在没有会话时已经写着产品名，这里再写一遍会重复，所以摆一句口号
                    （对齐 DSH 新对话页的「探索未知之境」）。它不承担信息职责——下面那行
                    副标题只在「还没有授权目录」时出现，其余状态由输入框的占位符说。 */}
                <span className="text-[21px] font-semibold tracking-tight text-ink">{t("前往思想前沿", "Toward the frontier of thought")}</span>
                {/* 右侧留一块与左侧图标等宽的空位。要居中看的是**标题**（它得和下面的
                    输入框、工作区选择器落在同一条中轴上），不是「图标 + 标题」这个整体：
                    只让整体居中，标题就被图标推右半个图标宽，看上去偏了。这块空位与
                    左边的图标对称，标题自然回到中轴，图标仍旧贴在它左侧。 */}
                <span aria-hidden="true" className="shrink-0" style={{ width: brandMarkWidth(HERO_MARK_SIZE) }} />
              </div>
              {/* 副标题只在**真的要说一件事**时出现，而这里只剩一件事：还没有授权目录
                  （不说的话用户不知道要先加一个）。另外两种状态都由别处说，这里一个字
                  都不写：正在起进程——输入框占位符与底栏左边已经写着「正在启动 Claude…」；
                  已经就绪——占位符写着「输入消息即可开始」。口号下面空着更好看。 */}
              {!currentWorkspace && (
                <p className="max-w-md chat-secondary leading-relaxed text-muted">
                  {t("授权一个目录作为工作区，Claude 会在其中读写文件、执行命令。", "Authorize a directory as a workspace; Claude will read, write and run commands there.")}
                </p>
              )}
            </div>
          )}

          {newChat && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              {/* 换工作区 = 在该目录开一条新对话：只切当前工作区会让首条消息落到
                  该目录最近的那条旧对话里，用户选了工作区却进了旧对话。
                  `carryDraft`：站在新对话页上，当前草稿（正文/引用/附件）跟着带到
                  目标工作区（对齐 DSH 的 `selectWorkspace`；正文覆盖目标、附件合并）。 */}
              <WorkspacePicker
                workspaces={workspaces}
                current={currentWorkspace}
                disabled={starting}
                onPick={(path) => void startConversationIn(path, { carryDraft: true })}
                onAdd={onAddWorkspace}
              />
              {/* 模式与工作区并排：两者都是「这条对话怎么起」的参数，而且都在对话开始
                  之后就固定下来（模式是 `--bare` 启动参数，CLI 没有能改它的控制请求）。
                  所以它只在这一页出现，已经有消息的对话不给这个入口。 */}
              <ModePicker disabled={starting} />
            </div>
          )}

          {/* 卡片浮在输入框上方时计时器会被它盖住/顶出来，直接不渲染：那行只说明「还在跑」，
              而待审批本身就表示这一轮没结束。 */}
          {!newChat && pending.length === 0 && <TurnTimer startedAt={turnStartedAt} sessionId={activeId} watchSilence={waitingUpstream} className="mb-1.5 px-1" />}

          {/* 时间线开启时用持久任务树的进度条替代 Todo 任务面板（两套任务清单
              同时出现会打架，后端也会挡掉内置 Tasks 工具）。 */}
          {!newChat && timelineEnabled && activeId ? (
            <TimelineDock sessionId={activeId} onOpen={openTimelineInSidebar} />
          ) : null}
          {/* 任务清单贴在输入框上方（对齐 DSH）：模型用 Tasks API 维护的长期任务
              一眼能看到还剩什么，不必去聊天记录里翻 TaskCreate 卡片。 */}
          {!newChat && !timelineEnabled && <TaskPanel items={itemList} />}

          <Composer
            disabled={disabled}
            sendBlocked={sendBlocked}
            connHint={connHint}
            starting={starting}
            // `/` 与「+ → 指令」的候选：内置只认本部署的固定白名单（见
            // `lib/commands.visibleCommands`）。技能这一档分两条路：
            //   - 有 initialize 回包 → 一律以 CLI 为准（它才知道插件技能、MCP 提示词、
            //     `skillOverrides` 关掉了哪些）；
            //   - 还没有回包（新对话页、刚打开的历史对话，进程都还没起）→ 用磁盘上读到的
            //     那一份兜底，否则菜单只剩白名单那几条，用户会以为技能丢了。
            commands={visibleCommands(init?.commands, bareMode, diskSkills)}
            busy={busy}
            queued={queued}
            placeholder={placeholder}
            draftKey={draftKeyFor(activeId, currentWorkspace)}
            modelOptions={modelOptions}
            selectedKey={selectedKey}
            selectedEffort={selectedEffort}
            permissionMode={shownMode}
            // 聊天模式没有文件工具：`@路径` 发出去模型读不到（见 useMention 的 disabled）。
            mentionDisabled={isChatMode(pageMode)}
            // 补全的根跟着会话走：新对话还没 cwd 时用当前工作区（草稿本来就是按它分桶的）。
            cwd={session?.cwd ?? currentWorkspace}
            onSelectModel={(provider, model) => {
              const opt = findOption(modelOptions, provider, model);
              // 新模型也支持当前档位就沿用它；否则回到「默认」（不声明推理等级）。
              const effort = effortFor(opt?.spec, selectedEffort);
              // 跨提供商 = 要换进程启动时的地址/密钥，只能重启（同一对话 id）。
              // 这一步会中断正在跑的一轮，先确认；同一提供商仍然热切换。
              if (liveSession && (liveSession.provider ?? "") !== provider) {
                void (async () => {
                  if (await confirmProviderRestart(liveSession.provider, provider)) {
                    await selectModel(provider, model, effort);
                  }
                })();
                return;
              }
              // 同一提供商，但新模型不支持当前档位 → effort 回落到「默认」，这同样要
              // 重启进程（`--effort` 启动时固定）。别让这条路绕过确认：模型热切换是
              // 无感的，档位变了却是打断这一轮。
              if (liveSession && effortApply(state, liveSession.effort, effort) !== "none") {
                void (async () => {
                  if (await confirmEffortRestart(liveSession.effort ?? "", effort)) {
                    await selectModel(provider, model, effort);
                  }
                })();
                return;
              }
              // 上下文窗口 / 最大输出也是进程启动参数（`CLAUDE_CODE_MAX_*_TOKENS`）。
              // 两个模型对「容量」的声明不一致时热切换只会换模型名，进程仍按旧模型
              // 的窗口判断压缩、`modelUsage.contextWindow` 也照旧报旧值。与档位同理：
              // 先把「要重启」问清楚，别让热切换这条无感的路上悄悄留一个错的分母。
              if (liveSession && capacityApply(state, selectedOption?.spec, opt?.spec) !== "none") {
                void (async () => {
                  if (await confirmCapacityRestart(selectedOption?.spec, opt?.spec)) {
                    await selectModel(provider, model, effort);
                  }
                })();
                return;
              }
              void selectModel(provider, model, effort);
            }}
            onSelectEffort={(effort) => {
              if (!selected?.provider || !selected.model) return;
              // 没有活着的进程（或档位没变）时不用重启：下次打开对话自然按新档位起，
              // 也没必要为一件不会发生的事弹确认框。
              if (!liveSession || effortApply(state, liveSession.effort, effort) === "none") {
                void selectModel(selected.provider, selected.model, effort);
                return;
              }
              // 提供商也变了时，重启本来就会发生：一条确认里说清楚两件事，
              // 不必连弹两个框。
              if ((liveSession.provider ?? "") !== selected.provider) {
                void (async () => {
                  if (await confirmProviderRestart(liveSession.provider, selected.provider)) {
                    await selectModel(selected.provider, selected.model, effort);
                  }
                })();
                return;
              }
              void (async () => {
                if (await confirmEffortRestart(liveSession.effort ?? "", effort)) {
                  await selectModel(selected.provider, selected.model, effort);
                }
              })();
            }}
            onPermissionMode={(m) => setPermissionMode(m)}
            onSend={(text, attachments, opts) => sendPrompt(text, attachments, t("附件：", "File: "), opts)}
            onQueue={(text, attachments) => enqueuePrompt(text, attachments, t("附件：", "File: "))}
            onDropQueued={dropQueued}
            onEditQueued={editQueued}
            onEditingQueued={setEditingQueued}
            onSteerQueued={(qid) => void steerQueued(qid)}
            onInterrupt={interrupt}
            footer={footer}
          />
        </div>
      </div>
    </div>
    {/* 选中对话正文 → 浮出「引用文本」→ 挂成输入卡里的一枚引用 chip（发送时才展开成
        Markdown 引用块）。挂在最外层（不是消息区里）：它 portal 到 body，作用域靠 ref
        传进去。没有活跃会话时不挂——那种时候没有可插入的输入框。 */}
    {activeId && <SelectionQuote scope={quoteScope} disabled={disabled} onQuote={requestQuote} />}
    <ImageLightbox
      // 换图/重开时重置缩放：组件在 src 为空时只 return null，state 还留着
      key={lightbox?.src ?? ""}
      src={lightbox?.src ?? null}
      alt={lightbox?.alt ?? ""}
      rel={lightbox?.rel}
      onClose={() => setLightbox(null)}
      onOpenSidebar={lightbox?.rel === undefined ? undefined : () => {
        openFileInSidebar(lightbox.rel as string);
        setLightbox(null);
      }}
    />
    </MarkdownLinkContext.Provider>
    </MarkdownMediaContext.Provider>
  );
}
