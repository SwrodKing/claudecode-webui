// 右侧栏标签页的状态模型与持久化。
//
// 为什么要有它：标签状态只活在 `RightSidebar` 的组件 state 里，而刷新页面、移动端
// 切回前台被回收 WebView、从飞牛 App 重进前端，都是**整棵子树重新挂载**——用户看到
// 的是「刚开的文件 / Git / 终端全没了」，得从头点一遍。`RightSidebarDock` 的
// 「关掉只隐藏不卸载」管的是**同一次页面生命周期**内的开合，管不到重新加载。
//
// 边界（写在这里，免得下次有人顺手放宽）：
//   - **按 cwd 记一份**：标签是工作区的东西（文件 / Git 对着 cwd，终端的 shell 也在
//     这个目录里起来），换工作区之后再刷新不该把旧目录的那一排搬到新目录上；
//   - **终端只恢复成新 shell**：刷新时 WS 已断开，后端 PTY 随之结束，scrollback 与
//     跑着的命令都回不来——恢复的是这个**标签位**，不是那个进程；
//   - **子代理标签带 sessionId**：它只在那条对话里成立，恢复时由调用方按当前对话
//     过滤（`restoreTabs` 的 `activeSession`），不属于当前对话的直接丢掉，否则右栏会
//     挂着上一段对话的子代理转录；
//   - **localStorage 里的东西不可信**：id / kind / pane 一律按 kind + pane 重建，
//     不照抄存档里的串；份数、终端数量、比例都夹在合法区间里。

import { browserTabLabel, normalizeBrowserUrl } from "./browserUrl";

export type RightTabKind = "files" | "git" | "terminal" | "subagent" | "trace" | "file" | "browser";
/** 分栏后的两栏；不分栏时所有标签都算在 `a` 栏。 */
export type RightPane = "a" | "b";

export interface RightTab {
  id: string;
  kind: RightTabKind;
  label: string;
  /** 这个标签当前停在哪一栏（分栏关闭时忽略，统一按 `a` 渲染）。 */
  pane: RightPane;
  /** 子代理标签：打开时的会话 id 与 agent id（切换对话后仍指向原来那个子代理）。 */
  sessionId?: string;
  agentId?: string;
  /**
   * 文件标签：工作区内相对路径（`preview` 面板读它）。
   *
   * **一个文件一个标签**（对齐 DSH 的 `file:` viewer）：同一个文件再次打开时切回
   * 已经开着的那个，不同文件各占一个——否则从对话里连点两个文件的「在右侧栏打开」，
   * 看到的是同一个面板被反复替换，翻不回去刚才那个。
   */
  path?: string;
  /**
   * 浏览器标签：打开时的地址（**已经归一化过**，见 `lib/browserUrl`）。
   *
   * 它与文件标签不同，**一个标签就够**：标签自己记着当前页（`BrowserPanel` 的
   * 前进后退历史），对话里点第二条链接再开一个新标签，等于每点一条就多一个
   * 装着网页的 iframe（每个都是一整页站点资源，NAS 与手机都吃不消）。
   * 所以地址变了就切过去并刷新那一份，标签本身不动。
   */
  url?: string;
}

export interface RightTabsState {
  cwd: string;
  tabs: RightTab[];
  activeA: string;
  activeB: string;
  split: boolean;
}

const STORAGE_KEY = "ccweb2-right-tabs";
/**
 * 一个页面最多开几个终端标签。
 *
 * **不是后端的那个数**：后端 `gateway.maxTerminals` = 32 是「同一进程」的槽位，
 * 多设备、分栏加起来共享；这里是单页面自己愿摆几排标签。别把两边改成同一个常量
 * （改一边看不出问题，另一边的上限就跟着漂）。
 */
export const MAX_TERMINALS = 8;
/** 存档本身的份数上限（只防一份被写坏的存档把界面撑爆）。 */
const MAX_TABS = 32;
const KINDS: readonly RightTabKind[] = ["files", "git", "terminal", "subagent", "trace", "file", "browser"];
const TERM_ID = /^term-(\d{1,4})$/;
const FILE_ID = /^file-(\d{1,4})$/;

const isPane = (value: unknown): value is RightPane => value === "a" || value === "b";
const isKind = (value: unknown): value is RightTabKind =>
  typeof value === "string" && (KINDS as readonly string[]).includes(value);
