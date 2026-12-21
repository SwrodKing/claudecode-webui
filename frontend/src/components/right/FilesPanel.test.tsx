import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { FilesPanel } from "./FilesPanel";
import { resetPreviewWrap } from "../../lib/previewWrap";
import { useSidebarStore } from "../../store/useSidebarStore";
import { useAppStore } from "../../store/useAppStore";
import { useOfficeEngineStore } from "../../store/useOfficeEngineStore";

/** 文件树请求：按相对目录返回不同的子项，用来验证「刷新后展开状态还在」。 */
const { apiFetch } = vi.hoisted(() => ({
  apiFetch: vi.fn(async (path: string): Promise<unknown> => {
    const url = new URL(path, "http://localhost");
    if (url.pathname.endsWith("/api/fs/search")) {
      const q = url.searchParams.get("q") ?? "";
      if (q === "read") {
        return {
          entries: [
            { name: "src", path: "src", type: "dir" },
            { name: "README.md", path: "README.md", type: "file", size: 120 },
          ],
          truncated: false,
        };
      }
      return { entries: [], truncated: false };
    }
    if (url.pathname.endsWith("/api/fs/tree")) {
      const dir = url.searchParams.get("path") ?? "";
      if (dir === "") return { entries: [{ name: "frontend", path: "frontend", type: "dir" }] };
      if (dir === "frontend") {
        return { entries: [{ name: "src", path: "frontend/src", type: "dir" }] };
      }
      return { entries: [] };
    }
    return {};
  }),
}));

vi.mock("../../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runtime")>();
  return { ...actual, apiFetch };
});

// pdf.js 要 worker + canvas，jsdom 里跑不了：这里只桩「打开文档」，用来证明
// 「引擎那条路真的接上了」（而不是退回内置解析器）。
const { pdfjsOpen } = vi.hoisted(() => ({ pdfjsOpen: vi.fn(async () => ({ doc: {}, pages: 2, close: () => {} })) }));
vi.mock("../../lib/pdfRender", () => ({
  openPdf: pdfjsOpen,
  renderPage: vi.fn(async () => {}),
}));

const downloadFromUrl = vi.fn(async (_url: string, _name: string) => {});
const downloadInFrame = vi.fn((_url: string) => {});
vi.mock("../../lib/download", () => ({
  downloadFromUrl: (url: string, name: string) => downloadFromUrl(url, name),
  downloadInFrame: (url: string) => downloadInFrame(url),
}));

const CWD = "/vol1/1000/demo";

function seed() {
  useSidebarStore.setState({
    cwd: CWD,
    levels: {
      "": [
        { name: "src", path: "src", type: "dir" },
        { name: "README.md", path: "README.md", type: "file", size: 120 },
      ],
    },
    loading: {},
    truncated: {},
    errors: {},
    hidden: true,
  });
  useAppStore.setState({ mentionRequest: null });
}

function setUA(value: string) {
  Object.defineProperty(navigator, "userAgent", { value, configurable: true });
}

const PLAIN_UA = "Mozilla/5.0 (Macintosh) Chrome/120";
const APP_UA = "Mozilla/5.0 (iPhone) FNAppType/ios FNAppVer/1.38.0";

beforeEach(() => {
  seed();
  downloadFromUrl.mockReset();
  downloadFromUrl.mockResolvedValue(undefined);
  downloadInFrame.mockReset();
  setUA(PLAIN_UA);
});

afterEach(() => {
  setUA(PLAIN_UA);
});

