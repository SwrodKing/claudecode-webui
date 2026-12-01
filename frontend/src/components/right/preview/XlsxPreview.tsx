// Excel 预览：只读表格，多工作表用一排标签切换。
//
// 解析放在 effect 的 setTimeout(0) 里，先让「正在解析」渲染出来——大工作簿的
// sharedStrings 解析在手机上要几百毫秒，同步跑会让点击看起来像没反应。
//
// 渲染口径（目标「一眼看个大概」，不是还原 Excel）：
// - **只画横向行分隔线**，不画四边网格：200×50 的完整网格在侧栏里是一整片线，
//   内容反而看不见；
// - **单行截断 + 悬停看全文**（`title`）：长备注会把行撑成参差不齐的高矮条，
//   一屏就装不下几行；
// - 数字与日期右对齐、布尔居中，带 `tabular-nums`：量级和位数才对得齐；
// - 加粗只认文件里的字体（`styles.xml` 的 `<b/>`），**不按「第一行就是表头」猜**：
//   很多表的第一行是横跨全表的合并标题，按位置判会把它整条染成表头；
// - 上面再加一排列字母（A/B/C…），与 Excel 的位置一致，读的时候能报出「C 列」。
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { TOOLBAR_SLOT_ID } from "../FilePreview";
import { useT } from "../../../lib/i18n";
import { isTooLargeError } from "../../../lib/ooxml";
import {
  XLSX_MAX_COLS,
  XLSX_MAX_ROWS,
  parseXlsx,
  type XlsxCellStyle,
  type XlsxDoc,
  type XlsxImage,
  type XlsxMerge,
  type XlsxSheet,
} from "../../../lib/xlsx";

interface Props {
  bytes: ArrayBuffer;
  name: string;
}

type State =
  | { status: "loading" }
  | { status: "ready"; doc: XlsxDoc }
  | { status: "error"; message: string; tooLarge: boolean };

/**
 * 合并区域的索引表：`左上角 → 跨度`，以及 `被覆盖格 → 左上角`。
 *
 * 一次性建好，渲染时每格只查一次表；逐格扫 merges 的话 200×50 是 1 万次 × N 个区域。
 *
 * **只有左上格真有内容时才让出跨度**：合并区域里除左上格外在 Excel 里通常是空的，
 * 但程序生成的文件常常留着值（实测一份排班表，合并之外的格子里还有内容）。一律
 * 按合并裁掉的话，那些内容就从预览里消失了——这正是「表格内容会丢」的来源之一。
 * 左上格为空、被覆盖的格有值时，反过来保留那一格的内容，合并只当背景。
 */
function mergeIndex(merges: XlsxMerge[], sheet: XlsxSheet, cols: number) {
  const origin = new Map<string, { rowSpan: number; colSpan: number }>();
  const covered = new Set<string>();
  const rows = sheet.rows.length;
  for (const m of merges) {
    if (m.r1 >= rows || m.c1 >= cols) continue;
    const rowSpan = Math.min(m.r2, rows - 1) - m.r1 + 1;
    const colSpan = Math.min(m.c2, cols - 1) - m.c1 + 1;
    if (rowSpan < 1 || colSpan < 1) continue;
    const head = sheet.rows[m.r1]?.[m.c1] ?? "";
    if (head !== "") {
      // 左上格有内容：按合并显示，被覆盖的格只有在**自己也非空**时才留下。
      origin.set(`${m.r1}:${m.c1}`, { rowSpan, colSpan });
      for (let r = m.r1; r <= m.r1 + rowSpan - 1; r += 1) {
        for (let c = m.c1; c <= m.c1 + colSpan - 1; c += 1) {
          if (r === m.r1 && c === m.c1) continue;
          if ((sheet.rows[r]?.[c] ?? "") !== "") continue;
          covered.add(`${r}:${c}`);
        }
      }
    }
    // 左上格为空：这个合并不画跨度，每一格照常显示自己的值（空就是空）。
  }
  return { origin, covered };
}

/**
 * 当前是不是深色主题：读 `<html data-theme>`，并跟着它变化重渲染。
 *
 * 直接读一次不够——用户随时可能切主题，而单元格文字色要在深/浅底下取不同的值。
 * 这里用一个 MutationObserver 盯属性，开销只有一次属性变化（切主题才发生）。
 */
function useIsDarkTheme(): boolean {
  const read = () =>
    typeof document !== "undefined" && document.documentElement.dataset.theme === "dark";
  const [dark, setDark] = useState(read);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const observer = new MutationObserver(() => setDark(root.dataset.theme === "dark"));
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    setDark(root.dataset.theme === "dark");
    return () => observer.disconnect();
  }, []);
  return dark;
}

