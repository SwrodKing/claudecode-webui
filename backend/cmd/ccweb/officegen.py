"""office_create 的生成器：读一份 JSON spec，产出一份 docx / xlsx / pptx。

只有一条接口：`main(spec_json) -> 打印结果 JSON`。

设计上的几条硬约束（改之前先读）：

1. **不猜**。spec 里没给的东西不补默认值（除了字体与对齐这类必须有的）。
   猜出来的版式是「看起来做了点什么」，而用户要的是他要的那份文件。
2. **失败要报得准**。任何一步出错都带上「哪一段/哪张表/哪一页」的位置，
   因为模型只看得见这段 JSON 输出，它要靠位置自己改 spec。
3. **中文字体必须显式设**。python-docx / python-pptx 设 `font.name` 只影响
   latin 字形，中文会回落到默认字体（实测：Word 里显示成宋体、PPT 里变成
   另一个字重），必须同时设 `w:eastAsia` / `a:ea`。
4. **公式要带缓存值**。openpyxl 写的公式没有计算结果，`data_only=True` 读出来
   是空的。这里在写完之后调一次 LibreOffice 重算（由 Go 侧负责），
   所以本脚本只写公式，不算数。
"""
import json
import sys
import traceback


def _fail(msg, where=None):
    """统一失败出口：把位置一起报出去，模型要靠它改 spec。"""
    out = {"ok": False, "error": msg}
    if where:
        out["where"] = where
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(0)  # 退出码 0：错误是**结果**，不是进程故障


# ---------------------------------------------------------------- 公共

CJK_FONT = "Noto Sans CJK SC"


def _require(d, key, where):
    v = d.get(key)
    if v is None or v == "":
        _fail("缺少必填字段 %s" % key, where)
    return v


# ---------------------------------------------------------------- docx

def gen_docx(spec, path):
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor, Cm

    doc = Document()

    # 中文字体：python-docx 的 font.name 只管 latin，中文要另设 eastAsia。
    style = doc.styles["Normal"]
    style.font.name = CJK_FONT
    style.font.size = Pt(10.5)
    rpr = style.element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = rpr.makeelement(qn("w:rFonts"), {})
        rpr.append(rfonts)
    rfonts.set(qn("w:eastAsia"), CJK_FONT)

    if spec.get("title"):
        h = doc.add_heading(spec["title"], level=0)
        for run in h.runs:
            run.font.name = CJK_FONT
            run._element.rPr.rFonts.set(qn("w:eastAsia"), CJK_FONT)

    if spec.get("author"):
        doc.core_properties.author = spec["author"]

    for i, blk in enumerate(spec.get("blocks") or []):
        where = "blocks[%d]" % i
        if not isinstance(blk, dict):
            _fail("每个 block 必须是对象", where)

        if "heading" in blk:
            level = int(blk.get("level", 1))
            if level < 1 or level > 4:
                _fail("heading 的 level 只能是 1–4", where)
            h = doc.add_heading(blk["heading"], level=level)
            for run in h.runs:
                run.font.name = CJK_FONT
                run._element.rPr.rFonts.set(qn("w:eastAsia"), CJK_FONT)

        elif "paragraph" in blk:
            p = doc.add_paragraph()
            _add_runs(p, blk["paragraph"], where)

        elif "bullets" in blk:
            items = blk["bullets"]
            if not isinstance(items, list):
                _fail("bullets 必须是字符串数组", where)
            for it in items:
                p = doc.add_paragraph(style="List Bullet")
                _add_runs(p, str(it), where)

        elif "table" in blk:
            t = blk["table"]
            header = t.get("header") or []
            rows = t.get("rows") or []
            if not header and not rows:
                _fail("table 至少要 header 或 rows", where)
            cols = len(header) if header else len(rows[0])
            if cols == 0:
                _fail("table 的列数为 0", where)
            for r, row in enumerate(rows):
                if len(row) != cols:
                    _fail("table 第 %d 行有 %d 列，表头是 %d 列" % (r + 1, len(row), cols), where)
            t_obj = doc.add_table(rows=(1 if header else 0) + len(rows), cols=cols)
            t_obj.style = t.get("style") or "Light Grid Accent 1"
            if header:
                for c, v in enumerate(header):
                    cell = t_obj.cell(0, c)
                    cell.text = ""
                    _add_runs(cell.paragraphs[0], str(v), where, bold=True)
            for r, row in enumerate(rows):
                for c, v in enumerate(row):
                    cell = t_obj.cell(r + (1 if header else 0), c)
                    cell.text = ""
                    _add_runs(cell.paragraphs[0], str(v), where)

        elif blk.get("page_break"):
            doc.add_page_break()

        else:
            _fail("block 里没有可识别的键（heading / paragraph / bullets / table / page_break）", where)

    doc.save(path)
    return {"paragraphs": len(doc.paragraphs), "tables": len(doc.tables)}


