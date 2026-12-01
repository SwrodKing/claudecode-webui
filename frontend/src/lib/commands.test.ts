import { describe, expect, it } from "vitest";
import { commandKind, commandQuery, matchCommands, sortSkillsFirst, userCommands } from "./commands";
import { commandsChanged } from "./normalize";
import type { CommandInfo } from "../transport/types";

const command = (name: string): CommandInfo => ({ name, description: `${name} 的说明` });

const LIST: CommandInfo[] = [
  command("compact"),
  command("cost-report"),
  command("model"),
  command("context"),
];

describe("commandQuery", () => {
  it("整条正文是 /名字 时返回查询串", () => {
    expect(commandQuery("/")).toBe("");
    expect(commandQuery("/co")).toBe("co");
  });

  it("敲出空格就不再是补全：那已经是在发指令了", () => {
    expect(commandQuery("/compact ")).toBeUndefined();
    expect(commandQuery("/compact 额外参数")).toBeUndefined();
  });

  it("不在行首的 / 与普通正文都不触发", () => {
    expect(commandQuery("看看 /compact")).toBeUndefined();
    expect(commandQuery("https://example.com")).toBeUndefined();
    expect(commandQuery("")).toBeUndefined();
  });
});

describe("matchCommands", () => {
  it("空查询给全部指令（与「+ → 指令」看到的是同一份）", () => {
    expect(matchCommands(LIST, "/")).toEqual(LIST);
  });

  it("前缀命中排在全量子串命中之前", () => {
    // `co` 想找的是 compact；cost-report / context 是子串命中，不能排在它前面。
    expect(matchCommands(LIST, "/co").map((c) => c.name)).toEqual(["compact", "cost-report", "context"]);
  });

  it("两组内部保持 CLI 给的顺序", () => {
    expect(matchCommands(LIST, "/con").map((c) => c.name)).toEqual(["context"]);
  });

  it("没有命中时给空数组", () => {
    expect(matchCommands(LIST, "/zzz")).toEqual([]);
  });

  it("不截断：指令再多也全给", () => {
    const many = Array.from({ length: 40 }, (_, i) => command(`cmd-${i}`));
    expect(matchCommands(many, "/")).toHaveLength(40);
    expect(matchCommands(many, "/cmd")).toHaveLength(40);
  });

  it("不是补全状态时给空数组", () => {
    expect(matchCommands(LIST, "/compact ")).toEqual([]);
    expect(matchCommands(LIST, "普通正文")).toEqual([]);
  });

  // CLI 的 initialize 回包会带上它自己 isHidden 的内部命令（2.1.329 实测：
  // `__remote-workflow`，描述写着 "server-launched sessions only"）。它们只该由
  // 服务端下发的会话调用，用户在这边敲出来做的是另一件事。
  it("不列 CLI 自己的内部命令（`__` 前缀）", () => {
    const withInternal = [...LIST, command("__remote-workflow")];
    expect(matchCommands(withInternal, "/").map((c) => c.name)).toEqual(LIST.map((c) => c.name));
    expect(matchCommands(withInternal, "/__")).toEqual([]);
    expect(matchCommands(withInternal, "/remote")).toEqual([]);
  });
});

describe("userCommands", () => {
  it("滤掉 `__` 前缀的内部命令，其余原样保留（顺序不变）", () => {
    const all = [command("compact"), command("__remote-workflow"), command("model")];
    expect(userCommands(all).map((c) => c.name)).toEqual(["compact", "model"]);
  });
});

describe("commandKind / sortSkillsFirst", () => {
  // 判据只看 CLI 的 `builtin` 字段：`~/.claude/skills`、`.claude/commands` 来的条目
  // 没有这个字段（2.1.333 实测），内置命令都带 `true`。
  const builtin = (name: string): CommandInfo => ({ name, description: `${name} 的说明`, builtin: true });

  it("builtin 为真算内置，缺字段算技能", () => {
    expect(commandKind({ name: "compact", builtin: true })).toBe("builtin");
    expect(commandKind({ name: "my-skill" })).toBe("skill");
    // `builtin: false` 与缺字段同义：都不是 CLI 内置。
    expect(commandKind({ name: "my-skill", builtin: false })).toBe("skill");
  });

  it("技能排在内置之前，各自保持原顺序", () => {
    const all = [builtin("compact"), command("my-skill"), builtin("model"), command("another-skill")];
    expect(sortSkillsFirst(all).map((c) => c.name)).toEqual([
      "my-skill",
      "another-skill",
      "compact",
      "model",
    ]);
  });

  it("`/` 补全的分组不改变「有没有这一条」，只改顺序", () => {
    const all = [builtin("compact"), command("my-skill"), builtin("model")];
    expect(matchCommands(all, "/").map((c) => c.name)).toEqual(["my-skill", "compact", "model"]);
    // 前缀命中仍然优先于子串命中，分组不能把它压下去。
    expect(matchCommands(all, "/mod").map((c) => c.name)).toEqual(["model"]);
  });

  // 会话中途装机能不能分组，取决于 `commands_changed` 那一帧有没有 `builtin`：
  // 它和 `initialize` 出自 CLI 的同一个构造函数（`Va()` 里的 `Pu()`），所以字段一致。
  // 这条用例钉住「解析出来的那一份照旧带着 builtin，分组不需要第二条判据」。
  it("中途 commands_changed 换过列表之后，分组仍然只看 builtin", () => {
    const fresh = commandsChanged({
      type: "system",
      subtype: "commands_changed",
      commands: [
        { name: "late-skill", description: "中途装的" },
        { name: "clear", builtin: true },
      ],
    });
    expect(fresh).toBeDefined();
    expect(sortSkillsFirst(fresh!).map((c) => c.name)).toEqual(["late-skill", "clear"]);
  });
});
