import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../lib/i18n";
import { copyText } from "../../lib/clipboard";
import { relativeTime } from "../../lib/labels";
import {
  asAddedDiff,
  diffStat,
  groupChanges,
  lineCountParts,
  parseDiffFiles,
  parseUnifiedDiff,
  refPills,
  refsLabel,
  repoLabels,
  type ChangeRow,
  type DiffFile,
  type DiffLine,
  type GitTone,
  type RefPill,
} from "../../lib/workspace";
import { edgePath, graphWidth, laneX, layoutGraph, LANE_COLORS, type GraphLayoutRow } from "../../lib/gitGraph";
import { placePreview, type PreviewPlacement } from "../../lib/previewPlacement";
import { useGitRepo } from "../../store/useGitRepo";
import { useSidebarStore } from "../../store/useSidebarStore";
import { acquireGitWatch } from "../../store/gitWatch";
import { Select } from "../common/Select";
import { PORTAL_ATTR } from "../common/Menu";
import { FileIcon } from "../common/FileIcon";
import { askConfirm } from "../common/SystemDialogs";
import { Markdown } from "../common/Markdown";
import type { GitBranchRef, GitCommit, GitLineCounts, GitLogEntry } from "../../transport/types";
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconGitBranch,
  IconGitCommit,
  IconGitPull,
  IconMinus,
  IconPlus,
  IconRetry,
  IconTrash,
} from "../common/Icons";
import { WrapToggle } from "../common/WrapToggle";
import { GitErrorBar } from "./GitErrorBar";

interface Props {
  cwd: string;
  active: boolean;
}

type Mode = "changes" | "history";

/**
 * 打开的是「一处改动」还是「一次提交」。
 *
 * 两者都渲染 diff，但提交多出元数据（作者 / 时间 / 完整 hash / 父提交 / 正文），
 * 而正文与补丁是两件事：正文是给人读的，补丁是给眼睛比对的，塞进同一屏只会互相挤。
 * 所以提交这一层再分两个页签（提交详情 / 差异）。
 */
type DiffViewState =
  | { kind: "change"; title: string; subtitle: string; text: string }
  | { kind: "commit"; commit: GitCommit };

const TONE_TEXT: Record<GitTone, string> = {
  modified: "text-warn",
  added: "text-ok",
  deleted: "text-danger",
  untracked: "text-muted",
  renamed: "text-brand",
  copied: "text-brand",
  conflict: "text-danger",
};

const MAX_DIFF_LINES = 4000;

/** 增删行数：绿色 `+N` / 红色 `−N` 各自一段，为 0 的一侧不渲染（不出 `−0`）。 */
function LineCounts({ counts }: { counts: GitLineCounts | undefined }) {
  const parts = lineCountParts(counts);
  return (
    <>
      {parts.map((part, i) => (
        <span key={part.text} className={part.tone}>
          {i > 0 ? " " : ""}
          {part.text}
        </span>
      ))}
    </>
  );
}

