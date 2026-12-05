import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ url: string; init?: RequestInit }> = [];
let reply: unknown = null;
let failure: Error | null = null;

vi.mock("./runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (failure) throw failure;
      return reply;
    }),
  };
});

const {
  dropDraftAttachmentsOnServer,
  fetchDraftAttachment,
  rebindDraftAttachments,
  releaseDraftAttachment,
  uploadDraftAttachment,
} = await import("./draftAttachmentStore");

const sha = `sha256:${"a".repeat(64)}`;

const attachment = {
  id: "local-1",
  name: "截图.png",
  mediaType: "image/png",
  data: "iVBORw0KGgo=",
  size: 8,
  kind: "image" as const,
};

beforeEach(() => {
  calls.length = 0;
  reply = null;
  failure = null;
});

describe("uploadDraftAttachment", () => {
  it("成功时返回服务端的内容地址", async () => {
    reply = { id: sha, size: 8 };
    await expect(uploadDraftAttachment("s1", attachment)).resolves.toBe(sha);
    expect(calls[0].url).toBe("/api/attachments");
    expect(calls[0].init?.method).toBe("POST");
    const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ key: "s1", name: "截图.png", media_type: "image/png", data: "iVBORw0KGgo=" });
  });

  it("失败时返回空串，不抛错（草稿不能因为存不下来就用不了）", async () => {
    failure = new Error("503");
    await expect(uploadDraftAttachment("s1", attachment)).resolves.toBe("");
  });

  it("响应里没有 id 时也当失败", async () => {
    reply = {};
    await expect(uploadDraftAttachment("s1", attachment)).resolves.toBe("");
  });

  it("没有草稿键时不发请求", async () => {
    await expect(uploadDraftAttachment("", attachment)).resolves.toBe("");
    expect(calls).toHaveLength(0);
  });
});

describe("fetchDraftAttachment", () => {
  it("取回的附件与本地读出来的形状一致，能直接进 files state", async () => {
    reply = { data: "iVBORw0KGgo=" };
    const got = await fetchDraftAttachment({ id: sha, name: "a.png", mediaType: "image/png", size: 8 });
    expect(got).toEqual({
      id: sha,
      name: "a.png",
      mediaType: "image/png",
      data: "iVBORw0KGgo=",
      size: 8,
      kind: "image",
    });
  });

  it("按媒体类型判 kind", async () => {
    reply = { data: "JVBERi0=" };
    const pdf = await fetchDraftAttachment({ id: sha, name: "a.pdf", mediaType: "application/pdf", size: 4 });
    expect(pdf?.kind).toBe("pdf");
    const text = await fetchDraftAttachment({ id: sha, name: "a.txt", mediaType: "text/plain", size: 2 });
    expect(text?.kind).toBe("text");
  });

  it("取不回来时返回 null（调用方据此把清单里的那条剔掉）", async () => {
    failure = new Error("404");
    await expect(fetchDraftAttachment({ id: sha, name: "a.png", mediaType: "image/png", size: 8 })).resolves.toBeNull();
  });

  it("响应里没有 data 时也当失败", async () => {
    reply = {};
    await expect(fetchDraftAttachment({ id: sha, name: "a.png", mediaType: "image/png", size: 8 })).resolves.toBeNull();
  });
});

describe("release / rebind / drop", () => {
  it("release 走 DELETE 并带上键与 id", async () => {
    reply = { ok: true };
    await releaseDraftAttachment("s1", sha);
    expect(calls[0].url).toBe("/api/attachments");
    expect(calls[0].init?.method).toBe("DELETE");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ key: "s1", id: sha });
  });

  it("release 失败不抛错", async () => {
    failure = new Error("boom");
    await expect(releaseDraftAttachment("s1", sha)).resolves.toBeUndefined();
  });

  it("rebind 走 /api/attachments/rebind", async () => {
    reply = { ok: true };
    await rebindDraftAttachments("ws:/w", "new-1");
    expect(calls[0].url).toBe("/api/attachments/rebind");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ from: "ws:/w", to: "new-1" });
  });

  it("rebind 同一个键时不发请求", async () => {
    await rebindDraftAttachments("s1", "s1");
    expect(calls).toHaveLength(0);
  });

  it("drop 把键放进 query", async () => {
    reply = { ok: true };
    await dropDraftAttachmentsOnServer("s 1");
    expect(calls[0].url).toBe("/api/attachments/drop?key=s%201");
    expect(calls[0].init?.method).toBe("POST");
  });
});
