import { describe, expect, it } from "vitest";
import type { InjectItem, Item, ThinkingItem, ToolItem } from "./model";
import {
  buildProcessRows,
  collapsedTurns,
  hiddenReplyIds,
  dominantCategory,
  groupCategories,
  groupTitle,
  isProcessItem,
  reasoningPreview,
  runningTool,
  replyCopy,
  replyDividerIds,
  toolCategory,
  turnSpans,
  turnUsageOf,
} from "./process";

const thinking = (id: string, text = id): ThinkingItem => ({ id, seq: 0, ts: 0, kind: "thinking", text });
const tool = (id: string, name = "Bash", result?: string): ToolItem => ({
  id,
  seq: 0,
  ts: 0,
  kind: "tool",
  toolUseId: id,
  name,
  input: name === "Read" ? { file_path: `/w/${id}.md` } : { command: `cmd ${id}` },
  ...(result !== undefined ? { result } : {}),
});
const reply = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "assistant", text: id, streaming: false });
const inject = (id: string, injectType = "environment"): InjectItem => ({
  id,
  seq: 0,
  ts: 0,
  kind: "inject",
  injectType,
  size: 100,
});

describe("toolCategory", () => {
  it("按「用户在做什么」归类，未收录的落到 tools", () => {
    expect(toolCategory("Read")).toBe("read");
    expect(toolCategory("Edit")).toBe("edit");
    expect(toolCategory("Bash")).toBe("commands");
    expect(toolCategory("WebSearch")).toBe("webSearch");
    expect(toolCategory("Agent")).toBe("subagents");
    expect(toolCategory("SomeFutureTool")).toBe("tools");
  });
});

describe("isProcessItem", () => {
  it("只有思考与工具是过程", () => {
    expect(isProcessItem(thinking("a"))).toBe(true);
    expect(isProcessItem(tool("b"))).toBe(true);
    expect(isProcessItem(reply("c"))).toBe(false);
  });

  // 提问要两层都画：过程里留一步「提问 · 已回答」（点开看完整选项），正文流里再挂
  // 一枚问答气泡。气泡是 MessageList 另外从同一个 Item 派生的，不能靠把这条判成
  // 「不是过程」来实现——那样步骤就跟着没了。
  it("已作答的提问仍然是过程（步骤要留在过程里）", () => {
    const ask: ToolItem = {
      ...tool("ask", "AskUserQuestion"),
      input: { questions: [{ question: "Q", options: [{ label: "A" }] }] },
    };
    const answered = 'Your questions have been answered: "Q"="A". You can now continue with these answers in mind.';
    expect(isProcessItem({ ...ask, result: answered })).toBe(true);
    expect(isProcessItem(ask)).toBe(true);
  });
});