describe("FilesPanel 行菜单", () => {
  it("不在宿主里时给「引用到对话 / 下载 / 复制路径」，不给宿主专属项", () => {
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("更多操作 README.md"));

    expect(screen.getByRole("menuitem", { name: /引用到对话/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /下载/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /复制文件路径/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /在文件夹显示/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /文件详情/ })).toBeNull();
    // 宿主能力不可用时不摆「用默认应用打开」：点了只会报错。
    expect(screen.queryByRole("menuitem", { name: /用默认应用打开/ })).toBeNull();
  });

  it("「引用到对话」把绝对路径与类型交给 store", () => {
    render(<FilesPanel cwd={CWD} active />);

    fireEvent.click(screen.getByLabelText("更多操作 README.md"));
    fireEvent.click(screen.getByRole("menuitem", { name: /引用到对话/ }));
    expect(useAppStore.getState().mentionRequest).toMatchObject({
      path: `${CWD}/README.md`,
      kind: "file",
    });

    fireEvent.click(screen.getByLabelText("更多操作 src"));
    fireEvent.click(screen.getByRole("menuitem", { name: /引用到对话/ }));
    expect(useAppStore.getState().mentionRequest).toMatchObject({ path: `${CWD}/src`, kind: "dir" });
  });

  it("文件走 blob 下载（不导航页面），目录走隐藏 iframe", async () => {
    render(<FilesPanel cwd={CWD} active />);

    fireEvent.click(screen.getByLabelText("更多操作 README.md"));
    fireEvent.click(screen.getByRole("menuitem", { name: /下载/ }));
    await waitFor(() => expect(downloadFromUrl).toHaveBeenCalledTimes(1));
    const [fileUrl, name] = downloadFromUrl.mock.calls[0] as unknown as [string, string];
    expect(fileUrl).toContain("/api/fs/download?");
    expect(fileUrl).toContain("path=README.md");
    expect(name).toBe("README.md");
    expect(downloadInFrame).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("更多操作 src"));
    fireEvent.click(screen.getByRole("menuitem", { name: /下载/ }));
    expect(downloadInFrame).toHaveBeenCalledTimes(1);
    expect(downloadInFrame.mock.calls[0][0]).toContain("path=src");
  });

  // 每一行的「更多」也要循环开合：开着时再点同一行的要收起来。
  it("再点一次同一行的「更多」收起菜单，换一行则换锚点并保持开着", () => {
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("更多操作 README.md"));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("更多操作 README.md"));
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(screen.getByLabelText("更多操作 README.md"));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("更多操作 src"));
    expect(screen.getByRole("menuitem", { name: /复制文件夹路径/ })).toBeInTheDocument();
  });

  it("目录的复制项叫「复制文件夹路径」", () => {
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("更多操作 src"));
    expect(screen.getByRole("menuitem", { name: /复制文件夹路径/ })).toBeInTheDocument();
  });

  // 参照左侧栏会话行：右键文件 / 目录行等同点该行的「⋯」，弹出同一个菜单。
  it("右键文件行与目录行弹出与「更多」相同的菜单，且拦掉浏览器原生菜单", () => {
    render(<FilesPanel cwd={CWD} active />);

    const fileRow = screen.getByText("README.md").closest("div.group\\/entry") as HTMLElement;
    // fireEvent 返回 false 表示 preventDefault 被调用过。
    expect(fireEvent.contextMenu(fileRow)).toBe(false);
    expect(screen.getByRole("menuitem", { name: /引用到对话/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /下载/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /复制文件路径/ })).toBeInTheDocument();

    const dirRow = screen.getByText("src").closest("div.group\\/entry") as HTMLElement;
    fireEvent.contextMenu(dirRow);
    expect(screen.getByRole("menuitem", { name: /复制文件夹路径/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /复制文件路径/ })).toBeNull();
  });

  // 右键同样循环开合：同一行再右键一次收起（与「⋯」同一套判定）。
  it("同一行再右键一次收起菜单", () => {
    render(<FilesPanel cwd={CWD} active />);
    const row = screen.getByText("README.md").closest("div.group\\/entry") as HTMLElement;
    fireEvent.contextMenu(row);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.contextMenu(row);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("在飞牛宿主里给全宿主专属项", () => {
    setUA(APP_UA);
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("更多操作 README.md"));

    expect(screen.getByRole("menuitem", { name: /用默认应用打开/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /在文件夹显示/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /复制文件路径/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /文件详情/ })).toBeInTheDocument();

    // 目录不摆这一项：打开目录就是「在文件夹显示」，两条入口会让人不知道点哪条。
    fireEvent.click(screen.getByLabelText("更多操作 src"));
    expect(screen.queryByRole("menuitem", { name: /用默认应用打开/ })).toBeNull();
  });
});

describe("移动端底部安全区", () => {
  // 右侧栏在手机上是全屏抽屉，面板底边就是屏幕底边：不留安全区，文件树最后一行
  // 会被 iPhone 的 Home Indicator 盖住。留白走 `--ccweb-safe-bottom`——平板以上由
  // `RightSidebar` 清零，所以这里钉的是变量而不是 `env()`。
  it("整列留出安全区，且树与预览共用同一个根节点", () => {
    render(<FilesPanel cwd={CWD} active />);
    const root = screen.getByText("README.md").closest("div.flex.h-full.min-h-0.flex-col") as HTMLElement;
    expect(root).toBeTruthy();
    expect(root.className).toContain("pb-[calc(var(--ccweb-safe-bottom)+8px)]");
  });
});

