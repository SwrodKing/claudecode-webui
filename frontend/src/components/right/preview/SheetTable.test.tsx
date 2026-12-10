import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { XlsxSheet } from "../../../lib/xlsx";
import { SheetTable } from "./SheetTable";
import { TOOLBAR_SLOT_ID } from "../FilePreview";

function sheet(over: Partial<XlsxSheet> = {}): XlsxSheet {
  return {
    name: "表",
    rows: [["姓名", "金额"], ["张三", "1,200"], ["李四", "300"]],
    kinds: [["text", "text"], ["text", "number"], ["text", "number"]],
    styles: [[null, null], [null, null], [null, null]],
    rowNumbers: [1, 2, 3],
    merges: [],
    colWidths: [72, 72],
    rowHeights: [18, 18, 18],
    images: [],
    frozen: { rows: 0, cols: 0 },
    colNumbers: [1, 2],
    truncated: false,
    ...over,
  };
}

/** 预览顶栏的插槽节点：`SheetTable` 用 portal 把按钮挂进来。 */
function toolbarHost() {
  const host = document.createElement("div");
  host.id = TOOLBAR_SLOT_ID;
  document.body.appendChild(host);
  return host;
}

describe("SheetTable", () => {
  it("列字母与行号都画出来，坐标能报出「B2」", () => {
    const host = toolbarHost();
    render(<SheetTable sheet={sheet()} />);
    // 列字母表头按 Excel 的写法。
    expect(screen.getByRole("columnheader", { name: "A" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "B" })).toBeInTheDocument();
    // 行号列。
    expect(screen.getByRole("rowheader", { name: "1" })).toBeInTheDocument();
    expect(screen.getByRole("rowheader", { name: "3" })).toBeInTheDocument();
    // 点一格之后顶栏出现坐标。
    fireEvent.mouseDown(screen.getByText("1,200"));
    expect(host.textContent).toContain("B2");
    host.remove();
  });

  it("列字母按 Excel 列号取，不是网格下标", () => {
    // A 列整列为空被剔掉之后，第一格是 B 列——报「A2」就是错的。
    const host = toolbarHost();
    render(<SheetTable sheet={sheet({ colNumbers: [2, 3] })} />);
    const headers = screen.getAllByRole("columnheader").map((el) => el.textContent);
    // 第一个是左上角空白格。
    expect(headers.slice(1)).toEqual(["B", "C"]);
    host.remove();
  });

  it("拖选一片之后能复制成 TSV", async () => {
    const host = toolbarHost();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<SheetTable sheet={sheet()} />);
    fireEvent.mouseDown(screen.getByText("张三"));
    fireEvent.mouseOver(screen.getByText("300"));
    fireEvent.mouseUp(window);
    const copy = host.querySelector("button[title*='复制选区']") as HTMLButtonElement;
    expect(copy).not.toBeNull();
    fireEvent.click(copy);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
    // 一片两行两列，制表符分隔、换行分列。
    expect(writeText).toHaveBeenCalledWith("张三\t1,200\n李四\t300");
    host.remove();
  });

  it("反向拖选归一成左上→右下", async () => {
    const host = toolbarHost();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<SheetTable sheet={sheet()} />);
    // 从右下往左上拖。
    fireEvent.mouseDown(screen.getByText("300"));
    fireEvent.mouseOver(screen.getByText("张三"));
    fireEvent.mouseUp(window);
    fireEvent.click(host.querySelector("button[title*='复制选区']") as HTMLButtonElement);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("张三\t1,200\n李四\t300"));
    host.remove();
  });

  it("文件里画了边框就按文件画，没画的才用淡线", () => {
    const s = sheet({
      styles: [
        [null, { bold: true, fill: "", color: "", colorAuto: false, wrap: false, align: "general", valign: "bottom", fontSize: 0, italic: false, borders: { bottom: { w: 3, c: "#ff0000" } } }],
        [null, null],
        [null, null],
      ],
    });
    render(<SheetTable sheet={s} />);
    const head = screen.getByText("金额");
    // 粗线（3px）按文件走，而不是统一的 1px 细线。jsdom 会把颜色归一成 rgb()。
    expect(head.style.borderBottom).toBe("3px solid rgb(255, 0, 0)");
    // 没画边的格子仍是那条淡线（class 上）。
    expect(screen.getByText("姓名").className).toContain("border");
  });

  it("冻结窗格把前几行钉住", () => {
    render(<SheetTable sheet={sheet({ frozen: { rows: 1, cols: 1 } })} />);
    const header = screen.getByRole("columnheader", { name: "A" });
    // 表头行本身就是 sticky top-0；冻结列再补一个 left 偏移钉住。
    expect(header.className).toContain("sticky");
    expect(header.style.left).not.toBe("");
    // 没冻结的列不该带 left 偏移。
    expect(screen.getByRole("columnheader", { name: "B" }).style.left).toBe("");
  });
});
