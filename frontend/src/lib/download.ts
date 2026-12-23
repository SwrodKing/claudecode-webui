// 需要鉴权的文件下载：<a download> / iframe 带不上 Authorization 头，所以下载地址
// 把 token 放在 query 上（与图片预览同一条限制）；普通文件下载先 HEAD 校验再走
// 隐藏 iframe，浏览器拿到响应头即开始原生下载，不把整份文件读进页面内存。
//
// **飞牛 App 的 WebView 里是另一条路**：blob + `<a download>` 不会被 APP 接成
// 「下载到本地」（APP 的下载监听只认导航到下载地址的请求）——所以整份改走隐藏
// iframe：子框架导航不碰应用页面（顶层锚点导航会把页面换成下载响应、WS 断开重连，
// 踩过），又能让 APP 原生下载接管。目录的 zip 走「创建任务 → 轮询扫描/压缩进度 →
// iframe 拉流」，实测在 APP 里能触发「下载到本地」。
//
// 会话日志导出（downloadFile）仍保留 fetch → blob → `<a download>` 那条路。

import { absolutePath, relativeToWorkspace, withinWorkspace } from "./filePath";
import { isFnosApp } from "./fnos";
import { apiFetch, apiUrl, fsDownloadUrl, getToken, hostDownloadUrl } from "./runtime";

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

/** 目录打包任务的阶段：扫描清单 → 就绪 → 流式压缩 → 完成 / 失败。 */
export type ArchiveJobPhase = "scanning" | "ready" | "packing" | "done" | "error";

/** `GET /api/fs/download/job` 的响应。 */
export interface ArchiveJobStatus {
  id: string;
  phase: ArchiveJobPhase;
  name?: string;
  entries?: number;
  bytes?: number;
  total_entries?: number;
  total_bytes?: number;
  error?: string;
  code?: string;
}

/** 展示给 toast 的进度快照。percent 为 -1 表示扫描阶段还没有总数。 */
export interface ArchiveProgress {
  phase: ArchiveJobPhase;
  name: string;
  entries: number;
  bytes: number;
  totalEntries: number;
  totalBytes: number;
  percent: number;
}

/** 创建目录打包任务（只做校验并启动后台扫描，不在这里传输 zip）。 */
export async function createArchiveJob(cwd: string, path: string): Promise<{ id: string }> {
  return apiFetch<{ id: string }>("/api/fs/download/job", {
    method: "POST",
    body: JSON.stringify({ cwd, path }),
  });
}

/** 查询目录打包任务进度。 */
export async function getArchiveJob(id: string, signal?: AbortSignal): Promise<ArchiveJobStatus> {
  return apiFetch<ArchiveJobStatus>(`/api/fs/download/job?id=${encodeURIComponent(id)}`, { signal });
}

/**
 * 打包好的 zip 流地址（隐藏 iframe 用）。
 *
 * 与其它下载地址同一条：token 只能放 query（iframe 带不上 Authorization 头）。
 */
export function archiveStreamUrl(id: string): string {
  const token = getToken();
  const base = `${apiUrl("/api/fs/download/archive")}?id=${encodeURIComponent(id)}`;
  return token ? `${base}&token=${encodeURIComponent(token)}` : base;
}

/**
 * 下载一个目录：先创建任务并轮询扫描 / 压缩进度，扫描完成后再让隐藏 iframe 拉 zip。
 *
 * 扫描完成前不发起下载请求（超预算在这里就失败，不会给用户一个坏包）；iframe 拿到
 * 响应头后浏览器即开始原生下载，后续压缩进度仍通过状态轮询继续汇报。
 */
export async function downloadDirectoryArchive(
  cwd: string,
  path: string,
  filename: string,
  opts: {
    onProgress?: (progress: ArchiveProgress) => void;
    pollMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const { onProgress, signal } = opts;
  const pollMs = opts.pollMs ?? 400;
  const { id } = await createArchiveJob(cwd, path);
  let triggered = false;
  let readySince = 0;
  for (;;) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const status = await getArchiveJob(id, signal);
    const entries = status.entries ?? 0;
    const bytes = status.bytes ?? 0;
    const totalEntries = status.total_entries ?? 0;
    const totalBytes = status.total_bytes ?? 0;
    const name = status.name ?? `${filename}.zip`;
    let percent = -1;
    if (status.phase === "done") {
      percent = 100;
    } else if (status.phase !== "scanning" && status.phase !== "error") {
      if (totalBytes > 0) {
        percent = Math.min(100, Math.floor((bytes / totalBytes) * 100));
      } else if (totalEntries > 0) {
        percent = Math.min(100, Math.floor((entries / totalEntries) * 100));
      }
    }
    onProgress?.({ phase: status.phase, name, entries, bytes, totalEntries, totalBytes, percent });
    if (status.phase === "error") {
      // 浏览器里取消了下载：服务端连接断开被记成 canceled，不是错误，不用再弹提示。
      if (status.code === "canceled") return;
      throw new Error(status.error || "打包下载失败");
    }
    if (status.phase === "done") return;
    if (status.phase === "ready") {
      if (!triggered) {
        downloadInFrame(archiveStreamUrl(id));
        triggered = true;
        readySince = Date.now();
      } else if (Date.now() - readySince > 15_000) {
        // iframe 没能把请求发出去（比如被宿主拦了），否则状态早该变成 packing。
        throw new Error("下载未能启动");
      }
    }
    await new Promise((resolve) => window.setTimeout(resolve, pollMs));
  }
}

/**
 * 下载一个已经带好鉴权参数的地址，文件名用于保存。
 *
 * 三种走法，按环境分：
 *   1. **飞牛 App（`isFnosApp`）**：走隐藏 iframe。blob + `<a download>` 在 App 的
 *      WebView 里不会落成「下载到本地」（APP 的下载监听只认下载地址的导航请求），
 *      而 iframe 的子框架导航既能被 APP 接管，又不会换掉应用页面。
 *   2. 其它环境：先 `HEAD` 确认可下载（失败能报出来），再走隐藏 iframe。浏览器
 *      拿到响应头即开始原生下载，不把整份文件读进页面内存，也不等传输完成。
 *      **不做顶层导航**：直接点 `<a>` 或顶层跳转在飞牛桌面的宿主 iframe 里会被
 *      当成页面跳转，应用页面被换掉、WS 断开重连。
 */
export async function downloadFromUrl(url: string, _filename: string): Promise<void> {
  if (isFnosApp()) {
    downloadInFrame(url);
    return;
  }
  const res = await fetch(url, { method: "HEAD" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  downloadInFrame(url);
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
