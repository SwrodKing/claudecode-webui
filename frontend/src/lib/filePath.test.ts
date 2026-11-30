import { describe, expect, it } from "vitest";
import { absolutePath, baseName, relativeToWorkspace, withinWorkspace } from "./filePath";
import { formatBytes } from "./workspace";

const CWD = "/vol1/ws/project";

describe("relativeToWorkspace", () => {
  it("去掉工作区前缀，保留剩下的相对路径", () => {
    expect(relativeToWorkspace(`${CWD}/backend/config.go`, CWD)).toBe("backend/config.go");
  });

  it("工作区本身显示成 .", () => {
    expect(relativeToWorkspace(CWD, CWD)).toBe(".");
  });

  it("末尾带斜杠的工作区根也能匹配", () => {
    expect(relativeToWorkspace(`${CWD}/a.ts`, `${CWD}/`)).toBe("a.ts");
  });

  it("工作区外的绝对路径原样保留（前缀是「它不在这里」的唯一提示）", () => {
    expect(relativeToWorkspace("/etc/nginx/nginx.conf", CWD)).toBe("/etc/nginx/nginx.conf");
    // 前缀只是字符串相似，不是同一棵目录树。
    expect(relativeToWorkspace(`${CWD}-other/a.ts`, CWD)).toBe(`${CWD}-other/a.ts`);
  });

  it("相对路径保持原样，不折出假的工作区路径", () => {
    expect(relativeToWorkspace("backend/config.go", CWD)).toBe("backend/config.go");
    expect(relativeToWorkspace("../sibling/a.ts", CWD)).toBe("../sibling/a.ts");
  });

  it("没有工作区时原样返回", () => {
    expect(relativeToWorkspace("/a/b.ts", "")).toBe("/a/b.ts");
    expect(relativeToWorkspace("", CWD)).toBe("");
  });
});

describe("withinWorkspace", () => {
  it("工作区内为真（含根本身）", () => {
    expect(withinWorkspace(`${CWD}/a.ts`, CWD)).toBe(true);
    expect(withinWorkspace(CWD, CWD)).toBe(true);
    // 相对路径按 cwd 解析，天然在工作区内。
    expect(withinWorkspace("a.ts", CWD)).toBe(true);
  });

  it("工作区外为假", () => {
    expect(withinWorkspace("/etc/passwd", CWD)).toBe(false);
    expect(withinWorkspace(`${CWD}-other/a.ts`, CWD)).toBe(false);
    expect(withinWorkspace("/a.ts", "")).toBe(false);
    expect(withinWorkspace("", CWD)).toBe(false);
  });
});

describe("absolutePath", () => {
  it("相对路径按 cwd 拼成绝对路径", () => {
    expect(absolutePath("backend/a.ts", CWD)).toBe(`${CWD}/backend/a.ts`);
  });

  it("消掉 . 与 ..（越出工作区之后不留一串 ../../）", () => {
    expect(absolutePath("../../logs/app.log", "/vol1/ws/project/a/b")).toBe("/vol1/ws/project/logs/app.log");
    expect(absolutePath("./a/./b.ts", CWD)).toBe(`${CWD}/a/b.ts`);
  });

  it("绝对路径原样归一", () => {
    expect(absolutePath("/etc/nginx/./nginx.conf", CWD)).toBe("/etc/nginx/nginx.conf");
  });

  it("既不是绝对路径又没有 cwd 时返回空串", () => {
    expect(absolutePath("a.ts", "")).toBe("");
    expect(absolutePath("", CWD)).toBe("");
  });
});

describe("baseName", () => {
  it("取文件名", () => {
    expect(baseName("/a/b/c.go")).toBe("c.go");
    expect(baseName("c.go")).toBe("c.go");
  });
});

describe("体积文案（复用 lib/workspace.formatBytes）", () => {
  it("按 B / KB / MB 给，未知时为空串（不写 0）", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(20 * 1024)).toBe("20 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(undefined)).toBe("");
    expect(formatBytes(-1)).toBe("");
  });
});
