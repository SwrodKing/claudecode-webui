import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import type { ConversationInfo } from "../../transport/types";
import { relativeTime, conversationTitle } from "../../lib/labels";
import { ARCHIVED_NOTICE_EN, ARCHIVED_NOTICE_ZH, conversationTime } from "../../lib/conversations";
import {
  EXPIRY_SOON_DAYS,
  expiryLabel,
  expirySoon,
  loadHistorySort,
  retentionExpiry,
  retentionStats,
  saveHistorySort,
  sortHistory,
  type HistorySort,
} from "../../lib/retention";
import { useLocale, useT } from "../../lib/i18n";
import { PageShell } from "./FeaturePage";
import { Menu, type MenuItem } from "../common/Menu";
import { Button } from "../common/Button";
import { Select } from "../common/Select";
import { askConfirm } from "../common/SystemDialogs";
import { IconArchive, IconBot, IconCheck, IconClock, IconFolder, IconHistory, IconRetry, IconSearch, IconTrash, IconType } from "../common/Icons";
import { OrphanTranscripts } from "./OrphanTranscripts";
import { LostConversations } from "./LostConversations";

interface Props {
  /** 回到对话（整页视图没有遮罩，关闭就是回对话区）。 */
  onClose: () => void;
  /** 移动端抽屉入口：整页视图会把对话区的页头一起盖掉。 */
  onOpenSidebar?: () => void;
}

/**
 * 历史记录（侧栏功能区的一整页视图）：读 ~/.claude/projects 下各会话的 jsonl 摘要。
 *
 * 点击条目会用 claude 的 --resume 恢复同一个对话 id，并回放转录；
 * 不再像旧版本那样「切目录开新会话」。
 *
 * **多选删除只有多选，没有全选**：这里的每一条都是磁盘上一份不可恢复的转录，
 * 「全选」会把「清理几条」变成一次手滑删掉整个工作区的历史。用户要批量删就一条条勾，
 * 勾了几条按钮上就写几条——数字必须等于眼睛看到的勾。
 */
