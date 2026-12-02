// 前端只读 PPT 预览：按每页自己的坐标把形状、文字、图片、表格画出来。
//
// 为什么不引现成 pptx 渲染库：npm 上能用的那个（pptx-preview）是闭源混淆包；
// 开源的 pptx-viewer 在版式继承那条路上有 bug（`getByType` 用子串匹配，
// `"relationships/slideMaster".includes("slide")` 为真，于是版式/母版全部解析成 0 份）。
// 而实测三份真实演示文稿（14/23/35 页）：**slide 自己的 XML 里 178 个形状只有 1 个缺
// `a:xfrm`**——坐标本来就在页面上，不依赖继承链。所以「按绝对坐标画」这条路的风险
// 完全在我们自己手里，不需要为了它接手一个要长期打补丁的上游。
//
// 保真度边界（写死在这里，改之前先想清楚）：
//   - 画：矩形/圆角矩形/椭圆/线条的填充与描边、文字（字号/颜色/粗斜体/下划线/对齐/
//     行距/项目符号/上下标）、图片（含 `a:srcRect` 裁剪）、表格（列宽/行高/底色/文字）；
//   - 画母版与版式上的**非占位符**形状（logo、色块、页脚），以及三级继承来的背景色；
//   - 不画：渐变以外的填充效果、阴影、3D、动画、图表、SmartArt、艺术字、组合形状的
//     嵌套变换之外的任何变换。
// 一句话：目标是「一眼能认出是哪一页、字能读」，不是还原 PowerPoint。
import {
  attrByLocalName,
  byTag,
  mediaTypeFor,
  normalizePartPath,
  parseXmlPart,
  readRels,
  relsPathFor,
  resolvePartTarget,
  unzipParts,
  type OoxmlParts,
} from "./ooxml";

/** 一次最多渲染多少页；再多的演示文稿不是「瞄一眼」能看完的。 */
export const PPTX_MAX_SLIDES = 100;
/** 单个文本框最多读多少段。 */
const MAX_PARAGRAPHS = 60;
/** 单段最多多少字。 */
const MAX_PARAGRAPH_CHARS = 800;
/** 一页最多画多少个元素（母版装饰 + 页面内容）。 */
const MAX_ELEMENTS_PER_SLIDE = 200;
/** 文字规格里没给字号时的默认值（磅）：PowerPoint 的正文默认就是 18。 */
export const PPTX_DEFAULT_FONT_PT = 18;
/** EMU → 磅。1 磅 = 12700 EMU。 */
const EMU_PER_PT = 12700;

/** 归一化到页面上的矩形：0–1，渲染层直接当百分比用。 */
export interface PptxBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 形状轮廓（只保留颜色与线宽）。 */
export interface PptxStroke {
  /** `#rrggbb`。 */
  color: string;
  /** 线宽（磅）。 */
  width: number;
}

/** 能画出来的几种几何：认不出的一律按矩形算。 */
export type PptxGeometry = "rect" | "roundRect" | "ellipse" | "line";

/** 一段连续同样式的文字。 */
export interface PptxRun {
  text: string;
  /** 字号（磅）；缺省表示沿用上级（段落/文本框默认）。 */
  size?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  /** `#rrggbb`。 */
  color?: string;
  /** 上标 > 0 / 下标 < 0，值是基线偏移百分比。 */
  baseline?: number;
}

export interface PptxParagraph {
  runs: PptxRun[];
  /** 缩进层级（0 起）。 */
  level: number;
  align?: "l" | "ctr" | "r" | "just";
  /** 行距倍数（1 = 单倍）；给了绝对值时是磅。 */
  lineHeight?: number;
  lineHeightPt?: number;
  /** 段前距（磅）。 */
  spaceBefore?: number;
  /** 项目符号字符；空串表示不要符号。 */
  bullet?: string;
}

/** 一个文本框（或表格单元格）里的正文。 */
export interface PptxTextBody {
  paragraphs: PptxParagraph[];
  anchor: "t" | "ctr" | "b";
  /** false = 不自动折行（`bodyPr@wrap="none"`）。 */
  wrap: boolean;
  /** 内边距（磅）：上、右、下、左。 */
  insets: [number, number, number, number];
  /** `normAutofit@fontScale` 折算的缩放比，1 = 不缩。 */
  scale: number;
}

export interface PptxTextElement extends PptxBox {
  kind: "text";
  body: PptxTextBody;
  geometry: PptxGeometry;
  /** 形状自身的填充（文本框经常同时是个色块）。 */
  fill?: string;
  stroke?: PptxStroke;
}

export interface PptxImageElement extends PptxBox {
  kind: "image";
  /** 图片在包内的路径；渲染层按它去 `doc.images` 里取字节。 */
  part: string;
  /** `a:srcRect` 的四边裁剪比例（左、上、右、下），0 表示不裁。 */
  crop: [number, number, number, number];
  geometry: PptxGeometry;
}

export interface PptxShapeElement extends PptxBox {
  kind: "shape";
  geometry: PptxGeometry;
  fill?: string;
  stroke?: PptxStroke;
}

export interface PptxTableCell {
  /** 横向跨列数（`gridSpan`）。 */
  span: number;
  /** 被合并掉的格子（`hMerge`），不占位置也不画。 */
  merged: boolean;
  fill?: string;
  body: PptxTextBody;
}

export interface PptxTableRow {
  /** 相对表格高度。 */
  height: number;
  cells: PptxTableCell[];
}

export interface PptxTableElement extends PptxBox {
  kind: "table";
  /** 各列宽度相对表格宽度。 */
  cols: number[];
  rows: PptxTableRow[];
}

export type PptxElement = PptxTextElement | PptxImageElement | PptxShapeElement | PptxTableElement;

export interface PptxSlide {
  /** 1 起的页码（按演示文稿顺序，不是文件名）。 */
  index: number;
  /** 页面背景色 `#rrggbb`；没有就按白色。 */
  background?: string;
  elements: PptxElement[];
}

