import { describe, expect, it } from "vitest";
import {
  attachmentDataUrl,
  classifyAttachment,
  clipboardFiles,
  formatBytes,
  readAttachment,
  sniffAttachmentType,
  userBubblePayload,
  withPastedName,
} from "./attachments";

const bytes = (s: string) => new TextEncoder().encode(s);
const raw = (...b: number[]) => new Uint8Array(b);

describe("attachments", () => {
  it("按 MIME 与扩展名识别类型", () => {
    expect(classifyAttachment("a.png", "")).toBe("image");
    expect(classifyAttachment("a", "image/jpeg")).toBe("image");
    expect(classifyAttachment("a.pdf", "")).toBe("pdf");
    expect(classifyAttachment("a.md", "")).toBe("text");
    expect(classifyAttachment("a", "text/plain")).toBe("text");
    expect(classifyAttachment("a.svg", "image/svg+xml")).toBeNull();
    expect(classifyAttachment("a.zip", "application/zip")).toBeNull();
  });

  it("格式化体积", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(2 << 20)).toBe("2.0 MB");
  });
});

describe("无扩展名文件按内容嗅探", () => {
  it("UTF-8 文本（含中文）认成 text/plain", () => {
    expect(sniffAttachmentType(bytes("hello world\n"))).toEqual({ kind: "text", mediaType: "text/plain" });
    expect(sniffAttachmentType(bytes("系统清单\nversion = 3\n"))).toEqual({
      kind: "text",
      mediaType: "text/plain",
    });
  });

  it("图片按魔数认出来", () => {
    expect(sniffAttachmentType(raw(0x89, 0x50, 0x4e, 0x47, 0x0d))?.mediaType).toBe("image/png");
    expect(sniffAttachmentType(raw(0xff, 0xd8, 0xff, 0xe0))?.mediaType).toBe("image/jpeg");
    expect(sniffAttachmentType(bytes("GIF89a...."))?.mediaType).toBe("image/gif");
    expect(sniffAttachmentType(bytes("RIFF\0\0\0\0WEBPVP8 "))?.mediaType).toBe("image/webp");
  });

  it("PDF 允许头部有 BOM / 空行", () => {
    expect(sniffAttachmentType(bytes("%PDF-1.7\n"))?.kind).toBe("pdf");
    expect(sniffAttachmentType(bytes("\n\n%PDF-1.4\n"))?.kind).toBe("pdf");
  });

  it("二进制（压缩包 / 可执行 / 视频）仍然认不出", () => {
    // ZIP：`PK\x03\x04`；ELF：`\x7fELF`。两者都不含 NUL 以外的可打印线索，
    // 但 NUL 字节让它们落到「不是文本」这一侧。
    expect(sniffAttachmentType(raw(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00))).toBeNull();
    expect(sniffAttachmentType(raw(0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01))).toBeNull();
    expect(sniffAttachmentType(raw(0x00, 0x00, 0x00, 0x18, 0x66, 0x74))).toBeNull();
  });

  it("空字节 / 非法 UTF-8 不算文本", () => {
    expect(sniffAttachmentType(new Uint8Array())).toBeNull();
    expect(sniffAttachmentType(raw(0xff, 0xfe, 0x41))).toBeNull();
    // 截断在多字节字符中间（`中` = e4 b8 ad，只给前两个字节）也要认成文本：
    // 嗅探只读了前 4KB，切在字符中间是常态。
    expect(sniffAttachmentType(raw(0x68, 0x69, 0xe4, 0xb8))?.kind).toBe("text");
  });

  it("readAttachment 认不出名字时回落到嗅探：manifest 能当文本附件发出去", async () => {
    const file = new File([bytes("version = 3\n")], "manifest", { type: "" });
    const attachment = await readAttachment(file, "zh");
    expect(attachment.kind).toBe("text");
    expect(attachment.mediaType).toBe("text/plain");
  });

  it("readAttachment 接受压缩包（不再有类型闸门，对齐 dsh）", async () => {
    const zip = new File([raw(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00)], "a.zip", { type: "application/zip" });
    const attachment = await readAttachment(zip, "zh");
    expect(attachment.kind).toBe("file");
    expect(attachment.mediaType).toBe("application/zip");
    // 不预读 base64：上传走流式通道，原始 File 留在 `file` 上。
    expect(attachment.data).toBe("");
    expect(attachment.file).toBe(zip);
  });

  it("有扩展名的文本仍按扩展名走，不必读字节", async () => {
    const file = new File([bytes("{}")], "package.json", { type: "" });
    const attachment = await readAttachment(file, "zh");
    expect(attachment.mediaType).toBe("text/plain");
    expect(attachment.kind).toBe("text");
  });

  // 回归：缩略图/灯箱/本地气泡都用 `attachmentDataUrl` 拼 `<img src>`，而它只认
  // `data`——图片必须仍读出 base64（非图片留空，别把 GB 级文件读进内存）。
  it("图片读出了 base64（缩略图/灯箱/气泡要它），非图片 data 为空", async () => {
    const png = new File([raw(0x89, 0x50, 0x4e, 0x47)], "shot.png", { type: "image/png" });
    const image = await readAttachment(png, "zh");
    expect(image.kind).toBe("image");
    expect(attachmentDataUrl(image)).toMatch(/^data:image\/png;base64,.+/);

    const zip = new File([raw(0x50, 0x4b, 0x03, 0x04)], "a.zip", { type: "application/zip" });
    const file = await readAttachment(zip, "zh");
    expect(file.data).toBe("");
  });
});

