// PPT 预览：按每页自己的坐标把形状、文字、图片、表格画出来。
//
// 尺寸口径：页面容器用 `aspect-ratio` 锁住原始比例并显式 `containerType:
// inline-size`，里面所有长度都用 `cqw`（容器宽度的 1%），所以侧栏被拖宽/拖窄时
// 整页等比缩放，文字不会溢出边框。字号来自 XML 的磅值，按「页面宽度的多少分之一」
// 折成 cqw——这正是幻灯片缩放的行为，而不是浏览器默认的「字号不跟着容器变」。
// 两个容易写错的地方都在 `SlidePage` / `Element` 里注明了：容器必须显式声明
// `container-type`（否则 `cqw` 退化成 `1vw`），纵向坐标必须乘纵横比（`1cqw` 是宽度）。
//
// 页面固定白底（或文件里写的背景色）、不跟主题令牌走：幻灯片本身有自己的配色，
// 深色模式下把它的字改浅是错的，那等于凭空改了别人的文件。
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../../lib/i18n";
import { isTooLargeError } from "../../../lib/ooxml";
import {
  PPTX_DEFAULT_FONT_PT,
  PPTX_MAX_SLIDES,
  parsePptx,
  type PptxDoc,
  type PptxElement,
  type PptxParagraph,
  type PptxSlide,
  type PptxTableCell,
  type PptxTableElement,
  type PptxTextBody,
} from "../../../lib/pptx";

interface Props {
  bytes: ArrayBuffer;
  name: string;
}

/** 幻灯片里没有显式指定颜色时的默认文字色（PowerPoint 的默认深墨色）。 */
const DEFAULT_INK = "#1A1A1A";

type State =
  | { status: "loading" }
  | { status: "ready"; doc: PptxDoc }
  | { status: "error"; message: string; tooLarge: boolean };

export default function PptxPreview({ bytes, name }: Props) {
  const t = useT();
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      try {
        setState({ status: "ready", doc: parsePptx(new Uint8Array(bytes)) });
      } catch (reason) {
        setState({
          status: "error",
          message: reason instanceof Error ? reason.message : String(reason),
          tooLarge: isTooLargeError(reason),
        });
      }
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [bytes]);

  const doc = state.status === "ready" ? state.doc : null;
  // 图片 URL：整份文档共用一张表（同一张 logo 在几十页上复用，每页各建一个 URL
  // 会在 100 页的演示文稿里造出几千个 objectURL）。卸载/换文件时一并撤销。
  const urls = useMemo(() => {
    if (!doc) return {} as Record<string, string>;
    const out: Record<string, string> = {};
    for (const [part, blob] of Object.entries(doc.images)) out[part] = URL.createObjectURL(blob);
    return out;
  }, [doc]);
  useEffect(
    () => () => {
      for (const url of Object.values(urls)) URL.revokeObjectURL(url);
    },
    [urls],
  );

  if (state.status === "loading") {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("正在解析幻灯片…", "Parsing slides…")}</p>;
  }
  if (state.status === "error") {
    return (
      <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
        {state.tooLarge
          ? t(
              "文档解压后体积过大（超过 128MB），侧栏无法预览，请下载后用桌面应用打开。",
              "This document expands beyond 128MB; download it and open it in a desktop app.",
            )
          : t(`无法解析幻灯片：${state.message}`, `Cannot parse slides: ${state.message}`)}
      </div>
    );
  }
  if (!doc || doc.slides.length === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("演示文稿里没有可显示的页面。", "No slides to show.")}</p>;
  }

  return (
    <div className="flex flex-col gap-3 px-2 py-2" data-name={name}>
      {doc.slides.map((slide) => (
        <SlidePage key={slide.index} slide={slide} doc={doc} urls={urls} />
      ))}
      {doc.truncated && (
        <p className="mx-auto mb-2 rounded-md bg-warn/10 px-2 py-1 text-[10.5px] text-warn">
          {t(`仅显示前 ${PPTX_MAX_SLIDES} 页。`, `Showing first ${PPTX_MAX_SLIDES} slides.`)}
        </p>
      )}
    </div>
  );
}

