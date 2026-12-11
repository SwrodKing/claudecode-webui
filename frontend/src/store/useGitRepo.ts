// 一个 Git 面板实例自己的状态与动作。
//
// 右侧栏分栏后可以同时开两个 Git 面板，它们要能各看一个仓库：仓库选择、状态、
// 分支、历史都必须按实例隔离。以前这些都放在 `useSidebarStore` 里，两个面板因此
// 永远同步显示同一个仓库（一边点 chip，另一边跟着变）。共享的只剩
// 「工作区里扫到哪些仓库」这份只读列表（`repos` / `cwdRepo`）。
//
// 组件不直接 fetch 的约定不变：请求都收在这里，面板只读状态、调动作。

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, apiFetch } from "../lib/runtime";
import { errText } from "../lib/errors";
import { gitIssueOf, type GitIssue } from "../lib/gitIssue";
import { pickRepo } from "../lib/workspace";
import { useSidebarStore } from "./useSidebarStore";
import { acquireGitWatch, subscribeGitChanged } from "./gitWatch";
import type { GitBranches, GitCommit, GitLogEntry, GitLogPage, GitRepo, GitStatus } from "../transport/types";

/**
 * 历史每页条数。
 *
 * 一页要够用（打开历史页不需要先点一次「加载更多」），又不能一开面板就走一条
 * 大仓库的 `git log`：60 条在 380px 宽的侧栏里已经是四屏左右。
 */
const LOG_PAGE = 60;

/**
 * 失败的分类（后端认得出来时才有）。
 *
 * 与原文分开存：界面要同时展示「一句人话」与「可展开的原文」，而原文是 `ApiError`
 * 的 message，分类挂在 body 上。合并成一个字段的话，两边总有一边要丢。
 */
function errorIssue(reason: unknown): GitIssue | null {
  return reason instanceof ApiError ? gitIssueOf(reason.body) : null;
}

async function postGit(path: string, body: Record<string, unknown>): Promise<void> {
  await apiFetch(path, { method: "POST", body: JSON.stringify(body) });
}

export interface GitRepoState {
  /** 工作区里扫到的仓库（共享只读列表）。 */
  repos: GitRepo[];
  /** 这个面板当前选中的仓库绝对路径；空串表示还没选定。 */
  repo: string;
  git: GitStatus | null;
  gitLoading: boolean;
  gitError: string;
  /** 状态接口失败的分类；认不出时 null，界面落到原文。 */
  gitIssue: GitIssue | null;
  branches: GitBranches | null;
  log: GitLogEntry[];
  /** 历史页的「查看分支」过滤：完整 refname，空串 = 所有分支。 */
  logBranch: string;
  /** 后面还有没有下一页（后端多取一条判定）。 */
  logHasMore: boolean;
  logLoading: boolean;
  logError: string;
  /** 当前仓库的 log 是否已经取过（空仓库也算取过）。 */
  logLoaded: boolean;
  actionError: string;
  /** 面板动作（暂存 / 提交 / 拉取…）失败的分类。 */
  actionIssue: GitIssue | null;

  selectRepo: (root: string) => void;
  /** 拉一次状态；返回这次拿到的快照（失败 / 已过期时 null），
   *  调用方据此决定要不要继续拉分支与历史（`git.changed` 的收尾要用它）。
   *  `force` 跳过在途请求复用并作废在飞的那一次（`fetchAndRefresh` 必须用）。 */
  refreshGit: (force?: boolean) => Promise<GitStatus | null>;
  /**
   * 先向远端 fetch，再重读状态（右上角刷新按钮走这条）。
   *
   * **只有用户主动点刷新才发网络请求**：`git.watch` 那 3 秒轮询与「切回面板」的
   * 自动刷新都只读本地，绝不能接上 fetch——否则 NAS 会一直对远端发请求。
   * 返回 false 表示 fetch 失败（错误已经写进 `actionError`），状态仍是本地那一份。
   */
  fetchAndRefresh: () => Promise<boolean>;
  loadBranches: () => Promise<void>;
  /** 重置成第一页（换分支 / 换仓库 / 有提交之后）。 */
  loadLog: () => Promise<void>;
  /** 追加下一页（滚动到底时触发）；重复的提交按 hash 丢掉，没有更多时是 no-op。 */
  loadMoreLog: () => Promise<void>;
  setLogBranch: (ref: string) => void;
  loadDiff: (path: string, staged: boolean) => Promise<string>;
  showCommit: (hash: string) => Promise<GitCommit>;
  stage: (path?: string) => Promise<boolean>;
  unstage: (path?: string) => Promise<boolean>;
  discard: (path: string) => Promise<boolean>;
  commit: (message: string) => Promise<boolean>;
  checkout: (branch: string) => Promise<boolean>;
  pull: () => Promise<boolean>;
  clearActionError: () => void;
}