export interface PptxDoc {
  slides: PptxSlide[];
  /** 页面尺寸（磅）。渲染层按它把字号折算成容器宽度单位（cqw）。 */
  width: number;
  height: number;
  /** 包内路径 → 图片字节；渲染层自己建 objectURL 并负责撤销。 */
  images: Record<string, Blob>;
  /** 页数超过上限。 */
  truncated: boolean;
}

/** 只解压能画的位图：视频、音频、EMF/WMF 矢量图既不显示也不该占内存。 */
const PREVIEWABLE_MEDIA = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

/**
 * 包内路径是否要解压。
 *
 * 演示文稿里挂着几十 MB 的视频/音频是常态，按扩展名把它们挡在解压之前——
 * 既省内存，也不会让一个大媒体文件触发整包的体积上限。
 *
 * 版式与母版必须一起读：页面上没有写坐标的形状（占位符）、背景色、logo 装饰都
 * 只在它们里面。主题则是所有 `schemeClr` 颜色的来源，少了它 166/166 处按主题
 * 取色的地方都会退化成黑色。
 */
export function isPptxPreviewPart(path: string): boolean {
  const p = normalizePartPath(path);
  if (p === "ppt/presentation.xml" || p === "ppt/_rels/presentation.xml.rels") return true;
  if (p.startsWith("ppt/slides/")) return true;
  if (p.startsWith("ppt/slideLayouts/")) return true;
  if (p.startsWith("ppt/slideMasters/")) return true;
  if (p.startsWith("ppt/theme/")) return true;
  return p.startsWith("ppt/media/") && PREVIEWABLE_MEDIA.test(p);
}

/**
 * 解析 pptx 字节。
 *
 * 解压失败（损坏的 zip）由 fflate 抛错、超出解压预算抛 `OoxmlTooLargeError`，
 * 调用方按「无法解析 / 文件过大」显示，不要让它们变成空白页。
 */
export function parsePptx(data: Uint8Array): PptxDoc {
  const parts = unzipParts(data, isPptxPreviewPart);
  const { width: pageW, height: pageH, order } = readPresentation(parts);
  const ctx: Ctx = { parts, pageW, pageH, colors: {} };

  // 版式与母版会被多页共用：按包内路径缓存，一页算一次就够。
  const decorCache = new Map<string, Decor>();
  const truncated = order.length > PPTX_MAX_SLIDES;
  const slides: PptxSlide[] = order
    .slice(0, PPTX_MAX_SLIDES)
    .map((part, i) => readSlide(ctx, part, i + 1, decorCache));

  return { slides, width: pt(pageW), height: pt(pageH), images: collectImages(parts), truncated };
}

interface Ctx {
  parts: OoxmlParts;
  /** 页面宽高（EMU）。 */
  pageW: number;
  pageH: number;
  /** 主题色表（`schemeClr` 的取值 → `#rrggbb`）。 */
  colors: Record<string, string>;
}

/** 占位符在版式/母版里的那条「默认规格」。 */
interface PlaceholderDefaults {
  box: { x: number; y: number; cx: number; cy: number };
  /** 各级（`lvl1pPr`…`lvl9pPr`）的默认字号（磅），下标 0 = 第 1 级。 */
  sizes: Array<number | undefined>;
}

/** 母版/版式贡献给每一页的东西。 */
interface Decor {
  background?: string;
  /** 非占位符形状：logo、色块、页脚横条。 */
  elements: PptxElement[];
  /** 占位符的默认规格，给页面上没写坐标/字号的形状兜底。 */
  placeholders: Map<string, PlaceholderDefaults>;
  /**
   * 母版 `p:txStyles` 的默认字号：`title` 对应 `titleStyle`，其余走 `bodyStyle`。
   * 页面上的占位符连版式里都没写字号时用它。
   */
  titleSizes: Array<number | undefined>;
  bodySizes: Array<number | undefined>;
}

// ── 页面顺序与尺寸 ─────────────────────────────────────────────────────────

/** 读 presentation.xml：页面尺寸与页序（缺关系表时退回按文件名数字排序）。 */
function readPresentation(parts: OoxmlParts): { width: number; height: number; order: string[] } {
  const doc = parseXmlPart(parts, "ppt/presentation.xml");
  let width = 12192000;
  let height = 6858000;
  const ordered: string[] = [];
  if (doc) {
    const sz = byTag(doc, "sldSz")[0];
    const cx = Number(sz?.getAttribute("cx") ?? 0);
    const cy = Number(sz?.getAttribute("cy") ?? 0);
    // 只认合理的值：0 或异常小的值是坏文件，按 16:9 兜底总比整页挤成一条线好。
    if (cx > 100000 && cy > 100000) {
      width = cx;
      height = cy;
    }
    const rels = readRels(parts, "ppt/_rels/presentation.xml.rels");
    for (const sldId of byTag(doc, "sldId")) {
      const target = rels[attrByLocalName(sldId, "id")] ?? "";
      if (!target) continue;
      const part = resolvePartTarget("ppt", target);
      if (parts[part] && !ordered.includes(part)) ordered.push(part);
    }
  }
  if (ordered.length === 0) {
    ordered.push(
      ...Object.keys(parts)
        .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
        .sort((a, b) => slideNumber(a) - slideNumber(b)),
    );
  }
  return { width, height, order: ordered };
}

function slideNumber(part: string): number {
  const m = /slide(\d+)\.xml$/.exec(part);
  return m ? Number(m[1]) : 0;
}

// ── 单页 ──────────────────────────────────────────────────────────────────