/** 一页。容器带 `@container`，子元素全部用 cqw 定位与定字号。 */
function SlidePage({ slide, doc, urls }: { slide: PptxSlide; doc: PptxDoc; urls: Record<string, string> }) {
  const t = useT();
  // 字号换算基准：页面宽度（磅）→ 1cqw 对应多少磅。
  const ptPerCqw = doc.width / 100;
  // 纵向坐标同样用 cqw 表达，所以要乘回纵横比：`1cqw` 是容器宽度的 1%，
  // 而 `y` 是页面高度的比例。漏了这一步，正文会按「宽度百分比」堆高，
  // 比页面本身还高，下半截被 `overflow-hidden` 裁掉（截图复现过）。
  const ratio = doc.height / doc.width;
  return (
    <section
      className="relative w-full overflow-hidden rounded-lg border border-line shadow-sm"
      style={{
        // 容器查询**必须显式写**，不能只靠 Tailwind 的 `@container` 工具类：
        // 少了 `container-type` 时 `cqw` 会退化成 `1vw`（视口宽度的百分之一），
        // 于是一个 380px 的侧栏里字号按 1440px 的屏幕算——比文本框还宽，
        // 正文整段被裁掉（截图复现过）。
        containerType: "inline-size",
        aspectRatio: `${doc.width} / ${doc.height}`,
        background: slide.background ?? "#FFFFFF",
      }}
      aria-label={t(`第 ${slide.index} 页`, `Slide ${slide.index}`)}
      data-slide={slide.index}
    >
      {slide.elements.map((el, i) => (
        <Element key={i} el={el} urls={urls} ptPerCqw={ptPerCqw} ratio={ratio} />
      ))}
      {slide.elements.length === 0 && (
        <p className="absolute inset-0 flex items-center justify-center text-[11px] text-[#8b949e]">
          {t("这一页没有可显示的内容。", "This slide has nothing to show.")}
        </p>
      )}
    </section>
  );
}

