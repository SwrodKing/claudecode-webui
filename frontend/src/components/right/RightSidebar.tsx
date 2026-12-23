import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { useT } from "../../lib/i18n";
import { useSidebarStore } from "../../store/useSidebarStore";
import { FilesPanel } from "./FilesPanel";
import { GitPanel } from "./GitPanel";
import { TracePanel } from "./TracePanel";
import {
  IconChevronDown,
  IconClose,
  IconExitFullscreen,
  IconFolder,
  IconFullscreen,
  IconGitBranch,
  IconGlobe,
  IconPanel,
  IconPlus,
  IconSubagent,
  IconSplit,
  IconTerminal,
  IconTimeline,
  IconFileText,
  IconTrace,
  IconUnsplit,
  IconWrench,
} from "../common/Icons";
import { SubagentPanel } from "./SubagentPanel";
import { FileTabPanel } from "./FileTabPanel";
import { ReviewPanel } from "./ReviewPanel";
import { EditDiffPanel } from "./EditDiffPanel";
import { TimelinePanel } from "../timeline/TimelinePanel";
import { BrowserPanel } from "./BrowserPanel";
import { FileIcon } from "../common/FileIcon";
import { useAppStore } from "../../store/useAppStore";
import { Menu, toggleAnchor, type MenuItem } from "../common/Menu";
import { errText } from "../../lib/errors";
import { browserTabLabel, canFrameUrl, normalizeBrowserUrl } from "../../lib/browserUrl";
import {
  MAX_TERMINALS,
  loadRightTabs,
  loadRightTabsAny,
  maxFileSeq,
  maxTermSeq,
  moveTabTo,
  restoreTabs,
  rightTabsScope,
  saveRightTabs,
  subscribeRightTabsScope,
  tabInsertSlot,
  type RightPane as PaneId,
  type RightTab as Tab,
  type RightTabKind as TabKind,
} from "../../lib/rightTabs";
import { baseName, relativeToWorkspace } from "../../lib/filePath";
import { deleteTerminal, listTerminals, type TerminalInfo } from "../../transport/terminal";

const TerminalView = lazy(() => import("./TerminalView"));

/*
 * 路径折算走 `lib/filePath.relativeToWorkspace`（工具卡片显示的相对路径也是它），
 * 不要在这里再写一份：两份规则一旦分叉，同一个文件在卡片上叫 `backend/config.go`、
 * 在这里被折成别的写法（或者反过来拒绝），点开的标签与显示的对不上。
 *
 * 它比这里原来那份多一条「等于工作区根时返回 `.`」：右栏不接受 `.`（那是目录，
 * `/api/fs/file` 读不了），调用方 `openFileTab` 会把它当成「没有路径」丢掉。
 */

interface Props {
  cwd: string;
  onClose: () => void;
  /**
   * 整个侧栏是否真的看得见。
   *
   * 功能区整页视图打开时侧栏只是 `display: none`（不卸载，避免终端断开重连与画面闪断），
   * 此时 Git 面板仍是「激活标签」，但它要是在后台继续订阅，NAS 上就会没人看也每 3 秒
   * 跑一次 git。所以「激活」要再与可见性相与。
   */
  visible?: boolean;
}

const WIDTH_KEY = "ccweb-right-width";
const FULLSCREEN_KEY = "ccweb-right-fullscreen";

/** 一份「对话作用域」的右侧栏：一排标签 + 两栏的选中项 + 分栏开关。 */
interface Surface {
  /**
   * 这份面的**稳定 id**（与作用域键无关）。
   *
   * 渲染时用它当 React key，而不是作用域键：`/clear` 换 id、新对话页落地成真实对话
   * 都会让作用域键变一次，而**面本身是同一个**——用键当 key 的话整棵子树会重挂，
   * 里面的终端随之断开 WS 重连（服务端进程还在，但画面会闪断），所以要让面本身不换 key。
   */
  uid: string;
  cwd: string;
  tabs: Tab[];
  activeA: string;
  activeB: string;
  split: boolean;
}

/** 没有标签时那三格都要有稳定引用：它们直接进 effect 的依赖数组。 */
const NO_TABS: Tab[] = [];

/**
 * 终端标签的显示编号：取当前未占用的最小正整数。
 *
 * 内部 tab id 仍单调递增（存档/React key 不撞）；只有人看见的 `bash` / `bash N`
 * 标签复用空位——关掉一个终端再新建，不该数字只增不减。
 */
function nextTerminalLabel(tabs: Tab[], extraLabels: string[] = []): string {
  const used = new Set<number>();
  const mark = (label: string) => {
    const m = /^bash(?: (\d+))?$/.exec(label.trim());
    if (!m) return;
    used.add(m[1] ? Number(m[1]) : 1);
  };
  for (const tab of tabs) {
    if (tab.kind === "terminal") mark(tab.label);
  }
  for (const label of extraLabels) mark(label);
  let n = 1;
  while (used.has(n)) n += 1;
  return n === 1 ? "bash" : `bash ${n}`;
}

/** 作用域的序号表：同一份里终端 / 文件标签各往后编号，互不撞 id。 */
interface ScopeSeq {
  term: number;
  file: number;
}

/** 分栏时每一边最少占的宽度比例：再窄连一个标签标题都放不下。 */
const SPLIT_MIN = 0.25;
const SPLIT_MAX = 0.75;
const SPLIT_DEFAULT = 0.5;
/** 分两栏所需的最小面板宽度（两栏各 280px）。不够时先试着把面板撑宽，
 *  视口也放不下就不给分栏入口——两栏各一百多像素连标签都排不下。 */
const SPLIT_MIN_WIDTH = 560;
/** 标签拖拽的启动阈值：鼠标走出这么远才算拖，不误伤「点一下切过去」。 */
const TAB_DRAG_THRESHOLD = 5;
/** 手指按住多久算「把标签拿起来」。
 *  标签条本身是横向滚动容器（`overflow-x-auto`），不先长按就分不清「拖标签」与
 *  「滚这一排标签」——手指一按上就进拖拽的话，标签一多横滑就废了。 */
const TAB_LONG_PRESS_MS = 400;
export const RIGHT_MIN_WIDTH = 300;
const RIGHT_MAX_WIDTH = 680;
const RIGHT_DEFAULT_WIDTH = 380;
/** 桌面左侧栏宽度（与 Sidebar 的 md:w-[280px] 一致）。 */
const LEFT_WIDTH = 280;
/** 对话区最小可用宽度：右侧栏再宽也不能把中间挤成一条缝。 */
const MIN_CHAT_WIDTH = 420;
/** 低于这个视口宽度就改成浮层，不再和对话区抢横向空间。 */
export const DOCK_MIN = LEFT_WIDTH + MIN_CHAT_WIDTH + RIGHT_MIN_WIDTH;

function readWidth(): number {
  try {
    const raw = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= RIGHT_MIN_WIDTH) return Math.min(raw, RIGHT_MAX_WIDTH);
  } catch {
    /* 隐私模式 */
  }
  return RIGHT_DEFAULT_WIDTH;
}

/** 全屏偏好只存浏览器：每台设备的屏幕尺寸不同，不该跟着 settings.json 走。 */
function readFullscreen(): boolean {
  try {
    return localStorage.getItem(FULLSCREEN_KEY) === "1";
  } catch {
    return false;
  }
}

/** 宽度同时受三件事约束：用户拖动值、视口比例、以及「给对话区留够地方」。 */
export function clampWidth(width: number, viewport = typeof window === "undefined" ? 1440 : window.innerWidth): number {
  const viewportMax = Math.max(RIGHT_MIN_WIDTH, viewport * 0.7);
  const chatMax = viewport - LEFT_WIDTH - MIN_CHAT_WIDTH;
  const max = Math.max(RIGHT_MIN_WIDTH, Math.min(RIGHT_MAX_WIDTH, viewportMax, chatMax));
  return Math.round(Math.min(Math.max(width, RIGHT_MIN_WIDTH), max));
}

/**
 * 跟踪视口宽度。
 *
 * 停靠判定和宽度收敛都必须是**响应式**的：窗口缩小时右侧栏要自己跟着变窄，
 * 而不是等用户拖一下才被 clamp 住。
 */
export function useViewportWidth(): number {
  const [viewport, setViewport] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return viewport;
}

/**
 * 把标签条横向滚到「目标标签完整可见」。
 *
 * 为什么要它：标签条藏了滚动条（`dsh-scroll-none`），而新开的终端 / 文件标签接在
 * 最右——窄栏里开出来立刻就露不全（甚至整个在视野外），界面上看起来就是
 * 「点了一下没反应」。切到某个标签也算「我要看它」。
 *
 * 三条口径：
 *   - **只走最小距离**，已经在视野里就一动不动——否则用户手动滚去翻别的标签，
 *     随便一次重渲染就被拽回来；
 *   - 停留边距随「标签宽 vs 容器宽」收敛：标签几乎占满整条时还留边距，左右两侧
 *     会互相顶，滚来滚去永远差那几像素；
 *   - 侧栏收起时是 `display:none`（量到 0 宽），直接跳过；`prefers-reduced-motion`
 *     下不做动画——要的是「看得见」，不是滑一下。
 */
export function revealTabInStrip(strip: HTMLElement | null, el: HTMLElement | null, pad = 6): boolean {
  if (!strip || !el || strip.clientWidth <= 0) return false;
  const box = strip.getBoundingClientRect();
  const tab = el.getBoundingClientRect();
  const edge = Math.min(pad, Math.max(0, (box.width - tab.width) / 2));
  let delta = 0;
  if (tab.left < box.left + edge) delta = tab.left - box.left - edge;
  else if (tab.right > box.right - edge) delta = tab.right - box.right + edge;
  if (Math.abs(delta) < 1) return false;
  const target = Math.max(0, strip.scrollLeft + delta);
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
  if (!reduce && typeof strip.scrollTo === "function") strip.scrollTo({ left: target, behavior: "smooth" });
  else strip.scrollLeft = target;
  return true;
}

const KIND_ICON = {
  files: IconFolder,
  git: IconGitBranch,
  terminal: IconTerminal,
  subagent: IconSubagent,
  trace: IconTrace,
  /** 文件标签的图标按扩展名给（`FileIcon`），这个只是兜底。 */
  file: IconFolder,
  browser: IconGlobe,
  review: IconFileText,
  edit: IconWrench,
  timeline: IconTimeline,
} as const;

/**
 * 标签拖拽的按键状态（从按下到松手，一次一个）。
 *
 * 只记「正在拖谁」与「当前落点」：插槽是按 DOM 现量的（`tabInsertSlot`），
 * 拖动中不落盘、不改 `tabs`——落位在松手那一刻一次性发生，所以中途取消
 * 不需要回滚任何状态。
 */
interface TabDragState {
  /** 被拖的标签。 */
  id: string;
  /** 它属于哪一栏：落点只在这一栏的标签里算。 */
  pane: PaneId;
  /** 按下点，用来判启动阈值。 */
  startX: number;
  startY: number;
  pointerId: number;
  /** 按下时命中的那颗标签（指针捕获挂在它身上）。 */
  el: HTMLElement;
  /** 等长按到点的定时器（触摸才有，鼠标为 null）。 */
  timer: number | null;
  /** 已经「拿起来」了：这之后每次 move 才算拖拽。 */
  active: boolean;
  /** 拿起来之后真的动过没有：长按到点但一步没挪就松手，那仍是一次点击。 */
  moved: boolean;
  /** 真手指：只有它要等长按，也只有它需要挡 touchmove。 */
  finger: boolean;
  /** 当前落点（插槽 + 提示线位置）；`null` = 没有落点（已在原处 / 离开了标签条）。 */
  hint: { slot: number; left: number } | null;
}

/** 拖动中要画的那点东西：只留渲染用得上的字段。 */
interface TabDragView {
  id: string;
  pane: PaneId;
  /** 提示线的横坐标（标签条内容坐标）；`null` = 还没算出落点。 */
  left: number | null;
}

interface DockProps {
  /** 用户是否打开着右侧栏。 */
  open: boolean;
  /** 功能区整页视图是否盖住了侧栏（侧栏被隐藏，但不要卸载）。 */
  covered: boolean;
  cwd: string;
  onClose: () => void;
}

/**
 * 右侧栏的挂载壳：**关掉只隐藏、不卸载**。
 *
 * 卸载等于把里面的标签全丢一遍：顶部标签、当前选中的那个、文件预览、终端 PTY
 * （`TerminalView` 的清理会断开 WS 附着并触发重连）。移动端关抽屉
 * 是高频动作，卸载一次就得从头开标签、重建终端，用户看到的就是「关一下标签就没了」。
 * 所以这里用 `display: none` 保留整棵子树，PTY 与跑着的命令继续活着；`visible` 传
 * false 让 Git 面板停掉 3 秒一次的订阅——看不见的屏幕上不该继续跑 git。
 *
 * 首次打开前不挂载。代码本身是**常加载**的（`App.tsx` 静态 import 它），
 * 门在这里的是子树：面板一挂载就发请求（文件树拉根目录、Git 起仓库状态与轮询），
 * 侧栏没打开时不该发。
 */
