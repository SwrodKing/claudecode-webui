// 转录图片的地址解析：内联 base64 与「外置的内容地址」两种形态统一成一个 src。
//
// 后端回放时会把转录里的 base64 图片外置（见 `backend/internal/history/images.go`），
// 于是同一个 `UserImage` / `ToolImage` 有两种可能：
//   - 本地刚发出的消息 / 实时流：只有 `data`（base64）；
//   - 转录回放：`data` 是空串、`ref` 是 64 位 sha256，字节走 `/api/history/image`。
//
// 两种都要能画出来。**别在组件里各写一遍三元**：漏掉 `ref` 那条分支的表现是
// 「用户发过的截图变成一张破图」，而且只有刷新之后才出现（实时流走的是 `data`）。

import type { ToolImage, UserImage } from "./model";
import { historyImageUrl } from "./runtime";

/** 图片在界面上要用的 src；两种形态都取不到时返回空串（调用方据此不渲染）。 */
export function imageSrcOf(image: UserImage | ToolImage, sessionId: string): string {
  // 外置优先：`data` 在那种形态下是空串，拿它拼 data URL 会得到一张破图。
  if (image.ref) return sessionId ? historyImageUrl(sessionId, image.ref) : "";
  if (!image.data) return "";
  return `data:${image.mediaType};base64,${image.data}`;
}

/** 这张图是不是外置的（决定要不要走 `<img>` 的原生缓存，而不是把 base64 塞进 DOM）。 */
export function isExternalImage(image: UserImage | ToolImage): boolean {
  return Boolean(image.ref);
}