describe("buildProcessRows", () => {
  it("≥2 条连续过程折成一组", () => {
    const rows = buildProcessRows([tool("a"), thinking("b"), tool("c")]);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("process");
    if (rows[0].type !== "process") return;
    expect(rows[0].items.map((i) => i.id)).toEqual(["a", "b", "c"]);
  });

  it("只有含工具的连续过程才成组：纯思考另有合并行", () => {
    const rows = buildProcessRows([thinking("a"), thinking("b")]);
    expect(rows.map((r) => r.type)).toEqual(["thinking"]);
  });

  it("单独一步不折组：省掉一次点击", () => {
    const rows = buildProcessRows([reply("r"), tool("a"), reply("r2")]);
    expect(rows.map((r) => r.type)).toEqual(["item", "item", "item"]);
  });

  it("相邻思考合并成一块，单条思考保持原样", () => {
    const rows = buildProcessRows([thinking("a"), thinking("b"), reply("r"), thinking("c")]);
    expect(rows.map((r) => r.type)).toEqual(["thinking", "item", "item"]);
    expect(rows[0].type === "thinking" && rows[0].items.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("回答会切开过程组", () => {
    const rows = buildProcessRows([tool("a"), tool("b"), reply("r"), tool("c"), tool("d")]);
    expect(rows.map((r) => r.type)).toEqual(["process", "item", "process"]);
  });

  it("key 取自块内第一条：追加内容不会整块重挂", () => {
    const before = buildProcessRows([tool("a"), tool("b")]);
    const after = buildProcessRows([tool("a"), tool("b"), tool("c")]);
    expect(after[0].key).toBe(before[0].key);
    expect(after[0].start).toBe(0);
  });
});

describe("组头文案", () => {
  it("进行中取「正在跑的那件事」，没有就跑分析", () => {
    expect(groupTitle([thinking("a"), tool("b", "Read")], "running", "zh")).toBe("正在读取文件 · /w/b.md");
    // 没有工具在跑：标题退回「正在分析请求」，摘要退回最近一段思考（那里才是此刻的进展）。
    expect(groupTitle([thinking("a", "嗯"), tool("b", "Read", "done")], "running", "zh")).toBe("正在分析请求 · 嗯");
    expect(groupTitle([tool("a", "Bash")], "running", "en")).toBe("Running commands · cmd a");
  });

  // 简洁档把每一步都折起来了，组头是唯一能看出「这一步到底在干什么」的地方：
  // 只写「正在搜索网页」等于什么都没说（截图里两步 web_search 的组头是「已调用工具」）。
  it("进行中挂上这一步的摘要：命令 / 搜索词 / URL / 路径", () => {
    const search: ToolItem = {
      id: "s1",
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: "s1",
      name: "WebSearch",
      input: { query: "来点新闻" },
    };
    expect(groupTitle([search], "running", "zh")).toBe("正在搜索网页 · 来点新闻");
    const fetch: ToolItem = { ...search, id: "f1", toolUseId: "f1", name: "WebFetch", input: { url: "https://a.example/x" } };
    expect(groupTitle([fetch], "running", "zh")).toBe("正在访问网页 · https://a.example/x");
    const bash: ToolItem = {
      ...search,
      id: "b1",
      toolUseId: "b1",
      name: "Bash",
      input: { command: "ls -la", description: "看看目录" },
    };
    expect(groupTitle([bash], "running", "zh")).toBe("正在运行命令 · 看看目录");
  });

  it("没有工具在跑时，摘要退回最近一段思考的首行", () => {
    expect(groupTitle([thinking("a", "先确认一下数据源\n再开始写")], "running", "zh")).toBe(
      "正在分析请求 · 先确认一下数据源",
    );
  });

  // 收尾之后这组是过去时，读者要的是「做过什么」；单步摘要跟着最新那一步走，
  // 与总括并列像同一句话说了两遍（DSH 的 liveProcessDetail 也只在未收尾时生效）。
  it("已结束不带摘要", () => {
    const bash: ToolItem = {
      id: "b1",
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: "b1",
      name: "Bash",
      input: { command: "ls -la", description: "看看目录" },
      result: "a",
    };
    expect(groupTitle([bash], "done", "zh")).toBe("执行了命令");
  });

  it("没有工具在跑、也没有思考时只剩标题，不挂一个空摘要", () => {
    expect(groupTitle([tool("a", "Read", "x")], "running", "zh")).toBe("正在分析请求");
  });

  // MCP 工具整串 `mcp__<服务>__<工具>` 永远查不到内置名表，于是 web_search 这类
  // 明明看得懂的步骤全落进兜底的「调用工具」——组头等于什么都没说。
  it("MCP 工具按短名归类，查不到才兜底", () => {
    expect(toolCategory("mcp__ccweb-web__web_search")).toBe("webSearch");
    expect(toolCategory("mcp__ccweb-web__web_fetch")).toBe("webFetch");
    expect(toolCategory("mcp__ccweb__todo_write")).toBe("plan");
    expect(toolCategory("mcp__fs__grep")).toBe("search");
    expect(toolCategory("mcp__fs__edit")).toBe("edit");
    expect(toolCategory("mcp__weird__thing")).toBe("tools");
    // 原型链上的名字不是工具名：直接索引会拿回 `Object.prototype` 上的函数，被当成
    // category 传下去后 `ICONS[category]` 是 undefined，组头渲染当场崩。
    expect(toolCategory("toString")).toBe("tools");
    expect(toolCategory("constructor")).toBe("tools");
    expect(toolCategory("__proto__")).toBe("tools");
    expect(toolCategory("mcp__fs__toString")).toBe("tools");
    expect(toolCategory("mcp__fs__constructor")).toBe("tools");
    const search: ToolItem = {
      id: "s1",
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: "s1",
      name: "mcp__ccweb-web__web_search",
      input: { query: "来点新闻" },
    };
    expect(groupTitle([search], "running", "zh")).toBe("正在搜索网页 · 来点新闻");
    expect(groupTitle([{ ...search, result: "ok" }], "done", "zh")).toBe("已搜索网页");
  });

  it("已结束拼一句人话：两类用「并」，三类用逗号，超过三类加「等」", () => {
    expect(groupTitle([tool("a", "Read", "x"), tool("b", "Bash", "y")], "done", "zh")).toBe("已读取文件并执行了命令");
    expect(
      groupTitle([tool("a", "Read", "x"), tool("b", "Bash", "y"), tool("c", "WebSearch", "z")], "done", "zh"),
    ).toBe("已读取文件，执行了命令，已搜索网页");
    const many = groupTitle(
      [
        tool("a", "Read", "x"),
        tool("b", "Bash", "y"),
        tool("c", "WebSearch", "z"),
        tool("d", "Write", "w"),
      ],
      "done",
      "zh",
    );
    expect(many.endsWith("等")).toBe(true);
    expect(many).not.toContain("已写入文件");
  });

  it("只有思考的组：已结束显示分析", () => {
    expect(groupTitle([thinking("a")], "done", "zh")).toBe("已完成分析");
  });

  it("英文用小写连接，不出现「已」", () => {
    expect(groupTitle([tool("a", "Read", "x"), tool("b", "Bash", "y")], "done", "en")).toBe("Read files and ran commands");
  });

  it("按次数排序，同次数按首次出现的先后", () => {
    const cats = groupCategories([tool("a", "Read"), tool("b", "Bash"), tool("c", "Read")]);
    expect(cats).toEqual([
      { category: "read", count: 2 },
      { category: "commands", count: 1 },
    ]);
    expect(dominantCategory([tool("a", "Bash")])).toBe("commands");
    expect(dominantCategory([thinking("a")])).toBe("analysis");
  });
});

describe("组头详情与推理预览", () => {
  it("推理预览取最近一段思考的首个非空行", () => {
    expect(reasoningPreview([thinking("a", "\n\n第一行\n第二行")])).toBe("第一行");
    expect(reasoningPreview([thinking("a", "旧的"), thinking("b", "新的")])).toBe("新的");
    expect(reasoningPreview([tool("a")])).toBe("");
  });

  it("正在跑的工具只认还没拿到结果的那条", () => {
    expect(runningTool([tool("a", "Read")])?.name).toBe("Read");
    expect(runningTool([tool("a", "Read", "done")])).toBeUndefined();
  });

  // 一轮被中断时它的工具永远等不到 tool_result，`result` 一直是 undefined。
  // 不按回合划边界的话，从那一刻起每一轮都会被判成「有工具在跑」——组头一直
  // 显示那个早就不回来的命令，ChatPane 的沉默提示（runningTool 决定要不要看）
  // 也永久失效。
  it("上一轮遗留的未完成工具不算「正在跑」", () => {
    const stale: Item[] = [
      { id: "u1", seq: 0, ts: 1, kind: "user", text: "跑个长命令" },
      tool("t1", "Bash"),
      { id: "r1", seq: 2, ts: 3, kind: "result", isError: true, subtype: "interrupt" },
    ];
    expect(runningTool(stale)).toBeUndefined();

    // 同一轮的下一轮里真有工具在跑时照样认得出。
    const fresh: Item[] = [
      ...stale,
      { id: "u2", seq: 3, ts: 4, kind: "user", text: "下一轮" },
      tool("t2", "Read"),
    ];
    expect(runningTool(fresh)?.toolUseId).toBe("t2");
  });
});

describe("hiddenReplyIds（仅最终回答）", () => {
  const user = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "user", text: id });
  const say = (id: string, text = id): Item => ({ id, seq: 0, ts: 0, kind: "assistant", text, streaming: false });
  /** 只关心「这一轮收没收起」时的简写：`collapsed` 逐轮给值。 */
  const hidden = (items: Item[], ...collapsed: boolean[]) => hiddenReplyIds(items, collapsed);

  it("同一轮只留最后一条回答", () => {
    const items = [user("u1"), say("a1"), tool("t1"), say("a2")];
    expect([...hidden(items, true)]).toEqual(["a1"]);
  });

  it("过程没收起（最新一轮展开 / 用户点开过）时一条都不隐藏", () => {
    const items = [user("u1"), say("a1"), tool("t1"), say("a2")];
    expect(hidden(items, false).size).toBe(0);
  });

  it("每一轮各自只留最后一条", () => {
    const items = [user("u1"), say("a1"), say("a2"), user("u2"), say("b1"), say("b2")];
    expect([...hidden(items, true, true)].sort()).toEqual(["a1", "b1"]);
  });

  it("只藏收起的那些轮：展开的那一轮过渡正文照常在", () => {
    const items = [user("u1"), say("a1"), tool("t1"), say("a2"), user("u2"), say("b1"), tool("t2"), say("b2")];
    // 第一轮收起、第二轮展开（例如「下次发送时收起」保留下来的最新一轮）
    expect([...hidden(items, true, false)]).toEqual(["a1"]);
    // 反过来也对称
    expect([...hidden(items, false, true)]).toEqual(["b1"]);
  });

  it("没有用户消息（窗口被截断）时整段当一轮", () => {
    const items = [say("a1"), tool("t1"), say("a2")];
    expect([...hidden(items, true)]).toEqual(["a1"]);
  });

  it("空白回答不参与：只有一条有正文时不会被隐藏", () => {
    const items = [user("u1"), say("a0", "   "), say("a1")];
    expect(hidden(items, true).size).toBe(0);
  });

  // 上游报错挂在轮末时，真正的回答不能因为「后面还有一条」被当成过渡正文藏掉——
  // 收起态下界面上就只剩一张错误卡片了。
  it("CLI 包装的 API 错误不算正文段：真正的回答照留", () => {
    const apiError: Item = {
      id: "e1",
      seq: 0,
      ts: 0,
      kind: "assistant",
      text: "API Error: 429",
      streaming: false,
      apiError: true,
    };
    const items = [user("u1"), say("a1"), tool("t1"), apiError];
    expect(hidden(items, true).size).toBe(0);
    // 报错之前还有一段过渡正文、之后才是最终回答：照常只藏前一段。
    const items2 = [user("u2"), say("b1"), apiError, say("b2")];
    expect([...hidden(items2, true)]).toEqual(["b1"]);
  });

  it("只有一条回答的轮次不动", () => {
    const items = [user("u1"), say("a1")];
    expect(hidden(items, true).size).toBe(0);
  });
});

// 「收没收起」是渲染与「仅最终回答」共用的唯一判据：两边各算一遍就会点开之后
// 得到「过程回来了、过渡正文还是不在」的半展开状态。
describe("collapsedTurns", () => {
  const user2 = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "user", text: id });
  const say2 = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "assistant", text: id, streaming: false });
  const result2 = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "result", durationMs: 1000 });
  /** 已结束、带过程的一轮。 */
  const done = [user2("u1"), tool("t1"), say2("a1"), result2("r1")];

  it("结束且有过程的轮默认收起", () => {
    const spans = turnSpans(done, false);
    expect(collapsedTurns(spans, done)).toEqual([true]);
  });

  it("没有过程的轮永远不算收起（纯问答没有那一行可点）", () => {
    const items = [user2("u1"), say2("a1"), result2("r1")];
    expect(collapsedTurns(turnSpans(items, false), items)).toEqual([false]);
  });

  it("还在跑的轮永远不算收起", () => {
    const items = [user2("u1"), tool("t1"), say2("a1")];
    expect(collapsedTurns(turnSpans(items, true), items)).toEqual([false]);
  });

  it("用户点开过的那一轮保持展开，收起时机不再改它", () => {
    const spans = turnSpans(done, false);
    expect(collapsedTurns(spans, done, { manual: { u1: true } })).toEqual([false]);
    // 点回去（manual=false）就重新收起
    expect(collapsedTurns(spans, done, { manual: { u1: false } })).toEqual([true]);
  });

  it("「下次发送时收起」下最新一轮保持展开，历史轮照常收起", () => {
    const items = [...done, user2("u2"), tool("t2"), say2("a2"), result2("r2")];
    const spans = turnSpans(items, false);
    expect(collapsedTurns(spans, items, { deferTail: true })).toEqual([true, false]);
    expect(collapsedTurns(spans, items)).toEqual([true, true]);
  });

  // 没做完的轮收不起来（对齐 DSH 的 `turnProcessAlwaysOpen`）：被打断 / 出错的一轮
  // 没有「结论」，藏掉过程之后只剩一句被打断的半截话，而「为什么停在这儿」正是过程里
  // 那一步。**放在 manual 之前**：用户以前点开过也不许它折回去。
  it("被中断 / 出错的轮永远不算收起，手动也收不起来", () => {
    const stopped = [user2("u1"), tool("t1"), say2("a1"), { ...result2("r1"), subtype: "interrupt" } as Item];
    const failed = [user2("u1"), tool("t1"), say2("a1"), { ...result2("r1"), isError: true } as Item];
    expect(collapsedTurns(turnSpans(stopped, false), stopped)).toEqual([false]);
    expect(collapsedTurns(turnSpans(failed, false), failed)).toEqual([false]);
    // 手动点「收起」也不动它（`manual: {u1: false}` 表示用户要收起）。
    expect(collapsedTurns(turnSpans(stopped, false), stopped, { manual: { u1: false } })).toEqual([false]);
    expect(collapsedTurns(turnSpans(failed, false), failed, { manual: { u1: false } })).toEqual([false]);
  });

  it("同一份列表里：正常轮照常收起，中断轮摊着", () => {
    const items = [
      ...done,
      user2("u2"),
      tool("t2"),
      say2("a2"),
      { ...result2("r2"), subtype: "interrupt" } as Item,
    ];
    expect(collapsedTurns(turnSpans(items, false), items)).toEqual([true, false]);
  });
});

