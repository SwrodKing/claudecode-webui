// 表格渲染：把解析出来的 `XlsxSheet` 画成一张可读、可选中、可复制的表。
//
// 从 `XlsxPreview` 拆出来的唯一理由是 **csv / tsv 也要用它**：分隔符文件读出来
// 同样是一张二维表，另写一份渲染会立刻出现两套口径（一个修了列字母、另一个没修）。
// 这里不认识文件格式，只认识 `XlsxSheet`。
//
// 渲染口径（目标「一眼看个大概」，不是还原 Excel）：
// - **只画横向行分隔线**，不画四边网格：200×50 的完整网格在侧栏里是一整片线，
//   内容反而看不见。文件自己画了边框的地方按文件画（粗线是结构信息）；
// - **单行截断 + 悬停看全文**（`title`）：长备注会把行撑成参差不齐的高矮条，
//   一屏就装不下几行；
// - 数字与日期右对齐、布尔居中，带 `tabular-nums`：量级和位数才对得齐；
// - 加粗只认文件里的字体（`styles.xml` 的 `<b/>`），**不按「第一行就是表头」猜**：
//   很多表的第一行是横跨全表的合并标题，按位置判会把它整条染成表头；
// - 上面一排列字母、左边一列行号，按 **Excel 的坐标**报（C12），与文件对话时
//   可以直接这么说；
// - 点选/拖选之后可复制成 TSV（粘进 Excel / 飞书表格就是一张表）。
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { TOOLBAR_SLOT_ID } from "../FilePreview";
import { useT } from "../../../lib/i18n";
import type { XlsxCellStyle, XlsxImage, XlsxMerge, XlsxSheet } from "../../../lib/xlsx";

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

/**
 * 这三个图标收 `className`（与 `common/Icons` 的 `Props` 同一口径），触屏上靠
 * `pointer-coarse:h-4 pointer-coarse:w-4` 覆盖 SVG 自带的 `width/height` 属性。
 */
