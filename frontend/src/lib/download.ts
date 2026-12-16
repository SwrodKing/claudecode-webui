// 需要鉴权的文件下载：浏览器里 <a download> 带不上 Authorization 头，
// 所以先 fetch 成 blob 再交给浏览器保存。token 走头而不是 URL，避免留在浏览历史里。
//
// **飞牛 App 的 WebView 里是另一条路**：blob + `<a download>` 不会被 APP 接成
// 「下载到本地」（APP 的下载监听只认导航到下载地址的请求）——所以整份改走隐藏
// iframe：子框架导航不碰应用页面（顶层锚点导航会把页面换成下载响应、WS 断开重连，
// 踩过），又能让 APP 原生下载接管。目录的 zip 一直走的就是 iframe，实测在 APP 里
// 能触发「下载到本地」。

import { absolutePath, relativeToWorkspace, withinWorkspace } from "./filePath";
import { isFnosApp } from "./fnos";
import { apiUrl, fsDownloadUrl, getToken, hostDownloadUrl } from "./runtime";

/**
 * 一份文件的下载地址：工作区内走 `/api/fs/download`（带 cwd + 相对路径），
 * 工作区外走 `/api/fs/host-download`（绝对路径，不做工作区围栏）。
 *
 * 两条分支与「打开」那份判据（`filePath.withinWorkspace` / `relativeToWorkspace` /
 * `absolutePath`）同源，不另立一套——分叉的后果是「预览能开、下载 403」。
 * 解析不出地址（相对路径又没有 cwd、或路径正好是工作区根目录）时返回空串，
 * 调用方据此不摆下载按钮。
 */
export function downloadUrlFor(path: string, cwd: string): string {
  const raw = path.trim();
  if (raw === "") return "";
  if (withinWorkspace(raw, cwd)) {
    const rel = relativeToWorkspace(raw, cwd);
    if (rel === "" || rel === "." || rel.startsWith("/")) return "";
    return fsDownloadUrl(cwd, rel);
  }
  const abs = absolutePath(raw, cwd);
  return abs === "" ? "" : hostDownloadUrl(abs);
}

/**
 * 带 query token 的同源地址。
 *
 * 隐藏 iframe 带不上 Authorization 头，token 只能放 query（与 `fsDownloadUrl` /
 * `rawFileUrl` 同一条限制）。`path` 已经带查询串时用 `&` 续接。
 */
function authorizedUrl(path: string): string {
  const token = getToken();
  const base = apiUrl(path);
  if (!token) return base;
  return `${base}${base.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

/**
 * 下载一个需要鉴权的文件。失败抛错，由调用方给用户反馈。
 *
 * 飞牛 App 里走隐藏 iframe（理由见 `downloadFromUrl`）；其它环境走 fetch + blob。
 */
export async function downloadFile(path: string, filename: string): Promise<void> {
  if (isFnosApp()) {
    downloadInFrame(authorizedUrl(path));
    return;
  }
  const headers = new Headers();
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const res = await fetch(apiUrl(path), { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 立刻 revoke 会让部分浏览器取消下载，挪到下一轮事件循环。
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** 会话日志导出的文件名（与后端 Content-Disposition 保持一致）。 */
export function sessionLogName(id: string): string {
  return `claude-session-${id}.zip`;
}

/** 走 blob 下载的体积上限：再大就不能整份进内存（移动端会直接崩）。 */
export const MAX_BLOB_DOWNLOAD = 256 << 20;

/**
 * 下载一个已经带好鉴权参数的地址，文件名用于保存。
 *
 * 三种走法，按环境分：
 *   1. **飞牛 App（`isFnosApp`）**：走隐藏 iframe。blob + `<a download>` 在 App 的
 *      WebView 里不会落成「下载到本地」（APP 的下载监听只认下载地址的导航请求），
 *      而 iframe 的子框架导航既能被 APP 接管，又不会换掉应用页面（顶层锚点导航
 *      会——WS 断开重连，踩过）。
 *   2. 其它环境：先 `fetch` 成 blob 再点 `<a download>`。直接让浏览器打开下载地址
 *      （以及任何顶层导航）在飞牛桌面的宿主 iframe 里同样会被当成一次页面跳转。
 *      blob 地址不经过导航，页面与 WS 都留在原地（DSH 在同一个宿主里也是这个做法）。
 *   3. 文件超过 `MAX_BLOB_DOWNLOAD` 时退回隐藏 iframe：体积太大不能进内存。
 */
export async function downloadFromUrl(url: string, filename: string): Promise<void> {
  if (isFnosApp()) {
    downloadInFrame(url);
    return;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > MAX_BLOB_DOWNLOAD) {
    downloadInFrame(url);
    return;
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 立刻 revoke 会让部分浏览器取消下载，挪到下一轮事件循环。
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

/**
 * 用隐藏 iframe 触发浏览器原生下载（目录的 zip、超大文件）。
 *
 * 关键是**不碰应用文档**：顶层锚点导航会把页面换成下载响应 / 错误页，
 * 子框架导航不会。文件名由后端的 `Content-Disposition: attachment` 给。
 */
export function downloadInFrame(url: string): void {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.setAttribute("aria-hidden", "true");
  frame.src = url;
  document.body.appendChild(frame);
  // 下载在浏览器侧独立进行，框架本身可以收掉；留一段时间只是稳妥。
  window.setTimeout(() => frame.remove(), 120_000);
}
