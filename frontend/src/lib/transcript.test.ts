// `lib/transcript.itemsFromTranscript`：转录 → 消息流。
//
// 这段逻辑以前住在 store 里、没有任何单测。它出错不会抛异常，只会让重开一条对话时
// 消息少几条、顺序不对、或者标题退回「新对话」——都是要靠「打开旧对话看一眼」才能
// 发现的问题，所以钉住这几条最容易退化的口径。

import { beforeEach, describe, expect, it } from "vitest";
import { itemsFromTranscript } from "./transcript";
import { __resetIds } from "./normalize";
import type { TranscriptPayload } from "../transport/types";

function payload(lines: unknown[], extra: Partial<TranscriptPayload> = {}): TranscriptPayload {
  return { id: "s-1", lines, ...extra };
}

/** 一条用户提问行（CLI 写进 jsonl 的形状）。 */
function userLine(text: string, ts = "2026-03-01T10:00:00.000Z") {
  return { type: "user", timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } };
}

/** 一条助手回答行。 */
function assistantLine(text: string, ts = "2026-03-01T10:00:05.000Z") {
  return {
    type: "assistant",
    timestamp: ts,
    message: {
      id: `msg-${text.length}-${text}`,
      role: "assistant",
      content: [{ type: "text", text }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  };
}

beforeEach(() => {
  __resetIds();
});

describe("itemsFromTranscript", () => {
  it("按到达顺序铺出用户气泡与回答", () => {
    const items = itemsFromTranscript(payload([userLine("第一问"), assistantLine("第一答")]));
    expect(items.map((i) => i.kind)).toEqual(["user", "assistant"]);
    expect(items[0]).toMatchObject({ kind: "user", text: "第一问" });
    expect(items[1]).toMatchObject({ kind: "assistant", text: "第一答" });
  });

  it("保留转录里的原始时刻，而不是回放时刻", () => {
    const items = itemsFromTranscript(payload([userLine("问", "2026-03-01T10:00:00.000Z")]));
    expect(items[0].ts).toBe(Date.parse("2026-03-01T10:00:00.000Z"));
  });

  it("时间戳坏掉时退回当前时刻，不产生 NaN", () => {
    const items = itemsFromTranscript(payload([{ ...userLine("问"), timestamp: "not-a-date" }]));
    expect(Number.isFinite(items[0].ts)).toBe(true);
  });

  /**
   * 这条是整个函数存在的理由之一：转录里没有 `result` 行，轮末的耗时只能从
   * assistant 行自己推。丢掉的话「刷新之后每轮的用时全没了」。
   */
  it("从转录行推回每轮用量（转录里没有 result 行）", () => {
    const items = itemsFromTranscript(
      payload([
        userLine("问", "2026-03-01T10:00:00.000Z"),
        assistantLine("答", "2026-03-01T10:00:05.000Z"),
      ]),
    );
    const answer = items.find((i) => i.kind === "assistant");
    expect(answer && answer.kind === "assistant" && answer.turn).toBeTruthy();
    expect(answer && answer.kind === "assistant" && answer.turn?.durationMs).toBeGreaterThan(0);
  });

  /**
   * **用户重复发送同一句话必须都留下**。回放走的是 `replay: true`（关掉实时路径那套
   * 「CLI 回显去重」）——那套去重的前提是本地已经乐观插过一条气泡，而转录里每条都是
   * 真发过的。开着它时实测一份真实转录里发过 4 次的「提交修改」只剩 1 条。
   */
  it("用户重复发送的同一句话不会被回显去重吞掉", () => {
    const items = itemsFromTranscript(
      payload([
        userLine("提交修改", "2026-03-01T10:00:00.000Z"),
        assistantLine("好", "2026-03-01T10:00:01.000Z"),
        userLine("提交修改", "2026-03-01T10:01:00.000Z"),
        assistantLine("好", "2026-03-01T10:01:01.000Z"),
      ]),
    );
    expect(items.filter((i) => i.kind === "user")).toHaveLength(2);
  });

  /**
   * 插话名单来自宿主机记账（`interjected_uuids`）。转录里区分不出来——`priority=now`
   * 与排队投递的 user 行字段完全相同（实测 18/18）。名单里没有的按新一轮算。
   */
  it("按 interjected_uuids 把插话标出来", () => {
    const second = userLine("插一句", "2026-03-01T10:00:03.000Z") as Record<string, unknown>;
    second.uuid = "u-2";
    const items = itemsFromTranscript(
      payload(
        [
          userLine("问", "2026-03-01T10:00:00.000Z"),
          assistantLine("答", "2026-03-01T10:00:01.000Z"),
          second,
        ],
        { interjected_uuids: ["u-2"] },
      ),
    );
    const users = items.filter((i) => i.kind === "user");
    expect(users).toHaveLength(2);
    expect(users[1]).toMatchObject({ kind: "user", text: "插一句", interjected: true });
  });

  it("没有插话名单时按新一轮算（老会话）", () => {
    const items = itemsFromTranscript(
      payload([userLine("问", "2026-03-01T10:00:00.000Z"), userLine("又问", "2026-03-01T10:00:01.000Z")]),
    );
    const users = items.filter((i) => i.kind === "user");
    expect(users.every((u) => u.kind === "user" && !u.interjected)).toBe(true);
  });

  /**
   * 子代理的收尾只写在 `subagents/*.meta.json` 里：主转录没有 `system/task_*`，
   * 被 TaskStop 掉的连 `<task-notification>` 都不写。不在这里结算，重开对话后
   * 页头会一直给它们转圈。
   */
  it("用 subagents[] 把还挂在 running 的子代理收成 stopped", () => {
    const items = itemsFromTranscript(
      payload(
        [
          userLine("跑个子代理", "2026-03-01T10:00:00.000Z"),
          {
            type: "assistant",
            timestamp: "2026-03-01T10:00:01.000Z",
            message: {
              id: "msg-agent",
              role: "assistant",
              content: [
                { type: "tool_use", id: "tu-1", name: "Agent", input: { description: "跑测试" } },
              ],
            },
          },
        ],
        { subagents: [{ agent_id: "a-1", tool_use_id: "tu-1", finished: true }] },
      ),
    );
    const tool = items.find((i) => i.kind === "tool");
    expect(tool && tool.kind === "tool" && tool.subagent?.status).toBe("stopped");
  });

  it("转录被截断时在开头留一条提示", () => {
    const items = itemsFromTranscript(
      payload([userLine("问", "2026-03-01T10:00:00.000Z")], { truncated: true }),
    );
    expect(items[0].kind).toBe("system");
    expect(items[0]).toMatchObject({ kind: "system", text: expect.stringContaining("省略") });
  });

  it("空转录得到空列表（新建对话刚打开时就是这种）", () => {
    expect(itemsFromTranscript(payload([]))).toEqual([]);
  });

  it("lines 缺席时不当成错误", () => {
    expect(itemsFromTranscript({ id: "s-1" } as TranscriptPayload)).toEqual([]);
  });
});

// 「从这条回复分叉」要靠**物理行号**定位到磁盘上的位置（`at_seq`）。
// `id` 是纯前端自增、`seq` 会在合并时重排；而 `lines` 的下标也不等于文件行号——
// 后端把 sidechain / meta 过滤掉了，实测同一位置两套坐标差 2.45 倍。
describe("itemsFromTranscript 的转录行号", () => {
  it("用后端给的物理行号，而不是回放数组下标", () => {
    // 回放数组只有 4 条，但它们在文件里分别是第 0、3、5、9 行。
    const items = itemsFromTranscript(
      payload([userLine("第一问"), assistantLine("第一答"), userLine("第二问"), assistantLine("第二答")], {
        rows: [0, 3, 5, 9],
      }),
    );
    expect(items.filter((i) => i.kind === "user").map((i) => i.row)).toEqual([0, 5]);
    expect(items.filter((i) => i.kind === "assistant").map((i) => i.row)).toEqual([3, 9]);
  });

  // 老后端不返回 rows：退回下标（那时整份分叉仍然对，只是半路分叉会偏）。
  it("后端没给 rows 时退回下标", () => {
    const items = itemsFromTranscript(payload([userLine("问"), assistantLine("答")]));
    expect(items.map((i) => i.row)).toEqual([0, 1]);
  });

  // 被过滤掉的行在回放里根本不存在，所以「物理行号」只可能是后端给的——
  // 这条钉住前端不要自作主张按内容重算。
  it("rows 与 lines 严格一一对应", () => {
    const items = itemsFromTranscript(
      payload([userLine("问"), assistantLine("答"), userLine("再问")], { rows: [100, 200, 300] }),
    );
    expect(items.map((i) => i.row)).toEqual([100, 200, 300]);
  });

  // 不是从转录来的条目没有行号：分叉点算不出来，界面上就不该有那颗按钮。
  it("不是从转录来的条目没有行号", () => {
    const items = itemsFromTranscript(payload([userLine("问"), assistantLine("答")], { truncated: true }));
    const system = items.find((i) => i.kind === "system");
    expect(system).toBeDefined();
    expect(system?.row).toBeUndefined();
  });

  /**
   * 上下文注入的摘要：**按物理行号**插回原位（不是按时间——注入行与其后的
   * `date` 可能同毫秒）。后端按轮分组下发（`injection_sets`），因为 60% 的后续轮
   * 一条注入都没有——那个「空组」本身就是要承认的事实。
   */
  it("把按轮分组的注入摊平后按行号插回原位，且不改已有条目的 row", () => {
    const items = itemsFromTranscript(
      payload(
        [
          // 行号 1: 用户提问 / 2: environment / 3: instructions / 9: 回答
          userLine("问"),
          assistantLine("答"),
        ],
        {
          rows: [1, 9],
          injection_sets: [
            {
              turn: 0,
              added: [
                { row: 2, type: "environment", role: "system", size: 240 },
                { row: 3, type: "instructions", role: "user", size: 15900 },
              ],
            },
          ],
        },
      ),
    );
    expect(items.map((i) => i.kind)).toEqual(["user", "inject", "inject", "assistant"]);
    expect(items[1]).toMatchObject({ kind: "inject", injectType: "environment", size: 240, row: 2 });
    // role 是 `user` 的那条**不是用户气泡**：`instructions` 的正文是整份 AGENTS.md。
    expect(items[2]).toMatchObject({ kind: "inject", injectType: "instructions", role: "user" });
    expect(items.filter((i) => i.kind === "user")).toHaveLength(1);
    // 已有条目自己的行号保持不变（分叉按钮靠它定位磁盘行）。
    expect(items.map((i) => i.row)).toEqual([1, 2, 3, 9]);
  });

  // 注入条目的 seq 必须重排：`lib/turns` 拿 seq 当稳定标识，插进去之后不排就会撞。
  it("插入注入条目后 seq 连续", () => {
    const items = itemsFromTranscript(
      payload([userLine("问"), assistantLine("答")], {
        rows: [1, 9],
        injection_sets: [{ turn: 0, added: [{ row: 2, type: "date", role: "system", size: 87 }] }],
      }),
    );
    expect(items.map((i) => i.seq)).toEqual([0, 1, 2]);
  });

  /**
   * **空组不产出任何条目**：CLI 复用上一轮的 shape 时不重写注入，实测 714 个后续轮里
   * 60% 是这种。界面据此什么都不画——这正是「后续轮没变化不渲染」的实现。
   */
  it("空组（沿用上一轮）不插任何条目", () => {
    const items = itemsFromTranscript(
      payload([userLine("问"), assistantLine("答")], {
        rows: [1, 2],
        injection_sets: [{ turn: 0 }, { turn: 1 }, { turn: 2, added: [] }],
      }),
    );
    expect(items.map((i) => i.kind)).toEqual(["user", "assistant"]);
  });

  // 老后端不返回 injection_sets：一切照常，不能因此丢条或抛错。
  it("没有 injection_sets 时行为不变", () => {
    const items = itemsFromTranscript(payload([userLine("问"), assistantLine("答")], { rows: [1, 2] }));
    expect(items.map((i) => i.kind)).toEqual(["user", "assistant"]);
  });

  /**
   * 四类注入带**结构化名单**（连了哪几个 MCP 服务 / 装了哪几个技能 / 载入了哪几份
   * AGENTS.md / 能用哪几种子代理）：名单是它们能单独成行的理由，必须原样带进 Item。
   */
  it("names 原样带进 Item（单独成行的四类靠它）", () => {
    const items = itemsFromTranscript(
      payload([userLine("问")], {
        rows: [1],
        injection_sets: [
          {
            turn: 0,
            added: [
              { row: 2, type: "skill_listing", role: "system", size: 8619, names: ["a", "b"] },
              { row: 3, type: "instructions", role: "user", size: 26325, names: ["/w/AGENTS.md"] },
            ],
          },
        ],
      }),
    );
    expect(items[1]).toMatchObject({ kind: "inject", injectType: "skill_listing", names: ["a", "b"] });
    expect(items[2]).toMatchObject({ kind: "inject", injectType: "instructions", names: ["/w/AGENTS.md"] });
  });
});

// 分页转录里没有 Agent 卡片时，仍要把后端知道的子代理补进来。
//
// 回归用例（真实缺陷）：`tr.subagents` 是按 subagents/*.jsonl 枚举的、与分页无关，
// 而发起子代理的那次 Agent 调用可能落在更早的页里（默认只回最近 8 轮）。不补的话
// 页头「子智能体 N」入口整个不出现，翻到更早那页才冒出来——用户原话是「加载完整
// 对话后子代理都出现了」。
describe("itemsFromTranscript 的子代理补建", () => {
  it("这一页没有 Agent 卡片时，按后端 subagents 补出占位卡", () => {
    const items = itemsFromTranscript(
      payload([userLine("第一问"), assistantLine("第一答")], {
        subagents: [
          { agent_id: "a1", tool_use_id: "call_1", description: "审查后端", finished: true, total_tokens: 1234 },
        ],
      }),
    );
    const cards = items.filter((it) => it.kind === "tool");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ name: "Agent", toolUseId: "call_1" });
    expect(cards[0].kind === "tool" && cards[0].subagent?.agentId).toBe("a1");
    // 占位卡要排在最前面：它比这一页更早。
    expect(items[0].kind).toBe("tool");
  });

  it("这一页已经有那张卡时不重复补", () => {
    const agentLine = {
      type: "assistant",
      timestamp: "2026-03-01T10:00:03.000Z",
      message: {
        id: "msg-agent",
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "Agent", input: { description: "审查后端" } }],
      },
    };
    const items = itemsFromTranscript(
      payload([userLine("第一问"), agentLine], {
        subagents: [{ agent_id: "a1", tool_use_id: "call_1", description: "审查后端", finished: true }],
      }),
    );
    expect(items.filter((it) => it.kind === "tool")).toHaveLength(1);
  });

  /**
   * 回归用例（用户截图：「已完成的三个子代理状态灯怎么不是绿的」）。
   *
   * 成败只写在 `<task-notification>` 那条 user 行里，而它落在哪一页是随机的。
   * 分页把它翻出窗口之后，前端只剩 `finished`（收尾 ≠ 成功），于是三个早就跑完的
   * 子代理全被收成「已停止」——主题色点，看着像被打断。
   *
   * 后端现在整份扫描时记下结论（`subagents[].status`），这里按它画绿点。
   */
  it("窗口外的子代理按后端给的结论画绿点，而不是「已停止」", () => {
    const items = itemsFromTranscript(
      payload([userLine("第一问"), assistantLine("第一答")], {
        subagents: [
          {
            agent_id: "a1",
            tool_use_id: "call_1",
            description: "审查后端",
            finished: true,
            status: "completed",
            started_at: Date.parse("2026-03-01T10:00:00.000Z"),
          },
        ],
      }),
    );
    const card = items.find((it) => it.kind === "tool");
    expect(card && card.kind === "tool" && card.subagent?.status).toBe("completed");
    // 发起时刻来自后端（拿「这一页最后一行」会算成 0 秒）。
    expect(card?.ts).toBe(Date.parse("2026-03-01T10:00:00.000Z"));
  });

  it("结论是 failed 时画红点（不是「已停止」）", () => {
    const items = itemsFromTranscript(
      payload([userLine("第一问")], {
        subagents: [
          { agent_id: "a1", tool_use_id: "call_1", description: "审查", finished: true, status: "failed" },
        ],
      }),
    );
    const card = items.find((it) => it.kind === "tool");
    expect(card && card.kind === "tool" && card.subagent?.status).toBe("failed");
  });
});
