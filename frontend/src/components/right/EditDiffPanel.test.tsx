import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { EditDiffPanel } from "./EditDiffPanel";
import type { ToolItem } from "../../lib/model";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Edit",
    input: {
      file_path: "/w/docs/a.md",
      old_string: "old line",
      new_string: "new line",
    },
    result: "ok",
    doneAt: 1,
    ...over,
  };
}

beforeEach(() => {
  useAppStore.setState({ items: {} } as never);
  useSidebarStore.setState({ cwd: "/w", requestOpenFile: vi.fn() } as never);
});

describe("EditDiffPanel", () => {
  it("按 toolUseId 找到调用，渲染单次补丁与路径", () => {
    useAppStore.setState({ items: { "sess-1": [tool()] } } as never);
    const { container } = render(
      <EditDiffPanel
        sessionId="sess-1"
        toolUseId="tu1"
        itemId="t1"
        path="/w/docs/a.md"
        cwd="/w"
      />,
    );
    expect(screen.getByText("docs/a.md")).toBeInTheDocument();
    expect(screen.getByText("本次调用")).toBeInTheDocument();
    expect(container.querySelector("[data-edit-diff]")).not.toBeNull();
    expect(screen.getByText("old line")).toBeInTheDocument();
    expect(screen.getByText("new line")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("−1")).toBeInTheDocument();
  });

  it("structuredPatch 的 hunk 头与上下文行照常渲染", () => {
    useAppStore.setState({
      items: {
        "sess-1": [
          tool({
            structured: {
              structuredPatch: [
                {
                  oldStart: 78,
                  oldLines: 2,
                  newStart: 78,
                  newLines: 2,
                  lines: [" ctx", "-old", "+new"],
                },
              ],
            },
          }),
        ],
      },
    } as never);
    render(
      <EditDiffPanel
        sessionId="sess-1"
        toolUseId="tu1"
        itemId="t1"
        path="/w/docs/a.md"
        cwd="/w"
      />,
    );
    expect(screen.getByText("@@ -78,2 +78,2 @@")).toBeInTheDocument();
    expect(screen.getByText("ctx")).toBeInTheDocument();
    expect(screen.getByText("old")).toBeInTheDocument();
    expect(screen.getByText("new")).toBeInTheDocument();
  });

  it("MultiEdit 的每段编辑分开渲染", () => {
    useAppStore.setState({
      items: {
        "sess-1": [
          tool({
            name: "MultiEdit",
            input: {
              file_path: "/w/docs/a.md",
              edits: [
                { old_string: "a", new_string: "b" },
                { old_string: "c", new_string: "d" },
              ],
            },
          }),
        ],
      },
    } as never);
    render(
      <EditDiffPanel
        sessionId="sess-1"
        toolUseId="tu1"
        itemId="t1"
        path="/w/docs/a.md"
        cwd="/w"
      />,
    );
    expect(screen.getByText("a")).toBeInTheDocument();
    expect(screen.getByText("b")).toBeInTheDocument();
    expect(screen.getByText("c")).toBeInTheDocument();
    expect(screen.getByText("d")).toBeInTheDocument();
  });

  it("找不到条目时如实提示，不画空白面板", () => {
    render(
      <EditDiffPanel
        sessionId="sess-1"
        toolUseId="tu-missing"
        itemId="t-missing"
        path="/w/docs/a.md"
        cwd="/w"
      />,
    );
    expect(screen.getByText(/找不到这次编辑的补丁/)).toBeInTheDocument();
  });

  it("「打开」按钮走右侧栏文件标签（工作区内相对路径）", () => {
    useAppStore.setState({ items: { "sess-1": [tool()] } } as never);
    const requestOpenFile = vi.fn();
    useSidebarStore.setState({ requestOpenFile } as never);
    render(
      <EditDiffPanel
        sessionId="sess-1"
        toolUseId="tu1"
        itemId="t1"
        path="/w/docs/a.md"
        cwd="/w"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "打开当前文件 docs/a.md" }));
    expect(requestOpenFile).toHaveBeenCalledWith("docs/a.md", undefined);
  });
});
