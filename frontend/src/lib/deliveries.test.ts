import { describe, expect, it } from "vitest";
import type { Item, ToolItem } from "./model";
import { PRESENT_FILES_TOOL, presentedFilesOf, turnDeliveries } from "./deliveries";

const CWD = "/w/app";

function present(files: Array<{ path: string; description?: string }>, over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: PRESENT_FILES_TOOL,
    input: { files: files.map((f) => ({ path: f.path, ...(f.description ? { description: f.description } : {}) })) },
    result: "已声明以下文件为本轮交付",
    doneAt: 1,
    ...over,
  };
}

function assistant(text = "好了"): Item {
  return { id: "a1", seq: 1, ts: 1, kind: "assistant", text, streaming: false };
}

describe("turnDeliveries", () => {
  it("把声明折成逐文件清单，工作区内折成相对路径", () => {
    const files = turnDeliveries(
      [present([{ path: `${CWD}/out/账单.xlsx`, description: "本月账单" }, { path: "out/图.png" }]), assistant()],
      CWD,
    )!;
    expect(files.total).toBe(2);
    expect(files.files.map((f) => f.display)).toEqual(["out/账单.xlsx", "out/图.png"]);
    expect(files.files[0]!.description).toBe("本月账单");
    expect(files.files[1]!.description).toBe("");
    expect(files.cwd).toBe(CWD);
  });

  it("工作区外的文件原样显示绝对路径（交付物落在 /tmp 很正常）", () => {
    const files = turnDeliveries([present([{ path: "/tmp/export/report.pdf" }])], CWD)!;
    expect(files.files[0]!.display).toBe("/tmp/export/report.pdf");
  });

  it("同一份文件声明两次只留一行，说明取后一条非空的", () => {
    const files = turnDeliveries(
      [
        present([{ path: `${CWD}/a.docx` }], { id: "t1", toolUseId: "u1" }),
        present([{ path: "a.docx", description: "最终版" }], { id: "t2", toolUseId: "u2" }),
      ],
      CWD,
    )!;
    expect(files.total).toBe(1);
    expect(files.files[0]!.description).toBe("最终版");
  });

  it("失败 / 还没返回的声明不算交付", () => {
    expect(
      turnDeliveries(
        [
          present([{ path: `${CWD}/a.docx` }], { isError: true }),
          present([{ path: `${CWD}/b.docx` }], { result: undefined, doneAt: undefined }),
        ],
        CWD,
      ),
    ).toBeNull();
  });

  it("别的工具（Write / Edit / 其它 MCP）不算交付——交付只认模型声明", () => {
    expect(
      turnDeliveries(
        [
          {
            id: "t1",
            seq: 0,
            ts: 0,
            kind: "tool",
            toolUseId: "u1",
            name: "Write",
            input: { file_path: `${CWD}/out.docx`, content: "x" },
            result: "ok",
            doneAt: 1,
          } as Item,
        ],
        CWD,
      ),
    ).toBeNull();
  });

  it("入参形状不对时逐项跳过，不抛", () => {
    expect(presentedFilesOf({ ...present([]), input: { files: [null, "x", { path: "" }, { path: " ok.png " }] } })).toEqual([
      { path: "ok.png", description: "" },
    ]);
  });
});
