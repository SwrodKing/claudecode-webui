import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

/** 读取请求体：上传走原始字节流（Blob / ArrayBuffer），不再是 base64 JSON。 */
function bodyBytes(init?: RequestInit): Uint8Array {
  const body = init?.body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (body instanceof Uint8Array) return body;
  if (typeof body === "string") return new TextEncoder().encode(body);
  return new Uint8Array();
}

beforeEach(() => {
  calls.length = 0;
  reply = null;
  failure = null;
});

describe("uploadDraftAttachment", () => {
  it("成功时返回服务端的内容地址", async () => {
    reply = { id: sha, size: 8 };
    await expect(uploadDraftAttachment("s1", attachment)).resolves.toBe(sha);
    // 流式通道：`/api/attachments/upload?key=&name=&mediaType=`，body 是原始字节。
    expect(calls[0].url).toBe(
      "/api/attachments/upload?key=s1&name=%E6%88%AA%E5%9B%BE.png&mediaType=image%2Fpng",
    );
    expect(calls[0].init?.method).toBe("POST");
    expect((calls[0].init?.headers as Record<string, string>)["Content-Type"]).toBe("application/octet-stream");
    // base64 的 `iVBORw0KGgo=` 解出来是 8 字节的 PNG 头。
    expect([...bodyBytes(calls[0].init)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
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

  it("非图片不拉字节：只带内容地址（GB 级的 zip 不该取回 base64）", async () => {
    // 没有任何 reply / 失败注入：只要对非图片发了请求就会抛错返回 null。
    const zip = await fetchDraftAttachment({ id: sha, name: "a.zip", mediaType: "application/zip", size: 2 << 30 });
    expect(zip).toEqual({
      id: sha,
      name: "a.zip",
      mediaType: "application/zip",
      data: "",
      size: 2 << 30,
      kind: "file",
    });
    expect(calls).toHaveLength(0);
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

describe("uploadDraftAttachment 带进度（走 XHR）", () => {
  /** 造一个够用的 XMLHttpRequest 桩：能记录 open/send，并能手动触发进度与完成。 */
  function stubXhr(replyBody: string, status = 200) {
    const sent: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    class FakeXhr {
      status = 0;
      responseText = "";
      upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      private record = { url: "", headers: {} as Record<string, string>, body: null as unknown };
      open(_method: string, url: string) {
        this.record.url = url;
      }
      setRequestHeader(name: string, value: string) {
        this.record.headers[name] = value;
      }
      send(body: unknown) {
        this.record.body = body;
        sent.push(this.record);
        // 异步完成：先给一次 50% 进度，再落定结果。
        queueMicrotask(() => {
          this.upload.onprogress?.({ loaded: 4, total: 8, lengthComputable: true });
          this.upload.onprogress?.({ loaded: 8, total: 8, lengthComputable: true });
          this.status = status;
          this.responseText = replyBody;
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr as unknown as typeof XMLHttpRequest);
    return sent;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("有进度回调时走 XHR，并把进度报给调用方", async () => {
    const sent = stubXhr(JSON.stringify({ id: sha, size: 8 }));
    const seen: number[] = [];
    const got = await uploadDraftAttachment("s1", attachment, (loaded) => seen.push(loaded));
    expect(got).toBe(sha);
    expect(seen).toEqual([4, 8]);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(
      "/api/attachments/upload?key=s1&name=%E6%88%AA%E5%9B%BE.png&mediaType=image%2Fpng",
    );
    // 鉴权头与 `apiFetch` 同一口径；请求体是原始字节。
    expect(sent[0].headers["Content-Type"]).toBe("application/octet-stream");
    expect(sent[0].body).toBeInstanceOf(ArrayBuffer);
  });

  it("XHR 非 2xx 时返回空串（与 fetch 路同一语义）", async () => {
    stubXhr("{}", 503);
    await expect(uploadDraftAttachment("s1", attachment, () => {})).resolves.toBe("");
  });

  it("XHR 响应不是 JSON 时返回空串", async () => {
    stubXhr("not json");
    await expect(uploadDraftAttachment("s1", attachment, () => {})).resolves.toBe("");
  });

  it("lengthComputable 为 false 时用文件大小当分母", async () => {
    const denominators: number[] = [];
    class FakeXhr {
      status = 200;
      responseText = JSON.stringify({ id: sha });
      upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      send() {
        queueMicrotask(() => {
          // total 是 0 且不可计算：分母必须回落到 attachment.size（8）。
          this.upload.onprogress?.({ loaded: 3, total: 0, lengthComputable: false });
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr as unknown as typeof XMLHttpRequest);
    await uploadDraftAttachment("s1", attachment, (_loaded, total) => denominators.push(total));
    expect(denominators).toEqual([8]);
  });
});