/**
 * 单元格对齐：文件里写了就用文件的对齐，没写时按类型猜（数字/日期右、布尔居中）。
 *
 * Excel 的 `general` 就是这个语义——数字靠右、文本靠左。所以「文件没指定」不能
 * 一律左对齐，否则金额列全是左对齐，位数对不齐。
 */
function alignClass(align: XlsxCellStyle["align"], kind: string): string {
  if (align === "left") return "text-left";
  if (align === "center") return "text-center";
  if (align === "right") return "text-right";
  if (kind === "number" || kind === "date") return "text-right";
  if (kind === "bool") return "text-center";
  return "text-left";
}

/** 垂直对齐：Excel 默认底部对齐，与 `align-top` 那一套不同。 */
function valignClass(valign: XlsxCellStyle["valign"]): string {
  if (valign === "top") return "align-top";
  if (valign === "middle") return "align-middle";
  return "align-bottom";
}

/**
 * 单元格的内联样式：填充色、文字色。
 *
 * 为什么不用 class：颜色是文件里的任意值（几千种组合），Tailwind 的 JIT 扫不到，
 * 只能内联。`color` 与 `background` 分开给，缺一项就不写——不覆盖主题令牌。
 *
 * **对比度要兜一道**：文件里的底色常常是深色（黑底表头很常见），而文字色要么没写
 * （沿用界面的深色文字）、要么本身就是深色，画出来就是黑底黑字、一个字都读不出来。
 * 所以按最终底色算相对亮度，深底强制用浅字，浅底强制用深字——除非文件自己给了
 * 一个与底色拉得开的颜色（那样才尊重原意）。
 */