describe("触屏下的文件页尺寸", () => {
  // 手机上这一页的每一行都只有一根手指宽：行高 24px、图标 14px、「更多」26px，
  // 实测点不中（截图里整列的时间戳都比行高还高）。判据是 `pointer: coarse`
  // 而不是宽度断点——窄窗口里的鼠标照样点得准，只有手指需要更大的命中区。
  it("树行、页头按钮与「更多」都带 pointer-coarse 放大规则", () => {
    render(<FilesPanel cwd={CWD} active />);
    const row = screen.getByText("README.md").closest("button") as HTMLElement;
    expect(row.className).toContain("pointer-coarse:py-2");
    expect(screen.getByText("README.md").className).toContain("pointer-coarse:text-[13px]");
    expect(
      (screen.getByLabelText("更多操作 README.md").className).includes("pointer-coarse:p-2"),
    ).toBe(true);
    // 页头三颗按钮的命中区与页头高度一起长，否则 48px 的条里摆着 26px 的键。
    for (const label of ["搜索工作区文件", "不显示隐藏文件", "刷新文件树"]) {
      expect(screen.getByLabelText(label).className).toContain("pointer-coarse:p-2");
    }
  });
});

describe("文件树刷新", () => {
  beforeEach(() => {
    useSidebarStore.setState({
      cwd: CWD,
      levels: { "": [{ name: "frontend", path: "frontend", type: "dir" }] },
      loading: {},
      truncated: {},
      errors: {},
      hidden: true,
    });
  });

  it("点刷新不会把已展开的目录折回去", async () => {
    render(<FilesPanel cwd={CWD} active />);

    // 展开 frontend：子项 src 出现。
    fireEvent.click(screen.getByText("frontend"));
    expect(await screen.findByText("src")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("刷新文件树"));
    // 刷新会重取根目录与已展开的 frontend；重取期间树不能闪成空白，
    // 之后 src 仍在（TreeNode 没被卸载重挂，展开状态保留）。
    expect(screen.getByText("src")).toBeTruthy();
    await waitFor(() => expect(useSidebarStore.getState().loading[""]).toBe(false));
    await waitFor(() => expect(useSidebarStore.getState().loading.frontend).toBe(false));
    expect(screen.getByText("frontend")).toBeTruthy();
    expect(screen.getByText("src")).toBeTruthy();
  });
});

describe("正文图片的「在右侧栏打开」", () => {
  beforeEach(() => {
    seed();
    useSidebarStore.setState({
      openRequest: null,
      readFile: async (path: string) => ({ path, size: 3, binary: false, truncated: false, content: "hi" }),
    });
  });

  it("透传的路径直接进该文件的预览", async () => {
    // 树里没有这个文件也能打开：readFile 走独立请求，不依赖展开过的目录
    render(<FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 1 }} />);
    expect(await screen.findByText("quad.png")).toBeTruthy();
  });

  it("同一个路径点第二次仍会重新请求（靠 seq 递增）", async () => {
    const seen: string[] = [];
    useSidebarStore.setState({
      readFile: async (path: string) => {
        seen.push(path);
        return { path, size: 3, binary: false, truncated: false, content: "hi" };
      },
    });
    const { rerender } = render(
      <FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 1 }} />,
    );
    await waitFor(() => expect(seen).toHaveLength(1));
    rerender(<FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 2 }} />);
    await waitFor(() => expect(seen).toHaveLength(2));
  });

  // 回归：侧栏是「先开标签、面板才挂载」的，挂载那一刻 store 里的 cwd 可能还没落定。
  // 之前把请求记在 seq 上就消费，readFile 抛「未选择工作区」，这次点击就白丢了。
  it("cwd 未就绪时不消费请求，等 cwd 到位再打开", async () => {
    const seen: string[] = [];
    useSidebarStore.setState({
      readFile: async (path: string) => {
        seen.push(path);
        return { path, size: 3, binary: false, truncated: false, content: "hi" };
      },
    });
    const { rerender } = render(
      <FilesPanel cwd="" active pending={{ path: "probe/quad.png", seq: 1 }} />,
    );
    expect(seen).toHaveLength(0);
    rerender(<FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 1 }} />);
    await waitFor(() => expect(seen).toHaveLength(1));
  });
});

