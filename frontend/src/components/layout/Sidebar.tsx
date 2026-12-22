import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useShallow } from "zustand/react/shallow";
import type { ConversationInfo, WorkspaceEntry } from "../../transport/types";
import { baseName, conversationTitle, relativeTime } from "../../lib/labels";
import { conversationSignatures, sigFirstUser, sigItemCount } from "../../lib/titles";
import { forkTitle } from "../../lib/forkTitle";
import { revealOffset, cancelTitleScroll, startTitleScroll } from "../../lib/titleMarquee";
import { isNewChat } from "../../lib/newChat";
import { useLocale, useT } from "../../lib/i18n";
import { canOpenStandalone, fnosInFrame, isFnosApp, standaloneWebUrl } from "../../lib/fnos";
import { runtimeBase } from "../../lib/runtime";
import { ConversationPreview } from "./ConversationPreview";
import { WorkspacePreview } from "./WorkspacePreview";
import { ARCHIVED_NOTICE_EN, ARCHIVED_NOTICE_ZH, belongs, conversationStatus, conversationTime, pinnedFirst, sortByRecent, type ConversationStatus } from "../../lib/conversations";
import { conversationOrigins, originsTitle } from "../../lib/conversationOrigin";
import {
  FLAT_KEY,
  OTHER_KEY,
  SESSION_GROUP_LIMIT,
  applyOrder,
  applyWorkspaceOrder,
  canDrop,
  dropHalf,
  flattenWorkspaceTree,
  loadOrder,
  loadView,
  loadWorkspaceOrder,
  matchArchive,
  movePath,
  moveStep,
  moveTo,
  saveOrder,
  saveView,
  saveWorkspaceOrder,
  type DropHalf,
  type SidebarView,
} from "../../lib/sidebarView";
import { clearDragPreview, startDragPreview } from "../../lib/dragImage";
import { toggleHiddenFeature, useHiddenFeatures, type FeatureKey } from "../../lib/sidebarFeatures";
import {
  syncCurrentWorkspace,
  toggleWorkspaceExpanded,
  useExpandedWorkspaces,
} from "../../lib/workspaceExpand";
import { askConfirm, askPrompt } from "../common/SystemDialogs";
import { copyText } from "../../lib/clipboard";
import { Menu, toggleAnchor, type MenuItem } from "../common/Menu";
import { StateDot } from "../common/StateDot";
import {
  BrandMark,
  IconArchive,
  IconBot,
  IconChevronDown,
  IconChevronUp,
  IconChevronRight,
  IconClock,
  IconClose,
  IconCopy,
  IconDownload,
  IconExternal,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconGauge,
  IconGitBranch,
  IconGlobe,
  IconGrid,
  IconHistory,
  IconMore,
  IconPanel,
  IconPencil,
  IconPin,
  IconPlay,
  IconPlugin,
  IconPlus,
  IconRetry,
  IconSearch,
  IconLogout,
  IconSettings,
  IconSliders,
  IconSpark,
  IconStop,
  IconTrash,
  IconWrench,
} from "../common/Icons";

interface Props {
  /** 移动端抽屉关闭；桌面侧栏不传。 */
  onClose?: () => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onOpenSettings: () => void;
  /** 直接落到「设置 → 部署」，用于左下角的更新提示。 */
  onOpenDeploy?: () => void;
  onAddWorkspace: () => void;
  /**
   * 打开功能区对应的整页视图（插件 / MCP / 技能中心 / 自动化任务 / 历史记录）。
   * 同一个入口再点一次由上层切成「回到对话」。
   */
  onOpenFeature: (feature: FeatureKey) => void;
  /** 当前打开的功能页：入口在原地高亮（对齐 DSH）。 */
  activeFeature?: FeatureKey | null;
  /**
   * 「回到对话区」：点某条对话（含**已经在用的那条**）或「新对话」时调。
   *
   * 不能靠上层观察 `activeId` 变化来推断：点当前那条时 id 没变，回调不会触发；
   * 而后台恢复会话（进程没了 → 重连/新建）也会改 `activeId`，那时用户正在插件页
   * 操作，不该被踢回对话区。所以要挂在动作上，而不是状态上。
   */
  onOpenChat?: () => void;
}

/** 功能区的一个入口。图标给成渲染函数：同一份清单要在 15px 的行内与 18px 的收起态各画一次。 */
interface FeatureEntry {
  key: FeatureKey;
  label: string;
  icon: (size: number) => ReactNode;
  onClick: () => void;
}

interface WorkspaceGroup {
  path: string;
  name: string;
  exists: boolean;
  workspace: WorkspaceEntry | null;
  conversations: ConversationInfo[];
  /** 按工作区树分组时的缩进层级。 */
  depth: number;
}

/** 悬浮概览的主题：会话或工作区（同一时刻只弹一张卡片）。 */
type HoverSubject = { kind: "conv"; conv: ConversationInfo } | { kind: "ws"; group: WorkspaceGroup };
type HoverState = HoverSubject & { anchor: HTMLElement };

/**
 * 「复制 Session ID」暂时下线（**保留实现，不删**，以后再说）。
 *
 * 它复制的是 claude 的 session id：`--resume`、转录文件名、`session-env/<id>/` 都用它，
 * 但它跟 claude 多会话那套「名字 + 6 位 ref」（`ListAgents` / `SendMessage`）不是一套，
 * 粘进对话也不会让模型自己回看，所以当前用途只剩排查/终端接管，先收起来。
 * 要恢复就把开关改成 true（菜单项、`copySessionId` 与它的测试都在）。
 */
const SHOW_COPY_SESSION_ID = false;
/**
 * 触摸拖拽工作区长按多久才激活（毫秒）。
 *
 * 不用「按下就拖」：侧栏在手机上主要靠滑动滚动，按下即拖会把手势全吃掉。
 *
 * **800ms 而不是 300ms**：侧栏在手机上最常见的操作是「按住 → 想一想 → 再滑」，
 * 而长按一旦激活，document 上那条 `touchmove` 的 `preventDefault` 就把整段手势
 * 吃掉了——表现为刚展开一组、手指还按在行上时，忽然怎么划都滚不动，直到松手再来。
 * 300ms 比「按住再滑」的自然停顿还短，所以这个 bug 天天能撞上；800ms 已经明显长于
 * 大多数人的停顿，按下就滑的滚动完全不受影响，真正想拖动排序的人也不差这半秒
 * （松手前还会看到行变暗、拿起了才知道）。
 */
const WS_LONG_PRESS_MS = 800;

interface MenuState {
  id: string;
  anchor: HTMLElement;
}

interface WsMenuState {
  path: string;
  name: string;
  anchor: HTMLElement;
}

/** 手动排序的拖拽状态：拖的是谁（哪一组、是否置顶），以及当前吸附在哪一行的哪半边。 */
interface DragState {
  id: string;
  groupKey: string;
  pinned: boolean;
  over: { id: string; half: DropHalf } | null;
}