// 收起是**轮级**的（对齐 DSH）：整轮的过程一起收进轮首一行，正文照常留着。
describe("turnSpans", () => {
  const user2 = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "user", text: id });
  const result2 = (id: string, ms?: number): Item => ({ id, seq: 0, ts: 0, kind: "result", durationMs: ms });

  it("按用户消息切轮，并捞出每轮的过程条目", () => {
    const spans = turnSpans([user2("u1"), thinking("t1"), tool("x1"), result2("r1"), user2("u2"), tool("x2")]);
    expect(spans).toHaveLength(2);
    expect(spans[0].process.map((i) => i.id)).toEqual(["t1", "x1"]);
    expect(spans[1].process.map((i) => i.id)).toEqual(["x2"]);
  });

  it("正文与用户消息不算过程：收起只藏过程，留下的正是这些", () => {
    const spans = turnSpans([user2("u1"), thinking("t1"), reply("a1"), result2("r1")]);
    expect(spans[0].process.map((i) => i.id)).toEqual(["t1"]);
  });

  it("本轮有 result 才算结束；会话空闲时历史轮次（回放没有 result）也算结束", () => {
    expect(turnSpans([user2("u1"), tool("x1")], true)[0].finished).toBe(false);
    expect(turnSpans([user2("u1"), tool("x1")], false)[0].finished).toBe(true);
    expect(turnSpans([user2("u1"), tool("x1"), result2("r1")], true)[0].finished).toBe(true);
  });

  // 子代理回报会开一轮新的（`wake` 是轮首）。**主任务把活交给后台子代理之后，
  // 主会话往往已经 ready**——那一轮还没结束，过程绝不能被收起。
  //
  // 曾经的症状：task_notification 之后、新 init 之前有一小段 status 还是 ready，
  // `running=false` 让这里把唤醒轮已经吐出来的正文当成收尾，思考与工具折进
  // 「已完成」那一行，等 init 到了又铺开（截图复现过）。
  // 后端现在在 task_notification 到达时就标回 busy（见 session/session.go），
  // 前端这条断言守住「running 时唤醒轮不收起」这一半。
  it("唤醒轮还在跑时不算结束（过程要看得见）", () => {
    const wake = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "wake", origin: "task", text: "" });
    const items = [user2("u1"), thinking("t1"), result2("r1", 26000), wake("w1"), thinking("t2"), reply("a2")];
    const spans = turnSpans(items, true);
    expect(spans).toHaveLength(2);
    // 上一轮跑完了，该收。
    expect(spans[0].finished).toBe(true);
    // 唤醒轮：还没 result，会话也还在跑 → 不能收。
    expect(spans[1].finished).toBe(false);
    expect(spans[1].process.map((i) => i.id)).toEqual(["t2"]);
  });

  it("带上本轮耗时（没有 result 时按时间戳推，连时间戳都没有才是 undefined）", () => {
    expect(turnSpans([user2("u1"), result2("r1", 9000)], true)[0].durationMs).toBe(9000);
    expect(turnSpans([user2("u1")], false)[0].durationMs).toBeUndefined();
  });

  // 「结束」不等于「做完了」：用户按停止、上游报错、进程被结束都会让这一轮收尾。
  // 收起行按 outcome 分文案（见 TurnCollapse），不分的话被打断的一轮会写着
  // 「已完成，用时 19 分 52 秒」——那是在告诉用户「这活干完了」。
  describe("outcome：这一轮是怎么结束的", () => {
    const stop = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "result", subtype: "interrupt", isError: false });
    const fail = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "result", isError: true, subtype: "error_during_execution" });

    it("正常收尾是 ok", () => {
      expect(turnSpans([user2("u1"), tool("x1"), result2("r1", 1000)], true)[0].outcome).toBe("ok");
    });

    it("中断标记（subtype 带 interrupt）是 stopped，哪怕归一化之后 isError 是 false", () => {
      expect(turnSpans([user2("u1"), tool("x1"), stop("r1")], true)[0].outcome).toBe("stopped");
    });

    it("真报错（isError）是 failed", () => {
      expect(turnSpans([user2("u1"), tool("x1"), fail("r1")], true)[0].outcome).toBe("failed");
    });

    // 一段里可能有多条 result（插话把一轮拆成几个子回合）：决定结局的是**最后**那条。
    it("多条 result 时以最后一条为准", () => {
      const spans = turnSpans([user2("u1"), tool("x1"), stop("r1"), reply("a1"), result2("r2", 500)], true);
      expect(spans[0].outcome).toBe("ok");
    });

    // null 一走的 result 不算收尾（见 handoffResult）：那时这一轮还在跑，不该有结局。
    it("还没结束的轮报 ok（调用方本来也不用它）", () => {
      expect(turnSpans([user2("u1"), tool("x1")], true)[0].outcome).toBe("ok");
    });

    // **转录里没有 result 行**（claude 只把它写 stdout）：刷新之后只能靠中断标记反推。
    // 不认它的话，同一轮实时写「已停止」、刷新之后变成「已完成」——同一件事换个说法。
    const marker = (id: string): Item => ({
      id,
      seq: 0,
      ts: 0,
      kind: "interrupt",
      marker: "[Request interrupted by user]",
      reason: "user",
    });

    it("没有 result 行时，中断标记就是这一轮的结局", () => {
      const replay = [user2("u1"), tool("x1"), reply("a1"), marker("i1")];
      const span = turnSpans(replay, false)[0];
      expect(span.finished).toBe(true);
      expect(span.outcome).toBe("stopped");
    });

    // 实时路径有 result，口径以它为准（result 比标记更权威：标记可能是进程被结束补写的，
    // 而 result 带着 CLI 自己的判定）。
    it("有 result 时仍以 result 为准", () => {
      const spans = turnSpans([user2("u1"), tool("x1"), marker("i1"), result2("r1", 1000)], true);
      expect(spans[0].outcome).toBe("ok");
    });

    // 子代理的「Agent call interrupted」标记也落在这条流里，不能把主轮说成已停止。
    it("标记只在自己那一轮里作数", () => {
      const items = [user2("u1"), tool("x1"), result2("r1"), user2("u2"), tool("x2"), marker("i1")];
      expect(turnSpans(items, false).map((s) => s.outcome)).toEqual(["ok", "stopped"]);
    });
  });

  // 转录回放没有 result 行（claude 只把 result 写 stdout），以前「重进前端，已完成右边
  // 的用时」全没了。回放的条目带着转录里的时间戳，按这一轮首尾两条活动条目自己算。
  describe("回放没有 result 时按时间戳推耗时", () => {
    const at = (id: string, kind: Item["kind"], ts: number, extra: Partial<Item> = {}): Item =>
      ({ id, seq: 0, ts, kind, ...extra }) as Item;

    it("从用户消息到这一轮最后一条活动（工具/思考都算）", () => {
      const items = [
        at("u1", "user", 1_000, { text: "问题" }),
        at("t1", "thinking", 5_000, { text: "想想" }),
        at("x1", "tool", 12_000, { name: "Bash", toolUseId: "tu1", input: {}, result: "ok" }),
        at("a1", "assistant", 20_000, { text: "答案" }),
      ];
      expect(turnSpans(items, false)[0].durationMs).toBe(19_000);
    });

    it("有 result 时用 CLI 的口径，不再按时间戳另算一份", () => {
      const items = [
        at("u1", "user", 1_000, { text: "问题" }),
        at("a1", "assistant", 20_000, { text: "答案" }),
        at("r1", "result", 21_000, { durationMs: 9_000 }),
      ];
      expect(turnSpans(items, false)[0].durationMs).toBe(9_000);
    });

    // 同一条消息会被拆成多行，时间戳撞在一起就是 0；报「用时 0 秒」看着像 bug。
    it("首尾时间戳不足 1 秒不给数字", () => {
      const items = [at("u1", "user", 1_000, { text: "问题" }), at("a1", "assistant", 1_000, { text: "嗯" })];
      expect(turnSpans(items, false)[0].durationMs).toBeUndefined();
    });

    it("还在跑的那一轮不算：那是「此刻说到哪」，不是耗时", () => {
      const items = [at("u1", "user", 1_000, { text: "问题" }), at("a1", "assistant", 20_000, { text: "半句" })];
      expect(turnSpans(items, true)[0].finished).toBe(false);
      expect(turnSpans(items, true)[0].durationMs).toBeUndefined();
    });

    // 截断时回放会在最前面垫一条系统提示，它的时间戳是「现在」——拿它当起点会算出
    // 一个几小时的耗时。只有「有内容」的条目（用户 / 回答 / 思考 / 工具）才是边界。
    it("回放被截断时前面垫的系统提示不参与（它的时间戳是「现在」）", () => {
      const items = [
        at("s1", "system", Date.now(), { text: "更早的消息已被省略（只保留最近一段转录）" }),
        at("u1", "user", 1_000, { text: "问题" }),
        at("a1", "assistant", 61_000, { text: "答案" }),
      ];
      const spans = turnSpans(items, false);
      // 那条系统提示自己占一段（用户消息才是轮首），它没有耗时。
      expect(spans[0].durationMs).toBeUndefined();
      expect(spans[1].durationMs).toBe(60_000);
    });
  });

  // 会话正在跑最新一轮时，前面的轮次**必然已经结束**（后面已经开了新一轮，否则它们
  // 到不了这里）。按「会话在不在跑」一刀切会把整段历史的思考与工具全摊开。
  it("只有最后一轮才可能还在跑：历史轮次永远算结束", () => {
    const spans = turnSpans([user2("u1"), thinking("t1"), user2("u2"), tool("x2")], true);
    expect(spans.map((s) => s.finished)).toEqual([true, false]);
  });

  it("最后一轮里有 result 也算结束（会话还没切到空闲的那一瞬）", () => {
    const spans = turnSpans([user2("u1"), thinking("t1"), user2("u2"), tool("x2"), result2("r2")], true);
    expect(spans.map((s) => s.finished)).toEqual([true, true]);
  });

  it("列表开头没有用户消息时也算一轮，否则那段过程无处可收", () => {
    const spans = turnSpans([tool("x1"), reply("a1"), user2("u2"), tool("x2")], false);
    expect(spans.map((s) => s.start)).toEqual([0, 2]);
    expect(spans[0].process.map((i) => i.id)).toEqual(["x1"]);
  });

  // 插话没赶上当前回合时 CLI 先 result 收尾、再开一轮跑插话——那条 result 是交棒，
  // 尾轮不该据此判成「已完成」（收起行会先闪一下再被推翻）。但**后面已经开了新的
  // 一轮**（!isTail）就说明这一段确实收尾了：再判「还在跑」会让它的过程永远摊着。
  it("交棒 result 只在尾轮才推迟「结束」，非尾轮照常算结束", () => {
    const handoff = (next: Item[]): Item[] => [
      user2("u1"),
      tool("x1"),
      reply("a1"),
      result2("r1"),
      { id: "u2", seq: 0, ts: 0, kind: "user", text: "插话", interjected: true } as Item,
      result2("r2"),
      ...next,
    ];
    // 尾轮：交棒，还不算结束。
    expect(turnSpans(handoff([]), true)[0].finished).toBe(false);
    // 后面又发了一句（新的一轮）：前一段确实结束了。
    expect(turnSpans(handoff([user2("u3"), tool("x3")]), true).map((s) => s.finished)).toEqual([true, false]);
  });
});