const text = (value: unknown, max = 200): string =>
  typeof value === "string" ? value.slice(0, max) : "";

/** 一条存档还原成一个标签；认不出来的一律丢掉（返回 null）。 */
function parseTab(raw: unknown): RightTab | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (!isKind(v.kind) || !isPane(v.pane)) return null;
  if (v.kind === "terminal") {
    const hit = TERM_ID.exec(text(v.id));
    if (!hit) return null;
    const id = `term-${hit[1]}`;
    // 名字是 `bash` / `bash 2`…：空串会被渲染成一个只有图标的空标签。
    return { id, kind: "terminal", label: text(v.label, 40) || "bash", pane: v.pane };
  }
  if (v.kind === "file") {
    const hit = FILE_ID.exec(text(v.id));
    const path = text(v.path, 4096);
    // 路径是这条标签的全部内容：没有它就是一个点了什么都看不到的空标签。
    if (!hit || !path) return null;
    return {
      id: `file-${hit[1]}`,
      kind: "file",
      // 标题由当前语言重算（文件名本身与语言无关，但存档里那份可能是别的写法）。
      label: text(v.label, 200) || path.split("/").pop() || path,
      pane: v.pane,
      path,
    };
  }
  if (v.kind === "subagent") {
    const sessionId = text(v.sessionId, 128);
    const agentId = text(v.agentId, 128);
    if (!sessionId || !agentId) return null;
    return {
      id: `sub-${sessionId}-${agentId}-${v.pane}`,
      kind: "subagent",
      label: text(v.label, 120),
      pane: v.pane,
      sessionId,
      agentId,
    };
  }
  if (v.kind === "browser") {
    // 地址要重新归一化：存档是**不可信输入**，而且旧版本可能存过一个现在看不上的
    // 协议（`javascript:`）。归一化不过就丢掉这条标签，别让一个空壳标签留在条上。
    const url = normalizeBrowserUrl(text(v.url, 4096));
    if (!url) return null;
    return { id: `browser-${v.pane}`, kind: "browser", label: browserTabLabel(url), pane: v.pane, url };
  }
  // 文件 / Git / 轨迹在每一栏各占一份：id 由 kind + pane 决定，标题按当前语言给
  // （调用方填，见 `restoreTabs`），存档里那一份可能是切换语言之前的。
  return { id: `${v.kind}-${v.pane}`, kind: v.kind, label: "", pane: v.pane };
}

/** 解析一份存档（`JSON.parse` 之后的原始值）。认不出根结构就返回 null。 */
export function parseRightTabs(raw: unknown): RightTabsState | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const cwd = text(v.cwd, 4096);
  if (!cwd) return null;
  const tabs: RightTab[] = [];
  const seen = new Set<string>();
  let terminals = 0;
  for (const item of Array.isArray(v.tabs) ? v.tabs : []) {
    if (tabs.length >= MAX_TABS) break;
    const tab = parseTab(item);
    if (!tab || seen.has(tab.id)) continue;
    if (tab.kind === "terminal") {
      if (terminals >= MAX_TERMINALS) continue;
      terminals += 1;
    }
    seen.add(tab.id);
    tabs.push(tab);
  }
  const has = (id: unknown, pane: RightPane) =>
    typeof id === "string" && tabs.some((tab) => tab.id === id && tab.pane === pane);
  const activeA = has(v.activeA, "a") ? (v.activeA as string) : "";
  const activeB = has(v.activeB, "b") ? (v.activeB as string) : "";
  return { cwd, tabs, activeA, activeB, split: v.split === true };
}

/** 读存档；**只在和当前工作区一致时**返回，别把旧目录的标签搬到新目录上。 */
export function loadRightTabs(cwd: string): RightTabsState | null {
  if (!cwd) return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const state = parseRightTabs(JSON.parse(raw) as unknown);
    return state && state.cwd === cwd ? state : null;
  } catch {
    return null;
  }
}

/** 落盘。没有工作区时不写：那份存档本来就没有意义（也免得把上一份盖成空）。 */
export function saveRightTabs(state: RightTabsState): void {
  if (!state.cwd) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* 隐私模式 / 配额满：丢一份布局偏好不影响使用 */
  }
}

export interface RestoreContext {
  /** 当前打开的对话 id；子代理标签只在这条对话里成立。 */
  activeSession: string | null;
  /** 文件 / Git / 轨迹的标题（跟随界面语言，不照抄存档里那份）。 */
  label: (kind: RightTabKind) => string;
}