export function RightSidebarDock({ open, covered, cwd, onClose }: DockProps) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  if (!mounted) return null;
  const shown = open && !covered;
  return (
    <div className={shown ? "contents" : "hidden"}>
      <RightSidebar cwd={cwd} onClose={onClose} visible={shown} />
    </div>
  );
}

/**
 * 右侧栏：顶部一排标签页（文件 / Git / 每个终端各一个），桌面停靠、移动端全屏抽屉。
 *
 * 参照 DSH：没有「启动页 + 返回」那种切换，标签本身就是入口与关闭按钮，`+` 回到开始页。
 * **标签切走 / 关闭标签都只隐藏**：终端进程挂在服务端，关闭标签只是解除 WS 附着；
 * 要结束进程在开始页的「终端会话」里显式结束（或重启终端）。
 *
 * 桌面还有两件事（同样对齐 DSH）：
 *   - **全屏**：整块侧栏铺满视口（对话区留在下面不卸载），再点一次恢复停靠宽度；
 *   - **分栏**：左右两栏各自一排标签，可以同时看「文件 + Git」或「文件 + 终端」。
 *     所有标签面板始终挂在同一层里、只改定位与可见性，所以把标签在栏之间移动
 *     **不会重挂组件**——否则终端会断线重连、画面闪断（服务端进程不受影响）。
 */
