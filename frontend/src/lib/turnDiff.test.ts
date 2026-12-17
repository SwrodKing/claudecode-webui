import { describe, expect, it } from "vitest";
import { parseTurnDiff, turnDiffUrl } from "./turnDiff";

describe("turnDiffUrl", () => {
  it("带上会话 id 与文件路径并做 URL 编码", () => {
    expect(turnDiffUrl("sess-1", "/w/a.ts")).toBe("/api/session/turn-diff?id=sess-1&path=%2Fw%2Fa.ts");
    expect(turnDiffUrl("a b", "src/my file.ts")).toBe("/api/session/turn-diff?id=a+b&path=src%2Fmy+file.ts");
  });
});

describe("parseTurnDiff", () => {
  it("接受 text 结果（含 hunk 行前缀校验）", () => {
    const diff = parseTurnDiff({
      kind: "text",
      path: "/w/a.ts",
      display: "a.ts",
      before: true,
      after: true,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" one", "+two"] }],
      coarse: false,
    });
    expect(diff).toEqual({
      kind: "text",
      path: "/w/a.ts",
      display: "a.ts",
      before: true,
      after: true,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" one", "+two"] }],
      coarse: false,
    });
  });

  it("接受 binary / oversized / unavailable", () => {
    expect(parseTurnDiff({ kind: "binary", path: "/w/x.bin", display: "x.bin" })).toEqual({
      kind: "binary",
      path: "/w/x.bin",
      display: "x.bin",
    });
    expect(parseTurnDiff({ kind: "oversized" })).toEqual({ kind: "oversized" });
    expect(parseTurnDiff({ kind: "unavailable", path: "/w/a" })).toEqual({
      kind: "unavailable",
      path: "/w/a",
    });
  });

  it("认不出的响应返回 null", () => {
    expect(parseTurnDiff(null)).toBeNull();
    expect(parseTurnDiff({ kind: "wat" })).toBeNull();
    expect(
      parseTurnDiff({ kind: "text", path: "a", display: "a", before: true, after: true, coarse: false, hunks: "x" }),
    ).toBeNull();
    // 行前缀不是 + / - / 空格：拒绝。
    expect(
      parseTurnDiff({
        kind: "text",
        path: "a",
        display: "a",
        before: true,
        after: true,
        coarse: false,
        hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["?bad"] }],
      }),
    ).toBeNull();
    // 负数行号：拒绝。
    expect(
      parseTurnDiff({
        kind: "text",
        path: "a",
        display: "a",
        before: true,
        after: true,
        coarse: false,
        hunks: [{ oldStart: -1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+a"] }],
      }),
    ).toBeNull();
  });
});
