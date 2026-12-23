// 右侧栏标签页的状态模型与持久化。
//
// 为什么要有它：标签状态只活在 `RightSidebar` 的组件 state 里，而刷新页面、移动端
// 切回前台被回收 WebView、从飞牛 App 重进前端，都是**整棵子树重新挂载**——用户看到
// 的是「刚开的文件 / Git / 终端全没了」，得从头点一遍。`RightSidebarDock` 的
// 「关掉只隐藏不卸载」管的是**同一次页面生命周期**内的开合，管不到重新加载。
//
// 边界（写在这里，免得下次有人顺手放宽）：
//   - **按对话各记一份**（对齐 DSH 的 `dsh.sidebar-right.v1.<sessionId>`）：每条对话
//     有自己的那一排标签，切对话只换显示、**不关别人开的标签与终端**。作用域见
//     `rightTabsScope`——新对话页（还没有 id）按工作区分桶，同一个工作区里反复进出
//     新对话页仍是同一份；
//   - **cwd 只是存档里的元数据**：一份存档回到**别的**工作区时那一排不成立（文件标签
//     是相对路径、终端 shell 在那个目录里起来），按「没有存档」处理，但存档本身不删
//     ——回到原来的工作区它还该在；
//   - **终端按 terminalId 重新附着**：存档里的终端标签记着服务端终端 id，刷新后按它
//     重连并恢复服务端重放的输出；目标已不存在时由终端视图给出「新建终端」，不自动
//     创建替代进程；
//   - **子代理标签带 sessionId**：它只在那条对话里成立，恢复时由调用方按当前对话
//     过滤（`restoreTabs` 的 `activeSession`），不属于当前对话的直接丢掉，否则右栏会
//     挂着上一段对话的子代理转录；
//   - **localStorage 里的东西不可信**：id / kind / pane 一律按 kind + pane 重建，
//     不照抄存档里的串；份数、终端数量、比例都夹在合法区间里。

import { browserTabLabel, normalizeBrowserUrl } from "./browserUrl";

export type RightTabKind = "files" | "git" | "terminal" | "subagent" | "trace" | "file" | "browser" | "review" | "edit" | "timeline";
/** 分栏后的两栏；不分栏时所有标签都算在 `a` 栏。 */
export type RightPane = "a" | "b";

export interface RightTab {
  id: string;
  kind: RightTabKind;
  label: string;
  /** 这个标签当前停在哪一栏（分栏关闭时忽略，统一按 `a` 渲染）。 */
  pane: RightPane;
  /**
   * 终端标签：绑定的服务端终端 id。
   *
   * 终端不再随 WS 连接生死：刷新/重连按这个 id 附着到 Host 保留的进程。
   * 缺省表示「新建终端」——首次创建成功后由 TerminalView 回调写回。
   */
  terminalId?: string;
  /** 子代理标签：打开时的会话 id 与 agent id（切换对话后仍指向原来那个子代理）。 */
  sessionId?: string;
  agentId?: string;
  /**
   * 「编辑改动」标签：这次工具调用的稳定标识（`toolUseId` 优先，`itemId` 兜底）。
   *
   * 不把补丁正文塞进存档：面板按这两个 id 从 `useAppStore.items` 现取工具条目并
   * 用 `toolDiffSections` 算 diff，实时结果回来还能更新。`path` 用来给标签命名与
   * 兜底展示（与 review 标签共用同一个字段）。
   */
  toolUseId?: string;
  itemId?: string;
  /**
   * 文件标签：工作区内相对路径（`preview` 面板读它）。
   *
   * **一个文件一个标签**（对齐 DSH 的 `file:` viewer）：同一个文件再次打开时切回
   * 已经开着的那个，不同文件各占一个——否则从对话里连点两个文件的「在右侧栏打开」，
   * 看到的是同一个面板被反复替换，翻不回去刚才那个。
   *
   * 「本轮改动」标签（`kind: "review"`）也用它记选中的文件路径：按路径而不是下标
   * 定位（前端列表合并 / 过滤后下标会与后端列表漂移）。
   */
  path?: string;
  /**
   * 文件标签：`path` 是**工作区外的绝对路径**（走 `/api/fs/host-*` 那一组接口）。
   *
   * 为什么存在：思维链里读写的常常是 `/tmp` 下的临时产物，而飞牛文件管理器只认
   * 存储卷、打不开系统盘上的路径——把这类文件交给宿主等于打不开。所以它们也在
   * 右侧栏预览，只是接口换一组（不做工作区围栏，边界靠 `s.authed`）。
   *
   * **它跟着标签一起进存档**：工作区外的路径是绝对路径，回到别的目录仍然成立
   * （见 `RightSidebar` 换 cwd 时清文件标签那条 effect——只清工作区内的）。
   */
  host?: boolean;
  /**
   * 浏览器标签：打开时的地址（**已经归一化过**，见 `lib/browserUrl`）。
   *
   * 它与文件标签不同，**一个标签就够**：标签自己记着当前页（`BrowserPanel` 的
   * 前进后退历史），对话里点第二条链接再开一个新标签，等于每点一条就多一个
   * 装着网页的 iframe（每个都是一整页站点资源，NAS 与手机都吃不消）。
   * 所以地址变了就切过去并刷新那一份，标签本身不动。
   */
  url?: string;
  /**
   * 「本轮改动」标签：每次从改动卡重新打开递增的刷新令牌。
   *
   * 面板据此重拉摘要与 diff（同一会话进入新一轮后，旧面板不能一直显示上一轮文件）。
   */
  reloadKey?: number;
}

