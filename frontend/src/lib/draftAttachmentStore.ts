// 草稿附件字节的服务端存取（`/api/attachments`）。
//
// 分工：清单在 localStorage（见 lib/draftAttachments.ts），字节在服务端。
// 本模块只做三件事——上传、按内容地址取回、释放引用——并且**所有失败都降级**：
// 附件存储不可用时草稿依然能用，只是刷新之后图会丢（退回改造前的行为），
// 绝不能因为「存不下来」就拦住用户粘贴或发送。
//
// ## 上传通道：流式 HTTP，不走 WS 帧
//
// `POST /api/attachments/upload?key=&name=&mediaType=`，`content-type:
// application/octet-stream`，请求体是**原始字节**（对齐 dsh 的 `uploadStream`）。
//
// 为什么不再走「JSON + base64」：`decodeAttachments` 早先只收图片/PDF/文本、卡片
// 5MB / 8MB / 1MB / 总量 10MB，那是为了塞进 16MB 的 WS 帧。放开类型与大小之后
// 那个通道撑不住（base64 膨胀 4/3，而且整份字节要进内存）。流式通道没有这些限制，
// 服务端边读边落盘（`attachstore.PutStream`）。

import { apiFetch, apiUrl, getToken } from "./runtime";
import type { PendingAttachment } from "./attachments";

/**
 * 上传一份附件，返回内容地址；失败返回空串（调用方静默降级）。
 *
 * 请求体优先用 `attachment.file`（原始 `File`，流式传输、不经 base64）；没有它
 * （草稿恢复回来 / 飞牛字节）时用 `attachment.data`（base64 → Blob）。
 *
 * ## 为什么有进度时走 XHR 而不是 `apiFetch`
 *
 * 上传要给输入框里的附件芯片画**进度条**（对齐 dsh 的 `FileCard`）。`fetch` 没有
 * 上传进度事件，只有 `XMLHttpRequest` 的 `upload.onprogress` 能给。
 *
 * 两条路对外语义必须完全一致：走 `apiUrl()`（运行期 base）、带
 * `Authorization: Bearer`（与 `apiFetch` 同一个头）、非 2xx 一律返回空串。
 * **改鉴权口径时两条都要改。**
 *
 * 分母用 `attachment.size` 而不是 `event.total`：`total` 在部分浏览器里是 0
 * （长度不可计算），而文件大小我们本来就知道。
 */
export function uploadDraftAttachment(
  key: string,
  attachment: PendingAttachment,
  onProgress?: (loaded: number, total: number) => void,
): Promise<string> {
  if (!key) return Promise.resolve("");
  const body = uploadBody(attachment);
  if (body === null) return Promise.resolve("");
  // 没有进度回调、或环境里没有 XHR（SSR / 极简桩）：走 fetch 路。
  if (!onProgress || typeof XMLHttpRequest === "undefined") {
    return uploadViaFetch(key, attachment, body);
  }
  return new Promise((resolve) => {
    const total = attachment.size;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", uploadUrl(key, attachment));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    const token = getToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      onProgress(e.loaded, e.lengthComputable && e.total > 0 ? e.total : total);
    };
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        resolve("");
        return;
      }
      try {
        const parsed = JSON.parse(xhr.responseText) as { id?: unknown };
        resolve(typeof parsed?.id === "string" ? parsed.id : "");
      } catch {
        resolve("");
      }
    };
    xhr.onerror = () => resolve("");
    xhr.onabort = () => resolve("");
    xhr.send(body);
  });
}

/** 拼上传路由（查询参数名与后端 `handleUploadAttachment` 一致）。 */
function uploadUrl(key: string, attachment: PendingAttachment): string {
  const q = new URLSearchParams({ key, name: attachment.name, mediaType: attachment.mediaType });
  return `${apiUrl("/api/attachments/upload")}?${q.toString()}`;
}

