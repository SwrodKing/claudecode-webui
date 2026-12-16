import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DeliveredFilesCard } from "./DeliveredFilesCard";
import type { TurnDeliveries } from "../../lib/deliveries";
import { ToolOpenFileContext } from "../tools/ToolFileRow";
import { useAppStore } from "../../store/useAppStore";

// 下载走 `lib/download.downloadFromUrl`（fetch → blob → <a download>）：这里只钉住
// 「交付卡的下载按钮把对的那条地址与文件名交出去了」，真实的取字节在那边自己的测试里。
const downloadFromUrl = vi.fn(async (_url: string, _name: string) => {});
vi.mock("../../lib/download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/download")>();
  return { ...actual, downloadFromUrl: (url: string, name: string) => downloadFromUrl(url, name) };
});

beforeEach(() => {
  downloadFromUrl.mockReset();
  downloadFromUrl.mockResolvedValue(undefined);
  useAppStore.setState({ toast: null, showToast: vi.fn() });
});

afterEach(() => {
  vi.restoreAllMocks();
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
  it("逐份列出文件名与说明；卡片本身不是按钮，只有预览与下载两颗图标按钮", () => {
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
    const row = screen.getByText("账单.xlsx").closest("li")!;
    // 整卡不可点：文件名的外层不是 button、也没有「打开 …」那种把整行包起来的按钮。
    expect(row.querySelector("button")?.textContent).not.toContain("账单.xlsx");
    const preview = within(row).getByRole("button", { name: "在右侧栏预览 out/账单.xlsx" });
    const download = within(row).getByRole("button", { name: "下载 out/账单.xlsx" });
    // 纯图标：按钮里只有一枚 svg，没有可见文字（语义靠 aria-label / title）。
    expect(preview.textContent).toBe("");
    expect(download.textContent).toBe("");
    expect(preview.querySelector("svg")).not.toBeNull();
    expect(download.querySelector("svg")).not.toBeNull();
  });

  it("「在右侧栏预览」把工作区内的相对路径交给右侧栏", () => {
    const open = vi.fn();
    render(
      <ToolOpenFileContext.Provider value={open}>
        <DeliveredFilesCard deliveries={deliveries([{ path: "out/账单.xlsx" }])} />
      </ToolOpenFileContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "在右侧栏预览 out/账单.xlsx" }));
    expect(open).toHaveBeenCalledWith("out/账单.xlsx");
  });

  // 图片这一档以前整卡点开是**就地弹窗**（`useFileOpener` 按类型分流）。按钮的
  // 字面意思是「在右侧栏预览」，那就必须落到右侧栏，不能点出一张灯箱——否则文案
  // 和落点自相矛盾。
  it("图片点「在右侧栏预览」也是右侧栏，不弹灯箱", () => {
    const open = vi.fn();
    render(
      <ToolOpenFileContext.Provider value={open}>
        <DeliveredFilesCard deliveries={deliveries([{ path: "out/图.png" }])} />
      </ToolOpenFileContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "在右侧栏预览 out/图.png" }));
    expect(open).toHaveBeenCalledWith("out/图.png");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // 工作区外的交付物**也要能预览**：右侧栏围栏只认工作区内，所以走的是另一条落点
  // （host 文件标签，`/api/fs/host-*`）。曾经交付卡自己写了一份「只有工作区内才做成
  // 按钮」的版本，结果是「同一份文件在工具卡片里点得开、在交付卡里点了没反应」。
  it("工作区外的文件也能预览：带上 host 标记", () => {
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
    fireEvent.click(screen.getByRole("button", { name: "在右侧栏预览 /tmp/导出报告.pdf" }));
    expect(open).toHaveBeenCalledWith("/tmp/导出报告.pdf", { host: true });
  });

  it("下载按钮：工作区内走 /api/fs/download（相对路径 + cwd）", async () => {
    render(<DeliveredFilesCard deliveries={deliveries([{ path: "out/账单.xlsx" }])} />);
    fireEvent.click(screen.getByRole("button", { name: "下载 out/账单.xlsx" }));
    await waitFor(() => expect(downloadFromUrl).toHaveBeenCalledTimes(1));
    const [url, name] = downloadFromUrl.mock.calls[0] as unknown as [string, string];
    expect(url).toContain("/api/fs/download?");
    expect(url).toContain(`cwd=${encodeURIComponent(CWD)}`);
    expect(url).toContain(`path=${encodeURIComponent("out/账单.xlsx")}`);
    expect(name).toBe("账单.xlsx");
  });

  it("下载按钮：工作区外走 /api/fs/host-download（绝对路径）", async () => {
    const outside: TurnDeliveries = {
      files: [{ path: "/tmp/导出报告.pdf", display: "/tmp/导出报告.pdf", description: "导出报告" }],
      total: 1,
      cwd: CWD,
    };
    render(<DeliveredFilesCard deliveries={outside} />);
    fireEvent.click(screen.getByRole("button", { name: "下载 /tmp/导出报告.pdf" }));
    await waitFor(() => expect(downloadFromUrl).toHaveBeenCalledTimes(1));
    const [url, name] = downloadFromUrl.mock.calls[0] as unknown as [string, string];
    expect(url).toContain("/api/fs/host-download?");
    expect(url).toContain(`path=${encodeURIComponent("/tmp/导出报告.pdf")}`);
    expect(name).toBe("导出报告.pdf");
  });

  it("下载失败要说一声，不静默吞掉", async () => {
    const showToast = vi.fn();
    useAppStore.setState({ toast: null, showToast });
    downloadFromUrl.mockRejectedValueOnce(new Error("HTTP 403"));
    render(<DeliveredFilesCard deliveries={deliveries([{ path: "out/a.xlsx" }])} />);
    fireEvent.click(screen.getByRole("button", { name: "下载 out/a.xlsx" }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith("下载失败：HTTP 403"));
  });

  // 布局：宽容器两列并排；**移动端（窄容器）一行一个卡片**（容器查询，跟着卡片
  // 实际宽度走，不是视口断点）。两颗图标按钮**始终在卡片右侧**、与文件名同一行，
  // 不折到下一行——一行一个卡片之后整行都是这一份文件，横向放得下。
  // jsdom 不做布局，只能钉住类名与结构。
  it("宽容器两列、窄容器一行一个；两颗图标按钮在卡片右侧、触屏放大命中区", () => {
    render(
      <DeliveredFilesCard
        deliveries={deliveries([{ path: "out/a.xlsx" }, { path: "out/b.pdf" }])}
      />,
    );
    const download = screen.getByRole("button", { name: "下载 out/a.xlsx" });
    const preview = screen.getByRole("button", { name: "在右侧栏预览 out/a.xlsx" });
    const actions = download.parentElement!;
    expect(actions).toBe(preview.parentElement);
    expect(actions.className).toContain("shrink-0");
    // 卡片的根是横向一行（不是竖排）：信息在左、按钮在右。
    const card = actions.parentElement!;
    expect(card.className).toContain("items-center");
    expect(card.className).not.toContain("flex-col");
    // 卡片外面是列表：窄容器一列、宽容器两列。
    const list = card.closest("ul")!;
    expect(list.className).toContain("grid-cols-1");
    expect(list.className).toContain("@min-[30rem]:grid-cols-2");
    expect(list.parentElement!.className).toContain("@container");
    expect(download.className).toContain("pointer-coarse:size-11");
    expect(preview.className).toContain("pointer-coarse:size-11");
  });

  // 只有一份交付时不排两列：它自己占满整行（与 DSH 的 `data-single` 同一个口径）。
  it("只有一份文件时不切成两列", () => {
    render(<DeliveredFilesCard deliveries={deliveries([{ path: "out/a.xlsx" }])} />);
    const list = screen.getByRole("button", { name: "下载 out/a.xlsx" }).closest("ul")!;
    expect(list.className).toContain("grid-cols-1");
    expect(list.className).not.toContain("@min-[30rem]:grid-cols-2");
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
