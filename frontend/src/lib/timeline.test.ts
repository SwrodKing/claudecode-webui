import { describe, expect, it } from "vitest";
import type { Item, ToolItem } from "./model";
import {
  TIMELINE_TOOLS,
  buildTimelineTree,
  formatTimelineProgress,
  parseTimelinePullResult,
  parseTimelineReadResult,
  parseTimelineToolResult,
  parseTimelineTreeResult,
  timelineInputText,
  timelinePromptContent,
  timelineReceiptOf,
  timelineStatusLabel,
  timelineToolSignal,
} from "./timeline";
import { appendPromptEcho } from "./normalize";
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

describe("parseTimelineTreeResult", () => {
  it("解析 active_tree_id、当前树与全部树，缺失字段安全兜底", () => {
    const raw = JSON.stringify({
      active_tree_id: "tree-1",
      tree: { id: "tree-1", title: "端到端审查", progress: 0.5, status: "active", counts: { total: 4, done: 2 } },
      trees: [
        { id: "tree-1", title: "端到端审查", progress: 0.5, status: "active" },
        { id: "tree-0", title: "旧树", progress: 1, status: "done" },
      ],
    });
    const parsed = parseTimelineTreeResult(raw);
    expect(parsed?.activeTreeId).toBe("tree-1");
    expect(parsed?.tree?.title).toBe("端到端审查");
    expect(parsed?.tree?.counts).toEqual({ total: 4, done: 2, active: 0, pending: 0, blocked: 0, paused: 0 });
    expect(parsed?.trees.map((tree) => tree.title)).toEqual(["端到端审查", "旧树"]);
    expect(parseTimelineTreeResult("not json")).toBeNull();
    expect(parseTimelineTreeResult(`{"foo":1}`)).toBeNull();
  });

  it("空结果（还没有任务树）仍解析成空树列表", () => {
    const parsed = parseTimelineTreeResult(`{"active_tree_id":"","tree":null,"trees":[]}`);
    expect(parsed).toEqual({ activeTreeId: "", tree: null, trees: [] });
  });
});

describe("parseTimelineReadResult", () => {
  it("区分整棵树 / 单个任务 / 按状态过滤三种形态", () => {
    const full = parseTimelineReadResult(
      JSON.stringify({
        active_tree_id: "t1",
        tree: {
          id: "t1",
          title: "发布",
          status: "active",
          progress: 0.25,
          parts: { done: 0.25, active: 0, pending: 0.75, blocked: 0 },
          counts: { total: 2, done: 0, active: 1, pending: 1, blocked: 0, paused: 0 },
          tasks: [
            { id: "a", title: "实现", status: "active", done: [0, 2], weight: 1, progress: 0, parts: {} },
            { id: "b", parent: "a", title: "验证", status: "pending", done: [0, 1], weight: 1, progress: 0, parts: {} },
          ],
        },
        trees: [],
      }),
    );
    expect(full?.kind).toBe("full");
    if (full?.kind === "full") {
      expect(full.tree?.tasks?.map((task) => task.id)).toEqual(["a", "b"]);
      expect(full.tree?.tasks?.[1]?.parent).toBe("a");
    }

    const detail = parseTimelineReadResult(
      JSON.stringify({
        tree: { id: "t1", title: "发布", status: "active", progress: 0.25, counts: {} },
        task: { id: "a", title: "实现", status: "active", note: "进行中", done: [1, 2], progress: 0.5, parts: {} },
      }),
    );
    expect(detail?.kind).toBe("task");
    if (detail?.kind === "task") {
      expect(detail.task.title).toBe("实现");
      expect(detail.task.note).toBe("进行中");
    }

    const filtered = parseTimelineReadResult(
      JSON.stringify({
        tree: { id: "t1", title: "发布", status: "active", progress: 0.25, counts: {} },
        tasks: [{ id: "b", title: "验证", status: "pending", done: [0, 1], progress: 0, parts: {} }],
        total: 3,
        has_more: true,
      }),
    );
    expect(filtered).toMatchObject({ kind: "filter", total: 3, hasMore: true });
    if (filtered?.kind === "filter") expect(filtered.tasks.map((task) => task.id)).toEqual(["b"]);
  });

  it("认不出的结果返回 null", () => {
    expect(parseTimelineReadResult("raw")).toBeNull();
    expect(parseTimelineReadResult(`{"tasks":"bad"}`)).toBeNull();
  });
});

