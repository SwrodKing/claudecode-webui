import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ChangedFilesCard } from "./ChangedFilesCard";
import type { TurnChanges } from "../../lib/turnChanges";
import { ToolOpenFileContext } from "../tools/ToolFileRow";
import { useSidebarStore } from "../../store/useSidebarStore";
import { OpenReviewContext } from "./openReview";

const CWD = "/w/app";

function changes(files: Array<{ path: string; added: number; removed: number; created?: boolean }>): TurnChanges {
  const rows = files.map((f) => ({
    path: `${CWD}/${f.path}`,
    display: f.path,
    added: f.added,
    removed: f.removed,
    ...(f.created === true ? { created: true } : {}),
  }));
  return {
    files: rows,
    total: rows.length,
    added: rows.reduce((n, r) => n + r.added, 0),
    removed: rows.reduce((n, r) => n + r.removed, 0),
    created: rows.filter((r) => r.created === true).length,
    cwd: CWD,
  };
}

const five = () =>
  changes([
    { path: "AGENTS.md", added: 4, removed: 0 },
    { path: "backend/history/summary_disk.go", added: 29, removed: 0 },
    { path: "backend/history/summary_disk_test.go", added: 64, removed: 0 },
    { path: "frontend/store/sessionCleanup.test.ts", added: 20, removed: 0 },
    { path: "frontend/App.tsx", added: 20, removed: 4 },
  ]);