function readSlide(ctx: Ctx, part: string, index: number, cache: Map<string, Decor>): PptxSlide {
  const doc = parseXmlPart(ctx.parts, part);
  if (!doc) return { index, elements: [] };

  const layoutPart = relTarget(ctx.parts, part, "slideLayout");
  const masterPart = layoutPart ? relTarget(ctx.parts, layoutPart, "slideMaster") : null;
  const themePart = masterPart ? relTarget(ctx.parts, masterPart, "theme") : null;

  // 主题色必须先就位再解析任何形状：`schemeClr` 是颜色的主要来源（实测 166/166 处
  // 按主题取色的地方都带亮度修饰），晚一步就会用上一页的颜色去算这一页。
  // 同一个文件里的母版可以各带一套主题，所以它是逐页算的。
  ctx.colors = themeColors(ctx.parts, themePart);

  const layout = layoutPart ? decorOf(ctx, layoutPart, cache) : null;
  const master = masterPart ? decorOf(ctx, masterPart, cache) : null;

  // 页面上自己的内容先读：它才是「这一页写了什么」。装饰（母版/版式的非占位符形状）
  // 排在它后面、只吃掉剩余预算——反过来写的话，一个装饰塞满 200 个的设计稿会把
  // 整页正文静默切掉（构造包复现过：装饰 200 个 → 正文一个字都没有）。
  const spTree = byTag(doc, "spTree")[0];
  const own: PptxElement[] = spTree
    ? readShapes(ctx, part, spTree, (b) => b, (ph) => placeholderDefaults(layout, master, ph))
    : [];
  const decor: PptxElement[] = [];
  // `showMasterSp="0"` 表示这一页不要母版装饰；版式自己的形状照画。
  const showMaster = doc.documentElement?.getAttribute("showMasterSp") !== "0";
  if (master && showMaster) decor.push(...master.elements);
  if (layout) decor.push(...layout.elements);
  const room = Math.max(0, MAX_ELEMENTS_PER_SLIDE - own.length);
  // 装饰叠在下面（z 序：母版 → 版式 → 页面），所以渲染顺序是装饰在前。
  const elements = [...decor.slice(0, room), ...own];

  return {
    index,
    // 背景三级继承：页面自己 → 版式 → 母版。
    background: readBackground(doc, ctx.colors) ?? layout?.background ?? master?.background,
    elements: elements.slice(0, MAX_ELEMENTS_PER_SLIDE),
  };
}

/** 母版/版式：背景 + 非占位符形状 + 占位符的坐标与默认字号。 */
function decorOf(ctx: Ctx, part: string, cache: Map<string, Decor>): Decor {
  const hit = cache.get(part);
  if (hit) return hit;
  const doc = parseXmlPart(ctx.parts, part);
  if (!doc) {
    const empty: Decor = {
      elements: [],
      placeholders: new Map(),
      titleSizes: [],
      bodySizes: [],
    };
    cache.set(part, empty);
    return empty;
  }
  // 母版的 `p:txStyles` 是「页面上的占位符连版式都没写字号」时的最后一档。
  const txStyles = byTag(doc, "txStyles")[0];
  const deco: Decor = {
    background: readBackground(doc, ctx.colors),
    elements: [],
    placeholders: new Map(),
    titleSizes: levelSizes(txStyles ? byTag(txStyles, "titleStyle")[0] : undefined),
    bodySizes: levelSizes(txStyles ? byTag(txStyles, "bodyStyle")[0] : undefined),
  };
  const spTree = byTag(doc, "spTree")[0];
  if (spTree) {
    // 先收集占位符（版式的占位符是页面上同名形状的兜底坐标与兜底字号）。
    for (const ph of byTag(spTree, "ph")) {
      // 结构是 `<p:sp><p:nvSpPr><p:nvPr><p:ph/></p:nvPr></p:nvSpPr>`，
      // 从 ph 往上找到形状本身，别按固定层数数——`p:pic` 的层数不一样。
      const sp = enclosingShape(ph);
      if (!sp) continue;
      const box = readXfrm(sp);
      if (!box) continue;
      // 字号在 `<p:txBody><a:lstStyle>` 里（占位符用它声明「这里默认多大」）。
      const sizes = levelSizes(byTag(sp, "lstStyle")[0]);
      for (const key of placeholderKeys(ph)) {
        if (!deco.placeholders.has(key)) deco.placeholders.set(key, { box, sizes });
      }
    }
    // 装饰形状只收不带占位符的那些：带占位符的是「等页面填内容」的框，
    // 画出来就是一堆空框和「单击此处添加标题」的提示语。
    deco.elements = readShapes(ctx, part, spTree, (b) => b, () => null, true).slice(
      0,
      MAX_ELEMENTS_PER_SLIDE,
    );
  }
  cache.set(part, deco);
  return deco;
}

// ── 形状 ──────────────────────────────────────────────────────────────────

/** 把一个坐标映射到页面上的映射函数（组合形状逐层套）。 */
type Mapper = (box: { x: number; y: number; cx: number; cy: number }) => {
  x: number;
  y: number;
  cx: number;
  cy: number;
};

/**
 * 读一层 spTree 的子元素。
 *
 * `decorOnly` 为真时跳过带占位符的形状——那是母版/版式给页面留的位置，
 * 不是要画的内容。
 */
function readShapes(
  ctx: Ctx,
  owner: string,
  root: Element,
  map: Mapper,
  fallback: (ph: Element | null) => PlaceholderDefaults | null,
  decorOnly = false,
): PptxElement[] {
  const out: PptxElement[] = [];
  for (const child of Array.from(root.children)) {
    if (out.length >= MAX_ELEMENTS_PER_SLIDE) break;
    const name = child.localName;
    // `cxnSp` 是连接符 / 箭头（流程图的线），形状规格与 `sp` 完全一样，
    // 只是入口名字不同。漏了它整张流程图会只剩文字（真实文件里一页有 16 条）。
    if (name === "sp" || name === "cxnSp" || name === "pic" || name === "graphicFrame") {
      const ph = byTag(child, "ph")[0] ?? null;
      if (decorOnly && ph) continue;
      const element = readShape(ctx, owner, child, map, ph ? fallback(ph) : null);
      if (element) out.push(element);
    } else if (name === "grpSp") {
      // 组合形状自带一套子坐标系：把子元素的坐标先折进这一组的框里再往下传。
      const inner = groupTransform(child, map);
      const sub = readShapes(ctx, owner, child, inner, fallback, decorOnly);
      out.push(...sub);
    }
  }
  return out;
}

