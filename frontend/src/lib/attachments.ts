// 对话框附件：类型判定与读取。
//
// **不再有类型与大小上限**（对齐 dsh：通用文件的 `saveFileStream` 是
// "any byte content and length is accepted"）。字节由流式上传通道
// `POST /api/attachments/upload` 落到服务端，发送消息时只带内容地址。
import type { WireAttachment } from "../transport/types";
import type { UserImage } from "./model";
import { tr, type Locale } from "./i18n";

export type AttachmentKind = "image" | "pdf" | "text" | "file";

export interface PendingAttachment {
  id: string;
  name: string;
  mediaType: string;
  /** 纯 base64（不含 data URL 前缀）；**长文件不填**（由服务端流式落盘）。 */
  data: string;
  size: number;
  kind: AttachmentKind;
  /**
   * 上传用的原始文件。
   *
   * 有了它，上传走流式（`XMLHttpRequest` 直接发 `File`，不必先读成 base64），
   * 大文件的内存峰值与 base64 无关。草稿恢复回来的附件没有它（字节在服务端），
   * 那种情况只带内容地址。
   */
  file?: File;
}

// ── 为什么选择器不设 `accept` ────────────────────────────────────────────────
//
// 附件选择器曾经是一份扩展名白名单（`image/*` + 24 个扩展名）。代价是**无扩展名的
// 文本文件选不到**：`manifest`、`Dockerfile`、`Makefile`、`LICENSE`、`.gitignore`
// 这类文件在桌面选择器里直接不出现；用户手动切到「所有文件」选中之后，又被
// `classifyAttachment` 的扩展名判定拒成「不支持的文件类型」。
//
// 不能靠「再补几个扩展名」修：无扩展名文件在 `<input accept>` 里没有可写的匹配项
// （Chrome 在 Windows 上按扩展名匹配，`application/octet-stream` 也不覆盖「没有
// 扩展名」），只能整体放开。
//
// 放开的代价：类型判定因此**不能只认扩展名**——`readAttachment` 在「名字与 MIME
// 都认不出」时按文件头再判一次（`sniffAttachmentType`），只为**决定界面怎么画**
// （图片给缩略图/预览）。**不再拒收二进制**：压缩包、可执行文件、视频都收，字节走
// 流式上传（对齐 dsh：saveFileStream 无类型/大小上限）。
//
// **Android 那条旧结论仍然成立但已无关**：Android 把 `accept` 里的纯扩展名整段丢弃、
// 只剩 MIME，于是老白名单在 Android 上只剩 `image/*`、选择器里没有「文件」入口
// （用户报过）。不设 `accept` 等于「全部文件」，文件入口天然就在。
// **不要再给这个 input 加 `capture`**：相机入口在各家 WebView 里行为不一致，加了
// 还可能把文件入口挤掉（详见 `lib/platform` 的文件头）。

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const TEXT_EXT = new Set([
  "txt", "md", "markdown", "json", "yaml", "yml", "toml", "go", "ts", "tsx", "js", "jsx",
  "css", "html", "htm", "xml", "csv", "log", "sh", "zsh", "py", "rs", "java", "c", "h",
  "cpp", "sql", "ini", "conf", "env", "mod", "sum", "lock",
]);

/** 嗅探读多少字节：图片魔数都在前 16 字节内、PDF 是 5 字节；文本样本大一点更稳。 */
const SNIFF_BYTES = 4096;

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

/**
 * 只按「文件名 + 浏览器给的 MIME」判类型；认不出返回 null。
 *
 * **认不出不等于不支持**：调用方（`readAttachment`）会接着按文件头嗅探。
 * 无扩展名文件与 `application/octet-stream` 都走这条路——它们的名字里没有任何线索。
 */