export function RightSidebar({ cwd, onClose, visible = true }: Props) {
  const t = useT();
  const setCwd = useSidebarStore((s) => s.setCwd);
  const openRequest = useSidebarStore((s) => s.openRequest);
  const consumeOpenFile = useSidebarStore((s) => s.consumeOpenFile);
  const openUrlRequest = useSidebarStore((s) => s.openUrlRequest);
  const consumeOpenUrl = useSidebarStore((s) => s.consumeOpenUrl);
  const openReviewRequest = useSidebarStore((s) => s.openReviewRequest);
  const consumeOpenReview = useSidebarStore((s) => s.consumeOpenReview);
  const openEditDiffRequest = useSidebarStore((s) => s.openEditDiffRequest);
  const consumeOpenEditDiff = useSidebarStore((s) => s.consumeOpenEditDiff);
  const openTimelineRequest = useSidebarStore((s) => s.openTimelineRequest);
  const consumeOpenTimeline = useSidebarStore((s) => s.consumeOpenTimeline);
  const openTerminalRequests = useSidebarStore((s) => s.openTerminalRequests);
  const consumeOpenTerminal = useSidebarStore((s) => s.consumeOpenTerminal);
  const clearSubagentView = useAppStore((s) => s.clearSubagentView);
  // 存的是用户偏好；实际宽度每次都按当前视口收敛，窗口缩小后立刻跟着变窄。
  const [preferredWidth, setPreferredWidth] = useState(readWidth);
  const viewport = useViewportWidth();
  const docked = viewport >= DOCK_MIN;
  const width = clampWidth(preferredWidth, viewport);

  const [fullscreen, setFullscreen] = useState(readFullscreen);
  const fullActive = fullscreen && docked;

  const canSplit = docked && clampWidth(SPLIT_MIN_WIDTH, viewport) >= SPLIT_MIN_WIDTH;
  const [ratio, setRatio] = useState(SPLIT_DEFAULT);
  const [focused, setFocused] = useState<PaneId>("a");

  // 初始停在开始页：不自动开「文件」标签，由用户点卡片决定。
  //
  // `active` 为空串就是「这一栏在开始页」这个视图：顶部 `+` 是回到它的入口，
  // 标签行不卸载，避免终端断开重连与画面闪断（见下面的渲染分支）。
  //
  // **标签按对话各存一份**（`lib/rightTabs.rightTabsScope`，对齐 DSH 的
  // `dsh.sidebar-right.v1.<sessionId>`）：切对话 / 切工作区只换**显示哪一份**，
  // 别的对话开着的标签与终端**不关**——面板继续挂在同一层里、只隐藏，PTY 还活着，
  // 切回去连 scrollback 与跑着的命令都还在。同时它也是刷新后的存档单位。
  const [surfaces, setSurfaces] = useState<Record<string, Surface>>({});
  const activeSession = useAppStore((s) => s.activeId);
  const showToast = useAppStore((s) => s.showToast);
  const timelineEnabled = useAppStore((s) => Boolean(s.settings?.timeline_active));
  const settingsLoaded = useAppStore((s) => s.settings !== null);
  // 开始页「终端会话」：关闭标签只隐藏（进程仍在服务端），用紧凑的下拉入口重新进入 / 显式结束。
  const [terminalRoster, setTerminalRoster] = useState<TerminalInfo[]>([]);
  const [terminalMenuAnchor, setTerminalMenuAnchor] = useState<HTMLElement | null>(null);
  // 刚隐藏、服务端列表还没刷回来的标签名：避免在这几百毫秒窗口里新建终端撞出同名标签。
  const [closingTermLabels, setClosingTermLabels] = useState<string[]>([]);
  const [rosterTick, setRosterTick] = useState(0);
  /** 当前显示的是哪一份（对话 id；新对话页按工作区分桶）。空串 = 还没有工作区。 */
  const scope = cwd ? rightTabsScope(cwd, activeSession ?? null) : "";
  const current = scope ? surfaces[scope] : undefined;
  const surfaceReady = Boolean(current);
  const tabs = current?.tabs ?? NO_TABS;
  const activeA = current?.activeA ?? "";
  const activeB = current?.activeB ?? "";
  // 分栏：只有停靠、且面板放得下两栏时 `splitActive` 才成立。宽度或视口不够时
  // 下面的 effect 会把两栏合回一栏，不留一个看不见的 B 栏。
  const split = current?.split ?? false;
  const splitActive = split && canSplit && width >= SPLIT_MIN_WIDTH && Boolean(cwd);
  /**
   * 每份标签自己的序号（新终端 / 新文件标签往后编）。
   *
   * 放模块外的 ref 而不是 state：它只在 `openTab` / `openFileTab` 里递增一次，
   * 用它算 id 的同时还要把同一个 id 设为激活——放进 state 就得先读后写，
   * 连点两下会算出同一个序号。键是作用域。
   */
  const seqs = useRef(new Map<string, ScopeSeq>());
  /** 面 id 的发号器：只增不减，与作用域键无关（见 `Surface.uid`）。 */
  const surfaceSeq = useRef(0);
  /** 已经接过存档的作用域（见 `hydrate`：切回来不重读，否则终端标签会被换掉）。 */
  const hydrated = useRef(new Set<string>());
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const splitDrag = useRef<{ startX: number; startRatio: number; width: number } | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 标签一多就横向溢出：滚动条藏在 `dsh-scroll-none` 后面。
  // **不再劫持滚轮**：这一排是侧栏里的窄条，读者真正要滚的是下面的面板内容——把
  // 纵向滚轮换算成横向就得 `preventDefault`，鼠标停在标签条上就再也滚不动面板
  // （与代码块、命令块同一条规矩：纵轴一律交还浏览器原生滚动链）。横向滚动交给
  // 触控板横滑与 Shift+滚轮，那两条浏览器本来就认。
  const tabStripA = useRef<HTMLDivElement | null>(null);
  const tabStripB = useRef<HTMLDivElement | null>(null);
  const subagentView = useAppStore((s) => s.subagentView);
  const handledSubagent = useRef(0);

  /**
   * 标签重排的拖动状态（`null` = 没在拖）。
   *
   * 用 Pointer Events 而不是 HTML5 DnD：手机上 `dragstart` 根本不触发，而右侧栏在
   * 手机上是全屏抽屉、标签条就在最上面——那正是最想调整顺序的地方。与左侧栏的
   * 工作区拖拽同一套做法（那边是上下排，这里是横排，还要多一条长按，见下面）。
   */
  const [tabDrag, setTabDrag] = useState<TabDragView | null>(null);
  const tabPress = useRef<TabDragState | null>(null);
  /** 拖动结束后浏览器还会补一次 click：吞掉它，别顺手把标签又切一遍。 */
  const tabSuppressClick = useRef(false);

  /** 标签实际落在哪一栏：不分栏时所有标签都按 `a` 渲染。 */
  const paneOf = (tab: Tab): PaneId => (splitActive ? tab.pane : "a");

  /** 文件 / Git / 子代理在**每一栏各占一份**，id 带栏后缀；终端每次新建，id 已唯一。 */
  const scopedId = (base: string, pane: PaneId) => `${base}-${pane}`;

  /** 某一栏当前激活的标签；引用的标签不在这一栏时按「开始页」处理。 */
  const activeOf = (pane: PaneId): string => {
    const id = pane === "a" ? activeA : activeB;
    if (!id) return "";
    return tabs.some((tab) => tab.id === id && paneOf(tab) === pane) ? id : "";
  };

  /**
   * 改**当前这一份**面（`scope`）；没有工作区时（`scope === ""`）什么都不改。
   *
   * 所有标签操作都走这一个入口：以前它们是七八个 `setTabs` / `setActiveA` 各自改
   * 顶层状态，现在顶层是「按作用域的表」，散着改就一定会漏掉作用域、把别的对话的
   * 标签也一起卷进来。
   *
   * `patch` 拿到的是**那一份**并且必须返回新的对象（`surfaces` 的引用靠它换）。
   * 要读「改之前的 tabs」就直接用参数里的 `surface`，别读渲染期的 `tabs`：两个
   * `setSurfaces` 在同一帧里连着跑时，渲染期的值还是上一帧的。
   */
  const patchSurface = (patch: (surface: Surface) => Surface) => {
    if (!scope) return;
    setSurfaces((prev) => {
      const surface = prev[scope];
      if (!surface) return prev;
      const next = patch(surface);
      return next === surface ? prev : { ...prev, [scope]: next };
    });
  };

  /** 把服务端终端 id 写回某个作用域里的一条终端标签（新终端创建成功后回调）。 */
  const setTabTerminalId = (surfaceKey: string, tabId: string, terminalId: string) => {
    setSurfaces((prev) => {
      const surface = prev[surfaceKey];
      if (!surface) return prev;
      let changed = false;
      const tabsNext = surface.tabs.map((tab) => {
        if (tab.id !== tabId || tab.kind !== "terminal" || tab.terminalId === terminalId) return tab;
        changed = true;
        return { ...tab, terminalId };
      });
      return changed ? { ...prev, [surfaceKey]: { ...surface, tabs: tabsNext } } : prev;
    });
  };

  /** 改某一栏的激活标签（`""` = 回开始页）。 */
  const setActiveFor = (pane: PaneId, id: string) => {
    patchSurface((surface) => ({ ...surface, [pane === "a" ? "activeA" : "activeB"]: id }));
    setFocused(pane);
  };

  /** 标签标题：跟随界面语言（存档里那份是上次渲染时的语言，别照抄）。 */
  const tabLabel = (kind: TabKind, url?: string): string =>
    kind === "files"
      ? t("文件", "Files")
      : kind === "git"
        ? "Git"
        : kind === "review"
          ? t("本轮改动", "Changes")
          : kind === "edit"
            ? t("编辑改动", "Edit changes")
            : kind === "timeline"
              ? t("时间线", "Timeline")
              : kind === "browser"
          // 浏览器标签写**主机名**：这一排里只有它需要「一眼认出是哪个站」。
          ? browserTabLabel(url ?? "")
          : t("轨迹", "Trace");

  /**
   * 把某个作用域的一份存档接进 `surfaces`。
   *
   * 恢复不能放在 `useState` 的初始化里：`cwd`（`rightCwd`）与 `activeId` 由 App /
   * store 现算，首帧往往还是空的，那时读存档只会读到「没有工作区」。
   *
   * **已经接过的就不再读**：`hydrated` 里有这个键的意思就是「这一份已经在本机活着」
   * ——它上面可能挂着正在跑的终端（PTY 在 WS 上），重读存档等于把那个终端标签换掉，
   * 面板按 id 重挂 = 终端断线重连、画面闪断。切走再切回来只换显示，不重读。
   *
   * 读盘与副作用（`applyWidth` / 序号 ref）都在 updater **外面**：`setSurfaces` 的
   * updater 必须是纯函数（严格模式会跑两次），在里面发号或写 localStorage 会重复。
   *
   * 子代理标签按当前对话过滤，但**当前对话还不知道时不丢**（刷新后 bootstrap 是
   * 异步的）；真正该收掉的由「不属于这条对话的子代理」那条 effect 收拾。
   */
  const hydrate = (scopeKey: string, session: string | null, dir: string) => {
    if (!scopeKey || hydrated.current.has(scopeKey)) return;
    const saved = loadRightTabs(scopeKey, dir);
    if (!saved) {
      const any = loadRightTabsAny(scopeKey);
      if (any && any.cwd !== dir) {
        // 存档属于另一个目录（cwd 还没对齐）：不能当成「没有存档」建一份空面——
        // 紧随其后的落盘 effect 会把空面写回同一个 key，把原存档抹掉；也不标
        // hydrated，等 cwd 对齐后再接。
        return;
      }
    }
    hydrated.current.add(scopeKey);
    let restoredState = saved ? restoreTabs(saved, { activeSession: session, label: tabLabel }) : null;
    // 时间线开关已关闭时，新恢复出来的面也别带上时间线标签（否则会留下一个
    // 渲染为空的标签）。设置还没加载完时先保留，等加载完由清理 effect 收口。
    if (restoredState && settingsLoaded && !timelineEnabled && restoredState.tabs.some((tab) => tab.kind === "timeline")) {
      const tabs = restoredState.tabs.filter((tab) => tab.kind !== "timeline");
      const keep = (id: string, pane: PaneId) => {
        if (tabs.some((tab) => tab.id === id && (!restoredState!.split || tab.pane === pane))) return id;
        const fallback = tabs.filter((tab) => !restoredState!.split || tab.pane === pane).pop();
        return fallback?.id ?? "";
      };
      restoredState = {
        ...restoredState,
        tabs,
        activeA: keep(restoredState.activeA, "a"),
        activeB: keep(restoredState.activeB, "b"),
      };
    }
    if (restoredState) {
      // **分栏要用它自己的宽度接回来**：停靠宽度存在另一个键（`ccweb-right-width`，
      // 默认 380），而 380 < `SPLIT_MIN_WIDTH`（560）——只把 `split` 置真不做别的，
      // 「放不下两栏就合回一栏」那条 effect 会立刻把它并掉，存档等于没存
      // （表现就是「分栏之后刷新，分栏没了」）。与 `splitOff` 同一条处理：撑到能放下。
      if (restoredState.split) applyWidth(Math.max(readWidth(), SPLIT_MIN_WIDTH));
      // 新终端 / 新文件标签接着存档里的最大序号往下编，不撞上恢复出来的那些。
      seqs.current.set(scopeKey, {
        term: maxTermSeq(restoredState.tabs),
        file: maxFileSeq(restoredState.tabs),
      });
    }
    // 没有存档也要落一份空面：否则会一直被当成「还没接过」反复读盘。
    const next: Surface = restoredState
      ? {
          uid: `surface-${surfaceSeq.current++}`,
          cwd: dir,
          tabs: restoredState.tabs,
          activeA: restoredState.activeA,
          activeB: restoredState.activeB,
          split: restoredState.split,
        }
      : { uid: `surface-${surfaceSeq.current++}`, cwd: dir, tabs: [], activeA: "", activeB: "", split: false };
    setSurfaces((prev) => (prev[scopeKey] ? prev : { ...prev, [scopeKey]: next }));
  };

  useEffect(() => {
    if (!scope || !cwd) return;
    hydrate(scope, activeSession ?? null, cwd);
    // hydrate 只依赖传入的这几个值；tabLabel 跟语言走，不该因为切语言再读一遍存档。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, cwd, activeSession]);

  /**
   * 这一份面记的目录与当前的 `cwd` 对不上时的收口。
   *
   * 作用域是 `s:<对话 id>`，不含 cwd——而 App 的 `rightCwd` 是「对话的 cwd ?? 会话的
   * cwd ?? 当前工作区」三级回落，会话刚建、对话列表还没刷到时那三项会短暂不一致。
   * 状态不一致时**工作区内的文件标签必须清掉**：`tab.path` 是相对路径，留着它
   * `FileTabPanel` 会拿新目录 + 旧相对路径读另一个目录里的同名文件，标题还是那个名字、
   * 内容换了一棵树；而且同一个相对路径在正确目录里点开时会被按「已经开着」切过去，
   * 真正的那个文件永远看不到。（终端不动：它起在那个目录里，换的是这条面的显示，
   * 不是那个 shell。）
   *
   * **工作区外的（`host`）文件标签留着**：那是绝对路径，与 cwd 无关，换目录之后
   * 仍然指向同一个文件（而且它本来就不属于任何一棵工作区树）。
   *
   * 只在**目录真的变了**时动手，所以正常路径下这段什么也不做。
   */
  useEffect(() => {
    if (!scope || !cwd) return;
    setSurfaces((prev) => {
      const surface = prev[scope];
      if (!surface || surface.cwd === cwd) return prev;
      const tabs = surface.tabs.filter((tab) => tab.kind !== "file" || tab.host === true);
      const keep = (id: string) => (tabs.some((tab) => tab.id === id) ? id : "");
      return { ...prev, [scope]: { ...surface, cwd, tabs, activeA: keep(surface.activeA), activeB: keep(surface.activeB) } };
    });
  }, [scope, cwd]);

  // 每一份改动都落盘：刷新页面、移动端重进前端之后接着上次那排标签。
  //
  // 落的是**各自那份**（不是只落当前这份）：一份面在切走之后再改动是可能的
  // （后台的子代理面板、浏览器标签自己导航），只落当前这份就会漏。
  useEffect(() => {
    for (const [key, surface] of Object.entries(surfaces)) {
      if (!surface.cwd) continue;
      saveRightTabs(key, {
        cwd: surface.cwd,
        tabs: surface.tabs,
        activeA: surface.activeA,
        activeB: surface.activeB,
        split: surface.split,
      });
    }
  }, [surfaces]);

  /**
   * 选中的标签自己滚进视野。
   *
   * 新开的终端 / 文件标签接在标签条最右，窄栏里一开出来就是半截（或者整条都在
   * 视野外），而滚动条是藏起来的——看起来就是「点了没反应」。从对话里点「查看子代理」
   * 打开的标签同理。所以在**激活项变化之后**做一次最小距离的横向滚动。
   *
   * 只在激活项 / 标签集合 / 分栏 / 可见性变化时跑，**不跟着宽度拖动跑**：
   * 拖宽度时每帧都滚一下会把用户手动滚到的位置一直拽回来。
   * 侧栏收起时量到 0 宽，`revealTabInStrip` 自己会跳过；重新可见时这里补一次。
   */
  useEffect(() => {
    for (const pane of ["a", "b"] as PaneId[]) {
      const strip = pane === "a" ? tabStripA.current : tabStripB.current;
      const id = activeOf(pane);
      if (!strip || !id) continue;
      revealTabInStrip(strip, strip.querySelector<HTMLElement>(`[data-tab-id="${id}"]`));
    }
    // activeOf / paneOf 是渲染期的纯函数，它们的输入（tabs / activeA / activeB /
    // splitActive）都在下面这份依赖里，不需要单独列。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeA, activeB, splitActive, visible]);

  // 窗口缩到不再停靠、或者拖到放不下两栏时合回一栏：移动端是全屏抽屉，
  // 300px 的面板里两栏各只剩一百多像素。
  // 这里是**用户意图复位**（split=false），不是每次渲染临时折叠——留着一个看不见的
  // B 栏只会让标签列表与当前激活项对不上。
  useEffect(() => {
    if (!split) return;
    if (docked && width >= SPLIT_MIN_WIDTH) return;
    foldPanes();
    // foldPanes 只读当前渲染的 tabs / active，不放进依赖数组（与其它标签逻辑一致）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docked, split, width]);

  // 聊天里的「查看对话」只放一个请求到 store，标签的打开/切换留在这里做。
  //
  // 处理完必须把请求清掉：右侧栏关掉再打开会重新挂载，`handledSubagent` 这类 ref
  // 归零，留着请求就会被重放（用户只是收了侧栏，又被送进一个子代理标签）。
  useEffect(() => {
    if (!subagentView || subagentView.nonce === handledSubagent.current) return;
    handledSubagent.current = subagentView.nonce;
    if (!activeSession) return;
    openSubagentTab(activeSession, subagentView.agentId, subagentView.label);
    clearSubagentView();
    // openSubagentTab 只依赖 setState，故意不放进依赖数组。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subagentView, activeSession]);

  // 「重新可见」时刷新一次数据；所有面板都读同一份 store。
  //
  // 右侧栏收起现在是只隐藏不卸载（见 RightSidebarDock），不再靠重新挂载来重拉数据。
  // 不补这一步的话，收着侧栏时文件变了、分支切了，再打开看到的还是收起前那一屏。
  //
  // **换工作区不再在这里收拾标签**：标签按对话各存一份（`scope` 里带 cwd），
  // 换工作区就是换一份面——另一个目录的对话有自己的终端与文件标签，不该因为
  // 「切了个目录」被关掉。旧那份仍然挂在本机，切回去还在。
  const firstCwd = useRef(true);
  const seenCwd = useRef(cwd);
  const seenVisible = useRef(visible);
  useEffect(() => {
    const cwdChanged = seenCwd.current !== cwd;
    const becameVisible = visible && !seenVisible.current;
    seenCwd.current = cwd;
    seenVisible.current = visible;
    if (firstCwd.current) {
      firstCwd.current = false;
      void setCwd(cwd);
      return;
    }
    if (!cwdChanged && !becameVisible) return;
    // 看不见的时候不发请求：收着侧栏（或功能区盖着）时切工作区，数据留给
    // 「重新可见」那一次，别让没人看的界面向 NAS 拉目录树和 git status。
    if (visible) void setCwd(cwd);
  }, [cwd, visible, setCwd]);

  /**
   * 只留下**属于这一份面**的子代理标签。
   *
   * 子代理标签带着打开时的 `sessionId`：它只在那条对话里成立。以前切对话时要靠它
   * 把上一个对话的子代理标签关掉；现在每份面本来就只装自己那条对话的东西，正常
   * 路径下不会有别人的——但**存档与另一台设备**会：子代理标签的 id 里嵌着 sessionId
   * （`sub-<sid>-<agent>-a`），而 `restoreTabs` 在「当前对话还不知道」时是保留的
   * （刷新那一刻 bootstrap 还是异步的）。所以这里仍然要收一次：拿到的这一份如果
   * 带着别的对话的子代理，就是错的。
   */
  useEffect(() => {
    if (!scope || !activeSession) return;
    setSurfaces((prev) => {
      const surface = prev[scope];
      if (!surface) return prev;
      const stale = surface.tabs.filter(
        (tab) => tab.kind === "subagent" && tab.sessionId !== activeSession,
      );
      if (stale.length === 0) return prev;
      const gone = new Set(stale.map((tab) => tab.id));
      const tabsNext = surface.tabs.filter((tab) => !gone.has(tab.id));
      const keep = (id: string, pane: PaneId) =>
        tabsNext.some((tab) => tab.id === id && tab.pane === pane)
          ? id
          : (tabsNext.filter((tab) => tab.pane === pane).pop()?.id ?? "");
      return {
        ...prev,
        [scope]: { ...surface, tabs: tabsNext, activeA: keep(surface.activeA, "a"), activeB: keep(surface.activeB, "b") },
      };
    });
  }, [scope, activeSession]);

  /**
   * `/clear` 换了会话 id、新对话页落地成真实对话、某条对话被删除：本机这份面跟着搬 / 跟着丢。
   *
   * 存档由 `lib/rightTabs` 那边一起处理（同一个函数里先搬存档再发事件），这里只改
   * 内存：不搬的话 `/clear` 之后右栏会空掉、新对话页开好的终端也会凭空消失，而它们
   * 还在后台跑着，用户既看不到也关不掉。
   */
  useEffect(() => {
    return subscribeRightTabsScope((event) => {
      if (event.kind === "drop") {
        const key = `s:${event.id}`;
        hydrated.current.delete(key);
        setSurfaces((prev) => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
        return;
      }
      // 搬：新 id 上已经有面就保留新的（另一台设备先迁过 / 用户已经在新 id 上开过东西）。
      const from = event.kind === "rekey" ? `s:${event.from}` : rightTabsScope(event.cwd, null);
      const to = event.kind === "rekey" ? `s:${event.to}` : `s:${event.id}`;
      /**
       * 只有**源面真的在本机活着**（`hydrated` 里有它）时才把新键也标成已接过。
       *
       * 无条件标记是个坑：`/clear` 很可能发生在用户正看着别的对话时，那条对话的面
       * 压根没建过——这时把新键标成「已接过」，等用户真的切过去，`hydrate` 什么都不读，
       * 右栏永远空着，而存档明明还在（`lib/rightTabs` 已经搬好了）。
       */
      const owned = hydrated.current.has(from);
      if (owned) {
        hydrated.current.add(to);
        hydrated.current.delete(from);
      }
      setSurfaces((prev) => {
        const source = prev[from];
        if (!source) return prev;
        const next = { ...prev };
        // 地址（cwd）跟着对话走：`/clear` 之后还是同一个目录。
        if (!next[to]) next[to] = source;
        delete next[from];
        return next;
      });
      // 序号表跟着搬（同上，在 updater 外面做：updater 要是纯函数）。
      const movedSeq = seqs.current.get(from);
      if (movedSeq) {
        if (!seqs.current.has(to)) seqs.current.set(to, movedSeq);
        seqs.current.delete(from);
      }
    });
  }, []);

  /** 拖动中的宽度：只改 state，不落盘（pointermove 每秒几十次，localStorage 是同步 IO）。 */
  const previewWidth = (next: number) => setPreferredWidth(clampWidth(next, viewport));

  /** 真正落盘的宽度：拖动结束、键盘微调、双击复位走这条。 */
  const applyWidth = (next: number) => {
    const value = clampWidth(next, viewport);
    setPreferredWidth(value);
    try {
      localStorage.setItem(WIDTH_KEY, String(value));
    } catch {
      /* 隐私模式 */
    }
  };

  const toggleFullscreen = () => {
    setFullscreen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(FULLSCREEN_KEY, next ? "1" : "0");
      } catch {
        /* 隐私模式 */
      }
      return next;
    });
  };

  /**
   * 在盖住对话区的面板里完成「要回对话区」的动作后，把挡住对话区的那层收掉。
   *
   * 三种动作：轨迹里点「模型请求 / 工具 / 步骤」（带我去看那一条）、预览里选
   * 「引用文本」、文件/目录行菜单里点「引用到对话」（下一步都是接着写）。对话区在后面
   * 已经滚过去了 / 引用已经插进输入框，但移动端（抽屉）与桌面全屏下整块面板盖在对话
   * 上面，用户看到的只是「点了没反应」。停靠模式下侧栏本来就不遮挡对话区，收起来反而
   * 把用户正在看的东西藏掉，所以不动它。
   */
  const closeOnJump = () => {
    if (!docked || fullActive) onClose();
  };

  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    drag.current = { startX: event.clientX, startWidth: width };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current) return;
    // 没有按键还收到 move 说明 pointerup 丢了（拖出窗口、拖拽中弹了右键菜单、
    // 期间布局变化导致元素重挂）：不复位的话之后**鼠标只是划过那条 8px**就会改宽度。
    if (event.buttons === 0) {
      drag.current = null;
      return;
    }
    // 左缘向左拖 = 变宽。
    previewWidth(current.startWidth + (current.startX - event.clientX));
  };
  const onResizeEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current) {
      // 拖动结束才落盘一次。
      applyWidth(preferredWidth);
      drag.current = null;
    }
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已释放 */
    }
  };
  /** 指针捕获被系统收回（元素重挂、拖出窗口）：当作拖动结束，别留下半截状态。 */
  const onResizeLost = () => {
    if (!drag.current) return;
    applyWidth(preferredWidth);
    drag.current = null;
  };
  const onSplitLost = () => {
    splitDrag.current = null;
  };

  const onResizeKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      applyWidth(width + 16);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      applyWidth(width - 16);
    } else if (event.key === "Home") {
      event.preventDefault();
      applyWidth(RIGHT_MIN_WIDTH);
    } else if (event.key === "End") {
      event.preventDefault();
      applyWidth(RIGHT_MAX_WIDTH);
    }
  };

  const onSplitStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = bodyRef.current;
    if (!splitActive || !el) return;
    event.preventDefault();
    splitDrag.current = { startX: event.clientX, startRatio: ratio, width: el.getBoundingClientRect().width };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onSplitMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = splitDrag.current;
    if (!current || current.width <= 0) return;
    if (event.buttons === 0) {
      splitDrag.current = null;
      return;
    }
    const next = current.startRatio + (event.clientX - current.startX) / current.width;
    setRatio(Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, next)));
  };
  const onSplitEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    splitDrag.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已释放 */
    }
  };
  const onSplitKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.08 : 0.02;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setRatio((value) => Math.max(SPLIT_MIN, value - step));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setRatio((value) => Math.min(SPLIT_MAX, value + step));
    }
  };

  /** 这一份面的序号表（新终端 / 新文件标签往后编），缺了就按 0 起步。 */
  const seqOf = (): ScopeSeq => {
    const hit = scope ? seqs.current.get(scope) : undefined;
    if (hit) return hit;
    const fresh: ScopeSeq = { term: 0, file: 0 };
    if (scope) seqs.current.set(scope, fresh);
    return fresh;
  };

  /**
   * 打开标签：文件 / Git / 子代理在**每一栏各占一份**，终端每次新建。
   *
   * 分栏时目标栏默认是**当前聚焦的那一栏**：点哪一栏的卡片就在哪一栏打开。
   * 同一种面板在另一栏里开着**不搬过来**——搬走会让那一栏突然空掉，用户看到的
   * 就是「分栏后还是只能同时看一个面板」；而两栏各开一份文件 / Git 本来就有用
   * （左边浏览、右边预览另一个）。同一栏里已经开着才切过去。
   */
  const openTab = (kind: TabKind, pane?: PaneId): PaneId => {
    const target: PaneId = splitActive ? (pane ?? focused) : "a";
    if (kind === "terminal") {
      if (tabs.filter((tab) => tab.kind === "terminal").length >= MAX_TERMINALS) return target;
      const seq = seqOf();
      seq.term += 1;
      const n = seq.term;
      const id = `term-${n}`;
      // 内部 id 单调递增；显示编号复用已关闭标签留下的最小空位（同时避开隐藏终端保留的名字）。
      const tab: Tab = {
        id,
        kind: "terminal",
        label: nextTerminalLabel(tabs, [
          ...terminalRoster.map((info) => info.title ?? ""),
          ...closingTermLabels,
        ]),
        pane: target,
      };
      patchSurface((surface) => ({
        ...surface,
        tabs: [...surface.tabs, tab],
        [target === "a" ? "activeA" : "activeB"]: id,
      }));
      setFocused(target);
      return target;
    }
    if (kind === "browser") return openBrowserTab("", target);
    const id = scopedId(kind, target);
    const tab: Tab = { id, kind, label: tabLabel(kind), pane: target };
    patchSurface((surface) => ({
      ...surface,
      tabs: surface.tabs.some((existing) => existing.id === id) ? surface.tabs : [...surface.tabs, tab],
      [target === "a" ? "activeA" : "activeB"]: id,
    }));
    setFocused(target);
    return target;
  };

  /** 已经处理到哪一条打开请求（按 store 里的 `seq` 去重）。 */
  const handledOpenFile = useRef(0);

  /**
   * 打开浏览器标签（**每一栏各一份**，地址换了就换页而不是再开一个）。
   *
   * 为什么不像文件标签那样「一条链接一个标签」：每个标签背后是一整页站点的资源
   * （图片、脚本、字体），对话里连点三条链接就是三个完整页面挂在 NAS 上跑。
   * 而去重成「一个标签」不会丢掉任何东西——`BrowserPanel` 自己记着这一栏的
   * 前进后退历史，往回退一步就能回到上一条。
   */
  const openBrowserTab = (rawUrl: string, pane?: PaneId): PaneId => {
    const target: PaneId = splitActive ? (pane ?? focused) : "a";
    // **本应用自身的地址不许进 iframe**（`canFrameUrl` 的另一半是「只放行 http(s)」）：
    // iframe 带着 `allow-same-origin`，同源页面能摘掉自己的 sandbox 读走访问令牌。
    const url = canFrameUrl(rawUrl) ? normalizeBrowserUrl(rawUrl) : null;
    const id = scopedId("browser", target);
    // 一次 `patchSurface` 覆盖两种情形（有地址 / 没地址）：分两次写的话，空地址那条
    // 分支得先用渲染期的 `tabs` 判重，而它可能是上一帧的值——连点两条链接时
    // 会多出一个标签。判重一律在 updater 里做。
    patchSurface((surface) => {
      const hit = surface.tabs.find((tab) => tab.id === id);
      if (!url) {
        // 认不出来的地址（`javascript:` / 相对路径）：只开一个空面板，让地址栏有
        // 地方可以敲。不把这条串塞进 iframe。
        return hit ? surface : { ...surface, tabs: [...surface.tabs, { id, kind: "browser", label: tabLabel("browser"), pane: target }] };
      }
      // 地址变了就**换掉这个标签的内容**，但保住它在标签条里的位置：每点一条链接
      // 就把标签搬到最右边，用户刚记住的「浏览器在第三个」就没了。
      const label = browserTabLabel(url);
      if (!hit) return { ...surface, tabs: [...surface.tabs, { id, kind: "browser", label, pane: target, url }] };
      if (hit.url === url && hit.label === label) return surface;
      return { ...surface, tabs: surface.tabs.map((tab) => (tab.id === id ? { ...tab, url, label } : tab)) };
    });
    setActiveFor(target, id);
    return target;
  };

  /** 已经处理到哪一条「在浏览器打开」的请求（与文件那条同一套 seq 去重）。 */
  const handledOpenUrl = useRef(0);

  /**
   * 面板里换了页：把新地址写回标签（标题跟着换主机名）。
   *
   * **写回是必要的**：标签状态按对话落盘，刷新页面之后能回到的只有标签上记着的
   * 那个地址。不写的话「浏览器标签恢复到打开时那一页」，用户刚翻到的文章就没了。
   * 只在 `url` / `label` 真的变了时改引用，避免 iframe 每次 load 都触发一次落盘。
   */
  const updateBrowserTab = (id: string, url: string) => {
    patchSurface((surface) => {
      const hit = surface.tabs.find((tab) => tab.id === id);
      if (!hit) return surface;
      const label = browserTabLabel(url);
      if (hit.url === url && hit.label === label) return surface;
      return { ...surface, tabs: surface.tabs.map((tab) => (tab.id === id ? { ...tab, url, label } : tab)) };
    });
  };

  /**
   * 对话正文里的链接落到这里：**要在右侧栏的标签里打开，不是新窗口**。
   *
   * 与文件路径那条同一套「先登记请求、再开侧栏」：`RightSidebarDock` 要 open 才
   * 挂载，挂载之后才读 store 里的那条请求。
   */
  useEffect(() => {
    const req = openUrlRequest;
    if (!req || req.seq <= handledOpenUrl.current) return;
    handledOpenUrl.current = req.seq;
    openBrowserTab(req.url);
    consumeOpenUrl();
    // openBrowserTab 只依赖 tabs 与 setState；seq 已保证同一个请求只处理一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openUrlRequest]);
  /**
   * 打开一个**文件标签**（一个文件一个标签，对齐 DSH 的 `file:` viewer）。
   *
   * 同一个路径已经开着就切过去（不重复开）；不同文件各占一个，标题是文件名。
   * 工作区内的路径统一按相对写法存：`/api/fs/file` 的 `cleanRel` 只认相对路径，
   * 而调用方给的可能是绝对路径（工具卡片里的 `file_path` 就是）。
   *
   * `host` 为真时是**工作区外的绝对路径**（思维链里的 `/tmp` 产物）：`path` 原样
   * 存绝对写法，预览走 `/api/fs/host-*`。去重键要把 `host` 一起算进去——同一个
   * 路径串在工作区内外是两回事。
   */
  const openFileTab = (rawPath: string, host = false): PaneId => {
    const target: PaneId = splitActive ? focused : "a";
    const path = host ? rawPath.trim() : relativeToWorkspace(rawPath, cwd);
    // `.` 是「路径就是工作区根」，那是目录：`/api/fs/file` 读不了，开出来是一个
    // 报错的空标签。与「空路径」一起当成没有目标。
    if (!path || path === ".") return target;
    const existing = tabs.find((tab) => tab.kind === "file" && tab.path === path && (tab.host === true) === host);
    if (existing) {
      // 已经开着：切过去。它在另一栏时也切到那一栏（用户要的是看这个文件）。
      setActiveFor(paneOf(existing), existing.id);
      return paneOf(existing);
    }
    const seq = seqOf();
    seq.file += 1;
    const id = `file-${seq.file}`;
    const label = path.split("/").pop() || path;
    const tab: Tab = host ? { id, kind: "file", label, pane: target, path, host: true } : { id, kind: "file", label, pane: target, path };
    patchSurface((surface) => ({
      ...surface,
      tabs: [...surface.tabs, tab],
      [target === "a" ? "activeA" : "activeB"]: id,
    }));
    setFocused(target);
    return target;
  };

  /**
   * 正文灯箱的「在右侧栏打开」与工具卡片里的文件路径都走这里。
   *
   * **一个文件一个标签**（对齐 DSH 的 `file:` viewer）：以前是把「文件」标签切到
   * 预览态，点第二个文件就把第一个顶掉、也翻不回去；现在按路径开独立标签，
   * 同一个文件再点只切回已经开着的那个。
   *
   * 请求只消费一次：**由 store 记「已处理」，不靠组件内的 ref**。关掉侧栏再打开
   * 会重新挂载，ref 归零，留着请求就会被重放（又一个文件标签）。
   */
  useEffect(() => {
    const req = openRequest;
    if (!req || req.seq <= handledOpenFile.current) return;
    handledOpenFile.current = req.seq;
    openFileTab(req.path, req.host === true);
    consumeOpenFile();
    // openFileTab 只依赖 tabs 与 setState；seq 已保证同一个请求只处理一次，
    // 放进依赖数组反而会在标签变化时重复触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest]);

  /** 已经处理到哪一条「本轮改动」打开请求（与文件 / 浏览器那条同一套 seq 去重）。 */
  const handledOpenReview = useRef(0);

  /**
   * 打开（或切到）本会话的「本轮改动」标签，落在指定的文件路径上。
   *
   * 每一栏各一份（与文件 / Git / 子代理一致）；同一栏里已经开着就只更新选中路径与
   * 刷新令牌（`reloadKey` = 请求 seq：同一会话的新一轮重新点卡片要重拉摘要 / diff），
   * 不新开第二个标签——后端每会话只保留最近一轮。
   */
  const openReviewTab = (sessionId: string, path: string, reloadKey: number) => {
    if (!sessionId) return;
    const target: PaneId = splitActive ? focused : "a";
    const id = scopedId("review", target);
    patchSurface((surface) => {
      const existing = surface.tabs.find((tab) => tab.kind === "review" && paneOf(tab) === target);
      const activeKey = target === "a" ? "activeA" : "activeB";
      if (existing) {
        return {
          ...surface,
          tabs: surface.tabs.map((tab) =>
            tab.id === existing.id ? { ...tab, path, reloadKey } : tab,
          ),
          [activeKey]: existing.id,
        };
      }
      const tab: Tab = { id, kind: "review", label: tabLabel("review"), pane: target, path, reloadKey };
      return { ...surface, tabs: [...surface.tabs, tab], [activeKey]: id };
    });
    setFocused(target);
  };

  /** 面板内切换了文件：把路径写回标签（再次从卡片打开 / 刷新恢复时保持选择）。 */
  const updateReviewTab = (id: string, path: string) => {
    patchSurface((surface) => {
      const hit = surface.tabs.find((tab) => tab.id === id);
      if (!hit || hit.path === path) return surface;
      return { ...surface, tabs: surface.tabs.map((tab) => (tab.id === id ? { ...tab, path } : tab)) };
    });
  };

  /** 改动卡点一行：消费请求并在右侧栏打开本轮改动对比。 */
  useEffect(() => {
    const req = openReviewRequest;
    if (!req || req.seq <= handledOpenReview.current) return;
    handledOpenReview.current = req.seq;
    consumeOpenReview();
    if (!activeSession || req.sessionId !== activeSession) return;
    openReviewTab(activeSession, req.path, req.seq);
    // openReviewTab 只依赖 tabs 与 setState；seq 已保证同一个请求只处理一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openReviewRequest, activeSession]);

  /** 已经处理到哪一条「编辑改动」打开请求（与 review / 文件那条同一套 seq 去重）。 */
  const handledOpenEditDiff = useRef(0);

  /**
   * 打开（或切到）本会话的「编辑改动」标签，展示某一次工具调用的单次补丁。
   *
   * 每一栏各一份（与 review / 文件 / Git 一致）；同一栏里已经开着就只更新工具调用
   * 标识、路径与标题，不新开第二个标签——点历史轮里相邻的两次编辑时替换当前内容，
   * 避免右栏被一串 diff 标签塞满。
   */
  const openEditDiffTab = (
    sessionId: string,
    target: { toolUseId: string; itemId: string; path: string },
  ) => {
    if (!sessionId) return;
    const pane: PaneId = splitActive ? focused : "a";
    const id = scopedId("edit", pane);
    const label = baseName(target.path) || t("编辑改动", "Edit changes");
    patchSurface((surface) => {
      const existing = surface.tabs.find((tab) => tab.kind === "edit" && paneOf(tab) === pane);
      const activeKey = pane === "a" ? "activeA" : "activeB";
      if (existing) {
        return {
          ...surface,
          tabs: surface.tabs.map((tab) =>
            tab.id === existing.id
              ? {
                  ...tab,
                  label,
                  path: target.path,
                  toolUseId: target.toolUseId,
                  itemId: target.itemId,
                  sessionId,
                }
              : tab,
          ),
          [activeKey]: existing.id,
        };
      }
      const tab: Tab = {
        id,
        kind: "edit",
        label,
        pane,
        path: target.path,
        toolUseId: target.toolUseId,
        itemId: target.itemId,
        sessionId,
      };
      return { ...surface, tabs: [...surface.tabs, tab], [activeKey]: id };
    });
    setFocused(pane);
  };

  /** 思考链里的编辑路径：消费请求并在右侧栏打开「编辑改动」标签。 */
  useEffect(() => {
    const req = openEditDiffRequest;
    if (!req || req.seq <= handledOpenEditDiff.current) return;
    handledOpenEditDiff.current = req.seq;
    consumeOpenEditDiff();
    if (!activeSession || req.sessionId !== activeSession) return;
    openEditDiffTab(activeSession, req);
    // openEditDiffTab 只依赖 tabs 与 setState；seq 已保证同一个请求只处理一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openEditDiffRequest, activeSession]);

  /** 已经处理到哪一条「打开时间线」请求（与其它 openRequest 同一套 seq 去重）。 */
  const handledOpenTimeline = useRef(0);
  useEffect(() => {
    const req = openTimelineRequest;
    if (!req || req.seq <= handledOpenTimeline.current) return;
    handledOpenTimeline.current = req.seq;
    consumeOpenTimeline();
    if (!timelineEnabled || !scope) return;
    openTab("timeline");
    // openTab 只依赖 tabs 与 setState；seq 已保证同一个请求只处理一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTimelineRequest, timelineEnabled, scope]);

  /** 模型 terminal_open 打开的 agent 终端：在当前对话的右侧栏自动开标签页。 */
  useEffect(() => {
    if (!scope || !activeSession || !surfaceReady) return;
    const pending = openTerminalRequests.filter((req) => req.sessionId === activeSession);
    const opened = new Set<string>();
    for (const req of pending) {
      if (opened.has(req.terminalId)) {
        consumeOpenTerminal(req.seq);
        continue;
      }
      if (openBoundTerminalTab(req.terminalId, req.title)) {
        opened.add(req.terminalId);
        consumeOpenTerminal(req.seq);
      } else {
        // 标签数到顶时把请求消费掉并在开始页的「终端会话」里保留入口；否则请求会一直
        // 挂在队列里，之后每次开关侧栏都重新弹一次。
        consumeOpenTerminal(req.seq);
        showToast(t(`最多同时打开 ${MAX_TERMINALS} 个终端标签，请先关闭不用的标签`, `At most ${MAX_TERMINALS} terminal tabs can be open`));
      }
    }
    // openBoundTerminalTab 只读当前渲染的面并 setState；请求按 seq 消费去重。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTerminalRequests, scope, activeSession, surfaceReady]);

  useEffect(() => {
    setTerminalRoster([]);
    setClosingTermLabels([]);
  }, [scope]);

  /** 开始页显示期间轮询服务端保留的终端：关闭标签只隐藏，这里提供重新进入 / 显式结束的入口。 */
  useEffect(() => {
    if (!visible || !scope || !surfaceReady) return;
    const onStartPage = activeOf("a") === "" || (splitActive && activeOf("b") === "");
    if (!onStartPage) return;
    let cancelled = false;
    const load = async () => {
      try {
        const list = await listTerminals(activeSession ? { conversation: activeSession } : { cwd });
        if (cancelled) return;
        const items = Array.isArray(list) ? list : [];
        setTerminalRoster(activeSession ? items : items.filter((info) => !info.conversation));
        setClosingTermLabels([]);
      } catch {
        if (!cancelled) setTerminalRoster([]);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // activeOf 由 activeA/activeB/tabs/splitActive 现算；这些值已进依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, scope, surfaceReady, activeSession, cwd, activeA, activeB, splitActive, tabs, rosterTick]);

  /** 关闭时间线开关后，把已经存下来的时间线标签从所有右栏面里摘掉。 */
  useEffect(() => {
    if (!settingsLoaded || timelineEnabled) return;
    setSurfaces((prev) => {
      let changed = false;
      const next: Record<string, Surface> = {};
      for (const [key, surface] of Object.entries(prev)) {
        if (!surface.tabs.some((tab) => tab.kind === "timeline")) {
          next[key] = surface;
          continue;
        }
        changed = true;
        const tabs = surface.tabs.filter((tab) => tab.kind !== "timeline");
        const keep = (id: string, pane: PaneId) => {
          if (tabs.some((tab) => tab.id === id && (!surface.split || tab.pane === pane))) return id;
          const fallback = tabs.filter((tab) => !surface.split || tab.pane === pane).pop();
          return fallback?.id ?? "";
        };
        next[key] = { ...surface, tabs, activeA: keep(surface.activeA, "a"), activeB: keep(surface.activeB, "b") };
      }
      return changed ? next : prev;
    });
  }, [settingsLoaded, timelineEnabled]);

  /** 打开某个子代理的对话：同一栏里同一个 agent 只占一个标签。 */
  const openSubagentTab = (sessionId: string, agentId: string, label: string) => {
    const target: PaneId = splitActive ? focused : "a";
    const id = scopedId(`sub-${sessionId}-${agentId}`, target);
    const tab: Tab = {
      id,
      kind: "subagent",
      label: label || t("子代理", "Subagent"),
      sessionId,
      agentId,
      pane: target,
    };
    patchSurface((surface) => ({
      ...surface,
      tabs: surface.tabs.some((existing) => existing.id === id) ? surface.tabs : [...surface.tabs, tab],
      [target === "a" ? "activeA" : "activeB"]: id,
    }));
    setFocused(target);
  };

  /** 从一份面里摘掉指定标签，并按原规则给每栏找相邻 fallback；供关闭 / 结束终端共用。 */
  const removeTabsFromSurface = (surface: Surface, ids: Set<string>): Surface => {
    let next = surface.tabs;
    let activeA = surface.activeA;
    let activeB = surface.activeB;
    for (const id of ids) {
      const hit = next.find((tab) => tab.id === id);
      if (!hit) continue;
      const pane = paneOf(hit);
      const siblings = next.filter((tab) => paneOf(tab) === pane);
      const at = siblings.findIndex((tab) => tab.id === id);
      next = next.filter((tab) => tab.id !== id);
      const remaining = next.filter((tab) => paneOf(tab) === pane);
      const fallback = remaining[Math.min(Math.max(at, 0), remaining.length - 1)]?.id ?? "";
      if (pane === "a" && activeA === id) activeA = fallback;
      if (pane === "b" && activeB === id) activeB = fallback;
    }
    if (next === surface.tabs) return surface;
    return { ...surface, tabs: next, activeA, activeB };
  };

  /** 关闭标签只隐藏（解除 WS 附着），服务端终端进程继续运行；要结束进程走开始页的「终端会话」。 */
  const closeTab = (id: string) => {
    const closing = scope ? surfaces[scope]?.tabs.find((tab) => tab.id === id) : undefined;
    if (closing?.kind === "terminal" && closing.terminalId) {
      setClosingTermLabels((prev) => (prev.includes(closing.label) ? prev : [...prev, closing.label]));
    }
    patchSurface((surface) => removeTabsFromSurface(surface, new Set([id])));
  };

  /* ── 标签重排（拖动换顺序）────────────────────────────────────────────────
   *
   * 只改**同一栏内**的相对顺序：跨栏拖标签等于把面板搬到另一栏，而文件 / Git /
   * 子代理的 id 带栏后缀、面板按 id 挂载，搬家会连终端一起重挂（触发断线重连）。
   * 跨栏换位置走「分栏 / 并回左栏」，不做拖拽。
   *
   * 落位只在松手那一刻发生（拖动中只画提示线）：拖回原处、松手在标签条之外、
   * 指针被系统收回，都不需要回滚任何东西——拖动期间根本没改过 `tabs`。
   * （与左侧栏的工作区拖拽同一条口径。那边有 Esc 取消，这里没有：指针拖拽的
   * 取消一律交给「拖出标签条」与 `pointercancel`，键盘退出不是它的退出方式。）
   *
   * 两种启动方式：
   *   - 鼠标 / 手写笔：按下后移动超过 5px 就开始拖（不误伤「点一下切过去」）；
   *   - 触摸：**先长按 400ms**。标签条本身是横向滚动容器，一按上就进拖拽的话，
   *     标签一多就没法横滑了；长按之前手指移出 10px 一律按「在滚动」处理。
   * ---------------------------------------------------------------------- */

  /**
   * 把这一栏的 `id` 挪到第 `slot` 个缝隙。
   *
   * 写的是 `tabs` 的**整体顺序**（这一栏占用的那几个位置换成新顺序，另一栏的元素原位
   * 不动）：面板按 `tab.id` 做 key，所以重排不会让任何面板重挂——终端继续活着。
   */
  const moveTabWithin = (pane: PaneId, id: string, slot: number) => {
    patchSurface((surface) => {
      const ids = surface.tabs.filter((tab) => paneOf(tab) === pane).map((tab) => tab.id);
      const next = moveTabTo(ids, id, slot);
      if (next.every((tabId, index) => tabId === ids[index])) return surface;
      const byId = new Map(surface.tabs.map((tab) => [tab.id, tab]));
      let at = 0;
      return {
        ...surface,
        tabs: surface.tabs.map((tab) => (paneOf(tab) === pane ? (byId.get(next[at++]) ?? tab) : tab)),
      };
    });
  };

  /**
   * 指针下方的落点：插槽下标 + 提示线画在哪（**标签条内容坐标**，所以横向滚出去
   * 之后线仍然跟在标签旁边）。没有落点时返回 null。
   *
   * 三种情况不打落点（与 dsh 的 `hitTest` 同一条口径）：
   *   - 指针离开了这一栏的标签条；
   *   - 这一栏没有标签（拖动中不可能，但空栏时 `[0]` 会炸）；
   *   - 落点还是被拖那颗的**左边或右边那个缝隙**——松手不会有任何变化，画线等于
   *     预告一件不会发生的事。
   */
  const dropHintAt = (pane: PaneId, tabId: string, x: number, y: number): { slot: number; left: number } | null => {
    const strip = pane === "a" ? tabStripA.current : tabStripB.current;
    if (!strip) return null;
    const box = strip.getBoundingClientRect();
    // 纵向给一点余量：标签行只有 56px 高，拖到面板内容上一点点不该立刻丢掉落点。
    if (x < box.left - 12 || x > box.right + 12 || y < box.top - 10 || y > box.bottom + 12) return null;
    const nodes = Array.from(strip.querySelectorAll<HTMLElement>("[data-tab-id]"));
    if (nodes.length === 0) return null;
    const rects = nodes.map((el) => el.getBoundingClientRect());
    const slot = tabInsertSlot(rects, x);
    const self = nodes.findIndex((el) => el.dataset.tabId === tabId);
    if (self >= 0 && (slot === self || slot === self + 1)) return null;
    // 视口坐标 → 内容坐标：这层是滚动容器，绝对定位的子元素就画在内容坐标上。
    const toContent = (viewportX: number) => viewportX - box.left + strip.scrollLeft;
    const left =
      slot >= rects.length
        ? toContent(rects[rects.length - 1].right)
        : toContent(rects[slot].left) - 3;
    return { slot, left };
  };

  /** 长按到点（或鼠标越过阈值）：把标签「拿起来」。 */
  const beginTabDrag = () => {
    const press = tabPress.current;
    if (!press || press.active) return;
    press.active = true;
    if (press.timer !== null) window.clearTimeout(press.timer);
    press.timer = null;
    // 指针移出标签条也要继续收 move：不 capture 的话拖到面板上就断线了。
    try {
      press.el.setPointerCapture(press.pointerId);
    } catch {
      /* 老 WebView 没有 pointer capture：window 上的监听兜着 */
    }
    // 触摸上「拿起来了」要有回执：400ms 已经长到足以让人怀疑没生效。
    if (press.finger) {
      try {
        navigator.vibrate?.(12);
      } catch {
        /* 某些 WebView 里调用会抛 */
      }
    }
    window.getSelection()?.removeAllRanges();
    setTabDrag({ id: press.id, pane: press.pane, left: null });
  };

  const onTabPointerDown = (event: ReactPointerEvent<HTMLSpanElement>, tab: Tab, pane: PaneId) => {
    // 鼠标 / 手写笔只认主键；`button` 对触摸恒为 0。
    if (event.pointerType !== "touch" && event.button !== 0) return;
    // 已经有别的指针在拖（多指）：不要顶掉那一个，否则第一根手指松手时
    // 会按第二个 press 的落点提交。
    if (tabPress.current?.active) return;
    tabSuppressClick.current = false;
    const finger = event.pointerType === "touch";
    tabPress.current = {
      id: tab.id,
      pane,
      startX: event.clientX,
      startY: event.clientY,
      pointerId: event.pointerId,
      el: event.currentTarget,
      timer: finger ? window.setTimeout(beginTabDrag, TAB_LONG_PRESS_MS) : null,
      active: false,
      moved: false,
      finger,
      hint: null,
    };
  };

  /**
   * 一次按下的收尾。
   *
   * `commit=false`（指针取消、窗口失焦、元素卸载）一律不落位：提示线是「松手会插到
   * 这里」的预告，不是「已经插进去了」。
   */
  const endTabPress = (commit: boolean) => {
    const press = tabPress.current;
    tabPress.current = null;
    if (!press) return;
    if (press.timer !== null) window.clearTimeout(press.timer);
    try {
      press.el.releasePointerCapture(press.pointerId);
    } catch {
      /* 没有 capture 过 */
    }
    // 长按到点但一步没挪（或根本没进拖拽）：这仍是一次点击，别把切标签吞掉。
    if (!press.active || !press.moved) {
      setTabDrag(null);
      return;
    }
    if (commit && press.hint !== null) moveTabWithin(press.pane, press.id, press.hint.slot);
    setTabDrag(null);
    // 松手后浏览器还会补一次 click：吞掉它，别顺手又切一次标签。
    // 新的一次按下会把它复位，不必靠超时精确到毫秒。
    tabSuppressClick.current = true;
    window.setTimeout(() => {
      tabSuppressClick.current = false;
    }, 120);
  };

  /**
   * 拖到标签条两端时跟着横向滚一点。
   *
   * 窄栏（默认 380px）里四个标签就可能溢出，不滚的话「把最左边的拖到最右边」根本
   * 够不着——拖出标签条又等于取消。这里只在**收到 move** 时滚（不像左侧栏那样开
   * rAF 循环）：拖动时手本来就在动，静止不了。
   */
  const scrollStripAtEdge = (pane: PaneId, x: number) => {
    const strip = pane === "a" ? tabStripA.current : tabStripB.current;
    if (!strip) return;
    const box = strip.getBoundingClientRect();
    const EDGE = 24;
    const delta = x < box.left + EDGE ? -Math.ceil((box.left + EDGE - x) / 2) : x > box.right - EDGE ? Math.ceil((x - (box.right - EDGE)) / 2) : 0;
    if (delta === 0) return;
    const max = strip.scrollWidth - strip.clientWidth;
    if (max <= 0) return;
    strip.scrollLeft = Math.max(0, Math.min(max, strip.scrollLeft + delta));
  };

  /** 拖动中的指针移动：判阈值 / 更新落点。鼠标与触摸走同一条，只是启动方式不同。 */
  const onTabPointerMove = (event: { pointerId: number; clientX: number; clientY: number; buttons: number }) => {
    const press = tabPress.current;
    if (!press || press.pointerId !== event.pointerId) return;
    if (!press.active) {
      // 没有按键还收到 move = 上一次的 pointerup 丢了（拖出窗口、拖拽中弹了右键菜单、
      // 期间布局变化导致元素重挂）：不复位的话之后**鼠标只是划过标签**就会被当成拖拽。
      // 与宽度分隔线、左侧栏工作区拖拽同一条规则。
      if (event.buttons === 0) {
        if (press.timer !== null) window.clearTimeout(press.timer);
        tabPress.current = null;
        return;
      }
      const dx = Math.abs(event.clientX - press.startX);
      const dy = Math.abs(event.clientY - press.startY);
      if (press.timer !== null) {
        // 触摸：手指先动了就按「在横滑这一排标签」处理，取消长按。
        if (dx > 10 || dy > 10) {
          window.clearTimeout(press.timer);
          press.timer = null;
          tabPress.current = null;
        }
        return;
      }
      if (dx < TAB_DRAG_THRESHOLD && dy < TAB_DRAG_THRESHOLD) return;
      beginTabDrag();
    }
    press.moved = true;
    // 先滚再算落点：滚完标签的实际位置变了，提示线要按新的算。
    scrollStripAtEdge(press.pane, event.clientX);
    press.hint = dropHintAt(press.pane, press.id, event.clientX, event.clientY);
    const left = press.hint?.left ?? null;
    setTabDrag((prev) => {
      if (!prev) return prev;
      // 每帧都来：提示线位置没变（还差不到半像素）就别触发重渲染。
      if (Math.abs((prev.left ?? 0) - (left ?? 0)) < 0.5) return prev;
      return { ...prev, left };
    });
  };

  /**
   * 每帧都指向最新的拖拽处理函数。
   *
   * window 上的监听只挂一次（挂一次才不会在拖动中途把监听换掉），但它们要用**此刻**
   * 的 `tabs` / `splitActive`：`moveTabWithin` 里的 `paneOf` 读的是渲染期的分栏状态，
   * 钉死在挂载那一刻的话，「先分栏、再拖标签」会按「没有分栏」去算落点与归属，
   * 把另一栏的标签也一起卷进来。
   */
  const handlers = useRef({ move: onTabPointerMove, end: endTabPress });
  useEffect(() => {
    handlers.current = { move: onTabPointerMove, end: endTabPress };
  });

  /**
   * 指针的后续事件**全部挂在 window 上**（与 dsh 的 `followPointer` 同一套）：
   * 标签自己只收 `pointerdown`。挂在标签上的话，`setPointerCapture` 失败的老 WebView
   * 里指针一离开那颗标签就断了，而这里本来就要求「拖到别的标签上」。
   *
   * `setPointerCapture` 仍然要调：它让指针在拖出窗口时也不丢，而且能让浏览器把
   * 指针交给这一颗标签（`cursor: grabbing` 之类的视觉才跟得住）。
   *
   * 四种收尾的语义不同：`pointerup` 是**用户真的松手**（照常落位），`pointercancel`
   * 与窗口失焦是**这次拖动作废**（不落位）。漏一次就会留下一个永远不清的 `tabDrag`
   * （标签一直半透明、document 上挡 touchmove 的监听还挂着，整页划不动），所以除了
   * 这三条，还有一条清定时器的卸载兜底。
   */
  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (tabPress.current !== null) handlers.current.move(event);
    };
    const lostWindow = () => {
      if (tabPress.current !== null) handlers.current.end(false);
    };
    // 只认发起这次按下的那个指针：多指时第二根手指抬起不该结束这次拖拽。
    const up = (event: PointerEvent) => {
      if (tabPress.current?.pointerId === event.pointerId) handlers.current.end(true);
    };
    const cancel = (event: PointerEvent) => {
      if (tabPress.current?.pointerId === event.pointerId) handlers.current.end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", lostWindow);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", lostWindow);
    };
    // 只挂一次：处理函数经 `handlers` 取当帧那一份，监听不必反复重挂。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 拖动期间必须在 document 上挡掉 touchmove：拿起来之后手指一移动，浏览器仍会
   *  试着横滑这一排标签，落点就跟着跳。`{ passive: false }` 才拦得住。 */
  useEffect(() => {
    if (!tabDrag || !tabPress.current?.finger) return;
    const stop = (event: TouchEvent) => {
      if (event.cancelable) event.preventDefault();
    };
    document.addEventListener("touchmove", stop, { passive: false });
    return () => document.removeEventListener("touchmove", stop);
  }, [tabDrag]);

  /** 组件卸载时把「等长按到点」的定时器收掉，别让它在已卸载的侧栏上 setState。 */
  useEffect(() => {
    return () => {
      const press = tabPress.current;
      if (press?.timer != null) window.clearTimeout(press.timer);
      tabPress.current = null;
    };
  }, []);

  /** 把当前栏分成两栏：A 栏保持原样，B 栏从开始页起步，焦点交给 B。
   *  面板不够宽（默认 380px）时先把面板撑到能放下两栏再分——用户点的是「分栏」，
   *  不是「分栏然后每栏一百多像素」。视口也放不下时按钮本身就不出现（`canSplit`）。 */
  const splitOff = () => {
    if (!canSplit || split) return;
    applyWidth(Math.max(width, SPLIT_MIN_WIDTH));
    patchSurface((surface) => ({ ...surface, split: true, activeB: "" }));
    setFocused("b");
  };

  /** 为一个已有服务端终端开绑定 terminalId 的标签页（已存在则选中；不新建进程）。 */
  const openBoundTerminalTab = (terminalId: string, title?: string): boolean => {
    if (!scope || !current) return false;
    const existing = current.tabs.find((tab) => tab.kind === "terminal" && tab.terminalId === terminalId);
    if (existing) {
      const pane = splitActive ? existing.pane : "a";
      setActiveFor(pane, existing.id);
      return true;
    }
    if (current.tabs.filter((tab) => tab.kind === "terminal").length >= MAX_TERMINALS) return false;
    const target: PaneId = splitActive ? focused : "a";
    const seq = seqOf();
    seq.term += 1;
    const id = `term-${seq.term}`;
    const clean = title?.trim();
    const label = (
      clean
        ? clean
        : nextTerminalLabel(current.tabs, [
            ...terminalRoster.map((info) => info.title ?? ""),
            ...closingTermLabels,
          ])
    ).slice(0, 40);
    const tab: Tab = { id, kind: "terminal", label, pane: target, terminalId };
    patchSurface((surface) => ({
      ...surface,
      tabs: [...surface.tabs, tab],
      [target === "a" ? "activeA" : "activeB"]: id,
    }));
    setFocused(target);
    return true;
  };

  /** 开始页「终端会话」菜单里的展示名：必须与标签上的名字一致；只有老数据缺标题时才兜底。 */
  const terminalRosterLabel = (info: TerminalInfo): string => {
    const title = info.title?.trim();
    if (title) return title;
    const shellName = info.shell ? info.shell.split("/").pop() || info.shell : "";
    if (info.origin === "agent") {
      const suffix = info.id.replace(/^t-/, "").slice(-4);
      return `${shellName || t("终端", "Terminal")} · ${suffix}`;
    }
    return shellName || t("终端", "Terminal");
  };

  const openRosterTerminal = (info: TerminalInfo) => {
    const title = info.title?.trim();
    if (!openBoundTerminalTab(info.id, title || undefined)) {
      showToast(t(`最多同时打开 ${MAX_TERMINALS} 个终端标签，请先关闭不用的标签`, `At most ${MAX_TERMINALS} terminal tabs can be open`));
    }
  };

  /** 显式结束服务端终端进程（菜单行内已二次确认；释放槽位并移除绑定标签）。 */
  const endRosterTerminal = async (info: TerminalInfo) => {
    try {
      await deleteTerminal(info.id);
    } catch (error) {
      showToast(errText(error));
      // 可能已经在别处被回收 / 结束：刷新列表让陈旧条目掉出去。
      setRosterTick((n) => n + 1);
      return;
    }
    setTerminalMenuAnchor(null);
    patchSurface((surface) => {
      const bound = new Set(
        surface.tabs.filter((tab) => tab.kind === "terminal" && tab.terminalId === info.id).map((tab) => tab.id),
      );
      return bound.size > 0 ? removeTabsFromSurface(surface, bound) : surface;
    });
    setRosterTick((n) => n + 1);
  };

  const terminalRosterHint = (info: TerminalInfo): string => {
    const parts: string[] = [];
    if (info.origin === "agent") parts.push(info.control === "user" ? t("你控制", "You") : "Agent");
    if (info.sandbox_mode) parts.push(t("沙箱", "Sandbox"));
    if (info.state !== "running") parts.push(t("已退出", "Exited"));
    return parts.join(" · ");
  };

  const terminalMenuItems: MenuItem[] = terminalRoster.map((info) => {
    const label = terminalRosterLabel(info);
    return {
      id: info.id,
      icon: <IconTerminal size={13} className="shrink-0 text-brand" />,
      label,
      hint: terminalRosterHint(info) || undefined,
      trailing: {
        label: t(`结束终端 ${label}`, `End terminal ${label}`),
        icon: <IconClose size={12} />,
        confirmLabel: t("确认结束", "Confirm"),
        onSelect: () => void endRosterTerminal(info),
      },
      onSelect: () => openRosterTerminal(info),
    };
  });

  /**
   * 两栏并回一栏（点「并回左栏」、窗口变窄或面板被拖窄）。
   *
   * 文件 / Git / 子代理的 id 带栏后缀，并栏时要改回 `-a`；A 栏已经有同一种面板时
   * 丢掉 B 栏那份副本（一栏里只留一份，否则「打开文件」会不知道切哪一份）。
   * 终端 id 不变、只改归属：元素不搬家，终端不会断开重连。
   */
  const foldPanes = () => {
    patchSurface((surface) => {
      const next: Tab[] = [];
      const renamed = new Map<string, string>();
      for (const tab of surface.tabs) {
        if (tab.pane === "a") {
          next.push(tab);
          continue;
        }
        // 终端与文件标签的 id 不带栏后缀（同一个文件/终端只有一份，id 已唯一），
        // 并栏时只改归属，元素不搬家（重挂 = 关掉 PTY / 重读文件）。
        if (tab.kind === "terminal" || tab.kind === "file") {
          next.push({ ...tab, pane: "a" });
          continue;
        }
        const id = `${tab.id.replace(/-[ab]$/, "")}-a`;
        if (surface.tabs.some((other) => other.id === id)) continue;
        next.push({ ...tab, id, pane: "a" });
        renamed.set(tab.id, id);
      }
      const keepA = surface.activeA && next.some((tab) => tab.id === surface.activeA) ? surface.activeA : "";
      const fromB = surface.activeB
        ? (renamed.get(surface.activeB) ?? (next.some((tab) => tab.id === surface.activeB) ? surface.activeB : ""))
        : "";
      return {
        ...surface,
        tabs: next,
        split: false,
        activeB: "",
        activeA: keepA || fromB || next[0]?.id || "",
      };
    });
    setFocused("a");
  };

  // 顺序沿用原来的习惯：文件、Git 排在前面，新入口接在 Git 后面。
  const startCards: { kind: TabKind; title: string; desc: string; icon: typeof IconFolder; tone: string }[] = [
    {
      kind: "files",
      title: t("工作区文件", "Workspace files"),
      desc: t("浏览工作区文件", "Browse files"),
      icon: IconFolder,
      tone: "text-warn",
    },
    {
      kind: "git",
      title: t("Git", "Git"),
      desc: t("变更、历史与分支", "Changes and branches"),
      icon: IconGitBranch,
      tone: "text-ok",
    },
    {
      kind: "trace",
      title: t("执行轨迹", "Trace"),
      desc: t("每轮的时间线", "Timeline per turn"),
      icon: IconTrace,
      tone: "text-ink-2",
    },
    ...(timelineEnabled
      ? [
          {
            kind: "timeline" as TabKind,
            title: t("时间线", "Timeline"),
            desc: t("任务树与实时进度", "Task tree and live progress"),
            icon: IconTimeline,
            tone: "text-brand",
          },
        ]
      : []),
    {
      kind: "terminal",
      title: t("新建终端", "New terminal"),
      desc: t("在工作区运行命令", "Run commands"),
      icon: IconTerminal,
      tone: "text-brand",
    },
    {
      kind: "browser",
      title: t("浏览器", "Browser"),
      desc: t("打开网页与链接", "Open web pages"),
      icon: IconGlobe,
      tone: "text-ink-2",
    },
  ];

  const style = { "--right-w": `${width}px`, "--split": `${Math.round(ratio * 10000) / 100}%` } as CSSProperties;

  /** 一栏的标签条：标签、回到开始页的 `+`、以及这一栏自己的操作按钮。 */
  const renderStrip = (pane: PaneId) => {
    const list = tabs.filter((tab) => paneOf(tab) === pane);
    const current = activeOf(pane);
    const last = pane === "a" ? !splitActive : true;
    /** 这一栏正在拖时的那条提示线：**画在标签之间**（绝对定位，不参与排版，
     *  所以拖到哪都不会把别的标签挤动一下）。 */
    const caretLeft = tabDrag?.pane === pane ? tabDrag.left : null;
    return (
      <div
        onPointerDown={() => setFocused(pane)}
        className={`flex min-w-0 items-center gap-0.5 ${pane === "a" && splitActive ? "" : "flex-1"}`}
        style={pane === "a" && splitActive ? { width: "var(--split)" } : undefined}
      >
        <div
          ref={pane === "a" ? tabStripA : tabStripB}
          className="dsh-scroll-none relative flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overscroll-x-contain px-1.5"
        >
          {current === "" && <span className="shrink-0 px-1.5 text-[12.5px] font-medium text-ink pointer-coarse:text-[13.5px]">{t("开始", "Start")}</span>}
          {list.map((tab) => {
            const Icon = KIND_ICON[tab.kind];
            // 文件标签用自己的文件图标（按扩展名给颜色），一眼看出开的是什么。
            const isFile = tab.kind === "file";
            const on = tab.id === current;
            const dragging = tabDrag?.id === tab.id;
            return (
              <span
                key={tab.id}
                // 给「选中标签滚进视野」定位用（见 `revealTabInStrip` 的调用处）。
                data-tab-id={tab.id}
                onPointerDown={(event) => onTabPointerDown(event, tab, pane)}
                className={`flex shrink-0 items-center rounded-lg text-[12px] pointer-coarse:text-[13px] ${
                  on ? "bg-panel-strong font-medium text-ink" : "text-muted hover:bg-black/[0.03] hover:text-ink"
                }${dragging ? " cursor-grabbing select-none opacity-50" : ""}`}
              >
                <button
                  type="button"
                  onClick={() => {
                    // 拖动松手后浏览器还会补一次 click：那一下只该结束拖拽，不切标签。
                    if (tabSuppressClick.current) return;
                    setActiveFor(pane, tab.id);
                  }}
                  aria-pressed={on}
                  className="flex max-w-[9rem] items-center gap-1.5 py-1.5 pl-2 pr-1 pointer-coarse:max-w-[11rem] pointer-coarse:py-2 pointer-coarse:pl-2.5"
                  title={tab.label}
                >
                  {isFile ? (
                    <FileIcon name={tab.path ?? tab.label} size={13} className="shrink-0 pointer-coarse:h-[16px] pointer-coarse:w-[16px]" />
                  ) : (
                    <Icon size={14} className={`shrink-0 pointer-coarse:h-[17px] pointer-coarse:w-[17px] ${on ? "text-brand" : ""}`} />
                  )}
                  <span className="truncate">{tab.label}</span>
                </button>
                <button
                  type="button"
                  // 从 × 上按下不该起拖：那是一次「关掉这个标签」，
                  // 按这里起拖的话松手会变成「换个位置」而标签还开着。
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => closeTab(tab.id)}
                  className="mr-1 rounded p-0.5 text-faint hover:bg-black/5 hover:text-danger pointer-coarse:p-1.5"
                  aria-label={t(`关闭 ${tab.label}`, `Close ${tab.label}`)}
                  title={
                    tab.kind === "terminal"
                      ? t("隐藏终端标签（进程继续运行）", "Hide terminal tab (process keeps running)")
                      : t("关闭该标签", "Close this tab")
                  }
                >
                  <IconClose size={11} className="pointer-coarse:h-[14px] pointer-coarse:w-[14px]" />
                </button>
              </span>
            );
          })}
          {/* 落点提示线：绝对定位，不参与排版（插在标签之间会把别的标签挤动一下），
              位置换算成标签条的**内容坐标**，所以横向滚出去之后它仍贴着那个标签。 */}
          {caretLeft !== null && (
            <span
              data-tab-caret=""
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-full bg-brand"
              style={{ left: caretLeft }}
            />
          )}
        </div>
        {/* 固定动作区（不跟着标签横向滚动）。
            `+` = 回到开始页，不是下拉菜单：四个入口已经在那四张卡片上，再摆一份
            菜单等于同一件事两个入口；这一栏已经在开始页时不显示它。
            **它必须在滚动容器外面**（对齐 DSH 的 panel chrome）：终端一多，标签条
            横向滚出去之后，`+` 跟着消失就再也回不到开始页了。 */}
        <div className="flex shrink-0 items-center gap-0.5 pr-1">
          {current !== "" && (
            <button
              type="button"
              onClick={() => setActiveFor(pane, "")}
              // 与同排的分栏 / 全屏 / 关闭同一个圆角：挪进固定动作区之后它就成了
              // 这一排里的一颗，圆角跟邻居不一致会看着像从别处掉进来的。
              className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
              aria-label={t("回到开始页", "Back to start")}
              title={t("回到开始页", "Back to start")}
            >
              <IconPlus size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
            </button>
          )}
          {pane === "a" && canSplit && !splitActive && (
            <button
              type="button"
              onClick={splitOff}
              className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
              aria-label={t("分栏", "Split panes")}
              title={t("分成两栏", "Split into two panes")}
            >
              <IconSplit size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
            </button>
          )}
          {pane === "b" && (
            <button
              type="button"
              onClick={foldPanes}
              className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
              aria-label={t("关闭这一栏", "Close pane")}
              title={t("并回左栏", "Merge into the left pane")}
            >
              <IconUnsplit size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
            </button>
          )}
          {/* 全屏与收起侧栏是**整块面板**的操作，永远放在最右那一栏的末尾
              （对齐 DSH 的 panel chrome）：分栏时放在左栏中间会让人以为只作用于那一栏。 */}
          {last && docked && (
            <button
              type="button"
              onClick={toggleFullscreen}
              className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
              aria-label={fullActive ? t("退出全屏", "Exit fullscreen") : t("全屏", "Fullscreen")}
              aria-pressed={fullActive}
              title={fullActive ? t("退出全屏", "Exit fullscreen") : t("全屏显示", "Fullscreen")}
            >
              {fullActive ? (
                <IconExitFullscreen size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
              ) : (
                <IconFullscreen size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
              )}
            </button>
          )}
          {last && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
              aria-label={t("关闭右侧栏", "Close right sidebar")}
              title={t("关闭", "Close")}
            >
              <IconClose size={16} className="pointer-coarse:h-[18px] pointer-coarse:w-[18px]" />
            </button>
          )}
        </div>
      </div>
    );
  };

  /** 一栏的开始页：四张功能卡片，点哪张就在这一栏开哪个标签。 */
  const renderStartPage = (pane: PaneId) => {
    if (activeOf(pane) !== "") return null;
    const box = splitActive ? (pane === "a" ? "absolute inset-y-0 left-0" : "absolute inset-y-0 right-0") : "absolute inset-0";
    const boxStyle: CSSProperties | undefined = splitActive
      ? pane === "a"
        ? { width: "var(--split)" }
        : { left: "var(--split)" }
      : undefined;
    return (
      <div
        key={`start-${pane}`}
        onPointerDown={() => setFocused(pane)}
        className={`@container dsh-scroll z-10 flex flex-col justify-center overflow-y-auto bg-canvas px-3 py-6 ${box}`}
        style={boxStyle}
      >
        {terminalRoster.length > 0 && (
          <div className="mb-2 flex justify-center">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={terminalMenuAnchor !== null}
              title={t("查看服务端保留的终端", "View retained terminal sessions")}
              onClick={(event) => {
                const anchor = event.currentTarget;
                setTerminalMenuAnchor((prev) => toggleAnchor(prev, anchor));
              }}
              className="inline-flex items-center gap-1.5 rounded-full border border-line bg-canvas px-2.5 py-1 text-[11.5px] font-medium text-ink-2 transition hover:border-line-strong hover:text-ink pointer-coarse:px-3 pointer-coarse:py-1.5 pointer-coarse:text-[12.5px]"
            >
              <IconTerminal size={13} className="shrink-0 text-brand" />
              <span>{t(`终端会话 ${terminalRoster.length}`, `Terminal sessions ${terminalRoster.length}`)}</span>
              <IconChevronDown
                size={12}
                className={`shrink-0 transition-transform ${terminalMenuAnchor !== null ? "rotate-180" : ""}`}
              />
            </button>
          </div>
        )}
        <div className="grid grid-cols-1 gap-2 @min-[21rem]:grid-cols-2">
          {startCards.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.kind}
                type="button"
                onClick={() => openTab(card.kind, pane)}
                className="flex h-full min-w-0 items-start gap-2.5 rounded-2xl border border-line bg-canvas px-3 py-3 text-left transition hover:border-line-strong hover:bg-panel/60 pointer-coarse:gap-3 pointer-coarse:px-3.5 pointer-coarse:py-4"
              >
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-panel-strong pointer-coarse:h-9 pointer-coarse:w-9">
                  <Icon size={15} className={`${card.tone} pointer-coarse:h-[18px] pointer-coarse:w-[18px]`} />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-[12.5px] font-medium text-ink pointer-coarse:text-[13.5px]">{card.title}</span>
                  <span className="mt-0.5 block text-[10.5px] leading-relaxed text-muted pointer-coarse:text-[11.5px]">{card.desc}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <>
      {!docked && (
        <button
          type="button"
          aria-label={t("关闭右侧栏", "Close right sidebar")}
          className="fixed inset-0 z-40 bg-black/35"
          onClick={onClose}
        />
      )}
      {/* `data-right-dock`：面板里的底部安全区由这一层统一裁决（`styles.css`）。
          **平板以上一律清零**：停靠态那一栏底下是应用自己的画布；浮层态在平板上
          也只是 460px 宽、盖在对话区上，`env(safe-area-inset-bottom)` 这时报的
          常常是宿主下边距（实测 45~50px）而不是 Home Indicator，留白就只是 Git
          底栏下面的一块空地。手机（< 768px）仍是全屏抽屉，照旧留 inset。
          各面板读 `--ccweb-safe-bottom`，别再各自按宽度猜。 */}
      <aside
        data-right-dock={docked && !fullActive ? "docked" : "overlay"}
        className={`safe-top flex flex-col border-l border-line bg-canvas ${
          fullActive
            ? "fixed inset-0 z-50 h-[100dvh] w-full"
            : docked
              ? "relative z-auto h-full w-[var(--right-w)]"
              : "fixed inset-y-0 right-0 z-50 h-[100dvh] w-full max-w-[460px] shadow-2xl"
        }`}
        style={style}
        aria-label={t("工作区侧栏", "Workspace sidebar")}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("调整侧栏宽度", "Resize sidebar")}
          // 读屏与键盘用户要知道「现在多宽、能调到哪里」：没有这三个值，
          // 那颗可聚焦的分隔线只是一个说不清当前档位的空按钮。
          aria-valuenow={Math.round(width)}
          aria-valuemin={RIGHT_MIN_WIDTH}
          aria-valuemax={RIGHT_MAX_WIDTH}
          tabIndex={0}
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          onLostPointerCapture={onResizeLost}
          onDoubleClick={() => applyWidth(RIGHT_DEFAULT_WIDTH)}
          onKeyDown={onResizeKey}
          // `z-20` 不能删：拖动条跨在侧栏左边界上（外 4px 在对话区、内 4px 在侧栏里），
          // 不加层级时侧栏里的面板（Git 的列表/提交框、终端的 xterm）会先于它命中指针，
          // 于是拖到侧栏内部那半截时既没有 col-resize、hover 高亮也被面板背景盖掉一半，
          // 看起来就是「拖动条断在面板边缘」。层级只要盖过面板即可（Git 的 sticky 头是 z-10）。
          className={`absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize hover:bg-brand/30 ${docked && !fullActive ? "" : "hidden"}`}
          title={t("拖动调整宽度，双击复位", "Drag to resize, double-click to reset")}
        />

        <div className="flex h-14 shrink-0 items-stretch border-b border-line pointer-coarse:h-15">
          {renderStrip("a")}
          {splitActive && <div className="w-px shrink-0 bg-line" />}
          {splitActive && renderStrip("b")}
        </div>

        {!cwd ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-panel-strong text-muted">
              <IconPanel size={20} />
            </span>
            <p className="text-[13px] font-medium text-ink pointer-coarse:text-[14px]">{t("还没有工作区", "No workspace yet")}</p>
            <p className="text-[11.5px] leading-relaxed text-muted pointer-coarse:text-[12.5px]">
              {t("先在左侧选择或添加一个授权目录，右侧栏会显示它的文件与 Git 状态。", "Choose or add an authorized directory first; this sidebar shows its files and Git state.")}
            </p>
          </div>
        ) : (
          // 开始页与标签页是**同一层**里的两块：某一栏的 active 为空串就是它的开始页。
          //
          // 标签面板不能因为回开始页就卸载：终端会断开 WS 附着并清空本地画面，
          // 重挂虽然能按 terminalId 重连，但会闪断、丢焦点（与「标签切走只隐藏」同一条理由）。
          // 所以这里只把开始页盖在上面。
          <div ref={bodyRef} className="relative min-h-0 flex-1" style={style}>
            {splitActive && (
              <>
                <div className="pointer-events-none absolute inset-y-0 z-20 w-px bg-line" style={{ left: "var(--split)" }} />
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t("调整两栏宽度", "Resize panes")}
                  aria-valuenow={Math.round(ratio * 100)}
                  aria-valuemin={Math.round(SPLIT_MIN * 100)}
                  aria-valuemax={Math.round(SPLIT_MAX * 100)}
                  tabIndex={0}
                  onPointerDown={onSplitStart}
                  onPointerMove={onSplitMove}
                  onPointerUp={onSplitEnd}
                  onPointerCancel={onSplitEnd}
                  onLostPointerCapture={onSplitLost}
                  onKeyDown={onSplitKey}
                  className="absolute inset-y-0 z-30 w-2 -translate-x-1/2 cursor-col-resize hover:bg-brand/30"
                  style={{ left: "var(--split)" }}
                  title={t("拖动调整两栏宽度", "Drag to resize the panes")}
                />
              </>
            )}
            {/* 标签切走、甚至整条侧栏收起都只隐藏：卸载会断开 WS 附着、清空画面；服务端进程仍在，但重连会闪断。
                「激活」再与侧栏可见性相与——重新打开时要让它补一次 fit，收着的时候也别
                让面板以为自己正被看着（Git 的订阅就是这个口径）。
                位置按栏算（`--split`），**元素本身不搬家**：跨栏移动标签不会重挂终端。

                **每一份对话的标签面都挂在这里，非当前那份整块 `hidden`**（对齐 DSH 的
                retained Session views）：切对话只是换显示，别的对话开着的终端 shell 与
                浏览器页面继续活着——卸载它们会让终端断开 WS 重连、画面闪断。面板按 `tab.id` 做 key，重排 / 切对话
                都不会让它重挂。 */}
            {Object.entries(surfaces).map(([key, surface]) => {
              const live = key === scope;
              // 这一份自己的分栏 / 激活项：非当前那份不跟当前这份的状态走。
              const liveSplit = surface.split && canSplit && width >= SPLIT_MIN_WIDTH && Boolean(surface.cwd);
              const paneIn = (tab: Tab): PaneId => (liveSplit ? tab.pane : "a");
              const activeIn = (pane: PaneId): string => {
                const id = pane === "a" ? surface.activeA : surface.activeB;
                if (!id) return "";
                return surface.tabs.some((tab) => tab.id === id && paneIn(tab) === pane) ? id : "";
              };
              return (
                <div key={surface.uid} className={live ? "contents" : "hidden"}>
                  {surface.tabs.map((tab) => {
                    const pane = paneIn(tab);
                    const on = live && visible && activeIn(pane) === tab.id;
                    const position = liveSplit
                      ? pane === "a"
                        ? "absolute inset-y-0 left-0"
                        : "absolute inset-y-0 right-0"
                      : "absolute inset-0";
                    const region: CSSProperties | undefined = liveSplit
                      ? pane === "a"
                        ? { width: "var(--split)" }
                        : { left: "var(--split)" }
                      : undefined;
                    return (
                      <div
                        key={tab.id}
                        style={region}
                        onPointerDownCapture={() => live && setFocused(pane)}
                        className={`${position} ${on ? "" : "hidden"}`}
                      >
                        {tab.kind === "files" && (
                          <FilesPanel cwd={surface.cwd} active={on} onQuoted={closeOnJump} />
                        )}
                        {tab.kind === "timeline" && (
                          <TimelinePanel
                            sessionId={key.startsWith("s:") ? key.slice(2) : null}
                            active={on}
                          />
                        )}
                        {tab.kind === "file" && (
                          <FileTabPanel
                            cwd={surface.cwd}
                            path={tab.path ?? ""}
                            host={tab.host === true}
                            active={on}
                            onQuoted={closeOnJump}
                          />
                        )}
                        {tab.kind === "git" && <GitPanel cwd={surface.cwd} active={on} />}
                        {tab.kind === "trace" && <TracePanel active={on} onJump={closeOnJump} />}
                        {tab.kind === "browser" && (
                          // 地址由这一层持有（标签上那份），面板自己管前进后退与 iframe。
                          <BrowserPanel url={tab.url ?? ""} onNavigate={(url) => updateBrowserTab(tab.id, url)} />
                        )}
                        {tab.kind === "subagent" && tab.agentId && (
                          <SubagentPanel sessionId={tab.sessionId ?? ""} agentId={tab.agentId} />
                        )}
                        {tab.kind === "review" && activeSession && (
                          <ReviewPanel
                            sessionId={activeSession}
                            path={tab.path ?? ""}
                            reloadKey={tab.reloadKey ?? 0}
                            active={on}
                            onPathChange={(next) => updateReviewTab(tab.id, next)}
                          />
                        )}
                        {tab.kind === "edit" && (
                          <EditDiffPanel
                            sessionId={tab.sessionId ?? activeSession ?? ""}
                            toolUseId={tab.toolUseId ?? ""}
                            itemId={tab.itemId ?? ""}
                            path={tab.path ?? ""}
                            cwd={surface.cwd}
                          />
                        )}
                        {tab.kind === "terminal" && (
                          <Suspense
                            fallback={
                              <div className="flex h-full items-center justify-center text-[12px] text-muted">
                                {t("正在加载终端…", "Loading terminal…")}
                              </div>
                            }
                          >
                            <TerminalView
                              cwd={surface.cwd}
                              active={on}
                              terminalId={tab.terminalId}
                              title={tab.label}
                              conversationId={key.startsWith("s:") ? key.slice(2) : undefined}
                              onTerminalId={(id) => setTabTerminalId(key, tab.id, id)}
                            />
                          </Suspense>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {renderStartPage("a")}
            {splitActive && renderStartPage("b")}
          </div>
        )}
      </aside>
      <Menu
        open={terminalMenuAnchor !== null && terminalRoster.length > 0}
        anchor={terminalMenuAnchor}
        items={terminalMenuItems}
        onClose={() => setTerminalMenuAnchor(null)}
        width={280}
        align="start"
      />
    </>
  );
}
