import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  archiveStreamUrl,
  downloadDirectoryArchive,
  downloadFile,
  downloadFromUrl,
  downloadInFrame,
  downloadUrlFor,
  type ArchiveProgress,
} from "./download";

/** 造一个 fetch 的假响应：只带下载路径用到的字段。 */
function response(init: { ok?: boolean; size?: number; length?: number | null }) {
  const blob = new Blob([new Uint8Array(init.size ?? 3)]);
  return {
    ok: init.ok ?? true,
    status: init.ok === false ? 403 : 200,
    headers: new Headers(init.length === null ? {} : { "content-length": String(init.length ?? init.size ?? 3) }),
    blob: async () => blob,
  } as unknown as Response;
}

/** apiFetch 用的 JSON 假响应。 */
function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 400) {
  return {
    ok,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** 飞牛 App 的 UA（`lib/fnos.isFnosApp` 认这几个 token）。 */
const FNOS_APP_UA = "Mozilla/5.0 (iPhone) FNAppType/ios FNAppVer/1.38.0";

const realUA = navigator.userAgent;

function setUA(value: string) {
  Object.defineProperty(navigator, "userAgent", { value, configurable: true });
}

let clicked: string[] = [];

beforeEach(() => {
  clicked = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this.download);
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fake");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  setUA(realUA);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  localStorage.removeItem("ccweb-token");
});

describe("downloadFromUrl", () => {
  it("普通浏览器先 HEAD 校验，再走隐藏 iframe（拿到响应头即开始下载，不等传输完成）", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response({ size: 3 }));
    vi.stubGlobal("fetch", fetchMock);

    await downloadFromUrl("/api/fs/download?path=a.txt", "a.txt");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "HEAD" });
    expect(clicked).toEqual([]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    const frame = document.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe("/api/fs/download?path=a.txt");
  });

  it("HEAD 失败要报错，不给用户一个坏下载", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({ ok: false, size: 0 })));

    await expect(downloadFromUrl("/api/fs/download?path=x", "x")).rejects.toThrow("HTTP 403");
    expect(document.querySelector("iframe")).toBeNull();
  });

  // 飞牛 App 的 WebView 里 blob + `<a download>` 不会被 APP 接成「下载到本地」
  // （APP 的下载监听只认导航到下载地址的请求）。所以整份改走隐藏 iframe：子框架
  // 导航不碰应用页面，又能让 APP 原生下载接管。
  it("飞牛 App 里走隐藏 iframe（交给 APP 的下载到本地），不 fetch、不点 <a>", async () => {
    setUA(FNOS_APP_UA);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response({ size: 3 }));
    vi.stubGlobal("fetch", fetchMock);

    await downloadFromUrl("/api/fs/download?path=a.txt", "a.txt");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(clicked).toEqual([]);
    const frame = document.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe("/api/fs/download?path=a.txt");
  });
});

describe("downloadDirectoryArchive", () => {
  function statusFetch(statuses: unknown[]) {
    let i = 0;
    return vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/api/fs/download/job") && init?.method === "POST") {
        return jsonResponse({ id: "job-1" });
      }
      if (url.includes("/api/fs/download/job")) {
        const next = statuses[Math.min(i, statuses.length - 1)];
        i += 1;
        return jsonResponse(next);
      }
      throw new Error(`unexpected fetch ${url}`);
    });
  }

  it("轮询扫描 / 压缩进度，扫描就绪后才用 iframe 拉 zip", async () => {
    const fetchMock = statusFetch([
      { id: "job-1", phase: "scanning", entries: 2, bytes: 10, total_entries: 0, total_bytes: 0 },
      { id: "job-1", phase: "ready", name: "pkg.zip", entries: 3, bytes: 20, total_entries: 3, total_bytes: 20 },
      { id: "job-1", phase: "packing", name: "pkg.zip", entries: 1, bytes: 5, total_entries: 3, total_bytes: 20 },
      { id: "job-1", phase: "done", name: "pkg.zip", entries: 3, bytes: 20, total_entries: 3, total_bytes: 20 },
    ]);
    vi.stubGlobal("fetch", fetchMock);
    const progress: ArchiveProgress[] = [];

    await downloadDirectoryArchive("/w", "pkg", "pkg", { pollMs: 0, onProgress: (p) => progress.push(p) });

    expect(progress.map((p) => p.phase)).toEqual(["scanning", "ready", "packing", "done"]);
    expect(progress[0]?.percent).toBe(-1);
    expect(progress[2]?.percent).toBe(25);
    expect(progress[3]?.percent).toBe(100);
    const frame = document.querySelector("iframe");
    expect(frame?.getAttribute("src")).toContain("/api/fs/download/archive?id=job-1");
  });

  it("扫描超预算失败时抛错，不拉起 iframe", async () => {
    vi.stubGlobal(
      "fetch",
      statusFetch([
        {
          id: "job-1",
          phase: "error",
          code: "too_large",
          error: "目录太大，无法打包下载（超过 20000 项或 2 GiB 上限）",
        },
      ]),
    );

    await expect(downloadDirectoryArchive("/w", "big", "big", { pollMs: 0 })).rejects.toThrow("目录太大");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("浏览器取消下载（canceled）按正常结束处理", async () => {
    vi.stubGlobal(
      "fetch",
      statusFetch([{ id: "job-1", phase: "error", code: "canceled", error: "下载已取消" }]),
    );

    await expect(downloadDirectoryArchive("/w", "pkg", "pkg", { pollMs: 0 })).resolves.toBeUndefined();
  });

  it("archiveStreamUrl 把 token 放进 query", () => {
    localStorage.setItem("ccweb-token", "tok-9");
    expect(archiveStreamUrl("job-1")).toContain("/api/fs/download/archive?id=job-1");
    expect(archiveStreamUrl("job-1")).toContain("token=tok-9");
  });
});