function cellInlineStyle(style: XlsxCellStyle | null, dark: boolean): CSSProperties | undefined {
  if (!style) return undefined;
  const out: CSSProperties = {};
  const fill = style.fill;
  if (fill) out.background = fill;
  if (style.colorAuto) {
    // **自动反色槽位**：`lt1`/`dk1` 表达的是「与底色相反的那个颜色」，不是字面值。
    // 文件里写 `theme="1"`（白）配浅灰底是常见写法（表头一行七种底色都用同一个
    // 字体），照抄白色就得到一行看不见的字——Excel / WPS 都会自动翻成深色。
    out.color = readableInk(fill || "#ffffff", dark);
  } else if (style.color) {
    // 文件指定了具体颜色：分得开就尊重原意（深底上按需提亮），分不开才换掉。
    out.color = fill && contrastTooLow(fill, style.color)
      ? readableInk(fill, dark)
      : liftOnDark(style.color, fill);
  } else if (fill) {
    // 没指定文字色：底色深浅决定用深字还是浅字，否则深底会吃掉继承来的深色文字。
    out.color = readableInk(fill, dark);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 相对亮度（WCAG 的 sRGB 近似），只用来判断深浅。 */
function luminance(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return 1;
  const n = parseInt(m[1], 16);
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** 两个颜色的对比度是否低到读不出来（WCAG AA 的 4.5 太严，这里取 3）。 */
function contrastTooLow(a: string, b: string): boolean {
  const la = luminance(a);
  const lb = luminance(b);
  const ratio = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  return ratio < 3;
}

/**
 * 在这个底色上读得清的文字色。
 *
 * 深底用近白、浅底用近黑，分界取 0.3。取值要覆盖两类易错的中灰：
 * `#C9C9C9`（相对亮度 0.57）是**浅灰**，必须配深字——按 0.35 的旧阈值它被
 * 判成深底、配了白字，整行几乎读不出来；而 `#FF4747`（0.28）这种饱和红才该走白字。
 */
function readableInk(fill: string, _dark: boolean): string {
  return luminance(fill) < 0.3 ? "#ffffff" : "#1a1a1a";
}

/** 文字色的相对亮度低于这个值就算「在深底上读不清」，需要提亮。 */
const LIFT_MIN_LUMINANCE = 0.45;
/** 提亮的目标 HSL 明度：0.55 大约是「深底上能看清的暗金」。 */
const LIFT_TARGET_LIGHTNESS = 0.55;

/**
 * 深色底上的文字要提亮一档。
 *
 * 文件里的标题常用暗金色（`#E2AA00`、`#BF9000`）压在深色底上——那是给白底准备的
 * 色值，直接搬到深底上就是一团发黑的土黄。亮度抬到至少 0.55（HSL 的 L，不是
 * 相对亮度）、色相不变，读起来才是金色而不是土褐。
 */
function liftOnDark(color: string, fill: string): string {
  if (!fill || luminance(fill) >= 0.3) return color;
  // 已经够亮就不动它（避免把本来就浅的灰字再洗白）。
  if (luminance(color) >= LIFT_MIN_LUMINANCE) return color;
  const rgb = /^#?([0-9a-f]{6})$/i.exec(color);
  if (!rgb) return color;
  const n = parseInt(rgb[1], 16);
  const [h, s, l] = rgbToHsl([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
  return hslToHex(h, Math.min(1, s * 1.05), Math.max(l, LIFT_TARGET_LIGHTNESS));
}

function rgbToHsl([r, g, b]: [number, number, number]): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let r: number;
  let g: number;
  let b: number;
  if (s === 0) {
    r = l;
    g = l;
    b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue(p, q, h + 1 / 3);
    g = hue(p, q, h);
    b = hue(p, q, h - 1 / 3);
  }
  const to = (v: number) => Math.round(v * 255).toString(16).padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`;
}

/**
 * 把子节点渲染到预览顶栏的插槽里。
 *
 * 插槽节点在首帧可能还没挂上（预览内容先于顶栏测量），所以挂载后再查一次；
 * 找不到就什么也不渲染——按钮丢了也不该让整张表崩掉。
 */
function ToolbarSlot({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setHost(document.getElementById(TOOLBAR_SLOT_ID));
  }, []);
  return host ? createPortal(children, host) : null;
}

/** 「适应宽度」的图标：左右两个箭头夹着中间一条竖线。 */
function IconFit({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M2 8h12M2 8l2.5-2.5M2 8l2.5 2.5M14 8l-2.5-2.5M14 8l-2.5 2.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 图片实际跨几行/几列。
 *
 * 不能直接用 `r2 - r1 + 1`：那个范围里可能有格子已经被合并区域或别的图片占掉、
 * 渲染时是 `return null` 的，`rowSpan` 就会比实际渲染出的行数多，整张表往下错位。
 * 所以按「这一行里还有几个格子属于我」来数，并夹到至少 1。
 */
function imageSpan(image: XlsxImage, covered: Set<string>): { rows: number; cols: number } {
  const cols = image.c2 - image.c1 + 1;
  let rows = 0;
  for (let r = image.r1; r <= image.r2; r += 1) {
    let cells = 0;
    for (let c = image.c1; c <= image.c2; c += 1) {
      if (r === image.r1 && c === image.c1) continue;
      if (!covered.has(`${r}:${c}`)) cells += 1;
    }
    // 这一行只要还有「归图片」的格子，图片就还得占这一行。
    if (cells > 0 || r === image.r1) rows += 1;
    else break;
  }
  return { rows: Math.max(1, rows), cols: Math.max(1, cols) };
}

/** 图片格至少给这么高：锚在单行上时行高只有 18px，图会压成一条线。 */
const IMAGE_MIN_HEIGHT = 120;

/** 图片格的高度：按它跨的行数算，再夹一个下限。 */
function imageHeight(image: XlsxImage, rowHeights: number[]): number {
  let sum = 0;
  for (let r = image.r1; r <= image.r2; r += 1) sum += rowHeights[r] ?? 18;
  return Math.max(IMAGE_MIN_HEIGHT, sum);
}

function SheetTable({ sheet }: { sheet: XlsxSheet }) {
  const t = useT();
  const isDark = useIsDarkTheme();
  const cols = useMemo(() => {
    const fromRows = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
    const fromMerges = sheet.merges.reduce((max, m) => Math.max(max, m.c2 + 1), 0);
    return Math.max(fromRows, fromMerges);
  }, [sheet]);
  const { origin, covered } = useMemo(
    () => mergeIndex(sheet.merges, sheet, cols),
    [sheet, cols],
  );
  // 图片按「左上角落在哪一格」索引：渲染时那一格直接画图，并把被它盖住的格子
  // 从渲染里去掉（否则图片下面的数字会从图缝里透出来）。
  const imagesByCell = useMemo(() => {
    const map = new Map<string, XlsxImage>();
    for (const img of sheet.images ?? []) map.set(`${img.r1}:${img.c1}`, img);
    return map;
  }, [sheet]);
  const imageCovered = useMemo(() => {
    const set = new Set<string>();
    for (const img of sheet.images ?? []) {
      for (let r = img.r1; r <= img.r2; r += 1) {
        for (let c = img.c1; c <= img.c2; c += 1) {
          if (r === img.r1 && c === img.c1) continue;
          set.add(`${r}:${c}`);
        }
      }
    }
    return set;
  }, [sheet]);
  // 每张图的 span 只算一次（渲染 200×50 时逐格调 imageSpan 会白跑几万次）。
  const imageSpans = useMemo(() => {
    const map = new Map<string, { rows: number; cols: number }>();
    for (const img of sheet.images ?? []) {
      map.set(`${img.r1}:${img.c1}`, imageSpan(img, covered));
    }
    return map;
  }, [sheet, covered]);
  // 「适应宽度」：整张表按列宽算出来的总宽，超过面板就等比缩小。手机上这是唯一
  // 能一眼看全一屏的办法——不缩的话 A4 横向的表只能看到两三列。
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const naturalWidth = useMemo(() => {
    let sum = 0;
    for (let c = 0; c < cols; c += 1) sum += sheet.colWidths[c] ?? 72;
    return sum;
  }, [sheet, cols]);
  // `null` = 还没决定过（首帧测量之前），用智能默认；用户点过就固定下来。
  const [fitChoice, setFitChoice] = useState<boolean | null>(null);
  const [availWidth, setAvailWidth] = useState(0);
  // 用 callback ref 而不是 `useEffect(..., [])` 里读 `wrapRef.current`：
  // 空表时这个组件会提前 return（滚动容器根本没挂），而 effect 已经跑过一次、
  // 之后不会再跑——那样永远量不到宽度，`fitScale` 恒为 1，「适应宽度」永远不生效。
  // callback ref 在节点真正挂上/摘下时各调一次，测量与订阅都跟着它走。
  const cleanupRef = useRef<(() => void) | null>(null);
  const measureRef = useCallback((el: HTMLDivElement | null) => {
    wrapRef.current = el;
    if (!el) {
      setAvailWidth(0);
      return;
    }
    const measure = () => setAvailWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // 断开由下一次回调或卸载时的 cleanup 负责；这里把 observer 挂在元素上，
    // 免得再引一个 state 让整表重渲染。
    cleanupRef.current = () => observer.disconnect();
  }, []);
  useEffect(() => () => cleanupRef.current?.(), []);
  // 缩到面板宽度需要多少比例。
  const fitScale = availWidth > 0 && naturalWidth > availWidth ? availWidth / naturalWidth : 1;
  // **智能默认**：缩得下去又还读得清（≥0.55）就默认缩放，一屏看全；否则按原尺寸
  // 横向滚动——缩到 0.3 时字只有 3px，看得全也没用。用户点过按钮就照他选的来。
  const fitWidth = fitChoice ?? fitScale >= 0.55;
  const scale = fitWidth ? Math.max(0.2, fitScale) : 1;
  const scaled = scale < 1;

  if (sheet.rows.length === 0 || cols === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("这个工作表是空的。", "This worksheet is empty.")}</p>;
  }

  return (
    <div className="flex min-h-0 flex-col">
      {/* 「适应宽度」挂到预览顶栏（`FilePreview` 的插槽），与文件名、尺寸同一排。 */}
      <ToolbarSlot>
        <button
          type="button"
          onClick={() => setFitChoice(!fitWidth)}
          aria-pressed={fitWidth}
          title={t("整表缩放到面板宽度", "Scale the whole sheet to the panel width")}
          className={`rounded-md p-1.5 text-[11px] ${
            fitWidth ? "text-brand" : "text-muted hover:bg-black/5 hover:text-ink dark:hover:bg-white/5"
          }`}
        >
          <IconFit size={14} />
        </button>
      </ToolbarSlot>
      <div ref={measureRef} className="overflow-x-auto px-2 pb-2">
        <table
          className="border-collapse"
          style={{
            // 缩放走 zoom：文字、边框、内边距一起缩，不会像 transform 那样把布局撑出边界。
            zoom: scaled ? scale : undefined,
            // 固定布局下必须给出总宽，否则 colgroup 的宽度会被平均分配（列宽就废了）。
            width: naturalWidth,
            fontSize: 11.5,
            lineHeight: 1.35,
            tableLayout: "fixed",
          }}
        >
          <colgroup>
            {Array.from({ length: cols }, (_, c) => (
              <col key={c} style={{ width: sheet.colWidths[c] ?? 72 }} />
            ))}
          </colgroup>
          <tbody>
            {sheet.rows.map((row, r) => (
              <tr key={r}>
                {Array.from({ length: cols }, (_, c) => {
                  const key = `${r}:${c}`;
                  if (covered.has(key) || imageCovered.has(key)) return null;
                  const image = imagesByCell.get(key);
                  const span = origin.get(key);
                  const text = row[c] ?? "";
                  // 加粗只认文件里的字体，不按行号猜：第一行常常是跨列的合并标题。
                  const style = sheet.styles[r]?.[c] ?? null;
                  const kind = sheet.kinds[r]?.[c] ?? "text";
                  // 换行由文件说了算（`wrapText`）：没有这个属性时 Excel 也只有一行、
                  // 超出列宽就压掉，所以这里同样截断。有换行时按 `\n` 真正折行——
                  // 「1\n沈一鸣」这种日期+姓名的格子不折行就会挤成「1 沈一鸣」。
                  const wrap = style?.wrap === true;
                  return (
                    <td
                      key={c}
                      colSpan={image ? (imageSpans.get(key)?.cols ?? 1) : span?.colSpan}
                      rowSpan={image ? (imageSpans.get(key)?.rows ?? 1) : span?.rowSpan}
                      title={text || undefined}
                      style={{
                        ...cellInlineStyle(style, isDark),
                        height: image ? imageHeight(image, sheet.rowHeights) : (sheet.rowHeights[r] ?? 18),
                        fontSize: style?.fontSize ? `${(style.fontSize * 96) / 72}px` : undefined,
                        fontStyle: style?.italic ? "italic" : undefined,
                      }}
                      className={`border border-line-strong/50 tabular-nums ${image ? "overflow-hidden p-0" : "px-1 py-0"} ${
                        wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "overflow-hidden text-ellipsis whitespace-nowrap"
                      } ${style?.bold ? "font-semibold" : ""} ${
                        style?.color || style?.fill ? "" : style?.bold ? "text-ink" : "text-ink-2"
                      } ${alignClass(style?.align ?? "general", kind)} ${valignClass(style?.valign ?? "bottom")}`}
                    >
                      {image ? (
                        // `h-full` 在 table-cell 里拿不到确定高度（单元格高度来自行高，
                        // 不是显式 height），会被算成 0——图片就只剩一块空白。
                        // 用 `max-w/max-h` + `object-contain`：按原始比例塞满格子。
                        <img
                          src={image.src}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          className="block max-w-full object-contain"
                          style={{ maxHeight: imageHeight(image, sheet.rowHeights), width: "auto" }}
                        />
                      ) : (
                        text || "\u00A0"
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function XlsxPreview({ bytes, name }: Props) {
  const t = useT();
  const [state, setState] = useState<State>({ status: "loading" });
  const [active, setActive] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    setActive(0);
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      try {
        const doc = parseXlsx(new Uint8Array(bytes));
        setState({ status: "ready", doc });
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

  if (state.status === "loading") {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("正在解析表格…", "Parsing spreadsheet…")}</p>;
  }
  if (state.status === "error") {
    return (
      <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
        {state.tooLarge
          ? t(
              "文档解压后体积过大（超过 128MB），侧栏无法预览，请下载后用桌面应用打开。",
              "This document expands beyond 128MB; download it and open it in a desktop app.",
            )
          : t(`无法解析表格：${state.message}`, `Cannot parse spreadsheet: ${state.message}`)}
      </div>
    );
  }

  const sheets = state.doc.sheets;
  if (sheets.length === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("工作簿里没有可显示的工作表。", "No visible worksheet.")}</p>;
  }
  const sheet = sheets[Math.min(active, sheets.length - 1)];

  return (
    <div className="min-h-full pb-[calc(env(safe-area-inset-bottom,0px)+8px)]" data-name={name}>
      {sheets.length > 1 && (
        <div className="sticky top-0 z-10 flex flex-wrap gap-1 border-b border-line bg-panel px-2 py-1.5">
          {sheets.map((item, i) => (
            <button
              key={`${item.name}-${i}`}
              type="button"
              onClick={() => setActive(i)}
              aria-pressed={i === active}
              className={`max-w-[12rem] truncate rounded-md px-2 py-0.5 text-[11px] ${
                i === active ? "bg-brand/12 text-brand" : "text-muted hover:bg-black/5 hover:text-ink"
              }`}
            >
              {item.name}
            </button>
          ))}
        </div>
      )}

      <SheetTable sheet={sheet} />

      {sheet.truncated && (
        <p className="mx-3 mb-3 mt-1 rounded-md bg-warn/10 px-2 py-1 text-[10.5px] text-warn">
          {t(
            `仅显示前 ${XLSX_MAX_ROWS} 行 / ${XLSX_MAX_COLS} 列，其余请下载查看。`,
            `Showing first ${XLSX_MAX_ROWS} rows / ${XLSX_MAX_COLS} columns; download for the rest.`,
          )}
        </p>
      )}
    </div>
  );
}
