// 引擎转出来的 PDF：用 pdf.js 画到 canvas，逐页懒加载。
//
// **不要改回 iframe + 浏览器自带 PDF 阅读器**：引擎导出的 PDF 把中文写成「简单
// TrueType + 自定义单字节码」，真值只在 /ToUnicode 里；Android 的 PdfRenderer 只按
// 字体 cmap 查字形，查不到就整段中文空白（英文恰好没事）。pdf.js 走 /ToUnicode，
// 在 Android WebView 上也完整。完整证据见 docs/pitfalls/office-preview.md 4.28.1.1。
//
// 版面口径：
//   - **一页一张 canvas，`content-visibility: auto` 让没滚到的页不画**（30 页的稿子
//     一次性全渲染会卡住低端机，而用户大多只看前几页）；滚到附近才真渲染。
//   - **尺寸按容器宽度算，乘 devicePixelRatio**：侧栏是拖出来的，写死 100% 宽会让
//     canvas 在高分屏上糊成一团。
//   - **不裁切**：页面按宽度铺满，纵向自然延长，外层滚动。
import { useEffect, useRef, useState } from "react";
import { useT } from "../../../lib/i18n";
import { openPdf, renderPage, type OpenedPdf } from "../../../lib/pdfRender";

interface Props {
  /** 转换出来的 PDF 字节（`OfficePane` 从 `/api/fs/office` 拿到）。 */
  bytes: ArrayBuffer;
  /** 文件名：出错文案与无障碍标题用。 */
  name: string;
}

type State =
  | { phase: "loading" }
  | { phase: "ready"; pdf: OpenedPdf }
  | { phase: "error"; message: string };

export default function OfficePdf({ bytes, name }: Props) {
  const t = useT();
  const [state, setState] = useState<State>({ phase: "loading" });

  useEffect(() => {
    let cancelled = false;
    let opened: OpenedPdf | null = null;
    setState({ phase: "loading" });
    void (async () => {
      try {
        opened = await openPdf(bytes);
        if (cancelled) {
          opened.close();
          return;
        }
        setState({ phase: "ready", pdf: opened });
      } catch (reason) {
        if (cancelled) return;
        setState({ phase: "error", message: reason instanceof Error ? reason.message : String(reason) });
      }
    })();
    return () => {
      cancelled = true;
      // 取消时 `opened` 可能还没赋值（await 还没回来），那一支在上面自己关。
      opened?.close();
    };
  }, [bytes]);

  if (state.phase === "loading") {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("正在解析 PDF…", "Parsing PDF…")}</p>;
  }
  if (state.phase === "error") {
    return (
      <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
        {t(`无法显示转换结果：${state.message}`, `Cannot display the converted document: ${state.message}`)}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto bg-black/[0.03] px-2 py-2" data-office-pdf>
      {Array.from({ length: state.pdf.pages }, (_, i) => (
        <Page key={i + 1} pdf={state.pdf} pageNumber={i + 1} name={name} />
      ))}
    </div>
  );
}

/**
 * 一页。
 *
 * 三种「画不画」的状态：还没到（占位，靠 `content-visibility` 跳过布局）→ 到了
 * （`IntersectionObserver` 触发）→ 画完。占位高度按第一页的纵横比估，滚动条不会
 * 因为页面陆续画出来而跳（那不是 bug，是「换了内容」的必然结果，但能少跳就少跳）。
 */
function Page({ pdf, pageNumber, name }: { pdf: OpenedPdf; pageNumber: number; name: string }) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      // 量到的宽度可能还是 0（这一页刚挂载、或父级还没布局完）。pdf.js 那边
      // `width: 0` 会退回 scale = dpr，画出 35×45 的小图——看起来就是「每页一条
      // 白线」。所以量不到就等下一次布局再量，而不是拿 0 去算。
      const width = host.clientWidth || host.parentElement?.clientWidth || 0;
      if (width <= 0) {
        requestAnimationFrame(draw);
        return;
      }
      void renderPage(pdf.doc, pageNumber, canvas, { width, dpr })
        .then(() => setDrawn(true))
        .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
    };
    // 没有 IntersectionObserver 就**直接渲染**（与 GitPanel 同一条退化口径）：
    // 少一层节能优化，但比整页空白好。jsdom 与极老的 WebView 走这一支。
    if (typeof IntersectionObserver !== "function") {
      draw();
      return;
    }
    // `rootMargin` 给一屏的余量：滚到还有一屏时才渲染，翻页时不必等。
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        observer.disconnect();
        draw();
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, [pdf, pageNumber]);

  if (error) {
    return (
      <p className="rounded-md bg-danger/10 px-2 py-1 text-[10.5px] text-danger">
        {t(`第 ${pageNumber} 页渲染失败：${error}`, `Page ${pageNumber} failed: ${error}`)}
      </p>
    );
  }

  return (
    <div
      ref={hostRef}
      // 白纸 + 细边：PDF 页面不跟主题走（深色模式下把纸改黑等于改了别人的文件）。
      //
      // **尺寸跟着 canvas 走**：canvas 的宽高由 pdf.js 写进 style（物理像素 ÷ DPR），
      // 容器只负责「白底 + 圆角 + 阴影」，**不能给 aspect-ratio 或固定高度**。
      // 上一版给未画的页留了 `aspectRatio: 1/1.414`，画完之后那个比例还挂着，
      // 于是 470px 高的 canvas 被塞进一个 26px 高的盒子、`overflow-hidden` 一裁——
      // 页与页之间只剩一条白线（实测 20 页挤在 694px 里）。
      // **`shrink-0` 不能少**：这一页是外层 `flex flex-col` 的子项，flex 子项默认
      // `flex-shrink: 1`，20 页会一起被压进一屏高度（实测每页剩 24px，
      // canvas 的 470px 被挤成 45px —— 看起来就是「页与页之间一条白线」）。
      // **宽度用 `w-full` 而不是 `w-fit`**：`w-fit` 的宽度由子项（canvas 的
      // style 宽）决定，而 canvas 的宽又要按容器宽算——循环依赖，量到的是 0。
      // `w-full` 让宽度先由外层定下来，canvas 再按它算，方向是单向的。
      className="relative w-full shrink-0 overflow-hidden rounded-md bg-white shadow-[0_1px_3px_rgba(0,0,0,0.12)]"
    >
      <canvas
        ref={canvasRef}
        // 画之前不可见：否则是一块 1×1 的白色小方块在页面顶部闪一下。
        className={drawn ? "block" : "hidden"}
        aria-label={t(`${name} 第 ${pageNumber} 页`, `${name} page ${pageNumber}`)}
        role="img"
      />
      {!drawn && (
        // 占位撑出 A4 的形状，高度用容器宽度算（与 canvas 铺满宽度的口径一致）。
        <span
          className="flex w-full items-center justify-center text-[10.5px] text-faint"
          style={{ aspectRatio: "1 / 1.414", width: "100%" }}
        >
          {t(`第 ${pageNumber} 页`, `Page ${pageNumber}`)}
        </span>
      )}
    </div>
  );
}
