import { describe, expect, it } from "vitest";
import { imageSrcOf, isExternalImage } from "./imageRef";

/**
 * 这条函数的全部意义是**两种图片形态都要能画出来**：本地刚发的消息只有 base64，
 * 转录回放时后端把字节外置、只留一个 sha256。漏掉外置那条分支的表现是
 * 「用户发过的截图变成一张破图」，而且只有刷新之后才出现（实时流走的是 base64）。
 */
describe("imageSrcOf", () => {
  it("内联 base64：拼成 data URL", () => {
    const src = imageSrcOf({ mediaType: "image/png", data: "AAAA" }, "sess-1");
    expect(src).toBe("data:image/png;base64,AAAA");
  });

  it("外置：走 /api/history/image，不用空的 data", () => {
    const ref = "a".repeat(64);
    const src = imageSrcOf({ mediaType: "image/png", data: "", ref }, "sess-1");
    expect(src).toContain("/api/history/image");
    expect(src).toContain(`id=sess-1`);
    expect(src).toContain(`ref=${ref}`);
    // 绝不能退回 data URL：那会得到一张 `data:image/png;base64,` 的破图。
    expect(src.startsWith("data:")).toBe(false);
  });

  it("外置优先于内联（两种都在时用外置，省掉 base64）", () => {
    const ref = "b".repeat(64);
    const src = imageSrcOf({ mediaType: "image/png", data: "AAAA", ref }, "sess-1");
    expect(src).toContain("/api/history/image");
  });

  it("外置但缺会话 id：返回空串（宁可不画，也不拼一个必然 404 的地址）", () => {
    expect(imageSrcOf({ mediaType: "image/png", data: "", ref: "c".repeat(64) }, "")).toBe("");
  });

  it("两种都取不到：返回空串", () => {
    expect(imageSrcOf({ mediaType: "image/png", data: "" }, "sess-1")).toBe("");
  });

  it("外置的带 token（<img> 带不上 Authorization 头）", () => {
    localStorage.setItem("ccweb2-token", "tok-1");
    try {
      const src = imageSrcOf({ mediaType: "image/png", data: "", ref: "d".repeat(64) }, "sess-1");
      expect(src).toContain("token=tok-1");
    } finally {
      localStorage.removeItem("ccweb2-token");
    }
  });
});

describe("isExternalImage", () => {
  it("有 ref 就是外置的", () => {
    expect(isExternalImage({ mediaType: "image/png", data: "", ref: "e".repeat(64) })).toBe(true);
    expect(isExternalImage({ mediaType: "image/png", data: "AAAA" })).toBe(false);
  });
});
