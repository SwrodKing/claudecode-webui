import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { GitPanel, commitBody } from "./GitPanel";
import { ApiError } from "../../lib/runtime";
import { useSidebarStore } from "../../store/useSidebarStore";
import { notifyGitChanged } from "../../store/gitWatch";

const { apiFetch } = vi.hoisted(() => {
  // 状态里放一个未暂存文件、一个已暂存文件与一个未跟踪文件，diff 一律回同一段补丁。
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-const a = 1;",
    "+const a = 2;",
  ].join("\n");
  const commitDiff = [
    "diff --git a/src/one.ts b/src/one.ts",
    "--- a/src/one.ts",
    "+++ b/src/one.ts",
    "@@ -1 +1 @@",
    "-old one",
    "+new one",
    "diff --git a/src/two.ts b/src/two.ts",
    "--- a/src/two.ts",
    "+++ b/src/two.ts",
    "@@ -1 +1 @@",
    "-old two",
    "+new two",
    "diff --git a/src/one.test.ts b/src/one.test.ts",
    "--- a/src/one.test.ts",
    "+++ b/src/one.test.ts",
    "@@ -1 +1 @@",
    "-old test",
    "+new test",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");
  const entries = [
    { path: "src/a.ts", xy: " M", unstaged: { additions: 1, deletions: 1 } },
    { path: "src/b.ts", xy: "M ", staged: { additions: 2, deletions: 0 } },
    { path: "src/new.ts", xy: "??" },
  ];
  return {
    apiFetch: vi.fn(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) {
        return { is_repo: true, branch: "master", entries };
      }
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      if (url.pathname.endsWith("/api/git/diff")) return { diff };
      if (url.pathname.endsWith("/api/git/file")) return { content: "const a = 2;\n" };
      if (url.pathname.endsWith("/api/git/log")) {
        return {
          entries: [
            {
              hash: "abc1234",
              hash_full: "abc1234def5678",
              parents: ["ppp0000"],
              subject: "标题行",
              author: "ccweb dev",
              date: "2026-11-19T16:08:57+08:00",
              refs: "",
            },
          ],
        };
      }
      if (url.pathname.endsWith("/api/git/show")) {
        return {
          hash: "abc1234",
          hash_full: "abc1234def5678",
          parents: ["ppp0000"],
          subject: "标题行",
          author: "ccweb dev",
          author_email: "dev@example.com",
          date: "2026-11-19T16:08:57+08:00",
          refs: "",
          message: "标题行\n\n这是提交正文。",
          diff: commitDiff,
        };
      }
      return {};
    }),
  };
});

vi.mock("../../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runtime")>();
  return { ...actual, apiFetch };
});

const CWD = "/vol1/1000/demo";

function seed() {
  // Git 状态现在由每个面板自己的 useGitRepo 拉（分栏后两栏可以各看一个仓库），
  // 这里只放共享的工作区与仓库列表。
  useSidebarStore.setState({ cwd: CWD, repos: [], cwdRepo: "" });
}

beforeEach(() => {
  seed();
  apiFetch.mockClear();
});

// 详情（diff / 提交详情）与列表是互斥渲染的两棵子树：一点开某条，列表整块卸载，
// `scrollTop` 跟着节点一起没掉；返回时是新节点、从 0 开始。于是「滚到第 30 条提交看
// 一眼再回来」会回到顶部，用户得重新找回去。变更页同理（翻到下面点一个文件）。
describe("打开详情再返回时记住列表位置", () => {
  it("历史页：看一条提交再返回，停在原来那一行", async () => {
    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(screen.getByRole("button", { name: /历史/ }));
    const row = await screen.findByRole("button", { name: "abc1234 标题行" });
    const before = row.closest("div.dsh-scroll") as HTMLElement;
    before.scrollTop = 420;

    fireEvent.click(row);
    // 进了提交详情：列表整块已经不在了。
    await screen.findByRole("button", { name: "提交详情" });
    fireEvent.click(screen.getByLabelText("返回"));

    const after = (await screen.findByRole("button", { name: "abc1234 标题行" })).closest("div.dsh-scroll") as HTMLElement;
    expect(after).not.toBe(before);
    expect(after.scrollTop).toBe(420);
  });

  it("变更页：看一处改动再返回，停在原来的位置", async () => {
    render(<GitPanel cwd={CWD} active />);
    const row = await screen.findByTitle("src/a.ts");
    const before = row.closest("div.dsh-scroll") as HTMLElement;
    before.scrollTop = 260;

    fireEvent.click(row);
    await screen.findByText("const a = 2;");
    fireEvent.click(screen.getByLabelText("返回"));

    const after = (await screen.findByTitle("src/a.ts")).closest("div.dsh-scroll") as HTMLElement;
    expect(after.scrollTop).toBe(260);
  });

  it("换页签从列表顶部开始：不复用另一页的位置", async () => {
    render(<GitPanel cwd={CWD} active />);
    // 列表是**同一个滚动容器**（点页签不换节点），只清「恢复」意图不够——
    // 位置会原样留在 DOM 上，变更页滚到 500、切到历史，新的一屏也从 500 开始
    // （列表短的时候直接是空的，看起来像「历史没加载出来」）。
    const row = await screen.findByTitle("src/a.ts");
    (row.closest("div.dsh-scroll") as HTMLElement).scrollTop = 500;

    fireEvent.click(screen.getByRole("button", { name: /历史/ }));
    const list = (await screen.findByRole("button", { name: "abc1234 标题行" })).closest("div.dsh-scroll") as HTMLElement;
    expect(list.scrollTop).toBe(0);
  });

  it("在详情里换页签，不把上一页的位置搬过来", async () => {
    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(screen.getByRole("button", { name: /历史/ }));
    const row = await screen.findByRole("button", { name: "abc1234 标题行" });
    (row.closest("div.dsh-scroll") as HTMLElement).scrollTop = 420;
    fireEvent.click(row);
    await screen.findByRole("button", { name: "提交详情" });

    // 页头在详情里也还在：这里点「变更」不是「返回历史」，不该恢复历史那一屏的位置。
    fireEvent.click(screen.getByRole("button", { name: /变更/ }));
    const list = (await screen.findByTitle("src/a.ts")).closest("div.dsh-scroll") as HTMLElement;
    expect(list.scrollTop).toBe(0);
  });
});

