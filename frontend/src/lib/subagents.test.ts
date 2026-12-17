import { describe, expect, it } from "vitest";
import { applyCLI } from "./normalize";
import { subagentsOnly } from "./backgroundTasks";
import {
  subagentStatusOf,
  endedElapsed,
  mergeSubagentChat,
  runningSubagents,
  subagentElapsed,
  subagentEntries,
  subagentLabel,
  subagentLastAction,
  subagentProgressLine,
  subagentTokensUsed,
  subagentTypeLabel,
  type SubagentEntry,
} from "./subagents";
import { toolLabel } from "./tools";
import type { Item, ToolItem } from "./model";

const zh = (zhText: string) => zhText;

function tool(over: Partial<ToolItem>): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Agent",
    input: {},
    ...over,
  };
}

const items: Item[] = [
  tool({
    id: "i1",
    toolUseId: "tu1",
    subagent: { taskId: "t1", agentId: "a1", description: "先看代码", type: "Explore", status: "completed" },
  }),
  tool({
    id: "i2",
    toolUseId: "tu2",
    subagent: { taskId: "t2", agentId: "a2", type: "general-purpose", status: "running" },
  }),
  // 同一个 agent 的重复卡片不重复列出。
  tool({
    id: "i3",
    toolUseId: "tu3",
    subagent: { taskId: "t1", agentId: "a1", description: "先看代码", status: "completed" },
  }),
  { id: "i4", seq: 4, ts: 0, kind: "user", text: "hi" },
];

describe("subagentEntries", () => {
  it("按启动顺序列出、去重、缺描述时回落类型", () => {
    const entries = subagentEntries(items);
    expect(entries.map((e) => e.agentId)).toEqual(["a1", "a2"]);
    expect(entries[0].label).toBe("先看代码");
    expect(entries[1].label).toBe("general-purpose");
  });

  it("没有子代理时返回空数组", () => {
    expect(subagentEntries([{ id: "u", seq: 0, ts: 0, kind: "user", text: "hi" }])).toEqual([]);
  });

  it("按 id 找标签，找不到返回 undefined", () => {
    expect(subagentLabel(items, "a2")).toBe("general-purpose");
    expect(subagentLabel(items, "nope")).toBeUndefined();
  });

  it("统计运行中的数量", () => {
    expect(runningSubagents(subagentEntries(items))).toBe(1);
  });
});

describe("subagentElapsed（列表里的运行时间）", () => {
  const entry = (over: Partial<SubagentEntry>): SubagentEntry => ({
    agentId: "a",
    taskId: "a",
    label: "a",
    status: "running",
    ...over,
  });

  it("运行中按墙钟算：CLI 的 duration_ms 不会每帧都来，只认它会停住", () => {
    const e = entry({ status: "running", startedAt: 1_000, usage: { totalTokens: 10, toolUses: 1, durationMs: 2_000 } });
    expect(subagentElapsed(e, 9_000)).toBe(8_000);
  });

  it("结束后优先用 CLI 的 usage.durationMs", () => {
    const e = entry({
      status: "completed",
      startedAt: 1_000,
      finishedAt: 9_000,
      usage: { totalTokens: 10, toolUses: 1, durationMs: 5_000 },
    });
    expect(subagentElapsed(e, 20_000)).toBe(5_000);
  });

  it("没有 usage 时退回收尾 - 启动（转录回放只有这两个时间戳）", () => {
    const e = entry({ status: "completed", startedAt: 1_000, finishedAt: 6_500 });
    expect(subagentElapsed(e, 20_000)).toBe(5_500);
  });

  it("什么都没有时不编一个数", () => {
    expect(subagentElapsed(entry({ status: "stopped" }), 20_000)).toBeUndefined();
  });

  // 后台子代理的 tool_result 只是启动回执：doneAt 几乎等于启动时刻。
  // 拿它算会得到「0s」，那是个假耗时（截图复现过）。
  it("后台子代理没有真实收尾时刻时宁可不显示，也不给 0s", () => {
    const e = entry({ status: "completed", background: true, startedAt: 1_000, finishedAt: 1_005 });
    expect(subagentElapsed(e, 99_000)).toBeUndefined();
  });

  it("恢复出转录里的收尾时刻后按它算（重启后）", () => {
    const e = entry({
      status: "completed",
      background: true,
      startedAt: 1_000,
      finishedAt: 1_005,
      endedAt: 28_000,
      usage: { totalTokens: 47_200 },
    });
    expect(subagentElapsed(e, 99_000)).toBe(27_000);
  });
});

