import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReviewPanel } from "./ReviewPanel";
import { useSidebarStore } from "../../store/useSidebarStore";

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));

vi.mock("../../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runtime")>();
  return { ...actual, apiFetch };
});

const CWD = "/w/app";

function summary(files = [
  { path: `${CWD}/a.txt`, display: "a.txt", added: 1, removed: 0 },
  { path: `${CWD}/bin.dat`, display: "bin.dat", added: 0, removed: 0, binary: true },
]) {
  return {
    available: true,
    changes: {
      files,
      total: files.length,
      added: 1,
      removed: 0,
      created: 0,
      cwd: CWD,
    },
  };
}

function textDiff(path: string, display: string) {
  return {
    kind: "text",
    path,
    display,
    before: true,
    after: true,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" one", "+two"] }],
    coarse: false,
  };
}

beforeEach(() => {
  apiFetch.mockReset();
  useSidebarStore.setState({ openRequest: null });
  apiFetch.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname.endsWith("/api/session/turn-changes")) return summary();
    if (url.pathname.endsWith("/api/session/turn-diff")) {
      const file = url.searchParams.get("path") ?? "";
      if (file.endsWith("a.txt")) return textDiff(`${CWD}/a.txt`, "a.txt");
      return { kind: "binary", path: `${CWD}/bin.dat`, display: "bin.dat" };
    }
    return {};
  });
});

describe("ReviewPanel", () => {
  it("按路径选中文件并显示轮初 ↔ 轮末 diff，切换文件回写路径", async () => {
    const onPathChange = vi.fn();
    const r = render(
      <ReviewPanel sessionId="sess-1" path={`${CWD}/a.txt`} active onPathChange={onPathChange} />,
    );
    expect(await screen.findByText("a.txt")).toBeInTheDocument();
    expect(await screen.findByText("@@ -1,1 +1,2 @@")).toBeInTheDocument();
    expect(screen.getByText("one")).toBeInTheDocument();
    expect(screen.getByText("two")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    expect(onPathChange).toHaveBeenCalledWith(`${CWD}/bin.dat`);

    r.rerender(<ReviewPanel sessionId="sess-1" path={`${CWD}/bin.dat`} active onPathChange={onPathChange} />);
    expect(await screen.findByText("二进制文件，无法显示文本差异")).toBeInTheDocument();
    // 二进制文件的行显示「二进制」而不是 +0 −0。
    expect(screen.getAllByText("二进制").length).toBeGreaterThan(0);
  });

  // 前端卡片列表合并 / 过滤后顺序可能与后端不同：按路径定位必须选中正确的文件，
  // 不能拿卡片里的下标去索引后端列表（否则会打开另一个文件的 diff）。
  it("后端文件顺序与卡片不同也按路径选中正确文件", async () => {
    apiFetch.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/session/turn-changes")) {
        return summary([
          { path: `${CWD}/bin.dat`, display: "bin.dat", added: 0, removed: 0, binary: true },
          { path: `${CWD}/a.txt`, display: "a.txt", added: 1, removed: 0 },
        ]);
      }
      const file = url.searchParams.get("path") ?? "";
      if (file === `${CWD}/a.txt`) return textDiff(`${CWD}/a.txt`, "a.txt");
      return { kind: "binary", path: `${CWD}/bin.dat`, display: "bin.dat" };
    });
    render(<ReviewPanel sessionId="sess-1" path={`${CWD}/a.txt`} active onPathChange={() => {}} />);
    expect(await screen.findByText("@@ -1,1 +1,2 @@")).toBeInTheDocument();
    expect(screen.getByText("two")).toBeInTheDocument();
  });

  // 卡片里可能只有前端工具推导出来的文件（后端摘要里没有它）：如实说没有对比内容，
  // 绝不退回成摘要里别的文件的 diff。
  it("路径不在后端摘要里时提示没有对比内容，不打开别的文件", async () => {
    render(<ReviewPanel sessionId="sess-1" path="/tmp/tool-only.txt" active onPathChange={() => {}} />);
    expect(await screen.findByText("没有保存这个文件的对比内容")).toBeInTheDocument();
    expect(apiFetch.mock.calls.some(([url]) => String(url).includes("turn-diff"))).toBe(false);
  });

  it("刷新令牌变化会重拉本轮摘要", async () => {
    const r = render(
      <ReviewPanel sessionId="sess-1" path={`${CWD}/a.txt`} reloadKey={0} active onPathChange={() => {}} />,
    );
    await screen.findByText("@@ -1,1 +1,2 @@");
    const summaryCalls = () =>
      apiFetch.mock.calls.filter(([url]) => String(url).includes("turn-changes")).length;
    expect(summaryCalls()).toBe(1);
    // 同一会话进入新一轮后从卡片再次打开：reloadKey 变了，必须重拉摘要。
    r.rerender(
      <ReviewPanel sessionId="sess-1" path={`${CWD}/a.txt`} reloadKey={2} active onPathChange={() => {}} />,
    );
    await waitFor(() => expect(summaryCalls()).toBe(2));
  });

  it("根节点撑满高度并带底部安全区，差异区自己滚动（移动端可滚动）", async () => {
    render(<ReviewPanel sessionId="sess-1" path={`${CWD}/a.txt`} active onPathChange={() => {}} />);
    await screen.findByText("@@ -1,1 +1,2 @@");
    const root = document.querySelector("[data-turn-review]") as HTMLElement;
    expect(root.className).toContain("h-full");
    expect(root.className).toContain("min-h-0");
    expect(root.className).toContain("pb-[calc(var(--ccweb-safe-bottom)+8px)]");
    const scroller = screen.getByText("@@ -1,1 +1,2 @@").closest(".overflow-auto") as HTMLElement;
    expect(scroller).toBeTruthy();
    expect(scroller.className).toContain("flex-1");
    expect(scroller.className).toContain("min-h-0");
  });

  it("「打开」按钮请求打开当前磁盘文件（工作区内走相对路径）", async () => {
    render(<ReviewPanel sessionId="sess-1" path={`${CWD}/a.txt`} active onPathChange={() => {}} />);
    await screen.findByText("a.txt");
    fireEvent.click(screen.getByRole("button", { name: "打开当前文件 a.txt" }));
    expect(useSidebarStore.getState().openRequest).toMatchObject({ path: "a.txt" });
  });

  it("摘要为空时提示本轮没有可查看的改动", async () => {
    apiFetch.mockImplementation(async () => ({ available: false }));
    render(<ReviewPanel sessionId="sess-1" path={`${CWD}/a.txt`} active onPathChange={() => {}} />);
    expect(await screen.findByText("本轮没有可查看的文件改动")).toBeInTheDocument();
  });

  it("对比结果 unavailable 时给出说明", async () => {
    apiFetch.mockImplementation(async (path: string) => {
      const url = new URL(path, "http://localhost");
      if (url.pathname.endsWith("/api/session/turn-changes")) return summary();
      return { kind: "unavailable", path: `${CWD}/a.txt`, display: "a.txt" };
    });
    render(<ReviewPanel sessionId="sess-1" path={`${CWD}/a.txt`} active onPathChange={() => {}} />);
    expect(await screen.findByText("没有保存这个文件的对比内容")).toBeInTheDocument();
  });
});
