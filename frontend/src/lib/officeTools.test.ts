import { describe, expect, it } from "vitest";
import type { ToolItem } from "./model";
import {
  OFFICE_TOOLS,
  SCHEDULE_TOOLS,
  describeScheduleRule,
  isOfficeTool,
  isScheduleTool,
  officeEnvVerdictOf,
  officeFormatOf,
  officeKindOf,
  officeOptionsOf,
  officeOutputOf,
  officePathOf,
  officeRenderedCount,
  officeUnknownOf,
  parseScheduleList,
  scheduleActionOf,
  scheduleCountOf,
  scheduleIdOf,
  scheduleNameOf,
  scheduleOptionsOf,
  schedulePromptOf,
  scheduleRuleOf,
} from "./officeTools";

function tool(name: string, input: unknown = {}, over: Partial<ToolItem> = {}): ToolItem {
  return { id: "i1", seq: 0, ts: 0, kind: "tool", toolUseId: "tu1", name, input, ...over };
}

describe("工具归属", () => {
  it("只认本项目的这八个全名", () => {
    expect(isOfficeTool(OFFICE_TOOLS.render)).toBe(true);
    expect(isOfficeTool(SCHEDULE_TOOLS.list)).toBe(false);
    // 第三方 MCP 的同名工具不是自家的。
    expect(isOfficeTool("mcp__other__office_render")).toBe(false);
    expect(isScheduleTool(SCHEDULE_TOOLS.create)).toBe(true);
    expect(isScheduleTool("mcp__ccweb-schedule__schedule_list")).toBe(false);
  });
});

describe("office_*", () => {
  it("路径与产物类型", () => {
    const created = tool(OFFICE_TOOLS.create, { kind: "docx", path: "/w/report.docx" });
    expect(officeKindOf(created)).toBe("docx");
    expect(officePathOf(created)).toBe("/w/report.docx");
    expect(officeFormatOf(tool(OFFICE_TOOLS.convert, { path: "/w/a.docx", format: "pdf" }))).toBe("pdf");
  });

  // 转换 / 重算的输出是**后端临时文件**：转换那条结果里没有路径，重算那条有（带引号）。
  it("重算能从结果里读回临时文件路径，转换读不出就不猜", () => {
    const recalc = tool(OFFICE_TOOLS.recalculate, { path: "/w/a.xlsx" }, { result: '已重算：a.xlsx 的公式结果已刷新，输出为临时文件 "/tmp/out.xlsx"。' });
    expect(officeOutputOf(recalc)).toBe("/tmp/out.xlsx");
    const convert = tool(OFFICE_TOOLS.convert, { path: "/w/a.docx", format: "pdf" }, { result: "已转换：a.docx → pdf（12 KB）。" });
    expect(officeOutputOf(convert)).toBe("");
  });

  it("渲染张数与 env 结论", () => {
    expect(officeRenderedCount(tool(OFFICE_TOOLS.render, {}, { result: "已渲染 3 张图（文档共 5 页）：第 1 页（1240x1754）" }))).toBe(3);
    const ready = "Office 工具链状态\n\n结论：生成 + 查看 + 转格式都能做。";
    expect(officeEnvVerdictOf(tool(OFFICE_TOOLS.env, {}, { result: ready }))).toBe("ready");
    expect(
      officeEnvVerdictOf(tool(OFFICE_TOOLS.env, {}, { result: "结论：能看 / 转已有文档，但生成不了新文档（Python 库没装）。" })),
    ).toBe("view-only");
    expect(officeEnvVerdictOf(tool(OFFICE_TOOLS.env, {}, { result: "还没跑完" }))).toBe("unknown");
  });

  it("调参行不含路径与内容段", () => {
    const render = tool(OFFICE_TOOLS.render, { path: "/w/a.pptx", pages: [1, 2], dpi: 110 });
    expect(officeOptionsOf(render).map((o) => o.key)).toEqual(["pages", "dpi"]);
    const create = tool(OFFICE_TOOLS.create, { kind: "docx", path: "/w/a.docx", title: "周报", blocks: [] });
    expect(officeOptionsOf(create)).toEqual([]);
  });

  it("schema 之外的字段折成 JSON", () => {
    expect(officeUnknownOf(tool(OFFICE_TOOLS.render, { path: "/w/a.pdf", future: true }))).toContain("future");
    expect(officeUnknownOf(tool(OFFICE_TOOLS.render, { path: "/w/a.pdf" }))).toBe("");
  });
});

