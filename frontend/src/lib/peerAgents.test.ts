import { describe, expect, it } from "vitest";
import type { Item, ToolItem } from "./model";
import { listedAgents, resolveAgents } from "./peerAgents";

function listAgents(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "ListAgents",
    input: {},
    ...over,
  };
}

/** 本会话里的一张某子代理的 Agent 卡片（名字与实时状态的真源）。 */
function agentCard(agentId: string, description: string, status: "running" | "completed" | "stopped"): Item {
  return {
    id: `a-${agentId}`,
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: `tu-${agentId}`,
    name: "Agent",
    input: { description },
    subagent: { taskId: agentId, agentId, status, description },
  };
}

/** 实测 2.1.337 的 `tool_use_result`：两种 kind 各一段。 */
const TWO_SECTIONS = {
  sections: [
    {
      kind: "subagents",
      total: 2,
      rows: [
        { id: "a48fda72b7189b96f", type: "general-purpose", status: "running" },
        { id: "a6c95220760718866", type: "fork", status: "completed" },
      ],
    },
    {
      kind: "sessions",
      total: 1,
      rows: [{ name: "claudecode-webui-31", ref: "4cad54", type: "interactive", status: "idle" }],
    },
  ],
  listing: "…",
  notes: [],
};

describe("listedAgents", () => {
  it("优先读 sections：子代理与对等会话各自成形", () => {
    expect(listedAgents(listAgents({ structured: TWO_SECTIONS, result: "…", doneAt: 1 }))).toEqual([
      { kind: "subagent", id: "a48fda72b7189b96f", type: "general-purpose", status: "running" },
      { kind: "subagent", id: "a6c95220760718866", type: "fork", status: "completed" },
      { kind: "session", id: "claudecode-webui-31", ref: "4cad54", type: "interactive", status: "idle" },
    ]);
  });

  // `sections: []` 是「一个都没有」的确定结论（实测原话：No reachable agents）。
  it("sections 为空数组时就是没有", () => {
    expect(listedAgents(listAgents({ structured: { sections: [], listing: "No reachable agents" }, doneAt: 1 }))).toEqual(
      [],
    );
  });

  // 回放里 `tool_use_result` 可能被裁掉：退回解析 listing 文本（固定两段的格式）。
  it("没有 sections 时解析 listing 文本", () => {
    const listing = [
      "This session is tmp-d7 [2f3aab] — the name other sessions use to message it (it is not listed below; a message to it would be a message to yourself).",
      "",
      "Subagents (1):",
      "  a776792908eaeb846  ·  general-purpose  ·  running  ·  started 12s ago",
      "",
      "Peer sessions (2):",
      "  claudecode-webui-aa [7c494a]  ·  interactive  ·  idle  ·  started 1m ago",
      "  claudecode-ed [57be03]  ·  interactive  ·  idle  ·  started 35s ago",
    ].join("\n");
    expect(listedAgents(listAgents({ result: listing, doneAt: 1 }))).toEqual([
      { kind: "subagent", id: "a776792908eaeb846", type: "general-purpose", status: "running" },
      { kind: "session", id: "claudecode-webui-aa", ref: "7c494a", type: "interactive", status: "idle" },
      { kind: "session", id: "claudecode-ed", ref: "57be03", type: "interactive", status: "idle" },
    ]);
  });

  // 结构化的 listing 就在 `structured.listing` 里（与 `result` 同一份文案）。
  it("listing 在 structured 里也能解析", () => {
    const structured = {
      sections: undefined,
      listing: "Subagents (0):\n\nPeer sessions (1):\n  claudecode-x [abcdef]  ·  interactive  ·  idle",
    };
    expect(listedAgents(listAgents({ structured, doneAt: 1 }))).toEqual([
      { kind: "session", id: "claudecode-x", ref: "abcdef", type: "interactive", status: "idle" },
    ]);
  });

  // 新 kind 出现时忽略而不是猜：`total` 说明 CLI 那边可以扩展。
  it("不认识的 section kind 被忽略", () => {
    const structured = {
      sections: [
        { kind: "futureKind", total: 5, rows: [{ id: "x", type: "y", status: "z" }] },
        { kind: "sessions", total: 1, rows: [{ name: "s", ref: "aaaaaa", type: "interactive", status: "idle" }] },
      ],
    };
    expect(listedAgents(listAgents({ structured, doneAt: 1 }))).toEqual([
      { kind: "session", id: "s", ref: "aaaaaa", type: "interactive", status: "idle" },
    ]);
  });

  // 子代理行只有 id、会话行只有 name：认错这一行就该跳过，不能显示一个空标签。
  it("缺关键字段的行被跳过", () => {
    const structured = {
      sections: [
        { kind: "subagents", total: 2, rows: [{ type: "general-purpose" }, { id: "ok", type: "fork", status: "running" }] },
        { kind: "sessions", total: 1, rows: [{ ref: "abcdef" }] },
      ],
    };
    expect(listedAgents(listAgents({ structured, doneAt: 1 }))).toEqual([
      { kind: "subagent", id: "ok", type: "fork", status: "running" },
    ]);
  });

  it("还在跑（没有结果）时是空清单，不抛", () => {
    expect(listedAgents(listAgents())).toEqual([]);
  });

  it("入参/结果形状不对不抛", () => {
    expect(listedAgents(listAgents({ input: null, result: null as unknown as string }))).toEqual([]);
    expect(listedAgents(listAgents({ structured: [] as unknown }))).toEqual([]);
  });
});

