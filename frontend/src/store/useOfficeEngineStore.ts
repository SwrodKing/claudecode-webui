// 右侧栏 Office 预览的「用引擎还是用内置解析器」这一层。
//
// 三件事收敛在这里，别散到组件里：
//   1. 引擎在不在（`GET /api/office` 的 installed + backend）；
//   2. 把一份工作区文档转成 PDF 的字节（`GET /api/fs/office`）；
//   3. 回退口径：引擎不在 / 转不出来 → 内置解析器（docx-preview / 自写 pptx）。
//
// 为什么缓存「引擎可用」这个判断：`OfficePane` 每次打开文件都要问一次，而
// `/api/office` 会去 stat 一棵二十万文件的目录（后端有 size 缓存，但仍是往返）。
// 这份判断一次会话内不会变（装完引擎要重开文件才生效，见下），存一次就够。
//
// 为什么**装完引擎不自动重转**：装完那一刻用户可能正看着回退出来的内容，突然
// 换成另一份渲染结果会让人以为是脏数据/串台。提示一句「重开文件即可用引擎预览」
// 比静默替换更诚实——这也与「界面上写着什么就得真的是那样」同一条。
import { create } from "zustand";
import { apiFetch, apiUrl, getToken } from "../lib/runtime";
import { errText } from "../lib/errors";
import { enginePreviewable } from "../lib/workspace";
import type { OfficeStatus } from "../transport/types";

/** 一次转换的结果：要么拿到 PDF 字节，要么说清为什么没拿到。 */
export type Converted =
  | { status: "ok"; bytes: ArrayBuffer; missingFonts: string[]; pageCount: number }
  /**
   * 引擎不可用（503）。**这不是错误**：调用方退回内置解析器。
   * 只在「这份文件没有内置解析器」时（老格式 / ODF）才显示成提示。
   */
  | { status: "unavailable" }
  | { status: "error"; message: string };

interface OfficeEngineState {
  /** 引擎现在能不能用；null 表示还没问过。 */
  usable: boolean | null;
  /** 询问引擎状态（幂等：已经有答案就不再发请求）。 */
  probe: () => Promise<void>;
  /** 装完引擎后强制重问一次（设置页调用）。 */
  refresh: () => Promise<void>;
  /** 把一份文档转成 PDF 字节。`cwd` 由面板显式给（见 useSidebarStore.readBytes）。 */
  convert: (path: string, opts: { cwd: string; signal?: AbortSignal; host?: boolean }) => Promise<Converted>;
}

/**
 * 「缺字体 / 页数」这类元信息走响应头。
 *
 * 正文是二进制 PDF，塞不进 JSON；而前端拿到的是 `fetch` 的 Response，
 * 头本来就在手上——另开一条 JSON 接口只会多一次往返、多一个不同步的机会。
 */
function readHeader(res: Response, name: string): string {
  return res.headers.get(name) ?? "";
}

function splitFonts(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export const useOfficeEngineStore = create<OfficeEngineState>((set, get) => ({
  usable: null,

  probe: async () => {
    if (get().usable !== null) return;
    await get().refresh();
  },

  refresh: async () => {
    try {
      const status = await probeStatus();
      set({ usable: status });
    } catch {
      // 问不到就当不可用：宁可退回内置解析器，也不要让预览卡在一个转不出来的
      // 空白 iframe 上。这条失败不弹全局错误——它是「这条路暂时走不通」，
      // 而用户此刻只想知道文档写了什么。
      set({ usable: false });
    }
  },

  convert: async (path, { cwd, signal, host }) => {
    if (!enginePreviewable(path)) return { status: "unavailable" };
    const token = getToken();
    // 工作区外那份走 /api/fs/host-office：同一份状态码口径与元信息头，只是收
    // 绝对路径、不参与工作区围栏（思维链里的 /tmp 文档，飞牛文件管理器打不开）。
    const query = host ? new URLSearchParams({ path }) : new URLSearchParams({ cwd, path });
    const headers = new Headers();
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(`${apiUrl(host ? "/api/fs/host-office" : "/api/fs/office")}?${query.toString()}`, {
        headers,
        signal,
        cache: "no-store",
      });
    } catch (reason) {
      // 被取消不算错误（调用方已经切走了）。
      if (signal?.aborted) throw reason;
      return { status: "error", message: errText(reason) };
    }
    if (res.status === 503) {
      // 引擎被删掉 / 自检翻脸：从这一刻起这个会话都按不可用处理。
      set({ usable: false });
      return { status: "unavailable" };
    }
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: unknown };
        if (body && typeof body.error === "string" && body.error) message = body.error;
      } catch {
        // 不是 JSON 就用状态码。
      }
      return { status: "error", message };
    }
    const bytes = await res.arrayBuffer();
    return {
      status: "ok",
      bytes,
      missingFonts: splitFonts(readHeader(res, "X-Office-Missing-Fonts")),
      pageCount: Number(readHeader(res, "X-Office-Page-Count")) || 0,
    };
  },
}));

/**
 * 问后端「引擎现在能用吗」。
 *
 * 判定与设置页摘要同一口径：`installed && backend !== "unavailable"`。
 * 单独抽出来是为了让它可测（store 里的 `refresh` 只做状态搬运）。
 */
export function engineUsable(status: OfficeStatus | null): boolean {
  if (!status) return false;
  if (!status.installed) return false;
  // backend 为空表示自检还没跑完（进程刚起）：那时**当作可用**，让第一次
  // 打开文件时去试；真起不来会在那次转换里报 5xx 并落到错误提示，比在这里
  // 猜「可能不行」更准（猜错的代价是用户被迫看一份残缺的内置解析结果）。
  return status.backend !== "unavailable";
}

async function probeStatus(): Promise<boolean> {
  const status = await apiFetch<OfficeStatus>("/api/office");
  return engineUsable(status);
}

/** 引擎 PDF 的地址（调试与排障用；正式路径走 `convert`，因为要读响应头）。 */
export function officePdfUrl(cwd: string, path: string): string {
  const token = getToken();
  const base = `${apiUrl("/api/fs/office")}?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`;
  return token ? `${base}&token=${encodeURIComponent(token)}` : base;
}
