import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RightSidebar, RightSidebarDock, clampWidth, revealTabInStrip } from "./RightSidebar";
import { useSidebarStore } from "../../store/useSidebarStore";
import { useAppStore } from "../../store/useAppStore";
import {
  adoptDraftRightTabsScope,
  dropRightTabsScope,
  rekeyRightTabsScope,
  rightTabsScope,
  saveRightTabs,
} from "../../lib/rightTabs";

// 面板本身另有实现细节（文件树 / Git / xterm），这里只验证标签页自己的开合逻辑。
const captured = vi.hoisted(() => ({
  filesQuoted: null as (() => void) | null,
  fileTabQuoted: null as (() => void) | null,
  deleteTerminal: vi.fn(async (_id: string) => {}),
  listTerminals: vi.fn(async (_opts?: { conversation?: string; cwd?: string }) => [] as unknown[]),
}));
vi.mock("./FilesPanel", () => ({
  FilesPanel: ({ onQuoted }: { onQuoted?: () => void }) => {
    captured.filesQuoted = onQuoted ?? null;
    return <div>FILES</div>;
  },
}));
vi.mock("./GitPanel", () => ({ GitPanel: () => <div>GIT</div> }));
vi.mock("./TerminalView", () => ({ default: () => <div>TERM</div> }));
vi.mock("../../transport/terminal", () => ({
  deleteTerminal: captured.deleteTerminal,
  listTerminals: captured.listTerminals,
}));
vi.mock("./SubagentPanel", () => ({ SubagentPanel: () => <div>SUB</div> }));
vi.mock("./ReviewPanel", () => ({
  ReviewPanel: ({ path, reloadKey }: { path: string; reloadKey?: number }) => (
    <div>
      REVIEW {path} {reloadKey}
    </div>
  ),
}));
vi.mock("./EditDiffPanel", () => ({
  EditDiffPanel: ({ path, toolUseId, itemId }: { path: string; toolUseId: string; itemId: string }) => (
    <div>
      EDITDIFF {path} {toolUseId} {itemId}
    </div>
  ),
}));
vi.mock("./FileTabPanel", () => ({
  FileTabPanel: ({ path, host, onQuoted }: { path: string; host?: boolean; onQuoted?: () => void }) => {
    captured.fileTabQuoted = onQuoted ?? null;
    return (
      <div>
        {host ? "HOST-TAB " : "FILE-TAB "}
        {path}
      </div>
    );
  },
}));
vi.mock("./TracePanel", () => ({
  TracePanel: ({ onJump }: { onJump?: () => void }) => (
    <div>
      TRACE
      <button type="button" onClick={() => onJump?.()}>
        JUMP
      </button>
    </div>
  ),
}));
vi.mock("../timeline/TimelinePanel", () => ({
  TimelinePanel: () => <div>TIMELINE PANEL</div>,
}));

beforeEach(() => {
  localStorage.clear();
  captured.deleteTerminal.mockClear();
  captured.listTerminals.mockReset();
  captured.listTerminals.mockResolvedValue([]);
});

function setup() {
  const onClose = vi.fn();
  render(<RightSidebar cwd="/w" onClose={onClose} />);
  return { onClose };
}

/**
 * 某个作用域的存档键：一份对话一份（`lib/rightTabs.rightTabsScope`）。
 * 用例里默认站在 `sess-1` 这条对话上（见各 describe 的 beforeEach）。
 */
const storageKey = (sessionId: string | null = "sess-1", cwd = "/w") =>
  `ccweb-right-tabs:${rightTabsScope(cwd, sessionId)}`;


const openStart = () => fireEvent.click(screen.getByRole("button", { name: "回到开始页" }));
const openFiles = () => fireEvent.click(screen.getByRole("button", { name: /工作区文件/ }));
const openGit = () => fireEvent.click(screen.getByRole("button", { name: /^Git/ }));
const openTerminal = () => fireEvent.click(screen.getByRole("button", { name: /新建终端/ }));
const openTrace = () => fireEvent.click(screen.getByRole("button", { name: /执行轨迹/ }));

describe("RightSidebar 开始页栅格", () => {
  // 列数按容器宽度切，不看视口：右侧栏是拖出来的，宽度和 viewport 没关系。
  // jsdom 不算容器查询，只能钉住这组类名，防止被人改回写死的两列。
  it("窄了排一列、宽了才两列（容器查询）", () => {
    setup();
    const grid = screen.getByRole("button", { name: /工作区文件/ }).parentElement!;
    expect(grid.parentElement!.className).toContain("@container");
    expect(grid.className).toContain("grid-cols-1");
    expect(grid.className).toContain("@min-[21rem]:grid-cols-2");
  });
});

// 手机 / 平板上整个右侧栏大一档（`pointer-coarse`）：标签条 56px、标签 26px 高、
// 动作键 26px 命中区，实测都点不中。判据是「有没有精确指针」而不是宽度断点——
// 桌面把窗口拖窄时鼠标照样点得准，把它一起放大是无谓的观感变化。
describe("右侧栏的触屏尺寸", () => {
  it("标签条与标签按钮带 pointer-coarse 放大规则", () => {
    setup();
    openFiles();
    const strip = document.querySelector("[data-tab-id]") as HTMLElement;
    expect(strip.className).toContain("pointer-coarse:text-[13px]");
    expect(strip.querySelector("button")!.className).toContain("pointer-coarse:py-2");
    // 标签条本身（`items-stretch` 那一行）也要长高，否则里面 34px 的标签被 56px 的条裁。
    const bar = strip.closest("div.h-14") as HTMLElement;
    expect(bar.className).toContain("pointer-coarse:h-15");
  });

  it("开始页卡片与动作键跟着放大", () => {
    setup();
    const card = screen.getByRole("button", { name: /工作区文件/ });
    expect(card.className).toContain("pointer-coarse:py-4");
    expect(card.querySelector("span")!.className).toContain("pointer-coarse:h-9");
  });
});

describe("RightSidebar 收起侧栏", () => {
  // 移动端关抽屉是高频动作：卸载会把标签、当前选中项、终端 PTY 一起丢掉。
  // 判定看**外层壳的 class**：jsdom 不加载 Tailwind，`hidden` 不是 computed style，
  // `toBeVisible()` 在这里永远是 true。
  function dock(open: boolean, covered = false) {
    const onClose = vi.fn();
    const r = render(<RightSidebarDock open={open} covered={covered} cwd="/w" onClose={onClose} />);
    const shell = () => screen.getByLabelText("工作区侧栏").parentElement!;
    return {
      onClose,
      shell,
      set: (next: boolean, nextCovered = covered) =>
        r.rerender(<RightSidebarDock open={next} covered={nextCovered} cwd="/w" onClose={onClose} />),
    };
  }

  it("关掉再打开时已打开的标签还在，当前选中的也没变", () => {
    const { onClose, shell, set } = dock(true);
    expect(shell().className).toBe("contents");
    openFiles();
    openStart();
    openGit();
    expect(screen.getByText("GIT")).toBeInTheDocument();

    set(false);
    // 收起：只是隐藏，标签与面板都还在 DOM 里（终端 PTY 才不会被 SIGHUP）。
    expect(shell().className).toBe("hidden");
    expect(screen.getByText("GIT")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Git$/ })).toBeInTheDocument();

    set(true);
    expect(shell().className).toBe("contents");
    // Git 仍是选中的那个标签，没有被重置回「文件」或开始页。
    expect(screen.getByText("GIT")).toBeInTheDocument();
    expect(screen.getByText("FILES").closest("div.hidden")).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("功能区整页视图盖住时同样只隐藏", () => {
    const { shell, set } = dock(true);
    fireEvent.click(screen.getByRole("button", { name: /工作区文件/ }));
    set(true, true);
    expect(shell().className).toBe("hidden");
    set(true, false);
    expect(shell().className).toBe("contents");
    expect(screen.getByText("FILES")).toBeInTheDocument();
  });

  it("重新可见时补一次数据刷新（收起不再靠重新挂载重拉）", () => {
    const setCwd = vi.fn(async () => {});
    useSidebarStore.setState({ setCwd } as never);
    const { set } = dock(true);
    expect(setCwd).toHaveBeenCalledTimes(1); // 首次挂载
    set(false);
    expect(setCwd).toHaveBeenCalledTimes(1); // 收起不该发请求
    set(true);
    expect(setCwd).toHaveBeenCalledTimes(2);
    expect(setCwd).toHaveBeenLastCalledWith("/w");
  });

  it("从没打开过就不挂载（懒加载 chunk 不该为没开过的侧栏下载）", () => {
    dock(false);
    expect(screen.queryByLabelText("工作区侧栏")).toBeNull();
  });
});

