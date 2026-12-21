import { useEffect, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { ApiError, hostRawFileUrl, rawFileUrl } from "../../lib/runtime";
import { formatBytes, officeRenderer, previewKind } from "../../lib/workspace";
import { setPreviewWrap, usePreviewWrap } from "../../lib/previewWrap";
import { useAppStore } from "../../store/useAppStore";
import { useOfficeEngineStore } from "../../store/useOfficeEngineStore";
import { useSidebarStore } from "../../store/useSidebarStore";
import type { FsFile } from "../../transport/types";
import { Markdown } from "../common/Markdown";
import { Button } from "../common/Button";
import { Dialog } from "../common/Dialog";
import { WrapToggle } from "../common/WrapToggle";
import { ZoomBar, ZoomableImage } from "../common/Zoomable";
import {
  IconCheck,
  IconChevronLeft,
  IconClose,
  IconCode,
  IconExternal,
  IconPencil,
  IconRetry,
  IconType,
} from "../common/Icons";
import { FileIcon } from "../common/FileIcon";
import { SelectionQuote } from "../chat/SelectionQuote";
import { EngineUnavailableNote, OfficePane } from "./preview/OfficePane";
import { SourceEditor } from "./preview/SourceEditor";
import CsvPreview from "./preview/CsvPreview";

/** 预览最多渲染的行数（细节见 `MAX_PREVIEW_LINES` 处那条注释）。 */
const MAX_PREVIEW_LINES = 3000;

/** 文件名（含扩展名）；没有斜杠时原样返回。 */
function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * 预览顶栏右侧的动作插槽 id。
 *
 * 预览内容（`XlsxPreview` 的「适应宽度」）用 `createPortal` 把自己的按钮挂进来：
 * 那个按钮要读写表格自己的缩放状态，用 props 提上来就得把状态、测量、
 * ResizeObserver 一起搬进 `FilePreview`，而它只该是个壳。
 */
export const TOOLBAR_SLOT_ID = "ccweb-preview-toolbar-slot";

/** 所在目录（相对路径）；根目录的文件返回空串。 */
function dirName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(0, idx) : "";
}

/** 预览面板的属性（`FilesPanel` 与文件标签共用）。 */
interface PreviewProps {
  cwd: string;
  path: string;
  /**
   * 这个路径是**工作区外的绝对路径**（走 `/api/fs/host-*` 那一组接口）。
   *
   * 思维链里读写的常常是 `/tmp` 下的临时产物，而飞牛文件管理器只认存储卷、
   * 打不开系统盘上的路径——交给宿主那条路在 NAS 上等于打不开。所以工作区外的
   * 文件也落在这里预览，只是接口换一组（不做工作区围栏，边界靠 `s.authed`）。
   */
  host?: boolean | undefined;
  file: FsFile | null;
  loading: boolean;
  error: string;
  /** 返回文件树；文件标签（独立标签）没有这一步，不传就不显示那颗返回键。 */
  onBack?: (() => void) | undefined;
  /** 手动 / 自动重读磁盘（顶栏刷新键）。自动刷新由调用方的 `useFileSource` 管。 */
  onReload?: (() => void) | undefined;
  /** 磁盘上的文件已经变了，但因为有未保存的修改没有自动覆盖。 */
  stale?: boolean;
  /** 保存成功后把新的体积与 mtime 交回给调用方。 */
  onSaved?: ((next: FsFile) => void) | undefined;
  /** 进入 / 退出编辑。调用方用它暂停「自动覆盖」。 */
  onEditingChange?: ((editing: boolean) => void) | undefined;
}

/**
 * 单个文件的预览正文（图片 / PDF / Office / Markdown / 源码 / 二进制占位）。
 *
 * 两种落点共用这一份：文件树里的预览（`FilesPanel`，带返回树的那颗键），以及
 * **每个文件一个独立标签**（`RightSidebar` 的 `file` 标签，没有树可返回）。
 * 分两份写的话，要么一边少了 Office 预览，要么改一处漏一处。
 */