function Element({
  el,
  urls,
  ptPerCqw,
  ratio,
}: {
  el: PptxElement;
  urls: Record<string, string>;
  ptPerCqw: number;
  ratio: number;
}) {
  // 横轴：页面宽度的百分比。纵轴：页面高度的百分比，换算成 cqw（×纵横比）。
  const box = {
    left: `${el.x * 100}cqw`,
    top: `${el.y * ratio * 100}cqw`,
    width: `${el.w * 100}cqw`,
    height: `${el.h * ratio * 100}cqw`,
  } as const;

  if (el.kind === "image") {
    const url = urls[el.part];
    if (!url) return null;
    const [l, top, r, b] = el.crop;
    const cropped = l + top + r + b > 0;
    // `a:srcRect` 是「把源图的这四条边切掉，剩下的部分铺满这个框」。
    // 实现只能靠「把图放大到可见部分正好等于框、再按比例挪出去」——
    // `clip-path` 那条路只能处理四边等比的裁剪，实测 126 张图里 67 张带
    // `srcRect`，非对称的（`l="30431" t="7050" r="30948"`）会被裁偏。
    const scaleX = cropped ? 1 / Math.max(0.1, 1 - l - r) : 1;
    const scaleY = cropped ? 1 / Math.max(0.1, 1 - top - b) : 1;
    return (
      <div className="absolute overflow-hidden" style={box}>
        <img
          src={url}
          alt=""
          draggable={false}
          style={{
            position: "absolute",
            width: `${scaleX * 100}%`,
            height: `${scaleY * 100}%`,
            // 被切掉的那一段要落在框外，所以左边负多少个「源图比例」就往左挪多少。
            // **必须显式放开 max-width/max-height**：Tailwind preflight 给 `img` 设了
            // `max-width: 100%`，它会把这个放大后的宽度压回框宽，于是「裁剪」变成
            // 「整张图缩进框里」——实测只剩桌面壁纸那两条灰边。
            maxWidth: "none",
            maxHeight: "none",
            left: `${-l * scaleX * 100}%`,
            top: `${-top * scaleY * 100}%`,
            // PowerPoint 的 `blipFill` 默认就是 `stretch + fillRect`：裁剪后拉伸铺满。
            objectFit: "fill",
          }}
        />
      </div>
    );
  }

  if (el.kind === "shape") {
    return (
      <div
        className="absolute"
        style={{
          ...box,
          background: el.fill ?? "transparent",
          borderRadius: el.geometry === "roundRect" ? `${Math.min(el.w, el.h) * 12}cqw` : undefined,
          ...(el.geometry === "ellipse" ? { borderRadius: "50%" } : {}),
          ...(el.stroke
            ? { border: `${el.stroke.width / ptPerCqw}cqw solid ${el.stroke.color}` }
            : {}),
          boxSizing: "border-box",
        }}
      />
    );
  }

  if (el.kind === "table") {
    return <Table el={el} box={box} ptPerCqw={ptPerCqw} />;
  }

  return (
    <div
      // 文本框**不裁剪**：PowerPoint 里正文超出文本框大小时，字是画到框外的
      // （只有「溢出隐藏」这个显式设置才裁），我们照着做。裁掉的话，一份正常
      // 的稿子在侧栏里会莫名其妙少掉最后几行。
      className="absolute"
      style={{
        ...box,
        background: el.fill ?? "transparent",
        borderRadius: el.geometry === "roundRect" ? `${Math.min(el.w, el.h) * 12}cqw` : undefined,
        ...(el.stroke ? { outline: `${el.stroke.width / ptPerCqw}cqw solid ${el.stroke.color}` } : {}),
        ...(el.geometry === "ellipse" ? { borderRadius: "50%" } : {}),
        boxSizing: "border-box",
      }}
    >
      <TextBody body={el.body} ptPerCqw={ptPerCqw} />
    </div>
  );
}