export interface RightTabsState {
  cwd: string;
  tabs: RightTab[];
  activeA: string;
  activeB: string;
  split: boolean;
}

/**
 * 存档键前缀：**一份存档一个对话**（后缀是 `rightTabsScope`）。
 *
 * 旧版本是「一份按 cwd」的 `ccweb-right-tabs`。那个键不再读，也不再写——它里面那排
 * 标签没法知道属于哪条对话，搬到哪一条上都是猜（`superseded_by` 墓碑、归档、删掉的
 * 对话都会留下一个永远没人认领的旧键）。宁可让升级后的第一次刷新从开始页起。
 */
const STORAGE_PREFIX = "ccweb-right-tabs:";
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
const KINDS: readonly RightTabKind[] = ["files", "git", "terminal", "subagent", "trace", "file", "browser", "review", "edit", "timeline"];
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
    const terminalId = text(v.terminalId, 128);
    const validTerminalId = /^[\w-]{1,128}$/.test(terminalId) ? terminalId : "";
    return {
      id,
      kind: "terminal",
      label: text(v.label, 40) || "bash",
      pane: v.pane,
      ...(validTerminalId ? { terminalId: validTerminalId } : {}),
    };
  }
  if (v.kind === "file") {
    const hit = FILE_ID.exec(text(v.id));
    const path = text(v.path, 4096);
    // 路径是这条标签的全部内容：没有它就是一个点了什么都看不到的空标签。
    if (!hit || !path) return null;
    // `host` 是工作区外的绝对路径：存档是不可信输入，**只认「绝对路径」才给 host**。
    // 一份写着 `host: true` 却给了相对路径的存档会让界面去请求 `/api/fs/host-*`
    // 并得到 400；反过来（工作区内的路径被标成 host）也一样是坏数据。
    const host = v.host === true && path.startsWith("/");
    return {
      id: `file-${hit[1]}`,
      kind: "file",
      // 标题由当前语言重算（文件名本身与语言无关，但存档里那份可能是别的写法）。
      label: text(v.label, 200) || path.split("/").pop() || path,
      pane: v.pane,
      path,
      ...(host ? { host: true } : {}),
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
  if (v.kind === "review") {
    const path = text(v.path, 4096);
    const reloadKey =
      typeof v.reloadKey === "number" && Number.isSafeInteger(v.reloadKey) && v.reloadKey >= 0 ? v.reloadKey : 0;
    return { id: `review-${v.pane}`, kind: "review", label: "", pane: v.pane, ...(path ? { path } : {}), reloadKey };
  }
  if (v.kind === "edit") {
    const path = text(v.path, 4096);
    const toolUseId = text(v.toolUseId, 256);
    const itemId = text(v.itemId, 256);
    // 没有路径或没有任何可定位调用的键，打开也只会是一张空面板。
    if (!path || (!toolUseId && !itemId)) return null;
    const sessionId = text(v.sessionId, 128);
    return {
      id: `edit-${v.pane}`,
      kind: "edit",
      label: "",
      pane: v.pane,
      path,
      ...(toolUseId ? { toolUseId } : {}),
      ...(itemId ? { itemId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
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

/**
 * 这一排标签属于哪个作用域：**对话 id**；没有对话（新对话页）时按工作区分桶。
 *
 * 为什么按对话而不是只按 cwd：用户切到另一条对话时，右边栏应该显示**那条**对话的
 * 标签（它的文件 / Git / 终端），而不是把上一个对话的那排搬过来或者全关掉——后者
 * 会让别的对话开着的终端断开附着并重连（服务端进程还在，但画面会闪断）。
 *
 * 新对话页还没有 id：同一个工作区里「新对话 → 说了第一句 → 又开一条新对话」应该是
 * 同一份新对话标签（草稿页本来就按工作区分桶，见 `lib/draftAttachments` 的
 * `draftKeyFor`），所以它按 cwd 记。
 */
export function rightTabsScope(cwd: string, sessionId: string | null): string {
  if (sessionId) return `s:${sessionId}`;
  return cwd ? `c:${cwd}` : "";
}

const storageKey = (scope: string): string => `${STORAGE_PREFIX}${scope}`;

/**
 * 读某个作用域的存档；**只在存档记的 cwd 与当前工作区一致时**返回。
 *
 * 不一致不删存档：那一排标签回到它原来的工作区时仍然成立（文件标签是相对路径、
 * 终端的 shell 是那个目录里起来的）。现在只是「这条对话被换到了别的目录 / 这条
 * 对话的 cwd 认不出来」，按没有存档处理。
 */
export function loadRightTabs(scope: string, cwd: string): RightTabsState | null {
  if (!scope || !cwd) return null;
  try {
    const raw = localStorage.getItem(storageKey(scope));
    if (!raw) return null;
    const state = parseRightTabs(JSON.parse(raw) as unknown);
    return state && state.cwd === cwd ? state : null;
  } catch {
    return null;
  }
}

/**
 * 不管 cwd 读某个作用域的存档（用于判断「存在但属于别的目录」）。
 *
 * 只给 RightSidebar 的 hydrate 用：cwd 还没对齐时不能把别人的存档当「没有」
 * 建一份空面再写回去（那会把原存档覆盖成空）。
 */
export function loadRightTabsAny(scope: string): RightTabsState | null {
  if (!scope) return null;
  try {
    const raw = localStorage.getItem(storageKey(scope));
    if (!raw) return null;
    return parseRightTabs(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/** 落盘。没有作用域或工作区时不写：那份存档本来就没有意义（也免得把上一份盖成空）。 */
export function saveRightTabs(scope: string, state: RightTabsState): void {
  if (!scope || !state.cwd) return;
  try {
    localStorage.setItem(storageKey(scope), JSON.stringify(state));
  } catch {
    /* 隐私模式 / 配额满：丢一份布局偏好不影响使用 */
  }
}

/**
 * 把一份存档搬到另一个作用域（`/clear` 之后对话换了 id）。
 *
 * **`to` 已经有存档就不覆盖**：那说明新对话自己已经有了一排（另一台设备先迁过、
 * 或者用户在那边开过东西），盖掉等于把它抹了。旧键照常删掉——旧 id 成了墓碑
 * （`superseded_by`），它那一排不该再被谁接回来。
 */
export function rekeyRightTabs(from: string, to: string): void {
  if (!from || !to || from === to) return;
  try {
    const raw = localStorage.getItem(storageKey(from));
    if (raw === null) return;
    if (localStorage.getItem(storageKey(to)) === null) localStorage.setItem(storageKey(to), raw);
    localStorage.removeItem(storageKey(from));
  } catch {
    /* 隐私模式：下一次落盘会自己写回去 */
  }
}

/** 删掉某个作用域的存档（对话被删除）。 */
export function dropRightTabs(scope: string): void {
  if (!scope) return;
  try {
    localStorage.removeItem(storageKey(scope));
  } catch {
    /* 隐私模式 */
  }
}

/* ── 作用域的生命周期事件 ──────────────────────────────────────────────────
 *
 * 存档能跟着搬，**内存里那份**（`RightSidebar` 的标签与那些挂着的终端面板）不能只靠
 * 重读 localStorage：侧栏不重新挂载就读不到新存档。而侧栏并不知道 `store/useAppStore`
 * 里什么时候 `/clear` 换了 id、什么时候删了一条对话，`store` 也不该反过来去 import
 * 一个 UI 组件。
 *
 * 所以这里给一条单向的窄通道：`store` 在那里发事件，`RightSidebar` 订阅。**七处一起
 * 改名**的老规矩（见根 AGENTS 约定 16）在这里多一条：本机右栏是这个 id 的第七处，
 * 漏掉它的症状是「`/clear` 之后右边那排标签全空、终端还在后台跑」。
 */
export type RightTabsScopeEvent =
  | { kind: "rekey"; from: string; to: string }
  | { kind: "adopt"; cwd: string; id: string }
  | { kind: "drop"; id: string };

const scopeListeners = new Set<(event: RightTabsScopeEvent) => void>();

/** 订阅作用域事件；返回退订函数（Sidebar 卸载时调）。 */
export function subscribeRightTabsScope(listener: (event: RightTabsScopeEvent) => void): () => void {
  scopeListeners.add(listener);
  return () => scopeListeners.delete(listener);
}

function emitScope(event: RightTabsScopeEvent): void {
  for (const listener of [...scopeListeners]) listener(event);
}

/** `/clear` 换了会话 id：存档与内存里那份一起搬到新 id 下。 */
export function rekeyRightTabsScope(from: string, to: string): void {
  if (!from || !to || from === to) return;
  rekeyRightTabs(`s:${from}`, `s:${to}`);
  emitScope({ kind: "rekey", from, to });
}

/**
 * 新对话页（草稿态，按工作区分桶）落地成一条真实对话：那一份搬到它的 id 下。
 *
 * 为什么需要：用户可以在还没发第一条消息时就开终端 / 文件标签（新对话页的右栏是
 * 可以用的）。`materializeNewChat` 落地后 `activeId` 从 null 变成新 id，作用域跟着
 * 从 `c:<cwd>` 换成 `s:<id>`——不搬的话那排标签当场消失，而里面的终端还在后台跑着。
 *
 * `to` 已经有面就不覆盖（与 `rekeyRightTabs` 同一条规矩）。
 */
export function adoptDraftRightTabsScope(cwd: string, id: string): void {
  if (!cwd || !id) return;
  const from = rightTabsScope(cwd, null);
  rekeyRightTabs(from, `s:${id}`);
  emitScope({ kind: "adopt", cwd, id });
}

/** 对话被删除：那一排标签（连同里面的终端）不该再留着。 */
export function dropRightTabsScope(id: string): void {
  if (!id) return;
  dropRightTabs(`s:${id}`);
  emitScope({ kind: "drop", id });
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
    if (tab.kind === "edit") {
      if (!tab.path || (!tab.toolUseId && !tab.itemId)) continue;
      if (ctx.activeSession !== null && tab.sessionId && tab.sessionId !== ctx.activeSession) continue;
      tabs.push({ ...tab, label: tab.path.split("/").pop() || ctx.label("edit") });
      continue;
    }
    if (tab.kind === "file") {
      // 标题就是文件名（与语言无关），路径本身才是这条标签的内容。
      if (!tab.path) continue;
      tabs.push({ ...tab, label: tab.path.split("/").pop() || tab.path });
      continue;
    }
    tabs.push(
      tab.kind === "files" || tab.kind === "git" || tab.kind === "trace" || tab.kind === "review" || tab.kind === "timeline"
        ? { ...tab, label: ctx.label(tab.kind) }
        : tab,
    );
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