export function FilePreview({
  cwd,
  path,
  host = false,
  file,
  loading,
  error,
  onBack,
  onReload,
  stale = false,
  onSaved,
  onEditingChange,
}: PreviewProps) {
  const t = useT();
  const writeFile = useSidebarStore((s) => s.writeFile);
  const requestQuote = useAppStore((s) => s.requestQuote);
  /** 「引用文本」的作用域：只读正文所在的滚动容器。 */
  const quoteScope = useRef<HTMLDivElement>(null);
  // 缩放只对图片有意义；调用方用 key={path} 保证换文件时复位。
  const [zoom, setZoom] = useState(1);
  const name = baseName(path);
  const dir = dirName(path);
  const kind = previewKind(name);
  // 工作区外那份走 host-raw：白名单与 `CSP: sandbox` 与 raw 完全同一份
  // （后端 writeRawInline），差别只有「收绝对路径、不参与工作区围栏」。
  const rawUrl = host ? hostRawFileUrl(path) : rawFileUrl(cwd, path, file?.mtime);
  // 原始字节预览只放行图片/PDF（后端白名单），其它类型点开会拿到 415，不如不摆这个入口。
  const rawAllowed = kind === "image" || kind === "pdf";
  // md / html / csv 既能看源码又能渲染：默认 md 与 html 先给源码——打开一个文件
  // 时先看它到底写了什么，比直接吃一份渲染结果更安全（渲染是显式的第二下）。
  // csv 反过来默认给表格：一屏逗号没有任何信息量，而表格就是它本来的样子。
  const togglable = kind === "markdown" || kind === "html" || kind === "csv";
  // md 与 csv 默认给渲染：打开一份文档先看它写成了什么样子，要核对字句再切源码
  // 是显式的一下。html 仍默认源码——工作区里的页面不该在打开的一瞬间就跑起来。
  const [view, setView] = useState<"render" | "source">(
    kind === "csv" || kind === "markdown" ? "render" : "source",
  );
  const showSource = !togglable || view === "source";
  // 自动换行（默认开，状态在模块级：`key={path}` 重挂时不该弹回默认值）。
  const wrap = usePreviewWrap();
  // Office 文件走字节 + 前端解析器（/api/fs/blob），既不进文本预览也不能当二进制占位：
  // 它的 `binary` 一定为 true，先判类型再判 binary。
  const isOffice = kind === "docx" || kind === "xlsx" || kind === "pptx";
  const textLike = !isOffice && kind !== "image" && kind !== "pdf";
  // Word / 演示文档由谁来画（引擎 PDF / 内置解析器 / 引擎缺席时报提示）。
  // 判定只有一份（lib/workspace 的 officeRenderer），这里读它是为了两件事：
  // ①「非完整渲染」那条提示只在真的用了内置解析器时才成立；
  // ② 只有引擎能读的老格式在引擎缺席时不该硬塞一份残缺解析结果。
  const engineUsable = useOfficeEngineStore((s) => s.usable);
  const renderer = isOffice ? officeRenderer(name, { engineUsable: engineUsable !== false }) : null;
  const enginePending = isOffice && engineUsable === null && renderer === "engine";
  // 源码行的长行默认按面板宽度折行（whitespace-pre-wrap + overflow-wrap:anywhere）：
  // 右侧栏宽度是拖出来的，窄栏里的横向滚动条基本没法用。只写 break-words 不够，
  // 它在无空格的长串（base64 / 长路径 / 长 URL）上不给断点。
  // 顶栏那颗开关可以关掉——关掉才退回 `whitespace-pre` + 容器 `min-w-max` 的横向滚动，
  // 与 Git 面板的 diff 同一套口径（容器与代码行必须一起切，只切行的话整块按最长行撑开，
  // 折行看起来没生效）。
  const lines = file && !file.binary && textLike ? file.content.split("\n") : [];
  const shown = lines.slice(0, MAX_PREVIEW_LINES);
  // 「源码」这一种看法才有折不折可言：渲染出的 md / html、图片、PDF、Office、二进制占位
  // 都不摆这颗开关（摆了也不改变任何东西）。还没读到内容时也不摆——那一瞬间没有正文。
  const sourceText = textLike && showSource && file !== null && !file.binary;
  // 图片自己接管取景（滚轮缩放 + 拖动平移，见 ZoomableImage 的 pannable）：
  // 外层不能再是滚动容器，否则放大后两个轴各挂一条滚动条，而拖不动——图片那层是
  // overflow-hidden，滚动条既没用又会被误认成「这里能滚」。缩放条与滚动容器共用这一个
  // 判断（两处各写一遍条件，改一处漏一处时图片会既没有缩放条也拖不动）。
  // 能编辑的只有「工作区内的、读全了的文本」：截断（只有前 1 MiB）存回去等于把文件
  // 截短；工作区外的文件没有写回接口。
  const canEdit = textLike && !host && file !== null && !file.binary && !file.truncated && !error;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [conflict, setConflict] = useState(false);
  /** 有未保存修改时退出编辑 / 重新加载，先问一句。 */
  const [confirm, setConfirm] = useState<"" | "exit" | "reload">("");
  const dirty = editing && file !== null && draft !== file.content;

  useEffect(() => {
    onEditingChange?.(editing);
    return () => onEditingChange?.(false);
  }, [editing, onEditingChange]);

  const startEdit = () => {
    if (!file) return;
    setView("source");
    setDraft(file.content);
    setSaveError("");
    setConflict(false);
    setEditing(true);
  };

  const stopEdit = () => {
    setEditing(false);
    setDraft("");
    setSaveError("");
    setConflict(false);
  };

  const exitEdit = () => {
    if (dirty) {
      setConfirm("exit");
      return;
    }
    stopEdit();
  };

  const save = async (force = false) => {
    if (!file || saving || !editing) return;
    setSaving(true);
    setSaveError("");
    try {
      const next = await writeFile(path, draft, force ? 0 : (file.mtime ?? 0), { cwd });
      onSaved?.({ ...file, content: draft, size: next.size, mtime: next.mtime, truncated: false });
      setConflict(false);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        setConflict(true);
        setSaveError(t("保存失败：文件在编辑期间被改动过。", "Save failed: the file changed while you were editing."));
      } else if (reason instanceof ApiError && reason.status === 413) {
        setSaveError(t("保存失败：内容超过 1 MiB。", "Save failed: content exceeds 1 MiB."));
      } else {
        setSaveError(
          t(
            `保存失败：${reason instanceof Error ? reason.message : String(reason)}`,
            `Save failed: ${reason instanceof Error ? reason.message : String(reason)}`,
          ),
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const reloadNow = () => {
    stopEdit();
    onReload?.();
  };

  const askReload = () => {
    if (dirty) {
      setConfirm("reload");
      return;
    }
    reloadNow();
  };

  const imageView = kind === "image" && file !== null && !loading && !error;
  // 引擎那一路（pdf.js 画的 canvas）**自己就是滚动容器**：它要按容器宽度算 canvas 尺寸，
  // 外层再套一层 `overflow-auto` 会量到一个「已经滚动过的」宽度，而且两条滚动条互相抢。
  // 但也不能 `overflow-hidden`——20 页的内容会被裁成一屏。所以它既不在滚动容器里，
  // 也不被裁：`flex-1 min-h-0` 把高度交给它，滚动由它自己那条 `overflow-auto` 负责。
  const enginePdf = renderer === "engine" && file !== null && !loading && !error;
  const clipped = imageView;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-[42px] shrink-0 items-center gap-1 border-b border-line px-2 pointer-coarse:h-[48px]">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
            aria-label={t("返回文件树", "Back to files")}
            title={t("返回", "Back")}
          >
            <IconChevronLeft size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-[12px] font-medium text-ink pointer-coarse:text-[13px]" title={path}>
            {name}
            {dirty && <span className="ml-1 text-brand">●</span>}
          </p>
          <p className="truncate text-[10px] text-faint pointer-coarse:text-[11px]" title={path}>
            {dir ? `${dir}/` : ""}
            {file ? ` · ${formatBytes(file.size)}` : ""}
          </p>
        </div>
        {/*
          顶栏动作插槽：预览内容（表格的「适应宽度」）把自己的按钮 portal 进来。
          为什么不用 props 传：那个按钮要读写表格自己的缩放状态，提到这一层就得把
          状态、测量、ResizeObserver 全搬上来——预览组件反而成了壳。
          为什么放顶栏：正文会被表格的横向滚动条带走，滚到中间就找不到按钮。
        */}
        <div id={TOOLBAR_SLOT_ID} className="flex items-center gap-1" />
        {togglable && !editing && (
          <button
            type="button"
            onClick={() => setView((v) => (v === "render" ? "source" : "render"))}
            className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
            aria-label={view === "source" ? t("查看渲染效果", "Show rendered view") : t("查看源码", "Show source")}
            title={view === "source" ? t("查看渲染效果", "Show rendered view") : t("查看源码", "Show source")}
            aria-pressed={view === "render"}
          >
            {view === "source" ? (
              <IconType size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
            ) : (
              <IconCode size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
            )}
          </button>
        )}
        {/* 「编辑」只在源码视图出现（渲染视图下它与「查看源码」做的是同一件事）。 */}
        {canEdit && !editing && showSource && (
          <button
            type="button"
            onClick={startEdit}
            className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
            aria-label={t("编辑", "Edit")}
            title={t("编辑", "Edit")}
          >
            <IconPencil size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
          </button>
        )}
        {editing && (
          <>
            <button
              type="button"
              onClick={() => void save()}
              disabled={!dirty || saving}
              className="rounded-md p-1.5 text-brand hover:bg-black/5 disabled:cursor-default disabled:text-faint pointer-coarse:p-2"
              aria-label={saving ? t("保存中", "Saving") : t("保存", "Save")}
              title={t("保存（Ctrl/⌘+S）", "Save (Ctrl/⌘+S)")}
            >
              <IconCheck size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
            </button>
            <button
              type="button"
              onClick={exitEdit}
              className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
              aria-label={t("退出编辑", "Stop editing")}
              title={t("退出编辑", "Stop editing")}
            >
              <IconClose size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
            </button>
          </>
        )}
        {sourceText && <WrapToggle wrap={wrap} onToggle={() => setPreviewWrap(!wrap)} />}
        {onReload && (
          <button
            type="button"
            onClick={askReload}
            className={`rounded-md p-1.5 hover:bg-black/5 pointer-coarse:p-2 ${stale ? "text-brand" : "text-muted hover:text-ink"}`}
            aria-label={stale ? t("文件已改动，点击刷新", "File changed; refresh") : t("刷新文件", "Refresh file")}
            title={stale ? t("文件已改动，点击刷新", "File changed; refresh") : t("刷新", "Refresh")}
          >
            <IconRetry size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
          </button>
        )}
        {rawAllowed && (
          <a
            href={rawUrl}
            target="_blank"
            rel="noreferrer"
            className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
            aria-label={t("新窗口打开", "Open in new tab")}
            title={t("新窗口打开", "Open in new tab")}
          >
            <IconExternal size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
          </a>
        )}
      </div>

      <div
        ref={quoteScope}
        className={
          enginePdf
            ? // 引擎那一路把它自己的滚动容器（`OfficePdf` 的根节点）撑满整个剩余高度：
              // 外层只做 flex 布局，既不滚动也不裁切。
              "flex min-h-0 flex-1 flex-col"
            : clipped
              ? "min-h-0 flex-1 overflow-hidden"
              : "dsh-scroll min-h-0 flex-1 overflow-auto"
        }
      >
        {(saveError || stale) && (
          <div
            className={`flex shrink-0 flex-wrap items-center gap-2 border-b px-2 py-1.5 text-[11px] ${
              saveError ? "border-danger/25 bg-danger/[0.06] text-danger" : "border-warn/25 bg-warn/10 text-warn"
            }`}
          >
            <span className="min-w-0 flex-1">
              {saveError || t("磁盘上的文件已改动（自动刷新已暂停）。", "The file changed on disk (auto-refresh paused).")}
            </span>
            {conflict ? (
              <>
                <Button size="sm" variant="secondary" onClick={reloadNow}>
                  {t("重新加载", "Reload")}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => void save(true)} disabled={saving}>
                  {t("仍然覆盖", "Overwrite anyway")}
                </Button>
              </>
            ) : (
              <Button size="sm" variant="secondary" onClick={reloadNow}>
                {t("重新加载", "Reload")}
              </Button>
            )}
          </div>
        )}
        {loading && <p className="px-3 py-3 text-[11.5px] text-faint">{t("读取文件…", "Loading file…")}</p>}
        {error && (
          <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
            {error}
          </div>
        )}
        {file && !loading && !error && (
          <>
            {editing ? (
              <SourceEditor value={draft} onChange={setDraft} wrap={wrap} readOnly={saving} onSave={() => void save()} />
            ) : isOffice ? (
              renderer === "unavailable" ? (
                <EngineUnavailableNote cwd={cwd} path={path} name={name} host={host} />
              ) : (
                <OfficePane cwd={cwd} path={path} kind={kind} name={name} host={host} />
              )
            ) : file.binary && kind !== "image" && kind !== "pdf" ? (
              <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                <FileIcon name={name} size={26} />
                <p className="text-[12px] font-medium text-ink">{t("二进制文件", "Binary file")}</p>
                <p className="text-[11px] text-muted">
                  {t(`大小 ${formatBytes(file.size)}，不支持文本预览。`, `${formatBytes(file.size)}, no text preview.`)}
                </p>
              </div>
            ) : kind === "image" ? (
              /* 内缩挂在**测量元素外面**这一层：`ZoomableImage` 用 clientWidth/clientHeight
                 量窗口（含 padding），把 `p-2` 加在它身上会让 fitSize 认为可用宽度多出
                 16px——图按那个宽度算出来，右侧就被 overflow-hidden 裁掉一截，平移上限
                 也跟着偏。以前这条内缩在非 pannable 分支的 `min-w-full p-2` 上，那正是
                 「图片总是顶着一条横向滚动条」的来源。 */
              <div className="h-full p-2">
                <ZoomableImage
                  src={rawUrl}
                  alt={name}
                  zoom={zoom}
                  pannable
                  onZoomChange={setZoom}
                  imgClassName="rounded-lg border border-line"
                />
              </div>
            ) : kind === "pdf" ? (
              <iframe src={rawUrl} title={name} className="h-full min-h-[420px] w-full border-0 bg-panel" />
            ) : kind === "markdown" && !showSource ? (
              // `data-quote-source`：这段是「文件里写的正文」，选中它才该冒「引用文本」。
              <div className="px-3 py-3" data-quote-source>
                <Markdown text={file.content} />
              </div>
            ) : kind === "html" && !showSource ? (
              /* 工作区里的 HTML 只在这层沙箱里跑：`sandbox=""` 同时禁掉脚本和
                 allow-same-origin，页面拿到的是一份不透明源，读不到本页的
                 localStorage（token 就在那里），也发不出同源请求。内容用已经取回的
                 文本走 srcDoc，不走 /api/fs/raw——那条路的白名单只有图片/PDF，而且
                 不该为「预览」把 text/html 变成一个同源 URL。 */
              <iframe
                sandbox=""
                srcDoc={file.content}
                title={name}
                className="h-full min-h-[420px] w-full border-0 bg-white"
              />
            ) : kind === "csv" && !showSource ? (
              // 分隔符文件走的是已经取回的文本（后端校验过 UTF-8），不是字节：
              // 编码不对时 `/api/fs/file` 会把它标成二进制，界面上就是一句
              // 「二进制文件」，而不是一屏乱码。切到「看源码」还能看原始字节的样子。
              <CsvPreview text={file.content} name={name} />
            ) : (
              // 容器与代码行一起切：折行时容器不能 `min-w-max`，否则整块按最长行撑开、
              // 横向滚动条一出现折行就失效（与 GitPanel 的 DiffBody 同一条）。
              <div
                className={`py-1 font-mono text-[11.5px] leading-[1.55] ${wrap ? "" : "min-w-max"}`}
                data-quote-source
              >
                {shown.map((line, i) => (
                  <div key={i} className="flex hover:bg-black/[0.025]">
                    <span className="w-10 shrink-0 select-none pr-2 text-right text-faint">{i + 1}</span>
                    <span
                      className={`${wrap ? "min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"} pr-3 text-ink-2`}
                    >
                      {line || " "}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {/* `file.truncated` 说的是**文本读出来的 content 被截到 1MB**。图片 / PDF 走
                /api/fs/raw、Office 走 /api/fs/blob，三者都不读 content；二进制占位更是
                一行正文都没有。这些分支提示「仅预览前 1MB」是假的，图片那条尤其明显——
                外层已经是 overflow-hidden，挂在图下面的提示还会被裁掉，用户只看到半句
                不存在的警告。只有真的渲染了文本的才说这句。 */}
            {file.truncated && !file.binary && textLike && (
              <p className="mx-3 mb-3 mt-2 rounded-md bg-warn/10 px-2 py-1 text-[10.5px] text-warn">
                {t("文件超过 1MB，仅预览前 1MB（只读，不可编辑）。", "File exceeds 1MB; preview truncated (read-only).")}
              </p>
            )}
            {showSource && lines.length > MAX_PREVIEW_LINES && (
              <p className="mx-3 mb-3 mt-1 rounded-md bg-warn/10 px-2 py-1 text-[10.5px] text-warn">
                {t(`仅渲染前 ${MAX_PREVIEW_LINES} 行（共 ${lines.length} 行）。`, `Showing first ${MAX_PREVIEW_LINES} of ${lines.length} lines.`)}
              </p>
            )}
          </>
        )}
      </div>
      {imageView && <ZoomBar zoom={zoom} onChange={setZoom} />}
      {/*
        「非完整渲染」只在**真的用了内置解析器**时才成立：引擎渲染出来的 PDF 与桌面
        打开一致，那时说「动画、图表与精确字体度量可能不一致」是假话（引擎那一路
        自己会在底部报「缺字体 / 完整渲染 · N 页」，见 OfficePane 的 EngineNotes）。
        `enginePending` 是「还没问到引擎状态」的那一瞬间，也按引擎算，避免底部
        先闪一句「非完整」再消失。

        **表格不走这一条**：`kind === "xlsx"` 时 `renderer` 恒为 `builtin`，但表格
        本来就没有动画，而图表与条件格式由 `HiddenNote` 按**这份文件真的有什么**
        逐项说清楚——在这里再补一句「图表可能不一致」，对一份纯数据表是假话，
        对一份有图表的表则是把「有什么」降级成「可能有什么」。两句话都更差。
      */}
      {isOffice && renderer === "builtin" && kind !== "xlsx" && !enginePending && (
        // 事实陈述，不是免责声明：内置解析器只还原「一眼能看见什么」，
        // 动画/图表/阴影/精确字体度量各有缺口。
        //
        // 放**底部**：顶栏要留给动作（源码/换行/新窗口），而这条提示是「看的时候
        // 心里有数」的长效说明，不是要点的东西。底部那条正是移动端的安全区，
        // 横排一行也不会被文件名挤掉。
        //
        // **自己不加安全区留白**：两个挂载点里 `FilesPanel` 的根节点已经垫过一次，
        // 这里再垫就是两倍；`FileTabPanel` 的那一次补在它自己的根节点上（与
        // FilesPanel / GitPanel 同一条规则），否则它的 PDF/Office 会贴着屏幕底边。
        <p
          className="shrink-0 border-t border-line px-3 py-1.5 text-[10px] leading-snug text-faint"
          title={t(
            "按文件内容近似还原，动画、图表、阴影与精确字体度量可能不一致；需要完整效果请下载后用桌面应用打开。",
            "Approximate rendering: animations, charts, shadows and exact font metrics may differ. Download and open in a desktop app for full fidelity.",
          )}
          data-office-partial
        >
          {t(
            "非完整渲染 · 动画、图表与精确字体度量可能不一致，需要完整效果请下载",
            "Partial render — animations, charts and exact font metrics may differ; download for full fidelity",
          )}
        </p>
      )}

      <Dialog
        open={confirm !== ""}
        onClose={() => setConfirm("")}
        label={t("未保存的修改", "Unsaved changes")}
        title={confirm === "reload" ? t("重新加载会丢掉未保存的修改", "Reload discards unsaved changes") : t("还有未保存的修改", "You have unsaved changes")}
        size="sm"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={() => setConfirm("")}>
              {t("取消", "Cancel")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                const action = confirm;
                setConfirm("");
                if (action === "reload") reloadNow();
                else stopEdit();
              }}
            >
              {t("放弃修改", "Discard")}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setConfirm("");
                void save();
              }}
              disabled={saving}
            >
              {t("保存", "Save")}
            </Button>
          </div>
        }
      >
        <p className="text-[12px] leading-relaxed text-muted">
          {t("「保存」写回磁盘；「放弃修改」丢弃这次编辑。", "Save writes back to disk; Discard drops these edits.")}
        </p>
      </Dialog>

      {/* 只读正文的「引用文本」：与对话区选中回答正文是同一条路（`requestQuote` →
          输入框里一枚引用 chip，发送时展开成 `> ` 块）。没标 `data-quote-source`
          的分支（图片 / PDF / Office / 二进制）自然没有入口。
          工作区外的文件不挂：那是 /tmp 产物，引用进对话价值不大。 */}
      {!host && <SelectionQuote scope={quoteScope} onQuote={requestQuote} />}
    </div>
  );
}