/** 组合形状的坐标系折算：子坐标 (x,y) → 组外侧坐标。 */
function groupTransform(group: Element, parent: Mapper): Mapper {
  const xfrm = byTag(group, "xfrm")[0];
  if (!xfrm) return parent;
  const off = byTag(xfrm, "off")[0];
  const ext = byTag(xfrm, "ext")[0];
  const chOff = byTag(xfrm, "chOff")[0];
  const chExt = byTag(xfrm, "chExt")[0];
  if (!off || !ext || !chOff || !chExt) return parent;
  const box = {
    x: num(off, "x"),
    y: num(off, "y"),
    cx: Math.max(1, num(ext, "cx")),
    cy: Math.max(1, num(ext, "cy")),
  };
  const ch = {
    x: num(chOff, "x"),
    y: num(chOff, "y"),
    cx: Math.max(1, num(chExt, "cx")),
    cy: Math.max(1, num(chExt, "cy")),
  };
  return (b) => {
    const mapped = parent({
      x: box.x + ((b.x - ch.x) / ch.cx) * box.cx,
      y: box.y + ((b.y - ch.y) / ch.cy) * box.cy,
      cx: (b.cx / ch.cx) * box.cx,
      cy: (b.cy / ch.cy) * box.cy,
    });
    return mapped;
  };
}

/** 单个形状/图片/表格。坐标读不出来时用 `fallback`（版式里的占位符位置）。 */
function readShape(
  ctx: Ctx,
  owner: string,
  el: Element,
  map: Mapper,
  fallback: PlaceholderDefaults | null,
): PptxElement | null {
  // 占位符在版式里也没写坐标时 `box` 全是 0——那种情况下只借它的字号，不借坐标。
  const fallbackBox = fallback && fallback.box.cx > 0 ? fallback.box : null;
  const xfrm = readXfrm(el) ?? fallbackBox;
  if (!xfrm) return null;
  // 零宽/零高**不能一律丢**：水平分隔线就是 `cy=0`、自动布局表格是 `cx=0`。
  // 只有两个维度都退化成 0（或者都取不到）才算没东西可画。
  const mapped = map(xfrm);
  if (mapped.cx <= 0 && mapped.cy <= 0) return null;
  const box = normBox(mapped, ctx);

  if (el.localName === "pic") return readPicture(ctx, owner, el, box);
  if (el.localName === "graphicFrame") return readTable(ctx, el, box);

  const spPr = byTag(el, "spPr")[0] ?? el;
  const geometry = geometryOf(spPr);
  // `spPr` 里没写填充时退到 `p:style/a:fillRef`：PowerPoint 里「从主题样式上色」的
  // 形状把颜色放在那里，只读 `spPr` 会把它画成一个完全透明的盒子。
  const style = byTag(el, "style")[0];
  const fill = readFill(spPr, ctx.colors) ?? readStyleRef(style, "fillRef", ctx.colors);
  const stroke = readStroke(spPr, ctx.colors) ?? strokeFromStyle(style, ctx.colors);
  const txBody = byTag(el, "txBody")[0];
  if (!txBody) return { kind: "shape", geometry, fill, stroke, ...box };
  // 字号三级继承：run 自己 → 所在 txBody 的 lstStyle → 版式/母版那条占位符。
  const body = readTextBody(txBody, ctx.colors, fallback?.sizes);
  if (body.paragraphs.length === 0) {
    // 只有填充/描边的空形状（色块、分隔线）——画出来，别当空文本框丢掉。
    return { kind: "shape", geometry, fill, stroke, ...box };
  }
  return { kind: "text", body, geometry, fill, stroke, ...box };
}

function readPicture(ctx: Ctx, owner: string, el: Element, box: PptxBox): PptxImageElement | null {
  const blip = byTag(el, "blip")[0];
  if (!blip) return null;
  const relId = attrByLocalName(blip, "embed");
  // 图片字节按关系表定位；`r:link`（外链图）不解析——预览不访问网络。
  const part = blipPart(ctx.parts, owner, relId);
  if (!part || !ctx.parts[part]) return null;
  return {
    kind: "image",
    part,
    crop: srcRect(el),
    geometry: geometryOf(byTag(el, "spPr")[0] ?? el),
    ...box,
  };
}

function readTable(ctx: Ctx, el: Element, box: PptxBox): PptxTableElement | null {
  const tbl = byTag(el, "tbl")[0];
  if (!tbl) return null;
  const cols: number[] = [];
  for (const gc of byTag(tbl, "gridCol")) cols.push(num(gc, "w"));
  const total = cols.reduce((a, b) => a + b, 0) || 1;
  const rows: PptxTableRow[] = [];
  const trs = Array.from(tbl.children).filter((c) => c.localName === "tr");
  const rowTotal = trs.reduce((a, tr) => a + Math.max(1, num(tr, "h")), 0) || 1;
  for (const tr of trs) {
    const cells: PptxTableCell[] = [];
    for (const tc of Array.from(tr.children).filter((c) => c.localName === "tc")) {
      const tcPr = Array.from(tc.children).find((c) => c.localName === "tcPr") ?? null;
      const txBody = Array.from(tc.children).find((c) => c.localName === "txBody") ?? null;
      cells.push({
        span: Math.max(1, Number(tc.getAttribute("gridSpan") ?? 1)),
        merged: tc.getAttribute("hMerge") === "1" || tc.getAttribute("vMerge") === "1",
        fill: tcPr ? readFill(tcPr, ctx.colors) : undefined,
        body: txBody ? readTextBody(txBody, ctx.colors) : emptyBody(),
      });
    }
    rows.push({ height: Math.max(1, num(tr, "h")) / rowTotal, cells });
  }
  if (rows.length === 0) return null;
  return { kind: "table", cols: cols.map((w) => w / total), rows, ...box };
}