describe("subagentEntries 回放兜底", () => {
  // 重启后回放主转录：没有 task_started，description 只能从 Agent 的入参里取。
  it("subagent 没有描述时回落 tool_use 入参的 description / subagent_type", () => {
    const replayed: Item[] = [
      {
        id: "r1",
        seq: 0,
        ts: 0,
        kind: "tool",
        toolUseId: "tu9",
        name: "Agent",
        input: { description: "加权随机待办生成器", prompt: "p", subagent_type: "general-purpose" },
        result: "agentId: a9 (use SendMessage)",
        subagent: { taskId: "a9", agentId: "a9", status: "completed" },
      },
    ];
    const [entry] = subagentEntries(replayed);
    expect(entry.label).toBe("加权随机待办生成器");
    expect(entry.type).toBe("general-purpose");
  });

  it("入参也没有描述时才回落到 agent id", () => {
    const bare: Item[] = [
      {
        id: "r2",
        seq: 0,
        ts: 0,
        kind: "tool",
        toolUseId: "tu10",
        name: "Agent",
        input: {},
        subagent: { taskId: "a10", agentId: "a10", status: "completed" },
      },
    ];
    expect(subagentEntries(bare)[0].label).toBe("a10");
  });
});

// 工具卡片（`AgentCard`）没有「现在几点」，它只算「已结束的耗时」：同一个口径必须和
// 页头那个列表一致，否则同一条子代理在两处显示两个数。
describe("endedElapsed（已结束的耗时，卡片与列表共用）", () => {
  it("CLI 的 durationMs 优先：那是它自己的计时口径", () => {
    expect(endedElapsed({ totalTokens: 1, durationMs: 5_000 }, 1_000, 9_000)).toBe(5_000);
  });

  it("没有 durationMs 时用收尾时刻 - 启动时刻（重启后只有这两个数）", () => {
    expect(endedElapsed({ totalTokens: 47_200 }, 1_000, 28_000)).toBe(27_000);
  });

  it("缺一头就不编一个数（0s 是假耗时）", () => {
    expect(endedElapsed(undefined, 1_000, undefined)).toBeUndefined();
    expect(endedElapsed({ totalTokens: 1 }, undefined, 28_000)).toBeUndefined();
    // durationMs 为 0 也不算数（流式中间态上报的 0）。
    expect(endedElapsed({ totalTokens: 1, durationMs: 0 }, 1_000, undefined)).toBeUndefined();
  });
});

