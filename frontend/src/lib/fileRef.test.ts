import { describe, expect, it } from "vitest";
import { fileRefScope, isLinkableFile, parseFileRef, resolveProducedFileRef } from "./fileRef";

const CWD = "/data/ws";

describe("parseFileRef", () => {
  it("相对路径归一化成工作区相对写法", () => {
    expect(parseFileRef("src/a.ts", CWD)).toEqual({ rel: "src/a.ts" });
    expect(parseFileRef("./src//a.ts", CWD)).toEqual({ rel: "src/a.ts" });
    expect(parseFileRef("src/../a.ts", CWD)).toEqual({ rel: "a.ts" });
  });

  it("工作区内的绝对路径换算成相对路径", () => {
    expect(parseFileRef(`${CWD}/src/a.ts`, CWD)).toEqual({ rel: "src/a.ts" });
  });

  it("去掉行号后缀（:行 / :行:列 / :起始-结束 / #L行）", () => {
    expect(parseFileRef("src/a.ts:12", CWD)).toEqual({ rel: "src/a.ts", line: 12 });
    expect(parseFileRef("src/a.ts:12:3", CWD)).toEqual({ rel: "src/a.ts", line: 12 });
    expect(parseFileRef("src/a.ts:12-20", CWD)).toEqual({ rel: "src/a.ts", line: 12 });
    expect(parseFileRef("src/a.ts#L12", CWD)).toEqual({ rel: "src/a.ts", line: 12 });
    expect(parseFileRef("src/a.ts#L12-L20", CWD)).toEqual({ rel: "src/a.ts", line: 12 });
  });

  it("认没有扩展名的常见文件与点文件", () => {
    expect(parseFileRef("Makefile", CWD)).toEqual({ rel: "Makefile" });
    expect(parseFileRef(".gitignore", CWD)).toEqual({ rel: ".gitignore" });
  });

  it("拒绝不在工作区的绝对路径与 .. 逃逸", () => {
    expect(parseFileRef("/etc/passwd", CWD)).toBeUndefined();
    expect(parseFileRef("../secret.ts", CWD)).toBeUndefined();
    expect(parseFileRef("src/../../secret.ts", CWD)).toBeUndefined();
  });

  it("拒绝协议、空白、括号等代码片段", () => {
    for (const raw of [
      "",
      "  ",
      "https://example.com/a.ts",
      "data:text/plain,a.ts",
      "src/a.ts ",
      "go test ./...",
      "useState",
      "foo()",
      "process.env",
      "src/",
      "~/notes.md",
      "a.ts:abc",
    ]) {
      expect(parseFileRef(raw, CWD)).toBeUndefined();
    }
  });

  it("没有 cwd 时不解析", () => {
    expect(parseFileRef("src/a.ts", "")).toBeUndefined();
  });
});


describe("isLinkableFile", () => {
  it("文档 / 图片 / 音视频 / 归档可链接", () => {
    for (const p of ["README.md", "docs/guide.md", "report.pdf", "deck.pptx", "sheet.xlsx", "a.png", "clip.mp4", "bundle.zip"]) {
      expect(isLinkableFile(p)).toBe(true);
    }
  });

  it("源码 / 配置 / 脚本 / 样式 / 标记 / 构建文件不自动识别", () => {
    for (const p of [
      "src/a.ts", "src/a.tsx", "main.go", "app.py", "index.js", "package.json", "tsconfig.json",
      "config.yaml", "styles.css", "index.html", "run.sh", "Makefile", "Dockerfile", ".gitignore",
    ]) {
      expect(isLinkableFile(p)).toBe(false);
    }
  });
});

describe("resolveProducedFileRef（DSH 本轮产物过滤）", () => {
  const allowed = new Set(["docs/guide.md", "assets/logo.png"]);

  it("精确路径命中本轮产物", () => {
    expect(resolveProducedFileRef("docs/guide.md", CWD, allowed)).toEqual({ rel: "docs/guide.md" });
    expect(resolveProducedFileRef("docs/guide.md:12", CWD, allowed)).toEqual({ rel: "docs/guide.md", line: 12 });
  });

  it("裸文件名按唯一 basename 回查", () => {
    expect(resolveProducedFileRef("guide.md", CWD, allowed)).toEqual({ rel: "docs/guide.md" });
  });

  it("同名两个以上不猜", () => {
    const dup = new Set(["docs/a.md", "other/a.md"]);
    expect(resolveProducedFileRef("a.md", CWD, dup)).toBeUndefined();
  });

  it("不在本轮产物里的文件不识别", () => {
    expect(resolveProducedFileRef("docs/other.md", CWD, allowed)).toBeUndefined();
  });

  it("代码文件即使被塞进 scope 也不识别", () => {
    expect(resolveProducedFileRef("src/a.ts", CWD, new Set(["src/a.ts"]))).toBeUndefined();
  });
});

describe("fileRefScope", () => {
  it("归一化路径、只保留工作区内且非代码的文件", () => {
    const scope = fileRefScope(
      ["docs/guide.md", `${CWD}/assets/logo.png`, "src/a.ts", "/etc/passwd", "Makefile"],
      CWD,
    );
    expect([...scope].sort()).toEqual(["assets/logo.png", "docs/guide.md"]);
  });

  it("没有 cwd 时返回空集合", () => {
    expect(fileRefScope(["docs/guide.md"], "").size).toBe(0);
  });
});