// ── 文字 ──────────────────────────────────────────────────────────────────

function readTextBody(
  txBody: Element,
  colors: Record<string, string>,
  inherited?: Array<number | undefined>,
): PptxTextBody {
  const bodyPr = Array.from(txBody.children).find((c) => c.localName === "bodyPr") ?? null;
  const autofit = bodyPr ? Array.from(bodyPr.children).find((c) => c.localName === "normAutofit") : null;
  const fontScale = autofit ? Number(autofit.getAttribute("fontScale") ?? 100000) / 100000 : 1;
  // 字号继承链的中间那一档：`txBody` 自己的 `lstStyle`（文本框可以在这里声明
  // 「我这里默认多大」），没有才用占位符那条传下来的。
  const own = levelSizes(byTag(txBody, "lstStyle")[0]);
  const sizes = own.some((v) => v !== undefined) ? own : inherited;
  const paragraphs: PptxParagraph[] = [];
  for (const p of Array.from(txBody.children).filter((c) => c.localName === "p")) {
    if (paragraphs.length >= MAX_PARAGRAPHS) break;
    const paragraph = readParagraph(p, colors, sizes);
    if (paragraph) paragraphs.push(paragraph);
  }
  return {
    paragraphs,
    // `anchorCtr` 是「文字在框内**水平**居中」，不是垂直锚点；而且它是布尔属性，
    // `"0"` 在 JS 里是真值——只认 `"1"`，别把 `anchorCtr="0"` 当成居中。
    anchor: anchorOf(bodyPr?.getAttribute("anchor") ?? null),
    wrap: bodyPr?.getAttribute("wrap") !== "none",
    insets: [
      num(bodyPr, "tIns", 45720) / EMU_PER_PT,
      num(bodyPr, "rIns", 91440) / EMU_PER_PT,
      num(bodyPr, "bIns", 45720) / EMU_PER_PT,
      num(bodyPr, "lIns", 91440) / EMU_PER_PT,
    ],
    scale: fontScale > 0.2 && fontScale <= 1 ? fontScale : 1,
  };
}

function emptyBody(): PptxTextBody {
  return { paragraphs: [], anchor: "t", wrap: true, insets: [0, 0, 0, 0], scale: 1 };
}

function readParagraph(
  p: Element,
  colors: Record<string, string>,
  sizes?: Array<number | undefined>,
): PptxParagraph | null {
  const pPr = Array.from(p.children).find((c) => c.localName === "pPr") ?? null;
  const level = Math.max(0, Math.min(8, Number(pPr?.getAttribute("lvl") ?? 0)));
  // 这一段的兜底字号：段落自己的 `pPr/defRPr@sz` → 上级各级表 → 都没有（渲染层用默认）。
  const pDefault = Number(byTag((pPr ?? p), "defRPr")[0]?.getAttribute("sz") ?? 0);
  const base = pDefault > 0 ? pDefault / 100 : sizes?.[level];
  const runs: PptxRun[] = [];
  let length = 0;
  for (const child of Array.from(p.children)) {
    if (length >= MAX_PARAGRAPH_CHARS) break;
    if (child.localName === "r" || child.localName === "fld") {
      const text = byTag(child, "t")[0]?.textContent ?? "";
      if (!text) continue;
      const run = readRun(text.slice(0, MAX_PARAGRAPH_CHARS - length), child, colors, base);
      runs.push(run);
      length += run.text.length;
    } else if (child.localName === "br") {
      runs.push({ text: "\n" });
      length += 1;
    }
  }
  const hasText = runs.some((r) => r.text.trim());
  if (!hasText && !pPr) return null;
  const align = pPr?.getAttribute("algn");
  const lnSpc = pPr ? byTag(pPr, "lnSpc")[0] : undefined;
  const spcBef = pPr ? byTag(pPr, "spcBef")[0] : undefined;
  const bullet = bulletOf(pPr);
  return {
    runs: runs.length > 0 ? runs : [{ text: "" }],
    level,
    ...(align === "l" || align === "ctr" || align === "r" || align === "just" ? { align } : {}),
    ...lineSpacingOf(lnSpc),
    ...(spcBef ? { spaceBefore: pointsOf(byTag(spcBef, "spcPts")[0]) } : {}),
    ...(bullet ? { bullet } : {}),
  };
}

function lineSpacingOf(lnSpc: Element | undefined): Pick<PptxParagraph, "lineHeight" | "lineHeightPt"> {
  if (!lnSpc) return {};
  const pct = byTag(lnSpc, "spcPct")[0];
  if (pct) return { lineHeight: Math.max(0.5, num(pct, "val", 100000) / 100000) };
  const pts = byTag(lnSpc, "spcPts")[0];
  if (pts) return { lineHeightPt: Math.max(6, num(pts, "val", 1800) / 100) };
  return {};
}

/** `spcBef/spcPts@val` 是「百分之一磅」。 */
function pointsOf(el: Element | undefined): number {
  return el ? num(el, "val", 0) / 100 : 0;
}

/**
 * 项目符号：`buNone` 明确关掉；`buChar` 给字符；`buAutoNum` 是自动编号。
 *
 * 自动编号不还原序号——`startAt` + 段内计数的组合要在渲染层维护状态，
 * 而「一页里第几个项目」错一位比只画一个圆点更误导人。统一给一个点。
 */
