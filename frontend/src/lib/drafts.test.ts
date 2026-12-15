import { beforeEach, describe, expect, it } from "vitest";
import {
  DRAFT_MAX_AGE_MS,
  MAX_DRAFT_CHARS,
  MAX_DRAFT_ENTRIES,
  carryDraft,
  draftKeyFor,
  dropDraft,
  moveDraft,
  pruneDraftMap,
  readDraft,
  readDraftContent,
  writeDraft,
  writeDraftContent,
} from "./drafts";

beforeEach(() => {
  localStorage.clear();
});

describe("drafts 存取", () => {
  it("按对话各存一份，互不覆盖", () => {
    writeDraft("s1", "给 s1 打的字");
    writeDraft("s2", "给 s2 打的字");
    expect(readDraft("s1")).toBe("给 s1 打的字");
    expect(readDraft("s2")).toBe("给 s2 打的字");
    // 没有草稿的对话拿到空串（不是 undefined，组件直接当 value 用）
    expect(readDraft("s3")).toBe("");
  });

  it("空正文（含纯空白）等于删掉这一条", () => {
    writeDraft("s1", "abc");
    writeDraft("s1", "   \n\t ");
    expect(readDraft("s1")).toBe("");
    expect(localStorage.getItem("ccweb-drafts")).toBeNull();
  });

  it("重复编辑只留最后一次，且溢出时先淘汰最久没动的", () => {
    // at 必须是「现在」附近的时间：超过保留期会被当成过期草稿丢掉。
    const now = Date.now();
    writeDraft("s1", "一", now - 3000);
    writeDraft("s2", "二", now - 2000);
    writeDraft("s1", "一改", now - 1000);
    expect(readDraft("s1")).toBe("一改");

    for (let i = 0; i < MAX_DRAFT_ENTRIES - 1; i += 1) writeDraft(`x${i}`, `草稿 ${i}`, now + i);
    expect(readDraft("s2")).toBe(""); // 最久没动的那条被淘汰
    expect(readDraft("s1")).toBe("一改");
  });

  it("超长草稿不落盘（一条巨稿写失败会连累整张表）", () => {
    writeDraft("s1", "a".repeat(MAX_DRAFT_CHARS + 1));
    expect(readDraft("s1")).toBe("");
  });

  it("超长正文不清掉已存的那一版：粘贴一大段日志不该把草稿抹成空白", () => {
    writeDraft("s1", "先打到一半的提示词");
    writeDraft("s1", "b".repeat(MAX_DRAFT_CHARS + 1));
    expect(readDraft("s1")).toBe("先打到一半的提示词");
    // 改短之后又能正常覆盖
    writeDraft("s1", "改短了");
    expect(readDraft("s1")).toBe("改短了");
  });

  it("没有 key（既没有会话也没有工作区）时不写也不读", () => {
    writeDraft("", "不该存的字");
    expect(localStorage.getItem("ccweb-drafts")).toBeNull();
    expect(readDraft("")).toBe("");
  });

  it("storage 里是坏 JSON / 非对象时当没有草稿，不抛错", () => {
    localStorage.setItem("ccweb-drafts", "{不是 json");
    expect(readDraft("s1")).toBe("");
    localStorage.setItem("ccweb-drafts", "\"字符串\"");
    expect(readDraft("s1")).toBe("");
    // 坏数据不会让后续写入失效
    writeDraft("s1", "还能存");
    expect(readDraft("s1")).toBe("还能存");
  });
});