describe("downloadFile", () => {
  // 会话导出那条（`/api/history/export`）也是同一个下载口径：飞牛 App 里走 iframe，
  // token 只能放 query（iframe 带不上 Authorization 头）。
  it("飞牛 App 里走隐藏 iframe，并把 token 放进 query", async () => {
    setUA(FNOS_APP_UA);
    localStorage.setItem("ccweb-token", "tok-abc");
    vi.stubGlobal("fetch", vi.fn(async () => response({ size: 3 })));

    await downloadFile("/api/history/export?id=s1", "claude-session-s1.zip");

    expect(clicked).toEqual([]);
    const frame = document.querySelector("iframe");
    const src = frame?.getAttribute("src") ?? "";
    expect(src).toContain("/api/history/export");
    expect(src).toContain("id=s1");
    expect(src).toContain("token=tok-abc");
  });

  it("普通浏览器里走 fetch + blob（token 走 Authorization 头）", async () => {
    setUA("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120");
    localStorage.setItem("ccweb-token", "tok-abc");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response({ size: 3 }));
    vi.stubGlobal("fetch", fetchMock);

    await downloadFile("/api/history/export?id=s1", "claude-session-s1.zip");

    expect(clicked).toEqual(["claude-session-s1.zip"]);
    expect(document.querySelector("iframe")).toBeNull();
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok-abc");
  });
});

describe("downloadInFrame", () => {
  it("用隐藏 iframe 承载下载（导航不进应用文档）", () => {
    downloadInFrame("/api/fs/download?path=dir");
    const frame = document.querySelector("iframe");
    expect(frame?.hidden).toBe(true);
    expect(frame?.getAttribute("aria-hidden")).toBe("true");
    expect(frame?.getAttribute("src")).toBe("/api/fs/download?path=dir");
  });
});

describe("downloadUrlFor", () => {
  const CWD = "/vol1/1000/app";

  it("工作区内走 /api/fs/download：带 cwd 与折好的相对路径", () => {
    const url = downloadUrlFor(`${CWD}/out/账单.xlsx`, CWD);
    expect(url).toContain("/api/fs/download?");
    expect(url).toContain(`cwd=${encodeURIComponent(CWD)}`);
    expect(url).toContain(`path=${encodeURIComponent("out/账单.xlsx")}`);
  });

  it("工作区内给相对路径也认（按 cwd 解析）", () => {
    const url = downloadUrlFor("out/a.pdf", CWD);
    expect(url).toContain("/api/fs/download?");
    expect(url).toContain(`path=${encodeURIComponent("out/a.pdf")}`);
  });

  it("工作区外走 /api/fs/host-download：绝对路径、不带 cwd", () => {
    const url = downloadUrlFor("/tmp/导出报告.pdf", CWD);
    expect(url).toContain("/api/fs/host-download?");
    expect(url).toContain(`path=${encodeURIComponent("/tmp/导出报告.pdf")}`);
    expect(url).not.toContain("cwd=");
  });

  // 解析不出地址时回空串，调用方据此不摆下载按钮（而不是拼出一个必然 403 的地址）。
  it("空路径 / 相对路径又没有工作区基准 / 正好是工作区根目录 → 空串", () => {
    expect(downloadUrlFor("", CWD)).toBe("");
    expect(downloadUrlFor("out/a.pdf", "")).toBe("");
    expect(downloadUrlFor(CWD, CWD)).toBe("");
  });

  // 带 token 时它必须落在 query（`<a>` / iframe 带不上 Authorization 头）——同
  // `fsDownloadUrl` 与 `hostDownloadUrl` 那一条口径。
  it("有令牌时把 token 放进 query", () => {
    localStorage.setItem("ccweb-token", "tok-123");
    try {
      expect(downloadUrlFor(`${CWD}/a.pdf`, CWD)).toContain("token=tok-123");
      expect(downloadUrlFor("/tmp/a.pdf", CWD)).toContain("token=tok-123");
    } finally {
      localStorage.removeItem("ccweb-token");
    }
  });
});