describe("resolveAgents", () => {
  const listed = listedAgents(listAgents({ structured: TWO_SECTIONS, result: "…", doneAt: 1 }));

  // CLI 只给内部 id（`a48fda72b7189b96f`），模型派活时说的那句话在本会话的
  // Agent 卡片上。不映射的话卡片列出的是一串 id（用户截图报的就是这个）。
  it("子代理用 Agent 卡片的描述当名字", () => {
    const items = [agentCard("a48fda72b7189b96f", "Summarize toolSearch.ts", "completed")];
    const out = resolveAgents(listed, items);
    expect(out[0]!.label).toBe("Summarize toolSearch.ts");
    // 查不到的那条退回 id，不凭空编名字。
    expect(out[1]!.label).toBe("a6c95220760718866");
  });

  // **只补名字，不动状态**：这条调用记的是「那一刻」谁在跑，读者看到的就是那一刻
  // 的事实（用户明确要求）。实时状态在页头的子智能体列表里，不在这里重复一遍。
  it("状态保持调用时的快照，不被消息流覆盖", () => {
    expect(listed[0]!.status).toBe("running");
    const items = [
      agentCard("a48fda72b7189b96f", "Summarize toolSearch.ts", "completed"),
      agentCard("a6c95220760718866", "Summarize peerAgents.ts", "stopped"),
    ];
    const out = resolveAgents(listed, items);
    // 名字更新了，状态还是快照里的 running / completed。
    expect(out[0]!.label).toBe("Summarize toolSearch.ts");
    expect(out[0]!.status).toBe("running");
    expect(out[1]!.status).toBe("completed");
  });

  // 对等会话没有 Agent 卡片可查：名字就是它自己的 name。
  it("对等会话原样返回", () => {
    const out = resolveAgents(listed, []);
    expect(out[2]).toEqual({
      kind: "session",
      id: "claudecode-webui-31",
      ref: "4cad54",
      type: "interactive",
      status: "idle",
      label: "claudecode-webui-31",
    });
  });

  it("没有消息流时退回 id", () => {
    const out = resolveAgents(listed, []);
    expect(out[0]!.label).toBe("a48fda72b7189b96f");
    expect(out[0]!.status).toBe("running");
  });
});