describe("ChangedFilesCard", () => {
  it("单文件：标题写文件名，报增删，不列文件行", () => {
    render(<ChangedFilesCard changes={changes([{ path: "src/a.ts", added: 3, removed: 1 }])} />);
    // 单文件时标题写文件名（对齐 DSH 的 singleTitle）。
    expect(screen.getByText("已编辑 a.ts")).toBeInTheDocument();
    expect(screen.getByText("+3")).toBeInTheDocument();
    expect(screen.getByText("−1")).toBeInTheDocument();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("超过四行先折起来，展开后全部可读、再点收起", () => {
    const { container } = render(<ChangedFilesCard changes={five()} />);
    expect(screen.getByText("已编辑 5 个文件")).toBeInTheDocument();
    expect(screen.getByText("+137")).toBeInTheDocument();
    expect(screen.getByText("−4")).toBeInTheDocument();
    const list = () => within(container).getAllByRole("listitem");
    expect(list()).toHaveLength(4);

    const toggle = screen.getByRole("button", { expanded: false });
    expect(toggle).toHaveTextContent("全部 5 个文件");
    fireEvent.click(toggle);
    expect(list()).toHaveLength(5);
    const collapse = screen.getByRole("button", { expanded: true });
    expect(collapse).toHaveTextContent("收起");
    fireEvent.click(collapse);
    expect(list()).toHaveLength(4);
  });

  it("点一行在右侧栏打开对应文件（工作区相对路径）", () => {
    const open = vi.fn();
    render(
      <ToolOpenFileContext.Provider value={open}>
        <ChangedFilesCard changes={changes([{ path: "src/a.ts", added: 1, removed: 0 }, { path: "src/b.ts", added: 2, removed: 0 }])} />
      </ToolOpenFileContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "在右侧栏打开 src/b.ts" }));
    expect(open).toHaveBeenCalledWith("src/b.ts");
  });

  // 工作区外的文件也做成按钮，但交出去的是**绝对路径 + host**：走 /api/fs/host-*，
  // 不做工作区围栏。飞牛文件管理器只认存储卷、打不开系统盘上的路径，交宿主等于打不开。
  it("工作区外的文件同样可点，交出去的是绝对路径 + host", () => {
    const outside: TurnChanges = {
      files: [{ path: "/tmp/report.pdf", display: "/tmp/report.pdf", added: 1, removed: 1 }],
      total: 1,
      added: 1,
      removed: 1,
      created: 0,
      cwd: CWD,
    };
    const open = vi.fn();
    render(
      <ToolOpenFileContext.Provider value={open}>
        <ChangedFilesCard changes={outside} />
      </ToolOpenFileContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "在右侧栏打开 /tmp/report.pdf" }));
    expect(open).toHaveBeenCalledWith("/tmp/report.pdf", { host: true });
  });

  it("没有工作区时工作区外的文件也不可点（没有可用的落点）", () => {
    const outside: TurnChanges = {
      files: [{ path: "/etc/hosts", display: "/etc/hosts", added: 1, removed: 1 }],
      total: 1,
      added: 1,
      removed: 1,
      created: 0,
      cwd: "",
    };
    render(<ChangedFilesCard changes={outside} />);
    expect(screen.getByText("已编辑 hosts")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  // 为 0 的一侧不显示（`+67 −0` 那个 −0 没有任何信息，只让「只加了行」看起来像
  // 「删了 0 行」）。两侧都是 0 时整块不出现——但路径照旧在，列表不错位。
  it("为 0 的一侧不显示 −0 / +0", () => {
    render(<ChangedFilesCard changes={changes([{ path: "src/a.ts", added: 67, removed: 0 }])} />);
    expect(screen.getByText("+67")).toBeInTheDocument();
    expect(screen.queryByText("−0")).toBeNull();
  });

  it("两侧都是 0 时一个数字都不显示，路径照旧", () => {
    render(<ChangedFilesCard changes={changes([{ path: "src/a.ts", added: 0, removed: 0 }])} />);
    expect(screen.queryByText("+0")).toBeNull();
    expect(screen.queryByText("−0")).toBeNull();
    expect(screen.getByText("已编辑 a.ts")).toBeInTheDocument();
  });

  it("新建的文件行标「新建」，标题报新建个数", () => {
    render(
      <ChangedFilesCard
        changes={changes([
          { path: "src/new.ts", added: 12, removed: 0, created: true },
          { path: "src/old.ts", added: 3, removed: 1 },
        ])}
      />,
    );
    expect(screen.getByText("已编辑 2 个文件")).toBeInTheDocument();
    expect(screen.getByText("含 1 个新建")).toBeInTheDocument();
    expect(screen.getByText("新建")).toBeInTheDocument();
    expect(screen.getByText("src/new.ts")).toBeInTheDocument();
  });

  it("单文件是新建时，标记落在标题旁", () => {
    render(<ChangedFilesCard changes={changes([{ path: "src/new.ts", added: 5, removed: 0, created: true }])} />);
    expect(screen.getByText("已编辑 new.ts")).toBeInTheDocument();
    expect(screen.getByText("新建")).toBeInTheDocument();
  });

  it("有会话 id 时：点一行请求打开本轮改动对比（带文件下标）", () => {
    useSidebarStore.setState({ openReviewRequest: null });
    render(
      <ChangedFilesCard
        sessionId="sess-1"
        changes={changes([{ path: "src/a.ts", added: 1, removed: 0 }, { path: "src/b.ts", added: 2, removed: 0 }])}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "查看 src/b.ts 的本轮改动" }));
    expect(useSidebarStore.getState().openReviewRequest).toMatchObject({ sessionId: "sess-1", path: `${CWD}/src/b.ts` });
    // 标题行同样打开本轮对比（落在第一个文件）。
    fireEvent.click(screen.getByRole("button", { name: "查看本轮改动" }));
    expect(useSidebarStore.getState().openReviewRequest).toMatchObject({ sessionId: "sess-1", path: `${CWD}/src/a.ts` });
  });

  it("ChatPane 提供的打开器优先于直接写 store（会顺手打开收起的侧栏）", () => {
    useSidebarStore.setState({ openReviewRequest: null });
    const openReview = vi.fn();
    render(
      <OpenReviewContext.Provider value={openReview}>
        <ChangedFilesCard
          sessionId="sess-1"
          changes={changes([{ path: "src/a.ts", added: 1, removed: 0 }, { path: "src/b.ts", added: 2, removed: 0 }])}
        />
      </OpenReviewContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "查看 src/b.ts 的本轮改动" }));
    expect(openReview).toHaveBeenCalledWith("sess-1", `${CWD}/src/b.ts`);
    expect(useSidebarStore.getState().openReviewRequest).toBeNull();
  });

  it("二进制 / 过大显示文字标签，不显示 +0 −0", () => {
    const withFlags: TurnChanges = {
      files: [
        { path: `${CWD}/bin.dat`, display: "bin.dat", added: 0, removed: 0, binary: true },
        { path: `${CWD}/big.txt`, display: "big.txt", added: 0, removed: 0, oversized: true },
      ],
      total: 2,
      added: 0,
      removed: 0,
      created: 0,
      cwd: CWD,
    };
    render(<ChangedFilesCard changes={withFlags} />);
    expect(screen.getByText("二进制")).toBeInTheDocument();
    expect(screen.getByText("过大")).toBeInTheDocument();
    expect(screen.queryByText("+0")).toBeNull();
  });
});
