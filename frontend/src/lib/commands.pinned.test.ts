import { describe, expect, it } from "vitest";
import { PINNED_COMMANDS, diskSkillCommands, matchCommands, visibleCommands } from "./commands";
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

  it("指令在前、技能在后（对齐 DSH 的第一屏）", () => {
    // 技能常常带名字前缀（`vue-` / `vercel-`），排在前面时会把三条内置整个挤出一屏。
    expect(visibleCommands(cli, false).map((c) => c.name)).toEqual([
      "compact",
      "context",
      "usage",
      "goal",
      "vue-best-practices",
    ]);
  });
});

describe("visibleCommands：没有 CLI 进程时用磁盘技能兜底", () => {
  const disk: CommandInfo[] = [
    { name: "vue-best-practices", description: "Vue guidance" },
    { name: "vue-testing-best-practices", description: "Vue testing" },
  ];

  it("init 还没有（新对话页 / 刚打开的历史对话）时列出磁盘技能", () => {
    // 回归：以前这里只剩三条内置指令，用户会以为技能丢了（截图报的就是这个）。
    expect(visibleCommands(undefined, false, disk).map((c) => c.name)).toEqual([
      "compact",
      "context",
      "usage",
      "goal",
      "vue-best-practices",
      "vue-testing-best-practices",
    ]);
  });

  it("有 CLI 回包时一律以 CLI 为准，磁盘那份不参与", () => {
    // CLI 才知道插件技能、MCP 提示词、`skillOverrides` 关掉了哪些；拿磁盘去补会补出
    // 点不动的行。这里 CLI 只报一条技能，磁盘那条多的就不能出现。
    const names = visibleCommands([{ name: "from-cli-skill", description: "" }], false, disk).map((c) => c.name);
    expect(names).toContain("from-cli-skill");
    expect(names).not.toContain("vue-best-practices");
  });

  it("CLI 回了内置、但没回技能（技能全关）时也不拿磁盘补", () => {
    // `--bare` 之外的另一种情形：CLI 正常起来了但一条技能都没加载（被 skillOverrides
    // 关掉、或项目里本来没有）。这时磁盘上还躺着文件，以磁盘补就是「列出来点不动」。
    const names = visibleCommands(cli, false, disk).map((c) => c.name);
    expect(names).not.toContain("vue-testing-best-practices");
  });

  it("极简模式下磁盘兜底也不生效——CLI 根本不认这些指令", () => {
    expect(visibleCommands(undefined, true, disk)).toEqual([]);
  });

  it("磁盘技能与白名单同名时不重复", () => {
    const list = visibleCommands(undefined, false, [{ name: "compact", description: "同名技能" }]);
    expect(list.filter((c) => c.name === "compact")).toHaveLength(1);
  });
});

describe("diskSkillCommands：/api/skills 的条目折成菜单项", () => {
  it("只取名字与描述，且不带 builtin（否则会被分到「指令」组）", () => {
    const out = diskSkillCommands([{ name: "vue-best-practices", description: "Vue 指导" }]);
    expect(out).toEqual([{ name: "vue-best-practices", description: "Vue 指导" }]);
    expect(out[0].builtin).toBeUndefined();
  });

  it("跳过读不出来的（invalid）——CLI 自己也不会加载它", () => {
    const out = diskSkillCommands([
      { name: "good", description: "ok" },
      { name: "broken", description: "", invalid: "SKILL.md 是符号链接" },
    ]);
    expect(out.map((c) => c.name)).toEqual(["good"]);
  });

  it("同名去重（个人 / synced / 项目三处可能撞名）", () => {
    const out = diskSkillCommands([
      { name: "dup", description: "个人" },
      { name: "dup", description: "项目" },
    ]);
    expect(out).toHaveLength(1);
    // 后出现的覆盖先出现的：调用方按 personal → synced → project 排，项目最具体。
    expect(out[0].description).toBe("项目");
  });

  it("空描述给 undefined 而不是空串（菜单据此不画那一段）", () => {
    expect(diskSkillCommands([{ name: "no-desc", description: "" }])[0].description).toBeUndefined();
  });
});

describe("PINNED_COMMANDS 的入选约束", () => {
  it("四条都在，且都标 builtin（排序时落在「指令」组）", () => {
    expect(PINNED_COMMANDS.map((c) => c.name)).toEqual(["compact", "context", "usage", "goal"]);
    expect(PINNED_COMMANDS.every((c) => c.builtin === true)).toBe(true);
  });

  it("`goal` 不带 argumentHint——菜单里那一列是给「还有别的参数要填」的命令用的", () => {
    // CLI 原字段是 `[<condition> | clear]`，摆在 `/goal` 后面只是噪音：用户点它之后
    // 自然会在输入框里写条件。
    expect(PINNED_COMMANDS.find((c) => c.name === "goal")?.argumentHint).toBeUndefined();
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
      "goal",
    ]);
    expect(matchCommands(visibleCommands([], false), "/co").map((c) => c.name)).toEqual([
      "compact",
      "context",
    ]);
  });
});
