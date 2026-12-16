// Office 预览外壳：Word / 演示文档优先交给内置 LibreOffice 引擎，表格仍走前端解析器。
//
// 两条路的分工：
//
//	docx / pptx（+ .doc/.ppt/.odt/.odp）
//	    引擎装了 → `/api/fs/office` 转成 PDF，由 pdf.js 画到 canvas（与桌面打开一致；
//	    中文在 Android WebView 上也不会空白，见 docs/pitfalls/office-preview.md 4.28.1.1）；
//	    引擎没装 → 回退到内置解析器（docx-preview / 自写 pptx，只还原「一眼看得见什么」）。
//	xlsx
//	    永远走前端解析器：右侧栏要的是按列读一张表，PDF 里的表格既不能对齐也点不了。
//	    表格渲染这一轮不动。
//
// 回退是**降级而不是错误**：装引擎是可选的（见 docs/pitfalls/office-preview.md）。
// 只有「这份文件连内置解析器都没有」的那几个扩展名（OLE 老格式与 ODF）才会在
// 引擎缺席时显示成一句需要处理的提示。
//
// 三个解析器仍是各自动态 import 的 chunk：docx-preview（含 jszip）与自写的
// xlsx / pptx 都不小，而多数会话根本不会打开 Office 文件——首屏包体不能为它们买单。
import { Suspense, lazy, useEffect, useState } from "react";
import { useT } from "../../../lib/i18n";
import { downloadFromUrl } from "../../../lib/download";
import { fsDownloadUrl, hostDownloadUrl } from "../../../lib/runtime";
import { officeRenderer } from "../../../lib/workspace";
import { useOfficeEngineStore } from "../../../store/useOfficeEngineStore";
import { useSidebarStore } from "../../../store/useSidebarStore";
import { IconDownload, IconExternal } from "../../common/Icons";

const DocxPreview = lazy(() => import("./DocxPreview"));
const XlsxPreview = lazy(() => import("./XlsxPreview"));
const PptxPreview = lazy(() => import("./PptxPreview"));
const OfficePdf = lazy(() => import("./OfficePdf"));

export type OfficeKind = "docx" | "xlsx" | "pptx";

interface Props {
  /** 工作区绝对路径；由面板传进来，不用 store 的全局当前工作区。 */
  cwd: string;
  path: string;
  kind: OfficeKind;
  /** 文件名（顶栏标题与「重开」提示用）。 */
  name: string;
  /**
   * `path` 是**工作区外的绝对路径**（走 `/api/fs/host-office` 与 `/api/fs/host-blob`）。
   *
   * 思维链里读写的常常是 `/tmp` 下的临时文档，飞牛文件管理器只认存储卷、
   * 打不开系统盘上的路径——所以工作区外的文档也在这里预览。
   */
  host?: boolean | undefined;
}

/** 内置解析器需要「整份字节在这个文件上」，所以只在回退分支里读它。 */
function useOfficeBytes(cwd: string, path: string, host: boolean, enabled: boolean) {
  const readBytes = useSidebarStore((s) => s.readBytes);
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!enabled) {
      setBytes(null);
      setError("");
      return;
    }
    const controller = new AbortController();
    setBytes(null);
    setError("");
    readBytes(path, { signal: controller.signal, cwd, host })
      .then((next) => {
        if (!controller.signal.aborted) setBytes(next);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => controller.abort();
  }, [cwd, path, host, readBytes, enabled]);

  return { bytes, error };
}

