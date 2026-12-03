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
