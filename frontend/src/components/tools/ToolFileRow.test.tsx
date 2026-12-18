import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  ToolFileRow,
  ToolCwdContext,
  ToolEditDiffContext,
  ToolOpenFileContext,
  ToolReviewContext,
  ToolSessionIdContext,
  resetFileStatCache,
} from "./ToolFileRow";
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
  useAppStore.setState({ toast: null, readHostFile: async () => ({ name: "", media_type: "", size: 0, data: "" }) });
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

  it("没有工作区时，相对路径只显示文本、不给点击", () => {
    render(<ToolFileRow path="a/b.ts" />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("a/b.ts")).toBeInTheDocument();
  });

  // 绝对路径不依赖工作区：host 那组接口不收 cwd（飞牛文件管理器打不开系统盘上的
  // 路径，所以工作区外的文件也在右侧栏预览）。
  it("没有工作区时，绝对路径仍可点（host 那条不依赖 cwd）", () => {
    const showToast = vi.fn();
    useAppStore.setState({ showToast });
    render(<ToolFileRow path="/tmp/a.png" />);
    expect(screen.getByRole("button", { name: /\/tmp\/a\.png/ })).toBeInTheDocument();
  });

  it("点工作区内的路径：把相对路径交给右侧栏（后端只收相对写法）", () => {
    const openFile = vi.fn();
    render(withCwd(<ToolFileRow path={`${CWD}/backend/config.go`} />, openFile));
    fireEvent.click(screen.getByRole("button", { name: /backend\/config\.go/ }));
    expect(openFile).toHaveBeenCalledWith("backend/config.go");
  });

  it("点工作区外的非图片路径：落成右侧栏的 host 文件标签，不交飞牛宿主", () => {
    const openFile = vi.fn();
    render(withCwd(<ToolFileRow path="/etc/nginx/nginx.conf" />, openFile));
    fireEvent.click(screen.getByRole("button", { name: /nginx\.conf/ }));
    expect(openFile).toHaveBeenCalledWith("/etc/nginx/nginx.conf", { host: true });
    expect(openFnosFile).not.toHaveBeenCalled();
  });

  // 思维链里读的多半是 `/tmp/123.png` 这类临时路径：飞牛宿主看不到（沙箱 / 别的容器），
  // 端口访问时页面甚至根本不在宿主里。图片本来就是「看一眼」，点路径就地弹窗。
  it("工作区外的图片点开是弹窗预览，字节走后端而不是飞牛宿主", async () => {
    const showToast = vi.fn();
    useAppStore.setState({ showToast });
    const readHostFile = vi.fn(async () => ({ name: "1.png", media_type: "image/png", size: 4, data: "AAAA" }));
    useAppStore.setState({ readHostFile });
    render(withCwd(<ToolFileRow path="/tmp/123.png" />));
    fireEvent.click(screen.getByRole("button", { name: /\/tmp\/123\.png/ }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(readHostFile).toHaveBeenCalledWith("/tmp/123.png");
    expect(openFnosFile).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it("工作区外的图片取不到时给一句原因，不弹空灯箱", async () => {
    const showToast = vi.fn();
    useAppStore.setState({ showToast });
    useAppStore.setState({
      readHostFile: async () => {
        throw new Error("文件超过 8MB");
      },
    });
    render(withCwd(<ToolFileRow path="/tmp/big.png" />));
    fireEvent.click(screen.getByRole("button", { name: /\/tmp\/big\.png/ }));
    // 断到具体那句：宿主那档也会弹 toast，只断言「弹了」的话这条用例在旧代码上照样绿。
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.stringContaining("文件超过 8MB")));
    expect(screen.queryByRole("dialog")).toBeNull();
    // 取不到也不能退回宿主：那正是这条分支要绕开的那条路。
    expect(openFnosFile).not.toHaveBeenCalled();
  });

  // 最新一轮结束且有后端基线时，改文件工具的路径改走本轮改动 diff（由 MessageList
  // 的 `ToolReviewContext` 提供）；Read / 截图等非改文件工具不参与。
  it("改文件工具：本轮改动可看时点路径走 diff，不打开当前文件", () => {
    const openFile = vi.fn();
    const openReview = vi.fn();
    render(
      withCwd(
        <ToolReviewContext.Provider
          value={(p: string) => (p === `${CWD}/backend/config.go` ? openReview : null)}
        >
          <ToolFileRow
            path={`${CWD}/backend/config.go`}
            diff={{ lines: [], added: 1, removed: 0 }}
            reviewable
          />
        </ToolReviewContext.Provider>,
        openFile,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "查看 backend/config.go 的本轮改动" }));
    expect(openReview).toHaveBeenCalledTimes(1);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("路由器不认这个路径时仍打开当前文件", () => {
    const openFile = vi.fn();
    const openReview = vi.fn();
    render(
      withCwd(
        <ToolReviewContext.Provider value={() => null}>
          <ToolFileRow
            path={`${CWD}/backend/config.go`}
            diff={{ lines: [], added: 1, removed: 0 }}
            reviewable
          />
        </ToolReviewContext.Provider>,
        openFile,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /backend\/config\.go/ }));
    expect(openFile).toHaveBeenCalledWith("backend/config.go");
    expect(openReview).not.toHaveBeenCalled();
  });

  // 本轮改动 review 不可用（进行中 / 历史轮 / 后端无基线）时，改文件工具的路径
  // 打开「编辑改动」标签（这次调用自己的补丁），而不是退回当前磁盘文件。
  it("本轮 review 不可用时，改文件工具的路径走本次调用补丁", () => {
    const openFile = vi.fn();
    const openEditDiff = vi.fn();
    render(
      withCwd(
        <ToolSessionIdContext.Provider value="sess-1">
          <ToolEditDiffContext.Provider value={openEditDiff}>
            <ToolCardHost item={tool({ result: "ok", doneAt: 1 })} dense />
          </ToolEditDiffContext.Provider>
        </ToolSessionIdContext.Provider>,
        openFile,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "查看 backend/config.go 的本次改动" }));
    expect(openEditDiff).toHaveBeenCalledWith("sess-1", {
      toolUseId: "tu1",
      itemId: "i1",
      path: `${CWD}/backend/config.go`,
    });
    expect(openFile).not.toHaveBeenCalled();
  });

  it("工具还没返回结果时，展开卡片已有的输入补丁也能进右侧栏", () => {
    const openEditDiff = vi.fn();
    render(
      withCwd(
        <ToolSessionIdContext.Provider value="sess-1">
          <ToolEditDiffContext.Provider value={openEditDiff}>
            <ToolCardHost item={tool()} dense />
          </ToolEditDiffContext.Provider>
        </ToolSessionIdContext.Provider>,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "查看 backend/config.go 的本次改动" }));
    expect(openEditDiff).toHaveBeenCalledWith("sess-1", {
      toolUseId: "tu1",
      itemId: "i1",
      path: `${CWD}/backend/config.go`,
    });
  });

  it("本轮 review 可用时优先走 review；路由器不认时才退回本次调用补丁", () => {
    const openEditDiff = vi.fn();
    const openReview = vi.fn();
    const node = (route: (p: string) => (() => void) | null) =>
      withCwd(
        <ToolSessionIdContext.Provider value="sess-1">
          <ToolEditDiffContext.Provider value={openEditDiff}>
            <ToolReviewContext.Provider value={route}>
              <ToolCardHost item={tool({ result: "ok", doneAt: 1 })} dense />
            </ToolReviewContext.Provider>
          </ToolEditDiffContext.Provider>
        </ToolSessionIdContext.Provider>,
      );
    const { unmount } = render(node(() => openReview));
    fireEvent.click(screen.getByRole("button", { name: "查看 backend/config.go 的本轮改动" }));
    expect(openReview).toHaveBeenCalledTimes(1);
    expect(openEditDiff).not.toHaveBeenCalled();
    unmount();

    render(node(() => null));
    fireEvent.click(screen.getByRole("button", { name: "查看 backend/config.go 的本次改动" }));
    expect(openEditDiff).toHaveBeenCalledTimes(1);
  });

  it("非改文件工具（没有 diff / 没标 reviewable）不跳本轮改动", () => {
    const openFile = vi.fn();
    const openReview = vi.fn();
    render(
      withCwd(
        <ToolReviewContext.Provider value={() => () => openReview()}>
          <ToolFileRow path={`${CWD}/backend/config.go`} />
        </ToolReviewContext.Provider>,
        openFile,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "打开 backend/config.go" }));
    expect(openFile).toHaveBeenCalledWith("backend/config.go");
    expect(openReview).not.toHaveBeenCalled();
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

  // 工作区外的图：灯箱里的「在右侧栏打开」落成 host 文件标签（绝对路径 + host）。
  // 以前那档没有这个按钮——工作区外只有弹窗一条路。
  it("工作区外图片的灯箱也能落成 host 文件标签", async () => {
    const openFile = vi.fn();
    useAppStore.setState({ readHostFile: async () => ({ name: "1.png", media_type: "image/png", size: 4, data: "AAAA" }) });
    render(withCwd(<ToolFileRow path="/tmp/123.png" />, openFile));
    fireEvent.click(screen.getByRole("button", { name: /\/tmp\/123\.png/ }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: /在右侧栏打开/ }));
    expect(openFile).toHaveBeenCalledWith("/tmp/123.png", { host: true });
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

  it("改文件工具（Edit / Write / MultiEdit / NotebookEdit）完成后，路径走本轮改动 diff", () => {
    const cases = [
      { name: "Edit", input: { file_path: `${CWD}/backend/config.go`, old_string: "a", new_string: "b" } },
      { name: "Write", input: { file_path: `${CWD}/backend/config.go`, content: "x\n" } },
      {
        name: "MultiEdit",
        input: { file_path: `${CWD}/backend/config.go`, edits: [{ old_string: "a", new_string: "b" }] },
      },
      { name: "NotebookEdit", input: { notebook_path: `${CWD}/n.ipynb`, new_source: "x\n" } },
    ];
    for (const { name, input } of cases) {
      const openFile = vi.fn();
      const openReview = vi.fn();
      const { unmount } = render(
        withCwd(
          <ToolReviewContext.Provider value={() => openReview}>
            <ToolCardHost item={tool({ name, input, result: "ok", doneAt: 1 })} dense />
          </ToolReviewContext.Provider>,
          openFile,
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: /的本轮改动$/ }));
      expect(openReview).toHaveBeenCalledTimes(1);
      expect(openFile).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("详细模式的 EditCard 同样走本轮改动 diff；失败的调用仍打开文件", () => {
    const openFile = vi.fn();
    const openReview = vi.fn();
    const point = (item: ReturnType<typeof tool>) =>
      withCwd(
        <ToolReviewContext.Provider value={() => openReview}>
          <ToolCardHost item={item} />
        </ToolReviewContext.Provider>,
        openFile,
      );
    const done = tool({ result: "ok", doneAt: 1 });
    const { unmount } = render(point(done));
    fireEvent.click(screen.getByRole("button", { name: "查看 backend/config.go 的本轮改动" }));
    expect(openReview).toHaveBeenCalledTimes(1);
    expect(openFile).not.toHaveBeenCalled();
    unmount();

    const openReview2 = vi.fn();
    const failed = tool({ result: "Error", isError: true, doneAt: 1 });
    const { unmount: unmountFailed } = render(
      withCwd(
        <ToolReviewContext.Provider value={() => openReview2}>
          <ToolCardHost item={failed} />
        </ToolReviewContext.Provider>,
        openFile,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "打开 backend/config.go" }));
    expect(openFile).toHaveBeenCalledWith("backend/config.go");
    expect(openReview2).not.toHaveBeenCalled();
    unmountFailed();
  });

  it("笔记本类工具用 notebook_path 也能显示路径", () => {
    render(withCwd(<ToolCardHost item={tool({ name: "NotebookEdit", input: { notebook_path: `${CWD}/n.ipynb` } })} />));
    expect(screen.getByRole("button", { name: /n\.ipynb/ })).toBeInTheDocument();
  });

  // **Write 要建的文件在 tool_use 到达时还不存在**（卡片那是就挂载了），请求打回去是
  // 404。把这条 404 当结论永久缓存的话，文件写完之后体积再也不出现——一张写卡报不出
  // 它写了多大。所以「没跑完时的没有」不落缓存，跑完（`doneAt`）再问一次。
  it("Write 还没跑完时问不到体积，跑完之后补上", async () => {
    // 这一次 stat 之前文件还不存在：模拟「先 404，跑完之后才有」。
    let exists = false;
    apiFetch.mockImplementation(async (path: string) => {
      const query = new URLSearchParams(path.split("?")[1] ?? "");
      if (!exists) throw new Error("not found");
      return { path: query.get("path"), dir: false, size: 8 * 1024, mtime: 0 };
    });
    const input = { file_path: `${CWD}/frontend/src/App.tsx`, content: "a\nb\n" };
    const { rerender } = render(withCwd(<ToolCardHost item={tool({ name: "Write", input })} />));
    // 工具还在跑：没有体积，也不该摆一个「0 B」。
    await waitFor(() => expect(apiFetch).toHaveBeenCalled());
    expect(screen.queryByText("8.0 KB")).toBeNull();

    exists = true;
    rerender(withCwd(<ToolCardHost item={tool({ name: "Write", input, result: "File created", doneAt: 42 })} />));
    expect(await screen.findByText("8.0 KB")).toBeInTheDocument();
  });

  // 反过来：跑完之后仍然没有（被删了 / 越界），那条「没有」才是结论，要缓存住——
  // 否则每次滚动重渲染都会再打一轮注定失败的请求。
  it("跑完之后仍然问不到体积，就不再重试", async () => {
    render(withCwd(<ToolCardHost item={tool({ name: "Read", input: { file_path: `${CWD}/gone.ts` }, result: "x", doneAt: 42 })} />));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/\d+ B/)).toBeNull();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
});