describe("文件预览的缩放", () => {
  beforeEach(() => {
    seed();
    useSidebarStore.setState({
      openRequest: null,
      readFile: async (path: string) => ({
        path,
        size: 3,
        // 图片一律按二进制回来（后端 raw 走的是另一条路），这里只关心预览分支
        binary: path.endsWith(".png"),
        truncated: false,
        content: "# hi",
      }),
    });
  });

  it("图片预览底部有缩放条", async () => {
    render(<FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 1 }} />);
    expect(await screen.findByText("100%")).toBeTruthy();
    expect(screen.getByRole("button", { name: /放大|Zoom in/ })).toBeTruthy();
  });

  // 图片自己接管取景：滚轮缩放 + 拖动平移（ZoomableImage 的 pannable）。
  // 外层滚动容器必须让位，否则放大后两个轴各挂一条滚动条，图片却拖不动。
  it("图片预览走 pannable 取景，外面没有滚动容器", async () => {
    render(<FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 1 }} />);
    const img = await screen.findByAltText("quad.png");
    expect(img.closest(".dsh-scroll")).toBeNull();
    expect(img.parentElement!.className).toContain("overflow-hidden");
  });

  // 内缩不能挂在测量元素上：clientWidth 含 padding，fitSize 会多算 16px，
  // 图右侧被裁一截、平移上限也跟着偏。
  it("图片的内缩挂在外层，不污染测量容器", async () => {
    render(<FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 1 }} />);
    const img = await screen.findByAltText("quad.png");
    expect(img.parentElement!.className).not.toContain("p-2");
    expect(img.parentElement!.parentElement!.className).toContain("p-2");
  });

  it("图片预览支持滚轮缩放", async () => {
    render(<FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 1 }} />);
    const img = await screen.findByAltText("quad.png");
    fireEvent.wheel(img.parentElement!, { deltaY: -100 });
    expect(await screen.findByText("110%")).toBeTruthy();
  });

  // 后端对大图也会置 truncated（它算的是「读出来的 content 有没有被截到 1MB」），
  // 而图片压根不看 content。以前这条提示能看见（外层能滚），现在外层 overflow-hidden
  // 会被裁成半句——所以图片分支压根不该出这条提示。
  it("图片预览不显示「仅预览前 1MB」", async () => {
    useSidebarStore.setState({
      readFile: async (path: string) => ({
        path,
        size: 4 << 20,
        binary: true,
        truncated: true,
        content: "",
      }),
    });
    render(<FilesPanel cwd={CWD} active pending={{ path: "probe/quad.png", seq: 1 }} />);
    expect(await screen.findByAltText("quad.png")).toBeTruthy();
    expect(screen.queryByText(/仅预览前 1MB|preview truncated/)).toBeNull();
  });

  it("文本预览仍会提示截断", async () => {
    useSidebarStore.setState({
      readFile: async (path: string) => ({
        path,
        size: 4 << 20,
        binary: false,
        truncated: true,
        content: "# hi",
      }),
    });
    render(<FilesPanel cwd={CWD} active pending={{ path: "README.md", seq: 1 }} />);
    expect(await screen.findByText(/仅预览前 1MB|preview truncated/)).toBeTruthy();
  });

  it("markdown / 文本预览没有缩放条", async () => {
    render(<FilesPanel cwd={CWD} active pending={{ path: "README.md", seq: 1 }} />);
    // md 默认渲染：等标题出来再断言。
    expect(await screen.findByRole("heading", { name: "hi" })).toBeTruthy();
    expect(screen.queryByText("100%")).toBeNull();
  });

  it("文本预览仍由外层滚动", async () => {
    // 这一组替身对任何路径都回同一段内容；用 .go 走源码分支（md 默认渲染，不比这层）。
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);
    const text = await screen.findByText("# hi");
    expect(text.closest(".dsh-scroll")).not.toBeNull();
  });
});