/** 右侧栏 Git 面板：变更分组 + diff 预览 + 提交框 + 最近提交 + 分支底栏。 */
export function GitPanel({ cwd, active }: Props) {
  const t = useT();
  // 每个 GitPanel 实例自己的仓库状态：分栏后两栏可以各看一个仓库，互不跟随。
  const {
    repos,
    repo: repoRoot,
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
  } = useGitRepo(cwd, active);
  const repoLabel = useMemo(() => repoLabels(repos), [repos]);
  const readFile = useSidebarStore((s) => s.readFile);

  const [mode, setMode] = useState<Mode>("changes");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  /**
   * 正在提交。
   *
   * 与 `busy`（有任何 Git 动作在跑）分开：拉取、暂存、切分支也会把 `busy` 置真，
   * 拿它当提交按钮的文案依据时，点一下拉取那颗同步图标，提交按钮就变成「提交中…」
   * ——用户在提交框里根本没提交任何东西。`busy` 继续负责禁用（一次只跑一个动作），
   * 文案只认这一颗。
   */
  const [committing, setCommitting] = useState(false);
  /**
   * 正在向远端 fetch（刷新按钮点下去的那一段）。
   *
   * 单独一颗状态而不是复用 `gitLoading`：fetch 走的是网络，可能几秒，而 `gitLoading`
   * 是「本地状态接口在跑」，几十毫秒就回来了。拿后者当文案依据的话，网络慢的时候
   * 按钮看起来毫无反应；拿它当禁用依据又会把本地刷新也一起挡住。
   */
  const [fetching, setFetching] = useState(false);
  const [selected, setSelected] = useState<{ path: string; staged: boolean } | null>(null);
  const [diff, setDiff] = useState<DiffViewState | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState("");
  /**
   * diff 里的长行是否按面板宽度折行（默认折行）。
   *
   * 右侧栏宽度是拖出来的，窄栏里横向滚动条基本没法用（与文件源码预览同一条理由）；
   * 但 diff 逐行标了行号，看大段改动时也有人更想要「一行就是一行」，所以给个开关。
   * 状态放在面板这一层而不是 DiffView 里面：关掉再打开文件时不该自己弹回去。
   */
  const [wrap, setWrap] = useState(true);
  /** 连续点不同文件时，只允许最后一次请求发布结果。 */
  const diffSeq = useRef(0);
  /**
   * 列表（变更 / 历史）的滚动容器，以及「进详情之前停在哪」。
   *
   * 详情（diff 预览 / 提交详情）与列表是**互斥渲染**的两棵子树：一点开某条，
   * 列表那一整块就卸载了，`scrollTop` 随节点一起没掉；返回时是新节点，从 0 开始。
   * 于是「滚到第 30 条提交 → 看一眼 → 返回」会回到顶部，用户得重新找回去
   * （变更页同理：翻到下面点一个文件，回来看不到刚才那一屏）。
   *
   * 所以在**点开的那一刻**记下容器当前的 `scrollTop`（那一刻它还在），
   * 列表挂回来时用 layout effect 原样写回——在绘制前写，不会闪一下顶部再跳回去。
   */
  const listRef = useRef<HTMLDivElement | null>(null);
  const savedScroll = useRef(0);
  /**
   * 列表下一次重新挂载时要落到哪（`null` = 不管）。
   *
   * 一个 ref 同时表达「从详情返回，回到原处」（写回 `savedScroll`）与
   * 「换页签 / 换仓库，回到顶部」（写 0）——两者都是「等这一棵子树挂回来，再落位」，
   * 分开写两个标记的话，很容易只清了恢复标记、忘了位置还留在复用的 DOM 上。
   */
  const pendingScroll = useRef<number | null>(null);

  useEffect(() => {
    diffSeq.current += 1;
    setMode("changes");
    setMessage("");
    setSelected(null);
    setDiff(null);
    setDiffError("");
    setDiffLoading(false);
    // 换了工作区 / 仓库，上一处列表的位置没有意义。
    savedScroll.current = 0;
    pendingScroll.current = null;
  }, [cwd]);

  // 历史按需加载；切到历史页签才请求，避免每次开侧栏都跑一条 git log。
  //
  // 守卫用 `logLoaded` 而不是 `log.length === 0`：空仓库（一次提交都没有）请求
  // 回来也是空数组，拿长度当「还没加载」会让这个 effect 依赖自己写回的结果，
  // 于是永远满足条件、无限重复请求 `/api/git/log`。
  useEffect(() => {
    if (active && mode === "history" && !logLoaded && !logLoading && !logError) void loadLog();
  }, [active, mode, logLoaded, logLoading, logError, loadLog]);

  // 可见时不再自己轮询：让后端盯住这个仓库，变了就推 `git.changed`
  // （系统通道的 git.watch，见 useAppStore.acquireGitWatch）。切走标签就释放，
  // 否则关掉的侧栏也会一直让 NAS 上每几秒跑一次 git status。
  // 用**可重入**的 acquire：分栏时两栏可能各有一个 Git 面板，一边切走不能把
  // 另一边还在看的订阅一起退掉。
  const watchCwd = repoRoot || cwd;
  useEffect(() => {
    if (!active || !watchCwd) return;
    return acquireGitWatch(watchCwd);
  }, [active, watchCwd]);

  // 推送只在「变了」时来：重新可见时要先把停用期间的变化补齐，不然面板停在旧数据上。
  useEffect(() => {
    if (!active) return;
    void refreshGit();
    // loadLog 只补历史那一页；没打开过历史就不必为它跑一条 git log。
    if (mode === "history") void loadLog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const groups = useMemo(() => groupChanges(git?.entries ?? []), [git?.entries]);
  const stagedCount = groups.staged.length;
  const totalCount = useMemo(() => {
    const paths = new Set<string>();
    for (const row of [...groups.conflicts, ...groups.staged, ...groups.unstaged]) paths.add(row.entry.path);
    return paths.size;
  }, [groups]);

  /** 历史页「查看分支」的选项：本地 + 远程。老后端只给 names 时按本地分支兜底。 */
  const historyBranches = useMemo<GitBranchRef[]>(
    () =>
      branches?.refs?.length
        ? branches.refs
        : (branches?.names ?? []).map((name) => ({ ref: `refs/heads/${name}`, name })),
    [branches],
  );
  /** 判断 `%D` 里的一个名字是远程分支还是本地分支（不能按有没有斜杠猜）。 */
  const remoteNames = useMemo(
    () => new Set(historyBranches.filter((item) => item.remote).map((item) => item.name)),
    [historyBranches],
  );

  /** 进详情之前记下列表停在哪（容器此刻还在，读到的就是真实值）。 */
  const rememberListScroll = () => {
    savedScroll.current = listRef.current?.scrollTop ?? 0;
    pendingScroll.current = savedScroll.current;
  };

  /**
   * 换页签 / 换仓库：列表 DOM 是**复用的同一个滚动容器**（`listRef` 那一层没有换 key），
   * 所以只清「恢复」意图不够——位置会原样留在节点上，变更页滚到 500、点「历史」，
   * 新的一屏也从 500 开始（列表短的时候直接是空的）。这里显式落回顶部。
   */
  const resetListScroll = () => {
    savedScroll.current = 0;
    pendingScroll.current = 0;
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const openChange = async (row: ChangeRow, staged: boolean) => {
    const seq = diffSeq.current + 1;
    diffSeq.current = seq;
    rememberListScroll();
    setSelected({ path: row.entry.path, staged });
    setDiff(null);
    setDiffError("");
    setDiffLoading(true);
    try {
      let text = await loadDiff(row.entry.path, staged);
      if (!text && !staged && row.entry.xy === "??") {
        // 未跟踪文件的相对路径是相对**仓库根**的（嵌套仓库时与工作区根不同）。
        const file = await readFile(row.entry.path, { cwd: repoRoot || cwd });
        text = asAddedDiff(file.content);
      }
      if (diffSeq.current !== seq) return;
      setDiff({
        kind: "change",
        title: row.entry.path,
        subtitle: staged ? t("已暂存", "Staged") : t("工作区", "Working tree"),
        text,
      });
    } catch (reason) {
      if (diffSeq.current !== seq) return;
      setDiffError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (diffSeq.current === seq) setDiffLoading(false);
    }
  };

  const openCommit = async (entry: GitLogEntry) => {
    const seq = diffSeq.current + 1;
    diffSeq.current = seq;
    rememberListScroll();
    setDiff(null);
    setDiffError("");
    setDiffLoading(true);
    try {
      const commit = await showCommit(entry.hash);
      if (diffSeq.current !== seq) return;
      setDiff({ kind: "commit", commit });
    } catch (reason) {
      if (diffSeq.current !== seq) return;
      setDiffError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (diffSeq.current === seq) setDiffLoading(false);
    }
  };

  const run = async (fn: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(true);
    const ok = await fn();
    setBusy(false);
    if (ok) {
      setDiff(null);
      setSelected(null);
    }
  };

  const askDiscard = async (row: ChangeRow) => {
    if (row.entry.xy === "??") return;
    const ok = await askConfirm({
      title: t("丢弃工作区改动", "Discard changes"),
      message: t(`「${row.entry.path}」的未暂存改动会被丢弃，此操作不可撤销。`, `Unstaged changes in "${row.entry.path}" will be discarded. This cannot be undone.`),
      danger: true,
      confirmText: t("丢弃", "Discard"),
    });
    if (ok) void run(() => discard(row.entry.path));
  };

  const askCheckout = async (branch: string) => {
    if (!branch || branch === git?.branch) return;
    const ok = await askConfirm({
      title: t("切换分支", "Switch branch"),
      message: t(`切换到「${branch}」？工作区未提交的改动会跟着带过去。`, `Switch to "${branch}"? Uncommitted changes come along.`),
      confirmText: t("切换", "Switch"),
    });
    if (ok) void run(() => checkout(branch));
  };

  // 只拉不推：推送是对外动作，交给用户自己在终端里做（见 AGENTS 的 Git 约定）。
  // 拉取不再二次确认：它就是右上角那颗拉取图标（向下箭头落进托盘）的本意，失败时
  // 面板顶部的错误条会给原因（ff 冲突、网络、没配上游），成功则安静刷新，不弹任何提示。
  const pullRemote = () => {
    if (!git?.upstream || git.detached || busy) return;
    void run(() => pull());
  };

  /**
   * 右上角刷新：先 fetch 再重读状态（`fetchAndRefresh`）。
   *
   * 为什么不只是「重读状态」：`branch.ab` 比的是本地保存的上游引用，那个引用只在
   * fetch / pull 时更新。纯本地重读的话，别人往远端推了东西，`behind` 永远显示 0，
   * 「刷新」这颗按钮就刷不出用户想看的那个数。
   *
   * 没有上游 / 分离 HEAD 时退回纯本地刷新：fetch 在这种仓库上要么没得取，
   * 要么会因为「没有跟踪分支」直接报错，那颗按钮就成了一个只会弹红条的入口。
   */
  const refreshAll = async () => {
    // 与暂存 / 提交 / 拉取互斥：fetch 和 pull 同时跑会抢 ref 锁，谁先谁后都可能失败。
    if (fetching || busy) return;
    const canFetch = Boolean(git?.upstream) && !git?.detached && repo;
    if (!canFetch) {
      await refreshGit();
      if (mode === "history") void loadLog();
      return;
    }
    setFetching(true);
    try {
      await fetchAndRefresh();
    } finally {
      setFetching(false);
    }
    // 拉到的提交必须出现在「历史」里（与 pull 后刷新同一条理由）。
    if (mode === "history") void loadLog();
  };

  const submit = async () => {
    const text = message.trim();
    if (!text || stagedCount === 0 || groups.conflicts.length > 0 || busy) return;
    setBusy(true);
    setCommitting(true);
    try {
      const ok = await commit(text);
      if (ok) setMessage("");
    } finally {
      setCommitting(false);
      setBusy(false);
    }
  };

  const backFromDiff = () => {
    diffSeq.current += 1;
    setDiff(null);
    setDiffError("");
    setSelected(null);
  };

  // 列表重新挂回来时落位（回原处 / 回顶部，看 `pendingScroll` 是哪一种）。layout
  // 阶段写：绘制前完成，不会先闪一帧顶部再跳下去。落完即清，之后用户自己滚。
  const listVisible = !diff && !diffLoading && !diffError;
  useLayoutEffect(() => {
    if (!listVisible || pendingScroll.current === null) return;
    const el = listRef.current;
    if (el) el.scrollTop = pendingScroll.current;
    pendingScroll.current = null;
  }, [listVisible]);

  const repo = git?.is_repo === true;

  return (
    // 底部安全区：右侧栏当全屏抽屉时面板底边就是屏幕底边（最下面是分支胶囊
    // 那一行、或专注 diff / 提交详情时的补丁末行），不留白会被 iPhone 的
    // Home Indicator 压住。留白放在整列上（不是逐个分支加），变更 / 历史 / diff /
    // 提交详情四条渲染路径一次覆盖。
    // **值走 `--ccweb-safe-bottom` 而不是直接读 `env()`**：平板以上这一栏的底边
    // 不再等于屏幕底边，`RightSidebar` 会把 inset 清零（那块留白在那时只是空地）。
    <div className="flex h-full min-h-0 flex-col pb-[calc(var(--ccweb-safe-bottom)+8px)]">
      {/* 工作区里并排放着好几个仓库时给一排切换 chip；只有一个仓库就不用占这行。
          嵌套仓库（子模块 / 独立检出）跟在它所属的仓库后面，用 `└` 标出层级：
          它们各自是独立仓库，但只显示名字时看起来像并排的兄弟目录。
          **不要挂 `.dsh-scroll`**：那一档带的是纵向容器的 `overscroll-behavior: contain`，
          挂在只开 `overflow-x` 的行上会让滚轮停在 chip 上就滚不动下面的变更列表。
          横向那一半用 `overscroll-x-contain`，滚动条走 `.thin-scroll`（同一套 8px
          占位滚动条，但不带 `contain`）。 */}
      {repos.length > 1 && (
        <div className="thin-scroll flex shrink-0 items-center gap-1 overflow-x-auto overscroll-x-contain border-b border-line px-2 py-1.5">
          {repos.map((r) => (
            <button
              key={r.root}
              type="button"
              aria-pressed={r.root === repoRoot}
              onClick={() => {
                diffSeq.current += 1;
                // 换仓库 = 换一份列表，旧位置没有意义。
                resetListScroll();
                setDiff(null);
                setSelected(null);
                setMode("changes");
                void selectRepo(r.root);
              }}
              title={r.path ? `${r.path}${r.nested ? t("（嵌套仓库）", " (nested repo)") : ""}` : t("工作区根", "Workspace root")}
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] pointer-coarse:px-2.5 pointer-coarse:py-1 pointer-coarse:text-[12px] ${
                r.root === repoRoot ? "bg-panel-strong font-medium text-ink" : "text-muted hover:bg-black/[0.03] hover:text-ink"
              }`}
            >
              {r.nested ? <span className="mr-0.5 text-faint">└</span> : null}
              {repoLabel.get(r.root) ?? r.name}
            </button>
          ))}
        </div>
      )}

      <div className="flex h-[42px] shrink-0 items-center gap-1 border-b border-line px-2 pointer-coarse:h-[48px]">
        <button
          type="button"
          onClick={() => {
            diffSeq.current += 1;
            // 换页签是「换一份列表」，不该把上一页的位置搬到这一页。
            resetListScroll();
            setMode("changes");
            setDiff(null);
          }}
          aria-pressed={mode === "changes" && diff?.kind !== "commit"}
          className={`rounded-md px-2 py-1 text-[11.5px] pointer-coarse:px-2.5 pointer-coarse:py-1.5 pointer-coarse:text-[12.5px] ${
            mode === "changes" && diff?.kind !== "commit" ? "bg-panel-strong font-medium text-ink" : "text-muted hover:text-ink"
          }`}
        >
          {t("变更", "Changes")}
          {totalCount > 0 && (
            <span className="ml-1 rounded-full bg-brand/12 px-1.5 text-[10px] text-brand">{totalCount}</span>
          )}
        </button>
        <button
          type="button"
          onClick={() => {
            diffSeq.current += 1;
            resetListScroll();
            setMode("history");
            setDiff(null);
          }}
          aria-pressed={mode === "history"}
          className={`rounded-md px-2 py-1 text-[11.5px] pointer-coarse:px-2.5 pointer-coarse:py-1.5 pointer-coarse:text-[12.5px] ${
            mode === "history" ? "bg-panel-strong font-medium text-ink" : "text-muted hover:text-ink"
          }`}
        >
          {t("历史", "History")}
        </button>
        <button
          type="button"
          onClick={pullRemote}
          disabled={busy || !git?.upstream || git?.detached || groups.conflicts.length > 0}
          className="ml-auto rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-35 pointer-coarse:p-2"
          aria-label={t("拉取", "Pull")}
          aria-busy={busy || undefined}
          title={!git?.upstream ? t("没有上游分支，无法拉取", "No upstream branch to pull") : t("拉取", "Pull")}
        >
          <IconGitPull size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
        </button>
        <button
          type="button"
          onClick={() => void refreshAll()}
          disabled={fetching || busy}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-50 pointer-coarse:p-2"
          aria-label={t("刷新 Git 状态", "Refresh git status")}
          aria-busy={fetching || undefined}
          title={
            fetching
              ? t("正在从远端获取…", "Fetching from remote…")
              : git?.upstream && !git?.detached
                ? t("刷新（同时从远端获取）", "Refresh (also fetches from remote)")
                : t("刷新", "Refresh")
          }
        >
          <IconRetry
            size={14}
            className={`pointer-coarse:h-4 pointer-coarse:w-4 ${gitLoading || fetching ? "opacity-50" : ""}`}
          />
        </button>
      </div>

      {(gitError || actionError) && (
        <GitErrorBar
          message={gitError || actionError}
          issue={gitError ? gitIssue : actionIssue}
          // `gitError` 是「状态接口失败」，下一次刷新就会自己重试，摆关闭键只会在
          // 面板明明不可用的时候让红条消失得像是好了；动作错误才能关。
          onDismiss={gitError ? undefined : clearActionError}
        />
      )}

      {diff || diffLoading || diffError ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {diffLoading && <p className="px-3 py-3 text-[11.5px] text-faint">{t("读取差异…", "Loading diff…")}</p>}
          {diffError && (
            <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
              {diffError}
            </div>
          )}
          {diff && !diffLoading && (
            diff.kind === "commit" ? (
              <CommitView
                // 换一条提交就重开：页签回到「提交详情」，折叠状态也跟着复位。
                key={diff.commit.hash_full || diff.commit.hash}
                commit={diff.commit}
                busy={busy}
                wrap={wrap}
                onToggleWrap={() => setWrap((v) => !v)}
                onBack={backFromDiff}
              />
            ) : (
              <DiffView
                title={diff.title}
                subtitle={diff.subtitle}
                text={diff.text}
                busy={busy}
                wrap={wrap}
                onToggleWrap={() => setWrap((v) => !v)}
                onBack={backFromDiff}
              />
            )
          )}
          {!diff && !diffLoading && diffError && (
            <button
              type="button"
              onClick={backFromDiff}
              className="mx-3 mt-2 self-start rounded-md border border-line-strong px-2 py-1 text-[11px] text-ink hover:bg-panel-strong"
            >
              {t("返回", "Back")}
            </button>
          )}
        </div>
      ) : (
        <>
          {mode === "changes" && repo && (
            <div className="shrink-0 border-b border-line p-2">
              <textarea
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void submit();
                  }
                }}
                rows={3}
                placeholder={t("提交信息（Ctrl/⌘ + Enter 提交）", "Commit message (Ctrl/⌘ + Enter)")}
                className="w-full resize-y rounded-lg border border-line-strong bg-canvas px-2 py-1.5 font-mono text-[11.5px] leading-relaxed text-ink outline-none placeholder:text-faint focus:border-brand/60 pointer-coarse:px-2.5 pointer-coarse:py-2 pointer-coarse:text-[12.5px]"
              />
              <div className="mt-1.5 flex items-center gap-2">
                <span className="min-w-0 truncate text-[10px] text-faint">
                  {groups.conflicts.length > 0
                    ? t("先解决合并冲突", "Resolve conflicts first")
                    : stagedCount > 0
                      ? t(`${stagedCount} 个文件已暂存`, `${stagedCount} staged`)
                      : t("暂存文件后才能提交", "Stage files to commit")}
                </span>
                <button
                  type="button"
                  onClick={() => void submit()}
                  disabled={busy || !message.trim() || stagedCount === 0 || groups.conflicts.length > 0}
                  className="ml-auto shrink-0 rounded-lg bg-ink px-3 py-1.5 text-[11.5px] font-medium text-canvas hover:opacity-90 disabled:opacity-35 pointer-coarse:px-3.5 pointer-coarse:py-2 pointer-coarse:text-[12.5px]"
                >
                  {committing ? t("提交中…", "Committing…") : t("提交", "Commit")}
                </button>
              </div>
            </div>
          )}

          {/* 历史页的分支过滤：只看某一条分支的历史，与底栏「切换分支」是两件事
              （那个会 checkout，这个只换视图）。放在列表上方、只在历史页出现。 */}
          {repo && mode === "history" && (
            <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2 py-1.5">
              <IconGitBranch size={12} className="shrink-0 text-muted" />
              <span className="min-w-0 max-w-[13rem]">
                <Select
                  variant="ghost"
                  className="max-w-full text-[11.5px] text-ink"
                  ariaLabel={t("查看分支历史", "Branch to view")}
                  value={logBranch}
                  onChange={setLogBranch}
                  options={[
                    { value: "", label: t("所有分支", "All branches") },
                    ...historyBranches.map((item) => ({ value: item.ref, label: item.name })),
                  ]}
                />
              </span>
            </div>
          )}

          <div ref={listRef} className="dsh-scroll min-h-0 flex-1 overflow-y-auto">
            {!git && gitLoading && <p className="px-3 py-3 text-[11.5px] text-faint">{t("读取 Git 状态…", "Loading git status…")}</p>}
            {git && !repo && (
              <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-panel-strong text-muted">
                  <IconGitBranch size={20} />
                </span>
                <p className="text-[12.5px] font-medium text-ink">{t("不是 Git 仓库", "Not a Git repository")}</p>
                <p className="text-[11px] leading-relaxed text-muted">
                  {t("在终端里执行 git init 后，点右上角刷新。", "Run git init in the terminal, then refresh.")}
                </p>
              </div>
            )}
            {repo && mode === "changes" && (
              <>
                {totalCount === 0 && (
                  <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
                    <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-panel-strong text-ok">
                      <IconGitCommit size={20} />
                    </span>
                    <p className="text-[11px] text-muted">{t("没有未提交的改动。", "No uncommitted changes.")}</p>
                  </div>
                )}
                {groups.conflicts.length > 0 && (
                  <ChangeGroup
                    title={t("合并冲突", "Merge")}
                    rows={groups.conflicts}
                    side="conflict"
                    busy={busy}
                    active={selected}
                    onOpen={(row) => void openChange(row, false)}
                  />
                )}
                {groups.staged.length > 0 && (
                  <ChangeGroup
                    title={t("已暂存", "Staged")}
                    rows={groups.staged}
                    side="staged"
                    busy={busy}
                    active={selected}
                    onOpen={(row) => void openChange(row, true)}
                    onStageAll={undefined}
                    onUnstageAll={() => void run(() => unstage())}
                  />
                )}
                {groups.unstaged.length > 0 && (
                  <ChangeGroup
                    title={t("更改", "Changes")}
                    rows={groups.unstaged}
                    side="unstaged"
                    busy={busy}
                    active={selected}
                    onOpen={(row) => void openChange(row, false)}
                    onStage={(path) => void run(() => stage(path))}
                    onDiscard={askDiscard}
                    onStageAll={groups.conflicts.length === 0 ? () => void run(() => stage()) : undefined}
                  />
                )}
                {git?.truncated && (
                  <p className="px-3 py-2 text-[10.5px] text-warn">{t("改动过多，仅显示前 2000 条。", "Too many changes; showing first 2000.")}</p>
                )}
              </>
            )}
            {repo && mode === "history" && (
              <HistoryList
                entries={log}
                loading={logLoading}
                hasMore={logHasMore}
                error={logError}
                remotes={remoteNames}
                onLoadMore={() => void loadMoreLog()}
                onOpen={(entry) => void openCommit(entry)}
              />
            )}
          </div>
        </>
      )}

      {repo && !diff && (
        <div className="shrink-0 border-t border-line px-2 py-1.5 pointer-coarse:py-2">
          <div className="flex items-center gap-1.5">
            <IconGitBranch size={13} className="shrink-0 text-muted pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
            {/* 分支胶囊按内容收窄：整行拉满会把下面一行挤成两截，也点不出「这是个下拉」。
                触屏上整行大一档（字号 11.5 → 13、上下内边距 4 → 6）：这一行在手机上
                是切分支的唯一入口，11.5px 配 4px 内边距点不准也看不清。 */}
            <span className="min-w-0 max-w-[10rem]">
              <Select
                variant="ghost"
                className="max-w-full text-[11.5px] text-ink pointer-coarse:py-1.5 pointer-coarse:text-[13px]"
                ariaLabel={t("切换分支", "Switch branch")}
                value={git?.branch ?? ""}
                disabled={busy || !branches || branches.names.length === 0}
                placeholder={git?.detached ? t("分离 HEAD", "detached HEAD") : t("选择分支", "Select branch")}
                onChange={(next) => void askCheckout(next)}
                options={(branches?.names ?? (git?.branch ? [git.branch] : [])).map((name) => ({ value: name, label: name }))}
              />
            </span>
            {/*
              有上游才显示这两个数：没有上游时 ahead/behind 恒为 0，摆一个 `↑0 ↓0`
              会让人以为「与远端齐平」，而真相是「根本没有远端可比」。
              为 0 的一侧照样显示（`↓0` 是有信息量的：它说明 fetch 过了、确实没落后）；
              这一条与「增删行数为 0 的一侧不显示」不冲突，那是同一侧的两种状态。
            */}
            {git?.upstream && !git?.detached && (
              <span
                className="ml-auto shrink-0 font-mono text-[10px] text-faint pointer-coarse:text-[11.5px]"
                title={t(`相对 ${git.upstream}`, `Relative to ${git.upstream}`)}
              >
                <span className={git.ahead ? "text-ink-2" : undefined}>↑{git.ahead ?? 0}</span>{" "}
                <span className={git.behind ? "text-warn" : undefined}>↓{git.behind ?? 0}</span>
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

interface GroupProps {
  title: string;
  rows: ChangeRow[];
  side: "conflict" | "staged" | "unstaged";
  busy: boolean;
  active: { path: string; staged: boolean } | null;
  onOpen: (row: ChangeRow) => void;
  onStage?: (path: string) => void;
  onUnstage?: (path: string) => void;
  onDiscard?: (row: ChangeRow) => void;
  onStageAll?: () => void;
  onUnstageAll?: () => void;
}

function ChangeGroup({ title, rows, side, busy, active, onOpen, onStage, onUnstage, onDiscard, onStageAll, onUnstageAll }: GroupProps) {
  const t = useT();
  const [open, setOpen] = useState(true);
  const additions = rows.reduce((n, row) => n + (side === "staged" ? row.entry.staged?.additions ?? 0 : row.entry.unstaged?.additions ?? 0), 0);
  const deletions = rows.reduce((n, row) => n + (side === "staged" ? row.entry.staged?.deletions ?? 0 : row.entry.unstaged?.deletions ?? 0), 0);

  return (
    <section className="border-b border-line/70">
      <div className="sticky top-0 z-10 flex items-center gap-1 bg-canvas/95 px-2 py-1.5 backdrop-blur pointer-coarse:py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          aria-expanded={open}
        >
          <span className="min-w-0 truncate text-[11px] font-semibold uppercase tracking-wide text-muted pointer-coarse:text-[12px]">{title}</span>
          <span className="shrink-0 rounded-full bg-panel-strong px-1.5 text-[10px] text-muted pointer-coarse:text-[11px]">{rows.length}</span>
          {side !== "conflict" && (additions > 0 || deletions > 0) && (
            <span className="shrink-0 font-mono text-[9.5px]">
              <LineCounts counts={{ additions, deletions }} />
            </span>
          )}
        </button>
        {side === "staged" && onUnstageAll && (
          <button
            type="button"
            disabled={busy}
            onClick={onUnstageAll}
            className="rounded p-1 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-40 pointer-coarse:p-1.5"
            aria-label={t("全部取消暂存", "Unstage all")}
            title={t("全部取消暂存", "Unstage all")}
          >
            <IconMinus size={13} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
          </button>
        )}
        {side === "unstaged" && onStageAll && (
          <button
            type="button"
            disabled={busy}
            onClick={onStageAll}
            className="rounded p-1 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-40 pointer-coarse:p-1.5"
            aria-label={t("全部暂存", "Stage all")}
            title={t("全部暂存", "Stage all")}
          >
            <IconPlus size={13} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
          </button>
        )}
      </div>
      {open && (
        <div className="pb-1">
          {rows.map((row) => {
            const counts = side === "staged" ? row.entry.staged : row.entry.unstaged;
            const isActive = active?.path === row.entry.path && active?.staged === (side === "staged");
            const dir = row.entry.path.includes("/") ? row.entry.path.slice(0, row.entry.path.lastIndexOf("/") + 1) : "";
            const name = dir ? row.entry.path.slice(dir.length) : row.entry.path;
            return (
              <div
                key={`${side}:${row.entry.path}`}
                className={`group flex items-center gap-1 px-1 ${isActive ? "bg-brand/[0.07]" : ""}`}
              >
                <button
                  type="button"
                  onClick={() => onOpen(row)}
                  title={row.entry.path}
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-[3px] text-left hover:bg-black/[0.035] pointer-coarse:py-2"
                >
                  <FileIcon name={name} size={13} className="shrink-0 pointer-coarse:h-[16px] pointer-coarse:w-[16px]" />
                  <span
                    className={`inline-flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-[4px] border border-line-strong bg-panel font-mono text-[10px] font-semibold pointer-coarse:h-5 pointer-coarse:w-5 ${TONE_TEXT[row.status.tone]}`}
                    aria-hidden="true"
                  >
                    {row.status.letter}
                  </span>
                  <span className="min-w-0 truncate text-[11.5px] text-ink-2 pointer-coarse:text-[12.5px]">
                    {dir && <span className="text-faint">{dir}</span>}
                    <span className="text-ink">{name}</span>
                  </span>
                  {counts && (
                    <span className="ml-auto shrink-0 font-mono text-[9.5px]">
                      <LineCounts counts={counts} />
                    </span>
                  )}
                </button>
                <div className="flex shrink-0 items-center opacity-100 transition md-hover:opacity-0 md-hover:group-hover:opacity-100 md-hover:group-has-focus-visible:opacity-100">
                  {side === "staged" && onUnstage && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onUnstage(row.entry.path)}
                      className="rounded p-1 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-40 pointer-coarse:p-1.5"
                      aria-label={`${t("取消暂存", "Unstage")} ${row.entry.path}`}
                      title={t("取消暂存", "Unstage")}
                    >
                      <IconMinus size={12} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
                    </button>
                  )}
                  {side === "unstaged" && onStage && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onStage(row.entry.path)}
                      className="rounded p-1 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-40 pointer-coarse:p-1.5"
                      aria-label={`${t("暂存", "Stage")} ${row.entry.path}`}
                      title={t("暂存", "Stage")}
                    >
                      <IconPlus size={12} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
                    </button>
                  )}
                  {side === "unstaged" && onDiscard && row.entry.xy !== "??" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onDiscard(row)}
                      className="rounded p-1 text-muted hover:bg-danger/10 hover:text-danger disabled:opacity-40 pointer-coarse:p-1.5"
                      aria-label={`${t("丢弃改动", "Discard changes")} ${row.entry.path}`}
                      title={t("丢弃改动", "Discard changes")}
                    >
                      <IconTrash size={12} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/**
 * 历史行的最小高度（像素）与泳道几何。
 *
 * 泳道的纵向坐标是「这一行的 0 / 0.5 / 1」，所以**每行的 SVG height 必须等于这一行
 * 按钮最终渲染出来的 height**。行高不是常量：ref 胶囊多到一行装不下时会折行，
 * 行就跟着长高。两件事靠同一个机制保证——
 *
 * 1. 行按钮的高度由**内容**决定（`minHeight` 只兜底一个下限）；
 * 2. SVG **绝对定位**、按 `ResizeObserver` 实测出来的行高画。
 *
 * 第 2 条是关键：SVG 若留在 flex 流里，它的 height 会反过来撑高行，实测值又变、
 * 又撑高……量出来永远对不上（表现为线接不上或越滚越高）。绝对定位把它从布局里摘出去，
 * 循环就断了。`layoutGraph` 只输出泳道与线段、不碰高度，前缀稳定性不受影响。
 */
const HISTORY_ROW_HEIGHT = 36;
/** 一列最多画多少条泳道：再多的分支挤在一起已经不可读，宁可让列宽收住。 */
const HISTORY_MAX_LANES = 10;

/**
 * 泳道配色（`styles.css` 的 `--c-lane-0..4`）。
 *
 * 必须是字面量类名组成的数组：Tailwind 只扫描源码里的完整 token，拼出来的
 * `stroke-lane-${n}` 一个都生成不出来，界面上就是一张灰线。
 */
const LANE_STROKE = ["stroke-lane-0", "stroke-lane-1", "stroke-lane-2", "stroke-lane-3", "stroke-lane-4"] as const;
const LANE_FILL = ["fill-lane-0", "fill-lane-1", "fill-lane-2", "fill-lane-3", "fill-lane-4"] as const;

const laneTone = (colorIndex: number) => ((colorIndex % LANE_COLORS) + LANE_COLORS) % LANE_COLORS;

/**
 * ref 胶囊：一律主题色，名字**永远完整**。
 *
 * 三件事都不能改回去：
 * - **不参与收缩**（`shrink-0`）。以前它和标题都是默认的 `flex-shrink:1`，标题一长，
 *   空间就从两边按比例同时收——`master` 被压成 `mas…`。现在收缩全部交给标题
 *   （行里那个 `flex-1` + `truncate`），胶囊一个字母都不让。
 * - **放不下就折行，不截断**（`whitespace-nowrap` + 外层 `flex-wrap`）：整行占满之前
 *   每颗都完整；真的挤到下一行，行高跟着长（见 `HISTORY_ROW_HEIGHT` 那段说明）。
 *   唯一的例外是**单个名字比整行还宽**（`origin/…-2026` 这种几十字符的分支）：
 *   `max-w-full` 把它收到行宽、内部 `truncate` 兜底，否则整行横向溢出、把滚动条挤出来。
 *   那种名字的完整写法在悬停预览卡里。
 * - **不分档配色**：本地 / 远程 / 标签 / 当前分支全用主题色，当前那颗靠前面的对勾
 *   区分。灰阶四档在浅色下几乎看不出边界，还像是四种不同的语义。
 *
 * `wide` 只给悬停卡片用：卡片把宽度上限放到 `100vw`，行里被 `max-w-full` 收掉的
 * 那颗超长名字到这里才真的完整。卡片自身的 left/width 已按视口算过，不会溢出去。
 */
function RefBadge({ pill, wide = false }: { pill: RefPill; wide?: boolean }) {
  return (
    <span
      className={`flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full bg-brand/12 px-1.5 text-[9.5px] leading-[14px] text-brand pointer-coarse:px-2 pointer-coarse:text-[11px] pointer-coarse:leading-[17px] ${
        wide ? "max-w-[100vw]" : "max-w-full"
      }`}
    >
      {pill.current && <IconCheck size={9} className="shrink-0 pointer-coarse:h-3 pointer-coarse:w-3" />}
      <span className="min-w-0 truncate">{pill.name}</span>
    </span>
  );
}

interface HistoryListProps {
  entries: GitLogEntry[];
  loading: boolean;
  hasMore: boolean;
  error: string;
  /** 远程分支名字集合：判 `%D` 里的名字是远程还是本地（不能按斜杠猜）。 */
  remotes: ReadonlySet<string>;
  onLoadMore: () => void;
  onOpen: (entry: GitLogEntry) => void;
}

/** 悬浮预览卡的宽度与高度估算（高度只用来决定会不会溢出视口，内容多了在卡内滚动）。 */
const PREVIEW_WIDTH = 300;
const PREVIEW_HEIGHT = 150;
/** 悬停多久才弹卡片：划过列表时不该一路闪卡片（与左侧栏的概览同一个节奏）。 */
const PREVIEW_DELAY_MS = 220;

/**
 * 历史行的悬浮预览：一次提交的身份信息。
 *
 * 为什么不用原生 `title`：它会弹在鼠标正下方、压住下面几条提交，字数也被浏览器
 * 截成一行多；而这里要同时显示**完整的分支名**（行上两颗以上时只能截断）、
 * 完整 hash、作者与精确时间。所以做成一张贴在行侧边的小卡片。
 *
 * 定位走 `lib/previewPlacement.placePreview`（优先放右边、放不下翻到左边）：
 * 列表一行挨一行，往下弹等于盖住下一条提交。
 */
function CommitHoverPreview({ anchor, entry, pills }: { anchor: HTMLElement; entry: GitLogEntry; pills: RefPill[] }) {
  const t = useT();
  const [pos, setPos] = useState<PreviewPlacement | null>(null);

  // 面板宽度变了要重新算落点（右侧栏可拖动）；**滚轮不跟随**：列表一滚就直接收卡片
  // （见 `HistoryList` 里那条 scroll 监听），与左侧栏概览的口径一致——滚到别的行上时
  // 卡片还停在原地，比没有卡片更让人困惑。
  useLayoutEffect(() => {
    const update = () => {
      setPos(
        placePreview(anchor.getBoundingClientRect(), PREVIEW_WIDTH, PREVIEW_HEIGHT, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      );
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchor]);

  if (!pos) return null;
  return createPortal(
    <div
      role="tooltip"
      {...{ [PORTAL_ATTR]: "" }}
      style={{ left: pos.left, top: pos.top, width: pos.width, maxHeight: pos.maxHeight }}
      className="thin-scroll pointer-events-none fixed z-[70] overflow-y-auto rounded-xl border border-line bg-canvas p-2.5 shadow-soft"
    >
      <p className="break-words text-[12px] font-medium leading-snug text-ink pointer-coarse:text-[13px]">
        {entry.subject || t("（无提交信息）", "(no subject)")}
      </p>
      {pills.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          {/* 卡片是行上截断的兜底：行里只有「单个名字比整行还宽」那一颗会被
              `max-w-full` 收掉，所以卡片的宽度上限要给得比行宽更宽——`100vw` 撑到
              视口（卡片自己已经按视口算过 left/width，不会溢出）。 */}
          {pills.map((pill) => (
            <RefBadge key={`${pill.kind}:${pill.name}`} pill={pill} wide />
          ))}
        </div>
      )}
      <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 text-[10.5px] text-faint pointer-coarse:text-[11.5px]">
        <span className="text-ink-2">{entry.author}</span>
        {/* 完整时间（含时区）：卡片存在的意义之一就是不看 `2026-12-06 11:5…` 猜是哪天。 */}
        <span className="font-mono text-[10px] pointer-coarse:text-[11px]">{entry.date}</span>
      </p>
      <p className="mt-1 break-all font-mono text-[10.5px] text-faint pointer-coarse:text-[11.5px]">{entry.hash_full || entry.hash}</p>
    </div>,
    document.body,
  );
}

interface HistoryRowProps {
  entry: GitLogEntry;
  row: GraphLayoutRow | undefined;
  tone: number;
  graphWidth: number;
  pills: RefPill[];
  /** 胶囊单独占一行（两颗以上）。 */
  stacked: boolean;
  onOpen: (entry: GitLogEntry) => void;
  onEnter: (event: ReactPointerEvent<HTMLButtonElement>, entry: GitLogEntry) => void;
  onLeave: () => void;
  onFocus: () => void;
}

/**
 * 一条提交行。**高度由内容决定**，SVG 按实测高度绝对定位画在左边。
 *
 * 为什么不能让 SVG 留在流里、用固定高度把行钉住：ref 胶囊一行装不下时要折行，
 * 一行 4 颗长标签在 300px 面板里会占两行，钉死高度就会把它们裁掉（那正是
 * 「标记要显示完整」要解决的）。所以反过来——内容占多高、行就多高，泳道图去适配它。
 *
 * `ResizeObserver` 量的是**外层按钮**的高度，SVG 绝对定位不参与那次测量，因此
 * 不会出现「SVG 高度撑高行高 → 实测变大 → 再撑高」的回环。
 */
function HistoryRow({ entry, row, tone, graphWidth, pills, stacked, onOpen, onEnter, onLeave, onFocus }: HistoryRowProps) {
  const t = useT();
  const ref = useRef<HTMLButtonElement | null>(null);
  const [height, setHeight] = useState(HISTORY_ROW_HEIGHT);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setHeight(node.getBoundingClientRect().height || HISTORY_ROW_HEIGHT);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <button
      ref={ref}
      type="button"
      onClick={() => onOpen(entry)}
      // 悬停预览替代原生 `title`：原生提示弹在鼠标正下方、会盖住下面几条提交，
      // 也装不下完整分支名与完整 hash。`aria-label` 给读屏与找不到卡片的场景兜底。
      aria-label={`${entry.hash} ${entry.subject || entry.hash}`}
      onPointerEnter={(e) => onEnter(e, entry)}
      onPointerLeave={onLeave}
      onFocus={onFocus}
      // `relative` 是 SVG 的定位基准；`minHeight` 只兜底一个下限（没有胶囊的行也
      // 不会比原来矮）；左侧 padding 让出泳道宽度。
      className="relative flex w-full items-center gap-1.5 py-1 pr-2.5 text-left hover:bg-black/[0.035] pointer-coarse:py-2"
      style={{ minHeight: HISTORY_ROW_HEIGHT, paddingLeft: graphWidth + 4 }}
    >
      <svg
        width={graphWidth}
        height={height}
        viewBox={`0 0 ${graphWidth} ${height}`}
        className="pointer-events-none absolute left-0 top-0"
        aria-hidden="true"
      >
        {row?.segments.map((segment, i) => (
          <path
            key={i}
            d={edgePath(segment, laneX, height)}
            fill="none"
            strokeWidth={1.5}
            className={LANE_STROKE[laneTone(segment.colorIndex)]}
          />
        ))}
        <circle cx={laneX(row?.lane ?? 0)} cy={height / 2} r={3} className={LANE_FILL[tone]} />
      </svg>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {stacked && (
          // **折行不截断**：一行放得下就一行（那是最常见的形态），放不下就换行、
          // 行高自己长。胶囊是 `shrink-0`，一个字母都不会被压掉。
          <span className="flex min-w-0 flex-wrap items-center gap-1">
            {pills.map((pill) => (
              <RefBadge key={`${pill.kind}:${pill.name}`} pill={pill} />
            ))}
          </span>
        )}
        <span className="flex min-w-0 items-center gap-1">
          {!stacked && pills.map((pill) => <RefBadge key={`${pill.kind}:${pill.name}`} pill={pill} />)}
          {/* `flex-1` 不能省：胶囊是 `shrink-0`，标题必须是那个唯一让位的元素，
              否则整行溢出面板、把右边的滚动条挤出去。 */}
          <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[15px] text-ink pointer-coarse:text-[12.5px] pointer-coarse:leading-[17px]">
            {entry.subject || t("（无提交信息）", "(no subject)")}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1 text-[9.5px] leading-[13px] text-faint pointer-coarse:text-[11px] pointer-coarse:leading-[15px]">
          <span className="shrink-0 font-mono">{entry.hash}</span>
          <span className="shrink-0">·</span>
          <span className="truncate">{entry.author}</span>
          <span className="shrink-0">·</span>
          <span className="shrink-0">{entry.date.slice(0, 16)}</span>
        </span>
      </span>
    </button>
  );
}

/**
 * 历史列表：提交图泳道 + ref 胶囊 + 翻页。
 *
 * 泳道在**整个已加载前缀**上重算（`layoutGraph` 保证前缀稳定）：只算新来的一页，
 * 穿过这一页的线会从半空中开始。翻页到底时 `IntersectionObserver` 自动追加，
 * 同时保留一颗「加载更多」——没有观察者（jsdom / 老 WebView）时它是唯一入口。
 *
 * **行高由内容决定、每行不一定一样**（见 `HistoryRow`）：只有一颗 ref 胶囊时它与标题
 * 同行（36px 起），两颗以上时胶囊单独占一行，标签再多就折行、行继续长高。泳道 SVG 按
 * 每行实测高度画，拐弯全在行内完成，行与行之间是纯竖直的线，高矮不同的盒子相邻也接得上。
 */
function HistoryList({ entries, loading, hasMore, error, remotes, onLoadMore, onOpen }: HistoryListProps) {
  const t = useT();
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const [hover, setHover] = useState<{ entry: GitLogEntry; anchor: HTMLElement } | null>(null);
  const rows = useMemo(
    () => layoutGraph(entries.map((entry) => ({ hashFull: entry.hash_full || entry.hash, parents: entry.parents ?? [] }))),
    [entries],
  );
  const lanes = Math.min(HISTORY_MAX_LANES, Math.max(1, ...rows.map((row) => row.laneCount)));
  const width = graphWidth(lanes);

  const cancelHover = () => {
    if (hoverTimer.current) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  };

  /** 悬停 220ms 才弹卡片；触屏没有 hover，一律不弹。 */
  const armHover = (event: ReactPointerEvent<HTMLButtonElement>, entry: GitLogEntry) => {
    if (event.pointerType !== "mouse") return;
    cancelHover();
    const anchor = event.currentTarget;
    hoverTimer.current = window.setTimeout(() => setHover({ entry, anchor }), PREVIEW_DELAY_MS);
  };

  const endHover = () => {
    cancelHover();
    setHover(null);
  };

  // 列表滚动 / 换一页之后，卡片攥着的 anchor 可能已经挪位或脱离文档，直接收掉。
  // 卸载时也要收定时器：220ms 后对已卸载的组件 setState 会留下一个悬空闭包。
  useEffect(() => {
    if (!hover) return;
    const close = () => setHover(null);
    window.addEventListener("scroll", close, true);
    return () => window.removeEventListener("scroll", close, true);
  }, [hover]);
  useEffect(() => () => cancelHover(), []);
  useEffect(() => {
    cancelHover();
    setHover(null);
  }, [entries]);

  // 滚到底自动翻页。`entries.length` 进依赖是为了「一页还没把屏幕填满」时重新挂观察者
  // ——哨兵一直在视口里，不重挂就不会再触发；`loading` 期间不挂，避免同一次追加发两遍。
  useEffect(() => {
    if (!hasMore || loading) return;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (list) => {
        if (list.some((item) => item.isIntersecting)) onLoadMore();
      },
      { rootMargin: "160px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loading, entries.length, onLoadMore]);

  if (loading && entries.length === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("读取提交历史…", "Loading history…")}</p>;
  }
  if (error && entries.length === 0) {
    return <p className="px-3 py-3 text-[11px] leading-relaxed text-danger">{error}</p>;
  }
  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
        <IconGitCommit size={22} className="text-faint" />
        <p className="text-[11.5px] text-muted">{t("还没有提交。", "No commits yet.")}</p>
      </div>
    );
  }
  return (
    <div className="py-1">
      {entries.map((entry, index) => {
        const row = rows[index];
        const tone = laneTone(row?.colorIndex ?? 0);
        const pills = entry.refs ? refPills(entry.refs, remotes) : [];
        // 两颗以上就把胶囊单独摆一行：和标题挤在同一行时，标题一长就会把胶囊压成
        // `mas…`——「标记要显示完整」正是要解决这个。
        const stacked = pills.length >= 2;
        return (
          <HistoryRow
            key={entry.hash_full || entry.hash}
            entry={entry}
            row={row}
            tone={tone}
            graphWidth={width}
            pills={pills}
            stacked={stacked}
            onOpen={onOpen}
            onEnter={armHover}
            onLeave={endHover}
            onFocus={() => setHover(null)}
          />
        );
      })}
      {hover && <CommitHoverPreview anchor={hover.anchor} entry={hover.entry} pills={refPills(hover.entry.refs, remotes)} />}
      {error && (
        <p className="px-3 py-2 text-[10.5px] leading-relaxed text-danger">{error}</p>
      )}
      {hasMore && (
        <div ref={sentinelRef} className="flex justify-center px-3 py-2">
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loading}
            className="rounded-md border border-line-strong px-2.5 py-1 text-[11px] text-ink hover:bg-panel-strong disabled:opacity-40"
          >
            {loading ? t("加载中…", "Loading…") : t("加载更多", "Load more")}
          </button>
        </div>
      )}
    </div>
  );
}

interface DiffBodyProps {
  /** 已经解析好的行（提交按文件切段后不必再拼回文本重解析一遍）。 */
  lines: readonly DiffLine[];
  busy: boolean;
  /** 长行是否按面板宽度折行（默认开）。 */
  wrap: boolean;
}

/**
 * 差异正文：hunk 头 / meta / 增删行。
 *
 * 拆成独立组件是为了让「一处改动」与「提交里的一个文件」共用同一套行渲染——
 * 提交那一层按文件切段后，每个文件各渲染一份，样式必须完全一致。
 */
function DiffBody({ lines, busy, wrap }: DiffBodyProps) {
  const t = useT();
  const shown = lines.slice(0, MAX_DIFF_LINES);
  // 折行：`whitespace-pre-wrap` 保住缩进、`[overflow-wrap:anywhere]` 让无空格的长串
  // （base64 / minified js / 长路径）也能断；容器不能再 `min-w-max`，否则整块按最长行
  // 撑开，横向滚动条一出现折行就失效了——那是「看起来开了却没生效」的来源。
  const codeWrap = wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre";

  if (shown.length === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("没有文本差异（可能是二进制文件或改动已暂存）。", "No textual diff (binary file or already staged).")}</p>;
  }
  return (
    <>
      <div className={`py-1 font-mono text-[11px] leading-[1.55] pointer-coarse:text-[12px] pointer-coarse:leading-[1.6] ${wrap ? "" : "min-w-max"}`}>
        {shown.map((line, i) => {
          if (line.kind === "hunk") {
            return (
              <div key={i} className={`${codeWrap} bg-brand/[0.07] px-2 py-0.5 text-[10.5px] text-brand pointer-coarse:text-[11.5px]`}>
                {line.text}
              </div>
            );
          }
          if (line.kind === "meta") {
            return (
              <div key={i} className={`${codeWrap} px-2 py-0.5 text-[10px] text-faint pointer-coarse:text-[11px]`}>
                {line.text}
              </div>
            );
          }
          const add = line.kind === "add";
          const del = line.kind === "del";
          return (
            <div key={i} className={`flex ${add ? "bg-emerald-500/[0.09]" : del ? "bg-rose-500/[0.09]" : ""}`}>
              <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[9.5px] text-faint pointer-coarse:w-11 pointer-coarse:text-[11px]">{line.oldNo ?? ""}</span>
              <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[9.5px] text-faint pointer-coarse:w-11 pointer-coarse:text-[11px]">{line.newNo ?? ""}</span>
              <span className={`w-3 shrink-0 select-none text-center ${add ? "text-ok" : del ? "text-danger" : "text-faint"}`}>
                {add ? "+" : del ? "−" : " "}
              </span>
              <span className={`${codeWrap} pr-3 text-ink-2 ${wrap ? "min-w-0 flex-1" : ""}`}>{line.text || " "}</span>
            </div>
          );
        })}
      </div>
      {lines.length > MAX_DIFF_LINES && (
        <p className="px-3 py-2 text-[10.5px] text-warn">
          {t(`差异过大，仅显示前 ${MAX_DIFF_LINES} 行。`, `Diff too large; showing first ${MAX_DIFF_LINES} lines.`)}
        </p>
      )}
      {busy && <p className="px-3 py-1 text-[10px] text-faint">{t("正在更新…", "Updating…")}</p>}
    </>
  );
}

interface DiffViewProps {
  title: string;
  subtitle: string;
  text: string;
  busy: boolean;
  wrap: boolean;
  onToggleWrap: () => void;
  onBack: () => void;
}

/** 一处改动（工作区 / 索引侧的文件）的差异预览。 */
function DiffView({ title, subtitle, text, busy, wrap, onToggleWrap, onBack }: DiffViewProps) {
  const t = useT();
  const lines = useMemo(() => parseUnifiedDiff(text), [text]);
  const stat = useMemo(() => diffStat(lines), [lines]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start gap-1 border-b border-line px-2 py-1.5 pointer-coarse:py-2">
        <button
          type="button"
          onClick={onBack}
          className="mt-0.5 rounded-md p-1 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5"
          aria-label={t("返回", "Back")}
          title={t("返回", "Back")}
        >
          <IconChevronLeft size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
        </button>
        <div className="min-w-0 flex-1">
          <p className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] font-medium text-ink pointer-coarse:text-[12.5px]" title={title}>
            <FileIcon name={title} size={13} className="shrink-0 pointer-coarse:h-[16px] pointer-coarse:w-[16px]" />
            <span className="truncate">{title}</span>
          </p>
          <p className="mt-0.5 flex items-center gap-1.5 truncate text-[9.5px] text-faint pointer-coarse:text-[11px]">
            <span className="truncate">{subtitle}</span>
            {lines.length > 0 && (
              <span className="shrink-0 font-mono">
                <LineCounts counts={{ additions: stat.added, deletions: stat.removed }} />
              </span>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <WrapToggle wrap={wrap} onToggle={onToggleWrap} />
        </div>
      </div>
      <div className="dsh-scroll min-h-0 flex-1 overflow-auto bg-canvas">
        <DiffBody lines={lines} busy={busy} wrap={wrap} />
      </div>
    </div>
  );
}

type CommitTab = "details" | "diff";

interface CommitViewProps {
  commit: GitCommit;
  busy: boolean;
  wrap: boolean;
  onToggleWrap: () => void;
  onBack: () => void;
}

/**
 * 一次提交：元数据与补丁分两页（对齐 DSH 的「提交详情 / 差异」）。
 *
 * 之前两者挤在一屏：标题栏一行摘要，下面是整份补丁平铺。提交信息里的正文
 * （本次为什么改、影响什么）根本没地方显示，而补丁又长到一屏放不下——两件事
 * 抢同一块空间，谁都读不好。
 */
function CommitView({ commit, busy, wrap, onToggleWrap, onBack }: CommitViewProps) {
  const t = useT();
  const [tab, setTab] = useState<CommitTab>("details");
  // 补丁在打开时就切好段：两个页签都要用（详情页顶部报文件数与增删行），
  // 切页签时再算一遍等于每次点击都重新解析一遍大补丁。
  const files = useMemo(() => parseDiffFiles(commit.diff), [commit.diff]);
  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const file of files) {
      added += file.added;
      removed += file.removed;
    }
    return { added, removed };
  }, [files]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 pointer-coarse:py-1">
        <button
          type="button"
          onClick={onBack}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
          aria-label={t("返回", "Back")}
          title={t("返回", "Back")}
        >
          <IconChevronLeft size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
        </button>
        {(["details", "diff"] as const).map((id) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            aria-pressed={tab === id}
            className={`rounded-md px-2 py-1 text-[11.5px] pointer-coarse:px-2.5 pointer-coarse:py-1.5 pointer-coarse:text-[12.5px] ${
              tab === id ? "bg-panel-strong font-medium text-ink" : "text-muted hover:text-ink"
            }`}
          >
            {id === "details" ? t("提交详情", "Details") : t("差异", "Diff")}
            {id === "diff" && totals.added + totals.removed > 0 && (
              <span className="ml-1 font-mono text-[10px]">
                <LineCounts counts={{ additions: totals.added, deletions: totals.removed }} />
              </span>
            )}
          </button>
        ))}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {tab === "diff" && <WrapToggle wrap={wrap} onToggle={onToggleWrap} />}
        </div>
      </div>
      {tab === "details" ? (
        <CommitDetails commit={commit} fileCount={files.length} totals={totals} />
      ) : (
        <div className="dsh-scroll min-h-0 flex-1 overflow-auto bg-canvas">
          <CommitDiff files={files} busy={busy} wrap={wrap} />
        </div>
      )}
    </div>
  );
}

function CommitDetails({
  commit,
  fileCount,
  totals,
}: {
  commit: GitCommit;
  fileCount: number;
  totals: { added: number; removed: number };
}) {
  const t = useT();
  const [copied, setCopied] = useState("");
  const copy = async (value: string, what: string) => {
    const ok = await copyText(value);
    if (!ok) return;
    setCopied(what);
    window.setTimeout(() => setCopied(""), 1500);
  };
  // `%B` 的首行就是标题，正文从第二行开始——整份原样显示会把标题重复一遍。
  const body = commitBody(commit.message, commit.subject);

  return (
    <div className="dsh-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3">
      <p className="text-[13px] font-semibold leading-relaxed text-ink pointer-coarse:text-[14px]">
        {commit.subject || t("（无提交信息）", "(no subject)")}
      </p>
      <dl className="mt-3 space-y-1.5 text-[11.5px] pointer-coarse:text-[12.5px]">
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">{t("作者", "Author")}</dt>
          <dd className="min-w-0 flex-1 break-words text-ink-2">
            {commit.author}
            {commit.author_email && <span className="text-faint"> &lt;{commit.author_email}&gt;</span>}
          </dd>
        </div>
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">{t("时间", "Date")}</dt>
          <dd className="min-w-0 flex-1 break-words font-mono text-[11px] text-ink-2">
            {commit.date}
            <span className="ml-1.5 font-sans text-faint">{relativeTime(commit.date)}</span>
          </dd>
        </div>
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">{t("提交", "Commit")}</dt>
          <dd className="flex min-w-0 flex-1 items-start gap-1">
            <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-ink-2">{commit.hash_full || commit.hash}</code>
            <button
              type="button"
              onClick={() => void copy(commit.hash_full || commit.hash, "hash")}
              className="shrink-0 rounded p-0.5 text-muted hover:bg-black/5 hover:text-ink"
              aria-label={t("复制完整 ID", "Copy full hash")}
              title={copied === "hash" ? t("已复制", "Copied") : t("复制完整 ID", "Copy full hash")}
            >
              {copied === "hash" ? <IconCheck size={12} className="text-ok" /> : <IconCopy size={12} />}
            </button>
          </dd>
        </div>
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">{t("父提交", "Parents")}</dt>
          <dd className="flex min-w-0 flex-1 flex-wrap gap-1">
            {commit.parents.length === 0 ? (
              <span className="text-faint">—</span>
            ) : (
              commit.parents.map((parent) => (
                <code key={parent} className="rounded bg-panel-strong px-1 py-0.5 font-mono text-[10.5px] text-ink-2" title={parent}>
                  {parent.slice(0, 7)}
                </code>
              ))
            )}
          </dd>
        </div>
        {commit.refs && (
          <div className="flex items-start gap-2">
            <dt className="w-14 shrink-0 text-faint">{t("引用", "Refs")}</dt>
            <dd className="min-w-0 flex-1 break-words text-brand">{refsLabel(commit.refs)}</dd>
          </div>
        )}
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">{t("改动", "Changes")}</dt>
          <dd className="min-w-0 flex-1 text-ink-2">
            <span className="font-mono text-[10.5px]">
              <LineCounts counts={{ additions: totals.added, deletions: totals.removed }} />
            </span>
            <span className="ml-2 text-faint">{t(`${fileCount} 个文件`, `${fileCount} files`)}</span>
          </dd>
        </div>
      </dl>
      {body && (
        <div className="mt-3 border-t border-line/70 pt-3">
          {/* 正文是提交信息里的说明文字（常含列表、代码块），交给同一个 Markdown 渲染，
              不要包成 <pre>——那是原样保留换行，长段落会横着溢出。 */}
          <Markdown text={body} />
        </div>
      )}
    </div>
  );
}

/**
 * 提交正文：去掉与标题重复的首行。
 *
 * `git log %B` 是第一行标题 + 一个空行 + 正文，而详情页已经把标题显示在顶上了。
 * 首行与 `%s` 不一致时（手写信息被 git 折行过）整份都显示，宁可重复也不要静默丢一行。
 */
export function commitBody(message: string, subject: string): string {
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const head = (lines[0] ?? "").trim();
  const rest = head === subject.trim() ? lines.slice(1) : lines;
  return rest.join("\n").trim();
}

interface CommitDiffProps {
  files: DiffFile[];
  busy: boolean;
  wrap: boolean;
}

/**
 * 提交补丁：按文件切段，每段一个可折叠的头（对齐 DSH 的 DiffFiles）。
 *
 * **默认只展开源码文件，且限一个行数预算**：一次提交动几十个文件时全部展开，
 * 首屏就成了几屏代码，真正的改动分布反而看不见。预算之内的源码文件默认展开
 * （第一个无论如何都展开——全折叠的面板看起来像空的），测试/文档/生成物保持折叠。
 */
function CommitDiff({ files, busy, wrap }: CommitDiffProps) {
  const t = useT();
  const [expanded, setExpanded] = useState<Set<number>>(() => defaultExpandedFiles(files));
  useEffect(() => {
    setExpanded(defaultExpandedFiles(files));
  }, [files]);

  if (files.length === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("这次提交没有文本差异（可能是空提交或只有二进制文件）。", "No textual diff (empty commit or binary files only).")}</p>;
  }

  return (
    <div className="py-1">
      {files.map((file, index) => {
        const open = expanded.has(index);
        return (
          <section key={`${file.path}:${index}`} className="border-b border-line/60 last:border-b-0">
            <button
              type="button"
              aria-expanded={open}
              onClick={() =>
                setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(index)) next.delete(index);
                  else next.add(index);
                  return next;
                })
              }
              className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left hover:bg-black/[0.035]"
            >
              <IconChevronRight size={13} className={`shrink-0 text-muted transition-transform ${open ? "rotate-90" : ""}`} />
              <FileIcon name={file.path || "file"} size={13} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-2" title={file.path}>
                {file.path || t("（未知文件）", "(unknown file)")}
                {file.oldPath && <span className="text-faint"> ← {file.oldPath}</span>}
              </span>
              {file.tag && (
                <span className="shrink-0 rounded-full bg-panel-strong px-1.5 text-[9.5px] text-muted">
                  {file.tag === "added" ? t("新增", "added") : file.tag === "deleted" ? t("删除", "deleted") : file.tag === "renamed" ? t("改名", "renamed") : t("二进制", "binary")}
                </span>
              )}
              <span className="shrink-0 font-mono text-[10px]">
                <LineCounts counts={{ additions: file.added, deletions: file.removed }} />
              </span>
            </button>
            {open && <DiffBody lines={file.lines} busy={busy} wrap={wrap} />}
          </section>
        );
      })}
    </div>
  );
}

/** 源码文件：默认展开的那一类（其余测试 / 文档 / 构建产物默认折叠）。 */
const SOURCE_PATH = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|py|rb|php|java|kt|kts|scala|go|rs|swift|c|h|cc|cpp|cxx|hpp|cs|dart|lua|r|ex|exs|erl|clj|sh|bash|zsh|fish|sql|vue|svelte|astro|html|htm|css|scss|sass|less|json|yaml|yml|toml)$/i;
const TEST_PATH = /(^|\/)(?:__tests__|tests?|specs?|fixtures?|mocks?|snapshots?)(?:\/|$)|\.(?:test|spec)\.[^/]+$/i;
const DOC_PATH = /(^|\/)(?:docs?|documentation)(?:\/|$)|(^|\/)(?:readme|changelog|contributing|license|authors|notice)(\.[^/]*)?$/i;
const GENERATED_PATH = /(^|\/)(?:dist|build|coverage|generated|vendor|node_modules)(?:\/|$)|(^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|cargo\.lock|poetry\.lock)$/i;

/**
 * 默认展开哪些文件：源码文件展开，但总量不超过 `DEFAULT_EXPANDED_LINE_BUDGET` 行。
 *
 * 第一个源码文件无论如何都展开——全折叠的面板看起来像「这次提交没有改动」。
 * 预算用完之后的文件仍然显示在列表里（带增删行数），点一下就能看：
 * 一次提交动了二十个源文件时，全部展开等于首屏塞进几屏代码，反而看不出改了哪些地方。
 */
const DEFAULT_EXPANDED_LINE_BUDGET = 2000;

function defaultExpandedFiles(files: readonly DiffFile[]): Set<number> {
  const expanded = new Set<number>();
  let budget = 0;
  files.forEach((file, index) => {
    if (file.lines.length === 0) return;
    const path = file.path;
    const isSource = !file.tag || file.tag === "renamed";
    if (!isSource || TEST_PATH.test(path) || DOC_PATH.test(path) || GENERATED_PATH.test(path) || !SOURCE_PATH.test(path)) return;
    if (expanded.size > 0 && budget + file.lines.length > DEFAULT_EXPANDED_LINE_BUDGET) return;
    expanded.add(index);
    budget += file.lines.length;
  });
  return expanded;
}