export function classifyAttachment(name: string, mediaType: string): AttachmentKind | null {
  const type = (mediaType || "").toLowerCase();
  const ext = extOf(name);
  if (IMAGE_TYPES.has(type) || ((!type || type === "application/octet-stream") && IMAGE_EXT.has(ext))) return "image";
  if (type === "application/pdf" || ext === "pdf") return "pdf";
  if (type.startsWith("text/") || TEXT_EXT.has(ext)) return "text";
  return null;
}

export interface SniffedAttachment {
  kind: AttachmentKind;
  mediaType: string;
}

/** 文件头是不是合法 UTF-8（头部截断可能切在多字节字符中间，最多回退 3 字节再试）。 */
function looksLikeText(head: Uint8Array): boolean {
  if (head.length === 0) return false;
  // 控制字符（制表 / 换行 / 回车 / 换页除外）与 NUL 是二进制最可靠的信号：
  // 文本文件里不会有它们，而 ELF 的 `e_ident`、ZIP 的头部长度字段全是这种字节。
  for (const b of head) {
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d) return false;
    if (b === 0x7f) return false;
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let cut = 0; cut <= 3 && cut < head.length; cut++) {
    try {
      decoder.decode(head.subarray(0, head.length - cut));
      return true;
    } catch {
      // 截断在多字节字符里：少读几个字节再试。
    }
  }
  return false;
}

/**
 * 按文件头判类型：图片魔数 / PDF 头 / UTF-8 文本，其余（含各类二进制）返回 null。
 *
 * 这是「名字与 MIME 都认不出」时的最后一道判定，**不替代** `classifyAttachment`：
 * 正常的 `.md` / `.png` 不必读字节。纯函数，单测直接喂字节。
 */
export function sniffAttachmentType(head: Uint8Array): SniffedAttachment | null {
  const at = (i: number) => head[i] ?? -1;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
    return { kind: "image", mediaType: "image/png" };
  }
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) {
    return { kind: "image", mediaType: "image/jpeg" };
  }
  const ascii = (start: number, len: number) =>
    head.length >= start + len ? String.fromCharCode(...head.subarray(start, start + len)) : "";
  if (ascii(0, 4) === "GIF8") return { kind: "image", mediaType: "image/gif" };
  // RIFF 容器：`RIFF` + 4 字节长度 + `WEBP`。
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return { kind: "image", mediaType: "image/webp" };
  // PDF 规范允许 `%PDF-` 出现在文件开头 1KB 内的任意位置（部分导出工具会先写 BOM 或空行）。
  if (ascii(0, Math.min(head.length, 1024)).includes("%PDF-")) {
    return { kind: "pdf", mediaType: "application/pdf" };
  }
  if (looksLikeText(head)) return { kind: "text", mediaType: "text/plain" };
  return null;
}

