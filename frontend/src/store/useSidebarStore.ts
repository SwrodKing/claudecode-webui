// 右侧栏的数据层：文件树（按目录懒加载）、Git 面板与只读预览。
//
// 组件不直接 fetch；所有请求都收敛在这里。切工作区时用一个 epoch 丢弃
// 旧请求的迟到响应，避免 A 目录的树覆盖 B 目录。

import { create } from "zustand";
import { apiFetch, apiFetchBytes } from "../lib/runtime";
import { errText } from "../lib/errors";
import type { FsEntry, FsFile, FsListing, GitRepo } from "../transport/types";

/** 模型通过 terminal_open 打开终端后，通知右侧栏在当前对话开一个绑定标签页的请求。 */
export interface OpenTerminalRequest {
  sessionId: string;
  terminalId: string;
  title?: string;
  seq: number;
}

interface SidebarState {
  cwd: string;
  /** 相对目录路径 → 直接子项；"" 是根。 */
  levels: Record<string, FsEntry[]>;
  loading: Record<string, boolean>;
  truncated: Record<string, boolean>;
  /** 按目录记录读取失败；不要让同一个失败目录在 effect 里无限重试。 */
  errors: Record<string, string>;
  hidden: boolean;

  /** 工作区里扫到的 Git 仓库（含工作区根本身）。共享只读列表，选中哪一个由各
   *  Git 面板自己记（`useGitRepo`）——分栏后两栏要能各看一个仓库。 */
  repos: GitRepo[];
  /** `/api/git/repos` 算出的「cwd 所在仓库」；可能不在 `repos` 里（工作区只授权了
   *  仓库下面一层时），面板据此避免乱选另一个仓库。 */
  cwdRepo: string;

  setCwd: (cwd: string) => Promise<void>;
  setHidden: (hidden: boolean) => Promise<void>;
  loadDir: (path: string, force?: boolean) => Promise<void>;
  reloadTree: () => Promise<void>;
  readFile: (path: string, opts?: { host?: boolean; cwd?: string }) => Promise<FsFile>;
  /**
   * 文件页顶部的搜索：按名字 / 相对路径子串在整个工作区里找。
   *
   * `cwd` 由面板显式给（与 `readBytes` 同一条理由：切工作区的一瞬间 store 与
   * 面板可能不是同一个目录）；`signal` 让防抖后的新查询能取消上一次遍历。
   */
  searchFiles: (
    query: string,
    opts?: { signal?: AbortSignal; cwd?: string; hidden?: boolean; limit?: number },
  ) => Promise<FsListing>;
  /**
   * 读 Office 文件的原始字节（docx / xlsx / pptx 由前端解析）。
   *
   * 与 readFile 是两条路：那条回的是文本 JSON（二进制文件只给元数据），
   * 这条拿 ArrayBuffer 交给预览器；后端只放行 Office 扩展名，不能让这里变成
   * 「读工作区任意文件」的通用入口。
   *
   * `cwd` 由调用方显式给（侧栏面板的 cwd prop）：切工作区的那一瞬间 store 里的
   * 当前工作区可能已经换了，而面板还挂着上一个目录的选中路径。
   *
   * `host` 为真时读的是**工作区外的绝对路径**（`/api/fs/host-blob`）：思维链里
   * 读写的常常是 `/tmp` 下的临时产物，飞牛文件管理器打不开系统盘上的路径。
   */
  readBytes: (path: string, opts?: { signal?: AbortSignal; cwd?: string; host?: boolean }) => Promise<ArrayBuffer>;