def _add_runs(paragraph, text, where, bold=False):
    """把 `**加粗**` 标记拆成多个 run，其余按普通文本。

    为什么不用 markdown 库：这里只需要一层加粗，而引入解析器会带来
    「表格里的竖线被当成语法」这类意外。
    """
    parts = text.split("**")
    for i, part in enumerate(parts):
        if not part:
            continue
        run = paragraph.add_run(part)
        run.bold = bold or (i % 2 == 1)


# ---------------------------------------------------------------- xlsx

def gen_xlsx(spec, path):
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    wb.remove(wb.active)

    header_fill = PatternFill("solid", fgColor="4472C4")
    header_font = Font(bold=True, color="FFFFFF", name=CJK_FONT)
    body_font = Font(name=CJK_FONT)
    thin = Side(style="thin", color="BFBFBF")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    known = {"name", "header", "rows", "widths", "freeze", "note"}
    for i, sh in enumerate(spec.get("sheets") or []):
        where = "sheets[%d]" % i
        if not isinstance(sh, dict):
            _fail("每个 sheet 必须是对象", where)
        for k in sh:
            if k not in known:
                _fail("sheet 里不认识的字段 %r（可用：%s）" % (k, "、".join(sorted(known))), where)
        name = _require(sh, "name", where)
        # Excel 的工作表名有硬限制：31 字符、不能含 []:*?/\
        if len(name) > 31:
            _fail("工作表名最长 31 个字符（%r 是 %d）" % (name, len(name)), where)
        for ch in "[]:*?/\\":
            if ch in name:
                _fail("工作表名不能含 %r" % ch, where)

        ws = wb.create_sheet(title=name)
        header = sh.get("header") or []
        rows = sh.get("rows") or []
        if not header and not rows:
            _fail("sheet 至少要 header 或 rows", where)
        cols = len(header) if header else len(rows[0])

        r0 = 1
        if header:
            ws.append(header)
            for c in range(1, cols + 1):
                cell = ws.cell(row=1, column=c)
                cell.fill = header_fill
                cell.font = header_font
                cell.alignment = Alignment(horizontal="center", vertical="center")
                cell.border = border
            r0 = 2

        for r, row in enumerate(rows):
            if len(row) != cols:
                _fail("第 %d 行有 %d 列，表头是 %d 列" % (r + 1, len(row), cols), where)
            for c, v in enumerate(row, start=1):
                cell = ws.cell(row=r0 + r, column=c, value=v)
                cell.border = border
                cell.font = body_font

        widths = sh.get("widths") or []
        for c, w in enumerate(widths, start=1):
            ws.column_dimensions[get_column_letter(c)].width = float(w)
        if not widths:
            for c in range(1, cols + 1):
                ws.column_dimensions[get_column_letter(c)].width = 16

        if sh.get("freeze"):
            ws.freeze_panes = "A%d" % (2 if header else 1)
        if sh.get("note"):
            ws.cell(row=r0 + len(rows) + 1, column=1, value=sh["note"]).font = Font(italic=True, name=CJK_FONT)

    if not wb.sheetnames:
        _fail("spec 里没有任何 sheet")
    wb.save(path)
    return {"sheets": wb.sheetnames}


# ---------------------------------------------------------------- pptx

