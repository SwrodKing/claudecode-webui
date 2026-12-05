import { describe, expect, it } from "vitest";
import { describeToolInput } from "./toolInput";

/** 与 `useT()` 同签名：测试里固定走中文。 */
const t = (s: string) => s;

describe("describeToolInput", () => {
  // 这就是这次要修的那个 bug：`Read` 的审批卡上原本只有一块
  //   { "file_path": "/vol1/.../EmptyHero.tsx" }
  // ——路径被引号包着、长到折行，而它其实就是一个可点的文件行。
  describe("文件类入参（不再依赖工具名叫什么）", () => {
    it("file_path 走路径行，不是 JSON", () => {
      const parts = describeToolInput({ file_path: "/w/a.md" }, t);
      expect(parts).toEqual([{ kind: "path", key: "file_path", path: "/w/a.md", diff: null }]);
    });

    it("Read / Write / Edit 之外的任何工具，只要有 file_path 就一样渲染", () => {
      // 工具名根本没传进来：这是「形状驱动」的意义所在。
      const parts = describeToolInput({ file_path: "/w/x.ts", offset: 10, limit: 40 }, t);
      expect(parts.map((p) => p.kind)).toEqual(["path", "pills", "pills"]);
    });

    it("path 与 notebook_path 也认", () => {
      expect(describeToolInput({ path: "/w/a" }, t)[0]).toMatchObject({ kind: "path", path: "/w/a" });
      expect(describeToolInput({ notebook_path: "/w/a.ipynb" }, t)[0]).toMatchObject({ kind: "path" });
    });

    it("Edit 的 old/new 走 diff，路径行带增删计数", () => {
      const parts = describeToolInput({ file_path: "/w/a.go", old_string: "a", new_string: "b" }, t);
      expect(parts).toHaveLength(2);
      expect(parts[0]).toMatchObject({ kind: "path", diff: { added: 1, removed: 1 } });
      expect(parts[1]).toMatchObject({ kind: "diff", label: "变更内容" });
    });

    it("Write 的 content 是整份新增", () => {
      const parts = describeToolInput({ file_path: "/w/a.md", content: "x\ny" }, t);
      expect(parts[1]).toMatchObject({ kind: "diff", label: "写入内容", diff: { added: 2, removed: 0 } });
    });

    it("`content` 是 MCP 工具的普通字符串参数时不误判成写入", () => {
      // 没有路径字段时 `content` 不是「写文件的内容」，只按长文本渲染。
      const parts = describeToolInput({ content: "hello" }, t);
      expect(parts).toEqual([{ kind: "text", key: "content", label: "内容", text: "hello" }]);
    });
  });

  describe("命令", () => {
    it("command 走命令区，附加参数翻成胶囊", () => {
      const parts = describeToolInput(
        { command: "ls", description: "看目录", timeout: 300_000, run_in_background: true, dangerouslyDisableSandbox: true },
        t,
      );
      expect(parts).toHaveLength(1);
      expect(parts[0]).toMatchObject({ kind: "command", command: "ls" });
      expect(parts[0].kind === "command" && parts[0].pills.map((p) => p.label)).toEqual([
        "超时 5 分",
        "后台运行",
        "跳出沙箱",
      ]);
      // `description` 已经在标题下面显示过一次，正文里不再重复。
      expect(JSON.stringify(parts)).not.toContain("看目录");
    });

    it("有 skill 时 command 不套终端样式（但仍不丢）", () => {
      const parts = describeToolInput({ skill: "simplify", command: "some/path" }, t);
      expect(parts.some((p) => p.kind === "command")).toBe(false);
      // 它还在，只是按普通字段列出：那是技能自己的入参，不是一条 shell 命令。
      expect(parts[1]).toMatchObject({ kind: "text", key: "command", text: "some/path" });
    });
  });

  describe("技能与计划", () => {
    it("skill + args 走技能块", () => {
      expect(describeToolInput({ skill: "claude-api", args: "写个请求" }, t)).toEqual([
        { kind: "skill", key: "skill", name: "claude-api", args: "写个请求" },
      ]);
    });

    it("plan 走 Markdown", () => {
      expect(describeToolInput({ plan: "# 标题\n正文" }, t)).toEqual([
        { kind: "plan", key: "plan", markdown: "# 标题\n正文" },
      ]);
    });
  });

  describe("兜底：认不出的字段也一个都不丢", () => {
    it("CLI 新增的参数照样渲染成字段与值", () => {
      const parts = describeToolInput({ command: "ls", sandbox_profile: "workspace-write" }, t);
      expect(parts.map((p) => p.kind)).toEqual(["command", "text"]);
      expect(parts[1]).toMatchObject({ label: "sandbox_profile", text: "workspace-write" });
    });

    it("布尔 / 数字 / 数组 / 嵌套对象各有自己的形态", () => {
      const parts = describeToolInput({ replace_all: true, max_results: 5, include: ["a", "b"], extra: { a: 1 } }, t);
      expect(parts.map((p) => p.kind)).toEqual(["pills", "pills", "pills", "json"]);
      expect(parts[0]).toMatchObject({ pills: [{ label: "全部替换" }] });
      expect(parts[2]).toMatchObject({ pills: [{ label: "a" }, { label: "b" }] });
    });

    it("显式 false 不渲染（那是默认行为）", () => {
      expect(describeToolInput({ replace_all: false }, t)).toEqual([]);
    });

    it("超长字符串不整段进 DOM", () => {
      const parts = describeToolInput({ payload: "x".repeat(5000) }, t);
      expect(parts[0]).toMatchObject({ kind: "text" });
      expect(parts[0].kind === "text" && parts[0].text).toBe("（5000 字符，不展开）");
    });

    it("多行字符串按代码块渲染", () => {
      const parts = describeToolInput({ prompt: "第一行\n第二行" }, t);
      expect(parts[0]).toMatchObject({ kind: "code", label: "任务说明" });
    });
  });

  it("空入参给空数组；非对象入参兜底成 JSON", () => {
    expect(describeToolInput(undefined, t)).toEqual([]);
    expect(describeToolInput([1, 2], t)[0]).toMatchObject({ kind: "json" });
  });

  // 截图里的那个真身：一个 MCP 风格的长绝对路径。修好之后它是一条可点的文件行，
  // 宽度由 `ToolFileRow` 的省略号接管，不再折成三行。
  it("长绝对路径不折行、不带引号", () => {
    const path = "/vol1/@appshare/ClaudeCode/dsh-npm/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/EmptyHero.tsx";
    const parts = describeToolInput({ file_path: path }, t);
    expect(parts).toEqual([{ kind: "path", key: "file_path", path, diff: null }]);
  });
});
