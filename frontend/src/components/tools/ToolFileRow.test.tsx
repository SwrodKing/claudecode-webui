import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToolFileRow, ToolCwdContext, ToolOpenFileContext, resetFileStatCache } from "./ToolFileRow";
import { ToolCardHost } from "./ToolCardHost";
import type { ToolItem } from "../../lib/model";
import { useSidebarStore } from "../../store/useSidebarStore";
import { useAppStore } from "../../store/useAppStore";

const CWD = "/vol1/ws/project";

/** `/api/fs/stat` 的替身：键是**工作区内相对路径**（后端只收相对写法）。 */
const statSizes: Record<string, number> = {
  "backend/config.go": 1024,
  "frontend/src/App.tsx": 20 * 1024,
  "probe/shot.png": 4096,
};

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", async () => {
  const actual = await vi.importActual<typeof import("../../lib/runtime")>("../../lib/runtime");
  return { ...actual, apiFetch: (path: string) => apiFetch(path) };
});

const openFnosFile = vi.fn();
vi.mock("../../lib/fnos", async () => {
  const actual = await vi.importActual<typeof import("../../lib/fnos")>("../../lib/fnos");
  return {
    ...actual,
    fnosHostAvailable: () => false,
    openFnosFile: (path: string) => openFnosFile(path),
  };
});

beforeEach(() => {
  resetFileStatCache();
  apiFetch.mockReset();
  openFnosFile.mockReset();
  apiFetch.mockImplementation(async (path: string) => {
    const query = new URLSearchParams(path.split("?")[1] ?? "");
    const rel = query.get("path") ?? "";
    const size = statSizes[rel];
    if (size === undefined) throw new Error("not found");
    return { path: rel, dir: false, size, mtime: 0 };
  });
  useSidebarStore.setState({ openRequest: null });
  useAppStore.setState({ toast: null });
});

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Edit",
    input: { file_path: `${CWD}/backend/config.go`, old_string: "a", new_string: "b" },
    ...over,
  };
}

function withCwd(node: React.ReactNode, openFile?: (path: string) => void) {
  const wrapped = <ToolCwdContext.Provider value={CWD}>{node}</ToolCwdContext.Provider>;
  return openFile ? <ToolOpenFileContext.Provider value={openFile}>{wrapped}</ToolOpenFileContext.Provider> : wrapped;
}

describe("ToolFileRow", () => {
  it("工作区内的绝对路径折成相对路径，并显示体积", async () => {
    render(withCwd(<ToolFileRow path={`${CWD}/backend/config.go`} />));
    expect(screen.getByRole("button", { name: /backend\/config\.go/ })).toBeInTheDocument();
    expect(await screen.findByText("1.0 KB")).toBeInTheDocument();
  });

  it("工作区外的路径原样显示绝对路径", async () => {
    render(withCwd(<ToolFileRow path="/etc/nginx/nginx.conf" />));
    expect(screen.getByRole("button", { name: /\/etc\/nginx\/nginx\.conf/ })).toBeInTheDocument();
    // 工作区外不查体积（后端会 403），也不该因此显示 0。
    await waitFor(() => expect(apiFetch).not.toHaveBeenCalled());
  });

  it("没有工作区时只显示文本、不给点击", () => {
    render(<ToolFileRow path="/a/b.ts" />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("/a/b.ts")).toBeInTheDocument();
  });

  it("点工作区内的路径：把相对路径交给右侧栏（后端只收相对写法）", () => {
    const openFile = vi.fn();
    render(withCwd(<ToolFileRow path={`${CWD}/backend/config.go`} />, openFile));
    fireEvent.click(screen.getByRole("button", { name: /backend\/config\.go/ }));
    expect(openFile).toHaveBeenCalledWith("backend/config.go");
  });

  it("宿主外点工作区外的路径：给一句说明，不假装打开了", async () => {
    const showToast = vi.fn();
    useAppStore.setState({ showToast });
    render(withCwd(<ToolFileRow path="/etc/nginx/nginx.conf" />));
    fireEvent.click(screen.getByRole("button", { name: /nginx\.conf/ }));
    expect(openFnosFile).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalled();
  });

  // 工具结果里的图片点开是就地弹窗（字节已经在手里），但灯箱里的「在右侧栏打开」
  // 仍然要落成**独立文件标签**——不能退成「文件」标签里的预览态（那会被下一个文件顶掉）。
  it("图片灯箱的「在右侧栏打开」交出去的是文件标签请求", () => {
    const openFile = vi.fn();
    render(withCwd(<ToolFileRow path={`${CWD}/probe/shot.png`} />, openFile));
    fireEvent.click(screen.getByRole("button", { name: /shot\.png/ }));
    fireEvent.click(screen.getByRole("button", { name: /在右侧栏打开/ }));
    expect(openFile).toHaveBeenCalledWith("probe/shot.png");
  });

  it("图片路径点开是弹窗预览，不是右侧栏", () => {
    const openFile = vi.fn();
    render(withCwd(<ToolFileRow path={`${CWD}/probe/shot.png`} />, openFile));
    fireEvent.click(screen.getByRole("button", { name: /shot\.png/ }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(openFile).not.toHaveBeenCalled();
  });
});

describe("文件类工具卡片标题行", () => {
  it("Edit 显示相对路径 + 体积 + 增删行", async () => {
    render(withCwd(<ToolCardHost item={tool()} />));
    // 详细模式的卡片：标题行里就有路径（相对写法）。
    expect(screen.getByRole("button", { name: /backend\/config\.go/ })).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("−1")).toBeInTheDocument();
    expect(await screen.findByText("1.0 KB")).toBeInTheDocument();
  });

  it("Write 的路径同样可点，且显示新增行数", async () => {
    render(
      withCwd(
        <ToolCardHost
          item={tool({ name: "Write", input: { file_path: `${CWD}/frontend/src/App.tsx`, content: "a\nb\n" } })}
        />,
      ),
    );
    expect(screen.getByRole("button", { name: /frontend\/src\/App\.tsx/ })).toBeInTheDocument();
    expect(screen.getByText("+2")).toBeInTheDocument();
  });

  it("Read 有专属卡片：标题行给路径与体积", async () => {
    render(
      withCwd(<ToolCardHost item={tool({ name: "Read", input: { file_path: `${CWD}/backend/config.go` }, result: "a\nb" })} />),
    );
    expect(screen.getByRole("button", { name: /backend\/config\.go/ })).toBeInTheDocument();
    expect(await screen.findByText("1.0 KB")).toBeInTheDocument();
  });

  it("紧凑模式的文件行也能点开（路径不压在折叠按钮里）", () => {
    const openFile = vi.fn();
    render(withCwd(<ToolCardHost dense item={tool()} />, openFile));
    const toggle = screen.getByRole("button", { expanded: false });
    const link = screen.getByRole("button", { name: /backend\/config\.go/ });
    expect(toggle.contains(link)).toBe(false);
    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith("backend/config.go");
    // 点路径不该顺手把卡片展开。
    expect(screen.queryByText("a")).toBeNull();
  });

  it("笔记本类工具用 notebook_path 也能显示路径", () => {
    render(withCwd(<ToolCardHost item={tool({ name: "NotebookEdit", input: { notebook_path: `${CWD}/n.ipynb` } })} />));
    expect(screen.getByRole("button", { name: /n\.ipynb/ })).toBeInTheDocument();
  });
});