describe("移动端底部安全区", () => {
  // 手机上右侧栏是全屏抽屉：面板底边就是屏幕底边，最下面压着分支胶囊那一行，
  // 不留安全区会被 Home Indicator 横在上面。留白走 `--ccweb-safe-bottom`
  // （平板以上由 `RightSidebar` 清零），所以这里钉的是变量而不是 `env()`。
  it("整列留出安全区，覆盖变更 / 历史 / diff / 提交详情四条渲染路径", async () => {
    render(<GitPanel cwd={CWD} active />);
    const root = (await screen.findByLabelText("暂存 src/a.ts")).closest("div.flex.h-full.min-h-0.flex-col") as HTMLElement;
    expect(root).toBeTruthy();
    expect(root.className).toContain("pb-[calc(var(--ccweb-safe-bottom)+8px)]");

    // 专注 diff 时仍是这一个根节点（留白在列上，不在列表分支里）。
    fireEvent.click(screen.getByTitle("src/a.ts"));
    await screen.findByText("const a = 2;");
    expect(screen.getByLabelText(/自动换行/).closest("div.flex.h-full.min-h-0.flex-col")).toBe(root);
  });
});

describe("触屏尺寸", () => {
  // 手机 / 平板上整个右侧栏大一档：变更行 24px、行尾三颗键 22px，手指点不中。
  // 判据是 `pointer-coarse` 而不是宽度断点（桌面把窗口拖窄时鼠标照样点得准）。
  it("变更行、暂存键与页头都带放大规则", async () => {
    render(<GitPanel cwd={CWD} active />);
    const stage = await screen.findByLabelText("暂存 src/a.ts");
    expect(stage.className).toContain("pointer-coarse:p-1.5");
    // 行按钮（文件路径那颗）与「全部暂存」在分组头里。
    const fileRow = screen.getByTitle("src/a.ts");
    expect(fileRow.className).toContain("pointer-coarse:py-2");
    expect(screen.getByLabelText("全部暂存").className).toContain("pointer-coarse:p-1.5");
    // 页头 42 → 48，里面的下拉 / 拉取 / 刷新一起长。
    expect(screen.getByLabelText("拉取").className).toContain("pointer-coarse:p-2");
  });

  // 底栏是手机上切分支的唯一入口：11.5px 字号 + 4px 内边距，点不准也看不清。
  // 右侧那两个数字同理——它们与分支胶囊同一条基线，只放大一半会看着一高一低。
  it("底栏的分支胶囊与 ↑N ↓M 在触屏上一起放大", async () => {
    // 这个用例要一个「有上游」的状态（否则两个数字根本不渲染），用完必须把默认实现
    // 装回去：`beforeEach` 只 clear 调用记录、不动实现，漏掉恢复会让后面所有依赖
    // 默认响应（diff / show / log）的用例一起失败。
    const base = apiFetch.getMockImplementation();
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) {
        return { is_repo: true, branch: "master", upstream: "origin/master", ahead: 1, behind: 2, entries: [] };
      }
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      return { entries: [] };
    });
    try {
      render(<GitPanel cwd={CWD} active />);

      const select = await screen.findByLabelText("切换分支");
      expect(select.className).toContain("pointer-coarse:text-[13px]");
      expect(select.className).toContain("pointer-coarse:py-1.5");

      const counter = screen.getByTitle("相对 origin/master");
      expect(counter.className).toContain("pointer-coarse:text-[11.5px]");
      // 那一行自己也要长高，否则放大后的胶囊会被上下内边距裁住。
      expect(counter.closest("div.shrink-0")?.className).toContain("pointer-coarse:py-2");
    } finally {
      if (base) apiFetch.mockImplementation(base);
    }
  });
});