function Table({ el, box, ptPerCqw }: { el: PptxTableElement; box: Record<string, string>; ptPerCqw: number }) {
  // 列宽按 `gridCol@w` 的比例分；跨列（`gridSpan`）的格子吃掉它占的那几列。
  // 行高按 `tr@h` 的比例分。都写成 flex 而不是 `<table>`：OOXML 的表格没有
  // 「表头」「边框」语义，只有每格的底色与文字，用 div 更直白。
  return (
    <div className="absolute" style={{ ...box, display: "flex", flexDirection: "column" }}>
      {el.rows.map((row, ri) => (
        <div key={ri} style={{ display: "flex", flexDirection: "row", flex: `${row.height} 1 0` }}>
          {cellsOf(el, ri).map(([col, span, cell], k) => (
            <div
              key={k}
              className="overflow-hidden"
              style={{
                width: `${spanWidth(el, col, span) * 100}%`,
                background: cell.fill ?? "transparent",
                boxSizing: "border-box",
              }}
            >
              <TextBody body={cell.body} ptPerCqw={ptPerCqw} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * 这一行里要画的格子，以及每一格在**网格里的起始列**。
 *
 * `gridSpan` 的语义是「这一格占 N 列，下一格从 ci+N 列开始」——所以列号要按 span
 * 累加，不能直接用 `cells` 数组下标。按下标算的话，第一个跨 2 列的格之后整行都左移，
 * 整表宽度超过 100%，右边溢出到框外。
 */
function cellsOf(el: PptxTableElement, row: number): Array<[number, number, PptxTableCell]> {
  const out: Array<[number, number, PptxTableCell]> = [];
  let column = 0;
  for (const cell of el.rows[row].cells) {
    if (!cell.merged) out.push([column, cell.span, cell]);
    // 被合并掉的格子（`hMerge`）不占新的一列，它本来就属于前一个跨列的格。
    if (!cell.merged) column += cell.span;
  }
  return out;
}

/** 从第 `from` 列起，跨 `span` 列的宽度（相对表格宽度）。 */
function spanWidth(el: PptxTableElement, from: number, span: number): number {
  const fallback = 1 / Math.max(1, el.cols.length);
  let total = 0;
  for (let i = from; i < from + span; i += 1) total += el.cols[i] ?? fallback;
  return total;
}

/** 正文：按段落/连续同样式分段，字号折算成 cqw。 */
function TextBody({ body, ptPerCqw }: { body: PptxTextBody; ptPerCqw: number }) {
  const [insTop, insRight, insBottom, insLeft] = body.insets;
  const justify = body.anchor === "ctr" ? "center" : body.anchor === "b" ? "flex-end" : "flex-start";
  const size = (pt: number) => `${(pt * body.scale) / ptPerCqw}cqw`;
  return (
    <div
      className="flex h-full w-full flex-col"
      style={{
        justifyContent: justify,
        padding: `${insTop / ptPerCqw}cqw ${insRight / ptPerCqw}cqw ${insBottom / ptPerCqw}cqw ${
          insLeft / ptPerCqw
        }cqw`,
        boxSizing: "border-box",
      }}
    >
      {body.paragraphs.map((p, i) => (
        <Paragraph key={i} p={p} size={size} ptPerCqw={ptPerCqw} wrap={body.wrap} />
      ))}
    </div>
  );
}

function Paragraph({
  p,
  size,
  ptPerCqw,
  wrap,
}: {
  p: PptxParagraph;
  size: (pt: number) => string;
  ptPerCqw: number;
  wrap: boolean;
}) {
  const lineHeight = p.lineHeightPt
    ? `${p.lineHeightPt / ptPerCqw}cqw`
    : p.lineHeight
      ? `${p.lineHeight}`
      : "1.25";
  return (
    <div
      style={{
        // 段落必须是 **block**（run 是行内 span）：flex 容器里每个 span 会变成
        // 不可断行的 flex item，一句话就撑满整行且不折行——正文整段被裁在
        // 文本框右边缘之外（截图复现过）。
        display: "block",
        marginLeft: `${p.level * 1.6}cqw`,
        marginTop: p.spaceBefore ? `${p.spaceBefore / ptPerCqw}cqw` : undefined,
        lineHeight,
        textAlign: p.align === "ctr" ? "center" : p.align === "r" ? "right" : p.align === "just" ? "justify" : "left",
        // 幻灯片里的长 URL / 长串不该把这一行挤出文本框。
        overflowWrap: "anywhere",
        whiteSpace: wrap ? "pre-wrap" : "pre",
      }}
    >
      {p.bullet ? <span style={{ marginRight: "0.5cqw" }}>{p.bullet}</span> : null}
      {p.runs.map((r, i) => (
        <span
          key={i}
          style={{
            fontSize: size(r.size ?? PPTX_DEFAULT_FONT_PT),
            // **不能写 `inherit`**：页面底色是文件自己的（通常白色），而 `inherit`
            // 一路继承到 `body`，深色主题下那是浅灰 —— 白纸上看白字。没写颜色的
            // run 用幻灯片里的默认墨色。
            color: r.color ?? DEFAULT_INK,
            fontWeight: r.bold ? 700 : undefined,
            fontStyle: r.italic ? "italic" : undefined,
            textDecoration:
              [r.underline ? "underline" : "", r.strike ? "line-through" : ""].filter(Boolean).join(" ") ||
              undefined,
            verticalAlign: r.baseline ? (r.baseline > 0 ? "super" : "sub") : undefined,
          }}
        >
          {r.text}
        </span>
      ))}
      {p.runs.every((r) => !r.text) ? <span style={{ fontSize: size(PPTX_DEFAULT_FONT_PT) }}>&nbsp;</span> : null}
    </div>
  );
}