describe("drafts 过期与搬迁", () => {
  it("过期草稿既不读出也会在 prune 时丢掉", () => {
    const stale = Date.now() - DRAFT_MAX_AGE_MS - 1;
    writeDraft("old", "很久以前打的", stale);
    expect(readDraft("old")).toBe("");
    expect(pruneDraftMap({ old: { text: "很久以前打的", at: stale } })).toEqual({});
  });

  it("moveDraft 把新对话页的草稿迁到刚建好的会话 id 下", () => {
    writeDraft("ws:/work", "还没建会话时打的字");
    moveDraft("ws:/work", "uuid-1");
    expect(readDraft("uuid-1")).toBe("还没建会话时打的字");
    expect(readDraft("ws:/work")).toBe("");
  });

  it("moveDraft 不覆盖目标已有的草稿（宁可留新的那份）", () => {
    writeDraft("ws:/work", "旧的");
    writeDraft("uuid-1", "新的");
    moveDraft("ws:/work", "uuid-1");
    expect(readDraft("uuid-1")).toBe("新的");
    expect(readDraft("ws:/work")).toBe("");
  });

  // 换工作区走 carryDraft：源有内容就覆盖目标那份（用户眼前那份不能丢），源清空。
  it("carryDraft 源非空时覆盖目标并清空源", () => {
    writeDraft("ws:/a", "A 里打的");
    writeDraft("ws:/b", "B 里原来打的");
    carryDraft("ws:/a", "ws:/b");
    expect(readDraft("ws:/b")).toBe("A 里打的");
    expect(readDraft("ws:/a")).toBe("");
  });

  it("carryDraft 源为空时目标原样不动", () => {
    writeDraft("ws:/b", "B 里原来打的");
    carryDraft("ws:/a", "ws:/b");
    expect(readDraft("ws:/b")).toBe("B 里原来打的");
  });

  it("carryDraft 把引用一起带过去（含 blocks）", () => {
    writeDraftContent("ws:/a", { text: "正文", quotes: ["引文"] });
    carryDraft("ws:/a", "ws:/b");
    expect(readDraftContent("ws:/b")).toEqual({ text: "正文", quotes: ["引文"] });
    expect(readDraftContent("ws:/a")).toEqual({ text: "", quotes: [] });
  });

  it("dropDraft 只删这一条", () => {
    writeDraft("s1", "一");
    writeDraft("s2", "二");
    dropDraft("s1");
    expect(readDraft("s1")).toBe("");
    expect(readDraft("s2")).toBe("二");
  });
});

describe("drafts 的引用块", () => {
  it("正文与引用一起存、一起读", () => {
    writeDraftContent("s1", { text: "我的问题", quotes: ["引文一", "引文二"] });
    expect(readDraftContent("s1")).toEqual({ text: "我的问题", quotes: ["引文一", "引文二"] });
    // readDraft 只给正文（老的调用方还在用）
    expect(readDraft("s1")).toBe("我的问题");
  });

  it("只有引用、没有正文时草稿仍然存在（那是用户最不想丢的一格）", () => {
    writeDraftContent("s1", { text: "", quotes: ["只有引用"] });
    expect(readDraftContent("s1").quotes).toEqual(["只有引用"]);
    expect(readDraft("s1")).toBe("");
  });

  it("正文与引用都空才删掉这一条", () => {
    writeDraftContent("s1", { text: "有正文", quotes: ["有引用"] });
    writeDraftContent("s1", { text: "   ", quotes: [] });
    expect(readDraftContent("s1")).toEqual({ text: "", quotes: [] });
    expect(localStorage.getItem("ccweb-drafts")).toBeNull();
  });

  it("writeDraft 改正文时不会顺手删掉已有的引用", () => {
    writeDraftContent("s1", { text: "起头", quotes: ["引文"] });
    writeDraft("s1", "改过的正文");
    expect(readDraftContent("s1")).toEqual({ text: "改过的正文", quotes: ["引文"] });
    // 反过来：正文清空也不能把引用一起带走
    writeDraft("s1", "");
    expect(readDraftContent("s1")).toEqual({ text: "", quotes: ["引文"] });
  });

  it("老草稿没有 quotes 字段时读成空数组", () => {
    localStorage.setItem("ccweb-drafts", JSON.stringify({ s1: { text: "老格式", at: Date.now() } }));
    expect(readDraftContent("s1")).toEqual({ text: "老格式", quotes: [] });
  });

  it("坏数据（quotes 不是字符串数组）被过滤掉，不抛错", () => {
    localStorage.setItem(
      "ccweb-drafts",
      JSON.stringify({ s1: { text: "正文", quotes: ["好的", 3, null, "   "], at: Date.now() } }),
    );
    expect(readDraftContent("s1").quotes).toEqual(["好的"]);
  });

  it("moveDraft 把引用一起搬到新键（新对话页 → 刚建好的会话）", () => {
    writeDraftContent("ws:/work", { text: "还没建会话时打的字", quotes: ["引文"] });
    moveDraft("ws:/work", "uuid-1");
    expect(readDraftContent("uuid-1")).toEqual({ text: "还没建会话时打的字", quotes: ["引文"] });
    expect(readDraftContent("ws:/work")).toEqual({ text: "", quotes: [] });
  });
});

describe("draftKeyFor", () => {  it("有会话用会话 id，没有会话按工作区分桶", () => {
    expect(draftKeyFor("uuid-1", "/work")).toBe("uuid-1");
    expect(draftKeyFor(null, "/work")).toBe("ws:/work");
    expect(draftKeyFor("", "/work")).toBe("ws:/work");
    expect(draftKeyFor(undefined, undefined)).toBe("");
  });
});