function bulletOf(pPr: Element | null): string {
  if (!pPr) return "";
  if (byTag(pPr, "buNone")[0]) return "";
  const buChar = byTag(pPr, "buChar")[0];
  if (buChar) return buChar.getAttribute("char") || "•";
  if (byTag(pPr, "buAutoNum")[0]) return "•";
  return "";
}

function readRun(
  text: string,
  node: Element,
  colors: Record<string, string>,
  inherited?: number,
): PptxRun {
  const rPr = Array.from(node.children).find((c) => c.localName === "rPr") ?? null;
  const size = Number(rPr?.getAttribute("sz") ?? 0);
  // run 自己写了 sz 就用它，否则用继承来那一档（版式/母版给的 24pt / 60pt）。
  // 拿不到就**不写** `size`，交给渲染层的默认值——编一个数比留空更糟。
  const effective = size > 0 ? size / 100 : inherited;
  if (!rPr) return { text, ...(effective ? { size: effective } : {}) };
  const baseline = Number(rPr.getAttribute("baseline") ?? 0);
  const color = readFill(rPr, colors);
  return {
    text,
    ...(effective ? { size: effective } : {}),
    ...(rPr.getAttribute("b") === "1" ? { bold: true } : {}),
    ...(rPr.getAttribute("i") === "1" ? { italic: true } : {}),
    ...(rPr.getAttribute("u") && rPr.getAttribute("u") !== "none" ? { underline: true } : {}),
    ...(rPr.getAttribute("strike") && rPr.getAttribute("strike") !== "noStrike" ? { strike: true } : {}),
    ...(color ? { color } : {}),
    ...(baseline !== 0 ? { baseline: baseline / 1000 } : {}),
  };
}

// ── 颜色 / 填充 / 轮廓 ────────────────────────────────────────────────────

/** 主题色表：`schemeClr` 的取值 → `#rrggbb`。 */
function themeColors(parts: OoxmlParts, themePart: string | null): Record<string, string> {
  const doc = themePart ? parseXmlPart(parts, themePart) : null;
  const scheme = doc ? byTag(doc, "clrScheme")[0] : undefined;
  const out: Record<string, string> = {};
  if (!scheme) return out;
  for (const slot of Array.from(scheme.children)) {
    const name = slot.localName;
    const child = Array.from(slot.children)[0];
    if (!child) continue;
    const value =
      child.localName === "sysClr" ? child.getAttribute("lastClr") ?? "" : child.getAttribute("val") ?? "";
    const hex = normalizeHex(value);
    if (hex) out[name] = hex;
  }
  // tx/bg 是 dk/lt 的别名（PowerPoint 里两套名字混着用）。
  const alias: Record<string, string> = { tx1: "dk1", bg1: "lt1", tx2: "dk2", bg2: "lt2" };
  for (const [aliasName, real] of Object.entries(alias)) {
    if (!out[aliasName] && out[real]) out[aliasName] = out[real];
    if (!out[real] && out[aliasName]) out[real] = out[aliasName];
  }
  return out;
}

/** 读一个填充色（`a:solidFill` 的直接子色，或渐变的第一站）。 */
function readFill(el: Element, colors: Record<string, string>): string | undefined {
  const solid = Array.from(el.children).find((c) => c.localName === "solidFill");
  if (solid) return readColor(Array.from(solid.children)[0], colors);
  // 渐变只取第一站：原样的多站渐变要算角度和色标，收益抵不上成本。
  const grad = Array.from(el.children).find((c) => c.localName === "gradFill");
  if (grad) {
    const stop = byTag(grad, "gs")[0];
    const clr = stop ? Array.from(stop.children).find((c) => c.localName.endsWith("Clr")) : undefined;
    if (clr) return readColor(clr, colors);
  }
  return undefined;
}

/** 读一个颜色节点：`srgbClr` / `schemeClr` / `sysClr` / `prstClr`，并应用亮度修饰。 */
function readColor(el: Element | undefined, colors: Record<string, string>): string | undefined {
  if (!el) return undefined;
  let base: string | undefined;
  switch (el.localName) {
    case "srgbClr":
      base = normalizeHex(el.getAttribute("val") ?? "");
      break;
    case "sysClr":
      base = normalizeHex(el.getAttribute("lastClr") ?? "");
      break;
    case "schemeClr":
      base = colors[el.getAttribute("val") ?? ""];
      break;
    case "prstClr":
      // 预设色名（`white` / `black` / `red`…）。真实文件里「深色色块上的白字」
      // 常用 `<a:prstClr val="white"/>` 写，漏了这一档白字会退回默认色，
      // 深蓝按钮上几乎看不见。
      base = PRESET_COLORS[el.getAttribute("val") ?? ""];
      break;
    default:
      return undefined;
  }
  if (!base) return undefined;
  return applyColorMods(base, el);
}

/**
 * `a:prstClr` 的预设色名（只收实际用得到的那些）。
 *
 * 规范里有一百多个名字，全抄进来没有意义——它们绝大多数不会出现在演示文稿里。
 * 这里收的是 `white` / `black` / 常见原色与灰阶，认不出的返回 undefined
 * （调用方按「没指定颜色」处理，与原来一样）。
 */
const PRESET_COLORS: Record<string, string> = {
  black: "#000000",
  white: "#FFFFFF",
  red: "#FF0000",
  green: "#008000",
  blue: "#0000FF",
  yellow: "#FFFF00",
  cyan: "#00FFFF",
  magenta: "#FF00FF",
  gray: "#808080",
  grey: "#808080",
  silver: "#C0C0C0",
  maroon: "#800000",
  olive: "#808000",
  lime: "#00FF00",
  teal: "#008080",
  navy: "#000080",
  purple: "#800080",
  fuchsia: "#FF00FF",
  aqua: "#00FFFF",
  orange: "#FFA500",
  darkGray: "#A9A9A9",
  darkGrey: "#A9A9A9",
  lightGray: "#D3D3D3",
  lightGrey: "#D3D3D3",
};