describe("GitPanel 差异预览", () => {
  it("只预览，不摆任何暂存/取消暂存按钮（已暂存的文件也一样）", async () => {
    render(<GitPanel cwd={CWD} active />);

    // 暂存的入口在变更列表的行内操作上，预览里不重复一遍。
    expect(await screen.findByLabelText("暂存 src/a.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("src/a.ts"));
    await screen.findByText("const a = 2;");
    expect(screen.queryByRole("button", { name: /暂存/ })).toBeNull();

    // 已暂存的文件：预览顶上同样不该冒出一颗「取消暂存」。
    fireEvent.click(screen.getByLabelText("返回"));
    fireEvent.click(await screen.findByTitle("src/b.ts"));
    await screen.findByText("const a = 2;");
    expect(screen.getByRole("button", { name: "关闭自动换行" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /暂存/ })).toBeNull();
  });

  it("未跟踪文件也不摆「暂存」按钮", async () => {
    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(await screen.findByTitle("src/new.ts"));

    await waitFor(() => expect(screen.getByLabelText(/自动换行/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /暂存/ })).toBeNull();
  });

  it("差异默认自动换行，右上角的按钮可以关掉", async () => {
    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(await screen.findByTitle("src/a.ts"));

    // 默认折行：代码行不再 `whitespace-pre`，容器也不按最长行撑开。
    await screen.findByText("const a = 2;");
    const toggle = screen.getByRole("button", { name: "关闭自动换行" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("const a = 2;")).toHaveClass("whitespace-pre-wrap");

    fireEvent.click(toggle);
    const next = screen.getByRole("button", { name: "开启自动换行" });
    expect(next).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("const a = 2;")).toHaveClass("whitespace-pre");
    expect(screen.getByText("const a = 2;")).not.toHaveClass("whitespace-pre-wrap");
  });
});

describe("提交详情与差异分页", () => {
  const openCommit = async () => {
    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(screen.getByRole("button", { name: /历史/ }));
    fireEvent.click(await screen.findByRole("button", { name: "abc1234 标题行" }));
    await screen.findByText("标题行");
  };

  it("默认落在「提交详情」，显示作者、完整 hash、父提交与正文", async () => {
    await openCommit();

    expect(screen.getByRole("button", { name: "提交详情" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("ccweb dev")).toBeInTheDocument();
    expect(screen.getByText("abc1234def5678")).toBeInTheDocument();
    expect(screen.getByTitle("ppp0000")).toBeInTheDocument();
    // 正文只显示标题之外的部分：`%B` 的首行与 subject 重复，屏幕上「标题行」只出现一次。
    expect(screen.getByText("这是提交正文。")).toBeInTheDocument();
    expect(screen.getAllByText("标题行")).toHaveLength(1);
    // 详情页不该直接铺补丁。
    expect(screen.queryByText("new one")).toBeNull();
  });

  it("正文里重复的标题行不再渲染第二遍", () => {
    expect(commitBody("标题\n\n正文\n", "标题")).toBe("正文");
    // 首行与 subject 不一致（git 折过行）时整份都显示，不静默丢一行。
    expect(commitBody("标题\n正文", "标题 换行了")).toBe("标题\n正文");
  });

  it("切到「差异」按文件分组，可逐个收起", async () => {
    await openCommit();
    fireEvent.click(screen.getByRole("button", { name: /差异/ }));

    // 两个源码文件默认展开。
    const one = screen.getByRole("button", { name: /src\/one\.ts/ });
    expect(one).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("new one")).toBeInTheDocument();
    expect(screen.getByText("new two")).toBeInTheDocument();
    // 二进制文件没有可展开的行，但仍在列表里。
    expect(screen.getByRole("button", { name: /logo\.png/ })).toBeInTheDocument();

    fireEvent.click(one);
    expect(one).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("new one")).toBeNull();
    // 收起一个不影响另一个。
    expect(screen.getByText("new two")).toBeInTheDocument();
  });

  it("测试文件默认折叠，源码文件默认展开", async () => {
    await openCommit();
    fireEvent.click(screen.getByRole("button", { name: /差异/ }));

    // 首屏展开一两屏代码就够了：测试文件按「不影响改动本身」默认收起，
    // 但它在列表里、带增删行数，点一下就能看。
    const test = screen.getByRole("button", { name: /src\/one\.test\.ts/ });
    expect(test).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("new test")).toBeNull();
    expect(screen.getByRole("button", { name: /src\/one\.ts/ })).toHaveAttribute("aria-expanded", "true");
  });
});

// 空仓库（一次提交都没有）：历史面板只能请求一次。
//
// 原来的守卫是 `log.length === 0 && !logLoading`，而空仓库请求回来也是空数组——
// 这个 effect 依赖自己写回的结果，于是永远满足条件，`/api/git/log` 被无限重复请求，
// 面板在空仓库上一直空转。
describe("GitPanel 空仓库的历史", () => {
  it("只请求一次 /api/git/log，并显示空状态", async () => {
    let logCalls = 0;
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      if (url.pathname.endsWith("/api/git/log")) {
        logCalls += 1;
        return { entries: [] };
      }
      return {};
    });

    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(await screen.findByRole("button", { name: /历史/ }));

    // 给「重复请求」足够的时间暴露出来（若循环存在，这几百毫秒里会请求很多次）。
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(logCalls).toBe(1);
    expect(await screen.findByText("还没有提交。")).toBeInTheDocument();
  });
});