describe("RightSidebar 标签页", () => {
  it("默认停在开始页：四张功能卡片，不自动打开「文件」，也不显示 +", () => {
    setup();
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Git/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /执行轨迹/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /新建终端/ })).toBeInTheDocument();
    expect(screen.queryByText("FILES")).toBeNull();
    expect(screen.queryByText("GIT")).toBeNull();
    // 已经在开始页了，+ 点了不会有任何变化，不摆。
    expect(screen.queryByRole("button", { name: "回到开始页" })).toBeNull();
  });

  it("点开始页的卡片才打开对应标签", () => {
    setup();
    openFiles();
    expect(screen.getByText("FILES")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^文件$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "回到开始页" })).toBeInTheDocument();
  });

  // 终端一多，标签条会横向滚出去：`+` 跟着滚走就再也回不到开始页了，
  // 所以它必须在滚动容器**外面**（对齐 DSH 的 panel chrome）。
  it("+ 固定在标签滚动区之外", () => {
    setup();
    openFiles();
    const plus = screen.getByRole("button", { name: "回到开始页" });
    expect(plus.closest(".overflow-x-auto")).toBeNull();
  });

  it("+ 直接回到开始页，不弹下拉菜单；标签只隐藏不卸载", () => {
    setup();
    openFiles();
    openStart();

    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    // 文件面板仍在 DOM 里（开始页只是盖在上面），标签按钮也还在。
    expect(screen.getByText("FILES").closest("div.hidden")).not.toBeNull();
    expect(screen.getByRole("button", { name: /^文件$/ })).toBeInTheDocument();
  });

  it("轨迹标签是单例：再点一次卡片只切回去，不会开第二份", () => {
    setup();
    openTrace();
    expect(screen.getByText("TRACE")).toBeInTheDocument();
    openStart();
    openTrace();
    expect(screen.getAllByRole("button", { name: /^轨迹/ })).toHaveLength(1);
  });

  it("从开始页可以开第二个终端，每个终端各自一个标签", async () => {
    setup();
    openTerminal();
    openStart();
    openTerminal();

    expect(screen.getByRole("button", { name: /^bash$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^bash 2$/ })).toBeInTheDocument();
    // 终端是懒加载组件，等它挂载完再数
    await waitFor(() => expect(screen.getAllByText("TERM")).toHaveLength(2));
  });

  it("关掉当前标签后切到相邻标签", () => {
    setup();
    openFiles();
    openStart();
    openGit();

    fireEvent.click(screen.getByRole("button", { name: "关闭 Git" }));

    expect(screen.queryByText("GIT")).toBeNull();
    // 只剩文件标签，且它是可见的那个
    const files = screen.getByText("FILES");
    expect(files.closest("div.hidden")).toBeNull();
  });

  it("关掉所有标签后回到开始页", () => {
    setup();
    openFiles();
    fireEvent.click(screen.getByRole("button", { name: "关闭 文件" }));

    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    expect(screen.queryByText("FILES")).toBeNull();
  });

  // 标签一多就横向溢出。滚动条不画（8px 细条压在 56px 高的标题行下沿），
  // 所以滚轮必须能滚：纵向滚轮换成 scrollLeft，否则用户只能去拖那条看不见的条。
  // 标签条横向溢出时**不劫持纵向滚轮**：那一排是侧栏里的窄条，读者真正要滚的是下面
  // 的面板内容。曾经把纵向滚轮换算成横向（换算必须 preventDefault），鼠标停在标签上
  // 就再也滚不动文件树 / Git 列表。横向留给浏览器原生的触控板横滑与 Shift+滚轮。
  it("标签行不显示滚动条，且纵向滚轮不被劫持（交给下面的面板）", () => {
    setup();
    openTerminal();
    openStart();
    openTerminal();
    const strip = screen.getByRole("button", { name: /^bash$/ }).closest(".dsh-scroll-none") as HTMLElement;
    expect(strip).not.toBeNull();
    // 不显示滚动条靠的是 dsh-scroll-none（不用 dsh-scroll 那份 8px 细条）。
    expect(strip.className).not.toContain("dsh-scroll ");
    // 横向溢出仍然要能滚（这里只钉住容器本身可滚，不是靠 JS 吃掉滚轮）。
    expect(strip.className).toContain("overflow-x-auto");
    Object.defineProperty(strip, "scrollWidth", { value: 600, configurable: true });
    Object.defineProperty(strip, "clientWidth", { value: 200, configurable: true });

    const event = new WheelEvent("wheel", { deltaY: 40, bubbles: true, cancelable: true });
    strip.dispatchEvent(event);

    expect(strip.scrollLeft).toBe(0); // 不再被换算成横向
    expect(event.defaultPrevented).toBe(false); // 放行，滚轮去滚下面的面板
  });
});

// 标签条藏了滚动条，新开的标签又接在最右：窄栏里一开出来就是半截，看起来像
// 「点了没反应」。所以选中的标签要自己滚进视野——只走最小距离，且只在这一刻滚，
// 不跟着宽度拖动 / 重渲染一直拽。
describe("revealTabInStrip", () => {
  type Rect = { left: number; right: number; width: number };
  const box = (left: number, width: number): Rect => ({ left, right: left + width, width });

  /** 造一个可写 `scrollLeft` 的容器（jsdom 没有布局，`scrollLeft` 是只读的 0）。 */
  function makeStrip(width: number, scrollLeft = 0) {
    const el = document.createElement("div");
    let left = scrollLeft;
    const calls: { left: number; behavior?: string }[] = [];
    Object.defineProperty(el, "clientWidth", { value: width, configurable: true });
    Object.defineProperty(el, "getBoundingClientRect", { value: () => box(0, width), configurable: true });
    Object.defineProperty(el, "scrollLeft", {
      get: () => left,
      set: (v: number) => {
        left = v;
      },
      configurable: true,
    });
    el.scrollTo = ((options: ScrollToOptions) => {
      calls.push({ left: options.left ?? 0, behavior: options.behavior });
      left = options.left ?? 0;
    }) as typeof el.scrollTo;
    return { el, calls, at: () => left };
  }

  function makeTab(left: number, width: number) {
    const el = document.createElement("span");
    Object.defineProperty(el, "getBoundingClientRect", { value: () => box(left, width), configurable: true });
    return el;
  }

  it("已经在视野里就一动不动", () => {
    const { el, calls } = makeStrip(200);
    expect(revealTabInStrip(el, makeTab(30, 90))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("右边露不全时最小距离滚过去，动画是平滑的", () => {
    const { el, calls, at } = makeStrip(200);
    expect(revealTabInStrip(el, makeTab(150, 110))).toBe(true);
    // 200(容器右沿) - 260(标签右沿) + 6(停靠边距)
    expect(calls).toEqual([{ left: 66, behavior: "smooth" }]);
    expect(at()).toBe(66);
  });

  it("左边被切掉时往回滚", () => {
    const { el, calls } = makeStrip(200, 100);
    // 标签左沿 -20（已被容器的左沿切掉）：-20 - 0 - 6
    revealTabInStrip(el, makeTab(-20, 80));
    expect(calls).toEqual([{ left: 74, behavior: "smooth" }]);
  });

  it("标签比容器还宽时不留边距（否则左右互相顶，永远差几像素）", () => {
    const { el, calls } = makeStrip(200);
    revealTabInStrip(el, makeTab(0, 240));
    expect(calls).toEqual([{ left: 40, behavior: "smooth" }]);
  });

  it("收起侧栏（量到 0 宽）时不动，也不报错", () => {
    const { el, calls } = makeStrip(0);
    expect(revealTabInStrip(el, makeTab(10, 90))).toBe(false);
    expect(revealTabInStrip(null, makeTab(10, 90))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("prefers-reduced-motion 下直接跳过去，不做动画", () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      const { el, calls, at } = makeStrip(200);
      revealTabInStrip(el, makeTab(150, 110));
      expect(calls).toHaveLength(0);
      expect(at()).toBe(66);
    } finally {
      window.matchMedia = original;
    }
  });

  it("打开标签后（选中的那个在视野外）自动滚过去", async () => {
    setup();
    openTerminal();
    openStart();
    const strip = screen.getByRole("button", { name: /^bash$/ }).closest(".dsh-scroll-none") as HTMLElement;
    expect(strip).not.toBeNull();

    // jsdom 没有布局：容器钉成 0..120，每个标签 80 宽、按 DOM 顺序排在 idx*80 处。
    const rect = (left: number, width: number) => ({ left, right: left + width, width, top: 0, bottom: 0, height: 0, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
    const original = Element.prototype.getBoundingClientRect;
    Object.defineProperty(strip, "clientWidth", { value: 120, configurable: true });
    const scrollTo = vi.fn();
    Object.defineProperty(strip, "scrollTo", { value: scrollTo, configurable: true });
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this === strip) return rect(0, 120);
      const tabs = [...document.querySelectorAll("[data-tab-id]")];
      const at = tabs.indexOf(this);
      return at < 0 ? rect(0, 0) : rect(at * 80, 80);
    };
    try {
      // 已经在开始页了，直接开第二个终端：它接在第一颗后面、落在容器外。
      openTerminal();
      // 第二个标签 80..160，容器右沿 120：160 - 120 + 6
      await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ left: 46, behavior: "smooth" }));
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });
});

describe("RightSidebar 停靠与宽度", () => {
  function setViewport(width: number) {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  }

  it("宽度不能把对话区挤到 420px 以下", () => {
    // 1108 - 280(左栏) - 420(对话) = 408
    expect(clampWidth(680, 1108)).toBe(408);
    // 宽屏下用户值说了算
    expect(clampWidth(680, 1600)).toBe(680);
    // 视口再小也不低于最小宽度（此时会切浮层，不参与挤压）
    expect(clampWidth(680, 800)).toBe(300);
  });

  it("窗口缩小时宽度自动收敛，不用等用户拖动", () => {
    localStorage.setItem("ccweb-right-width", "680");
    setViewport(1600);
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    const aside = screen.getByLabelText("工作区侧栏");
    expect(aside.style.getPropertyValue("--right-w")).toBe("680px");

    // 1600 → 1100：右栏最多 1100 - 280(左栏) - 420(对话) = 400
    setViewport(1100);
    fireEvent(window, new Event("resize"));
    expect(aside.style.getPropertyValue("--right-w")).toBe("400px");
  });

  it("视口够宽才停靠，窄屏改成浮层", () => {
    setViewport(1400);
    const wide = render(<RightSidebar cwd="/w" onClose={() => {}} />);
    expect(screen.getByLabelText("调整侧栏宽度")).not.toHaveClass("hidden");
    wide.unmount();

    setViewport(900);
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    expect(screen.getByLabelText("调整侧栏宽度")).toHaveClass("hidden");
    setViewport(1024);
  });

  // 拖动条跨在侧栏左边界上（外 4px 落在对话区，内 4px 落在侧栏里）。
  // 不给它层级的话，侧栏内部的面板（Git 的提交框/文件列表、终端的 xterm）会先于它
  // 命中指针：拖到内侧那半截时既没有 col-resize，hover 高亮也被面板背景盖掉一半，
  // 肉眼看到的就是「拖动条在面板边缘断开」。jsdom 不算层叠，只能钉住类名。
  it("拖动条要压在面板内容之上，否则内侧半截收不到指针", () => {
    setViewport(1400);
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    const handle = screen.getByLabelText("调整侧栏宽度");
    expect(handle.className).toContain("z-20");
    // 仍然是贴在左缘、且跨出侧栏 4px（对话区那一侧也要能拖到）
    expect(handle.className).toContain("-left-1");
  });
});

describe("RightSidebar 换工作区", () => {
  // 标签按**对话**各存一份（`lib/rightTabs.rightTabsScope`），一份存档还记着它属于哪个
  // 目录。换到另一个工作区 = 换一份面：旧目录那份照旧留在本机（切回去还在），新目录
  // 从开始页起——**不要把旧目录的一排搬过来**（文件标签是相对路径、终端 shell 也在
  // 那个目录里起来的），也不该把它关掉（切走不等于用户要终止那些 shell）。
  it("换工作区换一份面：旧目录那排不搬过来，也不被关掉", async () => {
    const onClose = vi.fn();
    const r = render(<RightSidebar cwd="/w" onClose={onClose} />);

    openTerminal();
    await waitFor(() => expect(screen.getAllByText("TERM")).toHaveLength(1));

    r.rerender(<RightSidebar cwd="/w2" onClose={onClose} />);
    // 新工作区从开始页起（旧那一排不属于它）。
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    // 旧终端**没被卸载**：它只是被隐藏了（卸载 = WS 关闭 = SIGHUP 掉 shell）。
    expect(screen.getByText("TERM").closest(".hidden")).not.toBeNull();

    // 切回旧目录：那排标签还在，终端仍是同一个（不是新起的 shell）。
    r.rerender(<RightSidebar cwd="/w" onClose={onClose} />);
    expect(screen.getByRole("button", { name: /^bash/ })).toBeInTheDocument();
    expect(screen.getByText("TERM").closest(".hidden")).toBeNull();
  });

  // 文件标签的 `path` 是**相对工作区**的写法：搬到新目录会拿新 cwd + 旧相对路径读另一个
  // 目录里的同名文件（标题还是那个名字，内容却换了一棵树）。
  it("换工作区不把文件标签搬到新目录（相对路径对不上）", () => {
    const onClose = vi.fn();
    const r = render(<RightSidebar cwd="/w" onClose={onClose} />);
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "src/a.ts", seq: 1 } });
    });
    expect(screen.getByText(/FILE-TAB src\/a\.ts/)).toBeInTheDocument();

    r.rerender(<RightSidebar cwd="/w2" onClose={onClose} />);
    // 新目录里看不到它（不是关掉：面板留着，只是这一份面没有它）。
    expect(screen.getByText(/FILE-TAB src\/a\.ts/).closest(".hidden")).not.toBeNull();
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
  });

  // 网页与工作区无关：用户正在看的那篇文章不该因为切了个目录就被关掉
  // （它也是唯一一个「重新加载才有内容」的标签，关掉等于让人从头再翻一遍）。
  // 现在切工作区是**换一份面**，旧那份整个留着；切回去仍能接着看那一页。
  it("换工作区不关掉旧目录那份里的浏览器标签", () => {
    const onClose = vi.fn();
    const r = render(<RightSidebar cwd="/w" onClose={onClose} />);
    act(() => {
      useSidebarStore.setState({ openUrlRequest: { url: "https://example.com/a", seq: 1 } });
    });
    expect(screen.getByLabelText("地址栏")).toBeInTheDocument();

    r.rerender(<RightSidebar cwd="/w2" onClose={onClose} />);
    // 旧那份只是被隐藏（面板还挂着，网页没被卸载）。
    expect(screen.getByLabelText("地址栏").closest(".hidden")).not.toBeNull();

    r.rerender(<RightSidebar cwd="/w" onClose={onClose} />);
    expect(screen.getByLabelText("地址栏").closest(".hidden")).toBeNull();
    expect(screen.getByRole("button", { name: /^example\.com/ })).toBeInTheDocument();
  });

  // 工作区外的文件标签是**绝对路径**，与 cwd 无关：换目录之后它仍然指向同一个文件，
  // 不该像工作区内那些相对路径标签一样被清掉。
  it("换工作区时工作区外的 host 文件标签留着", () => {
    const onClose = vi.fn();
    const r = render(<RightSidebar cwd="/w" onClose={onClose} />);
    act(() => {
      useSidebarStore.getState().requestOpenFile("/tmp/report.docx", { host: true });
    });
    expect(screen.getByText(/HOST-TAB \/tmp\/report\.docx/)).toBeInTheDocument();

    r.rerender(<RightSidebar cwd="/w2" onClose={onClose} />);
    // 换的是另一份面（旧那份被隐藏），切回原目录时它还在、没有被清掉。
    r.rerender(<RightSidebar cwd="/w" onClose={onClose} />);
    expect(screen.getByText(/HOST-TAB \/tmp\/report\.docx/)).toBeInTheDocument();
  });
});

