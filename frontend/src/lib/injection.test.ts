// 上下文注入折成**至多三行**：MCP 说明 / 技能清单 / 项目说明文件。其余不渲染。
//
// 取舍见 `lib/injection.ts` 的注释。这里钉住四条最容易退化的口径：
// 只有这三类、固定顺序、空的类型不出现、同一类型合并去重。
import { describe, expect, it } from "vitest";
import { INJECT_STANDALONE, injectRowGroups, isStandaloneInjection, stripSystemReminder } from "./injection";
import type { InjectItem } from "./model";

const item = (over: Partial<InjectItem> = {}): InjectItem => ({
  id: "i",
  seq: 0,
  ts: 0,
  kind: "inject",
  injectType: "environment",
  size: 100,
  ...over,
});

describe("isStandaloneInjection", () => {
  it("只有三类单独成行", () => {
    expect([...INJECT_STANDALONE]).toEqual(["mcp_instructions_delta", "skill_listing", "instructions"]);
    for (const type of INJECT_STANDALONE) {
      expect(isStandaloneInjection(item({ injectType: type })), type).toBe(true);
    }
    // 子代理清单**不在**里面：那 5 个类型是 CLI 内置的、每条会话都一样，
    // 说它等于什么都没说。
    for (const type of ["environment", "date", "task_reminder", "agent_listing_delta", "sandbox_instructions"]) {
      expect(isStandaloneInjection(item({ injectType: type })), type).toBe(false);
    }
  });
});

describe("injectRowGroups", () => {
  it("其余类型**完全不渲染**（不折成「其余 N 项」）", () => {
    const groups = injectRowGroups([
      item({ id: "a", injectType: "environment" }),
      item({ id: "b", injectType: "date" }),
      item({ id: "c", injectType: "hook_additional_context" }),
    ]);
    expect(groups).toEqual([]);
  });

  it("固定顺序：不按落盘先后（谁先写是 CLI 的实现细节）", () => {
    // 同一轮里两者先后落盘，界面上每次打开顺序都不一样会让人以为是不同东西。
    const groups = injectRowGroups([
      item({ id: "a", injectType: "skill_listing", names: ["x"] }),
      item({ id: "b", injectType: "mcp_instructions_delta", names: ["y"] }),
    ]);
    expect(groups.map((g) => g.type)).toEqual(["mcp_instructions_delta", "skill_listing"]);
  });

  it("空的类型不出现（不为凑数画空行）", () => {
    const groups = injectRowGroups([item({ injectType: "skill_listing", names: ["x"] })]);
    expect(groups).toHaveLength(1);
    expect(groups[0].type).toBe("skill_listing");
  });

  it("同一类型来了两条时合成一行，名单去重", () => {
    const groups = injectRowGroups([
      item({ id: "a", injectType: "skill_listing", names: ["x", "y"] }),
      item({ id: "b", injectType: "skill_listing", names: ["y", "z"] }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].names).toEqual(["x", "y", "z"]);
    expect(groups[0].items).toHaveLength(2);
  });

  it("十项首轮装配只出三行", () => {
    const groups = injectRowGroups([
      item({ id: "a", injectType: "environment" }),
      item({ id: "b", injectType: "model" }),
      item({ id: "c", injectType: "mcp_instructions_delta", names: ["ccweb-browser"] }),
      item({ id: "d", injectType: "skill_listing", names: ["x", "y"] }),
      item({ id: "e", injectType: "instructions", names: ["/w/AGENTS.md"] }),
      item({ id: "f", injectType: "agent_listing_delta", names: ["claude"] }),
      item({ id: "g", injectType: "session_context" }),
      item({ id: "h", injectType: "date" }),
      item({ id: "i", injectType: "remote_session_change" }),
      item({ id: "j", injectType: "deferred_tools_delta" }),
    ]);
    expect(groups.map((g) => g.type)).toEqual(["mcp_instructions_delta", "skill_listing", "instructions"]);
  });

  it("空输入产出空数组", () => {
    expect(injectRowGroups([])).toEqual([]);
  });
});

describe("stripSystemReminder", () => {
  it("剥掉首尾那一对包裹，留里面的 Markdown", () => {
    expect(stripSystemReminder("<system-reminder>\n# 标题\n\n正文\n</system-reminder>")).toBe("# 标题\n\n正文");
  });

  it("没有包裹时原样返回（老数据 / 别的形态）", () => {
    expect(stripSystemReminder("# 标题\n正文")).toBe("# 标题\n正文");
  });

  it("只剥首尾那一对，正文内部的同名标签留着", () => {
    // AGENTS.md 里就有讲这套机制的文字；全局替换会把正文吃掉。
    const text = "<system-reminder>\n提到 <system-reminder> 的正文\n</system-reminder>";
    expect(stripSystemReminder(text)).toBe("提到 <system-reminder> 的正文");
  });
});
