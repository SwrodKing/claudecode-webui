import { describe, expect, it } from "vitest";
import { mergeTurnChanges, type GitTurnChangesResponse } from "./gitTurnChanges";
import type { ChangedFile, TurnChanges } from "./turnChanges";

const CWD = "/w/app";

function files(list: Array<Partial<ChangedFile> & { path: string; display: string }>): TurnChanges {
  const rows = list.map((f) => ({ added: 1, removed: 0, ...f }));
  return {
    files: rows,
    total: rows.length,
    added: rows.reduce((n, r) => n + r.added, 0),
    removed: rows.reduce((n, r) => n + r.removed, 0),
    created: rows.filter((r) => r.created).length,
    cwd: CWD,
  };
}

function git(over: Partial<GitTurnChangesResponse> = {}): GitTurnChangesResponse {
  return { available: true, root: CWD, ...over };
}

describe("mergeTurnChanges", () => {
  it("git 不可用时原样返回工具推导结果", () => {
    const tools = files([{ path: `${CWD}/a.ts`, display: "a.ts" }]);
    expect(mergeTurnChanges({ available: false }, tools, CWD)).toBe(tools);
    expect(mergeTurnChanges(null, tools, CWD)).toBe(tools);
  });

  it("git 可用时仓库内以 git 为准，工具推导里仓库内的文件不再重复计数", () => {
    const tools = files([
      { path: `${CWD}/a.ts`, display: "a.ts", added: 9, removed: 9 },
      { path: "src/b.ts", display: "src/b.ts", added: 1, removed: 0 },
    ]);
    // 模型用 Bash 改出来的 c.ts 只有 git 看得到。
    const response = git({
      changes: files([
        { path: `${CWD}/a.ts`, display: "a.ts", added: 2, removed: 1 },
        { path: `${CWD}/c.ts`, display: "c.ts", added: 3, removed: 0, created: true },
      ]),
    });
    const out = mergeTurnChanges(response, tools, CWD)!;
    expect(out.total).toBe(2);
    expect(out.files.map((f) => f.display)).toEqual(["a.ts", "c.ts"]);
    expect(out.files[0]).toMatchObject({ added: 2, removed: 1 });
    expect(out.files[1]).toMatchObject({ added: 3, created: true });
    expect(out.added).toBe(5);
    expect(out.removed).toBe(1);
    expect(out.created).toBe(1);
  });

  it("仓库外的工具改动（/tmp 探针）仍然保留，因为 git 看不到它", () => {
    const tools = files([{ path: "/tmp/notes.md", display: "/tmp/notes.md", added: 4 }]);
    const out = mergeTurnChanges(git({ changes: files([]) }), tools, CWD)!;
    expect(out.total).toBe(1);
    expect(out.files[0].display).toBe("/tmp/notes.md");
    expect(out.added).toBe(4);
  });

  it("git 说本轮仓库内没有改动、仓库外也没有：返回 null 隐藏整卡", () => {
    const tools = files([{ path: `${CWD}/a.ts`, display: "a.ts" }]);
    expect(mergeTurnChanges(git({ changes: files([]) }), tools, CWD)).toBeNull();
    expect(mergeTurnChanges(git({ changes: null }), null, CWD)).toBeNull();
  });

  it("多仓库 roots：任一仓库内的工具推导都丢弃，仓库外与工作区里非仓库文件保留", () => {
    const tools = files([
      { path: "/w/app1/a.ts", display: "app1/a.ts", added: 9 },
      { path: "/w/app2/b.ts", display: "app2/b.ts", added: 9 },
      { path: "/w/notes.md", display: "notes.md", added: 2 },
      { path: "/tmp/x.txt", display: "/tmp/x.txt", added: 3 },
    ]);
    const response: GitTurnChangesResponse = {
      available: true,
      root: "",
      roots: ["/w/app1", "/w/app2"],
      changes: files([{ path: "/w/app1/a.ts", display: "app1/a.ts", added: 2 }]),
    };
    const out = mergeTurnChanges(response, tools, "/w")!;
    expect(out.files.map((f) => f.path)).toEqual(["/w/app1/a.ts", "/w/notes.md", "/tmp/x.txt"]);
    expect(out.files[0]).toMatchObject({ added: 2 });
    expect(out.added).toBe(7);
  });

  it("binary / oversized 标记从 git 侧原样带出", () => {
    const response = git({
      changes: files([
        { path: `${CWD}/bin.dat`, display: "bin.dat", added: 0, removed: 0, binary: true },
        { path: `${CWD}/big.txt`, display: "big.txt", added: 0, removed: 0, oversized: true },
      ]),
    });
    const out = mergeTurnChanges(response, null, CWD)!;
    expect(out.files[0]).toMatchObject({ binary: true, added: 0, removed: 0 });
    expect(out.files[1]).toMatchObject({ oversized: true, added: 0, removed: 0 });
  });

  it("新建标记与仓库内外的路径判定都保留", () => {
    const tools = files([
      { path: `${CWD}/sub/out.txt`, display: "sub/out.txt", created: true },
      { path: "/tmp/x.txt", display: "/tmp/x.txt" },
    ]);
    const out = mergeTurnChanges(git({ changes: null }), tools, CWD)!;
    expect(out.total).toBe(1);
    expect(out.files[0].path).toBe("/tmp/x.txt");
  });
});
