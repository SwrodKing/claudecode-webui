// pdf.js 的加载与渲染。**这是引擎那一路唯一的渲染方式**，不再交给浏览器自带阅读器。
//
// 为什么不用 iframe + 浏览器 PDF 阅读器（上一版是那样）：
//
//   引擎导出的 PDF 把中文写成「简单 TrueType + 自定义单字节码」（字符码 0x01-0x1E，
//   字体没有 /Encoding），真值只存在 /ToUnicode 里（见 docs/pitfalls/office-preview.md）。
//   桌面 Chrome / pdfium / pdf.js 都会回退去读 /ToUnicode，所以显示正常；
//   **Android 的 PdfRenderer 只按字体的 cmap 查字形**，那些码位查不到 —— 整段中文
//   空白，而英文恰好没事（0x41 在 Unicode cmap 里就是 A）。
//   实测：同一份 PDF，Android WebView 上中文全丢、pdf.js 画出来完整。这是上游引擎的
//   导出缺陷，我们改不了它，只能换一个**不看 cmap** 的渲染器。
//
// 顺带解决的两件事：
//   - blob URL 在部分 WebView 里会被当成下载（用户看到「想下载 file.pdf」）；
//     pdf.js 走 fetch + ArrayBuffer，没有任何导航。
//   - 不再需要 `navigator.pdfViewerEnabled` 检测（那个属性在 Android WebView 上
//     根本不实现，返回 undefined，挡不住）。
//
// 代价：多一个懒加载 chunk（首次打开 Office 文档才下载），以及**文字不能选中**——
// 画到 canvas 上就没有文本层。这是明确取舍：能看全 > 能选中。要选中时用户可以下载。
//
// ── 为什么走 `legacy/build/` 而不是包根 ──────────────────────────────────────
// pdf.js 6 的**主构建**硬要求 `Map.prototype.getOrInsertComputed`（Baseline 2026-02：
// Chrome / Android WebView 145+、Safari 26.2+），库里**不带**这个 polyfill——145 以下的
// WebView 一打开 Office 预览就抛 `getOrInsertComputed is not a function`。
// `legacy/build/` 那份自带 core-js（36 个模块），逐项剥离 API 实测（剥一个跑一次完整渲染）：
//   getOrInsertComputed / fromBase64 / toBase64 / fromHex / toHex / Iterator helpers /
//   Set 集合运算 / Promise.try —— 都能自己补上；**`Promise.withResolvers` 没补**。
// 所以 legacy 的地板就是它：Chrome / Android WebView 119+、Firefox 121+、Safari 17.4+。
// （`structuredClone` / `AbortSignal.any` 也不在它的 polyfill 清单里，但门槛分别是
//  Chrome 98 / 116，都低于 119，且不在「打开并画一页」这条路上。）
// 代价是入口 +64KB（gzip +20KB）、worker +55KB（gzip +17KB）。
//
// **库与 worker 必须是同一档**：主构建的库配 legacy 的 worker（或反过来）会让两边对
// 同一份 API 基线做出不同假设。改这里就要一起改下面那行 worker 路径。

import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";

/** 打包时真正 import 的那一份（legacy = 自带 core-js 的宽兼容构建）。 */
type PdfjsModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs");

/**
 * 跨 chunk 的单例：pdf.js 的 worker 起一次就够了。
 *
 * 为什么不在 `OfficePdf` 里建：右侧栏每开一个标签就建一份 worker，两个标签就是两个
 * worker（每个几十 MB）；而且 pdf.js 的文档加载有缓存，同一份字节重复打开应当复用。
 */
let pdfjsPromise: Promise<PdfjsModule> | null = null;

