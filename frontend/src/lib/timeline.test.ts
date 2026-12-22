import { describe, expect, it } from "vitest";
import type { Item, ToolItem } from "./model";
import {
  TIMELINE_TOOLS,
  buildTimelineTree,
  formatTimelineProgress,
  parseTimelineToolResult,
  timelineReceiptOf,
  timelineStatusLabel,
  timelineToolSignal,
} from "./timeline";
import type { TimelineTask } from "../transport/types";

function task(over: Partial<TimelineTask> & Pick<TimelineTask, "id" | "title">): TimelineTask {
  return {
    status: "pending",
    done: [0, 1],
    weight: 1,
    progress: 0,
    parts: { done: 0, active: 0, pending: 1, blocked: 0 },
    ...over,
  };
}

describe("formatTimelineProgress", () => {
  it("整数与小数按最多两位展示，未完成不会显示成 100%", () => {
    expect(formatTimelineProgress(0.75)).toBe("75");
    expect(formatTimelineProgress(1 / 3)).toBe("33.33");
    expect(formatTimelineProgress(0.9999)).toBe("99.99");
    expect(formatTimelineProgress(1)).toBe("100");
    expect(formatTimelineProgress(0)).toBe("0");
  });
});

describe("buildTimelineTree", () => {
  it("按 parent 装回树并保持原顺序，过滤 retired", () => {
    const roots = buildTimelineTree([
      task({ id: "g", title: "分组" }),
      task({ id: "a", title: "子任务 A", parent: "g" }),
      task({ id: "b", title: "子任务 B", parent: "g", status: "retired" }),
      task({ id: "c", title: "顶层" }),
    ]);
    expect(roots.map((node) => node.task.id)).toEqual(["g", "c"]);
    expect(roots[0].children.map((node) => node.task.id)).toEqual(["a"]);
  });
});

describe("timelineStatusLabel", () => {
  it("按语言返回状态文案", () => {
    const pick = (locale: "zh" | "en") => (zhText: string, en?: string) =>
      locale === "en" ? (en ?? zhText) : zhText;
    expect(timelineStatusLabel("blocked", pick("zh"))).toBe("已阻塞");
    expect(timelineStatusLabel("blocked", pick("en"))).toBe("Blocked");
  });
});

describe("parseTimelineToolResult / receipt", () => {
  const item: ToolItem = {
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: TIMELINE_TOOLS.tasks,
    input: {},
    result: JSON.stringify({
      tree: { id: "tree-1", title: "发布评审", progress: 0.75, status: "active" },
      receipt: {
        version: 1,
        tree_id: "tree-1",
        tree_title: "发布评审",
        at: 1000,
        before: 0.25,
        after: 0.75,
        total: 2,
        tasks: [
          { id: "a", title: "检查变更", status: "done", before: 0, after: 1 },
          { id: "b", title: "运行验证", status: "active", before: 0, after: 0.5, note: "进行中" },
        ],
      },
    }),
  };

  it("解析回执并在字段不合法时返回 null", () => {
    expect(parseTimelineToolResult(item.result)?.tree?.title).toBe("发布评审");
    expect(timelineReceiptOf(item)?.after).toBe(0.75);
    expect(timelineReceiptOf({ ...item, result: "not json" })).toBeNull();
    expect(timelineReceiptOf({ ...item, result: `{"receipt":{"before":1}}` })).toBeNull();
  });

  it("工具调用签名在结果到达时变化", () => {
    const pending: Item[] = [{ ...item, result: undefined, doneAt: undefined }];
    const done: Item[] = [{ ...item, doneAt: 1234 }];
    expect(timelineToolSignal(pending)).not.toBe(timelineToolSignal(done));
    expect(timelineToolSignal([])).toBe("");
    expect(timelineToolSignal([{ id: "u", seq: 0, ts: 0, kind: "user", text: "hi" }])).toBe("");
  });
});