export function OfficePane({ cwd, path, kind, name, host = false }: Props) {
  const usable = useOfficeEngineStore((s) => s.usable);
  const probe = useOfficeEngineStore((s) => s.probe);

  useEffect(() => {
    void probe();
  }, [probe]);

  // 引擎还没问过时按「可用」判：那一瞬间渲染的是「正在转换」，而不是先闪一下
  // 内置解析结果再被替换（两次渲染两次布局跳动）。真不可用会在第一次转换里
  // 拿到 503 并落到回退分支。
  //
  // **不再看 `navigator.pdfViewerEnabled`**：PDF 由 pdf.js 画到 canvas，不依赖浏览器
  // 的 PDF 能力（那个属性在 Android WebView 上根本不实现，挡不住——上一版就是
  // 因此漏到了空白）。
  const renderer = officeRenderer(name, { engineUsable: usable !== false });
  if (renderer === "engine") {
    return <EngineOfficePane cwd={cwd} path={path} name={name} kind={kind} host={host} />;
  }
  // 退回内置解析器时要把原因说出来：不说的话用户看到的就是一份排版与桌面不同的
  // 文档，还以为文件坏了。两种原因要分开说——引擎没装（该去设置里装）与
  // 浏览器画不了 PDF（装了也没用，该换浏览器 / 下载看）。
  const fallbackReason: FallbackReason | null =
    kind !== "xlsx" && usable === false ? "unavailable" : null;
  if (!fallbackReason) {
    return <BuiltinOfficePane cwd={cwd} path={path} kind={kind} name={name} host={host} />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <FallbackNote reason={fallbackReason} />
      <div className="min-h-0 flex-1">
        <BuiltinOfficePane cwd={cwd} path={path} kind={kind} name={name} host={host} />
      </div>
    </div>
  );
}

/** 退回内置解析器的原因（决定那条提示说什么）。 */
type FallbackReason = "unavailable" | "error";

type EngineState =
  | { phase: "loading" }
  | { phase: "ready"; bytes: ArrayBuffer }
  | { phase: "fallback"; reason: FallbackReason; message?: string };

/** 引擎这条路：转 PDF → iframe。真转不出来时退回内置解析器，并不静默。 */
function EngineOfficePane({ cwd, path, name, kind, host = false }: Props) {
  const t = useT();
  const convert = useOfficeEngineStore((s) => s.convert);
  const [state, setState] = useState<EngineState>({ phase: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    setState({ phase: "loading" });
    void (async () => {
      try {
        const res = await convert(path, { cwd, signal: controller.signal, host });
        if (controller.signal.aborted) return;
        if (res.status === "unavailable") {
          setState({ phase: "fallback", reason: "unavailable" });
          return;
        }
        if (res.status === "error") {
          setState({ phase: "fallback", reason: "error", message: res.message });
          return;
        }
        setState({ phase: "ready", bytes: res.bytes });
      } catch {
        // 取消会抛（AbortError），那不是失败；调用方切走了就算了。
        if (!controller.signal.aborted) setState({ phase: "fallback", reason: "error" });
      }
    })();
    return () => controller.abort();
  }, [cwd, path, convert, host]);

  if (state.phase === "loading") {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("正在用 LibreOffice 转换…", "Converting with LibreOffice…")}</p>;
  }
  if (state.phase === "fallback") {
    // 引擎不在 / 转不出来：退回内置解析器。**把那句话说出来**——用户上一秒还
    // 看到「正在用 LibreOffice 转换」，突然换成一份排版不同的结果而不解释，
    // 看起来就是串台了。引擎坏了与没装也分开说（前者是 bug 味道，后者是没装）。
    return (
      <div className="flex h-full min-h-0 flex-col">
        <FallbackNote reason={state.reason} message={state.message} />
        <div className="min-h-0 flex-1">
          <BuiltinOfficePane cwd={cwd} path={path} kind={kind} name={name} host={host} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Suspense fallback={<p className="px-3 py-3 text-[11.5px] text-faint">{t("正在打开…", "Opening…")}</p>}>
        {/* 底栏（「完整渲染 · N 页」、缺字体、下载）都不放：页数在画出来的页面里
            一眼就有，缺字体不影响能否阅读（PDF 内嵌了字体子集），下载在文件树菜单
            与顶栏本来就有。底部那条窄带占的是正文的行数。 */}
        <OfficePdf bytes={state.bytes} name={name} />
      </Suspense>
    </div>
  );
}

/**
 * 「为什么退回了内置解析器」那一行。
 *
 * 放在**顶部**而不是底部：这是一条状态变更的解释（刚才是引擎、现在不是），
 * 用户往下扫正文之前就该看到。
 *
 * 两种原因说的不是一件事，别合并：引擎报错是「这份文件或引擎有问题，值得查日志」，
 * 引擎没装是「去设置里装一次就好」。
 */