/**
 * 应用 `lumMod` / `lumOff` / `tint` / `shade`。
 *
 * 这一步不能省：实测三份真实演示文稿里 **166 处 `schemeClr` 全都带修饰**。
 * 不换算的话，表格表头那种「背景色压暗 5%」会和页面背景糊成一片白。
 */
function applyColorMods(hex: string, el: Element): string {
  const [h, s, l0] = rgbToHsl(hex);
  let l = l0;
  for (const mod of Array.from(el.children)) {
    const value = num(mod, "val", 100000) / 100000;
    switch (mod.localName) {
      case "lumMod":
        l *= value;
        break;
      case "lumOff":
        l += value;
        break;
      case "tint":
        // 规范是 `result = val·tint + 纯白·(1-tint)`：只改亮度通道，色相与饱和度
        // 不动。按「饱和度也减半」写的话，深色文字变淡时会偏灰而不是偏白。
        l = l + (1 - l) * (1 - value);
        break;
      case "shade":
        // 往黑色方向压。
        l *= value;
        break;
      default:
        break;
    }
  }
  return hslToHex(h, Math.max(0, Math.min(1, s)), Math.max(0, Math.min(1, l)));
}

function readStroke(el: Element, colors: Record<string, string>): PptxStroke | undefined {
  const ln = Array.from(el.children).find((c) => c.localName === "ln");
  if (!ln) return undefined;
  // `noFill` 的线 = 不画边框。
  if (byTag(ln, "noFill")[0]) return undefined;
  const color = readFill(ln, colors);
  if (!color) return undefined;
  const width = num(ln, "w", 12700) / EMU_PER_PT;
  return { color, width: Math.max(0.5, width) };
}

/** `p:style/a:fillRef@idx` 为 0 表示「不填充」；其余取它下面那个色。 */
function readStyleRef(
  style: Element | undefined,
  name: string,
  colors: Record<string, string>,
): string | undefined {
  if (!style) return undefined;
  const ref = Array.from(style.children).find((c) => c.localName === name);
  if (!ref) return undefined;
  if (Number(ref.getAttribute("idx") ?? 1) === 0) return undefined;
  const clr = Array.from(ref.children).find((c) => c.localName.endsWith("Clr"));
  return readColor(clr, colors);
}

/** `p:style/a:lnRef`：只认「有 idx 且给了色」的线，宽度沿用 `spPr/a:ln@w`。 */
function strokeFromStyle(style: Element | undefined, colors: Record<string, string>): PptxStroke | undefined {
  const color = readStyleRef(style, "lnRef", colors);
  if (!color) return undefined;
  return { color, width: 1 };
}

/** 能画的几何：认不出的一律退化成矩形。 */
function geometryOf(spPr: Element): PptxGeometry {
  const prst = byTag(spPr, "prstGeom")[0]?.getAttribute("prst") ?? "";
  if (prst === "roundRect") return "roundRect";
  if (prst === "ellipse" || prst === "circle") return "ellipse";
  if (prst === "line" || prst.startsWith("straightConnector") || prst.startsWith("bentConnector")) return "line";
  return "rect";
}

function normalizeHex(value: string): string {
  const v = value.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(v)) return "";
  return `#${v.toUpperCase()}`;
}

function rgbToHsl(hex: string): [number, number, number] {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = h - Math.floor(h);
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const to255 = (v: number) =>
    Math.round(Math.max(0, Math.min(1, v)) * 255)
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  return `#${to255(channel(hue + 1 / 3))}${to255(channel(hue))}${to255(channel(hue - 1 / 3))}`;
}

// ── 背景 / 坐标 / 关系表 ──────────────────────────────────────────────────

/** 背景色：`bgPr` 的填充，或 `bgRef` 里那个主题色。 */
function readBackground(doc: Document, colors: Record<string, string>): string | undefined {
  const bg = byTag(doc, "bg")[0];
  if (!bg) return undefined;
  const bgPr = Array.from(bg.children).find((c) => c.localName === "bgPr");
  if (bgPr) {
    const fill = readFill(bgPr, colors);
    if (fill) return fill;
  }
  const bgRef = Array.from(bg.children).find((c) => c.localName === "bgRef");
  if (bgRef) {
    const clr = Array.from(bgRef.children).find((c) => c.localName.endsWith("Clr"));
    // bgRef 的颜色本身可能就是「取主题里某个槽位」，`readColor` 已经处理过这层。
    return readColor(clr, colors);
  }
  return undefined;
}

/**
 * 形状的绝对框（EMU）。
 *
 * `xfrm` 在 `spPr` 里（图片一样），表格则在 `graphicFrame` 的直接子节点。不能直接
 * `byTag`——它是深度优先的，组合形状的 `grpSpPr` 里也有一个 `xfrm`（子坐标系），
 * 会先被命中，于是整组子形状的坐标全算错。
 */
function readXfrm(el: Element): { x: number; y: number; cx: number; cy: number } | null {
  const holder =
    Array.from(el.children).find((c) => c.localName === "spPr") ??
    Array.from(el.children).find((c) => c.localName === "xfrm") ??
    el;
  const xfrm = Array.from(holder.children).find((c) => c.localName === "xfrm") ?? holder;
  const off = Array.from(xfrm.children).find((c) => c.localName === "off");
  const ext = Array.from(xfrm.children).find((c) => c.localName === "ext");
  if (!ext) return null;
  // `off` 可以缺省（等于 0,0）：封面那种通栏色块就只写 `a:ext`。
  // 缺了它整条形状丢掉的话，封面会变成一片空白（截图复现过）。
  return { x: num(off, "x"), y: num(off, "y"), cx: num(ext, "cx"), cy: num(ext, "cy") };
}