  /**
   * 正文里点「在右侧栏打开」的请求。
   *
   * `seq` 单调递增而不是直接存路径：同一个文件被点第二次时值没变化，
   * 消费方（RightSidebar）的 effect 就不会再跑一次。
   *
   * `host` 为真表示这条是**工作区外的绝对路径**（思维链里的 `/tmp` 产物）：右侧栏
   * 会开一个 `host` 文件标签、走 `/api/fs/host-*` 那一组接口。默认（假）是工作区内的
   * 相对路径。
   */
  openRequest: { path: string; seq: number; host?: boolean } | null;
  requestOpenFile: (path: string, opts?: { host?: boolean }) => void;
  /**
   * 轮末改动卡点一行：在右侧栏打开这条会话本轮改动的逐文件对比（`ReviewPanel`）。
   *
   * 与 `openRequest` 同一条一次性消费语义：`seq` 单调、消费方显式清空——
   * 右侧栏收着再打开会重新挂载，不消费就会把上一次的请求重放一遍。
   */
  openReviewRequest: { sessionId: string; path: string; seq: number } | null;
  requestOpenReview: (sessionId: string, path: string) => void;
  consumeOpenReview: () => void;
  /**
   * 思考链里的改文件工具路径：在右侧栏打开这次调用的单次补丁（「编辑改动」标签）。
   *
   * 与 `openReviewRequest` 同一条一次性消费语义（`seq` 单调、消费方显式清空）。
   * 负载里带 `toolUseId` / `itemId` 让面板从 `useAppStore.items` 现取那个工具条目，
   * 而不是把整份补丁塞进 store / localStorage（实时结果回来时面板还能跟着更新）。
   */
  openEditDiffRequest: {
    sessionId: string;
    toolUseId: string;
    itemId: string;
    path: string;
    seq: number;
  } | null;
  requestOpenEditDiff: (
    sessionId: string,
    target: { toolUseId: string; itemId: string; path: string },
  ) => void;
  consumeOpenEditDiff: () => void;
  /** 打开右侧栏的「时间线」标签（工具卡片 / 输入框进度条点开）。 */
  openTimelineRequest: { seq: number } | null;
  requestOpenTimeline: () => void;
  consumeOpenTimeline: () => void;
  /**
   * 会话通道的 terminal.open 事件：在对应对话的右侧栏打开 / 选中绑定该终端 id 的
   * 标签页。队列按 seq 保存，未消费的请求在切到那条对话后仍会补开。
   */
  openTerminalRequests: OpenTerminalRequest[];
  requestOpenTerminal: (sessionId: string, terminalId: string, title?: string) => void;
  consumeOpenTerminal: (seq: number) => void;
  /**
   * 标记这条请求已经处理过（清空 `openRequest`）。
   *
   * 请求是一次性的，必须由消费方显式消费掉：留着它的话，右侧栏被关掉再打开、
   * 或者「文件」标签关掉再打开（组件重新挂载、消费用的 ref 归零）会把上一次的
   * 请求重放一遍——用户只是关了侧栏，却又被送进一张早就看完的图。
   */
  consumeOpenFile: () => void;

  /**
   * 正文里点了一条链接的请求（「在右侧栏的浏览器标签里打开」）。
   *
   * 与 `openRequest` 同一条形状（单调 `seq` + 一次性消费），理由也一样：消费方
   * （`RightSidebar`）关掉再打开会重新挂载、`ref` 归零，不留序号就会重放一遍。
   * 分开两个键而不是复用 `openRequest`：文件那条的负载是**工作区相对路径**，
   * 这条是**绝对 URL**，混在一个类型里等于让每个消费方都去猜这是哪一种。
   */
  openUrlRequest: { url: string; seq: number } | null;
  requestOpenUrl: (url: string) => void;
  consumeOpenUrl: () => void;

  loadRepos: () => Promise<void>;
}

/**
 * 打开请求的序号源：**模块级单调递增**，不从 `openRequest` 现算。
 *
 * 从 `openRequest?.seq + 1` 现算是错的：消费方（`consumeOpenFile`）会把请求置空，
 * 于是下一次又从 1 开始，而 `RightSidebar` 的 `handledOpenFile` 手上还留着上一次那
 * 个更大的值——新请求 `seq <= handled` 被当成「已经处理过」，点了没反应。用户看到的
 * 就是「关掉文件标签之后，思维链里的路径要点好几次才打开，关一次多一次」
 * （实测：关 3 次要连点 4 下）。
 *
 * 序号只需要「同一个引用里严格递增」，**绝不能回退**。
 */
let openSeq = 0;
/** 「在浏览器里打开」的序号源：与 `openSeq` 同一条规则（只增不减），独立计数。 */
let openUrlSeq = 0;
/** 改动对比打开的序号源：同上，独立计数。 */
let openReviewSeq = 0;
/** 编辑改动打开的序号源：同上，独立计数。 */
let openEditDiffSeq = 0;
/** 时间线标签打开的序号源：同上，独立计数。 */
let openTimelineSeq = 0;
/** agent 终端标签打开的序号源：同上，独立计数。 */
let openTerminalSeq = 0;
/** 切 cwd 时递增；迟到的响应发现 epoch 变了就直接丢弃。 */
let epoch = 0;
/** 刷新/隐藏开关时递增；只用于丢弃过期的目录树响应。 */
let treeEpoch = 0;

