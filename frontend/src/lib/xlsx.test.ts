import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { columnIndex, formatExcelDate, parseXlsx, XLSX_MAX_ROWS } from "./xlsx";

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const R_NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL_NS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';

function zip(parts: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, text] of Object.entries(parts)) entries[name] = new TextEncoder().encode(text);
  return zipSync(entries);
}

function workbook(rows: string, sheets = `<sheet name="数据" sheetId="1" r:id="rId1"/>`): Uint8Array {
  return zip({
    "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets>${sheets}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
      <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/>
    </Relationships>`,
    "xl/sharedStrings.xml": `<?xml version="1.0"?><sst ${NS} count="4">
      <si><t>姓名</t></si>
      <si><t>张三</t></si>
      <si><r><t>富</t></r><r><t>文本</t></r></si>
      <si><t>读音</t><rPh sb="0" eb="1"><t>よみ</t></rPh></si>
    </sst>`,
    "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
      <numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/></numFmts>
      <cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs>
    </styleSheet>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rows}</sheetData></worksheet>`,
  });
}

/** 相对亮度（0 黑 … 1 白），只用于断言「这是浅色」。 */
function luminanceOf(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return 0;
  const n = parseInt(m[1], 16);
  const ch = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255);
}

describe("parseXlsx", () => {
  it("把共享字符串、数字、日期、布尔与内联字符串摊成表格", () => {
    const doc = parseXlsx(workbook(`
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2"><v>42</v></c><c r="B2" s="1"><v>45000</v></c></row>
      <row r="3"><c r="A3" t="inlineStr"><is><t>内联</t></is></c><c r="C3" t="b"><v>1</v></c><c r="D3" t="s"><v>2</v></c></row>
    `));
    expect(doc.sheets).toHaveLength(1);
    expect(doc.sheets[0].name).toBe("数据");
    expect(doc.sheets[0].rows).toEqual([
      ["姓名", "张三"],
      ["42", "2023-03-15"],
      // B3 空着但 C3 要留在第 3 列：中间补空串，不能把值挤到左边。
      ["内联", "", "TRUE", "富文本"],
    ]);
    expect(doc.sheets[0].truncated).toBe(false);
  });

  it("自定义日期格式按日期渲染，注音不拼进正文", () => {
    const doc = parseXlsx(workbook(`
      <row r="1"><c r="A1" s="2"><v>45000</v></c><c r="B1" t="s"><v>3</v></c></row>
    `));
    expect(doc.sheets[0].rows[0]).toEqual(["2023-03-15", "读音"]);
  });

  it("隐藏与深度隐藏的工作表都不列出来", () => {
    const doc = parseXlsx(workbook(
      `<row r="1"><c r="A1"><v>1</v></c></row>`,
      `<sheet name="数据" sheetId="1" r:id="rId1"/>` +
        `<sheet name="隐藏" sheetId="2" state="hidden" r:id="rId2"/>` +
        `<sheet name="深度隐藏" sheetId="3" state="veryHidden" r:id="rId2"/>`,
    ));
    expect(doc.sheets.map((s) => s.name)).toEqual(["数据"]);
  });

  it("超过行上限时截断并标记", () => {
    const rows = Array.from({ length: XLSX_MAX_ROWS + 20 }, (_, i) =>
      `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`).join("");
    const doc = parseXlsx(workbook(rows));
    expect(doc.sheets[0].rows).toHaveLength(XLSX_MAX_ROWS);
    expect(doc.sheets[0].truncated).toBe(true);
  });

  it("省略 r 引用的单元格按顺序排，不错位", () => {
    // 部分生成器不写 r="A1"：按上一格的下一列放，而不是整格丢掉。
    const doc = parseXlsx(workbook(`<row><c><v>1</v></c><c><v>2</v></c><c t="inlineStr"><is><t>x</t></is></c></row>`));
    expect(doc.sheets[0].rows[0]).toEqual(["1", "2", "x"]);
  });

  it("尾部空行不入表", () => {
    const doc = parseXlsx(workbook(`<row r="1"><c r="A1"><v>1</v></c></row><row r="2"/><row r="3"><c r="A3" s="0"/></row>`));
    expect(doc.sheets[0].rows).toEqual([["1"]]);
  });

  it("不是 zip 的字节会抛错（由调用方显示无法解析）", () => {
    expect(() => parseXlsx(new Uint8Array([1, 2, 3, 4]))).toThrow();
  });

  it("单元格类型跟着来源走（数字/日期/布尔/文本）", () => {
    // 渲染层靠这个决定对齐：数字右、布尔居中，其余左。
    const doc = parseXlsx(workbook(`
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c><c r="C1" s="1"><v>45000</v></c><c r="D1" t="b"><v>0</v></c></row>
    `));
    expect(doc.sheets[0].kinds[0]).toEqual(["text", "number", "date", "bool"]);
  });

  it("读 styles 的加粗、填充、文字色、换行与对齐", () => {
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <fonts count="2"><font><sz val="11"/></font><font><b/><color rgb="FFFF0000"/></font></fonts>
        <fills count="3"><fill><patternFill patternType="none"/></fill>
          <fill><patternFill patternType="gray125"/></fill>
          <fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/></patternFill></fill></fills>
        <cellXfs count="3"><xf numFmtId="0" fontId="0"/>
          <xf numFmtId="0" fontId="1" fillId="2" applyFill="1"><alignment wrapText="1" horizontal="center"/></xf>
          <xf numFmtId="0" fontId="0" fillId="1"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" s="1" t="inlineStr"><is><t>标题</t></is></c></row>
        <row r="2"><c r="A2" s="0" t="inlineStr"><is><t>正文</t></is></c></row>
        <row r="3"><c r="A3" s="2" t="inlineStr"><is><t>网纹</t></is></c></row>
      </sheetData></worksheet>`,
    }));
    expect(doc.sheets[0].styles[0][0]).toEqual({
      bold: true,
      fill: "#fff2cc",
      color: "#ff0000",
      colorAuto: false,
      wrap: true,
      align: "center",
      valign: "bottom",
      fontSize: 0,
      italic: false,
      borders: {},
    });
    // 没有任何格式的格子给 null：渲染层不必为它算一遍内联样式。
    expect(doc.sheets[0].styles[1][0]).toBeNull();
    // gray125 是网纹不是颜色，不能当纯色底纹画上去。
    expect(doc.sheets[0].styles[2][0]).toBeNull();
  });

  it("主题色 + tint 换算成具体颜色", () => {
    // 文件里写的是 theme="N" tint="x"，只读 rgb 会一个颜色都拿不到。
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/theme/theme1.xml": `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <a:themeElements><a:clrScheme name="t">
          <a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>
          <a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
          <a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
          <a:accent1><a:srgbClr val="4874CB"/></a:accent1><a:accent2><a:srgbClr val="EE822F"/></a:accent2>
          <a:accent3><a:srgbClr val="F2BA02"/></a:accent3><a:accent4><a:srgbClr val="75BD42"/></a:accent4>
          <a:accent5><a:srgbClr val="30C0B4"/></a:accent5><a:accent6><a:srgbClr val="E54C5E"/></a:accent6>
          <a:hlink><a:srgbClr val="0026E5"/></a:hlink><a:folHlink><a:srgbClr val="7E1FAD"/></a:folHlink>
        </a:clrScheme></a:themeElements></a:theme>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <fills count="2"><fill><patternFill patternType="none"/></fill>
          <fill><patternFill patternType="solid"><fgColor theme="0" tint="-0.05"/></patternFill></fill></fills>
        <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="1"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" s="0" t="inlineStr"><is><t>浅灰</t></is></c></row>
      </sheetData></worksheet>`,
    }));
    const fill = doc.sheets[0].styles[0][0]?.fill ?? "";
    // theme 0 是黑色，tint -0.05 是「略微提亮」——换算成具体颜色，而不是丢掉。
    expect(fill).toMatch(/^#[0-9a-f]{6}$/);
    // 纯黑在 HSL 里明度是 0，乘 tint 还是 0；这里只钉住「认出来了、有颜色」，
    // 不钉具体值——tint 的插值口径各家实现略有差异。
  });

  it("主题强调色 + 正 tint 得到浅色底纹", () => {
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/theme/theme1.xml": `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <a:themeElements><a:clrScheme name="t">
          <a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>
          <a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
          <a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
          <a:accent1><a:srgbClr val="4874CB"/></a:accent1><a:accent2><a:srgbClr val="EE822F"/></a:accent2>
          <a:accent3><a:srgbClr val="F2BA02"/></a:accent3><a:accent4><a:srgbClr val="75BD42"/></a:accent4>
          <a:accent5><a:srgbClr val="30C0B4"/></a:accent5><a:accent6><a:srgbClr val="E54C5E"/></a:accent6>
          <a:hlink><a:srgbClr val="0026E5"/></a:hlink><a:folHlink><a:srgbClr val="7E1FAD"/></a:folHlink>
        </a:clrScheme></a:themeElements></a:theme>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <fills count="2"><fill><patternFill patternType="none"/></fill>
          <fill><patternFill patternType="solid"><fgColor theme="8" tint="0.6"/></patternFill></fill></fills>
        <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="1"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" s="0" t="inlineStr"><is><t>浅色</t></is></c></row>
      </sheetData></worksheet>`,
    }));
    const fill = doc.sheets[0].styles[0][0]?.fill ?? "";
    // theme 8 是 accent5 蓝绿 #30c0b4，tint 0.6 之后应当明显变亮、但仍偏蓝绿。
    expect(fill).toMatch(/^#[0-9a-f]{6}$/);
    const r = parseInt(fill.slice(1, 3), 16);
    const b = parseInt(fill.slice(5, 7), 16);
    expect(b).toBeGreaterThan(r);
    expect(b).toBeGreaterThan(0x90);
  });

  it("主题色板参与换算，不落到 fallback", () => {
    // `xl/theme/theme1.xml` 必须在解压白名单里：漏掉它时所有 `theme="N"` 会静默落到
    // fallback 色板（灰蓝），整张表的配色全错且不报错——最难查的一类。
    // 这里把 theme 的 accent3 设成一个 fallback 里没有的颜色（亮橙），看它有没有生效。
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/theme/theme1.xml": `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="t">
        <a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
        <a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
        <a:accent1><a:srgbClr val="4874CB"/></a:accent1><a:accent2><a:srgbClr val="EE822F"/></a:accent2>
        <a:accent3><a:srgbClr val="F2BA02"/></a:accent3><a:accent4><a:srgbClr val="75BD42"/></a:accent4>
        <a:accent5><a:srgbClr val="30C0B4"/></a:accent5><a:accent6><a:srgbClr val="E54C5E"/></a:accent6>
        <a:hlink><a:srgbClr val="0026E5"/></a:hlink><a:folHlink><a:srgbClr val="7E1FAD"/></a:folHlink>
      </a:clrScheme></a:themeElements></a:theme>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <fills count="2"><fill><patternFill patternType="none"/></fill>
          <fill><patternFill patternType="solid"><fgColor theme="6"/></patternFill></fill></fills>
        <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="1"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" s="0" t="inlineStr"><is><t>橙</t></is></c></row>
      </sheetData></worksheet>`,
    }));
    // theme 6 = accent3 = #f2ba02，不是 fallback 里的 #a5a5a5。
    expect(doc.sheets[0].styles[0][0]?.fill).toBe("#f2ba02");
  });

  it("theme 序号按「背景/文字」两两对调，不按 clrScheme 的 XML 顺序", () => {
    // clrScheme 的 XML 顺序是 dk1, lt1, dk2, lt2，而 `<color theme="N">` 用的是
    // Office 的主题颜色序号：0=背景1(lt1)、1=文字1(dk1)、2=背景2(lt2)、3=文字2(dk2)。
    // 按 XML 顺序取的话 theme=0 会拿到纯黑，负 tint 仍是纯黑——「浅灰被渲染成纯黑」
    // 就是这么来的。
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/theme/theme1.xml": `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="t">
        <a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
        <a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>
        <a:accent1><a:srgbClr val="4874CB"/></a:accent1><a:accent2><a:srgbClr val="EE822F"/></a:accent2>
        <a:accent3><a:srgbClr val="F2BA02"/></a:accent3><a:accent4><a:srgbClr val="75BD42"/></a:accent4>
        <a:accent5><a:srgbClr val="30C0B4"/></a:accent5><a:accent6><a:srgbClr val="E54C5E"/></a:accent6>
        <a:hlink><a:srgbClr val="0026E5"/></a:hlink><a:folHlink><a:srgbClr val="7E1FAD"/></a:folHlink>
      </a:clrScheme></a:themeElements></a:theme>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <fills count="3"><fill><patternFill patternType="none"/></fill>
          <fill><patternFill patternType="solid"><fgColor theme="0" tint="-0.25"/></patternFill></fill>
          <fill><patternFill patternType="solid"><fgColor theme="1"/></patternFill></fill></fills>
        <cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="1"/><xf numFmtId="0" fontId="0" fillId="2"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" s="0" t="inlineStr"><is><t>浅灰</t></is></c><c r="B1" s="1" t="inlineStr"><is><t>文字色</t></is></c></row>
      </sheetData></worksheet>`,
    }));
    // theme=0 是 lt1（白）减 25% → 浅灰，不是纯黑。
    const light = doc.sheets[0].styles[0][0]?.fill ?? "";
    expect(light).not.toBe("#000000");
    expect(luminanceOf(light)).toBeGreaterThan(0.5);
    // theme=1 是 dk1（#111111），不是白色。
    expect(doc.sheets[0].styles[0][1]?.fill).toBe("#111111");
  });

  it("lt1/dk1 文字色标成自动反色", () => {
    // 表头一行七种底色共用一个字体（theme=1，名义上是白）：照抄白色会在浅灰底上
    // 得到一行看不见的字，Excel / WPS 都会自动翻成深色。解析层只负责把「这是
    // 自动槽位」标出来，具体翻成什么由渲染层按底色决定。
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <fonts count="2"><font><color theme="1"/></font><font><color rgb="FFE2AA00"/></font></fonts>
        <cellXfs count="2"><xf numFmtId="0" fontId="0"/><xf numFmtId="0" fontId="1"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" s="0" t="inlineStr"><is><t>自动</t></is></c><c r="B1" s="1" t="inlineStr"><is><t>金色</t></is></c></row>
      </sheetData></worksheet>`,
    }));
    expect(doc.sheets[0].styles[0][0]?.colorAuto).toBe(true);
    // 具体 rgb 给的是明确颜色，不能跟着翻。
    expect(doc.sheets[0].styles[0][1]?.colorAuto).toBe(false);
  });

  it("浮动图片读出锚点与 data URL", () => {
    // 真实文件里图片锚在右侧空白列上：那一列没有文字，但整列不能因此被剔掉。
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const parts: Record<string, Uint8Array> = {
      "xl/workbook.xml": new TextEncoder().encode(`<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": new TextEncoder().encode(`<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": new TextEncoder().encode(`<?xml version="1.0"?><worksheet ${NS} ${R_NS}><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is></c></row>
      </sheetData><drawing r:id="rId2"/></worksheet>`),
      "xl/worksheets/_rels/sheet1.xml.rels": new TextEncoder().encode(`<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId2" Type="drawing" Target="../drawings/drawing1.xml"/></Relationships>`),
      "xl/drawings/drawing1.xml": new TextEncoder().encode(`<?xml version="1.0"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:twoCellAnchor><xdr:from><xdr:col>3</xdr:col><xdr:row>0</xdr:row></xdr:from><xdr:to><xdr:col>5</xdr:col><xdr:row>2</xdr:row></xdr:to><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="1" name="p"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>`),
      "xl/drawings/_rels/drawing1.xml.rels": new TextEncoder().encode(`<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="image" Target="../media/image1.png"/></Relationships>`),
      "xl/media/image1.png": png,
    };
    const doc = parseXlsx(zipSync(parts));
    const sheet = doc.sheets[0];
    expect(sheet.images).toHaveLength(1);
    expect(sheet.images[0].src.startsWith("data:image/png;base64,")).toBe(true);
    // 锚在第 4 列（0 起 3），列宽表里必须留着它。
    expect(sheet.images[0].c1).toBeGreaterThan(0);
    expect(sheet.colWidths.length).toBeGreaterThan(sheet.images[0].c1);
  });

  it("整列为空就整列去掉，跳过的行补成空行", () => {
    const doc = parseXlsx(workbook(
      `<row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is></c><c r="C1" t="inlineStr"><is><t>丙</t></is></c></row>` +
      `<row r="3"><c r="A3" t="inlineStr"><is><t>下</t></is></c><c r="C3" t="inlineStr"><is><t>丁</t></is></c></row>`,
    ));
    const sheet = doc.sheets[0];
    // B 列整列为空：去掉之后剩下的列紧挨着，不会在中间留一条空列。
    expect(sheet.rows[0]).toEqual(["甲", "丙"]);
    // 第 2 行在文件里不存在，但要补成空行——那些行是表格的留白，压缩掉会让
    // 上下两块粘在一起；补上之后下标与 Excel 行号一一对应。
    expect(sheet.rowNumbers).toEqual([1, 2, 3]);
    // 空行的每一格都是空（行是短数组，尾部空值不补）。渲染层按 `row[c] ?? ""`
    // 取值，所以短数组不会让格子错位。
    expect(sheet.rows[1]).toEqual([]);
    expect(sheet.rows[2]).toEqual(["下", "丁"]);
  });

  it("跳号补空行不突破行数上限", () => {
    // 脏文件里可能出现 `r="1000000"`：补空行时不能把数组撑爆，也不能把
    // 「补空行被截断」当成没截断（用户会以为表就这么短）。
    const doc = parseXlsx(workbook(
      `<row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is></c></row>` +
      `<row r="1000000"><c r="A1000000" t="inlineStr"><is><t>末</t></is></c></row>`,
    ));
    const sheet = doc.sheets[0];
    expect(sheet.rows.length).toBeLessThanOrEqual(XLSX_MAX_ROWS);
    expect(sheet.truncated).toBe(true);
  });

  it("合并单元格读出区域并裁到可见行列内", () => {
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>跨两列</t></is></c></row>
        <row r="2"><c r="A2"><v>1</v></c></row>
      </sheetData><mergeCells count="3">
        <mergeCell ref="A1:B1"/>
        <mergeCell ref="A2:A2"/>
        <mergeCell ref="D9:E9"/>
      </mergeCells></worksheet>`,
    }));
    // A2:A2 是单格「合并」，没有跨度可画；D9 在可见行范围之外。
    expect(doc.sheets[0].merges).toEqual([{ r1: 0, c1: 0, r2: 0, c2: 1 }]);
  });

  it("数字格式代码影响显示：千分位、百分比、货币", () => {
    // 不带格式时代码里直接 String(num)，金额与百分比列的量级会整个读错。
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;¥&quot;#,##0.00"/></numFmts>
        <cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="3"/><xf numFmtId="10"/><xf numFmtId="164"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1">
          <c r="A1"><v>1234.5</v></c>
          <c r="B1" s="1"><v>1234567</v></c>
          <c r="C1" s="2"><v>0.125</v></c>
          <c r="D1" s="3"><v>1234.5</v></c>
        </row>
      </sheetData></worksheet>`,
    }));
    expect(doc.sheets[0].rows[0]).toEqual(["1234.5", "1,234,567", "12.50%", "¥1,234.50"]);
    // 套了格式仍然是「数字」，右对齐不能丢。
    expect(doc.sheets[0].kinds[0]).toEqual(["number", "number", "number", "number"]);
  });

  it("1904 日期系统：基准后移 1462 天", () => {
    // Mac 版 Excel 的老默认。读漏 workbookPr 的话这类文件里每个日期都偏 4 年。
    const parts = (date1904: string) => ({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><workbookPr${date1904}/><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <cellXfs count="1"><xf numFmtId="14"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" s="0"><v>45000</v></c></row>
      </sheetData></worksheet>`,
    });
    expect(parseXlsx(zip(parts(""))).sheets[0].rows[0]).toEqual(["2023-03-15"]);
    expect(parseXlsx(zip(parts(' date1904="1"'))).sheets[0].rows[0]).toEqual(["2027-03-16"]);
  });

  it("隐藏行与隐藏列都不画，但合并区域盖住的行列要留", () => {
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}>
        <cols><col min="2" max="2" hidden="1"/></cols>
        <sheetData>
          <row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is></c><c r="B1" t="inlineStr"><is><t>乙</t></is></c><c r="C1" t="inlineStr"><is><t>丙</t></is></c></row>
          <row r="2" hidden="1"><c r="A2" t="inlineStr"><is><t>藏</t></is></c></row>
          <row r="3"><c r="A3" t="inlineStr"><is><t>下</t></is></c></row>
        </sheetData>
      </worksheet>`,
    }));
    const sheet = doc.sheets[0];
    // B 列被隐藏、第 2 行被隐藏：剩下的内容紧挨着。
    expect(sheet.rows).toEqual([["甲", "丙"], ["下"]]);
    // 列号映射要留住原来的 Excel 列号，表头才能报「C 列」而不是「B 列」。
    expect(sheet.colNumbers).toEqual([1, 3]);
    expect(sheet.rowNumbers).toEqual([1, 3]);
  });

  it("冻结窗格折成渲染后的行数/列数", () => {
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}>
        <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" xSplit="2" topLeftCell="C2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>
        <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is></c><c r="B1" t="inlineStr"><is><t>乙</t></is></c><c r="C1" t="inlineStr"><is><t>丙</t></is></c></row>
          <row r="2"><c r="A2"><v>1</v></c></row></sheetData>
      </worksheet>`,
    }));
    expect(doc.sheets[0].frozen).toEqual({ rows: 1, cols: 2 });
  });

  it("没有冻结窗格时是 0/0，不把老式 split 当冻结", () => {
    const sheetXml = (view: string) => `<?xml version="1.0"?><worksheet ${NS}>
      <sheetViews><sheetView workbookViewId="0">${view}</sheetView></sheetViews>
      <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is></c></row></sheetData>
    </worksheet>`;
    const build = (view: string) => parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/worksheets/sheet1.xml": sheetXml(view),
    })).sheets[0].frozen;
    expect(build("")).toEqual({ rows: 0, cols: 0 });
    expect(build('<pane ySplit="1" topLeftCell="A2"/>')).toEqual({ rows: 0, cols: 0 });
    expect(build('<pane ySplit="1" topLeftCell="A2" state="split"/>')).toEqual({ rows: 0, cols: 0 });
  });

  it("图表、形状与条件格式标成「有但不展示」", () => {
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS} ${R_NS}><sheetData>
        <row r="1"><c r="A1"><v>1</v></c></row>
      </sheetData>
      <conditionalFormatting sqref="A1"><cfRule type="cellIs" dxfId="0" priority="1"/></conditionalFormatting>
      <drawing r:id="rId2"/></worksheet>`,
      "xl/worksheets/_rels/sheet1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId2" Type="drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
      "xl/drawings/drawing1.xml": `<?xml version="1.0"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><xdr:twoCellAnchor><xdr:sp/></xdr:twoCellAnchor><xdr:twoCellAnchor><xdr:graphicFrame><xdr:chart/></xdr:graphicFrame></xdr:twoCellAnchor></xdr:wsDr>`,
    }));
    expect(doc.hidden).toEqual(["charts", "shapes", "conditionalFormatting"]);
  });

  it("只有图片的 drawing 不报「有图表」", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const parts: Record<string, Uint8Array> = {
      "xl/workbook.xml": new TextEncoder().encode(`<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": new TextEncoder().encode(`<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": new TextEncoder().encode(`<?xml version="1.0"?><worksheet ${NS} ${R_NS}><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>甲</t></is></c></row>
      </sheetData><drawing r:id="rId2"/></worksheet>`),
      "xl/worksheets/_rels/sheet1.xml.rels": new TextEncoder().encode(`<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId2" Type="drawing" Target="../drawings/drawing1.xml"/></Relationships>`),
      "xl/drawings/drawing1.xml": new TextEncoder().encode(`<?xml version="1.0"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><xdr:twoCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:row>0</xdr:row></xdr:from><xdr:to><xdr:col>3</xdr:col><xdr:row>2</xdr:row></xdr:to><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="1" name="p"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>`),
      "xl/drawings/_rels/drawing1.xml.rels": new TextEncoder().encode(`<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="image" Target="../media/image1.png"/></Relationships>`),
      "xl/media/image1.png": png,
    };
    expect(parseXlsx(zipSync(parts)).hidden).toEqual([]);
  });

  it("读单元格边框的线宽档位与颜色", () => {
    const doc = parseXlsx(zip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS} ${R_NS}><sheets><sheet name="表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>
        <Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
      "xl/styles.xml": `<?xml version="1.0"?><styleSheet ${NS}>
        <borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>
          <border><left style="thin"><color rgb="FF0000FF"/></left><top style="medium"><color rgb="FFFF0000"/></top><bottom style="thick"/></border></borders>
        <cellXfs count="2"><xf numFmtId="0" borderId="0"/><xf numFmtId="0" borderId="1"/></cellXfs>
      </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet ${NS}><sheetData>
        <row r="1"><c r="A1" s="0" t="inlineStr"><is><t>无</t></is></c><c r="B1" s="1" t="inlineStr"><is><t>有</t></is></c></row>
      </sheetData></worksheet>`,
    }));
    // 没有任何边的样式给 null（不为它算一遍内联样式）。
    expect(doc.sheets[0].styles[0][0]).toBeNull();
    expect(doc.sheets[0].styles[0][1]?.borders).toEqual({
      left: { w: 1, c: "#0000ff" },
      top: { w: 2, c: "#ff0000" },
      bottom: { w: 3, c: "" },
    });
  });
});

describe("columnIndex / formatExcelDate", () => {
  it("列字母折成 0 起索引", () => {
    expect(columnIndex("A")).toBe(0);
    expect(columnIndex("B")).toBe(1);
    expect(columnIndex("Z")).toBe(25);
    expect(columnIndex("AA")).toBe(26);
    expect(columnIndex("AB")).toBe(27);
    expect(columnIndex("")).toBe(-1);
    expect(columnIndex("1")).toBe(-1);
  });

  it("Excel 序列号转日期：整数为日期，小数带时间", () => {
    expect(formatExcelDate(45000)).toBe("2023-03-15");
    expect(formatExcelDate(45000.5)).toBe("2023-03-15 12:00");
    expect(formatExcelDate(0.25)).toBe("06:00");
  });
});