/** 懒加载 pdf.js 并接好 worker（只做一次）。 */
export async function loadPdfjs(): Promise<PdfjsModule> {
  if (pdfjsPromise) return pdfjsPromise;
  pdfjsPromise = (async () => {
    const lib = await import("pdfjs-dist/legacy/build/pdf.mjs");
    // worker 走 Vite 的 `?url`：产物里是独立文件，浏览器按需下载并在 worker 里跑。
    // 不用 CDN、也不内联（1.3MB 的 worker 内联进主 chunk 等于让首屏为它买单）。
    // 路径必须与上面同档（legacy），见文件头的说明。
    const workerUrl = (await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url")).default;
    lib.GlobalWorkerOptions.workerSrc = workerUrl;
    return lib;
  })();
  return pdfjsPromise;
}

/** 一份已打开的 PDF（`destroy()` 负责释放 worker 里的资源）。 */
export interface OpenedPdf {
  doc: PDFDocumentProxy;
  pages: number;
  close: () => void;
}

/**
 * 打开一份 PDF 字节。
 *
 * 字节先拷一份独立的 ArrayBuffer：pdf.js 会**转移**（transfer）这块内存给 worker，
 * 转移之后调用方手里的那份就是空的。`OfficePane` 还要用同一份字节做别的事时不至于
 * 莫名其妙变成 0 字节。
 */
export async function openPdf(bytes: ArrayBuffer): Promise<OpenedPdf> {
  const lib = await loadPdfjs();
  const data = new Uint8Array(bytes.slice(0));
  const task = lib.getDocument({
    data,
    // 引擎的 PDF 有自己的字体子集，不需要 pdf.js 去拉标准 14 字体/CMap 字节；
    // 关掉这些远程资源，打包产物里也就不必带上 cmaps / standard_fonts（2.5MB）。
    // 用 pdf.js 自带的字形回退（引擎的字体子集在，不需要系统字体）。
    useSystemFonts: false,
    // 文档里没有 XFA 表单，也不该执行（PDF 的脚本/XFA 都是攻击面）。
    enableXfa: false,
  });
  const doc = await task.promise;
  return {
    doc,
    pages: doc.numPages,
    close: () => {
      void task.destroy();
    },
  };
}

/**
 * 把一页画到 canvas 上。
 *
 * `scale` 是相对 72dpi 的倍数：侧栏宽度是拖出来的，用容器的 device pixel 宽除以
 * 页面 pt 宽就是「铺满」的倍数，再乘上 devicePixelRatio 才不糊。
 */
export async function renderPage(
  doc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  opts: { width: number; dpr: number },
): Promise<void> {
  // 宽度未知时不画：拿 0 去算会退回 `scale = dpr`，画出一张 35×45 的缩略图，
  // 而界面看起来像「这一页只有一条白线」——比报错更难查。
  if (!(opts.width > 0)) throw new Error("容器宽度未知，无法计算页面尺寸");
  const page: PDFPageProxy = await doc.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  // 容器宽度 ÷ 页面 pt 宽 = 铺满宽度所需的缩放；再乘 DPR 让 canvas 的物理像素够。
  const scale = (opts.width / base.width) * opts.dpr;
  const viewport = page.getViewport({ scale });
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  // CSS 尺寸回到布局像素：canvas 的 width/height 是物理像素，不写 style 会被
  // 当成「一张这么大的图」，在 DPR>1 的屏幕上显示成两倍大。
  canvas.style.width = `${Math.round(viewport.width / opts.dpr)}px`;
  canvas.style.height = `${Math.round(viewport.height / opts.dpr)}px`;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 2d context 不可用");
  // 白底：PDF 页面是纸，不跟主题令牌走（深色模式下把纸改黑等于改了别人的文件）。
  // pdf.js 自己在 `beginDrawing` 里也会按 `background`（默认 #ffffff）铺一层，
  // 这里显式铺一次是为了「渲染之前那几帧」也不闪黑。
  ctx.save();
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
  // 传 `canvas` 而不是 `canvasContext`：pdf.js 6 把后者降级成「向后兼容」，
  // 而且传它时 `canvas` 必须显式给 null（`RenderParameters.canvas` 是必填的）。
  await page.render({ canvas, viewport }).promise;
  page.cleanup();
}