describe("可渲染文件的视图切换", () => {
  const readAs = (path: string, content: string) => async () => ({
    path,
    size: content.length,
    binary: false,
    truncated: false,
    content,
  });

  beforeEach(() => {
    seed();
    useSidebarStore.setState({
      openRequest: null,
      statFile: async (path: string) => ({ path, dir: false, size: 3, mtime: 1, mtime_ms: 1000 }),
    });
    resetPreviewWrap();
  });

  it("markdown 默认渲染，点按钮看源码，再点回渲染", async () => {
    useSidebarStore.setState({ readFile: readAs("README.md", "# hi") });
    render(<FilesPanel cwd={CWD} active pending={{ path: "README.md", seq: 1 }} />);

    // 默认渲染：打开一份文档先看它写成了什么样子；要核对字句再切源码。
    expect(await screen.findByRole("heading", { name: "hi" })).toBeTruthy();
    expect(screen.queryByText("# hi")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "查看源码" }));
    expect(screen.getByText("# hi")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "hi" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "查看渲染效果" }));
    expect(screen.getByRole("heading", { name: "hi" })).toBeTruthy();
  });

  it("源码默认自动换行，顶栏按钮可以关掉", async () => {
    useSidebarStore.setState({ readFile: readAs("main.go", "package main") });
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);

    // 默认折行：代码行不再 `whitespace-pre`，容器也不按最长行撑开。
    const code = await screen.findByText("package main");
    const toggle = screen.getByRole("button", { name: "关闭自动换行" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(code).toHaveClass("whitespace-pre-wrap");
    expect(code.closest("div.min-w-max")).toBeNull();

    fireEvent.click(toggle);
    const next = screen.getByRole("button", { name: "开启自动换行" });
    expect(next).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("package main")).toHaveClass("whitespace-pre");
    expect(screen.getByText("package main")).not.toHaveClass("whitespace-pre-wrap");
    // 容器与代码行必须一起切：只切行的话整块按最长行撑开，折行看起来没生效。
    expect(screen.getByText("package main").closest("div.min-w-max")).not.toBeNull();
  });

  it("换一个文件后开关状态还在（不是每题都回到默认）", async () => {
    useSidebarStore.setState({ readFile: readAs("main.go", "package main") });
    const { rerender } = render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);
    await screen.findByText("package main");
    fireEvent.click(screen.getByRole("button", { name: "关闭自动换行" }));

    // 文件标签与树内预览都按 `key={path}` 挂载：换文件等于重挂一份 `FilePreview`。
    useSidebarStore.setState({ readFile: readAs("lib.go", "package lib") });
    rerender(<FilesPanel cwd={CWD} active pending={{ path: "lib.go", seq: 2 }} />);
    expect(await screen.findByText("package lib")).toHaveClass("whitespace-pre");
    expect(screen.getByRole("button", { name: "开启自动换行" })).toBeInTheDocument();
  });

  it("渲染视图与图片不摆换行开关", async () => {
    useSidebarStore.setState({ readFile: readAs("README.md", "# hi") });
    render(<FilesPanel cwd={CWD} active pending={{ path: "README.md", seq: 1 }} />);
    // md 默认渲染：渲染视图不摆换行开关。
    await screen.findByRole("heading", { name: "hi" });
    expect(screen.queryByRole("button", { name: /自动换行/ })).toBeNull();
    // 切到源码才摆（那时才真有「折不折」可言）。
    fireEvent.click(screen.getByRole("button", { name: "查看源码" }));
    expect(screen.getByRole("button", { name: /自动换行/ })).toBeTruthy();
  });

  it("进预览之后不再显示文件树页头（搜索 / 隐藏项 / 刷新）", async () => {
    useSidebarStore.setState({ readFile: readAs("main.go", "package main") });
    render(<FilesPanel cwd={CWD} active />);
    // 树页头：工作区路径 + 三颗按钮。
    expect(screen.getByTitle(CWD)).toBeTruthy();
    expect(screen.getByLabelText("刷新文件树")).toBeInTheDocument();

    fireEvent.click(await screen.findByText("README.md"));
    expect(await screen.findByRole("button", { name: "返回文件树" })).toBeInTheDocument();
    // 预览自己的标题栏在，文件树那条页头整条不在了。
    expect(screen.queryByTitle(CWD)).toBeNull();
    expect(screen.queryByLabelText("刷新文件树")).toBeNull();
    expect(screen.queryByLabelText("搜索工作区文件")).toBeNull();
  });

  it("html 默认看源码，点按钮在沙箱 iframe 里渲染", async () => {
    useSidebarStore.setState({ readFile: readAs("index.html", "<h1>hello</h1>") });
    render(<FilesPanel cwd={CWD} active pending={{ path: "index.html", seq: 1 }} />);

    // 默认源码：与改动前一致，不会一打开就跑工作区里的页面。
    expect(await screen.findByText("<h1>hello</h1>")).toBeTruthy();
    expect(document.querySelector("iframe[title='index.html']")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "查看渲染效果" }));
    const frame = document.querySelector("iframe[title='index.html']") as HTMLIFrameElement | null;
    expect(frame).toBeTruthy();
    // 沙箱必须一个字都不开：脚本与 allow-same-origin 都不给，页面读不到本地令牌。
    expect(frame?.getAttribute("sandbox")).toBe("");
    expect(frame?.getAttribute("srcdoc")).toContain("<h1>hello</h1>");
  });

  it("不可渲染的类型没有切换按钮", async () => {
    useSidebarStore.setState({ readFile: readAs("main.go", "package main") });
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);

    expect(await screen.findByText("package main")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /查看源码|查看渲染效果/ })).toBeNull();
  });
});