// `busy` 是「有任何 Git 动作在跑」的全局开关：拉取、暂存、切分支都会置真。
// 拿它当提交按钮的文案依据时，点一下右上角那颗同步图标，提交按钮就自己变成
// 「提交中…」——用户根本没提交任何东西。文案只认 `committing`。
describe("GitPanel 拉取不影响提交按钮的文案", () => {
  it("拉取进行中，提交按钮仍然写着「提交」", async () => {
    let releasePull: (() => void) | null = null;
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) {
        return { is_repo: true, branch: "master", upstream: "origin/master", entries: [] };
      }
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      if (url.pathname.endsWith("/api/git/log")) return { entries: [] };
      if (url.pathname.endsWith("/api/git/pull")) {
        return new Promise((resolve) => {
          releasePull = () => resolve({ ok: true });
        });
      }
      return {};
    });
    render(<GitPanel cwd={CWD} active />);
    const commitButton = await screen.findByRole("button", { name: "提交" });
    fireEvent.click(screen.getByLabelText("拉取"));

    await waitFor(() => expect(releasePull).not.toBeNull());
    expect(commitButton).toHaveTextContent("提交");
    expect(commitButton).not.toHaveTextContent("提交中…");

    releasePull!();
    await waitFor(() => expect(commitButton).toHaveTextContent("提交"));
  });
});

// 工作区里并排放着多个仓库、或者某个仓库内部又嵌了独立仓库时，chip 是唯一能
// 切过去的入口：重名仓库只显示名字会分不清点的是哪一个，嵌套仓库也要看得出层级。
describe("GitPanel 多仓库 chip", () => {
  it("嵌套仓库带层级标记，重名仓库显示相对路径", async () => {
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      if (url.pathname.endsWith("/api/git/log")) return { entries: [] };
      return {};
    });
    useSidebarStore.setState({
      repos: [
        { path: "", name: "work", root: "/w" },
        { path: "a/service", name: "service", root: "/w/a/service", nested: true },
        { path: "b/service", name: "service", root: "/w/b/service", nested: true },
        { path: "beta", name: "beta", root: "/w/beta" },
      ],
      cwdRepo: "",
    });

    render(<GitPanel cwd={CWD} active />);
    // 名字唯一的仓库照旧只显示名字。
    expect(await screen.findByTitle("beta")).toHaveTextContent("beta");
    // 重名的两个改显示相对路径，并标出嵌套层级。
    expect(screen.getByTitle("a/service（嵌套仓库）")).toHaveTextContent("a/service");
    expect(screen.getByTitle("b/service（嵌套仓库）")).toHaveTextContent("b/service");
    expect(screen.getByTitle("工作区根")).toHaveTextContent("work");

    // 点 chip 切仓库：后续状态请求按那个仓库的绝对路径走。
    fireEvent.click(screen.getByTitle("a/service（嵌套仓库）"));
    await waitFor(() => {
      const paths = apiFetch.mock.calls.map((c) => String(c[0]));
      expect(paths.some((p) => p.includes("/api/git/status") && p.includes(encodeURIComponent("/w/a/service")))).toBe(true);
    });
  });
});