/** 读文件头用于嗅探；读失败按「认不出」处理（真正的错误会在读全文时报）。 */
function readHead(file: File): Promise<Uint8Array> {
  return new Promise((resolve) => {
    let blob: Blob;
    try {
      blob = file.slice(0, SNIFF_BYTES);
    } catch {
      resolve(new Uint8Array());
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => resolve(new Uint8Array());
    reader.onload = () => resolve(new Uint8Array((reader.result as ArrayBuffer) ?? new ArrayBuffer(0)));
    reader.readAsArrayBuffer(blob);
  });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function mediaTypeOf(file: File, kind: AttachmentKind): string {
  if (kind === "pdf") return "application/pdf";
  if (kind === "image") {
    if (IMAGE_TYPES.has(file.type)) return file.type;
    const ext = extOf(file.name);
    return ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/png";
  }
  if (kind === "text") return file.type.startsWith("text/") ? file.type : "text/plain";
  // 其余一切：用浏览器给的 MIME（可能为空 → octet-stream），不再按扩展名猜。
  return file.type.trim().toLowerCase() || "application/octet-stream";
}

/** 按扩展名补一个 MIME（`classifyAttachment` 认不出、嗅探也认不出时用）。 */
function guessMediaType(name: string): string {
  switch (extOf(name)) {
    case "zip":
      return "application/zip";
    case "tar":
      return "application/x-tar";
    case "gz":
    case "tgz":
      return "application/gzip";
    case "7z":
      return "application/x-7z-compressed";
    case "rar":
      return "application/vnd.rar";
    case "doc":
      return "application/msword";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "xls":
      return "application/vnd.ms-excel";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "ppt":
      return "application/vnd.ms-powerpoint";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case "mp4":
      return "video/mp4";
    case "mp3":
      return "audio/mpeg";
    case "json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}

function newID(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }
}

/** 只给 `kind === "image"` 读 base64（缩略图与灯箱只看图片）。 */
function readBase64(file: File, locale: Locale): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(tr(locale, "读取文件失败", "Failed to read the file")));
    reader.onload = () => {
      const raw = typeof reader.result === "string" ? reader.result : "";
      const comma = raw.indexOf(",");
      if (comma < 0) {
        reject(new Error(tr(locale, "文件编码失败", "Failed to encode the file")));
        return;
      }
      resolve(raw.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * 读取一个文件并整理成待上传附件。
 *
 * **不再拒收任何类型、不设大小上限**（对齐 dsh：`saveFile`/`saveFileStream` 接受
 * 任意字节内容与长度）。类型判定仍然做，只为决定界面怎么画（图片给缩略图 / 预览，
 * 其余给文件名）与上传时带什么 `mediaType`。
 *
 * 判定分两步：先按名字与 MIME（`classifyAttachment`），认不出再读前 4KB 按内容
 * 嗅探（`sniffAttachmentType`），仍认不出就是 `"file"`（mediaType 按扩展名猜，
 * 猜不到用 `application/octet-stream`）。**没有任何拒收分支**（除空文件）。
 *
 * 这里**只有图片读 base64**：输入框缩略图、灯箱放大和本地气泡都要它（`<img src>` 只
 * 认 data URL / 同源地址，`file` 的 object URL 在 jsdom 里也没有）。其余类型 `data`
 * 留空——字节走 `uploadDraftAttachment` 的流式通道（直接发 `File`，不经 base64 膨胀
 * 4/3），发送也只带内容地址。**别把非图片也读成 base64**：那是把 GB 级文件塞进内存。
 */
export async function readAttachment(file: File, locale: Locale = "zh"): Promise<PendingAttachment> {
  if (file.size === 0) throw new Error(tr(locale, `${file.name} 是空文件`, `${file.name} is empty`));
  let kind: AttachmentKind | null = classifyAttachment(file.name, file.type);
  let mediaType = kind ? mediaTypeOf(file, kind) : "";
  if (!kind) {
    const sniffed = sniffAttachmentType(await readHead(file));
    kind = sniffed ? sniffed.kind : "file";
    mediaType = sniffed ? sniffed.mediaType : guessMediaType(file.name);
  }
  const data = kind === "image" ? await readBase64(file, locale) : "";
  return {
    id: newID(),
    name: file.name,
    mediaType,
    data,
    size: file.size,
    kind,
    file,
  };
}

/**
 * 用后端读回来的字节构造附件（飞牛目录里挑中的文件）。
 *
 * `attachmentFromBase64` 只在飞牛宿主那条路用：字节是后端读完发回来的 base64，
 * 这里直接带着它（不再有类型/大小校验）。
 */
export function attachmentFromBase64(
  input: { name: string; media_type: string; size: number; data: string },
  locale: Locale = "zh",
): PendingAttachment {
  void locale;
  const kind: AttachmentKind = classifyAttachment(input.name, input.media_type) ?? "file";
  return {
    id: newID(),
    name: input.name,
    mediaType: input.media_type,
    data: input.data,
    size: input.size,
    kind,
  };
}

/**
 * 从剪贴板事件里取出文件（桌面截图直接 Ctrl+V）。
 *
 * 优先用 `items` 的 `getAsFile()`：Safari 与部分 Linux 桌面环境里 `files` 是空的，
 * 只有 items 里带图。返回空数组表示「这是一次普通文本粘贴」，调用方不要拦截默认行为。
 */
export function clipboardFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const fromItems: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) fromItems.push(file);
  }
  if (fromItems.length > 0) return fromItems;
  return Array.from(data.files ?? []);
}

/** 图片 MIME → 扩展名（与 `mediaTypeOf` 的白名单同一组）。 */
function extForType(mediaType: string): string {
  switch (mediaType.toLowerCase()) {
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    default:
      return "png";
  }
}

/**
 * 给剪贴板里的文件补一个名字。
 *
 * 截图工具只给字节、`File.name` 常常是空串；不补的话附件芯片是一块空白，
 * 发出去后模型看到的附件名也只是后端的 `attachment` 兜底。
 */
export function withPastedName(file: File, at: Date = new Date()): File {
  if (file.name.trim() !== "") return file;
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}` +
    `-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return new File([file], `clipboard-${stamp}.${extForType(file.type)}`, { type: file.type });
}

