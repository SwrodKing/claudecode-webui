import { describe, expect, it } from "vitest";
import { PINNED_COMMANDS, matchCommands, visibleCommands } from "./commands";
import type { CommandInfo } from "../transport/types";

// CLI 回包里那 60 条（2.1.337 实测）压成代表性的几条：
//   - 52 条 builtin：清单随版本漂移，本部署大多无意义
//   - 8 条技能：来自磁盘，**会随用户装/删变**
const cli: CommandInfo[] = [
  { name: "batch", builtin: true, description: "Research and plan a large-scale change" },
  { name: "compact", builtin: true, description: "Free up context by summarizing" },
  { name: "context", builtin: true, description: "Show current context usage" },
  { name: "model", builtin: true, description: "Set the AI model" },
  { name: "usage", builtin: true, description: "Show session cost" },
  { name: "vue-best-practices", description: "Vue guidance" },
  { name: "dataviz", builtin: true, description: "charts" },
];

describe("visibleCommands：内置走白名单，技能走 CLI", () => {
  it("只保留白名单里的内置指令，其余 40+ 条一律不显示", () => {
    const names = visibleCommands(cli, false).map((c) => c.name);
    // batch / model / dataviz 都是 CLI 报的 builtin，但对本部署无意义或有等价入口。
    expect(names).not.toContain("batch");
    expect(names).not.toContain("model");
    expect(names).not.toContain("dataviz");
    expect(names).toEqual(expect.arrayContaining(["compact", "context", "usage"]));
  });

  it("技能来自 CLI（磁盘上的，会变），不能静态化", () => {
    const names = visibleCommands(cli, false).map((c) => c.name);
    expect(names).toContain("vue-best-practices");
  });

  it("极简模式（--bare）下一条都不给——CLI 本身也不认这些", () => {
    // 实测：`--bare` 的 initialize 回包 commands 为空，技能也不加载。
    expect(visibleCommands(cli, true)).toEqual([]);
    expect(visibleCommands([], true)).toEqual([]);
  });

  it("零进程的新对话页（init 还没有）：只剩白名单", () => {
    expect(visibleCommands([], false).map((c) => c.name)).toEqual(PINNED_COMMANDS.map((c) => c.name));
  });

  it("技能与白名单同名时不重复", () => {
    const dup: CommandInfo[] = [{ name: "compact", description: "某个同名技能" }];
    const list = visibleCommands(dup, false);
    expect(list.filter((c) => c.name === "compact")).toHaveLength(1);
    // 保留技能那一份（它带真实描述）。
    expect(list.find((c) => c.name === "compact")?.description).toBe("某个同名技能");
  });
});

describe("PINNED_COMMANDS 的入选约束", () => {
  it("三条都在，且都标 builtin（排序时落在「指令」组）", () => {
    expect(PINNED_COMMANDS.map((c) => c.name)).toEqual(["compact", "context", "usage"]);
    expect(PINNED_COMMANDS.every((c) => c.builtin === true)).toBe(true);
  });

  // 这几条都碰会话 id / 磁盘写 / manager meta，白名单里不能有它们。
  // 每条的理由见 lib/commands.ts 里 PINNED_COMMANDS 上方的注释。
  it("不含碰会话 id 或写磁盘的那几条", () => {
    const names = PINNED_COMMANDS.map((c) => c.name);
    for (const banned of ["clear", "init", "model", "effort", "rename", "config", "mcp"]) {
      expect(names).not.toContain(banned);
    }
  });

  it("`/` 补全能匹配到白名单（空查询列出全部）", () => {
    expect(matchCommands(visibleCommands([], false), "/").map((c) => c.name)).toEqual([
      "compact",
      "context",
      "usage",
    ]);
    expect(matchCommands(visibleCommands([], false), "/co").map((c) => c.name)).toEqual([
      "compact",
      "context",
    ]);
  });
});