// 「此刻在做什么」一行字：三条来源（模型摘要 / CLI 的活动描述 / 子代理自己的最后一次
// 工具调用），后两档才是多数环境下真正会动的。
describe("subagentProgressLine（行内进度）", () => {
  it("有模型摘要时用它，不再叠工具名", () => {
    expect(subagentProgressLine({ taskId: "t", status: "running", summary: "Reading runAgent.ts", progressText: "Read a.txt", progressTool: "Read" })).toBe(
      "Reading runAgent.ts",
    );
  });

  // 实测 2.1.330 + 自建中转：模型无视 "Do not use tools"，摘要一次都没产出。
  // 那时 `task_progress.description` 就是唯一会变的一行。
  it("没有摘要时退回 CLI 的活动描述，并带上工具名", () => {
    expect(subagentProgressLine({ taskId: "t", status: "running", progressText: "Reading b.txt", progressTool: "Read" })).toBe("Read · Reading b.txt");
  });

  // CLI 的进度帧是 `description: lastActivity?.activityDescription ?? 派发描述`，
  // 而 MCP / WebFetch 没有活动描述解析器 —— 那个字段每次都等于派发时那句话。
  // 拿它当「当前活动」显示的话，列表从派发之后就定住到结束（截图复现过）。
  it("description 只是派发描述的半截回显时不算进度，让位给最后一次工具调用", () => {
    const sub = {
      taskId: "t",
      status: "running" as const,
      description: "查找一篇新闻",
      progressText: "查找一篇新闻",
      progressTool: "mcp__ccweb-web__web_fetch",
    };
    expect(subagentProgressLine(sub, "web_fetch · 新闻：某地暴雨")).toBe("web_fetch · 新闻：某地暴雨");
    // 没有第三档时也不摆那句派发描述——它不是「在做什么」。
    expect(subagentProgressLine(sub)).toBeUndefined();
  });

  it("两者都没有时不摆一行占位", () => {
    expect(subagentProgressLine({ taskId: "t", status: "running" })).toBeUndefined();
    expect(subagentProgressLine(undefined)).toBeUndefined();
    expect(subagentProgressLine({ taskId: "t", status: "running", summary: "   " })).toBeUndefined();
  });

  // 用户报过：子代理列表那一行的摘要里工具名是裸英文（`Bash` / `Read`），
  // 而主对话的步骤行都是「运行命令 / 读取」。组件把 `toolLabel` 传进来统一口径。
  it("传入 labelTool 时工具名显示中文说法", () => {
    expect(
      subagentProgressLine(
        { taskId: "t", status: "running", progressText: "Reading b.txt", progressTool: "Read" },
        undefined,
        undefined,
        (name) => toolLabel(name, zh),
      ),
    ).toBe("读取 · Reading b.txt");
    expect(
      subagentProgressLine(
        { taskId: "t", status: "running", progressText: "查资料", progressTool: "mcp__ccweb-web__web_fetch" },
        undefined,
        undefined,
        (name) => toolLabel(name, zh),
      ),
    ).toBe("网页抓取 · 查资料");
  });

  // **用户截图报过的「这一行卡着不动」**：`sub.description` 只在实时 `task_started`
  // 里才有，重进前端时那条帧早过去了——回放出来的卡片上 `description` 是空的，
  // 而 `progressText` 记的是 CLI 的回落值（`?? 派发描述`）。判据于是不成立，
  // 回落值被当成真实活动，那一行从派发之后一直定住到结束
  // （截图里是「mcp__ccweb-web__web_search · 搜索今日科技新闻」）。
  // Agent 的 `tool_use` 入参一直带着同一个 description，第三参就是它。
  it("重进前端后 sub.description 为空时，用入参那份派发描述挡住回落值", () => {
    const sub = {
      taskId: "t",
      status: "running" as const,
      // 没有 description（task_started 已经过去了）
      progressText: "搜索今日科技新闻",
      progressTool: "mcp__ccweb-web__web_search",
    };
    // 没有第三档时：回落值不算进度，那一行不摆。
    expect(subagentProgressLine(sub, undefined, "搜索今日科技新闻")).toBeUndefined();
    // 有第三档时照常用它。
    expect(subagentProgressLine(sub, "web_search · 某条新消息", "搜索今日科技新闻")).toBe(
      "web_search · 某条新消息",
    );
  });
});

describe("subagentLastAction（子代理自己最近一步）", () => {
  const frame = (over: Partial<ToolItem>): ToolItem => ({
    id: `i${Math.random()}`,
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Read",
    input: {},
    ...over,
  });

  it("取最后一次工具调用，MCP 名只留最后一段", () => {
    const items: Item[] = [
      frame({ name: "Read", input: { file_path: "a.ts" } }),
      frame({ name: "mcp__ccweb-web__web_fetch", input: { url: "https://example.com/news" } }),
    ];
    expect(subagentLastAction(items)).toBe("web_fetch · https://example.com/news");
  });

  it("没有摘要时只给工具名，不返回空串", () => {
    expect(subagentLastAction([frame({ name: "Bash", input: {} })])).toBe("Bash");
  });

  it("传入 labelTool 时用中文工具名（与主流程一致）", () => {
    const items: Item[] = [
      frame({ name: "Bash", input: { command: "ls", description: "看看目录" } }),
      frame({ name: "mcp__ccweb-web__web_fetch", input: { url: "https://example.com/news" } }),
    ];
    expect(subagentLastAction(items, (name) => toolLabel(name, zh))).toBe("网页抓取 · https://example.com/news");
    expect(subagentLastAction([frame({ name: "Bash", input: { description: "看看目录" } })], (name) => toolLabel(name, zh))).toBe(
      "运行命令 · 看看目录",
    );
  });

  it("还没有工具调用 / 没有实时流时返回 undefined", () => {
    expect(subagentLastAction([])).toBeUndefined();
    expect(subagentLastAction(undefined)).toBeUndefined();
    expect(subagentLastAction([{ id: "a", seq: 0, ts: 0, kind: "assistant", text: "hi", streaming: false }])).toBeUndefined();
  });
});