describe("GitPanel 分栏后各看各的仓库", () => {
  it("两个面板选中不同仓库，互不跟随", async () => {
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      if (url.pathname.endsWith("/api/git/log")) return { entries: [] };
      return {};
    });
    useSidebarStore.setState({
      cwd: "/w",
      cwdRepo: "",
      repos: [
        { path: "", name: "work", root: "/w" },
        { path: "a", name: "a", root: "/w/a" },
        { path: "b", name: "b", root: "/w/b" },
      ],
    });

    const { container } = render(
      <>
        <GitPanel cwd="/w" active />
        <GitPanel cwd="/w" active />
      </>,
    );
    const roots = Array.from(container.querySelectorAll("div.flex.h-full.min-h-0.flex-col")) as HTMLElement[];
    expect(roots).toHaveLength(2);
    const left = within(roots[0]!);
    const right = within(roots[1]!);

    // 两个面板初始都落在工作区根仓库上。
    await waitFor(() => expect(left.getByTitle("工作区根")).toHaveAttribute("aria-pressed", "true"));
    await waitFor(() => expect(right.getByTitle("工作区根")).toHaveAttribute("aria-pressed", "true"));

    // 只在左边切到 a：左边请求 /w/a，右边仍然是工作区根。
    fireEvent.click(left.getByTitle("a"));
    await waitFor(() => {
      const paths = apiFetch.mock.calls.map(([path]) => String(path));
      expect(paths.some((p) => p.includes("/api/git/status") && p.includes(encodeURIComponent("/w/a")))).toBe(true);
    });
    expect(left.getByTitle("a")).toHaveAttribute("aria-pressed", "true");
    expect(right.getByTitle("工作区根")).toHaveAttribute("aria-pressed", "true");
    expect(right.getByTitle("a")).toHaveAttribute("aria-pressed", "false");
  });
});

describe("Git 故障的提示", () => {
  // git 的 stderr 是给在终端里跑它的人看的：英文、带完整路径。原样摆进面板时
  // 用户要先翻译一遍，而像 dubious ownership 这种恰好是可操作的。
  const failStatus = (body: Record<string, unknown>) => {
    apiFetch.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) {
        throw new ApiError(400, String(body.error ?? ""), body);
      }
      if (url.pathname.endsWith("/api/git/log")) return { entries: [] };
      return {};
    });
  };

  it("dubious ownership 给一句人话 + 可复制的命令，原文收进折叠", async () => {
    failStatus({
      error: "fatal: detected dubious ownership in repository at '/vol1/1000/workspace/buildbot'",
      issue: {
        kind: "dubious",
        path: "/vol1/1000/workspace/buildbot",
        detail: "fatal: detected dubious ownership in repository at '/vol1/1000/workspace/buildbot'",
      },
    });
    render(<GitPanel cwd={CWD} active />);

    // 人话在，英文原文不在第一眼（要展开才看）。
    expect(await screen.findByText(/属于另一个系统用户/)).toBeInTheDocument();
    expect(screen.queryByText(/detected dubious ownership/)).toBeNull();

    // 说了「怎么办」就得让用户能直接做：命令原样给出，带引号的路径也照抄。
    expect(screen.getByText("git config --global --add safe.directory /vol1/1000/workspace/buildbot")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Git 原始输出" }));
    expect(screen.getByText(/detected dubious ownership/)).toBeInTheDocument();
  });

  // 认不出种类时只能给原文：糊成一句「操作失败」等于把真正的原因吞掉。
  it("认不出的错误照旧显示原文，且不给折叠按钮", async () => {
    failStatus({ error: "fatal: something we never saw before" });
    render(<GitPanel cwd={CWD} active />);

    expect(await screen.findByText("fatal: something we never saw before")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Git 原始输出" })).toBeNull();
  });

  // 空态已经整块写着「不是 Git 仓库」，再顶一条 `fatal: not a git repository …`
  // 的红条是同一件事说两遍，而且第二遍是英文（用户截图里的那条）。
  it("历史页在非仓库目录上不重复报「不是 Git 仓库」", async () => {
    apiFetch.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://localhost");
      const notRepo = {
        error: "fatal: not a git repository (or any of the parent directories): .git",
        issue: { kind: "not_repo" },
      };
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: false, entries: [] };
      if (url.pathname.endsWith("/api/git/log")) throw new ApiError(400, notRepo.error, notRepo);
      return {};
    });
    render(<GitPanel cwd={CWD} active />);

    expect(await screen.findByText("不是 Git 仓库")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "历史" }));
    // 切到历史之后仍然只有空态那一句，没有多出来的红条。
    await waitFor(() => {
      expect(apiFetch.mock.calls.some(([p]) => String(p).includes("/api/git/log"))).toBe(true);
    });
    expect(screen.queryByText(/fatal: not a git repository/)).toBeNull();
  });
});

// 历史页的三件事：提交图泳道（含 ref 胶囊）、翻页（含去重）、「查看分支」过滤。
const logEntry = (n: number, extra: Partial<Record<string, unknown>> = {}) => ({
  hash: `c${n}`,
  hash_full: `c${n}full`,
  parents: n > 1 ? [`c${n - 1}full`] : [],
  subject: `提交 ${n}`,
  author: "dev",
  date: "2026-12-06 03:14:00 +0800",
  refs: "",
  ...extra,
});

