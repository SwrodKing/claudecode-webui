import { describe, expect, it } from "vitest";
import { buildDiff, editSummary, fileToolDiff, toolDiffSections } from "./diff";

describe("buildDiff", () => {
  it("优先使用 structuredPatch，并统计增删行", () => {
    const structured = {
      structuredPatch: [
        {
          oldStart: 10,
          oldLines: 2,
          newStart: 10,
          newLines: 3,
          lines: [" ctx", "-old", "+new1", "+new2"],
        },
      ],
    };
    const d = buildDiff({ file_path: "/a.go" }, structured);
    expect(d).not.toBeNull();
    expect(d!.added).toBe(2);
    expect(d!.removed).toBe(1);
    expect(d!.lines[0]).toEqual({ type: "hunk", text: "@@ -10,2 +10,3 @@" });
    expect(d!.lines[1]).toEqual({ type: "ctx", text: "ctx" });
    expect(d!.lines[2]).toEqual({ type: "del", text: "old" });
  });

  it("没有结构化补丁时退回 old_string / new_string", () => {
    const d = buildDiff({ file_path: "/a.ts", old_string: "a\nb", new_string: "a\nc" }, undefined);
    expect(d!.removed).toBe(2);
    expect(d!.added).toBe(2);
    expect(d!.lines.filter((l) => l.type === "del")).toHaveLength(2);
  });

  it("两者都没有时返回 null（由调用方降级）", () => {
    expect(buildDiff({ file_path: "/a" }, undefined)).toBeNull();
  });

  it("structuredPatch 为空数组时也应降级", () => {
    expect(buildDiff({ old_string: "x", new_string: "y" }, { structuredPatch: [] })!.added).toBe(1);
  });
});

describe("toolDiffSections", () => {
  it("Edit 的 structuredPatch 带 hunk 与上下文行", () => {
    const sections = toolDiffSections({
      input: { file_path: "/a.go", old_string: "x", new_string: "y" },
      structured: {
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ["-x", "+y", "+z"] }],
      },
    });
    expect(sections).toHaveLength(1);
    expect(sections![0].lines.map((l) => l.type)).toEqual(["hunk", "del", "add", "add"]);
    expect(sections![0]).toMatchObject({ added: 2, removed: 1 });
  });

  it("MultiEdit 每段一条补丁，段内先删后增", () => {
    const sections = toolDiffSections({
      input: {
        file_path: "/a.ts",
        edits: [
          { old_string: "a\nb", new_string: "a\nc" },
          { old_string: "x", new_string: "y" },
        ],
      },
    })!;
    expect(sections).toHaveLength(2);
    expect(sections[0].lines.map((l) => `${l.type}:${l.text}`)).toEqual([
      "del:a",
      "del:b",
      "add:a",
      "add:c",
    ]);
    expect(sections[0]).toMatchObject({ added: 2, removed: 2 });
    expect(sections[1]).toMatchObject({ added: 1, removed: 1 });
  });

  it("Write 与 NotebookEdit 的整份内容折成新增行", () => {
    const write = toolDiffSections({ input: { file_path: "/a.ts", content: "a\nb\n" } })!;
    expect(write[0].lines).toEqual([
      { type: "add", text: "a" },
      { type: "add", text: "b" },
    ]);
    const note = toolDiffSections({ input: { notebook_path: "/n.ipynb", new_source: "x\n" } })!;
    expect(note[0].lines).toEqual([{ type: "add", text: "x" }]);
  });

  it("认不出入参时返回 null", () => {
    expect(toolDiffSections({ input: { file_path: "/a.ts" } })).toBeNull();
    expect(toolDiffSections({ input: null })).toBeNull();
  });
});

describe("editSummary", () => {
  it("包含路径与增删统计", () => {
    const d = buildDiff({ file_path: "/a.go", old_string: "x", new_string: "y" }, undefined);
    expect(editSummary({ file_path: "/a.go" }, d)).toBe("/a.go  +1 −1");
  });

  it("为 0 的一侧不出现（不出 `−0`）", () => {
    expect(editSummary({ file_path: "/a.go" }, { lines: [], added: 3, removed: 0 })).toBe("/a.go  +3");
    expect(editSummary({ file_path: "/a.go" }, { lines: [], added: 0, removed: 2 })).toBe("/a.go  −2");
  });

  it("无 diff 时只显示路径", () => {
    expect(editSummary({ file_path: "/a.go" }, null)).toBe("/a.go");
  });
});

describe("fileToolDiff", () => {
  it("Edit 走结构化补丁", () => {
    const d = fileToolDiff({
      name: "Edit",
      input: { file_path: "/a.go", old_string: "x", new_string: "y" },
      structured: { structuredPatch: [{ lines: ["-x", "+y", "+z"] }] },
    });
    expect(d).toEqual({ lines: expect.any(Array), added: 2, removed: 1 });
  });

  it("Write 的整份内容都算新增", () => {
    expect(fileToolDiff({ name: "Write", input: { file_path: "/a.ts", content: "a\nb\n" } })).toEqual({
      lines: expect.any(Array),
      added: 2,
      removed: 0,
    });
  });

  it("MultiEdit 把每段的 old/new 行数相加", () => {
    const d = fileToolDiff({
      name: "MultiEdit",
      input: {
        file_path: "/a.ts",
        edits: [
          { old_string: "a", new_string: "b\nc" },
          { old_string: "d\ne", new_string: "f" },
        ],
      },
    });
    expect(d!.added).toBe(3);
    expect(d!.removed).toBe(3);
  });

  it("认不出来的工具 / 入参返回 null（调用方据此不画增删行）", () => {
    expect(fileToolDiff({ name: "Read", input: { file_path: "/a" } })).toBeNull();
    expect(fileToolDiff({ name: "NotebookEdit", input: { notebook_path: "/a.ipynb" } })).toBeNull();
    expect(fileToolDiff({ name: "Write", input: {} })).toBeNull();
  });

  // **NotebookEdit 的真实入参是单元格**，没有 `edits[]`：`{notebook_path, cell_id,
  // cell_type, edit_mode, new_source}`。只认 `edits[]` 的话，笔记本卡片上永远不显示
  // 增删行（而 Edit 卡片有）——同一个工作位置上两个工具两种读法。
  it("NotebookEdit 按 new_source 报新增行", () => {
    const d = fileToolDiff({
      name: "NotebookEdit",
      input: {
        notebook_path: "/a.ipynb",
        cell_id: "c1",
        cell_type: "code",
        edit_mode: "replace",
        new_source: "print(1)\nprint(2)\n",
      },
    });
    expect(d).not.toBeNull();
    expect(d!.added).toBe(2);
    // 旧内容不在入参里（`replace` 只给新源码），不猜删除行数。
    expect(d!.removed).toBe(0);
  });
});