describe("schedule_*", () => {
  it("名称、id、动作、规则", () => {
    const create = tool(SCHEDULE_TOOLS.create, { name: "每日巡检", prompt: "看看磁盘", rule: { kind: "daily", time: "09:00" } });
    expect(scheduleNameOf(create)).toBe("每日巡检");
    expect(schedulePromptOf(create)).toBe("看看磁盘");
    expect(describeScheduleRule(scheduleRuleOf(create))).toBe("每天 09:00");

    const edit = tool(SCHEDULE_TOOLS.edit, { id: "abc", action: "pause" });
    expect(scheduleIdOf(edit)).toBe("abc");
    expect(scheduleActionOf(edit)).toBe("pause");
    expect(scheduleRuleOf(edit)).toBeNull();
  });

  // 入参里的规则常常只给 kind + 一两个字段，摘要不能拼出「每天 」这种残句。
  it("规则摘要按给定字段拼，缺字段不留空档", () => {
    expect(describeScheduleRule({ kind: "minutes", interval: 30 })).toBe("每 30 分钟");
    expect(describeScheduleRule({ kind: "once", at: "2026-12-20T09:00:00+08:00" })).toBe("仅一次 2026-12-20T09:00:00+08:00");
    expect(describeScheduleRule({ kind: "cron", cron: "0 9 * * 1-5" })).toBe("自定义 0 9 * * 1-5");
    expect(describeScheduleRule(null)).toBe("");
  });

  it("参数行不含名称 / 规则 / 指令", () => {
    const opts = scheduleOptionsOf(
      tool(SCHEDULE_TOOLS.create, {
        name: "巡检",
        prompt: "看看磁盘",
        rule: { kind: "daily", time: "09:00" },
        target: "new-each",
        permission_mode: "readOnly",
      }),
    );
    expect(opts).toEqual([
      { key: "target", value: "new-each" },
      { key: "permission_mode", value: "readOnly" },
    ]);
  });
});

// 后端 `scheduleList` 的真实形状（`- id X｜名称｜状态｜规则｜下次 时间[｜…]`）。
const LIST_RESULT = `共 2 条自动化任务：

- id s-1｜每日巡检｜已开启｜每天 09:00｜下次 2026-12-20 09:00｜模型 wb2api/cn:ds｜权限 readOnly
- id s-2｜周报｜已暂停｜每周 1 09:00｜下次 —`;

describe("schedule_list 解析", () => {
  it("逐条拆出 id / 名称 / 状态 / 规则 / 下次 / 其余", () => {
    const rows = parseScheduleList(LIST_RESULT);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: "s-1", name: "每日巡检", status: "已开启", rule: "每天 09:00", next: "2026-12-20 09:00" });
    expect(rows[0]?.rest).toEqual(["模型 wb2api/cn:ds", "权限 readOnly"]);
    expect(rows[1]).toMatchObject({ id: "s-2", status: "已暂停", next: "—" });
  });

  it("条数取头部那句（比重扫行数可靠）", () => {
    expect(scheduleCountOf(tool(SCHEDULE_TOOLS.list, {}, { result: LIST_RESULT }))).toBe(2);
    expect(scheduleCountOf(tool(SCHEDULE_TOOLS.list, {}, { result: "当前没有任何自动化任务。" }))).toBe(0);
  });

  it("认不出的文本给空清单，不猜", () => {
    expect(parseScheduleList("出错了")).toEqual([]);
    expect(parseScheduleList(undefined)).toEqual([]);
  });
});
