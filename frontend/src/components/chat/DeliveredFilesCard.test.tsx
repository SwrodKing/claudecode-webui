import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { DeliveredFilesCard } from "./DeliveredFilesCard";
import type { TurnDeliveries } from "../../lib/deliveries";
import { ToolOpenFileContext } from "../tools/ToolFileRow";
import { useAppStore } from "../../store/useAppStore";

// 工作区外的落点由 `useFileOpener` 分流：图片就地弹窗、其余交飞牛宿主。这里把宿主
// 那条路换掉，断言「交付卡与工具卡片走的是同一套」，而不是点了没反应。
const openFnosFile = vi.fn();
vi.mock("../../lib/fnos", async () => {
  const actual = await vi.importActual<typeof import("../../lib/fnos")>("../../lib/fnos");
  return {
    ...actual,
    fnosHostAvailable: () => true,
    openFnosFile: (path: string) => openFnosFile(path),
  };
});

beforeEach(() => {
  openFnosFile.mockReset();
  openFnosFile.mockResolvedValue({ ok: true });
  useAppStore.setState({ toast: null, showToast: vi.fn() });
});

const CWD = "/w/app";

function deliveries(files: Array<{ path: string; description?: string }>): TurnDeliveries {
  const rows = files.map((f) => ({
    path: `${CWD}/${f.path}`,
    display: f.path,
    description: f.description ?? "",
  }));
  return { files: rows, total: rows.length, cwd: CWD };
}

describe("DeliveredFilesCard", () => {
  it("逐份列出文件名与说明，点一卡就在右侧栏打开", () => {
    const open = vi.fn();
    render(
      <ToolOpenFileContext.Provider value={open}>
        <DeliveredFilesCard
          deliveries={deliveries([
            { path: "out/账单.xlsx", description: "本月账单汇总" },
            { path: "out/图.png" },
          ])}
        />
      </ToolOpenFileContext.Provider>,
    );
    expect(screen.getByText("交付 2 个文件")).toBeInTheDocument();
    expect(screen.getByText("账单.xlsx")).toBeInTheDocument();
    expect(screen.getByText("本月账单汇总")).toBeInTheDocument();
    // 没有说明时退成大写扩展名，不留一行空白。
    expect(screen.getByText("PNG")).toBeInTheDocument();
    // 非图片 → 右侧栏预览。图片（`out/图.png`）在工具卡片里也是**就地弹窗**，
    // 两处共用 `useFileOpener`，所以这里不拿它断言「打开了右侧栏」。
    fireEvent.click(screen.getByRole("button", { name: "打开 out/账单.xlsx" }));
    expect(open).toHaveBeenCalledWith("out/账单.xlsx");
  });

  // 工作区外的交付物**也要能点**：右侧栏围栏只认工作区内，所以走的是另一条落点
  // （图片就地弹窗、其余交飞牛宿主），但那是 `useFileOpener` 里的事——卡片这一层
  // 必须照旧给一个按钮，不能因为「不在工作区」就退化成一个点了没反应的方块。
  it("工作区外的文件同样是可点按钮（落点交给 useFileOpener 分流）", () => {
    const outside: TurnDeliveries = {
      files: [{ path: "/tmp/report.pdf", display: "/tmp/report.pdf", description: "导出报告" }],
      total: 1,
      cwd: CWD,
    };
    render(<DeliveredFilesCard deliveries={outside} />);
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开 /tmp/report.pdf" })).toBeInTheDocument();
  });

  // 这一条是「交付卡与工具卡片同一套落点」的回归点：曾经工作区外的交付物在卡片上
  // 是一个点了没反应的方块（只有工作区内才做成按钮）。
  // 现在工作区外的**非图片也落到右侧栏**（host 文件标签，走 /api/fs/host-*）：
  // 飞牛文件管理器只认存储卷、打不开系统盘上的路径，交宿主等于打不开。
  it("工作区外的非图片点开落成右侧栏的 host 文件标签", async () => {
    const open = vi.fn();
    const outside: TurnDeliveries = {
      files: [{ path: "/tmp/导出报告.pdf", display: "/tmp/导出报告.pdf", description: "导出报告" }],
      total: 1,
      cwd: CWD,
    };
    render(
      <ToolOpenFileContext.Provider value={open}>
        <DeliveredFilesCard deliveries={outside} />
      </ToolOpenFileContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "打开 /tmp/导出报告.pdf" }));
    expect(open).toHaveBeenCalledWith("/tmp/导出报告.pdf", { host: true });
    expect(openFnosFile).not.toHaveBeenCalled();
  });

  it("工作区外的图片点开是就地弹窗，不交给宿主", async () => {
    const readHostFile = vi.fn(async () => ({ name: "1.png", media_type: "image/png", size: 4, data: "AAAA" }));
    useAppStore.setState({ readHostFile });
    const outside: TurnDeliveries = {
      files: [{ path: "/tmp/趋势图.png", display: "/tmp/趋势图.png", description: "趋势" }],
      total: 1,
      cwd: CWD,
    };
    render(<DeliveredFilesCard deliveries={outside} />);
    fireEvent.click(screen.getByRole("button", { name: "打开 /tmp/趋势图.png" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(readHostFile).toHaveBeenCalledWith("/tmp/趋势图.png");
    expect(openFnosFile).not.toHaveBeenCalled();
  });

  it("超过四个先折起来，展开后全部可读", () => {
    const { container } = render(
      <DeliveredFilesCard
        deliveries={deliveries([
          { path: "a.docx" },
          { path: "b.xlsx" },
          { path: "c.pptx" },
          { path: "d.pdf" },
          { path: "e.png" },
        ])}
      />,
    );
    const rows = () => within(container).getAllByRole("listitem");
    expect(rows()).toHaveLength(4);
    const toggle = screen.getByRole("button", { expanded: false });
    expect(toggle).toHaveTextContent("全部 5 个文件");
    fireEvent.click(toggle);
    expect(rows()).toHaveLength(5);
    expect(screen.getByRole("button", { expanded: true })).toHaveTextContent("收起");
  });
});