describe("parseTimelinePullResult", () => {
  it("解析 next、计数与待办叶子，未知/缺字段安全兜底", () => {
    const parsed = parseTimelinePullResult(
      JSON.stringify({
        tree: { id: "t1", title: "发布", status: "active", progress: 0.5, counts: { total: 3, done: 1 } },
        next: "work",
        counts: { total: 3, done: 1, active: 1, pending: 1, blocked: 0, paused: 0 },
        tasks: [
          { id: "a", title: "实现", status: "active", done: [1, 2], progress: 0.5, note: "正在做" },
        ],
        total: 5,
        has_more: true,
      }),
    );
    expect(parsed?.next).toBe("work");
    expect(parsed?.tree?.title).toBe("发布");
    expect(parsed?.total).toBe(5);
    expect(parsed?.hasMore).toBe(true);
    expect(parsed?.tasks[0]).toMatchObject({ id: "a", title: "实现", status: "active", progress: 0.5, note: "正在做" });
    expect(parseTimelinePullResult("plain")).toBeNull();
    expect(parseTimelinePullResult(`{"next":1}`)).toBeNull();
  });

  it("没有任务树时返回空结果", () => {
    const parsed = parseTimelinePullResult(
      JSON.stringify({
        tree: null,
        next: "plan",
        counts: {},
        tasks: [],
        total: 0,
        has_more: false,
      }),
    );
    expect(parsed?.tree).toBeNull();
    expect(parsed?.next).toBe("plan");
    expect(parsed?.tasks).toEqual([]);
  });
});

describe("timelineInputText", () => {
  it("取标量字符串入参并裁剪，缺失 / 非字符串返回空串", () => {
    expect(timelineInputText({ action: " start ", title: 1 }, "action")).toBe("start");
    expect(timelineInputText({ action: "start" }, "title")).toBe("");
    expect(timelineInputText(null, "action")).toBe("");
  });
});

describe("timelinePromptContent", () => {
  it("只摘出时间线讨论 / 控制请求里的「内容」", () => {
    const prompt = [
      "时间线 · 用户留言",
      "目标：任务「检查变更」（a）· 计划「发布评审」（tree-1）",
      "回复引用：note-1",
      "请求：继续",
      "内容：继续所选范围内的任务，保留进度。",
      "请在安全节点处理这条用户留言：需要修改任务树时用 timeline_tasks。",
    ].join("\n");
    expect(timelinePromptContent(prompt)).toBe("继续所选范围内的任务，保留进度。");
    expect(timelinePromptContent("普通用户消息")).toBeNull();
  });

  it("内容可以跨多行，且不把尾部处理指引算进去", () => {
    const prompt = "时间线 · 用户留言\n目标：计划\n回复引用：note-2\n内容：第一行\n第二行\n请在安全节点处理这条用户留言：请回复";
    expect(timelinePromptContent(prompt)).toBe("第一行\n第二行");
  });

  it("applied via normalize: prompt echo only shows the content", () => {
    const prompt = "时间线 · 用户留言\n目标：计划\n回复引用：note-3\n内容：这里为什么要改？\n请在安全节点处理这条用户留言：请回复";
    const items = appendPromptEcho([], { text: prompt, interjected: true });
    expect(items).toHaveLength(1);
    expect(items[0].kind === "user" ? items[0].text : "").toBe("这里为什么要改？");
    expect(items[0].kind === "user" ? items[0].interjected : false).toBe(true);
  });
});
