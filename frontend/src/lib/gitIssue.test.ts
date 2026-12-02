import { describe, expect, it } from "vitest";
import { gitIssueCommand, gitIssueOf, gitIssueText } from "./gitIssue";

describe("gitIssueOf", () => {
  it("从 ApiError 的 body 里取出分类", () => {
    expect(
      gitIssueOf({
        error: "fatal: detected dubious ownership in repository at '/x/y'",
        issue: { kind: "dubious", path: "/x/y", detail: "fatal: …" },
      }),
    ).toEqual({ kind: "dubious", path: "/x/y", detail: "fatal: …" });
  });

  // 老后端、非 git 的失败、响应体不是 JSON 都会走到这里：返回 null，界面落到原文。
  it("拿不到分类时返回 null（错误展示不该再抛一次）", () => {
    expect(gitIssueOf(null)).toBeNull();
    expect(gitIssueOf("字符串")).toBeNull();
    expect(gitIssueOf({ error: "只有原文" })).toBeNull();
    expect(gitIssueOf({ issue: {} })).toBeNull();
    expect(gitIssueOf({ issue: { kind: "" } })).toBeNull();
    expect(gitIssueOf({ issue: { kind: 123 } })).toBeNull();
  });

  it("path / detail 缺失时留 undefined，不编造", () => {
    expect(gitIssueOf({ issue: { kind: "not_repo" } })).toEqual({
      kind: "not_repo",
      path: undefined,
      detail: undefined,
    });
  });
});

describe("gitIssueText", () => {
  it("已知种类各给一句人话", () => {
    expect(gitIssueText({ kind: "dubious" })).toContain("属于另一个系统用户");
    expect(gitIssueText({ kind: "not_repo" })).toContain("不在 Git 仓库里");
    expect(gitIssueText({ kind: "index_lock" })).toContain("锁文件");
    expect(gitIssueText({ kind: "dubious" }, "en")).toContain("another system user");
  });

  // 认不出就返回 null，调用方落到原文——糊成「操作失败」会把真正的原因吞掉。
  it("认不出的种类返回 null", () => {
    expect(gitIssueText({ kind: "something_new" })).toBeNull();
  });
});

describe("gitIssueCommand", () => {
  it("dubious 给出可复制的 safe.directory 命令", () => {
    expect(gitIssueCommand({ kind: "dubious", path: "/vol1/1000/workspace/buildbot" })).toBe(
      "git config --global --add safe.directory /vol1/1000/workspace/buildbot",
    );
  });

  // 摘不出路径时用 `*` 通配：指错一个目录比放宽范围更糟，而 safe.directory 本来就支持它。
  // 必须带引号——裸 `*` 会被 shell 展开成当前目录的文件名列表。
  it("路径缺失时退到通配，不指错目录", () => {
    expect(gitIssueCommand({ kind: "dubious" })).toBe("git config --global --add safe.directory '*'");
  });

  // 带空格的路径不加引号，用户复制去执行会被拆成两段，而报错完全指不到这里。
  it("带空格或引号的路径要包一层，否则复制出去执行会失败", () => {
    expect(gitIssueCommand({ kind: "dubious", path: "/vol1/my repo" })).toBe(
      "git config --global --add safe.directory '/vol1/my repo'",
    );
    expect(gitIssueCommand({ kind: "dubious", path: "/vol1/it's" })).toBe(
      "git config --global --add safe.directory '/vol1/it'\\''s'",
    );
  });

  it("其它种类没有命令", () => {
    expect(gitIssueCommand({ kind: "not_repo" })).toBeNull();
    expect(gitIssueCommand({ kind: "index_lock" })).toBeNull();
  });
});