// 复制入口只给最终回答，但复制的是**整轮的正文输出**：一轮里模型会写好几段过渡正文，
// 它们各自挂一个复制按钮是噪音，而收起态下那些过渡正文又多半看不见。
describe("replyCopy", () => {
  const say = (id: string, text = id): Item => ({ id, seq: 0, ts: 0, kind: "assistant", text, streaming: false });

  it("只有最后一条回答给复制入口", () => {
    const turn = [thinking("t1"), say("a1", "先看目录"), tool("x1"), say("a2", "改好了")];
    expect(replyCopy(turn, "a1")).toBeUndefined();
    expect(replyCopy(turn, "a2")).toBe("先看目录\n\n改好了");
  });

  it("复制内容按顺序拼起整轮正文，思考过程不进", () => {
    const turn = [thinking("t1", "不该被复制"), say("a1", "第一段"), tool("x1"), say("a2", "第二段")];
    expect(replyCopy(turn, "a2")).toBe("第一段\n\n第二段");
  });

  it("空正文与 CLI 包的 API 错误不算正文", () => {
    const apiError: Item = { id: "e1", seq: 0, ts: 0, kind: "assistant", text: "API Error: 400", streaming: false, apiError: true };
    const turn = [say("a1", "   "), apiError, say("a2", "真正的答案")];
    expect(replyCopy(turn, "a2")).toBe("真正的答案");
    expect(replyCopy(turn, "e1")).toBeUndefined();
  });

  it("这一轮没结束就一个都不给：跑到一半的最后一条只是半句话", () => {
    const turn = [thinking("t1"), say("a1", "正在改"), tool("x1")];
    expect(replyCopy(turn, "a1", false)).toBeUndefined();
    // 同一份内容，轮次结束后就有了。
    expect(replyCopy(turn, "a1", true)).toBe("正在改");
  });

  it("不是回答的条目一律不给", () => {
    const turn = [thinking("t1"), say("a1", "答案")];
    expect(replyCopy(turn, "t1")).toBeUndefined();
  });
});

