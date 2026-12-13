import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../../lib/i18n";
import { apiFetch } from "../../../lib/runtime";
import { formatBytes, imageDataUrl } from "../../../lib/attachments";
import { askConfirm } from "../../common/SystemDialogs";
import { Button } from "../../common/Button";
import { IconAlert, IconClear, IconFile, IconImage, IconRefresh, IconSearch, IconTrash } from "../../common/Icons";
// 灯箱与正文、输入框用的是**同一个**组件（同一套缩放/平移、同一条 Dialog 外壳）。
// 从 `chat/` 里引一个组件到设置页是本仓库已有的做法（`ModelsSettings` 引 `chat/ApiErrorCard`、
// `SubagentPanel` 引 `chat/MessageList`）——别为了「层次干净」在这里另抄一份预览弹窗，
// 那样缩放步进、Esc、移动端居中迟早会漂成两种手感。
import { ImageLightbox } from "../../chat/ImageLightbox";
import { Section, SettingsPage } from "./Section";

/**
 * 「设置 → 附件」：附件目录里全部字节的列表、搜索、分页与删除。
 *
 * ## 为什么要有这一页
 *
 * 附件**不再自动清理**（理由见 `internal/attachstore` 的包注释：附件进了消息正文之后
 * 与转录同寿，30 天 TTL 会留下指向不存在路径的指令）。代价是磁盘只增不减，所以必须
 * 给用户一个能看见占用、能自己删的入口——**这一页就是那个入口**。
 *
 * 别把「自动清理」加回来当省事：那会重新引入上面那个矛盾。要清就由用户在这里清。
 *
 * ## 不做「关联对话」
 *
 * 后端索引里只有「哪条草稿键引用着它」（`Refs`），草稿键可能是会话 id，也可能是
 * `ws:<目录>`（新对话页还没落地时的键）。要显示成对话标题得反查 conversations.json，
 * 而那份记录会因为改名、归档、删除而漂移，显示出来的东西时对时不对，比不显示更糟。
 * 所以这一页只给名字、大小、时间——**这三样是索引里本来就有的，永远准**。
 *
 * ## 分页与搜索
 *
 * 都走后端（`GET /api/attachments/all`），不在前端拉全量：NAS 上的附件目录迟早会到
 * 几万条，一次拉全量既慢又占内存。搜索框按文件名做包含匹配（大小写不敏感），
 * 防抖 300ms——每敲一个字都发一次请求，在 NAS 上是白耗 I/O。
 *
 * ## 图片预览
 *
 * 图片行点开头图走**正文那一个** `ImageLightbox`（见下面 `openPreview`）。列表接口只回
 * 元数据、不回 `data`（一页 25 条图片各带 base64 就是几十 MB），所以字节是**点开时**
 * 才按内容地址取一次（`GET /api/attachments?id=`），取到之后按 id 缓存——
 * 同一张图来回点不该每次都拉一遍 5MB。
 */
interface AttachmentMeta {
  id: string;
  name: string;
  media_type: string;
  size: number;
  created: number;
  at: number;
}

interface AttachmentPage {
  items: AttachmentMeta[];
  total: number;
  offset: number;
  limit: number;
  total_bytes: number;
  total_count: number;
}

const PAGE_SIZE = 25;
const SEARCH_DEBOUNCE_MS = 300;