def gen_pptx(spec, path):
    from pptx import Presentation
    from pptx.util import Inches, Pt
    from pptx.dml.color import RGBColor
    from pptx.enum.text import PP_ALIGN
    from pptx.chart.data import CategoryChartData
    from pptx.enum.chart import XL_CHART_TYPE

    charts = {
        "column": XL_CHART_TYPE.COLUMN_CLUSTERED,
        "bar": XL_CHART_TYPE.BAR_CLUSTERED,
        "line": XL_CHART_TYPE.LINE_MARKERS,
        "pie": XL_CHART_TYPE.PIE,
    }

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)

    slides = spec.get("slides") or []
    if not slides:
        _fail("spec 里没有任何 slide")

    for i, sl in enumerate(slides):
        where = "slides[%d]" % i
        if not isinstance(sl, dict):
            _fail("每个 slide 必须是对象", where)

        layout = sl.get("layout") or "content"
        if layout == "title":
            s = prs.slides.add_slide(prs.slide_layouts[0])
            if sl.get("title"):
                _set_para(s.shapes.title.text_frame.paragraphs[0], sl["title"], 40, bold=True)
            if sl.get("subtitle") is not None and len(s.placeholders) > 1:
                _set_para(s.placeholders[1].text_frame.paragraphs[0], sl["subtitle"], 20)
            continue
        if layout == "blank":
            s = prs.slides.add_slide(prs.slide_layouts[6])
        else:
            s = prs.slides.add_slide(prs.slide_layouts[6])

        top = Inches(0.5)
        if sl.get("title"):
            tb = s.shapes.add_textbox(Inches(0.7), top, prs.slide_width - Inches(1.4), Inches(0.9))
            _set_para(tb.text_frame.paragraphs[0], sl["title"], 32, bold=True,
                      color=RGBColor(0x1F, 0x3B, 0x73), align=PP_ALIGN.CENTER)
            top = Inches(1.5)

        body_top = top
        if sl.get("bullets"):
            tb = s.shapes.add_textbox(Inches(0.9), body_top, prs.slide_width - Inches(1.8), Inches(1.6))
            tf = tb.text_frame
            tf.word_wrap = True
            for j, b in enumerate(sl["bullets"]):
                p = tf.paragraphs[0] if j == 0 else tf.add_paragraph()
                _set_para(p, "• " + str(b), 20)
            body_top = body_top + Inches(1.8)

        if sl.get("chart"):
            ch = sl["chart"]
            kind = ch.get("type") or "column"
            if kind not in charts:
                _fail("chart.type 只能是 %s" % "/".join(sorted(charts)), where)
            cats = ch.get("categories") or []
            series = ch.get("series") or []
            if not cats or not series:
                _fail("chart 需要 categories 与 series", where)
            for k, se in enumerate(series):
                if "name" not in se or "values" not in se:
                    _fail("chart.series[%d] 需要 name 与 values" % k, where)
                if len(se["values"]) != len(cats):
                    _fail("chart.series[%d] 有 %d 个值，categories 有 %d 个"
                          % (k, len(se["values"]), len(cats)), where)
            cd = CategoryChartData()
            cd.categories = cats
            for se in series:
                cd.add_series(se["name"], se["values"])
            height = Inches(4.6) if not sl.get("bullets") else Inches(3.4)
            s.shapes.add_chart(charts[kind], Inches(0.9), body_top,
                               prs.slide_width - Inches(1.8), height, cd)

        if sl.get("table"):
            t = sl["table"]
            header = t.get("header") or []
            rows = t.get("rows") or []
            cols = len(header) if header else (len(rows[0]) if rows else 0)
            if cols == 0:
                _fail("table 列数为 0", where)
            nrows = (1 if header else 0) + len(rows)
            shape = s.shapes.add_table(nrows, cols, Inches(0.9), body_top,
                                       prs.slide_width - Inches(1.8), Inches(0.4) * nrows)
            tbl = shape.table
            ri = 0
            if header:
                for c, v in enumerate(header):
                    _set_para(tbl.cell(0, c).text_frame.paragraphs[0], str(v), 16, bold=True)
                ri = 1
            for r, row in enumerate(rows):
                for c, v in enumerate(row):
                    _set_para(tbl.cell(ri + r, c).text_frame.paragraphs[0], str(v), 14)

        if sl.get("notes"):
            s.notes_slide.notes_text_frame.text = sl["notes"]

    prs.save(path)
    return {"slides": len(prs.slides)}


def _set_para(p, text, size_pt, bold=False, color=None, align=None):
    """给一个 paragraph 设文字与字号；字体走 CJK_FONT（含 eastAsia）。"""
    from pptx.util import Pt
    from pptx.oxml.ns import qn
    run = p.add_run()
    run.text = text
    run.font.size = Pt(size_pt)
    run.font.bold = bold
    run.font.name = CJK_FONT
    if color is not None:
        run.font.color.rgb = color
    if align is not None:
        p.alignment = align
    # 中文字形：python-pptx 没有 API，只能写 XML。
    rpr = run._r.get_or_add_rPr()
    ea = rpr.find(qn("a:ea"))
    if ea is None:
        ea = rpr.makeelement(qn("a:ea"), {})
        rpr.append(ea)
    ea.set("typeface", CJK_FONT)


# ---------------------------------------------------------------- main

def main():
    try:
        spec = json.loads(sys.argv[1])
    except Exception as e:
        _fail("spec 不是合法 JSON: %s" % e)

    path = _require(spec, "path", None)
    kind = _require(spec, "kind", None)
    if kind not in ("docx", "xlsx", "pptx"):
        _fail("kind 只能是 docx / xlsx / pptx，得到 %r" % kind)

    try:
        if kind == "docx":
            info = gen_docx(spec, path)
        elif kind == "xlsx":
            info = gen_xlsx(spec, path)
        else:
            info = gen_pptx(spec, path)
    except SystemExit:
        raise
    except Exception as e:
        # 带上最后一行 traceback：那是唯一能定位到「哪个库的哪一步」的信息。
        tb = traceback.format_exc().strip().splitlines()
        _fail("%s: %s" % (type(e).__name__, e), tb[-3].strip() if len(tb) >= 3 else None)

    info.update({"ok": True, "path": path, "kind": kind})
    print(json.dumps(info, ensure_ascii=False))


if __name__ == "__main__":
    main()