/**
 * 把存档接回组件状态。
 *
 * 丢掉子代理标签的条件是「明确不属于当前对话」。**当前对话还不知道时（`null`）先留着**：
 * 刷新那一刻 bootstrap 是异步的，`activeId` 往往还是空的，这时按「没有对话」把它们全丢掉，
 * 手机上重进前端就等于永远恢复不出子代理标签。真正该收掉的由 `RightSidebar` 那条
 * 「切对话时关掉别的对话的子代理」的 effect 收拾（它会以挂载时的值作基线）。
 */
export function restoreTabs(saved: RightTabsState | null, ctx: RestoreContext): RightTabsState | null {
  if (!saved) return null;
  const tabs: RightTab[] = [];
  for (const tab of saved.tabs) {
    if (tab.kind === "subagent" && ctx.activeSession !== null && tab.sessionId !== ctx.activeSession) continue;
    if (tab.kind === "file") {
      // 标题就是文件名（与语言无关），路径本身才是这条标签的内容。
      if (!tab.path) continue;
      tabs.push({ ...tab, label: tab.path.split("/").pop() || tab.path });
      continue;
    }
    tabs.push(tab.kind === "files" || tab.kind === "git" || tab.kind === "trace" ? { ...tab, label: ctx.label(tab.kind) } : tab);
  }
  // 一条都不剩就当作「没有可恢复的」：开始页照旧，也不必把分栏状态接回来。
  if (tabs.length === 0) return null;
  const has = (id: string, pane: RightPane) => tabs.some((tab) => tab.id === id && tab.pane === pane);
  return {
    cwd: saved.cwd,
    tabs,
    activeA: has(saved.activeA, "a") ? saved.activeA : "",
    activeB: has(saved.activeB, "b") ? saved.activeB : "",
    // 分栏要两栏都有标签才成立：只剩一份存档（另一栏的标签被丢掉了）时接回来
    // 是一个空着的右栏，用户还得手动并回去。
    split: saved.split && tabs.some((tab) => tab.pane === "a") && tabs.some((tab) => tab.pane === "b"),
  };
}

/**
 * 拖动中的落点插槽：按每个标签的水平中线算「插到第几个前面」。
 *
 * 与 dsh 的 `dockkit` 同一条口径（`insertionIndex`）：插槽是**标签之间的缝隙**，
 * 按这一栏**所有**标签计数（被拖的那一个也算在内）——所以「插在自己左边或右边那个
 * 缝隙」算出来还是自己的位置，落位时不会有任何变化。
 *
 * `rects` 是拖动中现量的 DOM：它们随数据变、随滚动变，不能缓存。
 */
export function tabInsertSlot(rects: readonly { left: number; width: number }[], x: number): number {
  let slot = 0;
  for (const rect of rects) {
    if (x < rect.left + rect.width / 2) break;
    slot += 1;
  }
  return slot;
}

/**
 * 把 `id` 挪到插槽 `slot`，返回**同一栏**的新顺序。
 *
 * `slot` 按含被拖那一个计数（见 `tabInsertSlot`）：先摘掉自己再插，所以目标是
 * 「它右边的缝隙」时要减一格，否则往下拖会多走一位、往上拖会少走一位。
 * 顺序没变时原样返回（调用方据此判断要不要 setState）。
 */
export function moveTabTo(ids: readonly string[], id: string, slot: number): string[] {
  const from = ids.indexOf(id);
  const next = [...ids];
  if (from < 0) return next;
  const to = Math.max(0, Math.min(ids.length - 1, slot > from ? slot - 1 : slot));
  if (to === from) return next;
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** 存档里终端标签的最大序号：新终端接着往后编号，不撞上已经恢复的那几个。 */
export function maxTermSeq(tabs: readonly RightTab[]): number {
  let max = 0;
  for (const tab of tabs) {
    const hit = TERM_ID.exec(tab.id);
    if (hit) max = Math.max(max, Number(hit[1]));
  }
  return max;
}

/** 存档里文件标签的最大序号：新文件标签接着往后编号（与终端同一条规矩）。 */
export function maxFileSeq(tabs: readonly RightTab[]): number {
  let max = 0;
  for (const tab of tabs) {
    const hit = FILE_ID.exec(tab.id);
    if (hit) max = Math.max(max, Number(hit[1]));
  }
  return max;
}
