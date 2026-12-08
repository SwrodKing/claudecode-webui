import { describe, expect, it } from "vitest";
import type { Item, ToolItem } from "./model";
import { turnChanges } from "./turnChanges";

const CWD = "/w/app";

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Edit",
    input: { file_path: `${CWD}/src/a.ts`, old_string: "a\nb", new_string: "a\nb\nc" },
    result: "ok",
    doneAt: 1,
    ...over,
  };
}

function assistant(text = "好了"): Item {
  return { id: "a1", seq: 1, ts: 1, kind: "assistant", text, streaming: false };
}

describe("turnChanges", () => {
  it("把一轮里的文件工具折成逐文件增删，并汇总总数", () => {
    const items: Item[] = [
      tool({ id: "t1", toolUseId: "u1" }),
      tool({
        id: "t2",
        toolUseId: "u2",
        name: "Write",
        input: { file_path: `${CWD}/AGENTS.md`, content: "x\ny\n" },
      }),
      assistant(),
    ];
    const changes = turnChanges(items, CWD)!;
    expect(changes.total).toBe(2);
    expect(changes.added).toBe(3 + 2);
    expect(changes.removed).toBe(2);
    expect(changes.files.map((f) => f.display)).toEqual(["src/a.ts", "AGENTS.md"]);
    expect(changes.files[0]).toMatchObject({ added: 3, removed: 2 });
    expect(changes.cwd).toBe(CWD);
  });

  it("同一个文件改多次合并成一行，增删相加（不是净 diff）", () => {
    const changes = turnChanges(
      [
        tool({ id: "t1", toolUseId: "u1" }),
        tool({
          id: "t2",
          toolUseId: "u2",
          // 同一个文件的相对写法：与绝对写法要归到同一个键上。
          input: { file_path: "src/a.ts", old_string: "x", new_string: "x\ny" },
        }),
      ],
      CWD,
    )!;
    expect(changes.total).toBe(1);
    expect(changes.files).toHaveLength(1);
    expect(changes.files[0].added).toBe(5);
    expect(changes.files[0].removed).toBe(3);
  });

  it("结构化补丁优先于入参里的 old/new", () => {
    const changes = turnChanges(
      [
        tool({
          structured: {
            structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 3, lines: ["-a", "+b", "+c", "+d"] }],
          },
        }),
      ],
      CWD,
    )!;
    expect(changes.files[0]).toMatchObject({ added: 3, removed: 1 });
  });

  // 新建的判据只有 `tool_use_result.type === "create"`（覆盖已有文件是 "update"，
  // 另带 originalFile）。`removed === 0` 说明不了什么——纯插入的 Edit 同样是 0 删除。
  it("结构化结果说 create 才算新建，update 不算", () => {
    const changes = turnChanges(
      [
        tool({
          id: "t1",
          toolUseId: "u1",
          name: "Write",
          input: { file_path: `${CWD}/新建.md`, content: "a\nb\n" },
          structured: { type: "create", filePath: `${CWD}/新建.md`, content: "a\nb\n", originalFile: null },
        }),
        tool({
          id: "t2",
          toolUseId: "u2",
          name: "Write",
          input: { file_path: `${CWD}/覆盖.md`, content: "c\n" },
          structured: { type: "update", filePath: `${CWD}/覆盖.md`, originalFile: "old" },
        }),
        // 纯插入（0 删除）但没有任何结构化结果：不猜。
        tool({ id: "t3", toolUseId: "u3", input: { file_path: `${CWD}/插入.ts`, old_string: "x", new_string: "x\ny" } }),
      ],
      CWD,
    )!;
    expect(changes.total).toBe(3);
    expect(changes.created).toBe(1);
    expect(changes.files.find((f) => f.display === "新建.md")!.created).toBe(true);
    expect(changes.files.find((f) => f.display === "覆盖.md")!.created).toBeUndefined();
    expect(changes.files.find((f) => f.display === "插入.ts")!.created).toBeUndefined();
  });

  it("先建后改仍是新建", () => {
    const changes = turnChanges(
      [
        tool({
          id: "t1",
          toolUseId: "u1",
          name: "Write",
          input: { file_path: `${CWD}/a.md`, content: "x\n" },
          structured: { type: "create", filePath: `${CWD}/a.md` },
        }),
        tool({ id: "t2", toolUseId: "u2", input: { file_path: `${CWD}/a.md`, old_string: "x", new_string: "x\ny" } }),
      ],
      CWD,
    )!;
    expect(changes.total).toBe(1);
    expect(changes.created).toBe(1);
    expect(changes.files[0]!.created).toBe(true);
  });

  it("失败 / 还没返回的调用不算改动", () => {
    const changes = turnChanges(
      [
        tool({ id: "t1", toolUseId: "u1", isError: true }),
        tool({ id: "t2", toolUseId: "u2", result: undefined, doneAt: undefined }),
      ],
      CWD,
    );
    expect(changes).toBeNull();
  });

  it("没有 diff 入参的工具（Read / Bash / MCP）不算改动", () => {
    const changes = turnChanges(
      [
        tool({ id: "t1", toolUseId: "u1", name: "Read", input: { file_path: `${CWD}/src/a.ts` } }),
        tool({ id: "t2", toolUseId: "u2", name: "Bash", input: { command: "sed -i s/a/b/ src/a.ts" } }),
      ],
      CWD,
    );
    expect(changes).toBeNull();
  });

  it("工作区外的文件原样显示绝对路径", () => {
    const changes = turnChanges(
      [tool({ input: { file_path: "/etc/hosts", old_string: "a", new_string: "b" } })],
      CWD,
    )!;
    expect(changes.files[0].display).toBe("/etc/hosts");
  });

  it("不知道工作区时也照样汇总（显示原样路径）", () => {
    const changes = turnChanges([tool()], "")!;
    expect(changes.cwd).toBe("");
    expect(changes.files[0].display).toBe(`${CWD}/src/a.ts`);
  });
});