// 界面报的是「消耗」：CLI 的 totalTokens 是最后一次请求的窗口大小。
describe("subagentTokensUsed（累计消耗）", () => {
  it("优先累计值", () => {
    expect(subagentTokensUsed({ totalTokens: 232_346, consumedTokens: 16_363_498 })).toBe(16_363_498);
  });

  it("没有累计值时退回单次值（有数字总比空着好）", () => {
    expect(subagentTokensUsed({ totalTokens: 47_200 })).toBe(47_200);
  });

  it("一个都没有时不编数字", () => {
    expect(subagentTokensUsed(undefined)).toBeUndefined();
    expect(subagentTokensUsed({ totalTokens: 0 })).toBeUndefined();
    expect(subagentTokensUsed({ totalTokens: 0, consumedTokens: 0 })).toBeUndefined();
  });
});

// 实时转发是残缺的、转录是滞后的——两份都得用（见 mergeSubagentChat 的注释）。
describe("mergeSubagentChat（子代理对话的合并）", () => {
  const user = (id: string, text: string): Item => ({ id, seq: 0, ts: 0, kind: "user", text });
  const text = (id: string, body: string): Item => ({ id, seq: 0, ts: 0, kind: "assistant", text: body, streaming: false });
  const think = (id: string, body: string): Item => ({ id, seq: 0, ts: 0, kind: "thinking", text: body });
  const tool = (id: string, toolUseId: string, name = "Bash"): Item => ({
    id, seq: 0, ts: 0, kind: "tool", toolUseId, name, input: {},
  });

  it("实时流里没有的条目从转录补上（思考与过渡正文只有转录里有）", () => {
    // 实测一个 5 条命令的子代理：实时 6 条、转录 8 条（多 4 段过渡正文与最终报告）。
    const transcript = [
      user("t0", "派发的话"),
      think("t1", "先看看"),
      tool("t2", "tu1"),
      text("t3", "第一段过渡正文"),
      tool("t4", "tu2"),
      text("t5", "最终报告"),
    ];
    const live = [think("l1", "先看看"), tool("l2", "tu1"), tool("l3", "tu2")];
    const out = mergeSubagentChat(transcript, live);
    expect(out.map((it) => it.id)).toEqual(["t0", "t1", "t2", "t3", "t4", "t5"]);
  });

  it("转录还没写完时，实时那份的尾巴接在后面（不是二选一）", () => {
    // task_notification 到达那一刻转录可能只写到一半（实测 0 → 1274 字符）。
    const transcript = [user("t0", "派发的话"), tool("t1", "tu1")];
    const live = [tool("l1", "tu1"), text("l2", "最终回答")];
    const out = mergeSubagentChat(transcript, live);
    expect(out.map((it) => it.id)).toEqual(["t0", "t1", "l2"]);
  });

  it("实时流自己带了派发消息时不重复（转录那份留着，实时开头那条不再补）", () => {
    const transcript = [user("t0", "派发的话"), text("t1", "回答")];
    const live = [user("l0", "派发的话"), text("l1", "回答")];
    const out = mergeSubagentChat(transcript, live);
    expect(out.filter((it) => it.kind === "user")).toHaveLength(1);
    expect(out.map((it) => it.id)).toEqual(["t0", "t1"]);
  });

  it("子代理中途收到的 user 帧不算派发消息（两条都留）", () => {
    const transcript = [user("t0", "派发的话"), text("t1", "回答")];
    // 实时那份开头不是 user，user 出现在中间。
    const live = [think("l0", "转录里没有的思考"), user("l1", "中途的话")];
    const out = mergeSubagentChat(transcript, live);
    expect(out.map((it) => it.id)).toEqual(["t0", "t1", "l0", "l1"]);
  });

  it("seq 重排：两份独立计数不能撞在一起", () => {
    const transcript: Item[] = [
      { ...user("t0", "派发的话"), seq: 0 },
      { ...text("t1", "回答"), seq: 1 },
    ];
    const live: Item[] = [{ ...text("l1", "实时里的新话"), seq: 0 }];
    const out = mergeSubagentChat(transcript, live);
    const seqs = out.map((it) => it.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(Math.max(...seqs)).toBeGreaterThanOrEqual(out.length - 1);
  });

  it("一侧为空时直接给另一侧", () => {
    const only: Item[] = [user("t0", "派发的话")];
    expect(mergeSubagentChat([], only)).toEqual(only);
    expect(mergeSubagentChat(only, [])).toEqual(only);
  });
});

describe("subagentTypeLabel（列表第二行要不要露类型）", () => {
  // 实测全库 165 条 Agent 调用：general-purpose 157 条、fork 8 条。默认档摆出来
  // 就是每行重复一遍同样的五个字母，用户报的原话是「没意义的步骤」。
  it("默认档 general-purpose 不显示", () => {
    expect(subagentTypeLabel("general-purpose")).toBeUndefined();
  });

  it("有区分度的类型照常显示（fork / Explore / 自定义）", () => {
    expect(subagentTypeLabel("fork")).toBe("fork");
    expect(subagentTypeLabel("Explore")).toBe("Explore");
    expect(subagentTypeLabel("my-custom-agent")).toBe("my-custom-agent");
  });

  it("空值与纯空白不显示，前后空白会被裁掉", () => {
    expect(subagentTypeLabel(undefined)).toBeUndefined();
    expect(subagentTypeLabel("")).toBeUndefined();
    expect(subagentTypeLabel("   ")).toBeUndefined();
    expect(subagentTypeLabel("  fork  ")).toBe("fork");
  });
});

// 创建失败的 Agent 调用也必须带 subagent，且三处消费者口径一致。
//
// 回归用例（用户实测报告）：并发子代理打满上限时 CLI 只回
// `Concurrent subagent limit reached. …`——既没有 agentId 也没有 <usage>，
// subagentFromResult 以前直接返回 undefined。于是那张卡片永远不带 subagent：
//   - 页头子代理列表（要求 it.subagent）→ 永远不出现；
//   - 详细卡片（subagentStatusOf(undefined)）→ 永远显示「运行中…」；
//   - 紧凑行（落到 ToolShell 的 isError 分支）→ 显示「失败」。
// 同一件事实三种说法，用户看到的是「刷新前没有、刷新后出现了」。
describe("创建失败的子代理", () => {
  const FAIL_TEXT =
    "Concurrent subagent limit reached. You can run 3 subagents at once. Do not retry.";

  function failedAgentItems() {
    // 真实形态：assistant 的 tool_use + user 的 tool_result(is_error)。
    const use = {
      type: "assistant",
      message: {
        id: "msg-1",
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_03", name: "Agent", input: { description: "审查后端子进程与运行时" } },
        ],
      },
    };
    const result = {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_03", is_error: true, content: FAIL_TEXT }],
      },
    };
    return applyCLI(applyCLI([], use), result);
  }

  it("失败回执也要建出 subagent，状态是 failed", () => {
    const items = failedAgentItems();
    const card = items.find((it) => it.kind === "tool");
    expect(card?.kind).toBe("tool");
    if (card?.kind !== "tool") throw new Error("没有卡片");
    expect(card.subagent).toBeDefined();
    expect(card.subagent?.status).toBe("failed");
    // 没有 agentId：不给「查看对话」的错觉（AgentBody 的 sub?.agentId 门会挡住）。
    expect(card.subagent?.agentId).toBeUndefined();
  });

  it("它会进页头的子代理列表（不再是「页头没有、卡片说失败」）", () => {
    const entries = subagentsOnly(failedAgentItems());
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("failed");
    expect(entries[0].label).toBe("审查后端子进程与运行时");
  });

  it("详细卡片不再假报运行中", () => {
    const card = failedAgentItems().find((it) => it.kind === "tool");
    if (card?.kind !== "tool") throw new Error("没有卡片");
    expect(subagentStatusOf(card.subagent)).toBe("failed");
  });
});