describe("RightSidebar 本轮改动标签", () => {
  beforeEach(() => {
    useSidebarStore.setState({ openRequest: null, openUrlRequest: null, openReviewRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("改动卡请求打开本轮改动标签，再次请求只更新选中文件与刷新令牌", () => {
    setup();
    act(() => {
      useSidebarStore.getState().requestOpenReview("sess-1", "/w/a.ts");
    });
    expect(screen.getByText(/REVIEW \/w\/a\.ts/)).toBeInTheDocument();
    // 请求已消费，关掉侧栏再开不会重放。
    expect(useSidebarStore.getState().openReviewRequest).toBeNull();
    const firstKey = Number(useSidebarStore.getState().openReviewRequest ?? 0);
    act(() => {
      useSidebarStore.getState().requestOpenReview("sess-1", "/w/b.ts");
    });
    expect(screen.getByText(/REVIEW \/w\/b\.ts/)).toBeInTheDocument();
    // 同一栏里只占一个 review 标签（刷新令牌换了，标签还只有一个）。
    expect(screen.getAllByText("本轮改动")).toHaveLength(1);
    expect(firstKey).toBe(0);
  });
});

describe("RightSidebar 编辑改动标签", () => {
  beforeEach(() => {
    useSidebarStore.setState({
      openRequest: null,
      openUrlRequest: null,
      openReviewRequest: null,
      openEditDiffRequest: null,
      cwd: "/w",
    });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("思考链编辑路径请求打开编辑改动标签，再次请求更新同一标签", () => {
    setup();
    act(() => {
      useSidebarStore.getState().requestOpenEditDiff("sess-1", {
        toolUseId: "tu1",
        itemId: "t1",
        path: "/w/docs/a.md",
      });
    });
    expect(screen.getByText(/EDITDIFF \/w\/docs\/a\.md tu1 t1/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "a.md" })).toBeInTheDocument();
    expect(useSidebarStore.getState().openEditDiffRequest).toBeNull();

    act(() => {
      useSidebarStore.getState().requestOpenEditDiff("sess-1", {
        toolUseId: "tu2",
        itemId: "t2",
        path: "/w/docs/b.md",
      });
    });
    expect(screen.getByText(/EDITDIFF \/w\/docs\/b\.md tu2 t2/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "b.md" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "a.md" })).toBeNull();
  });

  it("编辑改动标签跟着对话存档恢复，标题取文件名", () => {
    saveRightTabs(rightTabsScope("/w", "sess-1"), {
      cwd: "/w",
      tabs: [
        {
          id: "edit-a",
          kind: "edit",
          label: "a.md",
          pane: "a",
          path: "/w/docs/a.md",
          toolUseId: "tu1",
          itemId: "t1",
          sessionId: "sess-1",
        },
      ],
      activeA: "edit-a",
      activeB: "",
      split: false,
    });
    setup();
    expect(screen.getByText(/EDITDIFF \/w\/docs\/a\.md tu1 t1/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "a.md" })).toBeInTheDocument();
  });
});

describe("RightSidebar 浏览器标签", () => {
  beforeEach(() => {
    useSidebarStore.setState({ openRequest: null, openUrlRequest: null, cwd: "/w" });
  });

  /**
   * 开始页那张卡片。
   *
   * 按描述文字找而不是按标题：空面板的**标签**也叫「浏览器」（还没有地址，
   * 没有主机名可写），开过一次之后这两个同名按钮会同时出现在 DOM 里
   * （标签只隐藏不卸载）。
   */
  const openBrowser = () => fireEvent.click(screen.getByRole("button", { name: /打开网页/ }));

  it("开始页有「浏览器」卡片，点开是一个空面板（还没有地址）", () => {
    setup();
    expect(screen.getByRole("button", { name: /^浏览器/ })).toBeInTheDocument();
    openBrowser();
    expect(screen.getByLabelText("地址栏")).toBeInTheDocument();
    expect(screen.getByText("在地址栏输入网址")).toBeInTheDocument();
  });

  it("浏览器标签是单例：再点一次卡片只切回去", () => {
    setup();
    openBrowser();
    openStart();
    openBrowser();
    expect(screen.getAllByLabelText("地址栏")).toHaveLength(1);
  });

  // 对话里的链接落在这里：登记请求 → 侧栏把它变成浏览器标签。
  it("「在浏览器打开」的请求开标签并导航", async () => {
    setup();
    act(() => {
      useSidebarStore.getState().requestOpenUrl("https://news.qq.com/rain/a/1");
    });
    await waitFor(() => expect(screen.getByLabelText("地址栏")).toBeInTheDocument());
    const box = document.querySelector("iframe") as HTMLIFrameElement;
    expect(box.getAttribute("src")).toBe("https://news.qq.com/rain/a/1");
    // 标题是主机名（右侧栏窄，整条 URL 会被截成认不出来的样子）。
    expect(screen.getByRole("button", { name: /^news\.qq\.com/ })).toBeInTheDocument();
    // 一次性请求：消费掉之后不再重放。
    expect(useSidebarStore.getState().openUrlRequest).toBeNull();
  });

  it("同一栏再点一条链接：换页而不是再开一个标签", async () => {
    setup();
    act(() => {
      useSidebarStore.getState().requestOpenUrl("https://a.example/1");
    });
    await waitFor(() => expect(screen.getByLabelText("地址栏")).toBeInTheDocument());
    act(() => {
      useSidebarStore.getState().requestOpenUrl("https://b.example/2");
    });
    await waitFor(() =>
      expect((document.querySelector("iframe") as HTMLIFrameElement).getAttribute("src")).toBe("https://b.example/2"),
    );
    expect(screen.getAllByLabelText("地址栏")).toHaveLength(1);
  });

  // 地址来自模型输出：`javascript:` 一旦塞进 iframe src 就等于在应用同源里跑脚本。
  it("认不出的地址不会塞进 iframe", async () => {
    setup();
    act(() => {
      useSidebarStore.getState().requestOpenUrl("javascript:alert(1)");
    });
    await waitFor(() => expect(screen.getByLabelText("地址栏")).toBeInTheDocument());
    expect(document.querySelector("iframe")).toBeNull();
  });
});

describe("RightSidebar 每个对话一份标签面", () => {
  // 用户需求（对齐 DSH 的 retained Session views）：切对话只换显示，**不要关掉别的
  // 对话已打开的标签与终端**。终端尤其要紧——面板一旦卸载，`TerminalView` 的清理会
  // `close()` 掉 WS，后端随之 SIGHUP，用户切回来看到的是「shell 没了、命令被打断」。
  beforeEach(() => {
    localStorage.clear();
    useSidebarStore.setState({ openRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("A 里开的终端切到 B 之后仍在跑（面板没被卸载），切回来还是同一个", async () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    openTerminal();
    await waitFor(() => expect(screen.getByText("TERM")).toBeInTheDocument());
    const mounted = screen.getByText("TERM");

    act(() => useAppStore.setState({ activeId: "sess-2" }));
    // B 的右栏是它自己那份（还没有标签 → 开始页）。
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    // 同一个 DOM 节点仍在文档里，只是被隐藏——没有被卸载重挂。
    expect(screen.getByText("TERM")).toBe(mounted);
    expect(mounted.closest(".hidden")).not.toBeNull();

    act(() => useAppStore.setState({ activeId: "sess-1" }));
    expect(screen.getByText("TERM")).toBe(mounted);
    expect(mounted.closest(".hidden")).toBeNull();
  });

  it("两条对话各自记住自己那排标签与选中项", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    openFiles();
    act(() => useAppStore.setState({ activeId: "sess-2" }));
    openGit();
    expect(screen.getByText("GIT").closest(".hidden")).toBeNull();

    act(() => useAppStore.setState({ activeId: "sess-1" }));
    // A 里选中的仍是「文件」，不是被 B 的 Git 顶掉。
    expect(screen.getByText("FILES").closest(".hidden")).toBeNull();
    expect(screen.getByRole("button", { name: /^文件$/ }).getAttribute("aria-pressed")).toBe("true");
    // B 的 Git 面板还在，只是隐藏。
    expect(screen.getByText("GIT").closest(".hidden")).not.toBeNull();
  });

  it("每份面各自落盘：刷新之后两条对话的标签都回来", () => {
    const first = render(<RightSidebar cwd="/w" onClose={() => {}} />);
    openFiles();
    act(() => useAppStore.setState({ activeId: "sess-2" }));
    openGit();
    first.unmount();

    expect(JSON.parse(localStorage.getItem(storageKey("sess-1")) ?? "{}").tabs).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(storageKey("sess-2")) ?? "{}").tabs).toHaveLength(1);

    act(() => useAppStore.setState({ activeId: "sess-1" }));
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    expect(screen.getByText("FILES").closest(".hidden")).toBeNull();
  });

  it("删除对话时那一份面（连同终端）跟着丢", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    openTerminal();
    expect(screen.getByText("TERM")).toBeInTheDocument();
    act(() => dropRightTabsScope("sess-1"));
    // 面没了：回到开始页，终端面板也从树上撤掉（对话都没了，shell 不该还在跑）。
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    expect(screen.queryByText("TERM")).toBeNull();
  });

  it("/clear 换了会话 id：那排标签与终端跟着搬到新 id 下", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    openFiles();
    act(() => {
      rekeyRightTabsScope("sess-1", "sess-9");
      useAppStore.setState({ activeId: "sess-9" });
    });
    expect(screen.getByText("FILES").closest(".hidden")).toBeNull();
    expect(screen.getByRole("button", { name: /^文件$/ }).getAttribute("aria-pressed")).toBe("true");
  });

  // 新对话页（activeId 为 null，作用域按工作区分桶）也能开终端；发第一条消息落地后
  // activeId 变成新 id，作用域跟着换——那一排不能凭空消失（终端还在后台跑着）。
  it("新对话页开好的终端，落地成真实对话之后还在", async () => {
    useAppStore.setState({ activeId: null });
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    openTerminal();
    await waitFor(() => expect(screen.getByText("TERM")).toBeInTheDocument());
    const mounted = screen.getByText("TERM");

    act(() => {
      adoptDraftRightTabsScope("/w", "sess-new");
      useAppStore.setState({ activeId: "sess-new" });
    });
    expect(screen.getByText("TERM")).toBe(mounted);
    expect(mounted.closest(".hidden")).toBeNull();
  });

  // `/clear` 很可能发生在用户正看着**别的**对话时：那条对话的面压根没在本机建过。
  // 这时不能把新 id 标成「已接过」——否则用户真切过去，`hydrate` 什么都不读，右栏
  // 永远空着（而存档明明已经搬好了）。
  it("别的对话 /clear 之后切过去，仍能读出搬好的存档", () => {
    // 先让 sess-2 有一份存档（另一台设备 / 之前的会话留下的）。
    saveRightTabs(rightTabsScope("/w", "sess-2"), {
      cwd: "/w",
      tabs: [{ id: "git-a", kind: "git", label: "Git", pane: "a" }],
      activeA: "git-a",
      activeB: "",
      split: false,
    });
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    // 本机从没建过 sess-2 的面：/clear 把它换成 sess-3。
    act(() => rekeyRightTabsScope("sess-2", "sess-3"));
    act(() => useAppStore.setState({ activeId: "sess-3" }));
    expect(screen.getByText("GIT").closest(".hidden")).toBeNull();
  });
});

describe("RightSidebar 刷新后恢复标签", () => {
  // 移动端切回前台被回收 WebView、从飞牛 App 重进、直接刷新，都是整棵子树重新挂载
  // ——「关掉只隐藏不卸载」管不到那一次。标签状态因此落盘（`lib/rightTabs`）。
  function remount(cwd = "/w") {
    const onClose = vi.fn();
    const r = render(<RightSidebar cwd={cwd} onClose={onClose} />);
    return { onClose, unmount: r.unmount, rerender: (next: string) => r.rerender(<RightSidebar cwd={next} onClose={onClose} />) };
  }

  beforeEach(() => {
    useSidebarStore.setState({ openRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("文件 / Git / 终端与当前选中项都回来（终端是新 shell）", async () => {
    const first = remount();
    openFiles();
    openStart();
    openTerminal();
    await waitFor(() => expect(screen.getByText("TERM")).toBeInTheDocument());
    first.unmount();

    remount();
    expect(screen.getByRole("button", { name: /^bash$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^文件$/ })).toBeInTheDocument();
    // 终端是刷新前选中的那个，不是回到开始页
    expect(screen.getByText("TERM").closest("div.hidden")).toBeNull();
    expect(screen.getByText("FILES").closest("div.hidden")).not.toBeNull();
  });

  it("恢复带 terminalId 的终端标签，关闭标签只隐藏并可从终端会话重新进入", async () => {
    const scope = rightTabsScope("/w", "sess-1");
    saveRightTabs(scope, {
      cwd: "/w",
      tabs: [{ id: "term-1", kind: "terminal", label: "bash", pane: "a", terminalId: "t-abc123" }],
      activeA: "term-1",
      activeB: "",
      split: false,
    });
    captured.listTerminals.mockResolvedValue([
      {
        id: "t-abc123",
        title: "示例终端",
        cwd: "/w",
        shell: "/bin/bash",
        pid: 123,
        state: "running",
        origin: "agent",
        control: "agent",
      },
    ]);
    captured.deleteTerminal.mockClear();
    remount();
    await waitFor(() => expect(screen.getByText("TERM")).toBeInTheDocument());
    await waitFor(() => expect(localStorage.getItem(`ccweb-right-tabs:${scope}`)).toContain("t-abc123"));
    fireEvent.click(screen.getByRole("button", { name: "关闭 bash" }));
    expect(captured.deleteTerminal).not.toHaveBeenCalled();
    // 开始页的紧凑入口「终端会话」点开下拉菜单，列出仍保留在服务端的终端；点一下重新附着。
    fireEvent.click(await screen.findByRole("button", { name: /终端会话/ }));
    // 菜单里的名字必须与标签一致，且不显示 cwd 路径。
    expect(screen.queryByText("/w")).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: /^示例终端/ }));
    await waitFor(() => expect(screen.getByText("TERM")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /^示例终端$/ })).toBeInTheDocument();
  });

  it("终端会话菜单可以二次确认后显式结束服务端终端", async () => {
    captured.listTerminals.mockResolvedValue([
      {
        id: "t-end",
        title: "dev server",
        cwd: "/w",
        shell: "/bin/bash",
        pid: 456,
        state: "running",
        origin: "user",
        control: "user",
      },
    ]);
    remount();
    fireEvent.click(await screen.findByRole("button", { name: /终端会话/ }));
    const end = await screen.findByRole("menuitem", { name: "结束终端 dev server" });
    captured.listTerminals.mockResolvedValue([]);
    fireEvent.click(end);
    fireEvent.click(await screen.findByRole("menuitem", { name: "确认结束" }));
    await waitFor(() => expect(captured.deleteTerminal).toHaveBeenCalledWith("t-end"));
    await waitFor(() => expect(screen.queryByRole("button", { name: /终端会话/ })).toBeNull());
  });

  it("关闭终端标签后新建终端复用空出来的显示编号", async () => {
    remount();
    openTerminal();
    openStart();
    openTerminal();
    await waitFor(() => expect(screen.getByRole("button", { name: /^bash 2$/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "关闭 bash 2" }));
    expect(captured.deleteTerminal).not.toHaveBeenCalled();
    openStart();
    openTerminal();
    expect(await screen.findByRole("button", { name: /^bash 2$/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^bash 3$/ })).toBeNull();
  });

  it("新终端接着恢复出来的序号编号，不撞 id", async () => {
    const first = remount();
    openTerminal();
    openStart();
    openTerminal();
    await waitFor(() => expect(screen.getByRole("button", { name: /^bash 2$/ })).toBeInTheDocument());
    first.unmount();

    const second = remount();
    openStart();
    openTerminal();
    expect(screen.getByRole("button", { name: /^bash 3$/ })).toBeInTheDocument();
    expect(screen.getAllByText("TERM")).toHaveLength(3);
    second.onClose.mockClear();
  });

  it("换了工作区再打开：不把上一目录的标签搬过去", () => {
    const first = remount("/w");
    openFiles();
    first.unmount();

    // 存档是按 cwd 记的：/w2 上没有这一份，照旧开始页。
    remount("/w2");
    expect(screen.queryByText("FILES")).toBeNull();
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
  });

  it("子代理标签只在同一条对话里恢复", () => {
    const first = remount();
    act(() => useAppStore.setState({ subagentView: { agentId: "agent-1", label: "researcher", nonce: 1 } }));
    expect(screen.getByText("SUB")).toBeInTheDocument();
    first.unmount();

    // 换了一条对话再重进：那条子代理不属于它，不恢复。
    act(() => useAppStore.setState({ activeId: "sess-2" }));
    remount();
    expect(screen.queryByText("SUB")).toBeNull();
  });

  it("返回开始页的那一栏不会被存档拽回标签页", () => {
    const first = remount();
    openFiles();
    openStart();
    first.unmount();

    remount();
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    expect(screen.getByText("FILES").closest("div.hidden")).not.toBeNull();
  });
});

describe("RightSidebar 首次挂载就消费请求", () => {
  // 侧栏首次打开是「先登记请求、再挂载」：ChatPane 先把请求写进 store，再把 rightOpen
  // 置真。挂载时 `setCwd` 会跑——它**不能顺手清掉 openRequest**，否则刚点的那一次
  // 被扔掉，用户看到的是「点『在右侧栏打开』只开了侧栏，没进预览」，再点一次才有效。
  it("冷启动（store 里 cwd 还是空）也能一次进到文件标签", () => {
    useSidebarStore.setState({ openRequest: { path: "probe/quad.png", seq: 1 }, cwd: "" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    // 文件是**独立标签**（一个文件一个），不是「文件」标签里的预览态。
    expect(screen.getByRole("button", { name: "quad.png" })).toBeInTheDocument();
    expect(screen.getByText(/FILE-TAB/)).toBeInTheDocument();
    // 请求已经被消费掉（不会留着被下一次挂载重放）。
    expect(useSidebarStore.getState().openRequest).toBeNull();
  });
});

describe("RightSidebar 的一次性请求", () => {
  // 两条请求都在 store 里：只靠组件内的 ref 记「已处理」会在重新挂载时归零，
  // 把上一次的请求重放一遍。
  //
  // 注意「重新挂载」现在的含义变了：侧栏收起只隐藏不卸载，真正重新挂载是**刷新
  // 页面**，而标签状态本身是落盘的（见 `lib/rightTabs`）。所以「请求没被重放」要看
  // 的是**用户已经关掉的那个标签没有自己长回来**，而不是「什么标签都没有」。
  beforeEach(() => {
    // 侧栏本来就在 /w 上（生产中关掉再打开时 store 里的 cwd 没变）：这样首次挂载
    // 的 setCwd 不会走到「换 cwd 顺手清请求」的分支，重放问题才暴露得出来。
    useSidebarStore.setState({ openRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("「在右侧栏打开」消费后关掉侧栏再打开，不会又开文件标签", () => {
    useSidebarStore.setState({ openRequest: { path: "probe/quad.png", seq: 1 } });
    const first = render(<RightSidebar cwd="/w" onClose={() => {}} />);
    expect(screen.getByText(/FILE-TAB/)).toBeInTheDocument();
    // 请求已经出队：store 里不再挂着它
    expect(useSidebarStore.getState().openRequest).toBeNull();
    // 用户把那个文件标签关掉
    fireEvent.click(screen.getByRole("button", { name: "关闭 quad.png" }));
    first.unmount();

    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    // 关掉的标签不会因为重挂载把旧请求重放一遍而长回来。
    expect(screen.queryByText(/FILE-TAB/)).toBeNull();
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
  });

  it("「查看子代理对话」同样只消费一次", () => {
    useAppStore.setState({ subagentView: { agentId: "agent-1", label: "researcher", nonce: 1 } });
    const first = render(<RightSidebar cwd="/w" onClose={() => {}} />);
    expect(screen.getByText("SUB")).toBeInTheDocument();
    expect(useAppStore.getState().subagentView).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭 researcher" }));
    first.unmount();

    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    expect(screen.queryByText("SUB")).toBeNull();
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
  });
});

describe("RightSidebar 切对话时关掉别的对话的子代理", () => {
  // 子代理标签带着打开时的 sessionId：它只在那条对话里成立。现在标签按对话各存一份，
  // 切到另一条对话就换一份面——那条对话的右栏里不该出现别人的子代理转录（用户报过：
  // 换了对话，右边还挂着上一个对话的子代理，而它跟眼前这一轮毫无关系）。
  beforeEach(() => {
    useSidebarStore.setState({ openRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("切到另一条对话：那条对话的右栏是空的，别人的子代理不跟过来", () => {
    const r = render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => useAppStore.setState({ subagentView: { agentId: "agent-1", label: "researcher", nonce: 1 } }));
    expect(screen.getByText("SUB")).toBeInTheDocument();

    // 切到另一条对话：换一份面，它还没开过标签 → 开始页；子代理面板被隐藏（不是关掉）。
    act(() => useAppStore.setState({ activeId: "sess-2" }));
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    expect(screen.getByText("SUB").closest(".hidden")).not.toBeNull();

    // 切回原对话：那一排（连同子代理标签）都还在——切走不等于关掉。
    act(() => useAppStore.setState({ activeId: "sess-1" }));
    expect(screen.getByText("SUB").closest(".hidden")).toBeNull();
    r.unmount();
  });

  it("文件 / Git 标签也各归各的对话（互不覆盖）", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    openFiles();
    // 开完「文件」就进标签页了，开始页的卡片不在屏幕上：先点 `+` 回开始页再开 Git。
    openStart();
    openGit();
    act(() => useAppStore.setState({ activeId: "sess-2" }));
    // 新对话还没有标签：开始页。旧那两个面板仍挂着，只是隐藏。
    expect(screen.getByRole("button", { name: /工作区文件/ })).toBeInTheDocument();
    expect(screen.getByText("FILES").closest(".hidden")).not.toBeNull();
    expect(screen.getByText("GIT").closest(".hidden")).not.toBeNull();
  });
});

describe("RightSidebar 桌面全屏与分栏", () => {
  function setViewport(width: number) {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  }

  beforeEach(() => {
    setViewport(1400);
  });

  // 底部安全区由 `data-right-dock` + 视口宽度共同裁决（`styles.css`），
  // 各面板读 `--ccweb-safe-bottom`。这里只钉属性本身：面板不能自己按宽度猜，
  // 判据必须留在这一层，否则七个组件里迟早有人漏一处。
  it("按形态标 data-right-dock：停靠 docked、浮层与全屏 overlay", () => {
    setViewport(1400);
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    const aside = () => screen.getByLabelText("工作区侧栏");
    expect(aside().getAttribute("data-right-dock")).toBe("docked");

    fireEvent.click(screen.getByRole("button", { name: "全屏" }));
    expect(aside().getAttribute("data-right-dock")).toBe("overlay");

    fireEvent.click(screen.getByRole("button", { name: "退出全屏" }));
    // 窄到放不下（< DOCK_MIN）就退回抽屉。
    setViewport(800);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(aside().className).toContain("fixed inset-y-0");
    expect(aside().getAttribute("data-right-dock")).toBe("overlay");
  });

  it("全屏铺满视口，再点一次恢复停靠宽度", () => {
    const onClose = vi.fn();
    render(<RightSidebar cwd="/w" onClose={onClose} />);
    const aside = () => screen.getByLabelText("工作区侧栏");

    fireEvent.click(screen.getByRole("button", { name: "全屏" }));
    expect(aside().className).toContain("fixed inset-0");
    expect(aside().className).toContain("w-full");
    // 全屏时不再有宽度拖动条（宽度不再由用户值决定）。
    expect(screen.getByLabelText("调整侧栏宽度")).toHaveClass("hidden");
    // 偏好落在浏览器本地：重开侧栏仍是全屏。
    expect(localStorage.getItem("ccweb-right-fullscreen")).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "退出全屏" }));
    expect(aside().className).toContain("w-[var(--right-w)]");
    expect(screen.getByLabelText("调整侧栏宽度")).not.toHaveClass("hidden");
  });

  it("两栏可以同时打开文件与 Git（一边一个）", () => {
    setup();
    openGit(); // A 栏：Git
    fireEvent.click(screen.getByRole("button", { name: "分栏" }));
    // B 栏的开始页开文件：A 栏的 Git 不受影响。
    fireEvent.click(screen.getByRole("button", { name: /工作区文件/ }));

    expect(screen.getByText("GIT").closest("div.hidden")).toBeNull();
    expect(screen.getByText("FILES").closest("div.hidden")).toBeNull();
    expect(screen.getAllByText("FILES")).toHaveLength(1);
    expect(screen.getAllByText("GIT")).toHaveLength(1);
  });

  it("同一个面板也能两栏各开一份，关栏时重复的那份丢掉", () => {
    setup();
    openFiles(); // A 栏：文件
    fireEvent.click(screen.getByRole("button", { name: "分栏" }));
    fireEvent.click(screen.getByRole("button", { name: /工作区文件/ })); // B 栏：再来一份

    expect(screen.getAllByText("FILES")).toHaveLength(2);
    for (const node of screen.getAllByText("FILES")) {
      expect(node.closest("div.hidden")).toBeNull();
    }

    // 并回一栏：A 栏已经有文件面板，B 栏那份副本丢掉，只留一份。
    fireEvent.click(screen.getByRole("button", { name: "关闭这一栏" }));
    expect(screen.queryByRole("separator", { name: "调整两栏宽度" })).toBeNull();
    expect(screen.getAllByText("FILES")).toHaveLength(1);
    expect(screen.getByText("FILES").closest("div.hidden")).toBeNull();
  });

  it("并栏时终端标签只改归属，不重挂（PTY 不会被杀）", async () => {
    setup();
    openFiles(); // A 栏有标签，分栏后只有 B 栏显示开始页
    fireEvent.click(screen.getByRole("button", { name: "分栏" }));
    // B 栏开一个终端
    fireEvent.click(screen.getByRole("button", { name: /新建终端/ }));
    const term = await screen.findByText("TERM");

    fireEvent.click(screen.getByRole("button", { name: "关闭这一栏" }));
    await waitFor(() => expect(screen.getByText("TERM")).toBe(term));
    expect(screen.getAllByText("TERM")).toHaveLength(1);
  });

  it("窄屏（浮层）下不出现全屏/分栏入口", () => {
    setViewport(900);
    setup();
    expect(screen.queryByRole("button", { name: "分栏" })).toBeNull();
    expect(screen.queryByRole("button", { name: "全屏" })).toBeNull();
  });
});

// 轨迹里点一步的意义是「带我去看那一条」：对话区在后面滚过去了，但面板还盖着。
describe("RightSidebar 轨迹跳转后收起遮挡层", () => {
  function setViewport(width: number) {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  }

  const jump = () => fireEvent.click(screen.getByRole("button", { name: "JUMP" }));

  it("移动端抽屉里点一步会关掉侧栏", () => {
    setViewport(900);
    const onClose = vi.fn();
    render(<RightSidebar cwd="/w" onClose={onClose} />);
    openTrace();
    jump();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("桌面全屏下点一步也会退出遮挡", () => {
    setViewport(1400);
    const onClose = vi.fn();
    render(<RightSidebar cwd="/w" onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "全屏" }));
    openTrace();
    jump();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 停靠时侧栏不遮挡对话区：收起来反而把用户正在看的轨迹藏掉，
  // 而对话区那边已经滚过去了，谁也说不清「刚才点的那一步在哪」。
  it("桌面停靠时不关（不遮挡对话区）", () => {
    setViewport(1400);
    const onClose = vi.fn();
    render(<RightSidebar cwd="/w" onClose={onClose} />);
    openTrace();
    jump();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("文件标签", () => {
  beforeEach(() => {
    localStorage.clear();
    useSidebarStore.setState({ openRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("两个文件并排成两个标签，点回来能切", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "src/a.ts", seq: 1 } });
    });
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "src/b.ts", seq: 2 } });
    });
    const a = screen.getByRole("button", { name: "a.ts" });
    const b = screen.getByRole("button", { name: "b.ts" });
    expect(a).toBeInTheDocument();
    expect(b).toBeInTheDocument();
    // 后开的那个是当前标签
    expect(b.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(a);
    expect(a.getAttribute("aria-pressed")).toBe("true");
    expect(b.getAttribute("aria-pressed")).toBe("false");
  });

  // 同一个文件再点一次不该开第二个标签（否则从对话里连点同一行会堆出一串重复）。
  it("同一个文件再点只切回已开着的那个", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "src/a.ts", seq: 1 } });
    });
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "src/b.ts", seq: 2 } });
    });
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "src/a.ts", seq: 3 } });
    });
    expect(screen.getAllByRole("button", { name: "a.ts" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "a.ts" }).getAttribute("aria-pressed")).toBe("true");
  });

  // 工具卡片里的路径是绝对路径，而 /api/fs/file 只收工作区内相对写法。
  it("绝对路径按工作区折成相对路径再存进标签", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "/w/src/a.ts", seq: 1 } });
    });
    expect(screen.getByRole("button", { name: "a.ts" })).toBeInTheDocument();
    expect(screen.getByText(/FILE-TAB src\/a\.ts/)).toBeInTheDocument();
  });

  // 路径正好等于工作区根时，折出来的相对写法是 `.`——那是目录，`/api/fs/file` 读不了，
  // 开出来是一个报错的空标签。当成「没有目标」丢掉，开始页照旧。
  it("路径就是工作区根时不开标签（那是目录，读不出文件）", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "/w", seq: 1 } });
    });
    expect(screen.queryByText(/FILE-TAB/)).toBeNull();
    expect(screen.getByText("开始")).toBeInTheDocument();
  });

  // 工作区外的文件：路径是绝对路径、走 /api/fs/host-*（飞牛文件管理器只认存储卷、
  // 打不开系统盘上的路径，交宿主等于打不开）。绝对路径**不折**成相对写法。
  it("工作区外的文件开成 host 标签，路径原样是绝对路径", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => {
      useSidebarStore.getState().requestOpenFile("/tmp/report.docx", { host: true });
    });
    expect(screen.getByRole("button", { name: "report.docx" })).toBeInTheDocument();
    expect(screen.getByText(/HOST-TAB \/tmp\/report\.docx/)).toBeInTheDocument();
  });

  // 去重键要把 host 一起算：同一个路径串在工作区内外是两回事。
  it("同一个绝对路径的 host 标签再点只切回去", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => {
      useSidebarStore.getState().requestOpenFile("/tmp/a.ts", { host: true });
    });
    act(() => {
      useSidebarStore.getState().requestOpenFile("/tmp/b.ts", { host: true });
    });
    act(() => {
      useSidebarStore.getState().requestOpenFile("/tmp/a.ts", { host: true });
    });
    expect(screen.getAllByRole("button", { name: "a.ts" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "a.ts" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("关掉文件标签之后再点仍能打开", () => {
  // 用户报过：关一次文件标签，思维链里的路径就多要点一次。根因是请求 `seq` 在消费
  // 之后从 1 重新开始，而 `handledOpenFile` 还留着上次那个更大的值。
  beforeEach(() => {
    localStorage.clear();
    useSidebarStore.setState({ openRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("反复开、关同一个文件，每一次点击都生效", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    for (let i = 0; i < 3; i += 1) {
      act(() => {
        useSidebarStore.getState().requestOpenFile("src/a.ts");
      });
      expect(screen.getByText(/FILE-TAB src\/a\.ts/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "关闭 a.ts" }));
      expect(screen.queryByText(/FILE-TAB/)).toBeNull();
    }
  });
});

// 分栏（对齐 DSH 的 Split / Fullscreen）：两栏各自一排标签，元素不搬家。
// 这一组只盯**文件标签**——它是这一版新加的，而「同一个文件只该有一个标签」这条
// 规则在多栏下最容易破：id 不带栏后缀，靠 `openFileTab` 的「已经开着就切过去」去重。
describe("RightSidebar 分栏与文件标签", () => {
  beforeEach(() => {
    localStorage.clear();
    useSidebarStore.setState({ openRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
    // 分栏要面板宽度 ≥ 560，而宽度是 clamp(视口) 出来的：把视口撑够。
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
  });

  it("两栏各开一个文件，并栏后两个标签都还在（只改归属）", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "a.ts", seq: 1 } });
    });
    fireEvent.click(screen.getByLabelText("分栏"));
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "b.ts", seq: 2 } });
    });
    expect(screen.queryAllByText(/FILE-TAB/).map((n) => n.textContent)).toEqual([
      "FILE-TAB a.ts",
      "FILE-TAB b.ts",
    ]);

    fireEvent.click(screen.getByLabelText("关闭这一栏"));
    // 两个文件都留着：并栏只是把 B 栏的标签改到 A 栏，不是丢掉一半。
    expect(screen.queryAllByText(/FILE-TAB/).map((n) => n.textContent)).toEqual([
      "FILE-TAB a.ts",
      "FILE-TAB b.ts",
    ]);
  });

  // 同一个文件重复打开只切过去——这条在分栏下更要紧：两栏各开一次的话，并栏之后
  // 会出现两个标题一模一样的标签，用户分不清点哪个，而它们其实是同一个路径。
  it("同一个文件在另一栏再点一次，只切过去、不重复开标签", () => {
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "a.ts", seq: 1 } });
    });
    fireEvent.click(screen.getByLabelText("分栏"));
    act(() => {
      useSidebarStore.setState({ openRequest: { path: "a.ts", seq: 2 } });
    });
    expect(screen.getAllByRole("button", { name: "a.ts" })).toHaveLength(1);
    expect(screen.getAllByText("FILE-TAB a.ts")).toHaveLength(1);
  });

  // 分栏状态也进存档：刷新之后两栏与各自的选中项要回来（终端仍然只是新 shell）。
  it("分栏状态随存档恢复", () => {
    localStorage.setItem(
      storageKey(),
      JSON.stringify({
        cwd: "/w",
        tabs: [
          { id: "files-a", kind: "files", label: "文件", pane: "a" },
          { id: "git-b", kind: "git", label: "Git", pane: "b" },
        ],
        activeA: "files-a",
        activeB: "git-b",
        split: true,
      }),
    );
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    expect(screen.getByText("FILES")).toBeInTheDocument();
    expect(screen.getByText("GIT")).toBeInTheDocument();
    // 恢复出来仍是分栏：两栏都有标签，分栏按钮因此变成「关闭这一栏」。
    expect(screen.getByLabelText("关闭这一栏")).toBeInTheDocument();
  });

  // 只有一栏有标签时不接分栏：接回来是一个空着的右栏，用户还得手动并回去。
  it("存档里只有一栏的标签时不接分栏", () => {
    localStorage.setItem(
      storageKey(),
      JSON.stringify({
        cwd: "/w",
        tabs: [{ id: "files-a", kind: "files", label: "文件", pane: "a" }],
        activeA: "files-a",
        activeB: "",
        split: true,
      }),
    );
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    expect(screen.getByText("FILES")).toBeInTheDocument();
    expect(screen.queryByLabelText("关闭这一栏")).toBeNull();
    expect(screen.getByLabelText("分栏")).toBeInTheDocument();
  });
});