/**
 * 绑一个 Git 面板实例到它自己的仓库状态。
 *
 * `active` 只在面板真的可见时为真：不可见时不订阅 `git.watch`（不然没人看的屏幕
 * 也会让后端每几秒跑一次 git），但仓库选择与数据保留着，切回来直接显示。
 */
export function useGitRepo(cwd: string, active: boolean): GitRepoState {
  const repos = useSidebarStore((s) => s.repos);
  const cwdRepo = useSidebarStore((s) => s.cwdRepo);

  // 初始选中：工作区扫到的仓库列表可能已经就绪（侧栏先 loadRepos 再渲染面板），
  // 就按 cwd 归属选好，避免先按工作区根拉一遍状态再重拉。
  const [repo, setRepo] = useState(() => (cwd ? pickRepo(repos, "", cwd, cwdRepo) : ""));
  const [git, setGit] = useState<GitStatus | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState("");
  const [gitIssue, setGitIssue] = useState<GitIssue | null>(null);
  const [branches, setBranches] = useState<GitBranches | null>(null);
  const [log, setLog] = useState<GitLogEntry[]>([]);
  const [logBranch, setLogBranchState] = useState("");
  const [logHasMore, setLogHasMore] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState("");
  const [logLoaded, setLogLoaded] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionIssue, setActionIssue] = useState<GitIssue | null>(null);

  const repoRef = useRef(repo);
  repoRef.current = repo;
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  /** 面板内的「代」：换 cwd / 换仓库时递增，丢弃迟到响应。 */
  const epochRef = useRef(0);
  /**
   * 状态请求的序号：每次真的发出请求就递增，回来时对不上就丢掉。
   *
   * 只有 epoch 不够：同一仓库上可以同时有「fetch 之前发出的 status」与「fetch 之后
   * 发出的 status」，两者 epoch 相同。后者先回来、前者后回来时，前者会把旧值盖回去
   * （表现就是 behind 又变回 0）。`fetchAndRefresh` 用 force 发起新请求，旧的那次
   * 在这里作废。
   */
  const statusSeq = useRef(0);
  const statusInFlight = useRef<{ key: string; promise: Promise<GitStatus | null> } | null>(null);
  const logInFlight = useRef<{ key: string; promise: Promise<void> } | null>(null);
  /** 历史请求的代：换分支 / 换仓库时递增，在路上的那一页直接作废。 */
  const logSeq = useRef(0);
  /** 追加页正在路上。底部哨兵会重复触发，两个请求共用一个 skip 就是同一段来两次。 */
  const logAppending = useRef(false);
  const logRef = useRef(log);
  logRef.current = log;
  const logBranchRef = useRef(logBranch);
  logBranchRef.current = logBranch;
  const logHasMoreRef = useRef(logHasMore);
  logHasMoreRef.current = logHasMore;

  const target = useCallback(() => repoRef.current || cwdRef.current, []);

  // 仓库列表刷新（含刚建立工作区、新建/删除仓库）后，保持当前选择；
  // 选择失效时按 cwd 归属重选。
  useEffect(() => {
    if (!cwd) {
      setRepo("");
      return;
    }
    setRepo((current) => {
      const next = pickRepo(repos, current, cwd, cwdRepo);
      return next === current ? current : next;
    });
  }, [cwd, repos, cwdRepo]);

  /**
   * 拉一次状态。
   *
   * `force` 跳过「同键复用在途请求」那层去重，并且作废在飞的那一次：`fetchAndRefresh`
   * 必须用它——fetch 之后读到的才是有新上游引用的状态，复用 fetch 之前的请求等于
   * 白 fetch 一次（behind 还是 0）。
   */
  const refreshGit = useCallback(async (force = false): Promise<GitStatus | null> => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) return null;
    const key = `${at}:${dir}`;
    if (!force && statusInFlight.current?.key === key) return statusInFlight.current.promise;
    const seq = ++statusSeq.current;
    setGitLoading(true);
    setGitError("");
    setGitIssue(null);
    const slot: { key: string; promise: Promise<GitStatus | null> } = {
      key,
      promise: Promise.resolve(null),
    };
    const promise = (async (): Promise<GitStatus | null> => {
      try {
        const query = new URLSearchParams({ cwd: dir });
        const status = await apiFetch<GitStatus>(`/api/git/status?${query.toString()}`);
        if (seq !== statusSeq.current || epochRef.current !== at || target() !== dir) return null;
        setGit(status);
        setGitLoading(false);
        return status;
      } catch (reason) {
        if (seq !== statusSeq.current || epochRef.current !== at || target() !== dir) return null;
        setGitLoading(false);
        setGitError(errText(reason));
        setGitIssue(errorIssue(reason));
        return null;
      } finally {
        if (statusInFlight.current === slot) statusInFlight.current = null;
      }
    })();
    slot.promise = promise;
    statusInFlight.current = slot;
    return promise;
  }, [target]);

  /**
   * fetch 一次再重读状态。
   *
   * 顺序不能反：`branch.ab` 是拿 HEAD 与本地保存的上游引用比，先读状态的话读到的
   * 还是 fetch 之前的旧值，behind 仍然是 0。
   *
   * fetch 失败时**仍然重读一次状态**（本地那份是真数据，不该因为网络失败让面板停在
   * 更旧的一份上），然后把失败原因摆进 `actionError`：那是可以关掉的动作错误，
   * 与 `gitError`（状态接口失败）分开。
   */
  const fetchAndRefresh = useCallback(async (): Promise<boolean> => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) return false;
    let ok = true;
    try {
      await postGit("/api/git/fetch", { cwd: dir });
      if (epochRef.current !== at || target() !== dir) return false;
      setActionError("");
      setActionIssue(null);
    } catch (reason) {
      ok = false;
      if (epochRef.current !== at || target() !== dir) return false;
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
    }
    await refreshGit(true);
    return ok;
  }, [refreshGit, target]);

  const loadBranches = useCallback(async () => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) return;
    try {
      const query = new URLSearchParams({ cwd: dir });
      const next = await apiFetch<GitBranches>(`/api/git/branches?${query.toString()}`);
      if (epochRef.current !== at || target() !== dir) return;
      setBranches(next);
    } catch {
      // 分支下拉是辅助信息；失败时不覆盖面板的主错误。
    }
  }, [target]);

  /**
   * 取一页历史。
   *
   * `skip` 是「已经拿到的条数」而不是页号：中间有提交被删/rebase 时，按页号取会
   * 整页错位、按条数取最多重复一条（追加时按 hash_full 去重）。
   * 返回 null 表示这一页已经作废（换了仓库 / 换了分支 / 有更新的一页在路上）。
   */
  const fetchLogPage = useCallback(async (skip: number, seq: number): Promise<GitLogPage | null> => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) return null;
    const query = new URLSearchParams({ cwd: dir, count: String(LOG_PAGE), skip: String(skip) });
    const branch = logBranchRef.current;
    if (branch) query.set("branch", branch);
    const payload = await apiFetch<GitLogPage>(`/api/git/log?${query.toString()}`);
    if (seq !== logSeq.current || epochRef.current !== at || target() !== dir) return null;
    return payload;
  }, [target]);

  const loadLog = useCallback(async () => {
    const dir = target();
    if (!dir) return;
    const key = `${epochRef.current}:${dir}:${logBranchRef.current}`;
    if (logInFlight.current?.key === key) return logInFlight.current.promise;
    const seq = ++logSeq.current;
    setLogLoading(true);
    setLogError("");
    const slot: { key: string; promise: Promise<void> } = { key, promise: Promise.resolve() };
    const promise = (async () => {
      try {
        const payload = await fetchLogPage(0, seq);
        if (payload === null) return;
        setLog(payload.entries ?? []);
        setLogHasMore(Boolean(payload.has_more));
        setLogLoading(false);
        setLogError("");
        setLogLoaded(true);
      } catch (reason) {
        if (seq !== logSeq.current) return;
        const message = errText(reason);
        setLogLoading(false);
        setLogError(message);
        setLogLoaded(true);
        // 「这个目录不是仓库」不往上抛成面板错误：正文已经整块写着「不是 Git 仓库」，
        // 再顶一条 `fatal: not a git repository …` 的原文等于同一件事说两遍，
        // 而且第二遍还是英文原文（截图里的那条红条）。其余的失败照旧报。
        const issue = errorIssue(reason);
        if (issue?.kind !== "not_repo") {
          setActionError(message);
          setActionIssue(issue);
        }
      } finally {
        if (logInFlight.current === slot) logInFlight.current = null;
      }
    })();
    slot.promise = promise;
    logInFlight.current = slot;
    return promise;
  }, [fetchLogPage, target]);

  /**
   * 追加下一页。
   *
   * 去重按 `hash_full`：翻页期间仓库里新落一笔提交，后一页的 `skip` 就会往前错一格，
   * 上一页的最后一条会再来一次——留着它界面上就是同一条提交出现两次、泳道也接错。
   */
  const loadMoreLog = useCallback(async () => {
    const dir = target();
    if (!dir || logAppending.current || !logHasMoreRef.current || logRef.current.length === 0) return;
    logAppending.current = true;
    const seq = logSeq.current;
    setLogLoading(true);
    setLogError("");
    try {
      const payload = await fetchLogPage(logRef.current.length, seq);
      if (payload === null) return;
      const seen = new Set(logRef.current.map((entry) => entry.hash_full || entry.hash));
      const extra = (payload.entries ?? []).filter((entry) => !seen.has(entry.hash_full || entry.hash));
      if (extra.length > 0) setLog((prev) => [...prev, ...extra]);
      setLogHasMore(Boolean(payload.has_more));
    } catch (reason) {
      if (seq !== logSeq.current) return;
      setLogError(errText(reason));
    } finally {
      logAppending.current = false;
      if (seq === logSeq.current) setLogLoading(false);
    }
  }, [fetchLogPage, target]);

  /**
   * 换「查看哪个分支」。
   *
   * 只清列表并把 `logLoaded` 归零，真正的请求交给 GitPanel 那个「历史页可见才拉」
   * 的 effect——在这里直接发请求的话，切走标签后的那次选择也会跑一条 git log。
   */
  const setLogBranch = useCallback((ref: string) => {
    if (ref === logBranchRef.current) return;
    logSeq.current += 1;
    logAppending.current = false;
    logBranchRef.current = ref;
    logInFlight.current = null;
    setLogBranchState(ref);
    setLog([]);
    setLogHasMore(false);
    setLogLoading(false);
    setLogError("");
    setLogLoaded(false);
  }, []);

  // 换仓库 / 换工作区：清掉上一份数据，再按新目标拉一次状态与分支。
  // 依赖只有 cwd 与 repo，effect 里用的动作只读 ref，不会自触发。
  useEffect(() => {
    epochRef.current += 1;
    logSeq.current += 1;
    logAppending.current = false;
    // 这几个 ref 是「下一次请求立刻读到」的那份：只等 setState 再渲染回来，
    // 中间若有 git.changed 触发 loadLog，就会拿旧仓库的分支去问新仓库。
    logBranchRef.current = "";
    logHasMoreRef.current = false;
    logInFlight.current = null;
    setGit(null);
    setGitLoading(false);
    setGitError("");
    setBranches(null);
    setLog([]);
    setLogBranchState("");
    setLogHasMore(false);
    setLogLoading(false);
    setLogError("");
    setLogLoaded(false);
    setActionError("");
    setActionIssue(null);
    if (!cwd) return;
    void refreshGit();
    void loadBranches();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, repo]);

  // 后端推来的「这个仓库变了」。两个面板可能盯不同仓库：只处理自己这一个。
  const handlerRef = useRef<(changed: string) => void>(() => {});
  handlerRef.current = (changed: string) => {
    const dir = target();
    if (!dir || (changed && changed !== dir)) return;
    // 用 refreshGit 的**返回值**判断要不要继续：React 的 setState 是异步的，
    // await 之后读 `gitRef.current` 还是上一份快照（会把「已经不是仓库」当成仓库）。
    void refreshGit().then((status) => {
      // 已经不是仓库了（被删掉 .git）：别再拉分支与历史，那两条只会各报一次错。
      if (!status?.is_repo) return;
      void loadBranches();
      void loadLog();
    });
  };
  useEffect(() => subscribeGitChanged((changed) => handlerRef.current(changed)), []);

  // 看得见才订阅这个仓库；两栏各看一个仓库时，系统通道会同时盯两个。
  useEffect(() => {
    if (!active) return;
    return acquireGitWatch(repo || cwd);
  }, [active, repo, cwd]);

  const selectRepo = useCallback(
    (root: string) => {
      if (root === repoRef.current) return;
      setRepo(root);
    },
    [],
  );

  const loadDiff = useCallback(async (path: string, staged: boolean) => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) throw new Error("未选择工作区");
    const query = new URLSearchParams({ cwd: dir, path, staged: staged ? "1" : "0" });
    const payload = await apiFetch<{ diff: string }>(`/api/git/diff?${query.toString()}`);
    if (epochRef.current !== at || target() !== dir) throw new Error("工作区已切换");
    return payload.diff ?? "";
  }, [target]);

  const showCommit = useCallback(async (hash: string) => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) throw new Error("未选择工作区");
    const query = new URLSearchParams({ cwd: dir, hash });
    const payload = await apiFetch<GitCommit>(`/api/git/show?${query.toString()}`);
    if (epochRef.current !== at || target() !== dir) throw new Error("工作区已切换");
    return { ...payload, diff: payload.diff ?? "", parents: payload.parents ?? [] };
  }, [target]);

  const stage = useCallback(async (path?: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/stage", { cwd: dir, ...(path !== undefined ? { path } : {}) });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [refreshGit, target]);

  const unstage = useCallback(async (path?: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/unstage", { cwd: dir, ...(path !== undefined ? { path } : {}) });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [refreshGit, target]);

  const discard = useCallback(async (path: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/discard", { cwd: dir, path });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [refreshGit, target]);

  const commit = useCallback(async (message: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/commit", { cwd: dir, message });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      await loadLog();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [loadLog, refreshGit, target]);

  const checkout = useCallback(async (branch: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/checkout", { cwd: dir, branch });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      await loadBranches();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [loadBranches, refreshGit, target]);

  const pull = useCallback(async () => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/pull", { cwd: dir });
      setActionError("");
      setActionIssue(null);
      // force：pull 会推进当前分支与远程引用，ahead/behind 都变了。复用在途的旧
      // status 会让底栏停在 pull 之前的数（与 fetchAndRefresh 同一条理由）。
      await refreshGit(true);
      await loadBranches();
      // 拉下来的提交必须立刻出现在「历史」里：只刷新状态的话，用户得手动点刷新
      // 才知道这次到底拉到了什么。
      await loadLog();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      // 冲突/分叉时 git 会停下；刷新一次让面板反映真实状态（不在这里制造 merge）。
      // 同样 force：pull 可能已经更新了引用才失败。
      await refreshGit(true);
      return false;
    }
  }, [loadBranches, loadLog, refreshGit, target]);

  const clearActionError = useCallback(() => {
    setActionError("");
    setActionIssue(null);
  }, []);

  return {
    repos,
    repo,
    git,
    gitLoading,
    gitError,
    gitIssue,
    branches,
    log,
    logBranch,
    logHasMore,
    logLoading,
    logError,
    logLoaded,
    actionError,
    actionIssue,
    selectRepo,
    refreshGit,
    fetchAndRefresh,
    loadBranches,
    loadLog,
    loadMoreLog,
    setLogBranch,
    loadDiff,
    showCommit,
    stage,
    unstage,
    discard,
    commit,
    checkout,
    pull,
    clearActionError,
  };
}
