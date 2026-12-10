// 前端只读 Excel 预览：把 xlsx / xlsm 的单元格值摊成二维表。
//
// 为什么不引 SheetJS：npm 上的 `xlsx` 停在 0.18.5（0.19.3 才修的原型污染漏洞），
// 包体 7.5MB，而我们只需要「把看得见的值读出来」——不写回、不求值公式、不画图表。
// 这里用 fflate 解 zip + DOMParser 读 XML，几百行就够，也没有把工作区文件交给
// 一个带未修复漏洞的解析器的风险。
//
// 保真度取舍：列宽、字体、条件格式、图表一律不还原；日期按内置格式编号与自定义
// 格式粗略识别。**只还原「读表需要的那点格式」**——加粗、填充色、文字色、自动换行
// 与水平对齐。它们的意义不是好看：浅色底纹标出的是「这一周不属于本月」，加粗标出
// 的是表头，少了它们表格就读不出原来的分区。
import {
  attrByLocalName,
  byTag,
  normalizePartPath,
  parseXmlPart,
  readRels,
  mediaTypeFor,
  relsPathFor,
  resolvePartTarget,
  textOf,
  unzipParts,
  type OoxmlParts,
} from "./ooxml";
import { formatValue } from "./numfmt";

/** 单个工作表最大渲染行/列数：再大就不是「看一眼」了，交给下载。 */
export const XLSX_MAX_ROWS = 200;
export const XLSX_MAX_COLS = 50;
/** 单元格文本上限，防止一格塞进几万字符把表格撑爆。 */
const MAX_CELL_CHARS = 300;
/** 行高上限（px）：超过这个值的行高按它算，见 `readSheet` 里那处注释。 */
const MAX_ROW_HEIGHT = 44;

/** 单元格格式（只够画出来，不还原数字格式）。 */
export interface XlsxCellStyle {
  /** 加粗（`<font><b/>`）。 */
  bold: boolean;
  /** 填充色 `#rrggbb`；没有填充是空串。 */
  fill: string;
  /** 文字色 `#rrggbb`；没有显式指定是空串（沿用界面令牌）。 */
  color: string;
  /**
   * 文字色来自 `lt1`（theme=1）或 `dk1`（theme=0）——这两个是**自动反色槽位**：
   * 浅底上 `lt1`（名义上是白色）要按深色画，深底上 `dk1`（黑色）要按浅色画。
   * 文件作者选的就是「自动」，照抄白色会在浅灰底上得到一行看不见的字。
   */
  colorAuto: boolean;
  /** 自动换行（`alignment wrapText="1"`）。 */
  wrap: boolean;
  /** 水平对齐；`general` 交给渲染层按类型猜。 */
  align: "general" | "left" | "center" | "right";
  /** 垂直对齐；`bottom` 是 Excel 的默认值。 */
  valign: "top" | "middle" | "bottom";
  /** 字号（pt）；0 表示文件没指定，沿用界面字号。 */
  fontSize: number;
  /** 斜体。 */
  italic: boolean;
  /** 边框：只有文件真的画了边的那几侧才有值（`{ w: 线宽档位, c: 颜色 }`）。 */
  borders: XlsxBorders;
}

/**
 * 单元格边框。四侧各自独立——「表头下面一条粗线」这种结构信息全靠它，
 * 一律画同一条细线等于把表格的分区丢掉。
 *
 * `w` 是线宽档位（1 细 / 2 中 / 3 粗），渲染层据此选像素宽度；
 * `c` 是颜色（可能为空串，表示跟随主题）。
 */
export interface XlsxBorders {
  top?: XlsxBorderEdge;
  right?: XlsxBorderEdge;
  bottom?: XlsxBorderEdge;
  left?: XlsxBorderEdge;
}

export interface XlsxBorderEdge {
  /** 线宽档位：1 细（thin/hair/dotted/dashed…）、2 中、3 粗。 */
  w: 1 | 2 | 3;
  /** 颜色 `#rrggbb`；空串表示跟随界面线条色。 */
  c: string;
}

export interface XlsxSheet {
  /** 工作表名（tab 标签）。 */
  name: string;
  /** 行优先的单元格；短行用空串补齐。**下标是网格位置，不是 Excel 行号**。 */
  rows: string[][];
  /** 与 `rows` 同形的单元格类型，只用于对齐（数字/日期右对齐）。 */
  kinds: XlsxCellKind[][];
  /** 与 `rows` 同形的单元格格式（加粗/颜色/换行/对齐）。 */
  styles: (XlsxCellStyle | null)[][];
  /** 每一行对应的 Excel 行号（1 起），与 `rows` 同序；空行也占位，所以是连续的。 */
  rowNumbers: number[];
  /** 合并单元格区域（0 起行列，已折算成 `rows` 的网格位置）。 */
  merges: XlsxMerge[];
  /** 每一列的宽度（px），按 `<cols>` 与默认列宽算好；短数组按最后一列延伸。 */
  colWidths: number[];
  /** 每一行的高度（px），与 `rows` 同序；未显式给行高时是默认值。 */
  rowHeights: number[];
  /** 浮动图片（已折算成网格位置）。 */
  images: XlsxImage[];
  /** 冻结窗格：滚到中间时钉住的左上角区域（0 表示没有冻结）。 */
  frozen: XlsxFrozen;
  /**
   * 每个渲染列对应的 **Excel 列号**（1 起）。
   *
   * 空列会被 `keptColumns` 剔掉，剔完之后网格下标 ≠ Excel 列号。列字母表头要报
   * 「C 列」就必须有这个映射——按网格下标算会得到「B 列」这种错位的说法。
   */
  colNumbers: number[];
  /** 因行列上限被截断（还有内容没显示）。 */
  truncated: boolean;
}

/** 冻结的行数与列数（0 表示该方向没冻结）。 */
export interface XlsxFrozen {
  rows: number;
  cols: number;
}

/** 单元格类型：只够决定对齐与等宽，不还原数字格式本身。 */
export type XlsxCellKind = "text" | "number" | "date" | "bool";

/**
 * 浮动图片：锚在某个单元格上，铺满 `[r1..r2] × [c1..c2]` 这块区域。
 *
 * 预览只画「图片盖在哪几个格子上」，不还原精确的偏移量——`colOff`/`rowOff` 是
 * 以 EMU 计的像素级定位，按它摆会得到一张半格错位的图，反而更难看。
 */
export interface XlsxImage {
  /** `data:` URL（直接给 `<img>` 用）。 */
  src: string;
  /** 锚点左上角所在的网格位置（已折算成 `rows` 的下标）。 */
  r1: number;
  c1: number;
  /** 右下角（含）。 */
  r2: number;
  c2: number;
}