/** 上传用的原始请求体：优先 `file`，其次 `data`（base64）；都没有返回 null。 */
function uploadBody(attachment: PendingAttachment): Blob | ArrayBuffer | null {
  if (attachment.file) return attachment.file;
  if (attachment.data) {
    try {
      const bin = atob(attachment.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return bytes.buffer as ArrayBuffer;
    } catch {
      return null;
    }
  }
  return null;
}

/** 没有 XHR 时的退路：与 `uploadDraftAttachment` 同样的请求，只是没有进度。 */
async function uploadViaFetch(
  key: string,
  attachment: PendingAttachment,
  body: Blob | ArrayBuffer,
): Promise<string> {
  try {
    const res = await apiFetch<{ id?: string }>(uploadUrl(key, attachment), {
      method: "POST",
      body,
      headers: { "Content-Type": "application/octet-stream" },
    });
    return typeof res?.id === "string" ? res.id : "";
  } catch {
    // 存储没启用（503）、配额满、断线：都只让「刷新后还在」这个便利功能失效。
    return "";
  }
}

/**
 * 按内容地址取回一份附件。
 *
 * 返回的 `PendingAttachment` 形状与本地读文件一致：进 `files` state 后发送走
 * 「带内容地址」那条路（`toWireAttachment(a, a.id)`：id 已经是 sha256 内容地址）。
 * 取不回来（过期被清、换了设备、存储没启用）时返回 null，调用方把它从清单里剔掉。
 *
 * **只有图片才取回字节**（`data` 是 base64，缩略图与灯箱要它）；其余类型只带
 * 名字/类型/大小与内容地址——GB 级的 zip 取回整份 base64 塞进内存毫无意义，
 * 发送时也只需要那个 id。图片「还在不在」用 `GET` 的 404 判断；非图片不请求，
 * 反正发送时后端会按 id 核对（`Adopt` 查不到就报错）。
 */
export async function fetchDraftAttachment(
  ref: { id: string; name: string; mediaType: string; size: number },
): Promise<PendingAttachment | null> {
  const lower = ref.mediaType.toLowerCase();
  const kind = lower.startsWith("image/")
    ? "image"
    : lower === "application/pdf"
      ? "pdf"
      : lower.startsWith("text/")
        ? "text"
        : "file";
  let data = "";
  if (kind === "image") {
    try {
      const res = await apiFetch<{ data?: string }>(
        `/api/attachments?id=${encodeURIComponent(ref.id)}`,
      );
      data = typeof res?.data === "string" ? res.data : "";
      if (!data) return null;
    } catch {
      return null;
    }
  }
  return {
    id: ref.id,
    name: ref.name,
    mediaType: ref.mediaType,
    data,
    size: ref.size,
    kind,
  };
}

/** 释放一份附件对某个草稿键的引用（没有别的草稿引用时后端会删掉字节）。 */
export async function releaseDraftAttachment(key: string, id: string): Promise<void> {
  if (!key || !id) return;
  try {
    await apiFetch("/api/attachments", {
      method: "DELETE",
      body: JSON.stringify({ key, id }),
    });
  } catch {
    // 释放失败只会让字节多留到 TTL 过期（后端有 Sweep 兜底），不值得打扰用户。
  }
}

/** 把草稿键从一个搬到另一个（新建会话时 `ws:<目录>` → 会话 id）。 */
export async function rebindDraftAttachments(from: string, to: string): Promise<void> {
  if (!from || !to || from === to) return;
  try {
    await apiFetch("/api/attachments/rebind", {
      method: "POST",
      body: JSON.stringify({ from, to }),
    });
  } catch {
    // 搬不过去的后果是「新会话里那张图取不回来」；旧键还在，但不会自动清理
    // （见 attachstore 的包注释），只能去「设置 → 附件」里删。
  }
}

/** 丢掉一个草稿键的全部附件引用（删对话时用）。 */
export async function dropDraftAttachmentsOnServer(key: string): Promise<void> {
  if (!key) return;
  try {
    await apiFetch(`/api/attachments/drop?key=${encodeURIComponent(key)}`, { method: "POST" });
  } catch {
    // 同上：删不掉引用只是让字节多躺到过期。
  }
}