/** 按 unix ms 画成「2026-03-14 09:21」；时间戳为 0 时显示破折号（老索引可能没有）。 */
export function formatAttachmentTime(ms: number): string {
  if (!ms || ms <= 0) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

/** 一页的总页数；0 条时也算 1 页（界面上显示「第 1 / 1 页」而不是「1 / 0」）。 */
export function attachmentPageCount(total: number, size: number): number {
  if (size <= 0) return 1;
  return Math.max(1, Math.ceil(total / size));
}

export function AttachmentsSettings() {
  const t = useT();
  const [page, setPage] = useState<AttachmentPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [query, setQuery] = useState("");
  /** 真正发给后端的查询串（防抖之后的值）。 */
  const [applied, setApplied] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [deleting, setDeleting] = useState(false);
  /** 清理草稿附件（`/api/attachments/purge`）进行中。 */
  const [purging, setPurging] = useState(false);
  /** 清理完成的一句回执（「已清理 N 份」），显示在列表上方。 */
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * 正在看大图的那一份（null = 没开预览）。
   *
   * **存整份 meta，不是只存 id**：灯箱打开期间列表可能被翻页 / 搜索 / 刷新换掉，
   * 只存 id 的话 `items.find` 会落空，灯箱会在一帧之内自己消失。
   */
  const [preview, setPreview] = useState<AttachmentMeta | null>(null);
  /** 已取回来的图片字节：data URL。按 id 缓存——同一张图来回点不必重复拉 5MB。 */
  const [previewSrc, setPreviewSrc] = useState<Record<string, string>>({});
  /** 正在取的那一份（列表上要把那个图标画成加载态）。 */
  const [previewLoading, setPreviewLoading] = useState<string | null>(null);

  // 搜索防抖：敲字过程中不发请求，停手 300ms 才查一次。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setApplied(query.trim());
      // 查询变了就回第一页：停在第 5 页再搜，搜出来可能只有一页，
      // 用户会以为「什么都没找到」。
      setOffset(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  /**
   * 拉一页。
   *
   * 用 `seq` 挡掉迟到的响应：慢盘上翻页时连点两下「下一页」，第一个请求可能后回来，
   * 把第二页的内容盖成第一页的——列表看起来「点了没反应」。
   */
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) });
      if (applied) qs.set("q", applied);
      const res = await apiFetch<AttachmentPage>(`/api/attachments/all?${qs.toString()}`);
      if (mine !== seq.current) return;
      setPage(res);
      // 占用提醒**不在这里弹**：它由 `App` 在进前端时统一负责（见
      // `lib/attachmentUsage`）。设置页再弹一次，用户从首页点进来会看到同一条话
      // 弹两遍；而且这一页的 `load()` 会被翻页 / 搜索 / 删除后刷新反复调用。
      // 删除之后当前页可能空了（删光了这一页）：退回到有内容的那一页。
      // 判据是「这一页 0 条但总数 > 0」，不是「总数变了」——后者在正常翻页时也成立。
      if (res.total > 0 && res.items.length === 0 && offset >= res.total) {
        setOffset(Math.max(0, Math.floor((res.total - 1) / PAGE_SIZE) * PAGE_SIZE));
      }
    } catch (e) {
      if (mine !== seq.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [offset, applied]);

  useEffect(() => {
    void load();
  }, [load]);

  // 换页 / 换查询时清掉勾选：勾着的行已经不在视野里，留着「删除」按钮上的数字
  // 会与用户看到的对不上。
  useEffect(() => {
    setSelected(new Set());
  }, [offset, applied]);

  const items = page?.items ?? [];
  const allSelected = items.length > 0 && items.every((it) => selected.has(it.id));

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected((prev) => {
      if (items.every((it) => prev.has(it.id))) {
        const next = new Set(prev);
        for (const it of items) next.delete(it.id);
        return next;
      }
      return new Set([...prev, ...items.map((it) => it.id)]);
    });
  };

  /**
   * 清理草稿附件：删掉**没有任何草稿引用**的字节。
   *
   * 与 `remove` 的差别是判据由后端决定（`attachstore.DeleteOrphans`）：前端不需要
   * 知道哪些是孤儿。**有引用的一个都不动**——那是用户明天还想发的图，所以这条
   * 路径比勾选删除安全，确认文案也就不需要摆「无法撤销」那套吓人的话。
   */
  const purge = async () => {
    const ok = await askConfirm({
      title: t("清理草稿附件？", "Clean up draft attachments?"),
      message: t(
        "只删除没有任何草稿引用的字节：已经发出去、释放失败的，以及草稿被丢掉的。还挂在任何输入框里的附件不会被删。",
        "Only bytes no draft references any more are removed: files released after sending, and drafts that were discarded. Attachments still sitting in any composer are never touched.",
      ),
      confirmText: t("清理", "Clean up"),
    });
    if (!ok) return;
    setPurging(true);
    setError(null);
    try {
      const res = await apiFetch<{ removed?: number; bytes?: number }>("/api/attachments/purge", {
        method: "POST",
      });
      setNotice(
        res?.removed
          ? t(
              `已清理 ${res.removed} 份，释放 ${formatBytes(res.bytes ?? 0)}。`,
              `Removed ${res.removed} file(s), freed ${formatBytes(res.bytes ?? 0)}.`,
            )
          : t("没有可清理的附件。", "Nothing to clean up."),
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPurging(false);
    }
  };

  const remove = async (ids: string[]) => {
    if (ids.length === 0) return;
    const ok = await askConfirm({
      title: t(`删除 ${ids.length} 份附件？`, `Delete ${ids.length} attachment(s)?`),
      message: t(
        "字节会被直接删掉，引用它们的草稿与历史对话里将取不回这些文件。此操作无法撤销。",
        "The bytes are removed for good; drafts and past conversations that reference them will no longer be able to load these files. This cannot be undone.",
      ),
      confirmText: t("删除", "Delete"),
      danger: true,
    });
    if (!ok) return;
    setDeleting(true);
    setError(null);
    try {
      await apiFetch("/api/attachments/delete", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      setSelected(new Set());
      // 删掉的字节别留在预览缓存里：那是一份已经不存在的内容，继续拿它当预览来源
      // 只会在下一次点开同一 id 时画出一张「明明删了却还在」的图。
      setPreviewSrc((prev) => {
        const next = { ...prev };
        for (const id of ids) delete next[id];
        return next;
      });
      setPreview((cur) => (cur && ids.includes(cur.id) ? null : cur));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeleting(false);
    }
  };

  /**
   * 按内容地址取图片字节，取到之后进缓存并打开灯箱。
   *
   * **字节按需取**：列表接口只回元数据（一页 25 条图片各带 base64 就是几十 MB），
   * 用户真点开哪张才拉哪张。取回来的按 id 缓存，同一张图来回点不再重复拉。
   *
   * **迟到的那一页不许抢窗口**（`previewSeq`）：连点两张图时先发的那条可能后回来，
   * 不挡的话灯箱会停在第一张——用户点的是第二张。这与上面 `load` 里的 `seq` 是同一个坑，
   * 只是挡住的对象不同（那个挡列表、这个挡灯箱）。加载态同理，只清自己那一份。
   *
   * 失败与「删掉了」是同一回事（都是 404）：**关掉灯箱、把原因摆到列表上方**
   * （与删除失败同一个位置）。让灯箱停在那儿转、或者弹一个永远空白的壳，
   * 都是「界面卡住了」的样子。
   */
  const previewSeq = useRef(0);
  const openPreview = async (it: AttachmentMeta) => {
    if (previewSrc[it.id]) {
      // 缓存命中：立刻开，并且**作废在途的那一次**（否则它回来会把灯箱换走）。
      previewSeq.current += 1;
      setPreview(it);
      return;
    }
    const mine = ++previewSeq.current;
    setPreviewLoading(it.id);
    setError(null);
    try {
      const res = await apiFetch<{ data?: string }>(`/api/attachments?id=${encodeURIComponent(it.id)}`);
      if (mine !== previewSeq.current) return;
      const data = typeof res?.data === "string" ? res.data : "";
      if (!data) {
        throw new Error(
          t("这份附件取不回来，可能已经被删除了。", "This attachment could not be loaded; it may have been deleted."),
        );
      }
      setPreviewSrc((prev) => ({ ...prev, [it.id]: imageDataUrl(it.media_type, data) }));
      setPreview(it);
    } catch (e) {
      // 迟到的失败同样不许写：那是上一张图的 404，跟用户现在要看的那张没关系。
      if (mine === previewSeq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPreviewLoading((cur) => (cur === it.id ? null : cur));
    }
  };

  const totalPages = attachmentPageCount(page?.total ?? 0, PAGE_SIZE);
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    // 不传页头：导航那行已经写着「附件」，正文第一块「占用」自带份数/体积与刷新，
    // 顶上再摆一遍标题与「上传的附件保存在这个目录…」是重复的（手机上多占两行）。
    <SettingsPage>
      <Section
        title={t("占用", "Usage")}
        desc={
          page
            ? t(
                `共 ${page.total_count} 份，合计 ${formatBytes(page.total_bytes)}`,
                `${page.total_count} file(s), ${formatBytes(page.total_bytes)} total`,
              )
            : undefined
        }
        // 「刷新」摆在「占用」这一块的标题行右端，而不是页头：它刷的正是这块的数字
        // 与下面的列表，贴在它管的东西旁边才说得通（页头是整页的）。
        // `secondary`（带边框）而不是 `ghost`：ghost 在深色主题下几乎融进背景。
        actions={
          <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
            <IconRefresh size={14} />
            {t("刷新", "Refresh")}
          </Button>
        }
      >
        {/* 搜索 + 批量动作：贴在列表上方，与它管的那些行挨在一起。 */}
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <label className="relative min-w-0 flex-1">
            <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint">
              <IconSearch size={13} />
            </span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("按文件名搜索", "Search by file name")}
              aria-label={t("搜索附件", "Search attachments")}
              className="h-8 w-full rounded-lg border border-line bg-canvas pl-8 pr-2.5 text-[12px] text-ink outline-none placeholder:text-faint focus:border-brand/60"
            />
          </label>
          {selected.size > 0 && (
            <Button variant="danger" onClick={() => void remove([...selected])} disabled={deleting}>
              <IconTrash size={14} />
              {t(`删除 ${selected.size} 份`, `Delete ${selected.size}`)}
            </Button>
          )}
          {selected.size === 0 && (
            // 「清理草稿附件」：只删**没有任何草稿引用**的字节，所以永远安全。
            //
            // 与勾选删除的区别说清楚（放在 title 里）：这个按钮不需要用户先知道哪些是
            // 孤儿——那是实现细节。用户要知道的是「点了会不会删掉我还想发的东西」，
            // 答案是「不会」。
            <Button
              variant="ghost"
              onClick={() => void purge()}
              disabled={deleting || purging}
              title={t(
                "只清理没有任何草稿引用的字节（发出去之后释放失败的、草稿被丢掉的）。还挂在输入框里的附件不会被删。",
                "Only removes bytes that no draft references any more (released after sending, or drafts discarded). Attachments still sitting in a composer are never touched.",
              )}
            >
              <IconClear size={14} />
              {t("清理草稿附件", "Clean up drafts")}
            </Button>
          )}
        </div>

        {notice && (
          <p className="mb-2 text-[11.5px] text-muted" role="status">
            {notice}
          </p>
        )}

        {error && (
          <p className="mb-2 flex items-start gap-1.5 text-[11.5px] text-danger">
            <IconAlert size={13} className="mt-0.5 shrink-0" />
            <span className="min-w-0">{error}</span>
          </p>
        )}

        {items.length === 0 ? (
          <p className="rounded-lg border border-line bg-panel/40 px-3 py-6 text-center text-[11.5px] text-muted">
            {applied
              ? t("没有匹配的附件。", "No attachments match.")
              : t("这个目录里还没有附件。", "No attachments yet.")}
          </p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-line">
            {/* 表头：勾选全选 + 三列标题。用 grid 而不是 table——行里要放按钮与
                截断的路径，table 的列宽算法在窄面板上会把名字挤成省略号。

                **上传时间在宽屏是一列、在窄屏折到文件名下面一行**（见下面每一行的
                `col-start`）：手机上再挤一列 128px 的时间，文件名就只剩几个字符了。 */}
            <div className="grid grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 border-b border-line bg-panel/50 px-2.5 py-1.5 text-[10.5px] text-faint sm:grid-cols-[auto_auto_minmax(0,1fr)_auto_auto_auto]">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={toggleAll}
                aria-label={t("全选本页", "Select all on this page")}
                className="col-start-1 row-start-1 shrink-0 accent-[var(--brand)]"
              />
              {/* 图标那一格：表头没有图标，留一个空位让列对齐。 */}
              <span className="col-start-2 row-start-1" />
              <span className="col-start-3 row-start-1 min-w-0">{t("文件名", "File")}</span>
              <span className="col-start-4 row-start-1 w-16 text-right">{t("大小", "Size")}</span>
              <span className="col-start-5 row-start-1 hidden w-32 text-right sm:block">
                {t("上传时间", "Uploaded")}
              </span>
              <span className="col-start-5 row-start-1 w-7 sm:col-start-6" />
            </div>
            <ul>
              {items.map((it) => {
                const isImage = it.media_type.toLowerCase().startsWith("image/");
                return (
                  <li
                    key={it.id}
                    className="grid grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-0.5 border-b border-line/60 px-2.5 py-1.5 last:border-b-0 hover:bg-panel/30 sm:grid-cols-[auto_auto_minmax(0,1fr)_auto_auto_auto]"
                  >
                    <input
                      type="checkbox"
                      checked={selected.has(it.id)}
                      onChange={() => toggle(it.id)}
                      aria-label={t(`选择 ${it.name}`, `Select ${it.name}`)}
                      className="col-start-1 row-start-1 shrink-0 accent-[var(--brand)]"
                    />
                    {/*
                      图片行的**图标 + 文件名整块就是一个按钮**「点开看大图」。

                      为什么包成一整块而不是两个按钮：同一行两个动了做同一件事的按钮，
                      读屏要念两遍、`getByRole` 也要靠名字区分——而这里本来就该是
                      「这一行是一张图，点它看看」。包起来之后点击目标从 13px 的图标
                      变成整条文件名（手机上尤其重要），无障碍上也只有一个可聚焦项。

                      列表里没有缩略图，是因为字节要按需取（见文件头的说明）；非图片行
                      不摆按钮——点了也只会看到一个文件图标。
                    */}
                    {isImage ? (
                      <button
                        type="button"
                        onClick={() => void openPreview(it)}
                        aria-label={t(`预览 ${it.name}`, `Preview ${it.name}`)}
                        // 名字在这一格是截断的（`truncate`），完整名字仍要在悬停时看得到——
                        // 以前它挂在文件名那个 span 的 `title` 上，现在整块是一个按钮。
                        title={it.name ? `${it.name} — ${t("点开看大图", "Open a larger view")}` : t("点开看大图", "Open a larger view")}
                        aria-busy={previewLoading === it.id}
                        // `aria-busy` 的样式走 `disabled:opacity-*` 那一族不行（按钮没禁用，
                        // 取字节期间仍可点）。Tailwind v4 支持任意 `aria-*` 变体，够用。
                        className="col-span-2 col-start-2 row-start-1 flex min-w-0 cursor-zoom-in items-center gap-2 rounded px-0.5 py-0.5 text-left hover:bg-panel-strong hover:text-ink aria-busy:opacity-60"
                      >
                        <span className="shrink-0 text-muted">
                          <IconImage size={13} />
                        </span>
                        <span className="min-w-0 truncate text-[12px] text-ink">
                          {it.name || t("未命名", "unnamed")}
                        </span>
                      </button>
                    ) : (
                      <>
                        <span className="col-start-2 row-start-1 shrink-0 text-muted">
                          <IconFile size={13} />
                        </span>
                        <span className="col-start-3 row-start-1 min-w-0 truncate text-[12px] text-ink" title={it.name}>
                          {it.name || t("未命名", "unnamed")}
                        </span>
                      </>
                    )}
                    <span className="col-start-4 row-start-1 w-16 text-right text-[11px] tabular-nums text-muted">
                      {formatBytes(it.size)}
                    </span>
                    {/* 时间只渲染一次：宽屏落在第 5 列，窄屏折到文件名下面。 */}
                    <span className="col-start-3 row-start-2 text-[10.5px] tabular-nums text-faint sm:col-start-5 sm:row-start-1 sm:w-32 sm:text-right sm:text-[11px] sm:text-muted">
                      {formatAttachmentTime(it.created)}
                    </span>
                    <button
                      type="button"
                      onClick={() => void remove([it.id])}
                      disabled={deleting}
                      aria-label={t(`删除 ${it.name}`, `Delete ${it.name}`)}
                      title={t("删除", "Delete")}
                      className="col-start-5 row-start-1 shrink-0 justify-self-end rounded p-1 text-faint transition hover:bg-danger/10 hover:text-danger disabled:opacity-40 sm:col-start-6"
                    >
                      <IconTrash size={13} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* 分页：只在多于一页时出现。总页数按后端给的 total 算，不在前端猜。 */}
        {totalPages > 1 && (
          <div className="mt-2 flex items-center justify-between text-[11px] text-muted">
            <span>
              {t(
                `第 ${currentPage} / ${totalPages} 页`,
                `Page ${currentPage} of ${totalPages}`,
              )}
              {applied ? t(`（筛出 ${page?.total ?? 0} 份）`, ` (${page?.total ?? 0} matched)`) : ""}
            </span>
            <div className="flex gap-1.5">
              {/* 翻页按钮用 `secondary`（带边框）：它们与列表里的「删除」、搜索框
                  同属页内控件，ghost 在深色主题下太像一行普通文字，看不出可点。 */}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                disabled={offset === 0 || loading}
              >
                {t("上一页", "Previous")}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setOffset(offset + PAGE_SIZE)}
                disabled={loading || offset + PAGE_SIZE >= (page?.total ?? 0)}
              >
                {t("下一页", "Next")}
              </Button>
            </div>
          </div>
        )}
      </Section>

      {/* 图片预览：与正文气泡、输入框附件芯片**同一个** `ImageLightbox`（同一套
          缩放/平移、同一条 Dialog 外壳、同样的移动端居中）。内联图片没有工作区路径，
          所以不传 `onOpenSidebar`——那一格本来也没有文件可开。
          `key` 按附件复位缩放：换一张图仍然停在上一次的 300% 会是很怪的手感。 */}
      {preview && (
        <ImageLightbox
          key={preview.id}
          src={previewSrc[preview.id] ?? null}
          alt={preview.name}
          onClose={() => setPreview(null)}
        />
      )}
    </SettingsPage>
  );
}
