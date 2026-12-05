// 草稿附件字节的服务端存取（`/api/attachments`）。
//
// 分工：清单在 localStorage（见 lib/draftAttachments.ts），字节在服务端。
// 本模块只做三件事——上传、按内容地址取回、释放引用——并且**所有失败都降级**：
// 附件存储不可用时草稿依然能用，只是刷新之后图会丢（退回改造前的行为），
// 绝不能因为「存不下来」就拦住用户粘贴或发送。

import { apiFetch } from "./runtime";
import type { PendingAttachment } from "./attachments";

/** 上传一份附件的字节，返回内容地址；失败返回空串（调用方静默降级）。 */
export async function uploadDraftAttachment(
  key: string,
  attachment: PendingAttachment,
): Promise<string> {
  if (!key) return "";
  try {
    const res = await apiFetch<{ id?: string }>("/api/attachments", {
      method: "POST",
      body: JSON.stringify({
        key,
        name: attachment.name,
        media_type: attachment.mediaType,
        data: attachment.data,
      }),
    });
    return typeof res?.id === "string" ? res.id : "";
  } catch {
    // 存储没启用（503）、配额满、断线：都只让「刷新后还在」这个便利功能失效。
    return "";
  }
}

/**
 * 按内容地址取回一份附件的完整内容。
 *
 * 返回的 `PendingAttachment` 与本地读文件得到的形状完全一样：这样恢复出来的附件
 * 能直接进 `files` state，发送路径（`toWireAttachment`）一个字都不用改。
 * 取不回来（过期被清、换了设备、存储没启用）时返回 null，调用方把它从清单里剔掉。
 */
export async function fetchDraftAttachment(
  ref: { id: string; name: string; mediaType: string; size: number },
): Promise<PendingAttachment | null> {
  try {
    const res = await apiFetch<{ data?: string }>(
      `/api/attachments?id=${encodeURIComponent(ref.id)}`,
    );
    const data = typeof res?.data === "string" ? res.data : "";
    if (!data) return null;
    return {
      id: ref.id,
      name: ref.name,
      mediaType: ref.mediaType,
      data,
      size: ref.size,
      // 类型判定只看媒体类型：字节已经从服务端回来了，不必再按扩展名猜一遍。
      kind: ref.mediaType.toLowerCase().startsWith("image/")
        ? "image"
        : ref.mediaType.toLowerCase() === "application/pdf"
          ? "pdf"
          : "text",
    };
  } catch {
    return null;
  }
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
    // 搬不过去的后果是「新会话里那张图取不回来」；旧键还在，TTL 到期后清掉。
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