/** 合并区域：`to` 含端点，与 OOXML 的 `A1:C1` 同一套写法。 */
export interface XlsxMerge {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

export interface XlsxDoc {
  sheets: XlsxSheet[];
  /**
   * 文件里有、但预览不展示的内容（图表 / 条件格式 / 形状）。
   *
   * 这个字段存在的理由与 `FallbackNote` 同一条：**静默丢弃等于骗人**。用户在
   * Excel 里看到一条标红的条件格式、一张柱状图，这里却只有一片素净的格子，
   * 不说一声就会以为「表就长这样」。
   */
  hidden: XlsxHidden[];
}

/** 预览不展示的图表类内容。 */
export type XlsxHidden = "charts" | "conditionalFormatting" | "shapes";

/** 内置的日期/时间数字格式编号（ECMA-376 的隐式表）。 */
const BUILTIN_DATE_FORMATS = new Set<number>([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47,
  50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

interface SheetRef {
  name: string;
  part: string;
}

/**
 * 解析 xlsx 字节。
 *
 * 解析失败（不是 zip、缺 workbook.xml）返回空表数据，由调用方显示「无法解析」。
 * 解压本身会抛错：损坏的 zip 由 fflate 报，超出解压预算抛 `OoxmlTooLargeError`。
 */
export function parseXlsx(data: Uint8Array): XlsxDoc {
  const parts = unzipParts(data, (name) => {
    const p = normalizePartPath(name);
    return p === "xl/workbook.xml" || p === "xl/_rels/workbook.xml.rels" ||
      p === "xl/sharedStrings.xml" || p === "xl/styles.xml" || p.startsWith("xl/worksheets/") ||
      // 浮动图片：锚点描述在 drawings，字节在 media，关系文件在 `_rels/` 下。
      // 关系文件不能漏——没有它就拿不到 `r:embed → media` 的映射，图片全部解析不到。
      p.startsWith("xl/drawings/") || p.startsWith("xl/worksheets/_rels/") || isBitmapPart(p) ||
      // 主题色板：`theme="N"` 的填充与文字色全靠它换算。漏掉这一项时所有 theme 色
      // 都会静默落到 fallback 色板（灰蓝），整张表的配色全错——而且不报错，最难查。
      p === "xl/theme/theme1.xml";
  });
  const sheets = readSheetRefs(parts);
  const shared = readSharedStrings(parts);
  const styles = readStyles(parts);
  const date1904 = readDate1904(parts);
  return {
    sheets: sheets.map((ref) => readSheet(parts, ref, shared, styles, date1904)),
    hidden: readHiddenContent(parts),
  };
}

/**
 * 文件用的是不是 **1904 日期系统**（Mac 版 Excel 的老默认）。
 *
 * 读漏这一个属性的症状是：这类文件里**每一个日期都偏 4 年 1 天**，而且不报错。
 * 序列号 45000 在 1900 系统里是 2023-03-15，在 1904 系统里是 2027-03-16。
 * Excel 自己按 `workbookPr@date1904` 决定基准，我们也必须读它。
 */
function readDate1904(parts: OoxmlParts): boolean {
  const doc = parseXmlPart(parts, "xl/workbook.xml");
  if (!doc) return false;
  const pr = byTag(doc, "workbookPr")[0];
  return isOn(pr?.getAttribute("date1904"));
}

/**
 * 扫一遍「有、但我们不画」的内容。
 *
 * 只认**文件里真的存在**的部件（按关系找，不按目录猜），否则会对着一个纯数据
 * 工作簿报「这里有图表」。全程 best-effort：扫不出来就当作没有，不能因为这条
 * 提示把整份预览搞失败。
 */
function readHiddenContent(parts: OoxmlParts): XlsxHidden[] {
  const found = new Set<XlsxHidden>();
  for (const path of Object.keys(parts)) {
    if (!/^xl\/worksheets\/sheet[^/]*\.xml$/i.test(path)) continue;
    const doc = parseXmlPart(parts, path);
    if (!doc) continue;
    if (byTag(doc, "conditionalFormatting").length > 0) found.add("conditionalFormatting");
    if (byTag(doc, "drawing").length > 0) {
      // 有 drawing 部件不等于有图：形状、图表、图片都挂在它下面。分开看关系文件
      // 指向谁——直接报「有图表」会在只放了一张截图的工作簿上给出假话。
      const rels = readRels(parts, relsPathFor(path));
      for (const target of Object.values(rels)) {
        const part = resolvePartTarget(dirOf(path), target);
        if (/^xl\/charts\//i.test(part)) found.add("charts");
        else if (/^xl\/drawings\//i.test(part)) {
          const drawing = parseXmlPart(parts, part);
          if (!drawing) continue;
          if (byTag(drawing, "chart").length > 0) found.add("charts");
          // `sp` / `grpSp` 是形状（矩形、箭头、文本框），`pic` 是图片——图片我们画。
          if (byTag(drawing, "sp").length > 0 || byTag(drawing, "grpSp").length > 0) found.add("shapes");
        }
      }
    }
  }
  // 顺序固定，界面上那句话的措辞才不会随文件结构变化。
  return (["charts", "shapes", "conditionalFormatting"] as const).filter((k) => found.has(k));
}

function readSheetRefs(parts: OoxmlParts): SheetRef[] {
  const workbook = parseXmlPart(parts, "xl/workbook.xml");
  if (!workbook) return [];
  const rels = readRels(parts, "xl/_rels/workbook.xml.rels");
  const out: SheetRef[] = [];
  for (const sheet of byTag(workbook, "sheet")) {
    const name = sheet.getAttribute("name") ?? "";
    // 隐藏工作表（state=hidden / veryHidden）不列出来：用户在 Excel 里看不到它，
    // 预览也不该多一页。veryHidden 只能从 VBA 改回来，同样是「不该出现在界面上」。
    const state = sheet.getAttribute("state") ?? "";
    if (state === "hidden" || state === "veryHidden") continue;
    const relId = attrByLocalName(sheet, "id");
    const target = rels[relId] ?? "";
    const part = target ? resolvePartTarget("xl", target) : "";
    if (!part) continue;
    out.push({ name: name || `Sheet${out.length + 1}`, part });
  }
  return out;
}

function readSharedStrings(parts: OoxmlParts): string[] {
  const doc = parseXmlPart(parts, "xl/sharedStrings.xml");
  if (!doc) return [];
  const out: string[] = [];
  for (const si of byTag(doc, "si")) {
    // 富文本是多个 <r><t>；<rPh> 是日文注音，拼进去会让正文重复一遍读音。
    let text = "";
    for (const node of Array.from(si.getElementsByTagName("*"))) {
      if (node.localName !== "t") continue;
      if (hasPhoneticAncestor(node, si)) continue;
      text += node.textContent ?? "";
    }
    out.push(text);
  }
  return out;
}

function hasPhoneticAncestor(node: Element, stop: Element): boolean {
  for (let el = node.parentElement; el && el !== stop; el = el.parentElement) {
    if (el.localName === "rPh") return true;
  }
  return false;
}

/** 每个样式索引（cellXfs 的 s 属性）解析出来的结果。 */
interface CellStyle {
  date: boolean;
  bold: boolean;
  italic: boolean;
  fill: string;
  color: string;
  colorAuto: boolean;
  wrap: boolean;
  align: XlsxCellStyle["align"];
  valign: XlsxCellStyle["valign"];
  fontSize: number;
  /** 数字格式代码（`#,##0.00` 这种）。空串表示 `General`。 */
  numFmt: string;
  /** 边框（只含文件真的画了的那几侧）。 */
  borders: XlsxBorders;
}

const NO_STYLE: CellStyle = {
  date: false,
  bold: false,
  italic: false,
  fill: "",
  color: "",
  colorAuto: false,
  wrap: false,
  align: "general",
  valign: "bottom",
  fontSize: 0,
  numFmt: "",
  borders: {},
};

/**
 * 内置的数字格式代码（ECMA-376 的隐式表）。
 *
 * 只列「会改变显示」的那些：0-13 号是纯数字格式（`General`、`0`、`0.00`、
 * `#,##0` …），14 号之后是日期时间与会计格式。自定义格式（164 起）走
 * `styles.xml` 的 `<numFmt formatCode>`。
 *
 * 缺项时退回 `General`——那只是「少一层格式」，不会显示错值。
 */
const BUILTIN_NUM_FORMATS: Record<number, string> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: '"$"#,##0_);("$"#,##0)',
  6: '"$"#,##0_);[Red]("$"#,##0)',
  7: '"$"#,##0.00_);("$"#,##0.00)',
  8: '"$"#,##0.00_);[Red]("$"#,##0.00)',
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  12: "# ?/?",
  13: "# ??/??",
  37: "#,##0_);(#,##0)",
  38: "#,##0_);[Red](#,##0)",
  39: "#,##0.00_);(#,##0.00)",
  40: "#,##0.00_);[Red](#,##0.00)",
  41: '_(* #,##0_);_(* (#,##0);_(* "-"_);_(@_)',
  42: '_("$"* #,##0_);_("$"* (#,##0);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_);_(@_)',
  48: "##0.0E+0",
  49: "@",
};

/** `<border>` 的边 → 线宽档位与颜色。 */
const BORDER_WIDTH: Record<string, 1 | 2 | 3> = {
  thin: 1, hair: 1, dotted: 1, dashed: 1, dashDot: 1, dashDotDot: 1, slantDashDot: 1,
  medium: 2, mediumDashed: 2, mediumDashDot: 2, mediumDashDotDot: 2,
  thick: 3, double: 3,
};

function readBorders(border: Element | undefined, theme: string[], indexed: string[]): XlsxBorders {
  if (!border) return {};
  const out: XlsxBorders = {};
  for (const [side, key] of [["left", "left"], ["right", "right"], ["top", "top"], ["bottom", "bottom"]] as const) {
    const edge = byTag(border, side)[0];
    if (!edge) continue;
    const style = edge.getAttribute("style") ?? "";
    const w = BORDER_WIDTH[style];
    if (!w) continue;
    const color = byTag(edge, "color")[0];
    out[key] = { w, c: color ? colorValue(color, theme, indexed) : "" };
  }
  return out;
}

function readStyles(parts: OoxmlParts): CellStyle[] {
  const doc = parseXmlPart(parts, "xl/styles.xml");
  if (!doc) return [];
  const custom: Record<number, string> = {};
  for (const fmt of byTag(doc, "numFmt")) {
    const id = Number(fmt.getAttribute("numFmtId") ?? "");
    const code = fmt.getAttribute("formatCode") ?? "";
    if (Number.isFinite(id)) custom[id] = code;
  }
  const theme = readThemeColors(parts);
  const indexed = readIndexedColors(doc, theme);
  const fontsRoot = byTag(doc, "fonts")[0];
  const fonts = fontsRoot ? byTag(fontsRoot, "font").map((font) => readFont(font, theme, indexed)) : [];
  const fillsRoot = byTag(doc, "fills")[0];
  const fills = fillsRoot ? byTag(fillsRoot, "fill").map((fill) => readFill(fill, theme, indexed)) : [];
  const bordersRoot = byTag(doc, "borders")[0];
  const borders = bordersRoot ? byTag(bordersRoot, "border") : [];
  const xfs = byTag(doc, "cellXfs")[0];
  if (!xfs) return [];
  return byTag(xfs, "xf").map((xf) => {
    const id = Number(xf.getAttribute("numFmtId") ?? "0");
    const code = Number.isFinite(id) ? custom[id] ?? BUILTIN_NUM_FORMATS[id] ?? "" : "";
    // 「是不是日期」仍然按格式串判：内置编号表与自定义格式共用同一条规则，
    // 不维护第二份日期编号清单（那种清单一定会漏掉某个区域变体）。
    const date = Number.isFinite(id) && (BUILTIN_DATE_FORMATS.has(id) || (code !== "" && looksLikeDateFormat(code)));
    const font = fonts[Number(xf.getAttribute("fontId") ?? "")] ?? {};
    const fill = fills[Number(xf.getAttribute("fillId") ?? "")] ?? "";
    const alignment = byTag(xf, "alignment")[0];
    return {
      date,
      bold: font.bold === true,
      italic: font.italic === true,
      fill,
      color: font.color ?? "",
      colorAuto: font.colorAuto === true,
      wrap: isOn(alignment?.getAttribute("wrapText")),
      align: readAlign(alignment?.getAttribute("horizontal")),
      valign: readVAlign(alignment?.getAttribute("vertical")),
      fontSize: font.size ?? 0,
      // `General` 与空串是同一件事：不套格式。
      numFmt: date || code === "General" ? "" : code,
      borders: readBorders(borders[Number(xf.getAttribute("borderId") ?? "")], theme, indexed),
    };
  });
}

/** `<font><b/></font>` 是加粗；`<b val="0"/>` 是显式关掉。 */
function isBoldFont(font: Element): boolean {
  const b = byTag(font, "b")[0];
  if (!b) return false;
  const val = b.getAttribute("val");
  return val !== "0" && val !== "false";
}

/** OOXML 的布尔属性：`1`/`true` 为真，缺省与 `0`/`false` 为假。 */
function isOn(value: string | null | undefined): boolean {
  return value === "1" || value === "true";
}

function readAlign(value: string | null | undefined): XlsxCellStyle["align"] {
  if (value === "left" || value === "center" || value === "right") return value;
  // `justify` / `centerContinuous` / `distributed` 都当两端对齐的近似：左对齐。
  return "general";
}

/** 垂直对齐：Excel 默认是底部对齐，显式给了才改。 */
function readVAlign(value: string | null | undefined): XlsxCellStyle["valign"] {
  if (value === "top" || value === "center") return value === "center" ? "middle" : "top";
  return "bottom";
}

function readFont(
  font: Element,
  theme: string[],
  indexed: string[],
): { bold?: boolean; italic?: boolean; color?: string; colorAuto?: boolean; size?: number } {
  const out: { bold?: boolean; italic?: boolean; color?: string; colorAuto?: boolean; size?: number } = {};
  if (isBoldFont(font)) out.bold = true;
  const italic = byTag(font, "i")[0];
  if (italic && italic.getAttribute("val") !== "0" && italic.getAttribute("val") !== "false") out.italic = true;
  const color = byTag(font, "color")[0];
  const hex = color ? colorValue(color, theme, indexed) : "";
  if (hex) out.color = hex;
  // `theme="0"`（dk1）与 `theme="1"`（lt1）是自动反色槽位，见 XlsxCellStyle.colorAuto。
  const themeIndex = color?.getAttribute("theme");
  if (themeIndex === "0" || themeIndex === "1") out.colorAuto = true;
  // 11 磅是 Excel 的默认字号，写出来也只代表「没改过」——当成显式格式会让每个
  // 普通格子都背上一个样式对象，渲染层还得为它算一遍内联样式。
  const size = Number(byTag(font, "sz")[0]?.getAttribute("val") ?? "");
  if (Number.isFinite(size) && size > 0 && Math.abs(size - 11) > 0.01) out.size = size;
  return out;
}

/** 填充色；`none`/`gray125` 这类图案填充不当颜色用。 */
function readFill(fill: Element, theme: string[], indexed: string[]): string {
  const pattern = byTag(fill, "patternFill")[0];
  if (!pattern) return "";
  const type = pattern.getAttribute("patternType") ?? "none";
  if (type === "none") return "";
  // `solid` 用 fgColor 作底色；其余图案（gray125 等）是网纹，压成纯色反而更花。
  if (type !== "solid") return "";
  const fg = byTag(pattern, "fgColor")[0];
  return fg ? colorValue(fg, theme, indexed) : "";
}

/**
 * `<color>` → `#rrggbb`。
 *
 * 三种来源：`rgb="FFRRGGBB"`（前两位是 alpha）、`theme="4" tint="0.4"`（主题色板 +
 * 明暗偏移）、`indexed="64"`（旧调色板）。后两种必须换算，否则文件里写的是
 * `<fgColor theme="0" tint="-0.05"/>` 这种，直接读 `rgb` 会一个颜色都拿不到。
 */
function colorValue(el: Element, theme: string[], indexed: string[]): string {
  const rgb = el.getAttribute("rgb");
  if (rgb && rgb.length >= 6) {
    // `FFD97757` 丢掉 alpha；`D97757` 是简写，直接可用。
    const hex = rgb.length === 8 ? rgb.slice(2) : rgb;
    return `#${hex.toLowerCase()}`;
  }
  const index = el.getAttribute("indexed");
  if (index !== null && index !== "") {
    const n = Number(index);
    if (Number.isInteger(n) && n >= 0 && n < indexed.length) return indexed[n];
    return "";
  }
  const themeIndex = el.getAttribute("theme");
  if (themeIndex !== null && themeIndex !== "") {
    const n = Number(themeIndex);
    const base = Number.isInteger(n) ? theme[n] : "";
    if (!base) return "";
    const tint = Number(el.getAttribute("tint") ?? "0");
    return Number.isFinite(tint) && tint !== 0 ? applyTint(base, tint) : base;
  }
  return "";
}

/**
 * 主题色板（`xl/theme/theme1.xml` 的 `clrScheme`），按 **`<color theme="N">` 的序号**排。
 *
 * 这里有一个必须踩过一次才记得的坑：`clrScheme` 的 **XML 顺序**是
 * `dk1, lt1, dk2, lt2, accent1..6`，而 `theme="N"` 用的是 Office「主题颜色」序号
 * ——**背景/文字与深/浅是两两对调的**：
 *
 * ```
 * theme=0 → lt1（背景 1）    theme=1 → dk1（文字 1）
 * theme=2 → lt2（背景 2）    theme=3 → dk2（文字 2）
 * theme=4..9 → accent1..6    theme=10/11 → hlink/folHlink
 * ```
 *
 * 按 XML 顺序直接取的话，`theme="0"` 会拿到 `dk1`（纯黑），加负 tint 仍然是纯黑——
 * 而文件作者想表达的是「比背景色暗一档」的浅灰（`lt1` 减 25% = `#BFBFBF`）。
 * 症状就是「浅灰被渲染成纯黑」，而且怎么调 tint 公式都改不对。
 */
function readThemeColors(parts: OoxmlParts): string[] {
  const doc = parseXmlPart(parts, "xl/theme/theme1.xml");
  // 与上面同一套序号：0/1 是背景/文字，2/3 是背景 2/文字 2。
  const fallback = [
    "#ffffff", "#000000", "#e7e6e6", "#44546a",
    "#4472c4", "#ed7d31", "#a5a5a5", "#ffc000", "#5b9bd5", "#70ad47",
    "#0563c1", "#954f72",
  ];
  if (!doc) return fallback;
  const scheme = byTag(doc, "clrScheme")[0];
  if (!scheme) return fallback;
  // XML 里按名字取，不靠位置：`<a:dk1>`/`<a:lt1>` 的顺序是规范规定的，但换一个
  // 生成器就可能重排，按名字查一次的成本可以忽略。
  const byName = new Map<string, string>();
  for (const node of Array.from(scheme.children)) {
    const srgb = byTag(node, "srgbClr")[0];
    const sys = byTag(node, "sysClr")[0];
    const hex = srgb?.getAttribute("val") ?? sys?.getAttribute("lastClr") ?? "";
    if (hex) byName.set(node.localName, `#${hex.toLowerCase()}`);
  }
  const order = [
    "lt1", "dk1", "lt2", "dk2",
    "accent1", "accent2", "accent3", "accent4", "accent5", "accent6",
    "hlink", "folHlink",
  ];
  const out = order.map((name, i) => byName.get(name) ?? fallback[i] ?? "#000000");
  return out;
}

/**
 * 旧调色板（`indexed="N"`）。只覆盖前 64 个里常用的那些，其余留空。
 *
 * 64/65 是系统前景/背景色（`indexed="64"` 几乎每个填充都带，含义是「自动」）。
 */
const INDEXED_COLORS = [
  "#000000", "#ffffff", "#ff0000", "#00ff00", "#0000ff", "#ffff00", "#ff00ff", "#00ffff",
  "#000000", "#ffffff", "#ff0000", "#00ff00", "#0000ff", "#ffff00", "#ff00ff", "#00ffff",
  "#800000", "#008000", "#000080", "#808000", "#800080", "#008080", "#c0c0c0", "#808080",
  "#9999ff", "#993366", "#ffffcc", "#ccffff", "#660066", "#ff8080", "#0066cc", "#ccccff",
  "#000080", "#ff00ff", "#ffff00", "#00ffff", "#800080", "#800000", "#008080", "#0000ff",
  "#00ccff", "#ccffff", "#ccffcc", "#ffff99", "#99ccff", "#ff99cc", "#cc99ff", "#ffcc99",
  "#3366ff", "#33cccc", "#99cc00", "#ffcc00", "#ff9900", "#ff6600", "#666699", "#969696",
  "#003366", "#339966", "#003300", "#333300", "#993300", "#993366", "#333399", "#333333",
];

function readIndexedColors(doc: Document, _theme: string[]): string[] {
  const out = INDEXED_COLORS.slice();
  // 文件可以在 `<colors><indexedColors>` 里重定义调色板，这时以文件为准。
  const custom = byTag(doc, "indexedColors")[0];
  if (custom) {
    byTag(custom, "rgbColor").forEach((el, i) => {
      const rgb = el.getAttribute("rgb") ?? "";
      if (rgb.length >= 6) out[i] = `#${(rgb.length === 8 ? rgb.slice(2) : rgb).toLowerCase()}`;
    });
  }
  return out;
}

/**
 * 主题色 + tint（-1 全黑 … 0 原色 … 1 全白）。
 *
 * Excel 的 tint 是在 HSL 亮度上插值，不是简单的线性混合；这里用 HSL 做，色相才不会
 * 在浅色底纹上偏（线性混白会把 `#4874CB` 的浅色调压成灰蓝）。
 */
function applyTint(hex: string, tint: number): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  const [h, s, l] = rgbToHsl(rgb);
  const next = tint < 0 ? l * (1 + tint) : l * (1 - tint) + tint;
  return hslToHex(h, s, Math.min(1, Math.max(0, next)));
}

function parseHex(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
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

/** 自定义格式串是否在表达日期/时间（去掉字面量与 `[Red]` 之类的修饰后看字母）。 */
function looksLikeDateFormat(code: string): boolean {
  const cleaned = code
    .replace(/"[^"]*"/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\\./g, "")
    .toLowerCase();
  return /[ymdhs]/.test(cleaned);
}

function readSheet(
  parts: OoxmlParts,
  ref: SheetRef,
  shared: string[],
  styles: CellStyle[],
  date1904: boolean,
): XlsxSheet {
  const doc = parseXmlPart(parts, ref.part);
  if (!doc) {
    return {
      name: ref.name, rows: [], kinds: [], styles: [], rowNumbers: [],
      merges: [], colWidths: [], rowHeights: [], images: [],
      frozen: { rows: 0, cols: 0 }, colNumbers: [], truncated: false,
    };
  }
  const rows: string[][] = [];
  const kinds: XlsxCellKind[][] = [];
  const cellStyles: (XlsxCellStyle | null)[][] = [];
  const rowNumbers: number[] = [];
  const rowHeights: number[] = [];
  const hiddenRows = new Set<number>();
  let truncated = false;

  // 直接遍历 live 的 HTMLCollection，不先 Array.from：十万行的 sheet 会白建一个
  // 十万个元素的数组，而我们只取前 XLSX_MAX_ROWS 行。
  //
  // **行号必须跟着走**：`<row r>` 会跳号（整行没有任何内容时 Excel 不写这一行），
  // 拿数组下标当行号的话，跳过一行之后下面所有内容都上移一格、与合并区域对不上
  // （实测「排班表.xlsx」跳了 7 处，从第 18 行起整表错位）。
  //
  // **跳过的行要补成空行**，不能压缩掉：那些行是表格里的留白（月与月之间的间隔），
  // 压缩之后上下两块粘在一起，看起来像同一张表。补空行还能让 `rows` 的下标与
  // Excel 行号一一对应，渲染层不必再查 `rowNumbers`。
  const push = (node: Element) => {
    const row = readRow(node, shared, styles, date1904);
    if (row.truncated) truncated = true;
    const declared = Number(node.getAttribute("r") ?? "");
    const prev = rowNumbers.length > 0 ? rowNumbers[rowNumbers.length - 1] : 0;
    const rowNo = Number.isInteger(declared) && declared > 0 ? declared : prev + 1;
    // 补上被跳过的行（上限保护：一个 `r="1000000"` 的脏行不该把数组撑爆）。
    // 补空行时也要守住行数上限：留一行给本行，补到 `XLSX_MAX_ROWS - 1` 就停。
    const wanted = rowNo - prev - 1;
    const missing = Math.min(wanted, XLSX_MAX_ROWS - 1 - rows.length);
    for (let i = 0; i < missing; i += 1) {
      rows.push([]);
      kinds.push([]);
      cellStyles.push([]);
      rowNumbers.push(prev + i + 1);
      rowHeights.push(0);
    }
    // 补空行被截断（中间空得太多）同样是「还有内容没显示」。
    if (missing < wanted) truncated = true;
    if (rows.length >= XLSX_MAX_ROWS) {
      truncated = true;
      return;
    }
    // 隐藏行照常解析（合并区域、图片锚点都要靠它占位），只记下网格下标，
    // 由 `keptRows` 统一剔除——在 push 里就跳过的话，行号与下标会脱节。
    if (isOn(node.getAttribute("hidden"))) hiddenRows.add(rows.length);
    rows.push(row.cells);
    kinds.push(row.kinds);
    cellStyles.push(row.styles);
    rowNumbers.push(rowNo);
    // `<row ht>` 是磅值；`customHeight` 才代表「作者真的设过」，没设时沿用默认行高。
    // 行高上限：`ht="69"` 这种是「这一周排了三个人」撑出来的，按原值画会得到
    // 92px 的行，一屏只剩 5 行。预览要的是结构，不是逐像素还原，所以夹到 2.2 倍
    // 默认行高——够放下两三行文字，又不会把表拉长。
    const ht = Number(node.getAttribute("ht") ?? "");
    const px = isOn(node.getAttribute("customHeight")) && Number.isFinite(ht) && ht > 0 ? ptToPx(ht) : 0;
    rowHeights.push(px > 0 ? Math.min(px, MAX_ROW_HEIGHT) : 0);
  };
  const rowNodes = doc.getElementsByTagName("row");
  if (rowNodes.length > 0) {
    for (let i = 0; i < rowNodes.length; i += 1) {
      if (rows.length >= XLSX_MAX_ROWS) {
        truncated = true;
        break;
      }
      push(rowNodes[i]);
    }
  } else {
    // 带前缀的生成器（`<x:row>`）：只能按本地名扫，文件不多见。
    for (const node of byTag(doc, "row")) {
      if (rows.length >= XLSX_MAX_ROWS) {
        truncated = true;
        break;
      }
      push(node);
    }
  }

  // 尾部空行（Excel 常留一堆格式化过的空行）不占预览空间。
  while (rows.length > 0 && rows[rows.length - 1].every((v) => v === "")) {
    rows.pop();
    kinds.pop();
    cellStyles.pop();
    rowNumbers.pop();
    rowHeights.pop();
    hiddenRows.delete(rows.length);
  }
  // 合并区域按 **Excel 行号** 给，折成网格下标要过 `rowNumbers`（见 `readMerges`）。
  const merges = readMerges(doc, rowNumbers);
  // 列数要连图片一起算：图片常常铺在右侧一片「没有文字」的列上，只按文本算的话
  // 那些列不在范围内，图片会被裁掉或整张丢掉。
  const rawImages = readImages(parts, ref.part, rowNumbers);
  const colCount = Math.max(
    rows.reduce((max, row) => Math.max(max, row.length), 0),
    merges.reduce((max, m) => Math.max(max, m.c2 + 1), 0),
    rawImages.reduce((max, img) => Math.max(max, img.c2 + 1), 0),
  );
  const colWidths = readColWidths(doc, colCount);
  const hiddenCols = readHiddenCols(doc, colCount);
  // **整列为空就整列去掉**：表里常有一批只被设过格式、从没有内容的列（A 列、
  // 右侧的辅助列），它们占着列宽却一个字都没有，把能读的几列挤到只能缩放看。
  // 只有「全空、不在合并区域里、也没有图片压在上面」才去掉。
  //
  // 隐藏列同样剔掉：Excel 里看不见的辅助列/中间计算列，预览里摆出来与「对照
  // Excel 看」的目的正好相反。合并区域盖住的隐藏列保留——少了它标题会断在半路。
  const keep = keptColumns(rows, merges, rawImages, colCount, hiddenCols);
  // 没设行高的行用默认值（Excel 默认 13.5 磅 ≈ 18px），上下留一点内边距。
  const defaultHeight = readDefaultRowHeight(doc);
  const heights = rowHeights.map((h) => (h > 0 ? h : defaultHeight));
  const keptRows = keptRowIndexes(rows, merges, rawImages, hiddenRows);
  // 列号是 **Excel 列号（1 起）**：列被剔掉之后网格下标会往前挪，表头要报
  // 「C 列」就只能从这里取，不能拿网格下标 +1。
  const colNumbers = keep.map((c) => c + 1);
  const remap = new Map<number, number>();
  keep.forEach((c, i) => remap.set(c, i));
  const rowRemap = new Map<number, number>();
  keptRows.forEach((r, i) => rowRemap.set(r, i));
  const colRemap = new Array<number>(colCount).fill(-1);
  keep.forEach((c, i) => { colRemap[c] = i; });
  // 行是「短数组」（尾部空格已经裁掉），越界要补默认值，否则会留下 undefined。
  // 剔完列之后再按行裁一次尾部空值：中间被剔掉的列会留下 `""`，但**行尾**的
  // 空值仍然是「这一行到这儿就没了」，留着会让每行都一样长、表格右侧多出一片空列。
  // 三个数组按同一个长度切，`rows` / `kinds` / `styles` 的下标才对得上。
  const trimLength = (row: string[]) => {
    let n = row.length;
    while (n > 0 && row[n - 1] === "") n -= 1;
    return n;
  };
  const pick = <T,>(row: T[], fill: T, width: number): T[] => {
    const out: T[] = [];
    for (let i = 0; i < width; i += 1) out.push(row[keep[i]] ?? fill);
    return out;
  };
  // 长度按**原始行**算（`rows[r]` 是原始列下标），再夹到剔完之后的列数：
  // 尾部那个非空格子可能正好落在被剔掉的列上，那时它不该再撑出一列空位。
  const widths = keptRows.map((r) => Math.min(trimLength(rows[r] ?? []), keep.length));

  return {
    name: ref.name,
    rows: keptRows.map((r, i) => pick(rows[r] ?? [], "", widths[i])),
    kinds: keptRows.map((r, i) => pick(kinds[r] ?? [], "text" as XlsxCellKind, widths[i])),
    styles: keptRows.map((r, i) => pick(cellStyles[r] ?? [], null, widths[i])),
    rowNumbers: keptRows.map((r) => rowNumbers[r] ?? r + 1),
    merges: merges
      .map((m) => ({
        r1: rowRemap.get(m.r1) ?? -1,
        r2: rowRemap.get(m.r2) ?? -1,
        c1: remap.get(m.c1) ?? -1,
        c2: remap.get(m.c2) ?? -1,
      }))
      .filter((m) => m.r1 >= 0 && m.r2 >= 0 && m.c1 >= 0 && m.c2 >= 0),
    colWidths: pick(colWidths, 72, keep.length),
    rowHeights: keptRows.map((r) => heights[r] ?? defaultHeight),
    // 列被剔除过，图片的列下标也要跟着换。图片的右边界常常落在被剔掉的空白列上，
    // 那时不能整张丢掉——退到「这个方向上最后一个还在的列」（见 `remapCol`）。
    // 行同理：图片锚在隐藏行上时退到上一行。
    images: rawImages
      .map((img) => ({
        ...img,
        r1: remapRow(rowRemap, img.r1),
        r2: remapRow(rowRemap, img.r2),
        c1: remapCol(colRemap, img.c1),
        c2: remapCol(colRemap, img.c2),
      }))
      .filter((img) => img.r1 >= 0 && img.r2 >= img.r1 && img.c1 >= 0 && img.c2 >= img.c1),
    frozen: readFrozen(doc, colNumbers, keptRows.map((r) => rowNumbers[r] ?? r + 1)),
    colNumbers,
    truncated,
  };
}

/**
 * 哪些列要画：有内容的、落在合并区域里的、图片压着的，且**不是隐藏列**。
 *
 * 合并区域要整段保留——跨列标题的右半截是空的，但少了它标题就断在半路。
 */
function keptColumns(
  rows: string[][],
  merges: XlsxMerge[],
  images: XlsxImage[],
  colCount: number,
  hidden: Set<number>,
): number[] {
  const used = new Set<number>();
  for (const row of rows) {
    row.forEach((v, c) => {
      if (v !== "") used.add(c);
    });
  }
  for (const m of merges) {
    for (let c = m.c1; c <= m.c2; c += 1) used.add(c);
  }
  // 图片所在的列也要留：很多表把截图放在右侧的空白区里，那一列本身没有文字，
  // 按「空列」去掉的话图片会整块消失（实测一份排班表，30 张图全被剔掉）。
  for (const img of images) {
    for (let c = img.c1; c <= img.c2; c += 1) used.add(c);
  }
  // 隐藏列只在「合并区域 / 图片还指着它」时留下——那些内容不能因为列被隐藏就消失。
  const pinned = new Set<number>();
  for (const m of merges) {
    for (let c = m.c1; c <= m.c2; c += 1) pinned.add(c);
  }
  for (const img of images) {
    for (let c = img.c1; c <= img.c2; c += 1) pinned.add(c);
  }
  const out: number[] = [];
  for (let c = 0; c < colCount; c += 1) {
    if (hidden.has(c) && !pinned.has(c)) continue;
    if (used.has(c)) out.push(c);
  }
  return out;
}

/**
 * 哪些行要画：隐藏行剔掉，但**合并区域与图片压着的行**要留。
 *
 * 与 `keptColumns` 同一条口径：隐藏是「作者在 Excel 里折叠起来了」，而合并/图片
 * 是「这块地方有内容」。只按 `hidden` 剔，一张合并了隐藏行的表会把标题整条弄丢。
 */
function keptRowIndexes(
  rows: string[][],
  merges: XlsxMerge[],
  images: XlsxImage[],
  hidden: Set<number>,
): number[] {
  const pinned = new Set<number>();
  for (const m of merges) {
    for (let r = m.r1; r <= m.r2; r += 1) pinned.add(r);
  }
  for (const img of images) {
    for (let r = img.r1; r <= img.r2; r += 1) pinned.add(r);
  }
  const out: number[] = [];
  for (let r = 0; r < rows.length; r += 1) {
    if (hidden.has(r) && !pinned.has(r)) continue;
    out.push(r);
  }
  return out;
}

/** 读 `<col hidden="1">`，展开成「哪些网格列被隐藏」。 */
function readHiddenCols(doc: Document, colCount: number): Set<number> {
  const out = new Set<number>();
  for (const col of byTag(doc, "col")) {
    if (!isOn(col.getAttribute("hidden"))) continue;
    const min = Number(col.getAttribute("min") ?? "");
    const max = Number(col.getAttribute("max") ?? "");
    if (!Number.isFinite(min) || !Number.isFinite(max)) continue;
    for (let c = Math.max(1, min); c <= Math.min(max, colCount); c += 1) out.add(c - 1);
  }
  return out;
}

/**
 * 读冻结窗格（`<sheetView><pane ySplit="1" topLeftCell="A2" .../>`）。
 *
 * 冻结的是「前 N 行 / 前 N 列」。注意 `topLeftCell` 给的是**冻结区右下角的下一格**，
 * 拿它当冻结行数会多钉一行——所以只认 `ySplit` / `xSplit` 两个数字。
 *
 * 冻结行数/列数要折成**渲染后的网格下标**：隐藏行列与空列被剔掉之后，
 * 「冻结前 1 行」在渲染层未必还是第 1 行。折不出来就不钉（宁可少钉，不能钉错）。
 */
function readFrozen(doc: Document, colNumbers: number[], rowNumbers: number[]): XlsxFrozen {
  const pane = byTag(doc, "pane")[0];
  if (!pane) return { rows: 0, cols: 0 };
  const state = pane.getAttribute("state") ?? "";
  // `frozenSplit` 是「冻结但允许调整」，一样按冻结处理；`split` 是老式的窗口分割，
  // 它不是钉住，别当成冻结。
  if (state !== "frozen" && state !== "frozenSplit") return { rows: 0, cols: 0 };
  const ySplit = Number(pane.getAttribute("ySplit") ?? "0");
  const xSplit = Number(pane.getAttribute("xSplit") ?? "0");
  const frozenRows = Number.isInteger(ySplit) && ySplit > 0 ? ySplit : 0;
  const frozenCols = Number.isInteger(xSplit) && xSplit > 0 ? xSplit : 0;
  // 冻结的是「Excel 的前 N 行/列」，折算成渲染后还剩几个：隐藏掉的不算。
  const rows = frozenRows === 0 ? 0 : rowNumbers.filter((n) => n <= frozenRows).length;
  const cols = frozenCols === 0 ? 0 : colNumbers.filter((n) => n <= frozenCols).length;
  return { rows, cols };
}

/**
 * 旧行号 → 新行号。落点被剔掉（隐藏行）时往上退到最近一个还在的行。
 *
 * 图片锚在隐藏行上时不能整张丢掉——那是「一块有内容的地方」，不是「折叠起来的
 * 辅助数据」。往上找不到（整段都在顶部被剔掉）才返回 -1。
 */
function remapRow(rowRemap: Map<number, number>, row: number): number {
  for (let r = row; r >= 0; r -= 1) {
    const hit = rowRemap.get(r);
    if (hit !== undefined) return hit;
  }
  return -1;
}

/** 磅 → 像素（96 DPI）。行高与字号都走这一条。 */
function ptToPx(pt: number): number {
  return Math.round((pt * 96) / 72);
}

/**
 * Excel 的列宽单位是「标准字体的字符数」，不是像素。
 *
 * 换算沿用业界公式：`px = round(chars * 7 + 5)`（默认字体 11pt 下 1 字符约 7px，
 * 另有 5px 内边距）。这是近似值——真正的宽度取决于字体度量，但用于「看起来像
 * 表格」足够，而且不会因为字体不同而抖。
 */
function charsToPx(chars: number): number {
  return Math.round(chars * 7 + 5);
}

/** 读 `<cols>`，展开成「每一列多少 px」。没有声明时用 `defaultColWidth`。 */
function readColWidths(doc: Document, colCount: number): number[] {
  const sheetFormat = byTag(doc, "sheetFormatPr")[0];
  const defChars = Number(sheetFormat?.getAttribute("defaultColWidth") ?? "");
  const base = Number.isFinite(defChars) && defChars > 0 ? charsToPx(defChars) : 72;
  const out = new Array<number>(colCount).fill(base);
  for (const col of byTag(doc, "col")) {
    const min = Number(col.getAttribute("min") ?? "");
    const max = Number(col.getAttribute("max") ?? "");
    const width = Number(col.getAttribute("width") ?? "");
    if (!Number.isFinite(min) || !Number.isFinite(max)) continue;
    const px = Number.isFinite(width) && width > 0 ? charsToPx(width) : base;
    // min/max 是 1 起、含端点；夹在渲染范围内，`A1:ZZ1` 那种宽声明不会撑爆。
    for (let c = Math.max(1, min); c <= Math.min(max, colCount); c += 1) out[c - 1] = px;
  }
  return out;
}

/** 默认行高（磅 → px）；没有声明时用 Excel 的 13.5 磅。 */
function readDefaultRowHeight(doc: Document): number {
  const sheetFormat = byTag(doc, "sheetFormatPr")[0];
  const pt = Number(sheetFormat?.getAttribute("defaultRowHeight") ?? "");
  return Number.isFinite(pt) && pt > 0 ? ptToPx(pt) : 18;
}

/**
 * 旧列号 → 新列号。落点被剔掉时往左退到最近一个还在的列；左边一个都没有才返回 -1。
 *
 * 图片的 `to` 列常常指向一片空白列（图片往右铺过空白区），严格按 -1 丢弃会让
 * 大部分图片消失——实测 30 张里只剩 2 张。
 */
function remapCol(colRemap: number[], col: number): number {
  if (col < 0) return -1;
  for (let c = Math.min(col, colRemap.length - 1); c >= 0; c -= 1) {
    if (colRemap[c] >= 0) return colRemap[c];
  }
  return -1;
}

/** 只认位图：媒体目录里还可能有 wmf/emf 这类浏览器不认的矢量格式。 */
function isBitmapPart(path: string): boolean {
  return /^xl\/media\/.+\.(png|jpe?g|gif|webp|bmp)$/i.test(path);
}

/**
 * 读工作表里的浮动图片。
 *
 * 链路是三步：worksheet 的 `<drawing r:id>` → `sheet1.xml.rels` → `drawingN.xml`；
 * 图片字节再由 `drawingN.xml.rels` 的 `r:embed` 指到 `xl/media/*`。三处任一缺失都
 * 只是没有图片，不能影响表格本身——所以全程 best-effort。
 *
 * 位置按 `from`/`to` 的 `<col>/<row>` 折成网格下标（0 起）。`to` 是开区间语义上
 * 贴着右下角，这里取 `-1` 落回实际覆盖的最后一格，避免多占一列。
 */
function readImages(parts: OoxmlParts, sheetPart: string, rowNumbers: number[]): XlsxImage[] {
  const sheetRels = readRels(parts, relsPathFor(sheetPart));
  const sheetDoc = parseXmlPart(parts, sheetPart);
  if (!sheetDoc) return [];
  const out: XlsxImage[] = [];
  const indexOfRow = new Map<number, number>();
  rowNumbers.forEach((n, i) => indexOfRow.set(n, i));
  for (const drawing of byTag(sheetDoc, "drawing")) {
    const relId = attrByLocalName(drawing, "id");
    const target = sheetRels[relId] ?? "";
    if (!target) continue;
    const drawingPath = resolvePartTarget(dirOf(sheetPart), target);
    const doc = parseXmlPart(parts, drawingPath);
    if (!doc) continue;
    const drawingRels = readRels(parts, relsPathFor(drawingPath));
    for (const anchor of byTag(doc, "twoCellAnchor").concat(byTag(doc, "oneCellAnchor"))) {
      const pic = byTag(anchor, "pic")[0];
      if (!pic) continue;
      const blip = byTag(pic, "blip")[0];
      const embed = blip ? attrByLocalName(blip, "embed") : "";
      const mediaPart = resolvePartTarget(dirOf(drawingPath), drawingRels[embed] ?? "");
      const bytes = parts[mediaPart];
      if (!bytes || !isBitmapPart(mediaPart)) continue;
      const from = byTag(anchor, "from")[0];
      const to = byTag(anchor, "to")[0];
      if (!from) continue;
      const fromCol = Number(byTag(from, "col")[0]?.textContent ?? "");
      const fromRow = Number(byTag(from, "row")[0]?.textContent ?? "");
      const toCol = Number(byTag(to, "col")[0]?.textContent ?? "");
      const toRow = Number(byTag(to, "row")[0]?.textContent ?? "");
      if (!Number.isInteger(fromCol) || !Number.isInteger(fromRow)) continue;
      // 锚点常常落在**没有任何内容的行**上（图片独占一块空白区，那一行在
      // `<sheetData>` 里根本不存在）。找不到时退到「它上面最近的那一行」，
      // 而不是把整张图丢掉——实测 30 张图里有 28 张因此消失。
      const gridRow = nearestRow(indexOfRow, fromRow + 1, 0);
      if (gridRow === undefined) continue;
      // 这里拿到的还是**原始列号**：列的重映射（剔除空列）在 `readSheet` 里做，
      // 因为「哪些列要保留」本身要参考图片位置，先有图片才能定列。
      const gridCol = fromCol;
      const endRow = Number.isInteger(toRow) ? (nearestRow(indexOfRow, toRow + 1, gridRow) ?? gridRow) : gridRow;
      const endCol = Number.isInteger(toCol) ? toCol : gridCol;
      out.push({
        src: `data:${mediaTypeFor(mediaPart)};base64,${base64Of(bytes)}`,
        r1: gridRow,
        c1: gridCol,
        r2: Math.max(gridRow, endRow),
        // `to` 是「贴着右下角」的开区间：减一格才是实际覆盖的最后一列，但不能越过起点。
        c2: Math.max(gridCol, endCol - 1),
      });
    }
  }
  return out;
}

/**
 * 找「离这一行最近的网格下标」：精确命中就用它，否则往上找最近的一个。
 *
 * 图片锚点经常指向完全空白的行（那一行没有任何 `<c>`，`<sheetData>` 里就没有它），
 * 而 `rows` 是紧凑的。丢掉这些图片等于整块内容消失，所以退到上一行画。
 */
function nearestRow(indexOfRow: Map<number, number>, excelRow: number, min: number): number | undefined {
  const exact = indexOfRow.get(excelRow);
  if (exact !== undefined) return exact;
  for (let r = excelRow - 1; r > 0; r -= 1) {
    const hit = indexOfRow.get(r);
    if (hit !== undefined) return Math.max(hit, min);
  }
  return undefined;
}

/** 包内路径的目录部分（`xl/worksheets/sheet1.xml` → `xl/worksheets`）。 */
function dirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

/** Uint8Array → base64。分块拼，几 MB 的图一次性展开成字符串容易爆栈。 */
function base64Of(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 读 `<mergeCells>` 并折算成网格下标。
 *
 * 两件事都必须做对：
 * - **行号 → 下标**：`ref` 用的是 Excel 行号，而 `rows` 是紧凑排列（跳号已压掉），
 *   直接当 0 起下标用会让整块合并落到别的行上；
 * - **有值的格不能被藏掉**：合并区域里除左上格外在 Excel 里通常是空的，但程序
 *   生成的文件常常留着值。所以渲染层只在左上格真有内容时才让出跨度，其余格照常
 *   显示自己的值——否则那些内容就凭空消失了。
 * 跨度夹在 `XLSX_MAX_COLS` 内，否则一个 `A1:ZZ1` 会让表格横着撑出去。
 */
function readMerges(doc: Document, rowNumbers: number[]): XlsxMerge[] {
  if (rowNumbers.length === 0) return [];
  // Excel 行号 → 网格下标。表里没有的行说明被截断或本来就没有内容。
  const indexOfRow = new Map<number, number>();
  rowNumbers.forEach((n, i) => indexOfRow.set(n, i));
  const out: XlsxMerge[] = [];
  for (const node of byTag(doc, "mergeCell")) {
    const range = (node.getAttribute("ref") ?? "").split(":");
    if (range.length !== 2) continue;
    const from = parseRef(range[0]);
    const to = parseRef(range[1]);
    if (!from || !to) continue;
    const r1 = indexOfRow.get(Math.min(from.r, to.r) + 1);
    const r2 = indexOfRow.get(Math.max(from.r, to.r) + 1);
    if (r1 === undefined || r2 === undefined) continue;
    const c1 = Math.min(from.c, to.c);
    const c2 = Math.min(Math.max(from.c, to.c), XLSX_MAX_COLS - 1);
    if (r1 > r2 || c1 > c2) continue;
    // 单格「合并」没有意义，画出来只是多一次分支。
    if (r1 === r2 && c1 === c2) continue;
    out.push({ r1, c1, r2, c2 });
  }
  return out;
}

/** `A1` → `{r, c}`（0 起）；认不出返回 null。 */
function parseRef(ref: string): { r: number; c: number } | null {
  const match = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!match) return null;
  const c = columnIndex(match[1]);
  const r = Number(match[2]) - 1;
  if (c < 0 || !Number.isInteger(r) || r < 0) return null;
  return { r, c };
}

/** 读一行单元格。缺 `r` 引用的格按上一格的下一列放，不让整行错位。 */
function readRow(
  row: Element,
  shared: string[],
  styles: CellStyle[],
  date1904: boolean,
): {
  cells: string[];
  kinds: XlsxCellKind[];
  styles: (XlsxCellStyle | null)[];
  truncated: boolean;
} {
  const cells: string[] = [];
  const kinds: XlsxCellKind[] = [];
  const cellStyles: (XlsxCellStyle | null)[] = [];
  let truncated = false;
  let nextIndex = 0;
  for (const cell of byTag(row, "c")) {
    const ref = attrByLocalName(cell, "r").replace(/[0-9]/g, "");
    // 部分生成器（以及手写测试数据）会省略 r：按顺序排，比整格丢掉好。
    const index = ref ? columnIndex(ref) : nextIndex;
    if (index < 0) continue;
    nextIndex = index + 1;
    if (index >= XLSX_MAX_COLS) {
      truncated = true;
      continue;
    }
    while (cells.length < index) {
      cells.push("");
      kinds.push("text");
      cellStyles.push(null);
    }
    const value = cellValue(cell, shared, styles, date1904);
    cells[index] = value.text;
    kinds[index] = value.kind;
    cellStyles[index] = value.style;
  }
  while (cells.length > 0 && cells[cells.length - 1] === "") {
    cells.pop();
    kinds.pop();
    cellStyles.pop();
  }
  return { cells, kinds, styles: cellStyles, truncated };
}

function styleOf(cell: Element, styles: CellStyle[]): CellStyle {
  const index = Number(cell.getAttribute("s") ?? "");
  if (!Number.isFinite(index)) return NO_STYLE;
  return styles[index] ?? NO_STYLE;
}

/** 解析出来的样式 → 渲染层用的那份；全是默认值时给 null，省一次对象与一次 style 合并。 */
function publicStyle(style: CellStyle): XlsxCellStyle | null {
  const noBorder = Object.keys(style.borders).length === 0;
  const plain =
    !style.bold && !style.italic && !style.fill && !style.color && !style.wrap &&
    style.align === "general" && style.valign === "bottom" && style.fontSize === 0 && noBorder;
  if (plain) return null;
  return {
    bold: style.bold,
    fill: style.fill,
    color: style.color,
    colorAuto: style.colorAuto,
    wrap: style.wrap,
    align: style.align,
    valign: style.valign,
    fontSize: style.fontSize,
    italic: style.italic,
    borders: style.borders,
  };
}

function cellValue(
  cell: Element,
  shared: string[],
  styles: CellStyle[],
  date1904: boolean,
): { text: string; kind: XlsxCellKind; style: XlsxCellStyle | null } {
  const style = styleOf(cell, styles);
  const out = publicStyle(style);
  const type = cell.getAttribute("t") ?? "n";
  if (type === "inlineStr") {
    const is = byTag(cell, "is")[0];
    return { text: clip(is ? textOf(is) : ""), kind: "text", style: out };
  }
  const v = byTag(cell, "v")[0];
  const raw = v ? (v.textContent ?? "") : "";
  if (!raw) {
    // 只存了公式、没有缓存值（openpyxl / 未重算的文件就是这样）：显示公式本身，
    // 比给用户一个空格子有用，也说明「这里原本有内容」。
    const formula = byTag(cell, "f")[0];
    const expr = formula ? (formula.textContent ?? "").trim() : "";
    return { text: expr ? clip(`=${expr}`) : "", kind: "text", style: out };
  }
  switch (type) {
    case "s": {
      const idx = Number(raw);
      const text = Number.isInteger(idx) ? shared[idx] ?? "" : "";
      return { text: clip(text), kind: "text", style: out };
    }
    case "b":
      return { text: raw === "1" ? "TRUE" : "FALSE", kind: "bool", style: out };
    case "str":
    case "e":
      return { text: clip(raw), kind: "text", style: out };
    default: {
      const num = Number(raw);
      if (!Number.isFinite(num)) return { text: clip(raw), kind: "text", style: out };
      if (style.date) return { text: formatExcelDate(num, date1904), kind: "date", style: out };
      // 数字格式代码只影响显示：`0.125` 配 `0.0%` 要显示成 `12.5%`，而不是 `0.125`。
      // 不套格式（`General`）时走 `formatValue` 的 `General` 分支，顺带把
      // `0.30000000000000004` 这类浮点噪声抹掉。
      return { text: clip(formatValue(num, style.numFmt)), kind: "number", style: out };
    }
  }
}

function clip(text: string): string {
  const oneLine = text.replace(/\r\n?/g, "\n");
  if (oneLine.length <= MAX_CELL_CHARS) return oneLine;
  return `${oneLine.slice(0, MAX_CELL_CHARS)}…`;
}




/**
 * Excel 序列号 → 文本。
 *
 * 基准是 1899-12-30（Excel 把 1900-02-29 当成存在的日期，这个基准已经把偏差吃掉）。
 * 序列号小于 1 表示只有时间。
 *
 * `date1904` 是 Mac 版 Excel 的老日期系统（`workbookPr date1904="1"`）：基准整体
 * 后移 1462 天。读漏它的话，这类文件里**每一个日期都偏 4 年 1 天**，而且不报错。
 */
export function formatExcelDate(serial: number, date1904 = false): string {
  if (!Number.isFinite(serial)) return "";
  const ms = Math.round(serial * 86400000);
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const date = new Date(epoch + ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  const hms = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
  if (serial < 1) return hms;
  const hasTime = date.getUTCHours() !== 0 || date.getUTCMinutes() !== 0 || date.getUTCSeconds() !== 0;
  return hasTime ? `${ymd} ${hms}` : ymd;
}

/** 列字母（A、AB）→ 0 起索引；认不出来返回 -1。 */
export function columnIndex(letters: string): number {
  if (!letters) return -1;
  let n = 0;
  for (const ch of letters.toUpperCase()) {
    const code = ch.charCodeAt(0) - 65;
    if (code < 0 || code > 25) return -1;
    n = n * 26 + code + 1;
  }
  return n - 1;
}