// 标签拖拽重排：Pointer Events（手机上没有 dragstart），鼠标越过 5px 阈值起拖，
// 触摸先长按 400ms（标签条本身是横向滚动容器，一按上就抢会毁掉横滑）。
// 落位只在松手那一刻发生；拖动中只有一条提示线。
describe("标签拖拽重排", () => {
  beforeEach(() => {
    localStorage.clear();
    useSidebarStore.setState({ openRequest: null, cwd: "/w" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
    Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true, writable: true });
    vi.useRealTimers();
  });

  /**
   * jsdom 不做布局：每条标签条都是 `0..stripWidth`，栏内每个标签 100 宽、按栏内
   * 顺序排在 idx*100 处（**按所属那一条标签条分别算**：分栏时两栏各从 0 起，
   * 否则 A 栏的标签会把 B 栏的坐标挤到右边去）。
   */
  function stubLayout(stripWidth = 600, tabWidth = 100) {
    const rect = (left: number, width: number) =>
      ({ left, right: left + width, width, top: 0, bottom: 40, height: 40, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.matches(".dsh-scroll-none")) return rect(0, stripWidth);
      const strip = this.closest?.(".dsh-scroll-none");
      const tabs = strip ? [...strip.querySelectorAll("[data-tab-id]")] : [];
      const at = tabs.indexOf(this);
      return at < 0 ? rect(0, 0) : rect(at * tabWidth, tabWidth);
    };
    return () => {
      Element.prototype.getBoundingClientRect = original;
    };
  }

  function tabOrder(): string[] {
    // 拖动中的提示线也是一颗 `<span data-tab-caret>`，按 data-tab-id 取才是标签顺序。
    return [...document.querySelectorAll("[data-tab-id]")].map((el) => el.getAttribute("data-tab-id") ?? "");
  }

  const tabEl = (name: RegExp) => screen.getByRole("button", { name }).parentElement as HTMLElement;

  it("鼠标拖动换顺序，松手才落位", () => {
    const restore = stubLayout();
    try {
      render(<RightSidebar cwd="/w" onClose={() => {}} />);
      openFiles(); // files-a
      openStart();
      openGit(); // git-a
      expect(tabOrder()).toEqual(["files-a", "git-a"]);

      const from = tabEl(/^文件$/);
      fireEvent.pointerDown(from, { pointerId: 1, button: 0, buttons: 1, clientX: 10, clientY: 20, pointerType: "mouse" });
      // 阈值之内：还只是「按下」，不画提示线、不动顺序
      fireEvent.pointerMove(from, { pointerId: 1, buttons: 1, clientX: 12, clientY: 20 });
      expect(document.querySelector("[data-tab-caret]")).toBeNull();
      expect(tabOrder()).toEqual(["files-a", "git-a"]);

      // 越过 git-a 的中线（150）：插到它后面
      fireEvent.pointerMove(from, { pointerId: 1, buttons: 1, clientX: 180, clientY: 20 });
      expect(document.querySelector("[data-tab-caret]")).not.toBeNull();
      // 拖动中顺序不变（松手才落位）
      expect(tabOrder()).toEqual(["files-a", "git-a"]);

      fireEvent.pointerUp(from, { pointerId: 1, clientX: 180, clientY: 20 });
      expect(tabOrder()).toEqual(["git-a", "files-a"]);
      expect(document.querySelector("[data-tab-caret]")).toBeNull();

      // 新顺序落盘：刷新页面接回来的还是拖过的这一份。
      const saved = JSON.parse(localStorage.getItem(storageKey()) ?? "{}") as { tabs?: { id: string }[] };
      expect(saved.tabs?.map((tab) => tab.id)).toEqual(["git-a", "files-a"]);
    } finally {
      restore();
    }
  });

  it("拖到标签条之外松手不改顺序", () => {
    const restore = stubLayout();
    try {
      render(<RightSidebar cwd="/w" onClose={() => {}} />);
      openFiles();
      openStart();
      openGit();
      const from = tabEl(/^文件$/);
      fireEvent.pointerDown(from, { pointerId: 1, button: 0, buttons: 1, clientX: 10, clientY: 20, pointerType: "mouse" });
      fireEvent.pointerMove(from, { pointerId: 1, buttons: 1, clientX: 180, clientY: 20 });
      // 拖到下面的面板上（y 远超标签行）：没有落点
      fireEvent.pointerMove(from, { pointerId: 1, buttons: 1, clientX: 180, clientY: 400 });
      expect(document.querySelector("[data-tab-caret]")).toBeNull();
      fireEvent.pointerUp(from, { pointerId: 1, clientX: 180, clientY: 400 });
      expect(tabOrder()).toEqual(["files-a", "git-a"]);
    } finally {
      restore();
    }
  });

  // 点一下切标签不能被拖拽吞掉：位移不到阈值就松手，仍是一次点击。
  it("没越过阈值的一次点击照旧切标签", () => {
    const restore = stubLayout();
    try {
      render(<RightSidebar cwd="/w" onClose={() => {}} />);
      openFiles();
      openStart();
      openGit(); // git-a 是当前标签
      const files = tabEl(/^文件$/);
      fireEvent.pointerDown(files, { pointerId: 1, button: 0, buttons: 1, clientX: 10, clientY: 20, pointerType: "mouse" });
      fireEvent.pointerUp(files, { pointerId: 1, clientX: 10, clientY: 20 });
      fireEvent.click(screen.getByRole("button", { name: /^文件$/ }));
      expect(screen.getByRole("button", { name: /^文件$/ }).getAttribute("aria-pressed")).toBe("true");
    } finally {
      restore();
    }
  });

  // 触摸：先长按 400ms 才「拿起来」。不加这一条的话，手指按在标签行上下滑会被当成拖拽，
  // 而标签条本身是横向滚动容器——标签一多就再也不动横滑了。
  it("触摸要先长按：手指先滑走就按横滑处理，不进入拖拽", () => {
    vi.useFakeTimers();
    const restore = stubLayout();
    try {
      render(<RightSidebar cwd="/w" onClose={() => {}} />);
      openFiles();
      openStart();
      openGit();
      const from = tabEl(/^文件$/);
      fireEvent.pointerDown(from, { pointerId: 2, buttons: 1, clientX: 10, clientY: 20, pointerType: "touch" });
      // 手指立刻横滑 30px：取消长按
      fireEvent.pointerMove(from, { pointerId: 2, buttons: 1, clientX: 40, clientY: 20, pointerType: "touch" });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      // 之后拖到 git-a 后面也不该有提示线（长按已经被取消）
      fireEvent.pointerMove(from, { pointerId: 2, buttons: 1, clientX: 180, clientY: 20, pointerType: "touch" });
      expect(document.querySelector("[data-tab-caret]")).toBeNull();
      fireEvent.pointerUp(from, { pointerId: 2, clientX: 180, clientY: 20 });
      expect(tabOrder()).toEqual(["files-a", "git-a"]);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it("触摸长按到点之后可以拖（带震动回执）", () => {
    vi.useFakeTimers();
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
    const restore = stubLayout();
    try {
      render(<RightSidebar cwd="/w" onClose={() => {}} />);
      openFiles();
      openStart();
      openGit();
      const from = tabEl(/^文件$/);
      fireEvent.pointerDown(from, { pointerId: 2, buttons: 1, clientX: 10, clientY: 20, pointerType: "touch" });
      act(() => {
        vi.advanceTimersByTime(450);
      });
      expect(vibrate).toHaveBeenCalled();
      fireEvent.pointerMove(from, { pointerId: 2, buttons: 1, clientX: 180, clientY: 20, pointerType: "touch" });
      expect(document.querySelector("[data-tab-caret]")).not.toBeNull();
      fireEvent.pointerUp(from, { pointerId: 2, clientX: 180, clientY: 20 });
      expect(tabOrder()).toEqual(["git-a", "files-a"]);
    } finally {
      restore();
      delete (navigator as { vibrate?: unknown }).vibrate;
      vi.useRealTimers();
    }
  });

  // 落点还是自己左右两个缝隙时不该画线：那是「松手不会有任何变化」的地方，
  // 画出来等于预告一件不会发生的事（dsh 的 hitTest 同样返回 undefined）。
  it("落点等于自己原位时不画提示线", () => {
    const restore = stubLayout();
    try {
      render(<RightSidebar cwd="/w" onClose={() => {}} />);
      openFiles();
      openStart();
      openGit();
      const from = tabEl(/^文件$/);
      fireEvent.pointerDown(from, { pointerId: 1, button: 0, buttons: 1, clientX: 90, clientY: 20, pointerType: "mouse" });
      // 拖到 40（第一个标签中线之前）→ 插槽 0，就是它自己那格
      fireEvent.pointerMove(from, { pointerId: 1, buttons: 1, clientX: 40, clientY: 20 });
      expect(document.querySelector("[data-tab-caret]")).toBeNull();
      // 再拖到 90（插槽 1，它自己右边那个缝隙）→ 还是原位
      fireEvent.pointerMove(from, { pointerId: 1, buttons: 1, clientX: 90, clientY: 20 });
      expect(document.querySelector("[data-tab-caret]")).toBeNull();
      fireEvent.pointerUp(from, { pointerId: 1, clientX: 90, clientY: 20 });
      expect(tabOrder()).toEqual(["files-a", "git-a"]);
    } finally {
      restore();
    }
  });

  // 分栏时两栏各一条标签条：落点只在被拖那一栏里算。window 上的监听只挂一次，
  // 若把挂载那一刻的 `splitActive` 钉死在里面，「先分栏、再拖」就会按「没有分栏」
  // 去算——两栏的标签被当成同一排。
  it("分栏之后拖动仍只动自己那一栏", () => {
    const restore = stubLayout(260, 100);
    try {
      render(<RightSidebar cwd="/w" onClose={() => {}} />);
      openFiles(); // A 栏
      fireEvent.click(screen.getByLabelText("分栏"));
      fireEvent.click(screen.getByRole("button", { name: /^Git/ })); // B 栏：git-b
      // 两栏各有一颗「回到开始页」：要的是 B 栏那颗（DOM 里 A 栏的在前）。
      fireEvent.click(screen.getAllByRole("button", { name: "回到开始页" })[1]);
      fireEvent.click(screen.getByRole("button", { name: /执行轨迹/ })); // B 栏再来一个：trace-b

      const from = tabEl(/^Git$/);
      fireEvent.pointerDown(from, { pointerId: 1, button: 0, buttons: 1, clientX: 10, clientY: 20, pointerType: "mouse" });
      // 拖到 B 栏第二个标签之后
      fireEvent.pointerMove(from, { pointerId: 1, buttons: 1, clientX: 180, clientY: 20 });
      fireEvent.pointerUp(from, { pointerId: 1, clientX: 180, clientY: 20 });

      // A 栏的文件标签没被卷进来：B 栏自己换了顺序，A 栏仍是 files-a
      expect(tabOrder()).toEqual(["files-a", "trace-b", "git-b"]);
    } finally {
      restore();
    }
  });

  // 拖动后浏览器还会补一次 click：那一下只该结束拖拽，不切标签。
  it("拖动松手补的那次 click 不切标签", () => {
    const restore = stubLayout();
    try {
      render(<RightSidebar cwd="/w" onClose={() => {}} />);
      openFiles();
      openStart();
      openGit(); // git-a 当前
      const from = tabEl(/^文件$/);
      fireEvent.pointerDown(from, { pointerId: 1, button: 0, buttons: 1, clientX: 10, clientY: 20, pointerType: "mouse" });
      fireEvent.pointerMove(from, { pointerId: 1, buttons: 1, clientX: 180, clientY: 20 });
      fireEvent.pointerUp(from, { pointerId: 1, clientX: 180, clientY: 20 });
      fireEvent.click(screen.getByRole("button", { name: /^文件$/ }));
      // git-a 仍是当前标签（松手补的那次 click 被吞掉）
      expect(screen.getByRole("button", { name: /^Git$/ }).getAttribute("aria-pressed")).toBe("true");
    } finally {
      restore();
    }
  });
});

describe("RightSidebar 存档在 cwd 未对齐时不被覆盖", () => {
  beforeEach(() => {
    localStorage.clear();
    useSidebarStore.setState({ openRequest: null, cwd: "/w2" });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("存档属于别的 cwd 时保留原标签，不写回空面", () => {
    saveRightTabs(rightTabsScope("/w", "sess-1"), {
      cwd: "/w",
      tabs: [{ id: "git-a", kind: "git", label: "Git", pane: "a" }],
      activeA: "git-a",
      activeB: "",
      split: false,
    });
    const r = render(<RightSidebar cwd="/w2" onClose={() => {}} />);
    const saved = JSON.parse(localStorage.getItem(storageKey("sess-1", "/w")) ?? "{}");
    expect(saved.cwd).toBe("/w");
    expect(saved.tabs).toHaveLength(1);
    r.unmount();
  });
});

describe("右侧栏引用文本后按视口/全屏状态收起", () => {
  const setWidth = (width: number) =>
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });

  it("移动端抽屉（非停靠）引用后收起侧栏", () => {
    setWidth(390);
    const { onClose } = setup();
    openFiles();
    act(() => captured.filesQuoted?.());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("桌面停靠态引用后不收起", () => {
    setWidth(1400);
    const { onClose } = setup();
    openFiles();
    act(() => captured.filesQuoted?.());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("桌面全屏态引用后收起", () => {
    setWidth(1400);
    localStorage.setItem("ccweb-right-fullscreen", "1");
    const { onClose } = setup();
    openFiles();
    act(() => captured.filesQuoted?.());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("文件标签面板同样在移动端引用后收起", () => {
    setWidth(390);
    useSidebarStore.setState({ openRequest: { path: "a.ts", seq: 1 } });
    const { onClose } = setup();
    act(() => captured.fileTabQuoted?.());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("RightSidebar 时间线入口", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      activeId: "sess-1",
      subagentView: null,
      settings: { timeline_enabled: true, timeline_active: true } as never,
    });
  });

  it("开启时间线时开始页出现入口并打开面板", () => {
    setup();
    fireEvent.click(screen.getByText("时间线").closest("button")!);
    expect(screen.getByText("TIMELINE PANEL")).toBeInTheDocument();
  });

  it("关闭时间线时开始页不显示入口", () => {
    useAppStore.setState({ settings: { timeline_enabled: false, timeline_active: false } as never });
    setup();
    expect(screen.queryByText("时间线")).toBeNull();
  });

  it("工具卡片 / 进度条请求打开时间线标签", async () => {
    setup();
    act(() => useSidebarStore.getState().requestOpenTimeline());
    await waitFor(() => expect(screen.getByText("TIMELINE PANEL")).toBeInTheDocument());
  });

  it("关闭开关后把已保存的时间线标签也移除", async () => {
    saveRightTabs(rightTabsScope("/w", "sess-1"), {
      cwd: "/w",
      tabs: [{ id: "timeline-a", kind: "timeline", label: "时间线", pane: "a" }],
      activeA: "timeline-a",
      activeB: "",
      split: false,
    });
    useAppStore.setState({ settings: { timeline_enabled: false, timeline_active: false } as never });
    setup();
    await waitFor(() => expect(screen.queryByText("TIMELINE PANEL")).toBeNull());
    expect(screen.queryByText("时间线")).toBeNull();
  });

  it("关闭开关后切到另一条对话也不会恢复出时间线标签", async () => {
    saveRightTabs(rightTabsScope("/w", "sess-2"), {
      cwd: "/w",
      tabs: [{ id: "timeline-a", kind: "timeline", label: "时间线", pane: "a" }],
      activeA: "timeline-a",
      activeB: "",
      split: false,
    });
    useAppStore.setState({ settings: { timeline_enabled: false, timeline_active: false } as never });
    setup();
    act(() => useAppStore.setState({ activeId: "sess-2" }));
    await waitFor(() => expect(screen.queryByText("TIMELINE PANEL")).toBeNull());
    expect(screen.queryByRole("button", { name: "关闭 时间线" })).toBeNull();
  });
});

describe("RightSidebar 自动打开 Agent 终端", () => {
  beforeEach(() => {
    useSidebarStore.setState({ openRequest: null, cwd: "/w", openTerminalRequests: [] });
    useAppStore.setState({ subagentView: null, activeId: "sess-1" });
  });

  it("terminal.open 事件在当前对话右侧栏开绑定 terminalId 的标签页", async () => {
    act(() => {
      useAppStore.getState().applyEvent("sess-1", {
        kind: "terminal.open",
        sid: "sess-1",
        data: { id: "t-agent-1", title: "dev server" },
      });
    });
    render(<RightSidebar cwd="/w" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^dev server$/ })).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText("TERM")).toBeInTheDocument());
    expect(useSidebarStore.getState().openTerminalRequests).toHaveLength(0);
    const saved = localStorage.getItem(`ccweb-right-tabs:${rightTabsScope("/w", "sess-1")}`) ?? "";
    expect(saved).toContain("t-agent-1");
  });
});