function FallbackNote({ reason, message }: { reason: FallbackReason; message?: string }) {
  const t = useT();
  if (reason === "error") {
    return (
      <p className="shrink-0 border-b border-line bg-warn/10 px-3 py-1.5 text-[10.5px] leading-snug text-warn">
        {message
          ? t(`引擎渲染失败（${message}），已退回内置解析：排版可能与原文不同。`, `Engine render failed (${message}); showing the built-in parser — layout may differ.`)
          : t("引擎渲染失败，已退回内置解析：排版可能与原文不同。", "Engine render failed; showing the built-in parser — layout may differ.")}
      </p>
    );
  }
  return (
    <p className="shrink-0 border-b border-line bg-black/[0.02] px-3 py-1.5 text-[10.5px] leading-snug text-faint">
      {t(
        "未启用内置 Office 引擎，这里是内置解析（排版可能与原文不同）。",
        "Built-in Office engine is off; showing the built-in parser (layout may differ).",
      )}
    </p>
  );
}

/** 内置解析器那一路（引擎没装 / 表格 / 引擎半路失效）。 */
function BuiltinOfficePane({ cwd, path, kind, name, host = false }: Props) {
  const t = useT();
  // 「只有引擎能读、而引擎不在」这一档由上面判（officeRenderer），这里只负责
  // 内置解析器能读的那三类。
  const { bytes, error } = useOfficeBytes(cwd, path, host, true);

  if (error) {
    return (
      <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
        {t(`无法预览：${error}`, `Cannot preview: ${error}`)}
      </div>
    );
  }
  if (!bytes) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("正在读取文件…", "Reading file…")}</p>;
  }

  const Renderer = kind === "docx" ? DocxPreview : kind === "xlsx" ? XlsxPreview : PptxPreview;
  return (
    <Suspense fallback={<p className="px-3 py-3 text-[11.5px] text-faint">{t("正在解析文档…", "Parsing document…")}</p>}>
      <Renderer bytes={bytes} name={name} />
    </Suspense>
  );
}

/**
 * 引擎缺席、文件又是只有引擎能读的那一类（老 OLE 格式 / ODF）：两个出口。
 *
 * 单独导出：它没有「预览」可给，只有「装引擎」与「下载」两条路，`FilePreview`
 * 把它直接放在正文位置（而不是硬塞一份 docx-preview 的输出——那个解析器对
 * OLE 老格式与 ODF 会直接抛错）。
 */
export function EngineUnavailableNote({
  cwd,
  path,
  name,
  host = false,
}: {
  cwd: string;
  path: string;
  name: string;
  host?: boolean | undefined;
}) {
  const t = useT();
  return (
    <div className="m-3 rounded-lg border border-line bg-black/[0.02] px-3 py-3 text-[11.5px] leading-relaxed text-muted">
      <p className="mb-1 font-medium text-ink">{t("这种格式需要内置 Office 引擎", "This format needs the built-in Office engine")}</p>
      <p className="mb-2">
        {t(
          "老格式（.doc / .ppt）与 ODF（.odt / .odp）在浏览器里没有可信的解析器。装一次引擎就能在这里直接看，版式与桌面打开一致。",
          "Legacy formats (.doc / .ppt) and ODF (.odt / .odp) have no trustworthy in-browser parser. Install the engine once to preview them here at full fidelity.",
        )}
      </p>
      <button
        type="button"
        onClick={() => void downloadFromUrl(host ? hostDownloadUrl(path) : fsDownloadUrl(cwd, path), name)}
        className="inline-flex items-center gap-1 rounded-md border border-line bg-panel px-2 py-1 text-[11px] text-ink hover:bg-black/5"
      >
        <IconDownload size={12} />
        {t("下载查看", "Download to view")}
      </button>
      <p className="mt-2 text-[10.5px] text-faint">
        {t("引擎在「设置 → MCP → 内置 Office」里下载。", "Install the engine from Settings → MCP → Built-in Office.")}
      </p>
      <p className="mt-1 flex items-center gap-1 text-[10.5px] text-faint">
        <IconExternal size={11} />
        {t("也可以在桌面应用里打开原文件。", "Or open the original in a desktop app.")}
      </p>
    </div>
  );
}