/** 「适应宽度」的图标：左右两个箭头夹着中间一条竖线。 */
function IconFit({ size = 14, className = "" }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden className={className}>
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

/** 「复制选区」的图标：两片叠起来的纸。 */
function IconCopy({ size = 14, className = "" }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden className={className}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** 复制成功后的对勾（只出现一瞬，替代按钮内容给出反馈）。 */
function IconCheck({ size = 14, className = "" }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden className={className}>
      <path d="M3 8.5l3.5 3.5L13 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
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

/** 行号列宽（px）。表头与冻结列的 left 偏移都要加它。 */
const ROW_NUMBER_WIDTH = 34;

/**
 * 表头行高（px）。冻结行算 `sticky top` 时要加它，所以它必须**等于真实高度**：
 * 表头是 `text-[10px]` + `py-0`，自然高度是 15px（13.5 行高 + 上下边框各 1px 不到）。
 * 写成一个常量并把表头锁死成这个高度，两边才不会差几像素——差 3px 就是
 * 「冻结的第一行被表头压掉半截」，而那种错位看起来像渲染 bug。
 */
const HEAD_ROW_HEIGHT = 16;

/** 前 `count` 项之和（列宽 / 行高）。冻结列的 left 偏移、冻结行的 top 偏移都用它。 */
function sumWidth(values: number[], count: number): number {
  let sum = 0;
  for (let i = 0; i < count; i += 1) sum += values[i] ?? 0;
  return sum;
}

/** 图片格的高度：按它跨的行数算，再夹一个下限。 */
function imageHeight(image: XlsxImage, rowHeights: number[]): number {
  let sum = 0;
  for (let r = image.r1; r <= image.r2; r += 1) sum += rowHeights[r] ?? 18;
  return Math.max(IMAGE_MIN_HEIGHT, sum);
}

/** 列号（1 起）→ 列字母（A、AB）。表头与「复制为 TSV」的坐标提示共用。 */
function columnLetter(index: number): string {
  let n = index;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * 边框 → 内联样式。
 *
 * 为什么不能只画统一的细线：文件里的粗边框/无边框是**结构信息**——「表头下面一条
 * 粗线」把标题区和数据区分开，「这张表没有外框」说明它只是草稿。一律画同一条
 * 细线等于把分区抹平，表格读起来就只剩一片网格。
 *
 * 线宽档位 1/2/3 → 1px/2px/3px；颜色缺省时用界面线条色（`currentColor` 会跟着
 * 主题走，文件里没指定颜色时这是唯一正确的选择）。
 */
function borderStyle(borders: XlsxCellStyle["borders"] | undefined): CSSProperties {
  if (!borders) return {};
  const out: Record<string, string> = {};
  for (const side of ["top", "right", "bottom", "left"] as const) {
    const edge = borders[side];
    if (!edge) continue;
    out[`border${side[0].toUpperCase()}${side.slice(1)}`] = `${edge.w}px solid ${edge.c || "var(--color-line-strong, #d4d4d8)"}`;
  }
  return out as CSSProperties;
}

/** 选区：网格下标，含端点。`null` 表示没有选区。 */
interface Selection {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

/** 把选区内的值拼成 TSV（粘进 Excel / 飞书表格就是一张表）。 */
function selectionToTsv(sheet: XlsxSheet, sel: Selection): string {
  const lines: string[] = [];
  for (let r = sel.r1; r <= sel.r2; r += 1) {
    const row = sheet.rows[r] ?? [];
    const cells: string[] = [];
    for (let c = sel.c1; c <= sel.c2; c += 1) {
      // TSV 里不能出现制表符与换行：Excel 粘回去会把一格拆成两格。
      cells.push((row[c] ?? "").replace(/[\t\r\n]+/g, " "));
    }
    lines.push(cells.join("\t"));
  }
  return lines.join("\n");
}

/** 选区里第一格的值（「看完整值」那条信息用）。 */
function selectionValue(sheet: XlsxSheet, sel: Selection): string {
  return sheet.rows[sel.r1]?.[sel.c1] ?? "";
}

export function SheetTable({ sheet }: { sheet: XlsxSheet }) {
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

  // 选区：点一格定锚，拖到另一格就是一片。`dragging` 只用来区分「拖选」与
  // 「点在选区外重新开始」——按下时不清掉锚点，否则永远拖不出一片。
  const [sel, setSel] = useState<Selection | null>(null);
  const dragging = useRef(false);
  // 复制成功的那一瞬间给个反馈：表格里没有别的地方能告诉用户「按下去了」。
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // 拖选要跟着鼠标走：`mouseup` 只落在按下的那个格子里，拖出表格就收不到。
  useEffect(() => {
    const stop = () => { dragging.current = false; };
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);

  // 归一化成「左上 → 右下」：反向拖选时锚点在右下，直接拿去切片会得到空区域。
  const norm = useMemo<Selection | null>(() => {
    if (!sel) return null;
    return {
      r1: Math.min(sel.r1, sel.r2),
      c1: Math.min(sel.c1, sel.c2),
      r2: Math.max(sel.r1, sel.r2),
      c2: Math.max(sel.c1, sel.c2),
    };
  }, [sel]);

  const cellDown = (r: number, c: number, e: React.MouseEvent) => {
    // 只认左键：右键/中键不该改选区。
    if (e.button !== 0) return;
    dragging.current = true;
    setSel({ r1: r, c1: c, r2: r, c2: c });
  };

  // 用 `onMouseOver` 而不是 `onMouseEnter`：后者是 React 合成的「进入本元素」事件，
  // 依赖 relatedTarget 的判定，在拖选里逐格划过时容易漏（实测真实浏览器里拖不动）。
  // `onMouseOver` 会冒泡、每格都触发，代价只是多几次 setState——同值更新会被 React
  // 合并掉，不产生额外渲染。
  const cellOver = (r: number, c: number) => {
    if (!dragging.current) return;
    setSel((prev) => (prev && (prev.r2 !== r || prev.c2 !== c) ? { ...prev, r2: r, c2: c } : prev));
  };

  const copySelection = async () => {
    if (!norm) return;
    const text = selectionToTsv(sheet, norm);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // 非安全上下文（http + 非 localhost）里 clipboard 不可用。退回 execCommand，
      // 仍然失败就什么也不做——总比弹一个用户无法处理的错误好。
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
        setCopied(true);
      } catch {
        /* 复制不了就算了，用户还能下载原文件 */
      }
      area.remove();
    }
  };

  if (sheet.rows.length === 0 || cols === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("这个工作表是空的。", "This worksheet is empty.")}</p>;
  }

  const frozenRows = Math.min(sheet.frozen.rows, sheet.rows.length);
  const frozenCols = Math.min(sheet.frozen.cols, cols);
  // 表头行（列字母）与行号列要一起钉：只钉列字母不钉行号时，横向滚动会让
  // 「第几行」跟着跑掉，报坐标就没法报了。
  const cornerClass =
    "select-none border border-line-strong/40 bg-panel px-1 text-[10px] font-normal text-faint";
  const headClass =
    "sticky top-0 z-10 select-none border border-line-strong/40 bg-panel px-1 text-[10px] font-normal text-faint";
  // 表头锁成固定高度：冻结行的 `top` 是拿 `HEAD_ROW_HEIGHT` 算的，两边必须一致。
  const headStyle = { height: HEAD_ROW_HEIGHT, lineHeight: `${HEAD_ROW_HEIGHT - 2}px` } as const;
  const selected = (r: number, c: number) =>
    norm !== null && r >= norm.r1 && r <= norm.r2 && c >= norm.c1 && c <= norm.c2;

  return (
    <div className="flex min-h-0 flex-col">
      {/* 「适应宽度」与「复制选区」挂到预览顶栏（`FilePreview` 的插槽），与文件名同一排。 */}
      <ToolbarSlot>
        {norm && (
          <>
            {/* 选区的坐标与内容：长文本会被截断，这里给出完整值（`title` 悬停也能看，
                但手机上悬停不成立）。坐标按 **Excel 的写法**（C12）报，与文件对话时
                可以直接说「C12 那格」。 */}
            <span
              className="max-w-[10rem] truncate px-1 text-[10.5px] text-faint pointer-coarse:max-w-[12rem] pointer-coarse:text-[11.5px]"
              title={selectionValue(sheet, norm)}
            >
              {`${columnLetter(sheet.colNumbers[norm.c1] ?? norm.c1 + 1)}${sheet.rowNumbers[norm.r1] ?? norm.r1 + 1}`}
              {norm.r1 !== norm.r2 || norm.c1 !== norm.c2
                ? `:${columnLetter(sheet.colNumbers[norm.c2] ?? norm.c2 + 1)}${sheet.rowNumbers[norm.r2] ?? norm.r2 + 1}`
                : ""}
            </span>
            <button
              type="button"
              onClick={() => void copySelection()}
              title={t("复制选区（制表符分隔，可直接粘进表格）", "Copy selection (tab-separated)")}
              className="rounded-md p-1.5 text-[11px] text-muted hover:bg-black/5 hover:text-ink dark:hover:bg-white/5 pointer-coarse:p-2"
            >
              {copied ? (
                <IconCheck size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
              ) : (
                <IconCopy size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
              )}
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => setFitChoice(!fitWidth)}
          aria-pressed={fitWidth}
          title={t("整表缩放到面板宽度", "Scale the whole sheet to the panel width")}
          className={`rounded-md p-1.5 text-[11px] pointer-coarse:p-2 ${
            fitWidth ? "text-brand" : "text-muted hover:bg-black/5 hover:text-ink dark:hover:bg-white/5"
          }`}
        >
          <IconFit size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
        </button>
      </ToolbarSlot>
      {/*
        这一层**不能设任何 overflow**，滚动交给外面那层（`FilePreview` 的
        `dsh-scroll overflow-auto`）。
        为什么：CSS 里给一个轴设 `auto` 会让另一个轴从 `visible` 变成 `auto`，
        于是这一层成了「纵向滚动容器」——但它自己并不滚（高度由内容决定），
        `position: sticky` 的参照就落在它身上，表头**完全不会钉住**（实测滚 400px
        之后表头跑到视口外 301px 处）。sticky 只对**真正的滚动祖先**生效，所以中间
        不能夹一层带 overflow 的盒子。
        横向溢出同样由外层处理：表格是 `tableLayout: fixed` + 显式总宽，溢出时外层
        会出现横向滚动条，表头与行号列各自 sticky 钉住。
      */}
      <div ref={measureRef} className="px-2 pb-2">
        <table
          className="border-collapse"
          style={{
            // 缩放走 zoom：文字、边框、内边距一起缩，不会像 transform 那样把布局撑出边界。
            zoom: scaled ? scale : undefined,
            // 固定布局下必须给出总宽，否则 colgroup 的宽度会被平均分配（列宽就废了）。
            width: naturalWidth + ROW_NUMBER_WIDTH,
            fontSize: 11.5,
            lineHeight: 1.35,
            tableLayout: "fixed",
          }}
        >
          <colgroup>
            {/* 行号列：报坐标时要能说「第 12 行」，横向滚动之后也不该跑掉。 */}
            <col style={{ width: ROW_NUMBER_WIDTH }} />
            {Array.from({ length: cols }, (_, c) => (
              <col key={c} style={{ width: sheet.colWidths[c] ?? 72 }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              {/* 左上角空白格：钉住时既不滚走也不该显示内容。 */}
              <th scope="col" style={headStyle} className={`${cornerClass} sticky left-0 top-0 z-30`} />
              {Array.from({ length: cols }, (_, c) => (
                <th
                  key={c}
                  scope="col"
                  // 冻结列要用 sticky left 钉住；left 偏移要连行号列一起算。
                  style={{
                    ...headStyle,
                    ...(c < frozenCols ? { left: ROW_NUMBER_WIDTH + sumWidth(sheet.colWidths, c) } : {}),
                  }}
                  className={`${headClass} ${c < frozenCols ? "z-20" : ""} ${
                    norm && c >= norm.c1 && c <= norm.c2 ? "bg-brand/12 text-brand" : ""
                  } text-center`}
                >
                  {/* 列字母按 **Excel 列号** 取，不是网格下标：空列被剔掉之后
                      两者不同，按网格下标会报错列名。 */}
                  {columnLetter(sheet.colNumbers[c] ?? c + 1)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, r) => (
              <tr key={r}>
                <th
                  scope="row"
                  // 冻结行用 sticky top 钉住，偏移要把表头那一行的高度算进去。
                  style={r < frozenRows ? { top: HEAD_ROW_HEIGHT + sumWidth(sheet.rowHeights, r) } : undefined}
                  className={`${cornerClass} sticky left-0 text-right ${r < frozenRows ? "z-20" : "z-10"} ${
                    norm && r >= norm.r1 && r <= norm.r2 ? "bg-brand/12 text-brand" : ""
                  }`}
                >
                  {sheet.rowNumbers[r] ?? r + 1}
                </th>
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
                  const border = borderStyle(style?.borders);
                  // 文件没画边框的那一侧退回一条淡线：整张表没有网格线会看不出
                  // 哪一列是列（列宽是文件给的，未必对齐），但比淡线更深就会盖过
                  // 文件自己的粗边框。
                  const fallbackBorder = !border || Object.keys(border).length === 0;
                  const isSel = selected(r, c);
                  const inFrozenCol = c < frozenCols;
                  const inFrozenRow = r < frozenRows;
                  return (
                    <td
                      key={c}
                      colSpan={image ? (imageSpans.get(key)?.cols ?? 1) : span?.colSpan}
                      rowSpan={image ? (imageSpans.get(key)?.rows ?? 1) : span?.rowSpan}
                      title={text || undefined}
                      onMouseDown={(e) => cellDown(r, c, e)}
                      onMouseOver={() => cellOver(r, c)}
                      style={{
                        ...cellInlineStyle(style, isDark),
                        ...border,
                        height: image ? imageHeight(image, sheet.rowHeights) : (sheet.rowHeights[r] ?? 18),
                        fontSize: style?.fontSize ? `${(style.fontSize * 96) / 72}px` : undefined,
                        fontStyle: style?.italic ? "italic" : undefined,
                        // 冻结：行钉 top、列钉 left，交叉的那一格两个都要。
                        // 只给 `<th>` 加 sticky 是不够的——行号列钉住了、数据格照旧滚走，
                        // 看起来就是「行号停在那儿、内容全跑了」（实测）。
                        ...(inFrozenRow || inFrozenCol
                          ? {
                              position: "sticky" as const,
                              ...(inFrozenRow ? { top: HEAD_ROW_HEIGHT + sumWidth(sheet.rowHeights, r) } : {}),
                              ...(inFrozenCol ? { left: ROW_NUMBER_WIDTH + sumWidth(sheet.colWidths, c) } : {}),
                              zIndex: inFrozenRow && inFrozenCol ? 20 : inFrozenRow ? 6 : 5,
                            }
                          : {}),
                      }}
                      className={`tabular-nums ${fallbackBorder ? "border border-line-strong/50" : ""} ${
                        image ? "overflow-hidden p-0" : "px-1 py-0"
                      } ${
                        wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "overflow-hidden text-ellipsis whitespace-nowrap"
                      } ${style?.bold ? "font-semibold" : ""} ${
                        style?.color || style?.fill ? "" : style?.bold ? "text-ink" : "text-ink-2"
                      } ${alignClass(style?.align ?? "general", kind)} ${valignClass(style?.valign ?? "bottom")} ${
                        // 选区高亮：用 outline 而不是背景色，免得盖掉文件自己的填充色。
                        isSel ? "outline outline-2 -outline-offset-2 outline-brand/60" : ""
                      } ${inFrozenCol && !style?.fill ? "bg-panel" : ""} ${
                        // 冻结的格子必须不透明，否则滚动时下面的内容会从它身上透出来
                        // （`sticky` 只是换了个位置，不会自带背景）。
                        (inFrozenRow || inFrozenCol) && !style?.fill ? "bg-panel" : ""
                      }`}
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
                        text || " "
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