// 插话（priority=now）是往正在跑的这一轮里补一句，**不切轮**。按它切的话，一句话就把
// 这一轮的思考与工具调用劈成两半：前半截被当成「已完成」收起来（还冒出复制按钮），
// 后半截被当成新一轮重新铺开。
describe("插话不切轮", () => {
  const user = (id: string, interjected = false): Item => ({
    id,
    seq: 0,
    ts: 0,
    kind: "user",
    text: id,
    ...(interjected ? { interjected: true } : {}),
  });
  const result = (id: string, ms?: number): Item => ({ id, seq: 0, ts: 0, kind: "result", durationMs: ms });

  it("插话留在当前这一轮里", () => {
    const spans = turnSpans([user("u1"), thinking("t1"), tool("x1"), user("i1", true), tool("x2")], true);
    expect(spans).toHaveLength(1);
    expect(spans[0].process.map((i) => i.id)).toEqual(["t1", "x1", "x2"]);
  });

  it("一轮还没跑完：插话之后仍是「进行中」，不给复制也不收起来", () => {
    const turn = [user("u1"), thinking("t1"), reply("a1"), user("i1", true), tool("x2")];
    const spans = turnSpans(turn, true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(false);
    // 这一轮还没结束：一条复制入口都不给。
    expect(replyCopy(turn, "a1", spans[0].finished)).toBeUndefined();
  });

  it("真正的下一条用户消息仍然切轮", () => {
    const spans = turnSpans([user("u1"), tool("x1"), user("u2"), tool("x2")], true);
    expect(spans).toHaveLength(2);
  });

  it("插话之后整轮结束，过程照常收进同一行", () => {
    const spans = turnSpans([user("u1"), thinking("t1"), user("i1", true), tool("x2"), result("r1", 9000)], true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(true);
    expect(spans[0].durationMs).toBe(9000);
  });

  // 实测（2.1.328）：插话没赶上当前回合时，CLI 先把这一轮收尾（发 result）、再发一条
  // system/init 开新一轮把插话跑完。消息流因此是 `... result → 插话 → 新的思考 → 新 result`。
  // 只判「本段里有 result」就会把插话之后的思考与工具一起收进「已完成」那一行——用户
  // 看到的就是「插了一句，后面的过程突然折起来了」。
  it("插话落在 result 之后：这一轮没结束，后半段过程仍然铺开", () => {
    const turn = [user("u1"), thinking("t1"), result("r1", 9000), user("i1", true), thinking("t2"), tool("x2")];
    const spans = turnSpans(turn, true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(false);
    // 还是不给复制：这一轮的下半截正在写。
    expect(replyCopy(turn, "t1", spans[0].finished)).toBeUndefined();
  });

  it("插话之后 CLI 又跑完一轮：整轮才算结束，耗时把两段加起来", () => {
    const spans = turnSpans(
      [user("u1"), thinking("t1"), result("r1", 9000), user("i1", true), thinking("t2"), result("r2", 4000)],
      true,
    );
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(true);
    expect(spans[0].durationMs).toBe(13000);
  });

  // 实测（2.1.328）的**真实顺序**：本地气泡先落地，CLI 交棒时补发的 result 随后到，
  // 新一轮的思考再晚一帧。那一瞬间 result 确实是段里最后一条内容，判据立刻成立——
  // 界面上收起行闪一下「已完成」、约 1 秒后又被新一轮的内容推翻（截图复现过）。
  it("插话之后紧跟的 result 是交棒，不该让整轮闪一下「已完成」", () => {
    const turn = [user("u1"), thinking("t1"), tool("x1"), user("i1", true), result("r1", 16000)];
    const spans = turnSpans(turn, true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(false);
  });

  it("交棒的 result 之后接着跑起来：这一轮从头到尾都是一段、都在跑", () => {
    const turn = [
      user("u1"),
      thinking("t1"),
      user("i1", true),
      result("r1", 16000),
      { id: "th2", seq: 0, ts: 0, kind: "thinking", text: "插话后的思考" } as Item,
    ];
    const spans = turnSpans(turn, true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(false);
    expect(spans[0].process.map((i) => i.id)).toEqual(["t1", "th2"]);
  });

  // 出错 / 被中断的 result 是真的停了：收起行该出来，哪怕它紧挨着一条插话。
  // **但 `queuedTurns > 0` 是例外**——那是「插话把本轮打断、下一条马上跑」的形状，
  // 与用户按 Esc 逐字相同、只有这一个字段能区分（见下一条用例）。
  it("插话之后紧跟的 result 若是出错/中断，这一轮确实结束", () => {
    for (const extra of [{ isError: true }, { subtype: "interrupt" }]) {
      const spans = turnSpans(
        [user("u1"), thinking("t1"), user("i1", true), { id: "r1", seq: 0, ts: 0, kind: "result", ...extra } as Item],
        true,
      );
      expect(spans[0].finished).toBe(true);
    }
  });

  // 实测（2.1.337）：插话落在模型正在写正文/思考时，CLI 直接中断本轮并发一条
  // **长得跟用户按 Esc 一模一样**的 result，几十毫秒后开新一轮：
  //
  //   插话打断：is_error:true + error_during_execution + aborted_streaming + queued_turn_count:1
  //   用户 Esc：同上，但 queued_turn_count:0
  //
  // 只有这一个字段能区分。按 isError/subtype 一律当「真停了」的话，插话那一刻
  // 收起行会挂出来、约 1 秒后被 init 推翻——正是用户截图报的「短暂显示已完成」。
  it("插话打断本轮的那条 result 带队列数：不算结束，收起行不闪", () => {
    const bridge: Item = {
      id: "r1",
      seq: 0,
      ts: 0,
      kind: "result",
      isError: true,
      subtype: "error_during_execution",
      queuedTurns: 1,
    };
    const spans = turnSpans([user("u1"), thinking("t1"), user("i1", true), bridge], true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(false);

    // 用户真的按了 Esc（同一条 result，队列里没有消息）：收起行照常出来。
    const stopped: Item = { ...bridge, queuedTurns: undefined };
    expect(turnSpans([user("u1"), thinking("t1"), user("i1", true), stopped], true)[0].finished).toBe(true);
  });

  // `queuedTurns > 0` 不等于「紧挨着插话」：用户在一轮结束时连发两条普通消息，
  // 第一条的 result 也带 queued_turn_count:1，而它后面没有插话——那一轮确实跑完了。
  it("队列里有下一条、但后面没有插话：这一轮照样算结束", () => {
    const bridge: Item = {
      id: "r1",
      seq: 0,
      ts: 0,
      kind: "result",
      isError: true,
      subtype: "error_during_execution",
      queuedTurns: 1,
    };
    const spans = turnSpans([user("u1"), thinking("t1"), reply("a1"), bridge], true);
    expect(spans[0].finished).toBe(true);
  });

  it("插话之后还有内容才收尾：那是这一轮真的跑完了", () => {
    const spans = turnSpans(
      [user("u1"), thinking("t1"), user("i1", true), reply("a1"), result("r1", 9000)],
      true,
    );
    expect(spans[0].finished).toBe(true);
  });

  // **实测 2.1.337 的最常见形态**（用户截图那一次就是它）：插话落在模型正在写正文时，
  // CLI 先把**被打断前已经生成的那段正文**以完整 assistant 帧补发下来，而它排在本地
  // 插话气泡之后（本地气泡是乐观插入、插话那一刻就落地了）。消息流因此是
  //
  //     user(问题) → user(插话) → assistant(被截断的正文) → result(queued_turn_count:1)
  //
  // 按「往前撞到 assistant 就 return false」判，交棒认不出来，收起行照样闪一下。
  it("插话落在写正文时：被打断的正文排在插话之后，仍认出交棒", () => {
    const bridge: Item = {
      id: "r1",
      seq: 0,
      ts: 0,
      kind: "result",
      isError: true,
      subtype: "error_during_execution",
      queuedTurns: 1,
      durationMs: 11000,
    };
    const spans = turnSpans([user("u1"), thinking("t1"), user("i1", true), reply("a-cut"), bridge], true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(false);

    // 同一条流，队列里没有消息（用户按了 Esc，CLI 也补发了半截正文）：这一轮真的停了。
    const stopped: Item = { ...bridge, queuedTurns: undefined };
    expect(turnSpans([user("u1"), thinking("t1"), user("i1", true), reply("a-cut"), stopped], true)[0].finished).toBe(
      true,
    );
  });

  // 越过 assistant 只发生在「队列里还压着消息」时。插话之后**又调了工具**说明这一轮
  // 在插话之后真的干过活——那是第①分支（本轮被 absorb、接着跑），不能越过工具去认交棒。
  it("插话之后又跑了工具：不越过工具去认交棒", () => {
    const bridge: Item = {
      id: "r1",
      seq: 0,
      ts: 0,
      kind: "result",
      isError: true,
      subtype: "error_during_execution",
      queuedTurns: 1,
    };
    const spans = turnSpans([user("u1"), user("i1", true), tool("x1"), bridge], true);
    expect(spans[0].finished).toBe(true);
  });

  // 另一种「插话 + assistant + 队列数」的组合，但它**不是**被打断：
  // 插话之后这一轮真的把回答写完了，队列里还压着下一条（`success`，队列数 1）。
  // 那条 assistant 是真回答，越过它去认交棒会让收起行永远不出现。
  it("插话之后真跑完了、只是队列里还有下一条：算结束", () => {
    const done: Item = {
      id: "r1",
      seq: 0,
      ts: 0,
      kind: "result",
      subtype: "success",
      isError: false,
      queuedTurns: 1,
      durationMs: 9000,
    };
    const spans = turnSpans([user("u1"), user("i1", true), reply("a-real"), done], true);
    expect(spans[0].finished).toBe(true);
  });
});

describe("replyDividerIds（最终回答前面的分隔线）", () => {
  it("跨过过程之后的最终回答加一条线", () => {
    // 用户 → 过渡正文 a1 → 思考 → 工具 → 最终回答 a2
    const turn: Item[] = [
      reply("a1"),
      thinking("t1"),
      tool("b1", "Read", "ok"),
      reply("a2"),
    ];
    expect([...replyDividerIds(turn)]).toEqual(["a2"]);
  });

  it("多段过渡正文只给最后一段画一条，不是每段都画", () => {
    // 折叠之后过渡正文全部连在一起，逐段加线会变成满屏横线的噪音。
    const turn: Item[] = [
      reply("a1"),
      thinking("t1"),
      reply("a2"),
      tool("b1", "Bash", "ok"),
      reply("a3"),
      thinking("t2"),
      reply("a4"),
    ];
    expect([...replyDividerIds(turn)]).toEqual(["a4"]);
  });

  it("只有一段正文时不画（纯问答不需要边界）", () => {
    expect(replyDividerIds([reply("a1")]).size).toBe(0);
    expect(replyDividerIds([reply("a1"), thinking("t1")]).size).toBe(0);
  });

  it("最后一段之前没跨过过程时不画（上游把一条回复拆成多个 text 块）", () => {
    const turn: Item[] = [reply("a1"), reply("a2"), reply("a3")];
    expect(replyDividerIds(turn).size).toBe(0);
  });

  it("空正文的 assistant 不参与判断（它不占渲染位置）", () => {
    const blank: Item = { id: "a0", seq: 0, ts: 0, kind: "assistant", text: "   ", streaming: false };
    const turn: Item[] = [blank, thinking("t1"), reply("a1")];
    // a0 不算一段正文，a1 因此是唯一可见段。
    expect(replyDividerIds(turn).size).toBe(0);
  });

  // 轮末挂着一条上游报错时，它不能顶替「最终回答」的位置——否则分隔线会画到
  // 错误卡片前面，真正的回答变成「过渡正文」。
  it("CLI 包装的 API 错误不算正文段", () => {
    const apiError: Item = {
      id: "e1",
      seq: 0,
      ts: 0,
      kind: "assistant",
      text: "API Error: 429",
      streaming: false,
      apiError: true,
    };
    // 过渡正文 → 思考 → 最终回答 → 报错：线仍画在最终回答上。
    const turn: Item[] = [reply("a1"), thinking("t1"), reply("a2"), apiError];
    expect([...replyDividerIds(turn)]).toEqual(["a2"]);
    // 只有报错、没有别的正文段：一段正文都没有，不画线。
    expect(replyDividerIds([apiError]).size).toBe(0);
  });

  it("被「仅最终回答」藏掉的回复不参与判断", () => {
    const turn: Item[] = [reply("a1"), thinking("t1"), reply("a2")];
    expect([...replyDividerIds(turn)]).toEqual(["a2"]);
    // a1 被藏了：a2 成了唯一可见段，不该再挂一条"看不见前文"的线。
    expect(replyDividerIds(turn, new Set(["a1"])).size).toBe(0);
  });
});

describe("replyDividerIds 只在轮次结束后画线", () => {
  // 跑到一半时最后一段正文只是「此刻说到哪」，模型还会接着说。按它画线的话，
  // 线先挂在过渡正文上、随后又跳到结论前面（截图里那道在思考过程上方的横线）。
  it("settled=false 时一条线都不画", () => {
    const turn: Item[] = [reply("a1"), thinking("t1"), reply("a2")];
    expect(replyDividerIds(turn, undefined, true).size).toBe(1);
    expect(replyDividerIds(turn, undefined, false).size).toBe(0);
  });

  it("默认参数按已结束处理（历史回放与既有调用点不受影响）", () => {
    const turn: Item[] = [reply("a1"), thinking("t1"), reply("a2")];
    expect([...replyDividerIds(turn)]).toEqual(["a2"]);
  });

  // 被打断 / 出错的轮**根本没有结论**：最后那段正文是「按停止时写到哪」。
  // 调用方传的是 `finished && outcome === "ok"`，这里钉住「传 false 就一条不画」。
  it("被打断的轮不画线（调用方传 finished && outcome===\"ok\"）", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "来点新闻" },
      reply("a1"),
      thinking("t1"),
      reply("a2"),
      { id: "i1", seq: 0, ts: 0, kind: "interrupt", marker: "[Request interrupted by user]", reason: "user" },
      { id: "r1", seq: 0, ts: 0, kind: "result", subtype: "interrupt", isError: false },
    ];
    const span = turnSpans(items, false)[0];
    expect(span.finished).toBe(true);
    expect(span.outcome).toBe("stopped");
    const settled = span.finished && span.outcome === "ok";
    expect(settled).toBe(false);
    expect(replyDividerIds(items.slice(span.start, span.end), undefined, settled).size).toBe(0);
  });
});

// 没有正常结论的轮（被中断 / 出错）：轮末用量改画在**轮末**，不留在最后那段正文下面。
// 这里只管把数据找出来——渲染层（`MessageList` 的 turn-tail）负责画在哪。
describe("turnUsageOf（轮末用量的数据来源）", () => {
  const badge = { durationMs: 21_000, usage: { contextTokens: 9_000, turnInputTokens: 17_000, outputTokens: 1_100 } };
  const withUsage = (id: string, ts: number): Item => ({
    id,
    seq: 0,
    ts,
    kind: "assistant",
    text: id,
    streaming: false,
    turn: badge,
  });

  it("取出这一轮那条带用量的回答，并带上它的时刻", () => {
    const turn: Item[] = [reply("a1"), thinking("t1"), withUsage("a2", 1234)];
    expect(turnUsageOf(turn)).toEqual({ turn: badge, ts: 1234 });
  });

  it("一轮里没有带用量的回答时返回 undefined（纯工具回合）", () => {
    expect(turnUsageOf([reply("a1"), thinking("t1")])).toBeUndefined();
    expect(turnUsageOf([])).toBeUndefined();
  });

  // 一轮至多一条带 `turn`（`stampTurnUsage` / `carryTurnUsage` 保证）；万一有两条，
  // 取靠后的那条——那才是这一轮最后一段正文。
  it("多条时取靠后的那条", () => {
    const turn: Item[] = [withUsage("a1", 111), thinking("t1"), withUsage("a2", 222)];
    expect(turnUsageOf(turn)).toEqual({ turn: badge, ts: 222 });
  });
});

describe("提问在组头里的说法", () => {
  it("提问单独一类：不和「调用工具」混在一起", () => {
    expect(toolCategory("AskUserQuestion")).toBe("ask");
  });

  it("命令 + 提问拼成人话，与 DSH 的组头一致", () => {
    const ask: ToolItem = {
      ...tool("ask", "AskUserQuestion"),
      input: { questions: [{ question: "Q", options: [{ label: "A" }] }] },
      result: 'Your questions have been answered: "Q"="A". You can now continue with these answers in mind.',
    };
    const items: Item[] = [tool("b", "Bash", "ok"), ask];
    expect(groupTitle(items, "done", "zh")).toBe("执行了命令并向你提出了问题");
  });
});

// 后台任务结束时的 `<task-notification>` 是**新的一轮**（CLI 自己就这么记：
// 真实转录里 turnPosition.turnIndex 在通知处递增、promptIndex 不变）。不切轮的话，
// 「主任务暂时收尾等子代理」的那一段会与后面三次唤醒并成一整轮——界面上就是
// 「等待期间挂着『已完成』并收起思考 → 子代理回报后又重新铺开」，而中间那段过渡
// 正文的用量还压在旧轮的收起行下面。
describe("turnSpans 把唤醒通知当轮锚点", () => {
  const user3 = (id: string, text: string): Item => ({ id, seq: 0, ts: 0, kind: "user", text });
  const done = (id: string, ms: number): Item => ({ id, seq: 0, ts: 0, kind: "result", durationMs: ms });
  const wake = (id: string): Item => ({
    id,
    seq: 0,
    ts: 0,
    kind: "wake",
    origin: "task",
    taskId: "agent-1",
    text: "<task-notification>…</task-notification>",
  });

  it("等待段与唤醒段各成一轮，耗时不再相加", () => {
    const spans = turnSpans(
      [
        user3("u1", "起个子代理然后等它"),
        thinking("t1"),
        reply("a1"),
        done("r1", 9000), // 主任务先收尾，等子代理
        wake("w1"),
        thinking("t2"),
        reply("a2"),
        done("r2", 4000), // 回报之后这一段
      ],
      true,
    );
    expect(spans).toHaveLength(2);
    expect(spans[0].durationMs).toBe(9000);
    expect(spans[1].durationMs).toBe(4000);
    // 两段都能各自收起（等待段只有 9 秒，不是「10 分钟」）
    expect(spans.map((s) => s.finished)).toEqual([true, true]);
    expect(spans[1].process.map((i) => i.id)).toEqual(["t2"]);
  });

  it("只被通知唤醒的那一段也有「有内容」的起点（不会判成空段）", () => {
    const spans = turnSpans([user3("u1", "hi"), done("r1", 1000), wake("w1")], true);
    expect(spans).toHaveLength(2);
    expect(spans[1].start).toBe(2);
    // 只有通知、还没吐字：判成还在跑（不是「结束了一个空轮」）
    expect(spans[1].finished).toBe(false);
  });

  it("hiddenReplyIds 按唤醒切轮，不把唤醒前的回答一起藏掉", () => {
    const items = [
      user3("u1", "起个子代理"),
      reply("a1"),
      done("r1", 0),
      wake("w1"),
      reply("a2"),
    ];
    // 最新那一轮展开着 → 上一轮（也只有一条回答）一条都不藏
    const hidden = hiddenReplyIds(items, [false, false]);
    expect(hidden.has("a1")).toBe(false);
    expect(hidden.has("a2")).toBe(false);
  });
});

describe("上下文注入（对齐 DSH 的 context 分类）", () => {
  it("注入算过程：一轮收起时跟着收，不会留在界面上", () => {
    // 不认的话，收起之后那几行注入提示还在，看起来像没收干净。
    expect(isProcessItem(inject("i1"))).toBe(true);
  });

  it("整组只有注入时组头说「已注入上下文」", () => {
    const items = [inject("i1"), inject("i2", "skill_listing")];
    expect(groupTitle(items, "done", "zh")).toBe("已注入上下文");
    expect(groupTitle(items, "done", "en")).toBe("Injected context");
    // 不能退回「已完成分析」——模型这会儿什么都没分析。
    expect(groupTitle(items, "done", "zh")).not.toBe("已完成分析");
  });

  it("纯注入的一组**在任何档位**都成组（十行逐条摊开太吵）", () => {
    // 标准档（group=false）也不拆开：工具卡片平铺有意义（每步的命令/路径不同），
    // 注入平铺没有——十行的来源与体积几乎一模一样。
    for (const group of [true, false]) {
      const rows = buildProcessRows([inject("i1"), inject("i2"), inject("i3")], group);
      expect(rows, `group=${group}`).toHaveLength(1);
      expect(rows[0].type).toBe("process");
    }
  });

  it("混着工具时注入是透明的：组头说的是工具干了什么", () => {
    // 「已注入上下文并读取了文件」读起来像注入是模型干的事，其实是 CLI 发请求前做的。
    const items = [inject("i1"), tool("t1", "Read", "done")];
    expect(groupCategories(items).map((c) => c.category)).toEqual(["read"]);
    expect(groupTitle(items, "done", "zh")).toBe("已读取文件");
  });

  it("注入不会把自己算成「有工具在跑」", () => {
    // 组头与 ChatPane 的「上游 Ns 没有响应」都读这个判定。
    expect(runningTool([inject("i1")])).toBeUndefined();
  });
});