const BRANCHES = {
  current: "master",
  names: ["master", "feature"],
  refs: [
    { ref: "refs/heads/master", name: "master" },
    { ref: "refs/heads/feature", name: "feature" },
    { ref: "refs/remotes/origin/master", name: "origin/master", remote: true },
  ],
};

describe("GitPanel 提交图", () => {
  it("历史行画出泳道与圆点，ref 按本地/远程/标签分档", async () => {
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return BRANCHES;
      if (url.pathname.endsWith("/api/git/log")) {
        return {
          entries: [
            logEntry(3, { parents: ["c2full", "sidefull"], refs: "HEAD -> master, origin/master, tag: v1" }),
            logEntry(2),
            logEntry(1),
          ],
        };
      }
      return {};
    });

    const { container } = render(<GitPanel cwd={CWD} active />);
    fireEvent.click(await screen.findByRole("button", { name: /历史/ }));
    const mergeRow = await screen.findByRole("button", { name: "c3 提交 3" });

    // 三个提交行各一个圆点；合并那行至少画出一条线（第一父是同道直落）。
    for (const n of [3, 2, 1]) {
      const row = screen.getByRole("button", { name: `c${n} 提交 ${n}` });
      expect(row.querySelectorAll("circle")).toHaveLength(1);
    }
    expect(mergeRow.querySelectorAll("path").length).toBeGreaterThan(0);
    expect(container.querySelectorAll("svg path").length).toBeGreaterThan(0);
    // 三颗胶囊要完整显示、名字不截断，且不与标题挤在同一行（标题下移一行）。
    // 行高由内容决定（jsdom 没有布局，量不到真实高度），这里断言结构：
    // 胶囊们在一个独立于标题的容器里。
    const pillRow = within(mergeRow).getByText("master").parentElement!.parentElement!;
    expect(pillRow.contains(within(mergeRow).getByText("提交 3"))).toBe(false);
    for (const name of ["master", "origin/master", "v1"]) {
      expect(within(pillRow).getByText(name)).toBeInTheDocument();
    }
    // 名字不许被压短：胶囊本身不可收（`shrink-0`），也不再有自己的宽度上限
    // （`max-w-full` 只是「不超出整行」这条兜底，不是 7.5rem 那种永久上限）。
    const badge = within(mergeRow).getByText("origin/master").parentElement!;
    expect(badge.className).toContain("shrink-0");
    expect(badge.className).not.toContain("max-w-[7.5rem]");
    // 一律主题色，不再按本地 / 远程 / 标签分档。
    expect(badge.className).toContain("text-brand");
    // HEAD 折进当前分支，不单独成一颗胶囊。
    expect(screen.queryByText("HEAD")).toBeNull();
  });

  // 曾用 `HISTORY_MAX_PILLS = 4` 封顶、其余收成 `+N`；实测 5 颗以上仍会被平均压成
  // `v…` / `release…`。现在一颗都不省：全摆出来，放不下就折行（行高自己长）。
  it("ref 再多也一颗不折叠：全摆出来、不含 +N", async () => {
    const refs = "HEAD -> master, origin/master, origin/HEAD, v1.0, v2.0, release/2026-12-08";
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return BRANCHES;
      if (url.pathname.endsWith("/api/git/log")) return { entries: [logEntry(3, { refs })] };
      return {};
    });

    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(await screen.findByRole("button", { name: /历史/ }));
    const row = await screen.findByRole("button", { name: "c3 提交 3" });

    for (const name of ["master", "origin/master", "origin/HEAD", "v1.0", "v2.0", "release/2026-12-08"]) {
      expect(within(row).getByText(name)).toBeInTheDocument();
    }
    // `+N` 折叠已经删掉：行里不该再出现这种计数胶囊。
    expect(within(row).queryByText(/^\+\d+$/)).toBeNull();
  });

  it("悬停一行弹预览卡：完整分支名、作者、精确时间与完整 hash", async () => {
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return BRANCHES;
      if (url.pathname.endsWith("/api/git/log")) {
        return { entries: [logEntry(3, { refs: "HEAD -> master, origin/master" })] };
      }
      return {};
    });

    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(await screen.findByRole("button", { name: /历史/ }));
    const row = await screen.findByRole("button", { name: "c3 提交 3" });

    // 触屏没有 hover：手指点一下之后没有「离开」事件，弹出来就再也收不掉，一律不弹。
    fireEvent.pointerEnter(row, { pointerType: "touch" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerEnter(row, { pointerType: "mouse" });

    // 220ms 之后才弹（划过列表时不该一路闪卡片）。
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("提交 3");
    expect(tip).toHaveTextContent("c3full");
    // 行上的原生 `title` 已撤掉（它弹在鼠标正下方、会盖住下一条提交）。
    expect(row).not.toHaveAttribute("title");

    fireEvent.pointerLeave(row);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("滚到底之前的「加载更多」追加下一页，并按 hash 去重", async () => {
    const logQueries: string[] = [];
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return BRANCHES;
      if (url.pathname.endsWith("/api/git/log")) {
        logQueries.push(url.search);
        const skip = Number(url.searchParams.get("skip") ?? "0");
        // 第二页故意把上一页的最后一条再来一次：翻页期间新落提交时 skip 会往前错一格。
        return skip === 0
          ? { entries: [logEntry(3), logEntry(2)], has_more: true }
          : { entries: [logEntry(2), logEntry(1)], has_more: false };
      }
      return {};
    });

    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(await screen.findByRole("button", { name: /历史/ }));
    await screen.findByText("提交 3");

    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    await screen.findByText("提交 1");

    // 重复的那条只留一份，且不会把同一段再画一行。
    expect(screen.getAllByText("提交 2")).toHaveLength(1);
    // 到底了就不再摆按钮。
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
    expect(logQueries.some((q) => q.includes("skip=2"))).toBe(true);
  });

  it("「查看分支」只换视图，不发 checkout", async () => {
    const logQueries: string[] = [];
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return BRANCHES;
      if (url.pathname.endsWith("/api/git/log")) {
        logQueries.push(url.search);
        const branch = url.searchParams.get("branch");
        if (branch === "refs/heads/feature") {
          return { entries: [logEntry(9, { subject: "feature 的提交" })] };
        }
        return { entries: [logEntry(3), logEntry(2)] };
      }
      return { ok: true };
    });

    render(<GitPanel cwd={CWD} active />);
    fireEvent.click(await screen.findByRole("button", { name: /历史/ }));
    await screen.findByText("提交 3");

    fireEvent.click(screen.getByRole("button", { name: "查看分支历史" }));
    fireEvent.click(screen.getByRole("option", { name: "feature" }));

    await screen.findByText("feature 的提交");
    expect(screen.queryByText("提交 3")).toBeNull();
    expect(logQueries.some((q) => q.includes("branch=refs%2Fheads%2Ffeature"))).toBe(true);
    // 看历史不是切分支：一次 checkout 请求都不该有。
    expect(apiFetch.mock.calls.some(([p]) => String(p).includes("/api/git/checkout"))).toBe(false);
  });
});