export function Sidebar({ onClose, collapsed = false, onToggleCollapse, onOpenSettings, onOpenDeploy, onAddWorkspace, onOpenFeature, activeFeature = null, onOpenChat }: Props) {
  const t = useT();
  const claude = useAppStore((s) => s.claude);
  const authRequired = useAppStore((s) => Boolean(s.info?.auth_required));
  const channel = useAppStore((s) => s.info?.channel);
  const logout = useAppStore((s) => s.logout);
  // 只有「已装过」才提示更新：一个版本都没装时走首屏的安装弹窗，
  // 否则左下角会同时出现两个入口，指向同一件事。
  const updateAvailable = Boolean(claude?.update_available && claude.active);
  const claudeLatest = claude?.latest ?? "";
  const locale = useLocale();
  const workspaces = useAppStore((s) => s.workspaces);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const conversations = useAppStore((s) => s.conversations);
  const activeId = useAppStore((s) => s.activeId);
  /**
   * 消息流只取**投影**，不订阅整份 `items`。
   *
   * 侧栏不渲染消息，它只用消息流回答「这一行叫什么」与「这条是不是空对话」。
   * 直接订阅 `s.items` 的话，任何会话的任何一帧流式增量都会换掉外层 Record 的引用，
   * 整个侧栏跟着重渲染一遍（60 条对话实测 6.6ms/帧，正好吃掉一帧预算的一半）。
   * 投影是 `Record<sid, string>`，`useShallow` 按字符串比较，流式期间一次都不变。
   * 见 `lib/titles.ts`。
   */
  const sigs = useAppStore(
    useShallow((s) => conversationSignatures(s.conversations, s.items)),
  );
  const states = useAppStore((s) => s.states);
  const perms = useAppStore((s) => s.perms);
  const attention = useAppStore((s) => s.attention);
  const doneIds = useAppStore((s) => s.doneIds);
  const starting = useAppStore((s) => s.starting);
  // 草稿态新对话页开着没有：据此在**当前工作区**那一组插一条「新对话」行
  // （它不在后端列表里，见 renderDraftRow）。
  const newChatDraft = useAppStore((s) => s.newChatDraft);
  const openConversation = useAppStore((s) => s.openConversation);
  const createSession = useAppStore((s) => s.createSession);
  const closeSession = useAppStore((s) => s.closeSession);
  const startSession = useAppStore((s) => s.startSession);
  const restartSession = useAppStore((s) => s.restartSession);
  const removeWorkspace = useAppStore((s) => s.removeWorkspace);
  const renameWorkspace = useAppStore((s) => s.renameWorkspace);
  const startConversationIn = useAppStore((s) => s.startConversationIn);
  const openWorkspaceInFiles = useAppStore((s) => s.openWorkspaceInFiles);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const archiveConversation = useAppStore((s) => s.archiveConversation);
  const pinConversation = useAppStore((s) => s.pinConversation);
  const forkConversation = useAppStore((s) => s.forkConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const showToast = useAppStore((s) => s.showToast);

  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  // 分组 / 排序 / 归档筛选（对齐 DSH 的工作区菜单），随设备持久化。
  const [view, setView] = useState<SidebarView>(loadView);
  const [order, setOrder] = useState<Record<string, string[]>>(loadOrder);
  const [viewAnchor, setViewAnchor] = useState<HTMLElement | null>(null);
  /** 拖拽中的会话与当前吸附位置：手动排序用（对齐 DSH 的 drag marker）。 */
  const [drag, setDrag] = useState<DragState | null>(null);
  /**
   * 工作区拖动排序（每台设备）：保存的是 path 顺序，见 `lib/sidebarView`。
   *
   * 只影响「按工作区分组」下的排列；树模式的层级由目录路径决定，换回树模式时
   * 顺序原样保留，切回来还是拖过的那一份。
   */
  const [wsOrder, setWsOrder] = useState<string[]>(loadWorkspaceOrder);
  const [wsDrag, setWsDrag] = useState<{ path: string; over: { path: string; half: DropHalf } | null } | null>(null);
  /** 按下后还没激活（鼠标等移动超过阈值 / 触摸等长按到点）。 */
  const wsPress = useRef<{
    path: string;
    x: number;
    y: number;
    pointerId: number;
    el: HTMLElement;
    timer: number | null;
    active: boolean;
    /** 真手指（`pointerType === "touch"`）：只有它要等长按，也只有它给震动回执。 */
    finger: boolean;
    /**
     * 活跃之后**真的动过**没有。
     *
     * 长按到点已经激活、但手指没移动就松手，那仍是一次点击：`beginWsDrag` 只是
     * 把行调暗、清了选区，落点还是空的。按「激活了就吞掉这次 click」处理的话，
     * 用户点了一下工作区行（尤其那颗只在悬停才露出的 ⋯ / ＋）会毫无反应——
     * 不展开、不出菜单，看起来像界面卡了。
     */
    moved: boolean;
    over: { path: string; half: DropHalf } | null;
  } | null>(null);
  /** 拖动中指针的纵坐标：边缘自动滚动要用（move 可能停在容器外）。 */
  const wsPointerY = useRef(0);
  /** 拖动结束后浏览器还会补一次 click：吞掉它，别把这一组展开/收起。 */
  const wsSuppressClick = useRef(false);
  /** 侧栏滚动视口（功能区 + 工作区）：落点只在这一份里量（移动端抽屉与桌面侧栏会同时存在）。 */
  const wsListRef = useRef<HTMLDivElement>(null);
  /** 悬浮概览：鼠标停住一会儿才弹，离开/滚动就收。工作区与会话共用一张卡片位。 */
  const [hover, setHover] = useState<HoverState | null>(null);
  const hoverTimer = useRef<number | null>(null);
  /**
   * 哪些工作区是展开的（对齐 DSH：展开状态跨开关侧栏保持）。
   *
   * **不能放在组件的 `useState` 里**：移动端抽屉关一次就整个卸载（`App` 里是
   * `{sidebarOpen && <Sidebar/>}`），组件本地状态随之归零，下次打开只剩「当前对话
   * 所在的那一个」——用户刚展开的另一组于是一次次消失。桌面常驻实例与抽屉实例
   * 同时挂载，各持一份还会互相打架。所以走 `lib/workspaceExpand` 的模块级快照
   * （+ localStorage），两个实例、两次打开看到的是同一份。
   */
  const expanded = useExpandedWorkspaces();
  /**
   * 「展开其余 N 个会话」被点开的工作区。
   *
   * 收起工作区时一并清掉：折叠再来一次就该回到默认的前 5 条，
   * 否则这条设置会让「展开其余」变成一次性开关，收起毫无意义。
   */
  const [moreSessions, setMoreSessions] = useState<Set<string>>(() => new Set());
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [wsMenu, setWsMenu] = useState<WsMenuState | null>(null);
  /**
   * 功能区里被取消固定的入口（只存本机，见 lib/sidebarFeatures）。
   *
   * 走模块级共享快照而不是 useState：侧栏同时有两个实例（桌面常驻 + 移动端抽屉），
   * 各持一份的话，在抽屉里取消固定后桌面实例会用旧集合整体回写，把选择抹掉。
   */
  const hiddenFeatures = useHiddenFeatures();
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);

  useEffect(() => {
    saveView(view);
  }, [view]);

  /** 收起搜索：查询一并清空，列表立刻回到完整状态（Esc 与「取消」共用）。 */
  const closeSearch = () => {
    setSearchOpen(false);
    setQuery("");
  };

  /**
   * 搜索收起后把焦点还给那颗搜索按钮。
   *
   * 输入框在收起时被卸载，焦点会掉到 `body` 上：键盘用户下一次 Tab 要从页面开头
   * （品牌、收起、功能区……）重新数一遍。**不能在 `closeSearch` 里直接 focus**——
   * 那颗按钮要到下一次 commit 才存在，只能在 effect 里等它挂上。
   */
  const searchButton = useRef<HTMLButtonElement>(null);
  const wasSearching = useRef(false);
  useEffect(() => {
    if (searchOpen) {
      wasSearching.current = true;
      return;
    }
    if (!wasSearching.current) return;
    wasSearching.current = false;
    searchButton.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    saveOrder(order);
  }, [order]);

  /**
   * 当前对话换工作区（或侧栏第一次挂载）时决定要不要展开某一组。
   *
   * 规则全在 `syncCurrentWorkspace` 里，组件只负责把「现在是哪个工作区」告诉它：
   * 「看得见的那一个」要在**模块级**记，不能放组件的 ref——移动端抽屉关一次就
   * 卸载，ref 跟着没了。
   *
   * **用 `useLayoutEffect` 而不是 `useEffect`**：盘上还没有这份偏好时要播种
   * 「展开当前工作区」，走普通 effect 的话第一帧先把那一组画成收起的、浏览器画完
   * 才弹开——打开抽屉时那一下闪动。layout effect 在绘制之前跑，用户看不到中间态。
   */
  useLayoutEffect(() => {
    syncCurrentWorkspace(currentWorkspace);
  }, [currentWorkspace]);

  const archivedCount = conversations.filter((c) => c.archived).length;

  /**
   * 飞牛桌面 iframe 里那颗「在新标签页独立打开」按钮要用的地址与显隐。
   *
   * 只对「桌面微应用 iframe + unix 通道」出现（判定见 `lib/fnos.canOpenStandalone`）：
   * 目标就是当前飞牛访问地址 + baseurl（`<origin><baseurl>/`）——独立 Web 由网关按
   * 前缀重新签发会话，不把 iframe 里那份 query 凭据原样搬过去。
   * 没有网关前缀（应为直连端口，但通道被标成了 unix 的测试环境）时 `standaloneWebUrl`
   * 回空串，这里也不再摆一颗点了会 404 的按钮。
   */
  const standaloneUrl = canOpenStandalone({ inFrame: fnosInFrame(), inApp: isFnosApp(), channel })
    ? standaloneWebUrl(runtimeBase())
    : "";

  // 功能区入口（对齐 DSH）：模型 / 插件 / MCP / BOT / 技能中心 / 自动化任务 / 用量 / 历史记录。
  // 插件 / 技能中心 / 自动化任务 / 用量默认收进「更多」（见 lib/sidebarFeatures.DEFAULT_HIDDEN）。
  // 每一项都能从「更多」里取消固定，取消后同时从展开态与收起态消失。
  const featureEntries: FeatureEntry[] = [
    { key: "models", label: t("模型", "Models"), icon: (size) => <IconSpark size={size} />, onClick: () => onOpenFeature("models") },
    { key: "plugins", label: t("插件", "Plugins"), icon: (size) => <IconPlugin size={size} />, onClick: () => onOpenFeature("plugins") },
    { key: "mcp", label: "MCP", icon: (size) => <IconGlobe size={size} />, onClick: () => onOpenFeature("mcp") },
    { key: "bots", label: "BOT", icon: (size) => <IconBot size={size} />, onClick: () => onOpenFeature("bots") },
    { key: "skills", label: t("技能中心", "Skills"), icon: (size) => <IconWrench size={size} />, onClick: () => onOpenFeature("skills") },
    { key: "schedules", label: t("自动化任务", "Automations"), icon: (size) => <IconClock size={size} />, onClick: () => onOpenFeature("schedules") },
    { key: "usage", label: t("用量", "Usage"), icon: (size) => <IconGauge size={size} />, onClick: () => onOpenFeature("usage") },
    { key: "history", label: t("历史记录", "History"), icon: (size) => <IconHistory size={size} />, onClick: () => onOpenFeature("history") },
  ];
  const visibleFeatures = featureEntries.filter((f) => !hiddenFeatures.has(f.key));
  // 取消固定的入口不会消失，只是从主列表挪进「更多」——那里点一下照样能进，
  // 行尾那颗图钉把它固定回主列表。
  const hiddenEntries = featureEntries.filter((f) => hiddenFeatures.has(f.key));
  const moreItems: MenuItem[] = hiddenEntries.map((f) => ({
    id: f.key,
    label: f.label,
    icon: f.icon(13),
    onSelect: f.onClick,
    trailing: {
      label: t(`固定 ${f.label}`, `Pin ${f.label}`),
      icon: <IconPin size={13} />,
      // 固定完把菜单也收掉：被取消固定的入口只剩最后一项时，「更多」按钮会随
      // 列表清空而卸载，锚点却还在——留下一个空浮层要点别处才消失。
      onSelect: () => {
        toggleHiddenFeature(f.key);
        setMoreAnchor(null);
      },
    },
  }));
  const pin = (key: FeatureKey) => toggleHiddenFeature(key);
  /**
   * 先取出 currentTarget 再 setState：把 `e.currentTarget` 放进 state 的更新函数里，
   * 等它真正执行时事件已经回收成 null，菜单会「点了没反应」。
   */
  const toggleMore = (e: React.MouseEvent<HTMLButtonElement>) => {
    const anchor = e.currentTarget;
    setMoreAnchor((prev) => toggleAnchor(prev, anchor));
  };

  /** 会话所属工作区的显示名（单列表模式下在行首标出来）。 */
  const workspaceNameOf = (cwd: string): string => {
    const ws = workspaces
      .filter((w) => belongs(cwd, w.path))
      .sort((a, b) => b.path.length - a.path.length)[0];
    return ws ? ws.name || baseName(ws.path) : baseName(cwd);
  };

  /**
   * 一行的状态标记：行上画点、悬浮卡里写文案，两处必须是同一口径。
   * （卡片在对话区域里，不再让原生的 title 提示单独再报一次状态。）
   *
   * **`agents` / `jobs` 不能漏**：主任务把活交给后台子代理之后 `state` 就回到
   * `ready` 了，只看状态的话子代理还干着活的那一段侧栏显示「空闲」、转圈永远不出现
   * （用户报过）。口径在 `conversationStatus` / `conversationRunning`，与后端
   * `session.ArchiveBlockers` 那两档同一份。
   */
  const statusOf = (c: ConversationInfo): ConversationStatus => {
    const liveState = c.live ? (states[c.id] ?? c.state ?? "ready") : "";
    return conversationStatus({
      // 与对话区那条横幅同一份口径（`lib/attention`）：`perms` 只有打开过的对话
      // 才有，`attention` 才覆盖没打开过的（列表的 pending + 系统通道推送）。
      pending: Math.max(perms[c.id]?.length ?? 0, attention[c.id] ?? 0),
      live: c.live,
      state: liveState,
      agents: c.agents,
      jobs: c.jobs,
      done: Boolean(doneIds[c.id]),
    });
  };

  // 标题只由「自定义标题 + 首条用户消息」决定。流式增量每帧都在改 items，
  // 但不会改这两者；用一个签名把它们抽出来，分组就能在流式期间保持稳定，
  // 不必每个 token 重算全部分组与排序。
  //
  // 首条正文来自 `sigs`（投影）而不是 `items`：后者已经不在订阅里了，而且
  // 投影本身就是「首条正文 + 有没有消息」，直接拼进来即可。
  const titleSig = useMemo(() => {
    let sig = "";
    for (const c of conversations) {
      sig += `${c.id}\u0001${c.title ?? ""}\u0001${sigFirstUser(sigs[c.id])}\u0002`;
    }
    return `${locale}\u0003${sig}`;
  }, [conversations, sigs, locale]);

  const groups = useMemo<WorkspaceGroup[]>(() => {
    const visible = conversations.filter((c) => matchArchive(c, view.archive));
    // 手动排序只在 manual 模式生效；其它模式一律按最近更新。
    // 置顶永远在最前：两种排序都先过 pinnedFirst，组内顺序保持原样。
    const sortList = (list: ConversationInfo[], key: string) =>
      pinnedFirst(view.sort === "manual" ? applyOrder(list, order[key] ?? []) : sortByRecent(list));

    const q = query.trim().toLowerCase();
    const matches = (c: ConversationInfo, groupName: string) =>
      !q ||
      conversationTitle(c.title, sigFirstUser(sigs[c.id]), locale, c.messages).toLowerCase().includes(q) ||
      c.cwd.toLowerCase().includes(q) ||
      groupName.toLowerCase().includes(q);

    // 单列表：不分组，全部会话按当前排序排成一列（行上标出所属工作区）。
    if (view.group === "flat") {
      // 单列表里也按「会话标题 / 路径 / 所属工作区名」搜。
      const all = sortList(visible, FLAT_KEY).filter((c) => matches(c, workspaceNameOf(c.cwd)));
      return [
        { path: FLAT_KEY, name: "", exists: true, workspace: null, conversations: all, depth: 0 },
      ];
    }

    const entries =
      view.group === "tree"
        ? flattenWorkspaceTree(workspaces)
        : applyWorkspaceOrder(workspaces, wsOrder).map((w) => ({ workspace: w, depth: 0 }));
    const result: WorkspaceGroup[] = entries.map(({ workspace: w, depth }) => ({
      path: w.path,
      name: w.name || baseName(w.path),
      exists: w.exists,
      workspace: w,
      conversations: [],
      depth,
    }));
    const others: ConversationInfo[] = [];
    for (const c of visible) {
      const group = result
        .filter((g) => belongs(c.cwd, g.path))
        .sort((a, b) => b.path.length - a.path.length)[0];
      if (group) group.conversations.push(c);
      else others.push(c);
    }
    if (others.length > 0) {
      result.push({
        path: OTHER_KEY,
        name: t("其他对话", "Other conversations"),
        exists: true,
        workspace: null,
        conversations: others,
        depth: 0,
      });
    }
    for (const g of result) {
      g.conversations = sortList(g.conversations, g.path);
    }
    if (!q) return result;
    return result
      .map((g) => ({ ...g, conversations: g.conversations.filter((c) => matches(c, g.name)) }))
      .filter((g) => g.conversations.length > 0 || g.name.toLowerCase().includes(q));
    // titleSig 是 items 的「标题投影」：只有它变了才需要重算分组。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaces, conversations, view, order, wsOrder, query, titleSig, t]);

  const endHover = () => {
    if (hoverTimer.current) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    setHover(null);
  };

  /**
   * 让某一行的标题滚到尾部（或归零）。
   *
   * 从行节点里找 `.side-title-scroll`：工作区行没有这个元素（它的名字不走标题那条
   * 逻辑），找不到就是空操作——同一个 `armHover` 两类行共用，不必各写一份。
   *
   * **自己逐帧滚，不用 `scroll-behavior: smooth`**：那个的时长由浏览器定
   * （实测与距离无关，几百毫秒就甩到底），长标题看不清滚过了什么。速度见
   * `lib/titleMarquee` 的 `TITLE_SCROLL_PX_PER_MS`。
   *
   * **`text-overflow` 必须用内联样式改**：`truncate` 工具类的 `ellipsis` 在 Tailwind 的
   * `utilities` 层，而 `styles.css` 里那条规则在 `components` 层——层序上 utilities
   * 更靠后，所以 CSS 版本的 `clip` 根本没生效，滚到底时最后一两个字一直被省略号压着
   * （用户截图报的「滚到头也没完整显示」）。内联样式不进层，一定能盖住。
   */
  const revealTitle = (row: HTMLElement | null, reveal: boolean) => {
    const title = row?.querySelector<HTMLElement>(".side-title-scroll");
    if (!title) return;
    cancelTitleScroll(title);
    if (!reveal) {
      // 归零要「瞬间」：滚回去的过程看起来像整行在抽动。
      title.style.textOverflow = "";
      title.scrollLeft = 0;
      return;
    }
    const range = revealOffset(title.scrollWidth, title.clientWidth);
    if (range <= 0) return;
    title.style.textOverflow = "clip";
    startTitleScroll(title, range);
  };

  // 卸载（关抽屉、切布局）时把待弹的定时器收掉：220ms 后对已卸载的组件 setState
  // 会静默留下一个悬空闭包，里面还攥着那张已经脱离文档的行节点。
  // 正在滚的标题一并停掉：rAF 回调攥着 DOM 节点，组件没了还在推它没有意义。
  useEffect(() => () => {
    if (hoverTimer.current) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    document.querySelectorAll<HTMLElement>(".side-title-scroll").forEach(cancelTitleScroll);
  }, []);

  /**
   * 悬停 220ms 才弹卡片：划过列表时不该一路闪卡片。
   * 触屏没有 hover；抽屉模式（窄屏）也没有并排的对话区域可放卡片，都不弹。
   *
   * 顺带让标题滚到尾部（见 `lib/titleMarquee`）：两件事共用同一个「用户真在这一行
   * 停下了」的时机，分开挂会各自算一遍延迟。
   * **触屏不滚**（对齐 DSH 的 `useTitleMarquee` 里那句 `pointerType === 'touch'` 就返回）：
   * 手指点一下之后没有「离开」，滚过去的标题会永久停在尾部，那一条就再也读不到开头。
   * 同理只在 `hover: hover` 的设备上滚——抽屉模式下指针也已经不在了。
   */
  const armHover = (event: ReactPointerEvent<HTMLElement>, state: HoverSubject) => {
    if (event.pointerType === "mouse") revealTitle(event.currentTarget, true);
    if (event.pointerType !== "mouse") return;
    if (window.matchMedia?.("(min-width: 768px)").matches === false) return;
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    const anchor = event.currentTarget;
    hoverTimer.current = window.setTimeout(() => setHover({ ...state, anchor }), 220);
  };

  /* ------------------------------------------------------------------
   * 工作区拖动排序
   *
   * 用 Pointer Events 而不是 HTML5 DnD：手机上拖拽根本不会触发 dragstart，
   * 而「上下拖动调整顺序」在触屏上是刚需。两条启动方式：
   *   - 鼠标：按下后移动超过 6px 就开始拖（不会误伤点击）；
   *   - 触摸：**先长按 300ms**。不加这一条的话，手指在侧栏上向下滑会被当成
   *     拖拽，侧栏就没法滚了；长按之前移出 10px 一律按「在滚动」处理。
   *
   * 落点规则与 DSH 一致：指针在某行的上半 → 插到它前面，下半 → 插到它后面；
   * 越过最后一行就落到末尾。提示线复用会话拖拽那条 `.side-drop-line`。
   * ------------------------------------------------------------------ */
  const wsReorderable = view.group === "workspace" && query.trim() === "";

  /** 工作区行（排除「其他」）：落点只在这一组里算。 */
  const wsRows = (): HTMLElement[] => {
    const root = wsListRef.current;
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLElement>("[data-workspace]")).filter(
      (row) => row.dataset.workspace && row.dataset.workspace !== OTHER_KEY,
    );
  };

  const wsOverAt = (clientY: number): { path: string; half: DropHalf } | null => {
    const rows = wsRows();
    if (rows.length === 0) return null;
    // 工具条吸附后，滚到它下面的行在几何上仍可能盖住指针的纵坐标；落点按工具条
    // 底边起算，别把提示线画在被吸附栏遮住、看不见的那一行上。
    const toolbar = wsListRef.current?.querySelector<HTMLElement>("[data-workspace-toolbar]");
    const y = toolbar ? Math.max(clientY, toolbar.getBoundingClientRect().bottom) : clientY;
    for (const row of rows) {
      // 落点的上/下半与提示线用同一份判定（`dropHalf`），别在这里再写一次中线。
      if (dropHalf(y, row.getBoundingClientRect()) === "before") {
        return { path: row.dataset.workspace!, half: "before" };
      }
    }
    return { path: rows[rows.length - 1].dataset.workspace!, half: "after" };
  };

  /** 屏幕此刻的工作区顺序（已应用保存的偏好）：拖拽与菜单的上移/下移共用基准。 */
  const wsCurrentOrder = () =>
    groups.filter((g) => g.path !== FLAT_KEY && g.path !== OTHER_KEY).map((g) => g.path);

  /**
   * 落盘一份新顺序。**顺序没变就什么都不写**：拖到相邻行的「等价位置」
   * （把第 1 行拖到第 2 行上半）算出来的数组与原来一模一样，写进去只会让
   * 整列重渲染 + 多一次同步 localStorage 写入，还会在用户根本没改过顺序时
   * 把后端的原始排序永久钉死（之后新增的工作区只能落末尾）。
   */
  const commitWsOrder = (next: string[]) => {
    const current = wsCurrentOrder();
    if (next.length === current.length && next.every((p, i) => p === current[i])) return;
    setWsOrder(next);
    saveWorkspaceOrder(next);
  };

  /** 菜单里的上移/下移：触屏没有拖拽习惯、键盘也拿不到落点，总得有第二条通道。 */
  const stepWsOrder = (path: string, delta: -1 | 1) => {
    const current = wsCurrentOrder();
    const i = current.indexOf(path);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= current.length) return;
    commitWsOrder(movePath(current, path, current[j], delta < 0 ? "before" : "after"));
  };

  /** 这一行还能不能往那个方向挪（首/末行的菜单项置灰）。 */
  const wsCanStep = (path: string, delta: -1 | 1) => {
    const current = wsCurrentOrder();
    const i = current.indexOf(path);
    return i >= 0 && i + delta >= 0 && i + delta < current.length;
  };

  const beginWsDrag = () => {
    const press = wsPress.current;
    if (!press || press.active) return;
    press.active = true;
    if (press.timer !== null) window.clearTimeout(press.timer);
    press.timer = null;
    endHover();
    // 触摸上「拿起来了」必须有一声回执：阈值 800ms 长得足以让人以为没生效，
    // 一段没有反馈的停顿读起来就是卡了。震动不可用时（桌面 / 老 WebView /
    // 系统关了触感）静默跳过——行变暗与提示线仍然是反馈。
    if (press.finger) {
      try {
        navigator.vibrate?.(12);
      } catch {
        /* 某些 WebView 里调用会抛 */
      }
    }
    // 指针移出这一行也要继续收 move：不 capture 的话拖到相邻工作区上就断线了。
    try {
      press.el.setPointerCapture(press.pointerId);
    } catch {
      /* 老 WebView 没有 pointer capture：落点仍由 move 事件更新。 */
    }
    // 拖动中别顺手把标题选中。
    window.getSelection()?.removeAllRanges();
    wsPointerY.current = press.y;
    setWsDrag({ path: press.path, over: null });
  };

  const onWsPointerDown = (e: ReactPointerEvent<HTMLDivElement>, g: WorkspaceGroup) => {
    if (!wsReorderable || g.path === OTHER_KEY || !g.exists) return;
    // 鼠标/手写笔只认主键；`button` 对触摸恒为 0。
    if (e.pointerType !== "touch" && e.button !== 0) return;
    // 已经有别的指针在拖（多指）：不要顶掉那一个，否则第一根手指松手时
    // 会按第二个 press 的落点提交。
    if (wsPress.current?.active) return;
    wsSuppressClick.current = false;
    // 手写笔按鼠标处理：它在触屏上没法「按住不动」。
    const finger = e.pointerType === "touch";
    wsPress.current = {
      path: g.path,
      x: e.clientX,
      y: e.clientY,
      pointerId: e.pointerId,
      el: e.currentTarget,
      active: false,
      finger,
      moved: false,
      over: null,
      timer: finger ? window.setTimeout(beginWsDrag, WS_LONG_PRESS_MS) : null,
    };
  };

  const onWsPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const press = wsPress.current;
    if (!press || press.pointerId !== e.pointerId) return;
    if (!press.active) {
      /**
       * 没按键还收到 move = 上一次的 `pointerup` 丢了（拖出窗口、Ctrl+点击弹原生
       * 菜单、元素重挂）。鼠标的 `pointerId` 是恒定的，残留下来的 press 会让之后
       * **只是划过**任意工作区行的鼠标被当成拖拽：被拖行一直半透明、document 上
       * 挡 touchmove 的监听还挂着（触摸屏笔记本上整页划不动）。
       * 与右侧栏分隔线同一条规则（`RightSidebar` 的 `onResizeMove`）。
       */
      if (e.buttons === 0) {
        if (press.timer !== null) window.clearTimeout(press.timer);
        wsPress.current = null;
        return;
      }
      const dx = Math.abs(e.clientX - press.x);
      const dy = Math.abs(e.clientY - press.y);
      if (press.timer !== null) {
        // 触摸：手指先动了就按滚动处理，把长按取消（侧栏照常能划）。
        if (dx > 10 || dy > 10) {
          window.clearTimeout(press.timer);
          press.timer = null;
          wsPress.current = null;
        }
        return;
      }
      if (dx < 6 && dy < 6) return;
      beginWsDrag();
    }
    wsPointerY.current = e.clientY;
    const over = wsOverAt(e.clientY);
    press.over = over;
    // 「动过」按与按下点的位移判，不按「收到过 move」：触摸长按期间手指会抖几像素，
    // 那仍是一次点击（松手要能展开这一组）。
    if (Math.abs(e.clientX - press.x) > 6 || Math.abs(e.clientY - press.y) > 6) press.moved = true;
    setWsDrag((prev) => {
      if (!prev) return prev;
      if (prev.over?.path === over?.path && prev.over?.half === over?.half) return prev;
      return { ...prev, over };
    });
  };

  /** 只有发起拖拽的那个指针才能结束它（多指时第二根手指的 up 不算）。 */
  const guardWsPointer = (pointerId: number, fn: () => void) => {
    if (wsPress.current?.pointerId !== pointerId) return;
    fn();
  };

  const endWsPress = (commit: boolean) => {
    const press = wsPress.current;
    wsPress.current = null;
    if (!press) return;
    if (press.timer !== null) window.clearTimeout(press.timer);
    try {
      press.el.releasePointerCapture(press.pointerId);
    } catch {
      /* 没有 capture 过 */
    }
    if (!press.active) {
      setWsDrag(null);
      return;
    }
    if (!press.moved) {
      // 长按到点但一步没挪就松手：这仍是一次点击，别把展开/菜单吞掉。
      setWsDrag(null);
      return;
    }
    if (commit && press.over && press.over.path !== press.path) {
      commitWsOrder(movePath(wsCurrentOrder(), press.path, press.over.path, press.over.half));
    }
    setWsDrag(null);
    // 松手后浏览器还会补一次 click：吞掉它，别把这一组展开/收起。
    // 新的一次按下会把它复位（见 onWsPointerDown），不必靠超时精确到毫秒。
    wsSuppressClick.current = true;
    window.setTimeout(() => {
      wsSuppressClick.current = false;
    }, 120);
  };

  /**
   * 松手可能落在这五行之外：`setPointerCapture` 失败的老 WebView、拖动中元素重挂、
   * 系统收回指针（`pointercancel`）都拿不到行上的 `pointerup`。**必须挂到 window 上
   * 兜底**：漏一次 `wsDrag` 就永远不为 null，document 上那条挡 `touchmove` 的监听
   * 会让整页划不动，直到下一次点击。
   */
  useEffect(() => {
    const release = () => {
      if (wsPress.current !== null) endWsPress(false);
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
    };
    // 只挂一次：`endWsPress` 每次都读最新的 ref 与 `groups`（经 `endWsPress` 的
    // 闭包），依赖它会让监听反复重挂。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 组件卸载时把「等长按到点」的定时器收掉，别让它在已卸载的 Sidebar 上 setState。 */
  useEffect(() => {
    return () => {
      const press = wsPress.current;
      if (press?.timer != null) window.clearTimeout(press.timer);
      wsPress.current = null;
    };
  }, []);

  /**
   * 拖动期间必须在 document 上挡掉 touchmove：长按后手指一移动，浏览器仍会
   * 试着滚侧栏，落点就跟着跳。`{ passive: false }` 才拦得住（React 的 touch
   * 监听是 passive 的）。
   */
  useEffect(() => {
    if (!wsDrag) return;
    const stop = (e: TouchEvent) => {
      if (e.cancelable) e.preventDefault();
    };
    document.addEventListener("touchmove", stop, { passive: false });
    return () => document.removeEventListener("touchmove", stop);
  }, [wsDrag]);

  /**
   * 拖到侧栏滚动视口的上下沿时自动滚动。
   *
   * 没有它，一次手势只能在一屏之内换位：工作区一多，远处两个之间根本换不了
   * （会话那套走原生 HTML5 DnD，浏览器会在容器边缘自己滚）。而且指针停在容器
   * 下沿时 `wsOverAt` 会命中**视口下方看不见的那一行**，提示线画在屏幕外，
   * 松手落在用户没看到的地方。
   *
   * 依赖只取「在不在拖」：状态每帧都会重写 `wsDrag`，按对象依赖会让这个循环
   * 每帧重建一次。
   */
  const wsDragging = wsDrag !== null;
  useEffect(() => {
    if (!wsDragging) return;
    let raf = 0;
    const step = () => {
      raf = window.requestAnimationFrame(step);
      const root = wsListRef.current;
      const press = wsPress.current;
      if (!root || !press?.active) return;
      const max = root.scrollHeight - root.clientHeight;
      if (max <= 0) return;
      const rect = root.getBoundingClientRect();
      const y = wsPointerY.current;
      const EDGE = 28;
      const delta =
        y < rect.top + EDGE
          ? -Math.ceil((rect.top + EDGE - y) / 3)
          : y > rect.bottom - EDGE
            ? Math.ceil((y - (rect.bottom - EDGE)) / 3)
            : 0;
      if (delta === 0) return;
      const before = root.scrollTop;
      root.scrollTop = Math.max(0, Math.min(max, before + delta));
      if (root.scrollTop === before) return;
      // 指针没动、行在动：落点要跟着重算，否则提示线与松手的位置对不上。
      press.over = wsOverAt(y);
      setWsDrag((prev) => (prev ? { ...prev, over: press.over } : prev));
    };
    raf = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsDragging]);

  /** 手动排序的落盘入口：拖拽和菜单里的上移/下移共用。 */
  const reorder = (key: string, list: ConversationInfo[], fromId: string, toId: string, half: DropHalf) => {
    setOrder((prev) => ({ ...prev, [key]: moveTo(prev[key] ?? [], list, fromId, toId, half) }));
  };
  const commitDrag = (d: DragState) => {
    if (!d.over) return;
    const group = groups.find((g) => g.path === d.groupKey);
    if (!group) return;
    reorder(d.groupKey, group.conversations, d.id, d.over.id, d.over.half);
  };
  const stepOrder = (key: string, list: ConversationInfo[], id: string, delta: number) => {
    setOrder((prev) => ({ ...prev, [key]: moveStep(prev[key] ?? [], list, id, delta) }));
  };
  const groupOf = (c: ConversationInfo) => groups.find((g) => g.conversations.some((x) => x.id === c.id));

  /** 一行会话：状态点 + 标题 +（单列表模式）工作区名 + 时间 + 管理菜单。 */
  const renderConversation = (c: ConversationInfo, groupKey: string, showWorkspace: boolean) => {
    const active = c.id === activeId;
    // 待审批 > 进行中 > 完成未看 > 活跃（不画点）> 未运行（灰点），见 lib/conversations。
    const status = statusOf(c);
    // 来源标记（机器人 / 自动化任务）：两者独立、可同时有，见 lib/conversationOrigin。
    const origins = conversationOrigins(c, t);
    const manual = view.sort === "manual";
    /**
     * 刚新建、还没发过第一条消息的对话（对齐 DSH 的 blank 行）。
     *
     * 它此时只有「删除」这一件事可表达：归档、置顶、重命名、分叉都没有对象（没有标题、
     * 没有上下文可复制），所以行内那三颗按钮不摆；但空壳必须能被清掉——直接关标签页 /
     * 断网留下的空对话没有任何别的管理入口，攒到常驻上限之后用户既新建不了也删不掉。
     * 判定与对话区共用 `isNewChat`（元数据 `messages === 0` 且没有标题，再叠加本机是否
     * 有消息流），首条消息一发出（items 立刻非空）就恢复成普通行。
     */
    const blank = isNewChat(c, sigItemCount(sigs[c.id]));
    // 吸附提示线只画在「这次真的能落下去」的那一行上：同组、不是自己、置顶状态一致。
    const marker = drag?.over?.id === c.id ? drag.over.half : null;
    return (
      // 高亮同样画在整行上（含右侧操作组），与工作区行一致：只包住标题时，
      // 底色会在按钮前硬生生截断，当前对话看起来像被切了一刀。
      <div
        key={c.id}
        className="group/session side-row relative gap-1"
        data-active={active}
        // 右键 = 「管理对话」菜单：桌面端不用先瞄准右上角那个只有在悬停时才出现的按钮。
        // 新建的空对话同样挂：菜单里只剩「删除」一项，那正是清掉这个空壳的唯一入口。
        onContextMenu={(e) => openMenuAt(e, c)}
        draggable={manual}
        onDragStart={
          manual
            ? (e) => {
                endHover();
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", c.id);
                // 自己造拖影：浏览器默认那张图在手机上会被缩小，看起来像把这行压扁了。
                startDragPreview(e.dataTransfer, e.currentTarget, e.clientX, e.clientY);
                setDrag({ id: c.id, groupKey, pinned: Boolean(c.pinned), over: null });
              }
            : undefined
        }
        onDragOver={
          manual
            ? (e) => {
                if (!drag) return;
                const valid = canDrop(drag, c, groupKey);
                if (valid) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                }
                // 提示线永远跟着指针所在的那一行：飘到不能落的行（自己 / 置顶组）上，
                // 线就收掉，而不是留在上一行——否则松手会落到一个已经不看的位置。
                const over = valid ? { id: c.id, half: dropHalf(e.clientY, e.currentTarget.getBoundingClientRect()) } : null;
                setDrag((prev) => {
                  if (!prev) return prev;
                  // dragover 每帧都来：位置没变就别触发重渲染。
                  if (prev.over?.id === over?.id && prev.over?.half === over?.half) return prev;
                  return { ...prev, over };
                });
              }
            : undefined
        }
        onDrop={
          manual
            ? (e) => {
                if (!drag) return;
                e.preventDefault();
                commitDrag(drag);
                setDrag(null);
                clearDragPreview();
              }
            : undefined
        }
        onDragEnd={
          manual
            ? () => {
                // 落位只认真正的 drop：拖到空白处或按 Esc 取消都不改顺序
                // （提示线是「松手会插到这里」的预告，不是「已经插进去」）。
                setDrag(null);
                clearDragPreview();
              }
            : undefined
        }
      >
        <button
          type="button"
          onClick={() => openOne(c)}
          onPointerEnter={(e) => armHover(e, { kind: "conv", conv: c })}
          onPointerLeave={(e) => {
            revealTitle(e.currentTarget, false);
            endHover();
          }}
          // 键盘导航也要能看到尾部（Tab 到这一行）：hover 永远不会触发。
          // 只认 `:focus-visible`——鼠标点击之后焦点也会留在按钮上，那种情况不该滚
          // （与行内操作组的 `md:group-has-focus-visible/session:` 同一口径）。
          onFocus={(e) => {
            if (e.currentTarget.matches(":focus-visible")) revealTitle(e.currentTarget, true);
          }}
          onBlur={(e) => revealTitle(e.currentTarget, false)}
          className={`flex min-w-0 flex-1 items-center gap-2 text-left ${c.archived ? "opacity-60" : ""}`}
        >
          <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center pointer-coarse:h-4 pointer-coarse:w-4">
            {status !== "active" && <StateDot state={status} />}
          </span>
          {showWorkspace && (
            <span className="shrink-0 max-w-[38%] truncate text-[10px] text-faint pointer-coarse:text-[11px]">{workspaceNameOf(c.cwd)}</span>
          )}
          {/* 标题长过一格时，悬停会让它横向滚到尾部再停下（对齐 DSH 的 title marquee）：
              分叉的编号、被截掉的问题后半句都在尾部，靠 `truncate` 永远看不见。
              滚动由 `revealTitle` 触发一次 `scrollLeft`，动画交给 CSS 的
              `scroll-behavior`（见 `styles.css` 的 `.side-title-scroll`）——
              这里一秒要重渲染很多次，别再挂逐帧 JS。 */}
          <span className={`side-title-scroll truncate text-[12px] pointer-coarse:text-[13px] ${active ? "text-ink" : "text-ink-2"}`}>
            {titleOf(c)}
          </span>
          {c.pinned && <IconPin size={11} className="shrink-0 text-brand pointer-coarse:h-3 pointer-coarse:w-3" />}
          {/* 来源标记（机器人对话 / 自动化任务的对话）：**并排画，不取优先级**——
              一条任务的对话同时绑在群里时两者都成立（见 lib/conversationOrigin）。
              11px、`text-faint`，与置顶同一带：它们是标题的身份注脚，不是状态
              （状态在左边那个点）。
              `title` 在触屏上是唯一的说明入口（那里没有悬浮概览，长按弹的是管理
              菜单），所以图标本身必须带一句。 */}
          {origins.length > 0 && (
            <span className="flex shrink-0 items-center gap-0.5 text-faint" title={originsTitle(origins)}>
              {origins.map((o) => (
                <span
                  key={o.kind}
                  className="flex items-center"
                  data-origin={o.kind}
                  aria-label={o.label}
                >
                  {o.kind === "bot" ? (
                    <IconBot size={11} className="pointer-coarse:h-3 pointer-coarse:w-3" />
                  ) : (
                    <IconClock size={11} className="pointer-coarse:h-3 pointer-coarse:w-3" />
                  )}
                </span>
              ))}
            </span>
          )}
          {c.archived && (
            <span className="shrink-0 rounded-full bg-black/[0.06] px-1 text-[9px] text-muted pointer-coarse:px-1.5 pointer-coarse:text-[10px]">{t("归档", "Archived")}</span>
          )}
          <span
            className={`ml-auto shrink-0 text-[10px] text-faint pointer-coarse:text-[11px] ${
              // 桌面端两套显示（对齐 DSH）：不悬停只露时间，悬停 / 聚焦 / 菜单打开时让位给操作按钮。
              // `hidden` 而不是 `opacity-0`：悬停后按钮组要真的把时间挤掉，否则按钮会盖在标题上。
              // 空对话只有一个「···」也一样让位——它仍然是这一行的操作入口。
              // 判据是 `md-hover`（宽屏 **且有悬停指针**，见 styles.css）：平板横屏过了
              // 宽度断点但没有 hover，让位一旦按宽度判，平板上的操作组就永远不出现。
              menu?.id === c.id
                ? "md-hover:hidden"
                : "md-hover:group-hover/session:hidden md-hover:group-has-focus-visible/session:hidden"
            }`}
          >
            {relativeTime(conversationTime(c), Date.now(), locale)}
          </span>
        </button>
        {/* 操作组：宽屏 + 鼠标时悬停 / 键盘聚焦 / 本行菜单打开才出现；触屏（含平板）
            常驻——那里没有 hover，藏起来就是整组入口消失。窄视口只留「···」
            （归档、置顶在菜单里同样能点）。
            新建的空对话只留「···」：归档与置顶对空壳没有对象，而「删除」是清掉它的
            唯一入口（触屏没有右键，全藏起来就没有任何办法删掉一个空对话）。 */}
        <div
          className={`flex items-center gap-0.5 ${
            menu?.id === c.id
              ? "md-hover:flex"
              : "md-hover:hidden md-hover:group-hover/session:flex md-hover:group-has-focus-visible/session:flex"
          }`}
        >
          {!blank && (
            <>
              <button
                type="button"
                onClick={() => void archiveConversation(c.id, !c.archived)}
                // 已归档的行这颗是「取消归档」，用主题色与灰色的「归档」区分（与历史记录页一致）。
                // **触屏上它仍然不摆**（判据与桌面悬停同一份 `md-hover`，触屏落空）：
                // 归档 / 置顶在「⋯」菜单里点得到，一排塞三颗会把标题挤成一截——
                // 手机上是这么做的，平板照抄，不要在平板上多出一套更密的行。
                className={`hidden rounded-md p-1 transition pointer-coarse:p-1.5 md-hover:inline-flex ${
                  c.archived ? "text-brand hover:bg-brand/10" : "text-muted hover:bg-black/5 hover:text-ink"
                }`}
                aria-label={`${c.archived ? t("取消归档", "Unarchive") : t("归档", "Archive")} ${titleOf(c)}`}
                title={c.archived ? t("取消归档", "Unarchive") : t("归档", "Archive")}
              >
                <IconArchive size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
              </button>
              <button
                type="button"
                onClick={() => void pinConversation(c.id, !c.pinned)}
                className={`hidden rounded-md p-1 transition hover:bg-black/5 pointer-coarse:p-1.5 md-hover:inline-flex ${c.pinned ? "text-brand" : "text-muted hover:text-ink"}`}
                aria-label={`${c.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin")} ${titleOf(c)}`}
                aria-pressed={Boolean(c.pinned)}
                title={c.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin")}
              >
                <IconPin size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={(e) => openMenu(e, c)}
            className="rounded-md p-1 text-muted transition hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5"
            aria-label={`${t("管理对话", "Manage conversation")} ${titleOf(c)}`}
            aria-haspopup="menu"
            title={t("管理对话", "Manage conversation")}
          >
            <IconMore size={14} />
          </button>
        </div>
        {/* 吸附提示线（对齐 DSH）：拖到这一行的上半/下半就画在它的上/下沿，
            比「整行变色」清楚得多，也不会盖住标题。 */}
        {marker && (
          <span
            aria-hidden
            data-drop-line={marker}
            className={`side-drop-line ${marker === "before" ? "side-drop-line-before" : "side-drop-line-after"}`}
          />
        )}
      </div>
    );
  };

  /**
   * 「草稿态新对话页」那一行。
   *
   * 点「+」之后新对话页**没有进程、也没有对话 id**（见 `store.createSession`），
   * 所以它在后端列表里根本不存在。不在这里补一行的话，用户点完「+」看到侧栏
   * 一点变化都没有，像是没生效。
   *
   * 与 `renderConversation` 分开写而不是造一条假的 `ConversationInfo` 塞进列表：
   *   - 假记录会流进排序、拖拽、菜单、归档/置顶那些**都需要对话 id** 的路径，
   *     每处都得再加一道「这是假的」的判断，漏一处就是一次 404；
   *   - 这一行不可拖拽、没有管理菜单、也不参与「最近更新」排序（它就钉在组首）。
   *
   * 只画在**当前工作区**那组：草稿态的 cwd 就是 `currentWorkspace`（新建时按它落地），
   * 画到别的工作区下面等于撒谎。
   */
  const renderDraftRow = () => (
    <div
      className="group/session side-row relative gap-1"
      // 它就是「当前打开的对话」：`activeId` 为 null 时居中布局显示的正是在这一页。
      data-active
      data-new-chat-draft
    >
      <button
        type="button"
        onClick={() => {
          // 已经站在这张页上（`activeId` 为 null），点了只需把对话区露出来、收起抽屉。
          endHover();
          onOpenChat?.();
          onClose?.();
        }}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
        // 与页头那颗「新对话」按钮区分开：两者都叫「新对话」，读屏与测试都分不清。
        aria-label={t("新对话（尚未发送）", "New chat (no messages yet)")}
      >
        {/* 状态点空着：草稿态没有进程，画任何颜色的点都是假的（灰点会被读成
            「未运行的对话」，而这条对话还不存在）。 */}
        <span className="h-[14px] w-[14px] shrink-0 pointer-coarse:h-4 pointer-coarse:w-4" />
        <span className="side-title-scroll truncate text-[12px] text-ink pointer-coarse:text-[13px]">{t("新对话", "New chat")}</span>
      </button>
    </div>
  );

  const startNewChat = () => {
    if (starting) return;
    if (!currentWorkspace) {
      onAddWorkspace();
      return;
    }
    endHover();
    onOpenChat?.();
    void createSession(currentWorkspace);
    onClose?.();
  };

  const onWorkspaceClick = (g: WorkspaceGroup) => {
    if (!g.exists) return;
    // 工作区行只是展开/收起开关：展开一组的会话列表不是导航，不切当前工作区，
    // 也不能替用户打开那个目录的最近一条对话（点一下就想看看列表，结果进了旧对话）。
    // 换工作区要么点具体对话（openConversation 自己会切），要么点行尾的「+」新建。
    if (expanded.has(g.path)) {
      // 收起时把「展开其余」也复位：下次展开回到默认的前 5 条。
      setMoreSessions((prev) => {
        if (!prev.has(g.path)) return prev;
        const next = new Set(prev);
        next.delete(g.path);
        return next;
      });
    }
    toggleWorkspaceExpanded(g.path);
  };

  const openWsMenu = (e: React.MouseEvent<HTMLButtonElement>, g: WorkspaceGroup) => {
    e.stopPropagation();
    // 菜单开在行外：悬浮概览让位，别让两张浮层叠在一起。
    endHover();
    // 循环开合：同一颗「⋯」再点一下要收起来。
    const anchor = e.currentTarget;
    setWsMenu((prev) => (prev?.anchor === anchor ? null : { path: g.path, name: g.name, anchor }));
  };

  const askRenameWorkspace = async (m: WsMenuState) => {
    const next = await askPrompt({
      title: t("重命名工作区", "Rename workspace"),
      message: t("只改显示名，不会改动真实目录。", "Only the display name changes; the real directory is untouched."),
      initial: m.name,
    });
    if (next === null) return;
    void renameWorkspace(m.path, next.trim());
  };

  const revealWorkspace = (m: WsMenuState) => {
    void openWorkspaceInFiles(m.path);
  };

  const askRemove = async (path: string) => {
    if (path === "__other__") return;
    const ok = await askConfirm({
      title: t("删除工作区", "Delete workspace"),
      message: t(`「${baseName(path)}」将不再作为工作区；已存在的对话和历史记录都会保留。`, `"${baseName(path)}" will no longer be a workspace; existing conversations and history are kept.`),
      danger: true,
      confirmText: t("删除", "Delete"),
    });
    if (ok) await removeWorkspace(path);
  };

  const openOne = (c: ConversationInfo) => {
    setMenu(null);
    // 悬浮卡是 pointer-events-none 的 fixed 浮层：不先收掉，它会在新对话左上角
    // 继续盖着（指针还停在原来那行上，不会触发 pointerleave）。
    endHover();
    // 已归档的对话不能进入（对齐 DSH）：它已经「从当前视图收起」了，
    // 点进去等于把用户刚归档的那条又拉回面前。要打开得先取消归档。
    if (c.archived) {
      showToast(t(ARCHIVED_NOTICE_ZH, ARCHIVED_NOTICE_EN));
      return;
    }
    // 先回对话区再打开：点的是当前这条时 activeId 不变，靠上层观察状态永远收不到。
    onOpenChat?.();
    void openConversation(c.id);
    onClose?.();
  };

  const titleOf = (c: ConversationInfo) => conversationTitle(c.title, sigFirstUser(sigs[c.id]), locale, c.messages);

  /**
   * 这条对话的「分叉自」原标题；不是分叉、或原对话已经不在列表里时返回 undefined。
   *
   * 原对话不在列表里有三种原因：删除了、归档了而当前视图隐藏归档、`/clear` 换了 id 之后
   * 旧记录成了墓碑。三种都不该在卡片上留一行「分叉自：（已删除）」——那只是给用户
   * 一个点不开、也想不起来是什么的标题。找不到就不显示这行。
   */
  const titleOfForkedBy = (c: ConversationInfo): string | undefined => {
    const from = c.forked_from;
    if (!from) return undefined;
    const src = conversations.find((x) => x.id === from);
    return src ? titleOf(src) : undefined;
  };

  const askRename = async (c: ConversationInfo) => {
    const next = await askPrompt({ title: t("重命名对话", "Rename conversation"), initial: titleOf(c) });
    if (next === null) return;
    void renameConversation(c.id, next.trim());
  };

  /**
   * 归档。**这里不弹确认框**：有活在跑时由 `store.archiveConversation` 自己问
   * （本机状态判一遍、后端 409 再兜一层），三个入口（行内按钮、菜单、历史记录页）
   * 共用同一份文案，免得哪天只改了其中一处。
   */
  const askArchive = (c: ConversationInfo) => {
    void archiveConversation(c.id, !c.archived);
  };

  /**
   * 复制会话 id（对齐 DSH 的「复制 Session ID」）。
   *
   * id 是这个应用里唯一的会话句柄：终端里 `claude --resume <id>` 能接管同一条对话，
   * 排查时转录文件名 / 后端日志 / conversations.json 也只认它。
   */
  const copySessionId = async (c: ConversationInfo) => {
    if (await copyText(c.id)) return;
    // 非安全上下文（局域网 http）或用户拒绝时剪贴板会失败：把 id 摆出来让用户手动复制，
    // 比"点了没反应"强。
    await askPrompt({
      title: t("复制 Session ID", "Copy session ID"),
      message: t("浏览器不允许自动复制，请手动选中下面的 ID。", "The browser blocked clipboard access; select the ID below manually."),
      initial: c.id,
      confirmText: t("完成", "Done"),
    });
  };

  const askDelete = async (c: ConversationInfo) => {
    const ok = await askConfirm({
      title: t("删除对话", "Delete conversation"),
      message: t(
        `「${titleOf(c)}」会结束运行中的进程，并从磁盘上删除这份转录（含子代理记录）。此操作不可撤销。`,
        `"${titleOf(c)}" stops any running process and deletes its transcript from disk (including subagent logs). This cannot be undone.`,
      ),
      danger: true,
      confirmText: t("删除", "Delete"),
    });
    if (ok) void deleteConversation(c.id);
  };

  /**
   * 重启 = 关掉进程再按同一 id `--resume` 拉起来（`store.restartSession`）。
   *
   * 与切推理等级时的重开不同：那条会等这一轮 result 再动手（不在 busy 时杀进程），
   * 这里是用户主动叫的，按确认就立刻重开——所以确认文案必须写明正在进行的一轮会被中断。
   * 对话 id 与转录都不变，上下文不会丢。
   */
  const askRestart = async (c: ConversationInfo) => {
    const ok = await askConfirm({
      title: t("重启进程", "Restart process"),
      message: t(
        `重启「${titleOf(c)}」的 claude 进程？对话记录与上下文都会保留，正在进行的一轮会被中断。`,
        `Restart the claude process for "${titleOf(c)}"? The conversation and its context are kept; a running turn is interrupted.`,
      ),
      confirmText: t("重启进程", "Restart"),
    });
    if (ok) void restartSession(c.id);
  };

  const askStop = async (c: ConversationInfo) => {
    const ok = await askConfirm({
      title: t("结束进程", "Stop process"),
      message: t(`结束「${titleOf(c)}」的 claude 进程？对话仍保留，下次点击会恢复。`, `Stop the claude process for "${titleOf(c)}"? The conversation stays and can be resumed later.`),
      danger: true,
      confirmText: t("结束进程", "Stop"),
    });
    if (ok) void closeSession(c.id);
  };

  /**
   * 启动 = **发送消息那一刻的 spawn**（`store.startSession`），不另写一套起进程逻辑。
   *
   * 启动参数全由后端按 `conversations.json` 里那条记录决定（provider / model / effort /
   * 权限档位 / 会话模式），记录里没有的才回落请求与全局默认——所以这里只传 id，
   * 不要在这里拼模型：那等于把「逐对话的设置」换成「当前界面上的设置」。
   *
   * **不弹二次确认**：它不打断任何东西（与重启不同），起错了随时「结束进程」。
   *
   * 失败原因：目录未授权时 `startSession` 只写 `blocked`（对话区那条带入口的黄条），
   * 而黄条只画给**当前打开**的那条。从侧栏给一条**后台**对话点启动时，用户看到的
   * 就是「点了没反应」，所以补一条 toast 把原因说出来。其余失败（claude 未安装 /
   * 409）由 `startSession` 写全局错误条，那里已经看得见，不要再弹一遍。
   */
  const startProcess = async (c: ConversationInfo) => {
    if (await startSession(c.id)) return;
    const st = useAppStore.getState();
    const blocked = st.blocked[c.id];
    if (blocked && st.activeId !== c.id) showToast(blocked.text);
  };

  /**
   * 退出登录要二次确认：它清掉本地令牌并 `window.location.reload()`，回到鉴权页，
   * 页面上没有任何撤销入口——底部这一排按钮里，点错就得重新输一次访问密码。
   * 收缩态那颗图标按钮走同一个确认（`askLogout` 在早退之前定义）。
   */
  const askLogout = async () => {
    const ok = await askConfirm({
      title: t("退出登录", "Sign out"),
      message: t("退出后需要重新输入访问密码才能继续使用。", "You'll need to enter the access password again to continue."),
      confirmText: t("退出登录", "Sign out"),
    });
    if (ok) void logout();
  };

  const openMenu = (e: React.MouseEvent<HTMLButtonElement>, c: ConversationInfo) => {
    e.stopPropagation();
    // 循环开合：同一颗「⋯」再点一下要收起来（换一条对话则是换锚点、保持开着）。
    const anchor = e.currentTarget;
    setMenu((prev) => (prev?.anchor === anchor ? null : { id: c.id, anchor }));
  };

  /** 右键：菜单锚在这一行上（不是那个悬停才出现的按钮），并顺手收掉悬浮预览。 */
  const openMenuAt = (e: React.MouseEvent<HTMLElement>, c: ConversationInfo) => {
    e.preventDefault();
    e.stopPropagation();
    endHover();
    // 同一行再右键一次 = 收起（与「⋯」同一套循环开合）。
    const anchor = e.currentTarget;
    setMenu((prev) => (prev?.anchor === anchor ? null : { id: c.id, anchor }));
  };

  if (collapsed) {
    return (
      <aside className="flex h-full w-16 shrink-0 flex-col items-center border-r border-line bg-panel px-2 py-3">
        <button type="button" onClick={onToggleCollapse} className="rounded-lg p-1.5 text-ink hover:bg-black/5" aria-label={t("展开侧栏", "Expand sidebar")} title={t("展开侧栏", "Expand sidebar")}>
          <BrandMark size={26} />
        </button>
        {standaloneUrl && (
          <a
            href={standaloneUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-black/5 hover:text-ink"
            aria-label={t("在新标签页独立打开", "Open in new tab")}
            title={t("在新标签页独立打开", "Open in new tab")}
          >
            <IconExternal size={18} />
          </a>
        )}
        <button
          type="button"
          onClick={startNewChat}
          disabled={starting}
          className="mt-4 flex h-9 w-9 items-center justify-center rounded-full border border-line-strong bg-canvas text-ink hover:bg-panel-strong disabled:opacity-40"
          aria-label={t("新对话", "New conversation")}
          title={t("新对话", "New conversation")}
        >
          <IconPlus size={17} />
        </button>
        {visibleFeatures.map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={f.onClick}
            className={`mt-2 flex h-9 w-9 items-center justify-center rounded-lg hover:bg-panel-strong ${
              activeFeature === f.key ? "bg-panel-strong text-ink" : "text-muted hover:text-ink"
            }`}
            aria-label={f.label}
            aria-current={activeFeature === f.key ? "page" : undefined}
            title={f.label}
          >
            {f.icon(18)}
          </button>
        ))}
        {hiddenEntries.length > 0 && (
          <button
            type="button"
            onClick={toggleMore}
            className="mt-2 flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-black/5 hover:text-ink"
            aria-label={t("更多", "More")}
            aria-haspopup="menu"
            aria-expanded={moreAnchor !== null}
            title={t("更多", "More")}
          >
            <IconGrid size={18} />
          </button>
        )}
        <div className="flex-1" />
        {updateAvailable && onOpenDeploy && (
          <button
            type="button"
            onClick={onOpenDeploy}
            className="mb-2 flex h-9 w-9 items-center justify-center rounded-lg text-brand hover:bg-black/5"
            aria-label={t("有新版本可安装", "Update available")}
            title={t(`有更新 ${claudeLatest}`, `Update ${claudeLatest}`)}
          >
            <IconDownload size={18} />
          </button>
        )}
        {authRequired && (
          <button
            type="button"
            onClick={() => void askLogout()}
            className="mb-2 flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-black/5 hover:text-ink"
            aria-label={t("退出登录", "Sign out")}
            title={t("退出登录", "Sign out")}
          >
            <IconLogout size={18} />
          </button>
        )}
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-black/5 hover:text-ink"
          aria-label={t("设置", "Settings")}
          title={t("设置", "Settings")}
        >
          <IconSettings size={18} />
        </button>
        <Menu
          open={moreAnchor !== null}
          anchor={moreAnchor}
          onClose={() => setMoreAnchor(null)}
          width={216}
          align="start"
          items={moreItems}
        />
      </aside>
    );
  }

  const menuConv = menu ? conversations.find((c) => c.id === menu.id) ?? null : null;
  /** 菜单开在一条新建的空对话上：只剩「删除」可落地（判定与行内操作组同一个口径）。 */
  const menuBlank = menuConv ? isNewChat(menuConv, sigItemCount(sigs[menuConv.id])) : false;
  /**
   * 列表里**现在显示的**那些标题，分叉命名靠它避开撞名。
   *
   * 必须用 `titleOf`（含回落到首条消息的那些）而不是 `c.title`：同源分叉通常都没有
   * 自定义标题，只比 `title` 的话永远只得到 `（1）`。
   *
   * 现算而不是 `useMemo`：这里在 `collapsed` 的早退之后，加 hook 会破坏 hook 顺序；
   * 而它只在点「分叉会话」那一下用一次，几十条标题不值得占用一份记忆化。
   */
  const titlesInUse = () => conversations.map((c) => titleOf(c));

  return (
    <aside className="safe-top flex h-full w-full shrink-0 flex-col border-r border-line bg-panel md:w-[280px] md:pt-0">
      {/* 高度和其它两栏的表头对齐（56px），但不画分隔线：品牌区和工作区之间
          不需要一条横线，留白已经够区分。 */}
      <div className="flex h-14 shrink-0 items-center gap-2 px-3 pointer-coarse:h-15">
        {/* 品牌区只做标识，不是按钮：点标题/logo 就新建对话太容易误触，
            「新对话」有下面那个独立按钮。 */}
        <div className="flex min-w-0 items-center gap-2">
          <BrandMark size={25} className="shrink-0 text-ink pointer-coarse:h-[28px] pointer-coarse:w-[28px]" />
          <span className="truncate text-[15px] font-semibold tracking-tight text-ink pointer-coarse:text-[16px]">Claude Code</span>
        </div>
        <div className="ml-auto flex items-center gap-0.5">
          {standaloneUrl && (
            <a
              href={standaloneUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
              aria-label={t("在新标签页独立打开", "Open in new tab")}
              title={t("在新标签页独立打开", "Open in new tab")}
            >
              <IconExternal size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
            </a>
          )}
          <button
            type="button"
            onClick={onClose ?? onToggleCollapse}
            className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
            aria-label={onClose ? t("关闭侧栏", "Close sidebar") : t("收起侧栏", "Collapse sidebar")}
            title={onClose ? t("关闭", "Close") : t("收起侧栏", "Collapse sidebar")}
          >
            {onClose ? (
              <IconClose size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
            ) : (
              <IconPanel size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
            )}
          </button>
        </div>
      </div>

      <div className="px-3">
        <button
          type="button"
          onClick={startNewChat}
          disabled={starting}
          className="flex w-full items-center justify-center gap-2 rounded-[10px] border border-line-strong bg-canvas py-2 text-[13px] font-medium text-ink transition hover:bg-panel-strong disabled:opacity-50 pointer-coarse:py-2.5 pointer-coarse:text-[14px]"
        >
          <IconPlus size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
          {starting ? t("正在启动…", "Starting…") : t("新对话", "New conversation")}
        </button>
      </div>

      {/* 滚动视口：功能区与工作区区块共用同一个滚动容器——滚轮/触摸先整体滚走
          功能区，工作区工具条到达顶部后吸附住，下面的列表继续滚（对齐 DSH 的两段
          行为）。单滚动容器让手势天然连续，不依赖 DSH 的 scroll-state 容器查询与
          滚轮接力。`container-type: size` 给工作区区块提供 100cqh：搜索展开时它
          保持至少一屏高，结果很少不会把内容塌缩、又把功能区拉回工具条上方。 */}
      <div className="flex min-h-0 flex-1 flex-col [container-type:size]">
        <div ref={wsListRef} className="dsh-scroll min-h-0 flex-1 overflow-y-auto" onScroll={endHover}>
          {/* 功能区：和 DSH 一样放在「新对话」与工作区之间，一行一个入口。
              「更多」里可以取消固定，隐藏的入口只留在这里的菜单中。 */}
          <div className="mt-3 px-3">
        {visibleFeatures.map((f) => (
          // 行本身是容器而不是按钮：右侧还要嵌一颗固定按钮（按钮不能嵌套）。
          <div key={f.key} className="group/feature flex items-center">
            <button
              type="button"
              onClick={f.onClick}
              data-active={activeFeature === f.key ? "true" : undefined}
              aria-current={activeFeature === f.key ? "page" : undefined}
              className={`side-row min-w-0 flex-1 hover:text-ink ${activeFeature === f.key ? "font-medium text-ink" : "text-ink-2"}`}
            >
              {f.icon(15)}
              <span className="truncate text-[12.5px] pointer-coarse:text-[13.5px]">{f.label}</span>
            </button>
            <button
              type="button"
              onClick={() => pin(f.key)}
              aria-pressed={true}
              aria-label={t(`取消固定 ${f.label}`, `Unpin ${f.label}`)}
              title={t("取消固定（移入更多）", "Unpin (moves to More)")}
              // 功能行的「固定」图钉：宽屏 + 鼠标时悬停才露，其余情况常驻。
              // 它没有窄屏例外——功能区在抽屉里同样要能取消固定。
              className="shrink-0 rounded-md p-1.5 text-faint transition hover:bg-black/5 hover:text-ink pointer-coarse:p-2 md-hover:opacity-0 md-hover:focus-visible:opacity-100 md-hover:group-hover/feature:opacity-100"
            >
              <IconPin size={13} className="text-brand pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
            </button>
          </div>
        ))}
        {hiddenEntries.length > 0 && (
          <button
            type="button"
            onClick={toggleMore}
            className="side-row text-ink-2 hover:text-ink"
            aria-label={t("更多", "More")}
            aria-haspopup="menu"
            aria-expanded={moreAnchor !== null}
            title={t("更多", "More")}
          >
            <IconGrid size={15} />
            <span className="text-[12.5px] pointer-coarse:text-[13.5px]">{t("更多", "More")}</span>
          </button>
        )}
      </div>

          {/* 工作区区块：间距留在吸附区外（工具条自身不带 margin，否则吸附时会留缝）。 */}
          <div data-workspace-section className={`mt-4 ${searchOpen ? "min-h-[100cqh]" : ""}`}>
            {/* 工具条：标题 + 三个动作；点搜索时**在工具条里就地展开输入框**（对齐 DSH 的
                section 头），不再另起一行把下面的列表整体顶下去——搜索的瞬间正读到哪一条
                不该跟着跳。高度固定 36px（DSH 的 --workspace-toolbar-height），展开与收起
                都不改变列表的起点。滚动后 sticky 吸附在滚动视口顶部，必须不透明背景盖住
                从下面滚过去的行。
                **右沿要让开 8px 滚动条槽**（与列表 px-2 对齐）：移动端滚动条是压在内容上
                的 overlay，工具栏铺满整宽再叠 z-10 会把滚动条整段盖住——`mr-2` 让背景在
                槽前停住，`pr-1` 把右侧留白补回原来的 12px，按钮位置不变。 */}
            <div
              data-workspace-toolbar
              className="sticky top-0 z-10 mr-2 flex h-9 items-center gap-1 bg-panel pl-3 pr-1 pointer-coarse:h-11"
            >
        {!searchOpen ? (
          <>
            <span className="text-[12px] font-medium text-muted pointer-coarse:text-[13px]">{t("工作区", "Workspaces")}</span>
            <div className="ml-auto flex items-center gap-0.5">
              <button
                type="button"
                ref={searchButton}
                onClick={() => setSearchOpen(true)}
                className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
                aria-label={t("搜索对话", "Search conversations")}
                title={t("搜索", "Search")}
              >
                <IconSearch size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  // React 在事件回调返回后会把 currentTarget 置空；必须在事件里先取出来，
                  // 不能在 setState updater 里读（updater 可能延迟到渲染阶段执行）。
                  const anchor = e.currentTarget;
                  setViewAnchor((prev) => (prev ? null : anchor));
                }}
                className={`rounded-md p-1.5 hover:bg-black/5 pointer-coarse:p-2 ${
                  view.group !== "workspace" || view.sort !== "recent" || view.archive !== "hide"
                    ? "text-brand"
                    : "text-muted hover:text-ink"
                }`}
                aria-label={t("分组、排序与筛选", "Grouping, sorting and filtering")}
                aria-haspopup="menu"
                aria-expanded={viewAnchor !== null}
                title={t("分组、排序与筛选", "Grouping, sorting and filtering")}
              >
                <IconSliders size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
              </button>
              <button
                type="button"
                onClick={onAddWorkspace}
                className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
                aria-label={t("添加工作区", "Add workspace")}
                title={t("添加工作区", "Add workspace")}
              >
                <IconFolderPlus size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
              </button>
            </div>
          </>
        ) : (
          <div
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-line-strong bg-canvas px-2 py-1 focus-within:border-brand/60 pointer-coarse:px-2.5 pointer-coarse:py-1.5"
            // Esc 挂在包住输入框与「取消」的这一层：焦点 Tab 到「取消」上时用户仍然
            // 期待 Esc 能退出搜索。`isComposing` 必须判——中文输入法用 Esc 取消候选时
            // 也会走到这里，那一刻不该顺手把搜索关掉、把已输入的内容清空。
            onKeyDown={(e) => {
              if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
              e.stopPropagation();
              closeSearch();
            }}
          >
            <IconSearch size={13} className="shrink-0 text-faint pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("搜索工作区或对话", "Search workspaces or conversations")}
              aria-label={t("搜索工作区或对话", "Search workspaces or conversations")}
              className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-faint pointer-coarse:text-[13px]"
            />
            {/* 按钮上有可见文字「取消」就不再挂 `aria-label`：可访问名要包含可见文本
                （WCAG 2.5.3），覆盖成「关闭搜索」会让语音控制念不出屏幕上那个词。 */}
            <button
              type="button"
              onClick={closeSearch}
              className="shrink-0 rounded px-1 text-[11px] text-muted transition hover:bg-black/5 hover:text-ink pointer-coarse:px-1.5 pointer-coarse:py-0.5 pointer-coarse:text-[12px]"
            >
              {t("取消", "Cancel")}
            </button>
          </div>
        )}
      </div>

            <div className="mt-1 px-2 pb-3">
        {/* 空列表有两种意思，别都给「添加授权目录」那张卡：搜索没有命中时摆一颗
            加号会让人以为「这个搜索还得先加个工作区」。 */}
        {groups.length === 0 &&
          (query.trim() ? (
            <p className="mt-6 px-2 text-center text-[11.5px] leading-relaxed text-faint">
              {t("没有匹配的工作区或对话", "No matching workspaces or conversations")}
            </p>
          ) : (
            <button
              type="button"
              onClick={onAddWorkspace}
              className="mt-6 flex w-full flex-col items-center gap-2 rounded-xl border border-dashed border-line-strong px-4 py-6 text-center hover:bg-black/[0.02]"
            >
              <IconFolder size={22} className="text-faint pointer-coarse:h-6 pointer-coarse:w-6" />
              <span className="text-[12px] font-medium text-ink pointer-coarse:text-[13px]">{t("添加工作区", "Add workspace")}</span>
              <span className="text-[11px] leading-relaxed text-muted pointer-coarse:text-[12px]">{t("授权一个目录后，Claude 就能在其中工作。", "Authorize a directory and Claude can work there.")}</span>
            </button>
          ))}

        {groups.map((g) => {
          // 单列表：没有工作区分组标题，行首标出所属工作区。
          if (g.path === FLAT_KEY) {
            return (
              <div key={FLAT_KEY} className="mb-1">
                {/* 草稿态新对话页不属于任何工作区组（它没有 cwd 记录），单列表下放最前，
                    与分组模式里「钉在组首」同一个位置。 */}
                {newChatDraft && !query.trim() && renderDraftRow()}
                {g.conversations.length === 0 && !newChatDraft && (
                  <p className="px-2 py-1.5 text-[11px] text-faint">{t("暂无对话", "No conversations")}</p>
                )}
                {g.conversations.map((c) => renderConversation(c, FLAT_KEY, true))}
              </div>
            );
          }
          const open = expanded.has(g.path) || Boolean(query.trim());
          const isCurrent = g.path === currentWorkspace;
          // 组内会话里有当前这条（或它的子代理会话）→ 图标上主题色。
          const holdsActive = Boolean(activeId) && g.conversations.some((c) => c.id === activeId);
          // 这里只算「这一组现在露出几条」：可见项是排好序（最近更新优先）之后的尾部被折起来。
          const shown = query.trim()
            ? g.conversations
            : moreSessions.has(g.path)
              ? g.conversations
              : g.conversations.slice(0, SESSION_GROUP_LIMIT);
          const hiddenCount = g.conversations.length - shown.length;
          return (
            <div
              key={g.path}
              className="mb-1"
              style={g.depth > 0 ? { marginLeft: g.depth * 12 } : undefined}
            >
              {/* 高亮只画在悬停上（对齐 DSH）：当前工作区不再常亮——点击工作区行只负责
                  展开/收起，常亮那个底色会让人以为这里是「已选中的导航项」。
                  悬停高亮画在整行上（含右侧「⋯ / +」），只包住名字时底色会在图标前截断。 */}
              <div
                className={`group side-row relative gap-1 ${
                  wsReorderable && g.path !== OTHER_KEY ? "cursor-grab" : ""
                } ${wsDrag?.path === g.path ? "cursor-grabbing select-none opacity-50" : ""} ${
                  wsDrag?.over?.path === g.path ? "select-none" : ""
                }`}
                data-workspace={g.path}
                onPointerDown={wsReorderable ? (e) => onWsPointerDown(e, g) : undefined}
                onPointerMove={wsReorderable ? onWsPointerMove : undefined}
                // 只认发起拖拽的那个指针：第二根手指在任意行抬起不能结束这一次拖拽。
                onPointerUp={wsReorderable ? (e) => guardWsPointer(e.pointerId, () => endWsPress(true)) : undefined}
                onPointerCancel={wsReorderable ? (e) => guardWsPointer(e.pointerId, () => endWsPress(false)) : undefined}
                // 指针捕获被系统收回（元素重挂、拖出窗口）：当作取消，别留下半截状态。
                onLostPointerCapture={wsReorderable ? () => endWsPress(false) : undefined}
                onContextMenu={wsDrag ? (e) => e.preventDefault() : undefined}
                // 拖动结束后补发的那一次 click 会落在行内的按钮上：在捕获阶段吞掉，
                // 否则松手会把这一组展开/收起，或者弹出「工作区操作」菜单。
                onClickCapture={(e) => {
                  if (!wsSuppressClick.current) return;
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onPointerEnter={g.path === OTHER_KEY ? undefined : (e) => armHover(e, { kind: "ws", group: g })}
                onPointerLeave={endHover}
              >
                {wsDrag?.over?.path === g.path && wsDrag.path !== g.path && (
                  <span
                    className={`side-drop-line ${
                      wsDrag.over.half === "before" ? "side-drop-line-before" : "side-drop-line-after"
                    }`}
                  />
                )}
                <button
                  type="button"
                  onClick={() => onWorkspaceClick(g)}
                  disabled={!g.exists}
                  aria-expanded={open}
                  className={`flex min-w-0 flex-1 items-center gap-2 text-left ${isCurrent ? "text-ink" : "text-ink-2"} ${!g.exists ? "opacity-50" : ""}`}
                >
                  {/* 图标位（对齐 DSH）：平时是工作区文件夹，悬停/聚焦时换成展开箭头方向；
                      收起与展开是两张不同的文件夹，一眼能看出这组现在开着还是关着——
                      触屏没有 hover，状态只能靠这两张图区分。
                      组里有当前对话时图标带主题色：不用展开也知道「人在哪一组」。
                      两者叠在同一个 15px 的格子里靠透明度互换：换成背景色盖一层时，
                      行的悬停底色和那个小方块对不上，会露出一块补丁。 */}
                  <span
                    data-ws-active={holdsActive ? "true" : undefined}
                    className={`relative flex h-[15px] w-[15px] shrink-0 items-center justify-center pointer-coarse:h-[17px] pointer-coarse:w-[17px] ${
                      holdsActive ? "text-brand" : "text-muted"
                    }`}
                  >
                    <span className="flex items-center justify-center transition-opacity group-hover:opacity-0 group-has-focus-visible:opacity-0">
                      {/* 「其他对话」也走这两张文件夹图（对齐 DSH 的 Ungrouped 分组）：
                          它虽然不是真目录，但同样能展开/收起，换成终端图标会让这一组
                          没有「开着还是关着」的视觉线索。 */}
                      {open ? (
                        <IconFolderOpen size={15} data-ws-icon="open" className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
                      ) : (
                        <IconFolder size={15} data-ws-icon="closed" className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
                      )}
                    </span>
                    <span className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity group-hover:opacity-100 group-has-focus-visible:opacity-100">
                      {open ? (
                        <IconChevronDown size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
                      ) : (
                        <IconChevronRight size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
                      )}
                    </span>
                  </span>
                  <span className="truncate text-[12.5px] font-medium pointer-coarse:text-[13.5px]">{g.name}</span>
                  {!g.exists && g.path !== OTHER_KEY && <span className="shrink-0 text-[10px] text-warn pointer-coarse:text-[11px]">{t("不可用", "Missing")}</span>}
                </button>
                {g.path !== OTHER_KEY && (
                  <>
                    <button
                      type="button"
                      onClick={(e) => openWsMenu(e, g)}
                      className="rounded-md p-1 text-muted transition hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5 md-hover:opacity-0 md-hover:group-hover:opacity-100 md-hover:group-has-focus-visible:opacity-100"
                      aria-label={`${t("工作区操作", "Workspace actions")} ${g.path}`}
                      aria-haspopup="menu"
                      title={t("更多", "More")}
                    >
                      <IconMore size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        // 与 startNewChat 同一条规矩：先回对话区再建会话。少了这一步，
                        // 功能区整页视图还盖在上面，新对话建好了也看不见（入口仍在原地高亮）。
                        onOpenChat?.();
                        void startConversationIn(g.path);
                        // 移动端：抽屉里发起的「新建对话」都要让出位置，直接落到新会话上。
                        onClose?.();
                      }}
                      className="rounded-md p-1 text-muted transition hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5 md-hover:opacity-0 md-hover:group-hover:opacity-100 md-hover:group-has-focus-visible:opacity-100"
                      aria-label={`${t("在该工作区新建对话", "New conversation in this workspace")} ${g.path}`}
                      title={t("新建对话", "New conversation")}
                    >
                      <IconPlus size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
                    </button>
                  </>
                )}
              </div>

              {open && (
                <div className="mb-1">
                  {/* 草稿态新对话页钉在**当前工作区**那组的最前（落地时用的就是它的 cwd）。
                      搜索时不摆：那一行不是「匹配到的对话」，混在结果里会让人以为它一直在。 */}
                  {newChatDraft && isCurrent && !query.trim() && renderDraftRow()}
                  {g.conversations.length === 0 && !(newChatDraft && isCurrent) && (
                    <p className="px-2 py-1.5 text-[11px] text-faint">
                      {isCurrent && starting ? t("正在启动 Claude…", "Starting Claude…") : t("暂无对话", "No conversations")}
                    </p>
                  )}
                  {shown.map((c) => renderConversation(c, g.path, false))}
                  {/* 超过 5 条时只露最近更新的前几条（对齐 DSH）：侧栏是导航，
                      不是清单。折叠的是排好序之后的尾部，所以「最近更新优先」在
                      收起状态下同样成立；搜索时一律全露，不然搜索结果会被截掉。 */}
                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setMoreSessions((prev) => {
                          const next = new Set(prev);
                          next.add(g.path);
                          return next;
                        })
                      }
                      className="side-row text-faint hover:text-ink-2"
                    >
                      <span className="pl-[22px] text-[11.5px] pointer-coarse:text-[12.5px]">{t(`展开其余 ${hiddenCount} 个会话`, `Show ${hiddenCount} more conversations`)}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
            </div>
          </div>
        </div>
      </div>

      <div className="shrink-0 border-t border-line px-2 pb-[calc(env(safe-area-inset-bottom,0px)+8px)] pt-2 md:pb-2">
        {updateAvailable && onOpenDeploy && (
          <button
            type="button"
            onClick={onOpenDeploy}
            className="side-row text-brand hover:bg-brand/10"
            title={t(`有更新 ${claudeLatest}，点击去部署页安装`, `Update ${claudeLatest} available — open deployment`)}
          >
            <IconDownload size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
            <span className="text-[12px] pointer-coarse:text-[13px]">{t(`有更新 ${claudeLatest}`, `Update ${claudeLatest}`)}</span>
            <span className="ml-auto text-[10px] text-brand/80 pointer-coarse:text-[11px]">{t("去安装", "Install")}</span>
          </button>
        )}
        {authRequired && (
          <button type="button" onClick={() => void askLogout()} className="side-row text-muted hover:text-ink">
            <IconLogout size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
            <span className="text-[12px] pointer-coarse:text-[13px]">{t("退出登录", "Sign out")}</span>
          </button>
        )}
        <button type="button" onClick={onOpenSettings} className="side-row text-muted hover:text-ink">
          <IconSettings size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
          <span className="text-[12px] pointer-coarse:text-[13px]">{t("设置", "Settings")}</span>
        </button>
      </div>

      <Menu
        open={Boolean(wsMenu)}
        anchor={wsMenu?.anchor ?? null}
        onClose={() => setWsMenu(null)}
        items={
          wsMenu
            ? ([
                // 上移/下移与拖拽是**两条并列的入口**（会话排序也是这么分的）：
                // 触屏上拖拽要长按，键盘与读屏根本拿不到落点，没有这一对就等于
                // 「只有鼠标能改顺序」。顺序只在本设备生效，见 lib/sidebarView。
                ...(wsReorderable && wsMenu.path !== FLAT_KEY
                  ? [
                      {
                        id: "move-up",
                        label: t("上移", "Move up"),
                        icon: <IconChevronUp size={13} className="text-muted" />,
                        disabled: !wsCanStep(wsMenu.path, -1),
                        onSelect: () => stepWsOrder(wsMenu.path, -1),
                      },
                      {
                        id: "move-down",
                        label: t("下移", "Move down"),
                        icon: <IconChevronDown size={13} className="text-muted" />,
                        disabled: !wsCanStep(wsMenu.path, 1),
                        onSelect: () => stepWsOrder(wsMenu.path, 1),
                      },
                    ]
                  : []),
                { id: "rename", label: t("重命名", "Rename"), icon: <IconPencil size={13} className="text-muted" />, onSelect: () => void askRenameWorkspace(wsMenu) },
                { id: "reveal", label: t("在文件夹显示", "Show in files"), icon: <IconFolder size={13} className="text-muted" />, onSelect: () => revealWorkspace(wsMenu) },
                { id: "remove", label: t("删除工作区", "Delete workspace"), icon: <IconTrash size={13} />, danger: true, onSelect: () => void askRemove(wsMenu.path) },
              ] satisfies MenuItem[])
            : []
        }
      />

      <Menu
        open={moreAnchor !== null}
        anchor={moreAnchor}
        onClose={() => setMoreAnchor(null)}
        width={216}
        align="start"
        items={moreItems}
      />

      {hover?.kind === "conv" && (
        <ConversationPreview
          anchor={hover.anchor}
          conv={hover.conv}
          title={titleOf(hover.conv)}
          path={hover.conv.cwd}
          status={statusOf(hover.conv)}
          forkedFrom={titleOfForkedBy(hover.conv)}
        />
      )}

      {hover?.kind === "ws" && (
        <WorkspacePreview
          anchor={hover.anchor}
          name={hover.group.name}
          path={hover.group.path}
          exists={hover.group.exists}
          count={hover.group.conversations.length}
          lastUsed={hover.group.workspace?.last_used}
        />
      )}

      <Menu
        open={viewAnchor !== null}
        anchor={viewAnchor}
        onClose={() => setViewAnchor(null)}
        width={236}
        align="end"
        items={
          [
            {
              id: "g-workspace",
              group: t("分组方式", "Group by"),
              label: t("按工作区", "By workspace"),
              icon: <IconFolder size={13} className="text-muted" />,
              checked: view.group === "workspace",
              onSelect: () => setView((v) => ({ ...v, group: "workspace" })),
            },
            {
              id: "g-tree",
              label: t("按工作区树", "By workspace tree"),
              icon: <IconGitBranch size={13} className="text-muted" />,
              checked: view.group === "tree",
              onSelect: () => setView((v) => ({ ...v, group: "tree" })),
            },
            {
              id: "g-flat",
              label: t("单列表", "Single list"),
              icon: <IconPanel size={13} className="text-muted" />,
              checked: view.group === "flat",
              onSelect: () => setView((v) => ({ ...v, group: "flat" })),
            },
            {
              id: "s-manual",
              group: t("排序方式", "Sort by"),
              label: t("手动排序", "Manual order"),
              icon: <IconMore size={13} className="text-muted" />,
              checked: view.sort === "manual",
              onSelect: () => setView((v) => ({ ...v, sort: "manual" })),
            },
            {
              id: "s-recent",
              label: t("最近更新", "Last updated"),
              icon: <IconClock size={13} className="text-muted" />,
              checked: view.sort === "recent",
              onSelect: () => setView((v) => ({ ...v, sort: "recent" })),
            },
            {
              id: "f-hide",
              group: t("筛选会话", "Filter sessions"),
              label: t("隐藏已归档", "Hide archived"),
              icon: <IconArchive size={13} className="text-muted" />,
              checked: view.archive === "hide",
              onSelect: () => setView((v) => ({ ...v, archive: "hide" })),
            },
            {
              id: "f-all",
              label: t("全部对话（显示已归档）", "All (show archived)"),
              icon: <IconHistory size={13} className="text-muted" />,
              checked: view.archive === "all",
              onSelect: () => setView((v) => ({ ...v, archive: "all" })),
            },
            {
              id: "f-only",
              label: t(
                `仅显示已归档${archivedCount ? `（${archivedCount}）` : ""}`,
                `Archived only${archivedCount ? ` (${archivedCount})` : ""}`,
              ),
              icon: <IconArchive size={13} className="text-muted" />,
              checked: view.archive === "only",
              onSelect: () => setView((v) => ({ ...v, archive: "only" })),
            },
          ] satisfies MenuItem[]
        }
      />

      <Menu
        open={Boolean(menu && menuConv)}
        anchor={menu?.anchor ?? null}
        onClose={() => setMenu(null)}
        width={208}
        items={
          menuConv
            ? menuBlank
              ? // 新建的空对话：只有「删除」成立。重命名 / 置顶 / 归档 / 分叉都要一条有内容的
                // 对话才有对象；「重启 / 结束进程」又和「删除」几乎同义（空壳没有转录、
                // 也没有标题，结束之后它照样不在列表里），摆三条只会让人分不清该点哪条。
                ([
                  { id: "delete", label: t("删除", "Delete"), icon: <IconTrash size={13} />, danger: true, onSelect: () => void askDelete(menuConv) },
                ] satisfies MenuItem[])
              : ([
                { id: "rename", label: t("重命名", "Rename"), icon: <IconPencil size={13} className="text-muted" />, onSelect: () => void askRename(menuConv) },
                {
                  id: "pin",
                  label: menuConv.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin"),
                  icon: <IconPin size={13} className={menuConv.pinned ? "text-brand" : "text-muted"} />,
                  onSelect: () => void pinConversation(menuConv.id, !menuConv.pinned),
                },
                { id: "archive", label: menuConv.archived ? t("取消归档", "Unarchive") : t("归档", "Archive"), icon: <IconArchive size={13} className={menuConv.archived ? "text-brand" : "text-muted"} />, onSelect: () => askArchive(menuConv) },
                {
                  id: "fork",
                  // 复制的是上下文，不是权限：新进程要重新审批（CLI 的 fork 语义）。
                  label: t("分叉会话", "Fork conversation"),
                  icon: <IconGitBranch size={13} className="text-muted" />,
                  // 标题在原生加编号（`（1）`/`（2）`，撞名自动让位），不写「（分叉）」：
                  // 那个后缀四个字，标题长一点就被单行 `truncate` 吃掉，等于没有标记；
                  // 而且同一个源分叉两次会堆成「（分叉）（分叉）」。规则见 `lib/forkTitle`。
                  onSelect: () => void forkConversation(menuConv.id, forkTitle(titleOf(menuConv), titlesInUse(), locale)),
                },
                ...(SHOW_COPY_SESSION_ID
                  ? [
                      {
                        id: "copy-id",
                        label: t("复制 Session ID", "Copy session ID"),
                        // 前 8 位让人确认"复制的是哪一条"，完整 id 在剪贴板里。
                        hint: menuConv.id.slice(0, 8),
                        icon: <IconCopy size={13} className="text-muted" />,
                        onSelect: () => void copySessionId(menuConv),
                      },
                    ]
                  : []),
                ...(view.sort === "manual" && groupOf(menuConv)
                  ? [
                      {
                        id: "move-up",
                        label: t("上移", "Move up"),
                        icon: <IconChevronUp size={13} className="text-muted" />,
                        onSelect: () => {
                          const g = groupOf(menuConv);
                          if (g) stepOrder(g.path, g.conversations, menuConv.id, -1);
                        },
                      },
                      {
                        id: "move-down",
                        label: t("下移", "Move down"),
                        icon: <IconChevronDown size={13} className="text-muted" />,
                        onSelect: () => {
                          const g = groupOf(menuConv);
                          if (g) stepOrder(g.path, g.conversations, menuConv.id, 1);
                        },
                      },
                    ]
                  : []),
                ...(menuConv.live
                  ? [
                      // 两条都是对正在跑的进程动手：用主题色从一堆灰条目里跳出来。
                      { id: "restart", brand: true, label: t("重启进程", "Restart process"), icon: <IconRetry size={13} className="text-brand" />, onSelect: () => void askRestart(menuConv) },
                      { id: "stop", brand: true, label: t("结束进程", "Stop process"), icon: <IconStop size={13} className="text-brand" />, onSelect: () => void askStop(menuConv) },
                    ]
                  : // 进程没在跑：给一条显式的「启动」入口（等于发送消息时那次 spawn：
                    // 按这条对话记录里的模型 / 提供商 / 推理档位 / 权限档位 / 模式起）。
                    //
                    // **归档的不给**：归档在网关里等价于杀进程（见坑库 conversations-sync），
                    // 而且归档后的对话点不进去（`openOne` 只弹一句「先取消归档」）——
                    // 给它起一个用户看不见、也发不了消息的进程只是白占常驻槽位。
                    menuConv.archived
                    ? []
                    : [
                        {
                          id: "start",
                          brand: true,
                          label: t("启动进程", "Start process"),
                          icon: <IconPlay size={13} className="text-brand" />,
                          onSelect: () => void startProcess(menuConv),
                        },
                      ]),
                { id: "delete", label: t("删除", "Delete"), icon: <IconTrash size={13} />, danger: true, onSelect: () => void askDelete(menuConv) },
              ] satisfies MenuItem[])
            : []
        }
      />
    </aside>
  );
}