describe("文件页顶部路径与搜索", () => {
  it("顶部显示完整工作区路径，宽度不够时由 CSS 从开头省略", () => {
    render(<FilesPanel cwd={CWD} active />);
    const path = screen.getByTitle(CWD);
    expect(path).toHaveTextContent(CWD);
    expect(path.className).toContain("path-start-ellipsis");
  });

  it("搜索按名字找文件，结果行给出相对目录", async () => {
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("搜索工作区文件"));
    const input = screen.getByRole("textbox", { name: "搜索工作区文件" });
    fireEvent.change(input, { target: { value: "read" } });

    // 防抖 300ms 之后才发请求；有结果时树只是隐藏（不卸载，展开状态要留着）。
    const results = document.querySelector("[data-fs-search-results]") as HTMLElement;
    const hit = await within(results).findByTitle("README.md");
    expect(hit).toHaveTextContent("README.md");
    expect(document.querySelector("[data-fs-tree]")?.className).toContain("hidden");
    const urls = apiFetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("/api/fs/search") && u.includes("q=read"))).toBe(true);
  });

  it("没有匹配时给一句空状态", async () => {
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("搜索工作区文件"));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "zzz" } });
    expect(await screen.findByText("没有匹配的文件。")).toBeInTheDocument();
  });

  it("点目录结果回到树里并展开它", async () => {
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("搜索工作区文件"));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "read" } });
    const results = document.querySelector("[data-fs-search-results]") as HTMLElement;
    fireEvent.click(await within(results).findByTitle("src"));

    // 查询被清空、结果列表让位给树；命中的目录开始加载自己的子项。
    await waitFor(() => expect(screen.getByRole("textbox", { name: "搜索工作区文件" })).toHaveValue(""));
    await waitFor(() => {
      const urls = apiFetch.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes("/api/fs/tree") && u.includes("path=src"))).toBe(true);
    });
    expect(screen.getByText("README.md")).toBeInTheDocument();
  });

  it("Escape 清空并收起搜索", () => {
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("搜索工作区文件"));
    const input = screen.getByRole("textbox", { name: "搜索工作区文件" });
    fireEvent.change(input, { target: { value: "read" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "搜索工作区文件" })).toBeNull();
    expect(screen.getByLabelText("搜索工作区文件")).toBeInTheDocument();
  });
});