// 右下角的 ↑N ↓M。
//
// `branch.ab` 比的是**本地保存的**上游引用，只在 fetch / pull 时更新。所以光渲染
// 两个数字不够——刷新按钮必须真的 fetch 一次，否则别人往远端推了东西，behind 永远
// 显示 0（这正是改动前的现象：↓ 根本不会出现）。
describe("GitPanel 与上游的差距", () => {
  const statusWith = (ahead: number, behind: number, extra: Record<string, unknown> = {}) => {
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) {
        return { is_repo: true, branch: "master", upstream: "origin/master", ahead, behind, entries: [], ...extra };
      }
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      if (url.pathname.endsWith("/api/git/log")) return { entries: [] };
      return { ok: true };
    });
  };

  it("有上游时两个数都显示，为 0 的一侧也显示", async () => {
    statusWith(2, 3);
    render(<GitPanel cwd={CWD} active />);
    const counter = await screen.findByTitle("相对 origin/master");
    expect(counter).toHaveTextContent("↑2");
    expect(counter).toHaveTextContent("↓3");
  });

  it("与远端齐平时是 ↑0 ↓0，而不是整块消失", async () => {
    statusWith(0, 0);
    render(<GitPanel cwd={CWD} active />);
    const counter = await screen.findByTitle("相对 origin/master");
    // 0 也要显示：它说明「fetch 过了、确实没落后」，与「根本没有远端」不是一回事。
    expect(counter).toHaveTextContent("↑0");
    expect(counter).toHaveTextContent("↓0");
  });

  it("没有上游时不摆 ↑0 ↓0（那会让人以为与远端齐平）", async () => {
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      return { entries: [] };
    });
    render(<GitPanel cwd={CWD} active />);
    await screen.findByRole("button", { name: /变更/ });
    await waitFor(() => expect(apiFetch.mock.calls.some(([p]) => String(p).includes("/api/git/status"))).toBe(true));
    expect(screen.queryByText(/↑0/)).toBeNull();
  });

  it("点刷新先 fetch 再重读状态（顺序不能反）", async () => {
    statusWith(0, 2);
    const order: string[] = [];
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/fetch")) {
        order.push("fetch");
        return { ok: true };
      }
      if (url.pathname.endsWith("/api/git/status")) {
        order.push("status");
        return { is_repo: true, branch: "master", upstream: "origin/master", ahead: 0, behind: 2, entries: [] };
      }
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      if (url.pathname.endsWith("/api/git/log")) return { entries: [] };
      return { ok: true };
    });

    render(<GitPanel cwd={CWD} active />);
    await screen.findByTitle("相对 origin/master");
    order.length = 0;

    fireEvent.click(screen.getByLabelText("刷新 Git 状态"));
    await waitFor(() => expect(order).toEqual(["fetch", "status"]));
  });

  it("fetch 失败时状态照样重读，并把原因摆进错误条", async () => {
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/fetch")) {
        throw new ApiError(400, "fatal: unable to access 'https://example.com/x.git'", null);
      }
      if (url.pathname.endsWith("/api/git/status")) {
        return { is_repo: true, branch: "master", upstream: "origin/master", ahead: 0, behind: 2, entries: [] };
      }
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      if (url.pathname.endsWith("/api/git/log")) return { entries: [] };
      return { ok: true };
    });

    render(<GitPanel cwd={CWD} active />);
    await screen.findByTitle("相对 origin/master");
    const before = apiFetch.mock.calls.filter(([p]) => String(p).includes("/api/git/status")).length;

    fireEvent.click(screen.getByLabelText("刷新 Git 状态"));
    // 网络失败不该让面板停在更旧的一份状态上：fetch 挂了仍然重读一次本地状态。
    await waitFor(() =>
      expect(apiFetch.mock.calls.filter(([p]) => String(p).includes("/api/git/status")).length).toBeGreaterThan(before),
    );
    expect(await screen.findByText(/unable to access/)).toBeInTheDocument();
    // 本地那一份仍然显示着，behind 还是 2。
    expect(screen.getByTitle("相对 origin/master")).toHaveTextContent("↓2");
  });

  it("没有上游时刷新退回纯本地，不发 fetch", async () => {
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/status")) return { is_repo: true, branch: "master", entries: [] };
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      return { entries: [] };
    });
    render(<GitPanel cwd={CWD} active />);
    await screen.findByRole("button", { name: /变更/ });
    fireEvent.click(screen.getByLabelText("刷新 Git 状态"));
    await waitFor(() => expect(apiFetch.mock.calls.some(([p]) => String(p).includes("/api/git/status"))).toBe(true));
    expect(apiFetch.mock.calls.some(([p]) => String(p).includes("/api/git/fetch"))).toBe(false);
  });

  // fetch 之前发出、fetch 之后才回来的那次 status 不能把新值盖回去。
  //
  // 这个窗口很窄（status 是本地读，几十毫秒；fetch 走网络，几秒），但它恰好落在
  // 「用户点了刷新」那一刻：`git.changed` 的推送、切回面板的自动刷新都可能正好在飞。
  // 没有 `statusSeq` 时，旧请求后回来会把 behind 写回 0，表现就是「点了刷新还是 ↓0」。
  it("fetch 之前发出的旧状态请求晚回来时不覆盖新值", async () => {
    let releaseStale: ((v: unknown) => void) | null = null;
    let statusCalls = 0;
    apiFetch.mockImplementation(async (path: string): Promise<unknown> => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/git/fetch")) return { ok: true };
      if (url.pathname.endsWith("/api/git/status")) {
        statusCalls += 1;
        // 第 1 次是挂载那次：正常返回，界面先立起来（底栏要有上游才渲染）。
        if (statusCalls === 1) {
          return { is_repo: true, branch: "master", upstream: "origin/master", ahead: 0, behind: 0, entries: [] };
        }
        // 第 2 次由「仓库变了」的推送触发，卡住不返回——它就是 fetch 期间还在飞的那一次。
        if (statusCalls === 2) {
          return new Promise((resolve) => {
            releaseStale = resolve;
          });
        }
        // 第 3 次是刷新按钮在 fetch 之后发的，拿到真实值。
        return { is_repo: true, branch: "master", upstream: "origin/master", ahead: 0, behind: 5, entries: [] };
      }
      if (url.pathname.endsWith("/api/git/branches")) return { current: "master", names: ["master"] };
      return { entries: [] };
    });

    render(<GitPanel cwd={CWD} active />);
    expect(await screen.findByTitle("相对 origin/master")).toHaveTextContent("↓0");

    // 一次「仓库变了」的推送：它发出的状态请求会卡住。
    act(() => notifyGitChanged(CWD));
    await waitFor(() => expect(releaseStale).not.toBeNull());

    fireEvent.click(screen.getByLabelText("刷新 Git 状态"));
    // fetch 之后的那次 status 回来，界面显示 ↓5。
    await waitFor(() => expect(screen.getByTitle("相对 origin/master")).toHaveTextContent("↓5"));

    // 现在让那个卡住的旧请求返回一个「fetch 之前」的世界（behind 0）。
    releaseStale!({ is_repo: true, branch: "master", upstream: "origin/master", ahead: 0, behind: 0, entries: [] });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // 迟到的旧值必须被丢掉：它没有新的上游引用，写回界面就是「刷新了还是 0」。
    expect(screen.getByTitle("相对 origin/master")).toHaveTextContent("↓5");
  });
});
