import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { isPptxPreviewPart, parsePptx, PPTX_MAX_SLIDES, type PptxElement, type PptxTextElement } from "./pptx";

const P_NS = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const A_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const R_NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL_NS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';

/** 页面 1280×720 磅（EMU 换算见 `EMU_PER_PT`）。 */
const EMU_PT = 12700;

function zip(parts: Record<string, string | Uint8Array>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, body] of Object.entries(parts)) {
    entries[name] = typeof body === "string" ? new TextEncoder().encode(body) : body;
  }
  return zipSync(entries);
}

function text(value: string, attrs = ""): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${10 * EMU_PT}" cy="${5 * EMU_PT}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr ${attrs}/><a:t>${value}</a:t></a:r></a:p></p:txBody></p:sp>`;
}

function shape(
  xPt: number,
  yPt: number,
  wPt: number,
  hPt: number,
  body = "",
  prst = "rect",
): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="3" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${
    xPt * EMU_PT
  }" y="${yPt * EMU_PT}"/><a:ext cx="${wPt * EMU_PT}" cy="${hPt * EMU_PT}"/></a:xfrm><a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="C00000"/></a:solidFill></p:spPr>${body}</p:sp>`;
}

function buildPptx(slideCount = 2): Uint8Array {
  // 页序：slide2 排在最前（真实文件里 sldIdLst 顺序与文件名无关）。
  const order: number[] = [];
  if (slideCount >= 2) order.push(2);
  if (slideCount >= 1) order.push(1);
  for (let i = 3; i <= slideCount; i += 1) order.push(i);

  const slideXml = (n: number) => {
    const body =
      n === 1
        ? text("封面", 'sz="4000"')
        : n === 2
          ? `${text("第二页")}<p:pic><p:nvPicPr><p:cNvPr id="4" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId1"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${
              20 * EMU_PT
            }" cy="${10 * EMU_PT}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
          : text(`第 ${n} 页`);
    return `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${body}</p:spTree></p:cSld></p:sld>`;
  };

  const parts: Record<string, string | Uint8Array> = {
    "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS} ${R_NS}>
      <p:sldIdLst>${order.map((n, i) => `<p:sldId id="${256 + i}" r:id="rId${n}"/>`).join("")}</p:sldIdLst>
      <p:sldSz cx="${1280 * EMU_PT}" cy="${720 * EMU_PT}"/>
    </p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}>${order
      .map((n) => `<Relationship Id="rId${n}" Type="slide" Target="slides/slide${n}.xml"/>`)
      .join("")}</Relationships>`,
  };
  for (const n of order) parts[`ppt/slides/slide${n}.xml`] = slideXml(n);
  parts["ppt/slides/_rels/slide2.xml.rels"] = `<?xml version="1.0"?><Relationships ${REL_NS}>
      <Relationship Id="rId1" Type="image" Target="../media/image1.png"/>
    </Relationships>`;
  parts["ppt/media/image1.png"] = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  return zip(parts);
}

/** 取一页上的文字元素（含母版装饰里的）。 */
function texts(slide: { elements: PptxElement[] }): PptxTextElement[] {
  return slide.elements.filter((el): el is PptxTextElement => el.kind === "text");
}

/** 一页所有文字拍平成一个字符串数组（每段一项）。 */
function paragraphText(slide: { elements: PptxElement[] }): string[] {
  const out: string[] = [];
  for (const el of texts(slide)) {
    for (const p of el.body.paragraphs) out.push(p.runs.map((r) => r.text).join(""));
  }
  return out;
}