// 改查询后立刻按 Enter：`results` 还是上一次查询的（防抖 300ms + 请求往返），
// 天真地打开 `results[0]` 会跳到一个跟当前关键词毫无关系的文件。
describe("搜索结果与查询保持一致", () => {
  it("新查询还没出结果时按 Enter 不打开旧结果", async () => {
    render(<FilesPanel cwd={CWD} active />);
    fireEvent.click(screen.getByLabelText("搜索工作区文件"));
    const input = screen.getByRole("textbox", { name: "搜索工作区文件" });

    fireEvent.change(input, { target: { value: "read" } });
    const results = document.querySelector("[data-fs-search-results]") as HTMLElement;
    await within(results).findByTitle("README.md");

    // 改成另一个查询后立刻回车：旧结果还在列表上，但不能被打开。
    fireEvent.change(input, { target: { value: "zzz" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await new Promise((resolve) => setTimeout(resolve, 50));
    // 打开了文件预览就会看到「返回」按钮（以及 /api/fs/file 请求）。
    expect(screen.queryByRole("button", { name: /返回|Back/ })).toBeNull();
    const urls = apiFetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("/api/fs/file"))).toBe(false);
  });
});

describe("Office 预览的「非完整渲染」提示", () => {
  beforeEach(() => {
    seed();
    useSidebarStore.setState({
      readFile: async (path: string) => ({ path, size: 3, binary: true, truncated: false, content: "" }),
      // 三种解析器都要真跑一遍才会渲染，这里给最小可解析的包：只断言顶栏那颗
      // 提示，不需要它们画出内容。**空字节**就够了——解析失败时顶栏仍在，
      // 提示是「这个预览的保真度」的说明，与解析成功与否无关。
      readBytes: async () => new ArrayBuffer(0),
    });
  });

  // 「非完整渲染」只在**真的用了内置解析器**时成立。引擎没装时 Word / 演示文档
  // 都退回内置解析器，这条提示必须还在（它说的正是退化的原因之一）。
  it.each(["ppt.pptx", "doc.docx"])("%s 引擎不在时底部带「非完整渲染」", async (name) => {
    useOfficeEngineStore.setState({ usable: false, probe: async () => {} });
    render(<FilesPanel cwd={CWD} active pending={{ path: `office/${name}`, seq: 1 }} />);
    const note = await screen.findByText(/非完整渲染|Partial render/);
    expect(note).toBeTruthy();
    // 在底部那条：顶栏要留给动作（源码/换行/新窗口），这条是「看的时候心里有数」的
    // 长效说明；底部正好是移动端安全区，横排一行也不会被文件名挤掉。
    expect(note.closest("[data-office-partial]")).toBeTruthy();
    // 它是这一列的最后一块：正文在上、它在最下。
    expect(note.parentElement!.lastElementChild).toBe(note.closest("[data-office-partial]"));
  });

  // 表格**不带**这条：它本来就没有动画，而图表 / 条件格式由 `HiddenNote` 按
  // 「这份文件真的有什么」逐项说清楚。在这里再补一句「图表可能不一致」，对一份
  // 纯数据表是假话，对一份有图表的表则把「有什么」降级成「可能有什么」。
  it("表格不带「非完整渲染」，改用逐项说明", async () => {
    useOfficeEngineStore.setState({ usable: false, probe: async () => {} });
    render(<FilesPanel cwd={CWD} active pending={{ path: "office/sheet.xlsx", seq: 1 }} />);
    // 等到解析真的跑过（空字节会落到「无法解析表格」），再断言提示不在。
    await screen.findByText(/无法解析表格|Cannot parse spreadsheet/);
    expect(screen.queryByText(/非完整渲染|Partial render/)).toBeNull();
  });

  // 引擎渲染出来的 PDF 与桌面打开一致，那时再说「动画、图表与精确字体度量可能不一致」
  // 是假话。表格没走引擎，所以它仍然带这条提示（表格渲染这一轮不动）。
  it("引擎可用时 Word / 演示文档不再说「非完整渲染」", async () => {
    useOfficeEngineStore.setState({
      usable: true,
      probe: async () => {},
      convert: async () => ({ status: "ok", bytes: new ArrayBuffer(4), missingFonts: [], pageCount: 3 }),
    });
    render(<FilesPanel cwd={CWD} active pending={{ path: "office/doc.docx", seq: 1 }} />);
    // 等到 pdf.js 那条路真的接上了（说明走的是引擎），再断言提示不在。
    await waitFor(() => expect(pdfjsOpen).toHaveBeenCalled());
    expect(screen.queryByText(/非完整渲染|Partial render/)).toBeNull();
  });

  it("非 Office 文件不带这颗提示", async () => {
    useSidebarStore.setState({
      readFile: async (path: string) => ({ path, size: 3, binary: false, truncated: false, content: "hi" }),
    });
    render(<FilesPanel cwd={CWD} active pending={{ path: "README.md", seq: 1 }} />);
    expect(await screen.findByText("hi")).toBeTruthy();
    expect(screen.queryByText(/非完整渲染|Partial render/)).toBeNull();
  });
});

describe("编辑、自动刷新与冲突", () => {
  const readAs = (path: string, content: string, mtime = 1000) => async () => ({
    path,
    size: content.length,
    binary: false,
    truncated: false,
    content,
    mtime,
  });

  beforeEach(() => {
    seed();
    useSidebarStore.setState({
      openRequest: null,
      statFile: async (path: string) => ({ path, dir: false, size: 3, mtime: 1, mtime_ms: 1000 }),
    });
    resetPreviewWrap();
  });

  async function openEditor(content = "package main\n") {
    useSidebarStore.setState({ readFile: readAs("main.go", content) });
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    return (await screen.findByLabelText("编辑文件内容")) as HTMLTextAreaElement;
  }

  it("编辑保存：按原 mtime 写回，成功后脏标记消失", async () => {
    useSidebarStore.setState({ readFile: readAs("main.go", "package main\n", 4242) });
    const writeFile = vi.fn(async () => ({ path: "main.go", size: 17, mtime: 5000 }));
    useSidebarStore.setState({ writeFile });
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const area = (await screen.findByLabelText("编辑文件内容")) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "package main // edited\n" } });
    expect(screen.getByText("●")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    expect(writeFile).toHaveBeenCalledWith("main.go", "package main // edited\n", 4242, { cwd: CWD });
    await waitFor(() => expect(screen.queryByText("●")).toBeNull());
    expect(screen.getByLabelText("编辑文件内容")).toBeInTheDocument();
  });

  it("Ctrl/⌘+S 也走保存", async () => {
    useSidebarStore.setState({ readFile: readAs("main.go", "a", 1) });
    const writeFile = vi.fn(async () => ({ path: "main.go", size: 2, mtime: 2 }));
    useSidebarStore.setState({ writeFile });
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const area = (await screen.findByLabelText("编辑文件内容")) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "ab" } });
    fireEvent.keyDown(area, { key: "s", ctrlKey: true });
    await waitFor(() => expect(writeFile).toHaveBeenCalledWith("main.go", "ab", 1, { cwd: CWD }));
  });

  it("冲突（409）给重新加载 / 仍然覆盖两条路", async () => {
    useSidebarStore.setState({ readFile: readAs("main.go", "old", 7) });
    const { ApiError } = await import("../../lib/runtime");
    const writeFile = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, "文件已被改动，请先刷新", null))
      .mockResolvedValueOnce({ path: "main.go", size: 4, mtime: 9 });
    useSidebarStore.setState({ writeFile });
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const area = (await screen.findByLabelText("编辑文件内容")) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "mine" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/文件在编辑期间被改动过/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "仍然覆盖" }));
    await waitFor(() => expect(writeFile).toHaveBeenLastCalledWith("main.go", "mine", 0, { cwd: CWD }));
  });

  it("未保存退出编辑先问，选「放弃修改」才退出", async () => {
    const area = await openEditor("old\n");
    fireEvent.change(area, { target: { value: "mine" } });
    fireEvent.click(screen.getByRole("button", { name: "退出编辑" }));
    fireEvent.click(await screen.findByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(screen.queryByLabelText("编辑文件内容")).toBeNull());
  });

  it("二进制与截断的文件没有编辑入口", async () => {
    useSidebarStore.setState({
      readFile: async () => ({ path: "x.bin", size: 3, binary: true, truncated: false, content: "", mtime: 1 }),
    });
    render(<FilesPanel cwd={CWD} active pending={{ path: "x.bin", seq: 1 }} />);
    expect(await screen.findByText("二进制文件")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
  });

  it("磁盘变了自动重读；编辑中只提示不覆盖，退出编辑后补读", async () => {
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    let mtime = 1000;
    const readFile = vi.fn(async (_path: string) => ({
      path: "main.go",
      size: 3,
      binary: false,
      truncated: false,
      content: mtime === 1000 ? "old" : "new",
      mtime,
    }));
    useSidebarStore.setState({
      readFile,
      statFile: async (path: string) => ({ path, dir: false, size: 3, mtime: Math.floor(mtime / 1000), mtime_ms: mtime }),
    });
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
    expect(screen.getByText("old")).toBeInTheDocument();

    mtime = 2000;
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("new")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const area = (await screen.findByLabelText("编辑文件内容")) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "mine" } });
    mtime = 3000;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await screen.findByText(/自动刷新已暂停/)).toBeInTheDocument();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(area.value).toBe("mine");

    fireEvent.click(screen.getByRole("button", { name: "退出编辑" }));
    fireEvent.click(await screen.findByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText(/自动刷新已暂停/)).toBeNull());
  });
});