describe("剪贴板粘贴", () => {
  const png = () => new File([new Uint8Array([137, 80, 78, 71])], "", { type: "image/png" });

  function clipboard(init: { items?: unknown[]; files?: File[] }): DataTransfer {
    return init as unknown as DataTransfer;
  }

  it("优先从 items 取文件（Safari / Linux 的 files 可能是空的）", () => {
    const file = png();
    const data = clipboard({ items: [{ kind: "file", getAsFile: () => file }], files: [] });
    expect(clipboardFiles(data)).toEqual([file]);
  });

  it("items 里没有文件时回落到 files", () => {
    const file = png();
    expect(clipboardFiles(clipboard({ items: [{ kind: "string" }], files: [file] }))).toEqual([file]);
  });

  it("纯文本粘贴没有文件（调用方据此不拦截默认行为）", () => {
    expect(clipboardFiles(clipboard({ items: [{ kind: "string" }], files: [] }))).toEqual([]);
    expect(clipboardFiles(null)).toEqual([]);
  });

  it("截图没有文件名时补一个可读的名字，已有名字则原样保留", () => {
    const at = new Date(2026, 10, 18, 22, 40, 27);
    expect(withPastedName(png(), at).name).toBe("clipboard-20261118-224027.png");
    expect(withPastedName(new File([new Uint8Array([1])], "", { type: "image/jpeg" }), at).name).toBe(
      "clipboard-20261118-224027.jpg",
    );
    const named = new File([new Uint8Array([1])], "shot.png", { type: "image/png" });
    expect(withPastedName(named, at)).toBe(named);
  });
});

describe("附件缩略图地址", () => {
  it("按 mediaType 拼 data URL（缩略图与预览共用）", () => {
    expect(
      attachmentDataUrl({
        id: "1",
        name: "shot.png",
        mediaType: "image/png",
        data: "AAAA",
        size: 3,
        kind: "image",
      }),
    ).toBe("data:image/png;base64,AAAA");
  });
});

describe("用户气泡内容", () => {
  const image = { name: "shot.png", media_type: "image/png", data: "AA" };
  const pdf = { name: "doc.pdf", media_type: "application/pdf", data: "BB" };

  it("图片进气泡，PDF 仍写「附件：名字」", () => {
    expect(userBubblePayload("看图", [image, pdf], "附件：")).toEqual({
      text: "看图\n附件：doc.pdf",
      images: [{ name: "shot.png", mediaType: "image/png", data: "AA" }],
    });
  });

  it("只发图片时正文为空（气泡里只有图）", () => {
    expect(userBubblePayload("", [image], "附件：")).toEqual({
      text: "",
      images: [{ name: "shot.png", mediaType: "image/png", data: "AA" }],
    });
  });

  it("没有附件时原样返回正文", () => {
    expect(userBubblePayload("  你好  ", [], "File: ")).toEqual({ text: "你好", images: [] });
  });
});