export const useSidebarStore = create<SidebarState>((set, get) => ({
  cwd: "",
  levels: {},
  loading: {},
  truncated: {},
  errors: {},
  hidden: false,

  repos: [],
  cwdRepo: "",
  openRequest: null,
  openUrlRequest: null,
  openReviewRequest: null,
  openEditDiffRequest: null,
  openTimelineRequest: null,
  openTerminalRequests: [],

  setCwd: async (cwd) => {
    /**
     * 换目录时**不要**顺手清掉 `openRequest`。
     *
     * 侧栏首次打开是「先登记请求、再挂载」：ChatPane 的 `openFileInSidebar` 先把请求
     * 写进 store，再把 `rightOpen` 置真，`RightSidebar` 才挂载、`setCwd` 才跑。这里
     * 一清就等于把**刚点的那一次**扔掉——用户看到的是「点『在右侧栏打开』只开了
     * 侧栏，没进预览」，再点第二次才有效（第二次 cwd 已经一致，走的是另一个分支）。
     *
     * 请求本身是一次性的语义，由消费方显式 `consumeOpenFile` 处理（也可以由
     * 「关掉文件标签」清掉），这里不替它决定。真正该丢弃的是**旧目录**那一类的
     * 状态——树、仓库列表、展开与错误，都在下面按 cwd 重设。
     */
    if (!cwd) {
      epoch += 1;
      treeEpoch += 1;
      set({ cwd: "", levels: {}, loading: {}, truncated: {}, errors: {}, repos: [], cwdRepo: "" });
      return;
    }
    if (cwd === get().cwd) {
      // 重新打开侧栏时刷新，而不是把上次的旧树一直挂在那里。
      await get().reloadTree();
      await get().loadRepos();
      return;
    }
    epoch += 1;
    treeEpoch += 1;
    set({ cwd, levels: {}, loading: {}, truncated: {}, errors: {}, repos: [], cwdRepo: "" });
    // 先扫仓库：Git 面板要按「cwd 属于哪个仓库」初始化选中项。
    await get().loadDir("");
    await get().loadRepos();
  },

  loadRepos: async () => {
    const cwd = get().cwd;
    if (!cwd) return;
    const at = epoch;
    try {
      const query = new URLSearchParams({ cwd });
      const payload = await apiFetch<{ repos: GitRepo[]; cwd_repo?: string }>(
        `/api/git/repos?${query.toString()}`,
      );
      if (at !== epoch || get().cwd !== cwd) return;
      set({ repos: payload.repos ?? [], cwdRepo: payload.cwd_repo ?? "" });
    } catch {
      if (at !== epoch || get().cwd !== cwd) return;
      // 扫仓库失败不该让整块面板报错：状态接口会给出真实原因，面板按 cwd 兜底。
      set({ repos: [], cwdRepo: "" });
    }
  },

  setHidden: async (hidden) => {
    treeEpoch += 1;
    set({ hidden, levels: {}, loading: {}, truncated: {}, errors: {} });
    if (get().cwd) await get().loadDir("");
  },

  loadDir: async (path, force = false) => {
    const { cwd, levels, loading } = get();
    if (!cwd) return;
    if (!force && levels[path] !== undefined) return;
    if (loading[path]) return;
    const at = epoch;
    const treeAt = treeEpoch;
    set((s) => ({ loading: { ...s.loading, [path]: true } }));
    try {
      const query = new URLSearchParams({ cwd, path, hidden: get().hidden ? "1" : "0" });
      const listing = await apiFetch<FsListing>(`/api/fs/tree?${query.toString()}`);
      if (at !== epoch || treeAt !== treeEpoch || get().cwd !== cwd) return;
      set((s) => {
        const errors = { ...s.errors };
        delete errors[path];
        return {
          levels: { ...s.levels, [path]: listing.entries ?? [] },
          truncated: { ...s.truncated, [path]: Boolean(listing.truncated) },
          loading: { ...s.loading, [path]: false },
          errors,
        };
      });
    } catch (reason) {
      if (at !== epoch || treeAt !== treeEpoch || get().cwd !== cwd) return;
      set((s) => ({
        loading: { ...s.loading, [path]: false },
        errors: { ...s.errors, [path]: errText(reason) },
      }));
    }
  },

  reloadTree: async () => {
    treeEpoch += 1;
    // 不先清空 levels：清空会让所有子目录节点卸载重挂，TreeNode 的本地展开状态
    // （`open`）随之归零，用户点一次刷新就得把折叠的目录重新展开一遍。
    // 这里只把**已经加载过的**目录原样重取（根目录永远重取），树保持可视、原地更新，
    // 列表里已经消失的路径自然不再渲染。
    const paths = [...new Set([...Object.keys(get().levels), ""])];
    // 清掉 loading 才能让这些路径的强制重取不被 `loading[path]` 提前 return 掉（旧
    // treeEpoch 的请求可能还挂着，它们的响应本来就会被丢弃）；清 errors 让读取失败过的
    // 目录重新发请求——刷新本来就是「再试一次」，挂着的节点会在 effect 里补取。
    set({ loading: {}, errors: {} });
    await Promise.all(paths.map((path) => get().loadDir(path, true)));
  },

  readFile: async (path, opts) => {
    // 工作区外的文件走 /api/fs/host-read：它收的是**绝对路径**、不参与工作区围栏
    // （思维链里的 /tmp 产物，飞牛文件管理器打不开）。两条路的响应形状完全一致。
    if (opts?.host) {
      const query = new URLSearchParams({ path });
      return apiFetch<FsFile>(`/api/fs/host-read?${query.toString()}`);
    }
    // 与 readBytes 同一条理由：cwd 由面板显式给，别用可能已经切走的 store 当前目录。
    const cwd = opts?.cwd ?? get().cwd;
    if (!cwd) throw new Error("未选择工作区");
    const query = new URLSearchParams({ cwd, path });
    return apiFetch<FsFile>(`/api/fs/file?${query.toString()}`);
  },

  searchFiles: async (query, opts) => {
    const cwd = opts?.cwd ?? get().cwd;
    if (!cwd) throw new Error("未选择工作区");
    const params = new URLSearchParams({ cwd, q: query, hidden: (opts?.hidden ?? get().hidden) ? "1" : "0" });
    if (opts?.limit) params.set("limit", String(opts.limit));
    return apiFetch<FsListing>(`/api/fs/search?${params.toString()}`, { signal: opts?.signal });
  },

  readBytes: async (path, opts) => {
    // 工作区外的 Office 文档走 /api/fs/host-blob：与工作区内那条同一份扩展名白名单
    // 与同一份 32MB 上限，只是收绝对路径、不参与工作区围栏。
    if (opts?.host) {
      const query = new URLSearchParams({ path });
      return apiFetchBytes(`/api/fs/host-blob?${query.toString()}`, opts.signal);
    }
    const cwd = opts?.cwd ?? get().cwd;
    if (!cwd) throw new Error("未选择工作区");
    const query = new URLSearchParams({ cwd, path });
    return apiFetchBytes(`/api/fs/blob?${query.toString()}`, opts?.signal);
  },

  requestOpenFile: (path, opts) => {
    const rel = path.trim();
    if (!rel) return;
    // 序号由模块级计数器给：消费清零之后也不会回到 1（见 `openSeq` 的注释）。
    openSeq += 1;
    const host = opts?.host === true;
    set({ openRequest: host ? { path: rel, seq: openSeq, host: true } : { path: rel, seq: openSeq } });
  },

  consumeOpenFile: () => {
    if (get().openRequest === null) return;
    set({ openRequest: null });
  },

  requestOpenReview: (sessionId, path) => {
    const sid = sessionId.trim();
    const target = path.trim();
    if (!sid || !target) return;
    openReviewSeq += 1;
    set({ openReviewRequest: { sessionId: sid, path: target, seq: openReviewSeq } });
  },

  consumeOpenReview: () => {
    if (get().openReviewRequest === null) return;
    set({ openReviewRequest: null });
  },

  requestOpenEditDiff: (sessionId, target) => {
    const sid = sessionId.trim();
    const path = target.path.trim();
    const toolUseId = target.toolUseId.trim();
    const itemId = target.itemId.trim();
    if (!sid || !path || (!toolUseId && !itemId)) return;
    openEditDiffSeq += 1;
    set({
      openEditDiffRequest: { sessionId: sid, toolUseId, itemId, path, seq: openEditDiffSeq },
    });
  },

  consumeOpenEditDiff: () => {
    if (get().openEditDiffRequest === null) return;
    set({ openEditDiffRequest: null });
  },

  requestOpenTimeline: () => {
    openTimelineSeq += 1;
    set({ openTimelineRequest: { seq: openTimelineSeq } });
  },

  consumeOpenTimeline: () => {
    if (get().openTimelineRequest === null) return;
    set({ openTimelineRequest: null });
  },

  requestOpenTerminal: (sessionId, terminalId, title) => {
    const sid = sessionId.trim();
    const id = terminalId.trim();
    if (!sid || !id) return;
    // 同一条 terminal.open 可能同时从会话通道与系统通道到达：按 对话+终端 id 去重。
    if (get().openTerminalRequests.some((req) => req.sessionId === sid && req.terminalId === id)) return;
    openTerminalSeq += 1;
    const req: OpenTerminalRequest = {
      sessionId: sid,
      terminalId: id,
      seq: openTerminalSeq,
      ...(title && title.trim() ? { title: title.trim() } : {}),
    };
    set((state) => ({ openTerminalRequests: [...state.openTerminalRequests, req] }));
  },

  consumeOpenTerminal: (seq) => {
    set((state) => {
      const next = state.openTerminalRequests.filter((req) => req.seq !== seq);
      return next.length === state.openTerminalRequests.length ? state : { openTerminalRequests: next };
    });
  },

  requestOpenUrl: (url) => {
    const target = url.trim();
    if (!target) return;
    openUrlSeq += 1;
    set({ openUrlRequest: { url: target, seq: openUrlSeq } });
  },

  consumeOpenUrl: () => {
    if (get().openUrlRequest === null) return;
    set({ openUrlRequest: null });
  },

}));
