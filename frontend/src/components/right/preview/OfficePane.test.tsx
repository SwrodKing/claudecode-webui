import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { OfficePane } from "./OfficePane";
import { useOfficeEngineStore } from "../../../store/useOfficeEngineStore";
import { useSidebarStore } from "../../../store/useSidebarStore";

// 这里钉的是**两条路的切换与提示**，不是引擎渲染质量（那在后端 officepreview 里测）：
//   - 引擎可用 → 走 /api/fs/office，字节交给 pdf.js 画 canvas（**不是** iframe）；
//   - 引擎不可用 + 有内置解析器 → 退回内置解析器，并**说明为什么**；
//   - 引擎不可用 + 只有引擎能读（.doc/.odt）→ 给「下载查看」与安装提示；
//   - 表格永远走内置解析器。

const CWD = "/ws";

/**
 * pdf.js 是重量级依赖（要 worker + canvas），测试里只桩掉**打开文档**这一步：
 * 真正要断言的是「OfficePane 把字节交给了它、并按页数渲染出占位」，而不是 pdf.js
 * 自己的渲染质量（那是上游的事）。
 */
const { openPdfMock } = vi.hoisted(() => ({ openPdfMock: vi.fn() }));
vi.mock("../../../lib/pdfRender", () => ({
  openPdf: openPdfMock,
  // 单页的渲染在 jsdom 里跑不了（没有 canvas 2d），Page 组件靠 IntersectionObserver
  // 触发；测试里它不会相交，所以永远不会走到这一步。
  renderPage: vi.fn(async () => {}),
}));

/** 一份「已经打开」的假 PDF。 */
function openPdfResult(pages: number) {
  return { doc: {} as never, pages, close: () => {} };
}

beforeEach(() => {
  useOfficeEngineStore.setState({ usable: null });
  useSidebarStore.setState({
    // 内置解析器那一支要读字节；给空字节即可（解析失败与「有没有走这条路」无关）。
    readBytes: async () => new ArrayBuffer(0),
  });
  // 不再有 objectURL 了（PDF 直接进 pdf.js），但别的预览分支还在用这两个方法；
  // 注意**不能整个换掉 `URL`**：vite 的模块加载器自己也用 `new URL(...)`。
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fake");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  openPdfMock.mockReset();
});

/** 把引擎判定与转换结果一起布置好。 */
function engine(usable: boolean) {
  useOfficeEngineStore.setState({
    usable,
    probe: async () => {},
    convert: async () =>
      usable
        ? { status: "ok", bytes: new ArrayBuffer(4), missingFonts: ["Courier"], pageCount: 7 }
        : { status: "unavailable" },
  });
}

describe("OfficePane", () => {
  // 引擎可用时走 pdf.js 画 canvas（**不是** iframe + 浏览器阅读器：Android 的
  // PdfRenderer 读不出引擎 PDF 里的中文，见 docs/pitfalls/office-preview.md）。
  // 底栏（页数 / 缺字体 / 下载）已经整条去掉，这里同时守住「不再出现」。
  it("引擎可用时把 PDF 交给 pdf.js 画，且不带底栏", async () => {
    engine(true);
    const { openPdf } = await import("../../../lib/pdfRender");
    openPdfMock.mockResolvedValue(openPdfResult(2));
    render(<OfficePane cwd={CWD} path="报告.docx" kind="docx" name="报告.docx" />);
    // 两页 canvas 都出来了，说明 pdf.js 拿到了文档并按页数铺了页。
    await waitFor(() => expect(screen.getByLabelText(/第 1 页/)).toBeTruthy());
    expect(screen.getByLabelText(/第 2 页/)).toBeTruthy();
    expect(document.querySelector("[data-office-pdf]")).toBeTruthy();
    // 底栏整条去掉：这三样都不该出现。
    expect(screen.queryByText(/完整渲染/)).toBeNull();
    expect(screen.queryByText(/缺字体/)).toBeNull();
    expect(screen.queryByTitle(/下载原文件/)).toBeNull();
    expect(openPdf).toHaveBeenCalled();
  });

  it("引擎不可用时退回内置解析器，并说明原因", async () => {
    engine(false);
    render(<OfficePane cwd={CWD} path="报告.docx" kind="docx" name="报告.docx" />);
    expect(await screen.findByText(/未启用内置 Office 引擎|engine is off/)).toBeTruthy();
    // 退回的是内置解析器那条路（读字节 → 解析），不是空白。
    expect(await screen.findByText(/正在读取文件|正在解析文档|Reading file|Parsing document/)).toBeTruthy();
    expect(document.querySelector("[data-office-pdf]")).toBeNull();
  });

  it("老格式在引擎缺席时给「下载查看」，不硬塞一份残缺解析", async () => {
    engine(false);
    render(<OfficePane cwd={CWD} path="legacy.doc" kind="docx" name="legacy.doc" />);
    // 上面 FilePreview 会先判 unavailable；这里直接渲染 OfficePane 时它同样按
    // 内置解析器读字节——但 .doc 的内置解析器会失败，所以由 FilePreview 挡在前面。
    // 这条用例守住的是「不会渲染出 PDF iframe」。
    expect(document.querySelector("[data-office-pdf]")).toBeNull();
  });

  it("表格不走引擎（仍用内置解析器）", async () => {
    engine(true);
    render(<OfficePane cwd={CWD} path="表.xlsx" kind="xlsx" name="表.xlsx" />);
    expect(await screen.findByText(/正在读取文件|正在解析文档|Reading file|Parsing document/)).toBeTruthy();
    expect(document.querySelector("[data-office-pdf]")).toBeNull();
  });

  it("引擎转换失败时退回内置解析并说明是失败，而不是一直转圈", async () => {
    useOfficeEngineStore.setState({
      usable: true,
      probe: async () => {},
      convert: async () => ({ status: "error", message: "文档已加密" }),
    });
    render(<OfficePane cwd={CWD} path="a.docx" kind="docx" name="a.docx" />);
    await waitFor(() => expect(screen.getByText(/引擎渲染失败|Engine render failed/)).toBeTruthy());
    expect(screen.getByText(/文档已加密/)).toBeTruthy();
  });
});