describe("只读正文的「引用文本」", () => {
  const readAsR = (path: string, content: string) => async () => ({
    path, size: content.length, binary: false, truncated: false, content, mtime: 1000,
  });

  beforeEach(() => {
    useSidebarStore.setState({ openRequest: null });
    useAppStore.setState({ quoteRequest: null });
    resetPreviewWrap();
  });

  it("md 渲染视图里选中正文会冒「引用文本」", async () => {
    useSidebarStore.setState({ readFile: readAsR("README.md", "# hi\n\n正文一段") });
    render(<FilesPanel cwd={CWD} active pending={{ path: "README.md", seq: 1 }} />);
    // 本分支已含 md 默认渲染，直接就是渲染视图。
    const heading = await screen.findByRole("heading", { name: "hi" });
    const source = heading.closest("[data-quote-source]")!;
    const range = document.createRange();
    range.selectNodeContents(source);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent(document, new Event("selectionchange"));
    expect(await screen.findByRole("button", { name: "引用文本" })).toBeInTheDocument();
  });

  it("源码视图里选中同样会冒", async () => {
    useSidebarStore.setState({ readFile: readAsR("main.go", "package main\n\nfunc main() {}\n") });
    render(<FilesPanel cwd={CWD} active pending={{ path: "main.go", seq: 1 }} />);
    const line = await screen.findByText("package main");
    const source = line.closest("[data-quote-source]")!;
    expect(source).toBeTruthy();
  });
});