export function HistoryPage({ onClose, onOpenSidebar }: Props) {
  const t = useT();
  const locale = useLocale();
  const conversations = useAppStore((s) => s.conversations);
  const workspaces = useAppStore((s) => s.workspaces);
  const authorizeWorkspace = useAppStore((s) => s.authorizeWorkspace);
  const refreshConversations = useAppStore((s) => s.refreshConversations);
  const openConversation = useAppStore((s) => s.openConversation);
  const showToast = useAppStore((s) => s.showToast);
  const archiveConversation = useAppStore((s) => s.archiveConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const deleteConversations = useAppStore((s) => s.deleteConversations);
  const extendConversation = useAppStore((s) => s.extendConversation);
  const superseded = useAppStore((s) => s.supersededConversations);
  // 保留期取设置里那份（设置 → CLI 的「转录保留期」）：它是**唯一真源**，与交给
  // 会话进程的 `--settings {"cleanupPeriodDays":N}` 是同一个数。`settings.changed`
  // 推送会把这份 store 刷新，所以用户在设置页改完回到这一页，倒计时立刻跟着变；
  // 还没拉到设置时是 0 → `retentionExpiry` 对非正数返回 null，整列不显示倒计时
  // （不是把每条都算成「今天过期」）。
  const periodDays = useAppStore((s) => s.settings?.cleanup_period_days ?? 0);
  const [query, setQuery] = useState("");
  /** 排序方式：只存本机。默认「最近更新」，与侧栏一致。 */
  const [sort, setSort] = useState<HistorySort>(loadHistorySort);
  const [busyCwd, setBusyCwd] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** 右键菜单：锚在这一行上，选项与右侧那两颗固定按钮一致。 */
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  /** 多选模式：开启后点行是「勾选」而不是「打开」。 */
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  /** 批量删除进行中：锁住行与按钮，别让用户在删除途中又改一遍选择。 */
  const [purging, setPurging] = useState(false);

  // 每次进入这一页都现查一次：页面是挂载即进来、离开即卸载，天然没有「关掉再打开」的残留。
  //
  // **要带 include_superseded**：被 `/clear` 取代的旧历史不进侧栏（否则「清空前 /
  // 清空后」两条并列），但它们必须在这一页找得到——用户的 `/clear` 常常是误触，
  // 而那份转录完完整整躺在磁盘上。store 收下这个参数时会把那几条**分到另一个数组**
  // （`supersededConversations`），侧栏那份 `conversations` 仍然只有清空后那条。
  //
  // 离开时必须**显式传 `false` 切回去**：不传 = 沿用当前视图（推送与重连都是无参
  // 调用，那一页开着时不能被它们抹掉），所以复位只能由这里做。否则关掉历史页之后
  // 整个会话期间侧栏都在拉 `include_superseded`（多一次解析、且埋着「哪天后端
  // 忘了拆两路，清空前那条就回侧栏」的雷）。
  useEffect(() => {
    void refreshConversations(true);
    return () => {
      void useAppStore.getState().refreshConversations(false);
    };
  }, [refreshConversations]);

  // 与侧栏同一套口径（`lib/labels.conversationTitle`）：有消息但转录里没有可命名的
  // 正文（只发了图片 / PDF）显示「未命名」，一条消息都没有的才是「新对话」。
  // 放在 `rows` 之前：搜索框也要能按这两个占位词搜到。
  const titleOf = useCallback(
    (c: ConversationInfo) => conversationTitle(c.title, undefined, locale, c.messages),
    [locale],
  );

  // 这一页要两份都列：正常对话 + 被 `/clear` 取代的旧历史（后者带 `superseded_by`，
  // 行上标出来，点开就等于「我就是要回到清空前那份」）。
  //
  // 排序把**搜索滤过的那份**再排：三种模式都只看看得见的行（「按保留期」排出来
  // 的顺序不该被几条搜索不到的对话占位）。
  const all = useMemo(() => [...conversations, ...superseded], [conversations, superseded]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = all.filter(
      (c) => !q || titleOf(c).toLowerCase().includes(q) || c.cwd.toLowerCase().includes(q),
    );
    return sortHistory(matched, sort, { periodDays, locale });
  }, [all, query, sort, periodDays, locale, titleOf]);

  // 顶部统计用**完整**列表（不跟搜索框变）：它说的是「这台机器上有多少条历史、
  // 其中多少条 15 天内会被 claude 清掉」，与此刻搜了什么无关。
  const stats = useMemo(() => retentionStats(all, periodDays), [all, periodDays]);

  // 搜索把某几条筛掉时，把它们从选择里摘掉：删除只处理「看得见且打了勾」的那些。
  // 留着不可见的选中项，按钮上的数字就与屏幕上勾着的对不上——用户会删掉自己
  // 根本没看到的那几条。
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(rows.map((c) => c.id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [rows]);

  const exitSelect = useCallback(() => {
    setSelecting(false);
    setSelected(new Set());
  }, []);

  const toggleSelected = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /**
   * 按 id 找这一页列出的行（含被 `/clear` 取代的那几条）。
   *
   * 两份数组分开查而不是复用 `rows`：`rows` 是搜索过滤后的结果，拿它做「这一行
   * 是否归档」的判定等于让规则跟着搜索框变——而这两件事本来就无关。
   */
  const findRow = (id: string) => conversations.find((c) => c.id === id) ?? superseded.find((c) => c.id === id);

  const archiveLabel = (c: ConversationInfo) => (c.archived ? t("取消归档", "Unarchive") : t("归档", "Archive"));

  /** 删除会结束进程并删掉磁盘上的转录，不可撤销——先问一句。 */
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
   * 续期：把转录文件的 mtime 推到现在，倒计时按当前保留期从头再走一遍。
   *
   * 文案说的是**实际效果**（「按当前保留期重新算」，即 180 天档就再有 180 天），
   * 不是「延长 30 天」——后者与后端做的事不一致，用户会按那句话判断还剩多久。
   *
   * 二次确认是必须的：它改的是**磁盘上的文件时间**，也是「让 claude 别删它」这个
   * 决定的唯一表达方式。再确认一次：续期**不改转录内容**（只 `Chtimes`），不会有
   * 假消息进历史。
   */
  const askExtend = async (c: ConversationInfo) => {
    const days = periodDays > 0 ? periodDays : 0;
    const ok = await askConfirm({
      title: t("续期", "Extend retention"),
      message: days > 0
        ? t(
            `「${titleOf(c)}」的保留期按 ${days} 天重新计算（只更新转录文件的修改时间，不改内容）。`,
            `"${titleOf(c)}" restarts its ${days}-day retention from now (only the transcript's modification time changes).`,
          )
        : t(
            `「${titleOf(c)}」的保留期从现在起重新计算（只更新转录文件的修改时间，不改内容）。`,
            `"${titleOf(c)}" restarts its retention from now (only the transcript's modification time changes).`,
          ),
      confirmText: t("续期", "Extend"),
    });
    if (ok) void extendConversation(c.id);
  };

  /** 批量删除：一次确认、逐条删（后端每条都要等进程退出）。 */
  const askDeleteSelected = async () => {
    const ids = rows.filter((c) => selected.has(c.id)).map((c) => c.id);
    if (ids.length === 0) return;
    const ok = await askConfirm({
      title: t(`删除 ${ids.length} 条对话`, `Delete ${ids.length} conversations`),
      message: t(
        `这 ${ids.length} 条对话会结束运行中的进程，并从磁盘上删除各自的转录（含子代理记录）。此操作不可撤销。`,
        `These ${ids.length} conversations stop any running process and their transcripts are deleted from disk (including subagent logs). This cannot be undone.`,
      ),
      danger: true,
      confirmText: t(`删除 ${ids.length} 条`, `Delete ${ids.length}`),
    });
    if (!ok) return;
    setPurging(true);
    try {
      const done = await deleteConversations(ids);
      // 有失败就留在列表里（error 条已经由单条路径设过），别退出多选——
      // 用户还要看着哪几条没删掉、再试一次。
      if (done === ids.length) {
        exitSelect();
        showToast(t(`已删除 ${done} 条对话。`, `Deleted ${done} conversations.`));
      }
    } finally {
      setPurging(false);
    }
  };

  const openHistory = async (id: string, cwd: string) => {
    if (busyCwd) return;
    // 已归档的对话不能进入（对齐 DSH）：这一页本来就会列出归档项（筛选「全部 / 仅已归档」），
    // 点进去等于把刚归档的那条又拉回对话区。要打开得先取消归档 —— 行尾那颗图章按钮。
    //
    // **被 `/clear` 取代的那条不受此限**：它不进侧栏，这一页是唯一的入口，而「点开」
    // 正是恢复它的方式（后端 `Touch` 清掉墓碑）。按归档规则拦掉等于永远找不回来。
    if (findRow(id)?.archived) {
      showToast(t(ARCHIVED_NOTICE_ZH, ARCHIVED_NOTICE_EN));
      return;
    }
    setBusyCwd(cwd);
    setErr(null);
    try {
      const exact = workspaces.some((w) => w.path === cwd);
      const inside = workspaces.some((w) => cwd.startsWith(`${w.path}/`));
      if (!exact && !inside) {
        // 不能直接登记：应用以独立用户运行，能浏览不等于能读写。探测 → 飞牛授权 →
        // 登记这一串在 store 的 `authorizeWorkspace` 里，对话区那条「该目录未授权」
        // 的横幅走的是同一份（两处各写一遍，「什么时候会弹飞牛授权页」迟早不一致）。
        const res = await authorizeWorkspace(cwd);
        if (res.state === "denied") {
          // `shown` = 登记失败，原因已经在全局错误条上；这里再写进本页那行提示
          // 就是同一句话说两遍。
          if (!res.shown) setErr(res.reason ?? t("添加工作区失败", "Failed to add the workspace"));
          return;
        }
      }
      // 带 include_superseded：这一页还没关（打开失败时用户会留在这儿），
      // 用默认参数刷一次会把被 `/clear` 取代的那些行从眼前抹掉。
      await refreshConversations(true);
      // 转录与 claude 拉起是并行的（历史是磁盘上的 jsonl，跟子进程无关）：
      // 历史一上屏就把这一页收掉，让用户在对话区看历史，子进程在后台继续握手。
      // 起不来由对话区的错误条报，不必把用户扣在列表上等。
      const ok = await openConversation(id, false, onClose);
      if (ok) onClose();
    } finally {
      setBusyCwd(null);
    }
  };

  const menuConv = menu ? findRow(menu.id) : undefined;
  /** 任何一条正在进行的工作都锁住整页交互（与原「正在切换…」同一口径）。 */
  const locked = Boolean(busyCwd) || purging;

  return (
    <PageShell
      title={t("历史记录", "History")}
      onClose={onClose}
      onOpenSidebar={onOpenSidebar}
      bodyClassName="flex min-h-0 flex-1 flex-col"
      actions={
        selecting ? (
          <>
            <Button
              variant="danger"
              size="sm"
              disabled={locked || selected.size === 0}
              onClick={() => void askDeleteSelected()}
            >
              {t(`删除 ${selected.size} 条`, `Delete ${selected.size}`)}
            </Button>
            <Button variant="ghost" size="sm" disabled={purging} onClick={exitSelect}>
              {t("取消", "Cancel")}
            </Button>
          </>
        ) : (
          <Button variant="secondary" size="sm" disabled={locked || rows.length === 0} onClick={() => setSelecting(true)}>
            {t("多选", "Select")}
          </Button>
        )
      }
    >
      <div className="border-b border-line px-4 py-2.5 md:px-6">
        <div className="flex items-center gap-2 rounded-[10px] border border-line-strong px-2.5 py-1.5 focus-within:border-brand/60">
          <IconSearch size={14} className="text-muted" />
          {/* 不要 autoFocus：手机上打开历史记录会直接弹出键盘，把大半个列表顶走。 */}
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("搜索历史会话", "Search history")}
            className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-faint"
          />
        </div>
        {/* 统计 + 排序：左边是「一共多少条、其中多少条 15 天内会被 claude 清掉」，
            右边是排序方式。两者都基于**完整**列表，不跟搜索框变。 */}
        <div className="mt-2 flex items-center justify-between gap-2">
          <p className="min-w-0 flex-1 truncate text-[10px] leading-relaxed text-faint">
            {t(`${stats.total} 条对话`, `${stats.total} conversations`)}
            {periodDays > 0 && (
              <>
                {" · "}
                <span className={stats.expiringSoon > 0 ? "text-warn" : undefined}>
                  {t(
                    `${stats.expiringSoon} 条 ${EXPIRY_SOON_DAYS} 天内过期`,
                    `${stats.expiringSoon} expiring within ${EXPIRY_SOON_DAYS} d`,
                  )}
                </span>
              </>
            )}
          </p>
          <Select
            value={sort}
            onChange={(v) => {
              const next = v as HistorySort;
              setSort(next);
              saveHistorySort(next);
            }}
            ariaLabel={t("排序方式", "Sort by")}
            variant="pill"
            options={[
              { value: "recent", label: t("最近更新", "Last updated"), icon: <IconClock size={13} /> },
              { value: "title", label: t("名称排列", "Title"), icon: <IconType size={13} /> },
              {
                value: "retention",
                label: t("保留时间", "Retention"),
                icon: <IconHistory size={13} />,
              },
            ]}
          />
        </div>
        {/* 提示行兼作反馈行：切换/报错时替换掉说明文字，不额外占一条底部栏。
            底部不再有「共 N 条对话」和「关闭」——右上角 × 与 Esc/遮罩都能关。 */}
        <p className="mt-1.5 text-[10px] leading-relaxed text-faint">
          {err ? (
            <span className="text-danger">{err}</span>
          ) : busyCwd ? (
            t(`正在切换到 ${busyCwd}…`, `Switching to ${busyCwd}…`)
          ) : selecting ? (
            t("点条目勾选要删除的对话，再按右上角删除。", "Tap entries to select them, then delete from the top right.")
          ) : (
            t(
              "点击条目会恢复该对话并回放转录内容；未授权的目录会自动添加授权。",
              "Clicking an entry resumes the conversation and replays its transcript. Unauthorized directories are added automatically.",
            )
          )}
        </p>
      </div>

      {/* 底部没有 footer 了，安全区留白挪到这里：滚动区最后一行的下沿不能让
          iPhone 的 Home Indicator 压住。 */}
      <div className="dsh-scroll min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-[calc(env(safe-area-inset-bottom,0px)+8px)] md:px-4">
        {rows.length === 0 && <p className="px-3 py-8 text-center text-[12px] text-muted">{t("没有匹配的历史会话。", "No matching sessions.")}</p>}
        {rows.map((c) => {
          const checked = selecting && selected.has(c.id);
          // 保留期倒计时（算不出来是 null：新建的空对话 / 转录已被 claude 清掉的空壳）。
          const expiry = retentionExpiry(c, periodDays);
          return (
            <div
              key={c.id}
              // 行本身不再是 <button>：右侧两颗操作按钮嵌不进去（button 不能嵌套）。
              // 路径仍留在 title 里，悬浮可见，但不再占一行（一堆 /vol1/… 只是噪音）。
              className={`side-row items-start ${checked ? "bg-brand/10" : ""}`}
              title={c.cwd}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                // 多选模式下右键菜单没有意义（归档/删除各自有别的入口），
                // 弹出来只会让人以为那两颗按钮还能用。
                if (locked || selecting) return;
                // 同一行再右键一次 = 收起（与「更多」按钮同一套循环开合）。
                const anchor = e.currentTarget;
                setMenu((prev) => (prev?.anchor === anchor ? null : { id: c.id, anchor }));
              }}
            >
              <button
                type="button"
                disabled={locked}
                // 多选模式下这一下是「勾选」而不是「打开」：同一次点击不能既选又切走。
                onClick={() => (selecting ? toggleSelected(c.id) : void openHistory(c.id, c.cwd))}
                aria-pressed={selecting ? checked : undefined}
                className="flex min-w-0 flex-1 items-start gap-2 text-left disabled:opacity-50"
              >
                {selecting ? (
                  // 勾选位占用原来文件夹图标的位置：多选时那个图标没有信息量，
                  // 而两颗图标并排会把标题挤窄。
                  <span
                    className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition ${
                      checked ? "border-brand bg-brand text-white" : "border-line-strong bg-panel-strong text-transparent"
                    }`}
                  >
                    <IconCheck size={13} />
                  </span>
                ) : (
                  <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-panel-strong text-muted">
                    <IconFolder size={14} />
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className={`block truncate text-[12.5px] ${c.superseded_by ? "text-muted" : "text-ink"}`}>
                    {titleOf(c)}
                  </span>
                  {/* 来源标记：这一页没有悬浮概览，所以这里给的是**图标 + 名字**，
                      不是侧栏那种只有图标的写法（那里悬停有卡片说全，这里没有）。 */}
                  {c.bot && (
                    <span className="mt-0.5 flex items-center gap-1 truncate text-[10px] text-faint" title={c.bot}>
                      <IconBot size={11} className="shrink-0" />
                      <span className="truncate">{c.bot}</span>
                    </span>
                  )}
                  {c.schedule && (
                    <span className="mt-0.5 flex items-center gap-1 truncate text-[10px] text-faint" title={c.schedule}>
                      <IconClock size={11} className="shrink-0" />
                      <span className="truncate">{t(`自动化任务：${c.schedule}`, `Automation: ${c.schedule}`)}</span>
                    </span>
                  )}
                  <span className="mt-0.5 block truncate text-[10px] text-faint">
                    {relativeTime(conversationTime(c), Date.now(), locale)}
                    {/* 保留期倒计时：按**转录文件 mtime** 算（claude 的 sweep 就按它判定，
                        见 lib/retention）。没有转录的条目（新建空对话、已被清掉的空壳）
                        没有倒计时，这里什么都不显示。快过期的用警示色，否则用户要一行行
                        去读「还剩 87 天」才知道该处理哪条。
                        **放在消息数/归档标记之前**：这一行窄屏会被 `truncate` 截掉尾巴，
                        被截掉的应该是「12 条」而不是这条唯一能提醒用户「快被清了」的信息。 */}
                    {expiry && (
                      <>
                        {" · "}
                        <span className={expirySoon(expiry) ? "text-warn" : undefined}>{expiryLabel(expiry, locale)}</span>
                      </>
                    )}
                    {" · "}
                    {/* 归档状态原本占右栏一行，现在并进这条元信息里，给操作按钮让位。
                        被 `/clear` 取代的那条要在这里说清来历，否则一行「已归档 / 12 条」旁边
                        还有一条同名的，用户不知道点哪条。 */}
                    {c.superseded_by
                      ? t("被 /clear 清空前的历史", "Before /clear")
                      : c.archived
                        ? t("已归档", "Archived")
                        : t(`${c.messages} 条`, `${c.messages} msgs`)}
                  </span>
                </span>
              </button>
              {/* 固定按钮（不靠悬停）：触屏没有 hover，历史记录在手机上用得最多。
                  多选模式下整组隐藏：删除已经在页头，归档与「勾选」同时可点只会误触。 */}
              {!selecting && (
                <span className="ml-1 flex shrink-0 items-center gap-1 self-center">
                  {/* 续期按钮**只给快过期的行**（`expirySoon`）：每一行都摆一颗的话，
                      它在这张列表上就是噪音——绝大多数对话还有半年才到期，没有可续的。
                      用警示色：它出现时那行元信息也正标着「还剩 N 天过期」。 */}
                  {expirySoon(expiry) && (
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => void askExtend(c)}
                      className="rounded-md p-1.5 text-warn transition hover:bg-warn/10 disabled:opacity-50"
                      aria-label={`${t("续期保留期", "Extend retention")} ${titleOf(c)}`}
                      title={t("续期保留期", "Extend retention")}
                    >
                      <IconRetry size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => void archiveConversation(c.id, !c.archived)}
                    // 已归档的行这颗按钮是「取消归档」：用主题色，与灰色的「归档」区分开，
                    // 否则同一颗图标两种语义只能靠 tooltip 分辨。
                    className={`rounded-md p-1.5 transition disabled:opacity-50 ${
                      c.archived ? "text-brand hover:bg-brand/10" : "text-muted hover:bg-black/5 hover:text-ink"
                    }`}
                    aria-label={`${archiveLabel(c)} ${titleOf(c)}`}
                    title={archiveLabel(c)}
                  >
                    <IconArchive size={15} />
                  </button>
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => void askDelete(c)}
                    className="rounded-md p-1.5 text-muted transition hover:bg-black/5 hover:text-danger disabled:opacity-50"
                    aria-label={`${t("删除", "Delete")} ${titleOf(c)}`}
                    title={t("删除", "Delete")}
                  >
                    <IconTrash size={15} />
                  </button>
                </span>
              )}
            </div>
          );
        })}
        {/* 两种「不该再占着列表」的残骸，方向相反、各管一边，都一条没有时返回 null：
            - OrphanTranscripts：老版本软删除留下的**文件**（记录已删、转录还在）；
            - LostConversations：claude 保留期清理留下的**记录**（转录已删、记录还在）。 */}
        <OrphanTranscripts />
        <LostConversations />
      </div>

      {/* 右键等同于点行内那两颗按钮：统一的 Menu 原语，不在组件里另写一套监听。 */}
      <Menu
        open={Boolean(menuConv)}
        anchor={menu?.anchor ?? null}
        onClose={() => setMenu(null)}
        width={168}
        items={
          menuConv
            ? ([
                // 续期与行内那颗是同一组选项（右键菜单不另写一套规则），但只在
                // 真的快过期时出现：没有倒计时的条目（空对话）也没有可续的文件。
                ...(expirySoon(retentionExpiry(menuConv, periodDays))
                  ? [
                      {
                        id: "extend",
                        label: t("续期保留期", "Extend retention"),
                        icon: <IconRetry size={13} className="text-warn" />,
                        onSelect: () => void askExtend(menuConv),
                      } satisfies MenuItem,
                    ]
                  : []),
                {
                  id: "archive",
                  label: archiveLabel(menuConv),
                  icon: <IconArchive size={13} className={menuConv.archived ? "text-brand" : "text-muted"} />,
                  onSelect: () => void archiveConversation(menuConv.id, !menuConv.archived),
                },
                {
                  id: "delete",
                  label: t("删除", "Delete"),
                  icon: <IconTrash size={13} />,
                  danger: true,
                  onSelect: () => void askDelete(menuConv),
                },
              ] satisfies MenuItem[])
            : []
        }
      />
    </PageShell>
  );
}
