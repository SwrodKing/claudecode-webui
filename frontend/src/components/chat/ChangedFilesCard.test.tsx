import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ChangedFilesCard } from "./ChangedFilesCard";
import type { TurnChanges } from "../../lib/turnChanges";
import { ToolOpenFileContext } from "../tools/ToolFileRow";

const CWD = "/w/app";

function changes(files: Array<{ path: string; added: number; removed: number }>): TurnChanges {
  const rows = files.map((f) => ({
    path: `${CWD}/${f.path}`,
    display: f.path,
    added: f.added,
    removed: f.removed,
  }));
  return {
    files: rows,
    total: rows.length,
    added: rows.reduce((n, r) => n + r.added, 0),
    removed: rows.reduce((n, r) => n + r.removed, 0),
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

  it("工作区外的文件只显示、不做成按钮", () => {
    const outside: TurnChanges = {
      files: [{ path: "/etc/hosts", display: "/etc/hosts", added: 1, removed: 1 }],
      total: 1,
      added: 1,
      removed: 1,
      cwd: CWD,
    };
    render(<ChangedFilesCard changes={outside} />);
    // 单文件标题仍可读，但没有任何「打开」按钮：`/api/fs/file` 的围栏只认工作区内。
    expect(screen.getByText("已编辑 hosts")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("总量为 0 的文件也照实显示 +0 −0（不隐藏，避免列错位）", () => {
    render(<ChangedFilesCard changes={changes([{ path: "src/a.ts", added: 0, removed: 0 }])} />);
    expect(screen.getByText("+0")).toBeInTheDocument();
    expect(screen.getByText("−0")).toBeInTheDocument();
  });
});