/** 本地气泡要显示的内容：正文 + 正文里的附件名 + 气泡里的图片。 */
export interface UserBubblePayload {
  text: string;
  images: UserImage[];
}

/**
 * 把「随消息发出的附件」拆成用户气泡的两部分。
 *
 * 图片进气泡本体（可点开预览），PDF / 文本文件仍写成「附件：名字」的正文——
 * 与 `normalize` 回放转录时的口径必须一致，否则重开对话会换一副样子。
 */
export function userBubblePayload(
  text: string,
  attachments: WireAttachment[],
  attachmentLabel: string,
): UserBubblePayload {
  const isImage = (a: WireAttachment) => a.media_type.toLowerCase().startsWith("image/");
  const images = attachments
    .filter(isImage)
    .map((a) => ({ name: a.name, mediaType: a.media_type.toLowerCase(), data: a.data ?? "" }));
  const display = [
    text.trim(),
    ...attachments.filter((a) => !isImage(a)).map((a) => `${attachmentLabel}${a.name}`),
  ]
    .filter(Boolean)
    .join("\n");
  return { text: display, images };
}

/** base64 字节的 data URL：输入框缩略图、气泡里的图片与放大预览共用同一份拼法。 */
export function imageDataUrl(mediaType: string, data: string): string {
  return `data:${mediaType};base64,${data}`;
}

/**
 * 附件字节的 data URL。
 *
 * **图片一定有 `data`**：`readAttachment` 对 `kind === "image"` 才读 base64（输入框
 * 缩略图与灯箱只看图片）；其余类型 `data` 是空串，本函数的结果不该给 `<img>` 用。
 */
export function attachmentDataUrl(a: PendingAttachment): string {
  return imageDataUrl(a.mediaType, a.data);
}

/**
 * 把附件折成 WS 上行的 wire 形状。
 *
 * **优先带内容地址**：字节已经由流式上传落盘，发送只给 `id`（服务器按它查索引、
 * 建路径引用）。不再带 base64 —— 几 GB 的附件塞进 WS 帧会把帧撑爆，而且 base64
 * 白涨 4/3。
 *
 * `data` 一并带上时**后端只认 `id`、忽略 `data`**；它留在前端是为了「本地乐观气泡」：
 * 发送后 `userBubblePayload` 用 `data` 画图片（`<img src>` 只认 data URL），而
 * **只有图片有 `data`**（`readAttachment` 对非图片留空）。
 */
export function toWireAttachment(
  a: PendingAttachment,
  contentId?: string,
): WireAttachment {
  if (contentId) {
    return {
      name: a.name,
      media_type: a.mediaType,
      id: contentId,
      ...(a.data ? { data: a.data } : {}),
    };
  }
  return { name: a.name, media_type: a.mediaType, data: a.data };
}