function normBox(
  box: { x: number; y: number; cx: number; cy: number },
  ctx: Ctx,
): PptxBox {
  return {
    x: box.x / ctx.pageW,
    y: box.y / ctx.pageH,
    w: box.cx / ctx.pageW,
    h: box.cy / ctx.pageH,
  };
}

/** 从 `<p:ph>` 往上找到它所属的形状元素（`p:sp` / `p:pic` / …）。 */
function enclosingShape(ph: Element): Element | null {
  let node: Element | null = ph;
  while (node && node.localName !== "sp" && node.localName !== "pic" && node.localName !== "graphicFrame") {
    node = node.parentElement;
  }
  return node;
}

/** 占位符的几个可匹配键：`idx` 优先，其次 `type`。 */
function placeholderKeys(ph: Element): string[] {
  const keys: string[] = [];
  const idx = ph.getAttribute("idx");
  const type = ph.getAttribute("type");
  if (idx) keys.push(`idx:${idx}`);
  keys.push(`type:${type ?? "body"}`);
  return keys;
}

/**
 * 占位符的默认规格：坐标与各级字号。
 *
 * 版式优先、母版兜底。字号再兜一档到母版的 `p:txStyles`（`titleStyle` / `bodyStyle`），
 * 因为真实的模板常常只在母版里写一次 24pt，然后每个版式都不重复。
 */
function placeholderDefaults(
  layout: Decor | null,
  master: Decor | null,
  ph: Element | null,
): PlaceholderDefaults | null {
  if (!ph) return null;
  for (const key of placeholderKeys(ph)) {
    const hit = layout?.placeholders.get(key) ?? master?.placeholders.get(key);
    if (hit) return hit;
  }
  // 坐标没找到（版式里那条也没写 xfrm）时，至少把字号兜上来——标题 60pt 与
  // 正文 24pt 的差别比位置更影响「像不像那一页」。
  const isTitle = /title/i.test(ph.getAttribute("type") ?? "");
  const sizes = isTitle ? master?.titleSizes : master?.bodySizes;
  return sizes && sizes.some((v) => v !== undefined) ? { box: { x: 0, y: 0, cx: 0, cy: 0 }, sizes } : null;
}

/**
 * `<a:lstStyle>` / `<p:titleStyle>` / `<p:bodyStyle>` 里各级的默认字号（磅）。
 *
 * 结构是 `lvl1pPr > defRPr@sz`、`lvl2pPr > …`，只读 `defRPr`：段落自己的
 * `pPr@sz` 在 `readParagraph` 那条路上已经处理过。
 */
function levelSizes(container: Element | undefined): Array<number | undefined> {
  const out: Array<number | undefined> = [];
  if (!container) return out;
  for (const lvl of Array.from(container.children)) {
    const m = /^lvl(\d)pPr$/.exec(lvl.localName);
    if (!m) continue;
    const def = Array.from(lvl.children).find((c) => c.localName === "defRPr");
    const sz = Number(def?.getAttribute("sz") ?? 0);
    out[Number(m[1]) - 1] = sz > 0 ? sz / 100 : undefined;
  }
  return out;
}

/**
 * 当前部件的关系里，某种类型（按关系 Type 的末段匹配）指向的包内路径。
 *
 * 严格按 `Type` 判断，**不做子串匹配**：`presentation.xml.rels` 里同时有
 * `…/slide`、`…/slideLayout`、`…/slideMaster` 三类，`"…slideMaster".includes("…slide")`
 * 为真——用子串匹配的库正是因此把版式与母版全解析成了 0 份。这里要求末段整体相等
 * （或整串就是末段，测试与第三方生成器会写短名）。
 */
function relTarget(parts: OoxmlParts, part: string, kind: string): string | null {
  const doc = parseXmlPart(parts, relsPathFor(part));
  if (!doc) return null;
  const base = part.slice(0, part.lastIndexOf("/"));
  for (const rel of byTag(doc, "Relationship")) {
    const type = rel.getAttribute("Type") ?? "";
    if (type !== kind && !type.endsWith(`/${kind}`)) continue;
    const target = rel.getAttribute("Target") ?? "";
    if (!target || rel.getAttribute("TargetMode") === "External") continue;
    return resolvePartTarget(base, target);
  }
  return null;
}

/** 图片的关系 id → 包内路径。rels 挂在图片所在页/版式/母版自己的 `_rels` 上。 */
function blipPart(parts: OoxmlParts, owner: string, relId: string): string | null {
  const rels = readRels(parts, relsPathFor(owner));
  const target = rels[relId] ?? "";
  if (!target) return null;
  return resolvePartTarget(owner.slice(0, owner.lastIndexOf("/")), target);
}

function num(el: Element | null | undefined, attr: string, fallback = 0): number {
  const raw = el?.getAttribute(attr);
  if (raw === null || raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function anchorOf(value: string | null): PptxTextBody["anchor"] {
  if (value === "ctr") return "ctr";
  if (value === "b") return "b";
  return "t";
}

/** `a:srcRect` 的四边裁剪比例（左、上、右、下）。 */
function srcRect(el: Element): [number, number, number, number] {
  const rect = byTag(el, "srcRect")[0];
  if (!rect) return [0, 0, 0, 0];
  return [
    clampRatio(num(rect, "l")),
    clampRatio(num(rect, "t")),
    clampRatio(num(rect, "r")),
    clampRatio(num(rect, "b")),
  ];
}

function clampRatio(perMille: number): number {
  return Math.max(0, Math.min(0.95, perMille / 100000));
}

function collectImages(parts: OoxmlParts): Record<string, Blob> {
  const out: Record<string, Blob> = {};
  for (const [name, bytes] of Object.entries(parts)) {
    if (!name.startsWith("ppt/media/")) continue;
    const type = mediaTypeFor(name);
    if (!type.startsWith("image/")) continue;
    out[name] = new Blob([bytes as BlobPart], { type });
  }
  return out;
}

function pt(emu: number): number {
  return emu / EMU_PER_PT;
}