describe("parsePptx", () => {
  it("按 presentation.xml 的页序读文字与图片", () => {
    const doc = parsePptx(buildPptx());
    expect(doc.slides.map((s) => s.index)).toEqual([1, 2]);
    expect(paragraphText(doc.slides[0])).toEqual(["第二页"]);
    expect(doc.slides[0].elements.filter((el) => el.kind === "image")).toHaveLength(1);
    expect(Object.keys(doc.images)).toEqual(["ppt/media/image1.png"]);
    expect(doc.images["ppt/media/image1.png"].type).toBe("image/png");
    expect(paragraphText(doc.slides[1])).toEqual(["封面"]);
  });

  it("字体规格读成磅值，不是像素", () => {
    const doc = parsePptx(buildPptx());
    // 4000 = 40 磅；渲染层再按页面宽度折成 cqw。
    expect(texts(doc.slides[1])[0].body.paragraphs[0].runs[0].size).toBe(40);
    // 没写 sz 的那些不编一个数出来，交给渲染层用默认字号。
    expect(texts(doc.slides[0])[0].body.paragraphs[0].runs[0].size).toBeUndefined();
  });

  it("形状按绝对坐标归一化到页面比例", () => {
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS}><p:sldIdLst/><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${shape(
        10,
        5,
        20,
        10,
      )}</p:spTree></p:cSld></p:sld>`,
    });
    const doc = parsePptx(bytes);
    expect(doc.width).toBe(100);
    expect(doc.height).toBe(50);
    const el = doc.slides[0].elements[0];
    expect(el.x).toBeCloseTo(0.1);
    expect(el.y).toBeCloseTo(0.1);
    expect(el.w).toBeCloseTo(0.2);
    expect(el.h).toBeCloseTo(0.2);
    expect(el.kind === "shape" ? el.fill : "").toBe("#C00000");
  });

  it("主题色按 clrScheme 解析，并应用亮度修饰", () => {
    // 实测三份真实演示文稿里 166/166 处 schemeClr 都带修饰：不换算的话
    // 「背景色压暗 5%」那种表头底色会和页面背景糊成一片白。
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS} ${R_NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${
        5 * EMU_PT
      }" cy="${5 * EMU_PT}"/></a:xfrm><a:solidFill><a:schemeClr val="accent1"><a:lumMod val="50000"/></a:schemeClr></a:solidFill></p:spPr></p:sp></p:spTree></p:cSld></p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId2" Type="slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
      "ppt/slideLayouts/slideLayout1.xml": `<?xml version="1.0"?><p:sldLayout ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`,
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
      "ppt/slideMasters/slideMaster1.xml": `<?xml version="1.0"?><p:sldMaster ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/></p:spTree></p:cSld></p:sldMaster>`,
      "ppt/slideMasters/_rels/slideMaster1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="theme" Target="../theme/theme1.xml"/></Relationships>`,
      "ppt/theme/theme1.xml": `<?xml version="1.0"?><a:theme ${A_NS}><a:themeElements><a:clrScheme name="Office"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`,
    });
    const doc = parsePptx(bytes);
    const el = doc.slides[0].elements[0];
    const fill = (el.kind === "shape" ? el.fill : "") ?? "";
    // lumMod 50% 压暗之后一定不再是原色——只断言「等于 #4472C4」的话，把
    // `applyColorMods` 整个删掉测试照样过（那条断言等于没写）。
    expect(fill).not.toBe("#4472C4");
    // 色相保持（蓝），亮度减半。
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(fill.slice(i, i + 2), 16));
    expect(b).toBeGreaterThan(r);
    expect(Math.max(r, g, b)).toBeLessThan(0x90);
  });

  it("母版与版式的非占位符形状会画出来，占位符不画", () => {
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS} ${R_NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${shape(
        10,
        10,
        10,
        10,
      )}</p:spTree></p:cSld></p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId2" Type="slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
      // 版式里：一个占位符（不该画）+ 一条装饰色块（该画）。
      "ppt/slideLayouts/slideLayout1.xml": `<?xml version="1.0"?><p:sldLayout ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="ph"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${
        40 * EMU_PT
      }" cy="${10 * EMU_PT}"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>点此添加标题</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sldLayout>`,
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
      // 母版里放一条装饰：这条路径以前一个用例都没覆盖（母版 spTree 是空的）。
      "ppt/slideMasters/slideMaster1.xml": `<?xml version="1.0"?><p:sldMaster ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${shape(
        0,
        45,
        100,
        5,
      )}</p:spTree></p:cSld></p:sldMaster>`,
    });
    const doc = parsePptx(bytes);
    const all = doc.slides[0].elements;
    // 母版装饰 1 个 + 页面自己 1 个；版式里的占位符不出现。
    expect(all).toHaveLength(2);
    expect(paragraphText(doc.slides[0])).not.toContain("点此添加标题");
    // 装饰在页面内容之前（母版 → 版式 → 页面），保证叠放顺序对。
    const deco = all.find((el) => el.kind === "shape");
    expect(deco).toBeDefined();
    expect(deco!.y).toBeCloseTo(0.9);
    expect(all[all.length - 1].x).toBeCloseTo(0.1);
  });

  it("页面上没写坐标的占位符用版式里的位置兜底", () => {
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS} ${R_NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>`,
      // 页面上的标题占位符没有 xfrm——agent 生成的 pptx 常见这种写法。
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>标题</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId2" Type="slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
      "ppt/slideLayouts/slideLayout1.xml": `<?xml version="1.0"?><p:sldLayout ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${
        10 * EMU_PT
      }" y="${5 * EMU_PT}"/><a:ext cx="${80 * EMU_PT}" cy="${10 * EMU_PT}"/></a:xfrm></p:spPr></p:sp></p:spTree></p:cSld></p:sldLayout>`,
    });
    const doc = parsePptx(bytes);
    const el = doc.slides[0].elements[0];
    expect(el).toBeDefined();
    expect(el.x).toBeCloseTo(0.1);
    expect(el.w).toBeCloseTo(0.8);
    expect(paragraphText(doc.slides[0])).toEqual(["标题"]);
  });

  it("字号按占位符的 lstStyle 继承，不再一律 18pt", () => {
    // PowerPoint 里绝大多数正文靠继承：版式的 body 占位符写 `defRPr sz="2400"`，
    // 页面上那条只写文字。不继承的话一页里标题 60pt / 正文 24pt 全变成 18pt。
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS} ${R_NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>`,
      // 页面上的占位符：有坐标、没写字号。
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${
        80 * EMU_PT
      }" cy="${20 * EMU_PT}"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="zh-CN"/><a:t>正文</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId2" Type="slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
      // 版式的占位符声明「这里默认 24pt」。
      "ppt/slideLayouts/slideLayout1.xml": `<?xml version="1.0"?><p:sldLayout ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${
        80 * EMU_PT
      }" cy="${20 * EMU_PT}"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle><a:lvl1pPr><a:defRPr sz="2400"/></a:lvl1pPr></a:lstStyle></p:txBody></p:sp></p:spTree></p:cSld></p:sldLayout>`,
    });
    const doc = parsePptx(bytes);
    expect(texts(doc.slides[0])[0].body.paragraphs[0].runs[0].size).toBe(24);
  });

  it("run 自己写了 sz 时以它为准，不继承", () => {
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS}><p:sldIdLst/><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${text(
        "标题",
        'sz="6000"',
      )}</p:spTree></p:cSld></p:sld>`,
    });
    expect(texts(parsePptx(bytes).slides[0])[0].body.paragraphs[0].runs[0].size).toBe(60);
  });

  it("prstClr 预设色能读出来（深色色块上的白字）", () => {
    // 真实文件里「深蓝圆角矩形上的白字」写的是 `<a:prstClr val="white"/>`。
    // 漏这一档的话白字会退回默认色，深蓝底上几乎看不见。
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS}><p:sldIdLst/><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${
        10 * EMU_PT
      }" cy="${5 * EMU_PT}"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="1200"><a:solidFill><a:prstClr val="white"/></a:solidFill></a:rPr><a:t>白字</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    });
    expect(texts(parsePptx(bytes).slides[0])[0].body.paragraphs[0].runs[0].color).toBe("#FFFFFF");
  });

  it("零高度的水平分隔线不会被丢掉", () => {
    // 分隔线就是 `cy=0`；一律「宽高都必须 > 0」的话整条线消失，版面读起来不一样。
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS}><p:sldIdLst/><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:spPr><a:xfrm><a:off x="0" y="${
        10 * EMU_PT
      }"/><a:ext cx="${80 * EMU_PT}" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="12700"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:ln></p:spPr></p:sp></p:spTree></p:cSld></p:sld>`,
    });
    const doc = parsePptx(bytes);
    expect(doc.slides[0].elements).toHaveLength(1);
    expect(doc.slides[0].elements[0].kind).toBe("shape");
  });

  it("cxnSp（连接符/箭头）与 sp 一样会被画出来", () => {
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS}><p:sldIdLst/><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:cxnSp><p:nvCxnSpPr><p:cNvPr id="2" name="l"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${
        50 * EMU_PT
      }" cy="${5 * EMU_PT}"/></a:xfrm><a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom></p:spPr></p:cxnSp></p:spTree></p:cSld></p:sld>`,
    });
    const doc = parsePptx(bytes);
    expect(doc.slides[0].elements).toHaveLength(1);
  });

  it("装饰不会吃掉正文的预算", () => {
    // 一个几百个装饰形状的设计稿，以前会把整页正文静默切掉（构造包复现过）。
    const decor = Array.from({ length: 260 }, (_, i) => shape(i % 90, (i % 40) + 1, 1, 1)).join("");
    const bytes = zip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation ${P_NS} ${R_NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="${
        100 * EMU_PT
      }" cy="${50 * EMU_PT}"/></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${text(
        "整页正文",
      )}</p:spTree></p:cSld></p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels": `<?xml version="1.0"?><Relationships ${REL_NS}><Relationship Id="rId2" Type="slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
      "ppt/slideLayouts/slideLayout1.xml": `<?xml version="1.0"?><p:sldLayout ${P_NS} ${A_NS} ${R_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${decor}</p:spTree></p:cSld></p:sldLayout>`,
    });
    expect(paragraphText(parsePptx(bytes).slides[0])).toContain("整页正文");
  });

  it("页数超过上限时截断并标记", () => {
    const doc = parsePptx(buildPptx(PPTX_MAX_SLIDES + 5));
    expect(doc.slides).toHaveLength(PPTX_MAX_SLIDES);
    expect(doc.truncated).toBe(true);
  });

  it("缺 presentation.xml 时按文件名数字排页", () => {
    const bytes = zip({
      "ppt/slides/slide10.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${text(
        "十",
      )}</p:spTree></p:cSld></p:sld>`,
      "ppt/slides/slide2.xml": `<?xml version="1.0"?><p:sld ${P_NS} ${A_NS}><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>${text(
        "二",
      )}</p:spTree></p:cSld></p:sld>`,
    });
    const doc = parsePptx(bytes);
    expect(doc.slides.map((s) => paragraphText(s)[0])).toEqual(["二", "十"]);
  });

  it("不是 zip 的字节会抛错", () => {
    expect(() => parsePptx(new Uint8Array([0, 1, 2]))).toThrow();
  });
});

describe("isPptxPreviewPart", () => {
  it("解压页库、版式、母版、主题、关系表与位图媒体", () => {
    expect(isPptxPreviewPart("ppt/presentation.xml")).toBe(true);
    expect(isPptxPreviewPart("ppt/_rels/presentation.xml.rels")).toBe(true);
    expect(isPptxPreviewPart("ppt/slides/slide1.xml")).toBe(true);
    expect(isPptxPreviewPart("ppt/slides/_rels/slide1.xml.rels")).toBe(true);
    expect(isPptxPreviewPart("ppt/slideLayouts/slideLayout1.xml")).toBe(true);
    expect(isPptxPreviewPart("ppt/slideMasters/slideMaster1.xml")).toBe(true);
    expect(isPptxPreviewPart("ppt/theme/theme1.xml")).toBe(true);
    expect(isPptxPreviewPart("ppt/media/image1.PNG")).toBe(true);
  });

  it("视频、音频与矢量图不进内存", () => {
    // 一场演示里挂几十 MB 视频是常态；解压它们既没有用，还会顶到预算上限。
    expect(isPptxPreviewPart("ppt/media/movie.mp4")).toBe(false);
    expect(isPptxPreviewPart("ppt/media/voice.m4a")).toBe(false);
    expect(isPptxPreviewPart("ppt/media/icon.emf")).toBe(false);
    // 包外的东西更不该读：备注、批注都不参与预览。
    expect(isPptxPreviewPart("ppt/notesSlides/notesSlide1.xml")).toBe(false);
    expect(isPptxPreviewPart("docProps/thumbnail.jpeg")).toBe(false);
  });
});
