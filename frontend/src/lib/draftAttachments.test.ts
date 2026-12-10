import { beforeEach, describe, expect, it } from "vitest";
import {
  DRAFT_ATTACHMENT_MAX_AGE_MS,
  MAX_DRAFT_ATTACHMENTS,
  draftAttachmentKeyFor,
  dropDraftAttachments,
  moveDraftAttachments,
  pruneRefMap,
  readDraftAttachments,
  writeDraftAttachments,
  type DraftAttachmentRef,
} from "./draftAttachments";

beforeEach(() => {
  localStorage.clear();
});

function ref(id: string, at = Date.now()): DraftAttachmentRef {
  return { id, name: `${id}.png`, mediaType: "image/png", size: 1024, at };
}

describe("draftAttachments 存取", () => {
  it("按对话各存一份，互不覆盖", () => {
    writeDraftAttachments("s1", [ref("a")]);
    writeDraftAttachments("s2", [ref("b")]);
    expect(readDraftAttachments("s1").map((r) => r.id)).toEqual(["a"]);
    expect(readDraftAttachments("s2").map((r) => r.id)).toEqual(["b"]);
    expect(readDraftAttachments("s3")).toEqual([]);
  });

  it("空数组等于删掉这一条", () => {
    writeDraftAttachments("s1", [ref("a")]);
    writeDraftAttachments("s1", []);
    expect(readDraftAttachments("s1")).toEqual([]);
    expect(localStorage.getItem("ccweb2-draft-attachments")).toBeNull();
  });

  it("清单的键与正文草稿同一套规则", () => {
    // 两边的键必须一致，否则切对话时正文换了而附件没换。
    expect(draftAttachmentKeyFor("s1", "/w")).toBe("s1");
    expect(draftAttachmentKeyFor(null, "/w")).toBe("ws:/w");
    expect(draftAttachmentKeyFor(null, null)).toBe("");
  });

  it("空键不落盘", () => {
    writeDraftAttachments("", [ref("a")]);
    expect(localStorage.getItem("ccweb2-draft-attachments")).toBeNull();
  });

  it("超过上限时截断而不是整条丢掉", () => {
    const many = Array.from({ length: MAX_DRAFT_ATTACHMENTS + 5 }, (_, i) => ref(`id${i}`));
    writeDraftAttachments("s1", many);
    expect(readDraftAttachments("s1")).toHaveLength(MAX_DRAFT_ATTACHMENTS);
  });

  it("过期清单读不出来", () => {
    const old = Date.now() - DRAFT_ATTACHMENT_MAX_AGE_MS - 1000;
    writeDraftAttachments("s1", [ref("a")], old);
    expect(readDraftAttachments("s1")).toEqual([]);
  });

  it("坏 JSON 当成没有附件", () => {
    localStorage.setItem("ccweb2-draft-attachments", "{不是 json");
    expect(readDraftAttachments("s1")).toEqual([]);
  });

  it("畸形条目被丢掉，合法条目保留", () => {
    localStorage.setItem(
      "ccweb2-draft-attachments",
      JSON.stringify({
        s1: {
          at: Date.now(),
          items: [ref("good"), { id: "", name: "x", mediaType: "text/plain", size: 1, at: Date.now() }, null],
        },
      }),
    );
    expect(readDraftAttachments("s1").map((r) => r.id)).toEqual(["good"]);
  });
});

describe("清单搬迁与丢弃", () => {
  it("moveDraftAttachments 把清单搬到新键", () => {
    writeDraftAttachments("ws:/w", [ref("a")]);
    moveDraftAttachments("ws:/w", "new-1");
    expect(readDraftAttachments("ws:/w")).toEqual([]);
    expect(readDraftAttachments("new-1").map((r) => r.id)).toEqual(["a"]);
  });

  it("目标键已有清单时合并，不覆盖", () => {
    writeDraftAttachments("from", [ref("a"), ref("b")]);
    writeDraftAttachments("to", [ref("c")]);
    moveDraftAttachments("from", "to");
    // 两边都是用户还想要的图，覆盖等于悄悄删掉一份。
    expect(readDraftAttachments("to").map((r) => r.id).sort()).toEqual(["a", "b", "c"]);
  });

  it("合并时去重（同一份字节在两边都有）", () => {
    writeDraftAttachments("from", [ref("same"), ref("a")]);
    writeDraftAttachments("to", [ref("same")]);
    moveDraftAttachments("from", "to");
    expect(readDraftAttachments("to").map((r) => r.id).sort()).toEqual(["a", "same"]);
  });

  it("同一个键或空键时不做任何事", () => {
    writeDraftAttachments("s1", [ref("a")]);
    moveDraftAttachments("s1", "s1");
    moveDraftAttachments("", "s2");
    expect(readDraftAttachments("s1").map((r) => r.id)).toEqual(["a"]);
    expect(readDraftAttachments("s2")).toEqual([]);
  });

  it("dropDraftAttachments 丢掉某条对话的清单", () => {
    writeDraftAttachments("s1", [ref("a")]);
    writeDraftAttachments("s2", [ref("b")]);
    dropDraftAttachments("s1");
    expect(readDraftAttachments("s1")).toEqual([]);
    expect(readDraftAttachments("s2").map((r) => r.id)).toEqual(["b"]);
  });
});

describe("pruneRefMap", () => {
  it("丢掉空表、过期与非法条目", () => {
    const now = Date.now();
    const out = pruneRefMap(
      {
        keep: { at: now, items: [ref("a", now)] },
        empty: { at: now, items: [] },
        stale: { at: now - DRAFT_ATTACHMENT_MAX_AGE_MS - 1, items: [ref("b", now)] },
        broken: { at: now, items: [] } as never,
      },
      now,
    );
    expect(Object.keys(out)).toEqual(["keep"]);
  });

  it("不改入参", () => {
    const now = Date.now();
    const input = { keep: { at: now, items: [ref("a", now)] } };
    pruneRefMap(input, now);
    expect(Object.keys(input)).toEqual(["keep"]);
  });
});
