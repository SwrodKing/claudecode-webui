import { beforeEach, describe, expect, it, vi } from "vitest";
import { engineUsable, useOfficeEngineStore } from "./useOfficeEngineStore";
import type { OfficeStatus } from "../transport/types";

// 这一层要钉的是**回退口径**：引擎不可用不是错误，调用方据此退回内置解析器。
// 真正起 LibreOffice 的是后端（见 internal/officepreview 的测试），这里只验前端
// 怎么读响应、怎么决定「退回」。

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return { ...actual, apiFetch };
});

function status(patch: Partial<OfficeStatus> = {}): OfficeStatus {
  return {
    root: "/data/office",
    kit_version: "0.2.5",
    engine_version: "0.2.4",
    engine_package: "@deepseek-ai/libreoffice-kit-linux-x64-glibc",
    installed: true,
    node_path: "/data/runtime/node/bin/node",
    node_version: "v26.14.0",
    npm_path: "/data/runtime/node/bin/npm",
    backend: "native",
    phase: "done",
    note: "",
    error: "",
    stale_versions: [],
    running: false,
    size_bytes: 260 << 20,
    python: { installed: true, version: "", python: "", base_python: "", packages: {}, size_bytes: 0 },
    ...patch,
  } as OfficeStatus;
}

beforeEach(() => {
  apiFetch.mockReset();
  useOfficeEngineStore.setState({ usable: null });
});

describe("engineUsable", () => {
  it("已安装且自检没说坏才算可用", () => {
    expect(engineUsable(status())).toBe(true);
    expect(engineUsable(status({ installed: false }))).toBe(false);
    expect(engineUsable(status({ backend: "unavailable" }))).toBe(false);
    // backend 为空＝自检还没跑完：当作可用，让第一次转换去试。
    // 猜「可能不行」的代价是用户被迫看一份残缺的内置解析结果。
    expect(engineUsable(status({ backend: "" }))).toBe(true);
    expect(engineUsable(null)).toBe(false);
  });
});

describe("probe", () => {
  it("问过一次就不再问", async () => {
    apiFetch.mockResolvedValue(status());
    await useOfficeEngineStore.getState().probe();
    expect(useOfficeEngineStore.getState().usable).toBe(true);
    await useOfficeEngineStore.getState().probe();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("问不到就当不可用（不弹全局错误，静默退回）", async () => {
    apiFetch.mockRejectedValue(new Error("网络断了"));
    await useOfficeEngineStore.getState().probe();
    expect(useOfficeEngineStore.getState().usable).toBe(false);
  });
});

/** 造一个 fetch 响应；`headers` 里放的是引擎给的那几条元信息。 */
function pdfResponse(body = "%PDF-1.4", headers: Record<string, string> = {}) {
  return new Response(new TextEncoder().encode(body), {
    status: 200,
    headers: { "Content-Type": "application/pdf", ...headers },
  });
}

describe("convert", () => {
  it("成功时带回 PDF 字节与「缺字体 / 页数」两条元信息", async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
      pdfResponse("%PDF-1.4 x", {
        "X-Office-Missing-Fonts": "Courier, Noto Sans CJK SC",
        "X-Office-Page-Count": "12",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await useOfficeEngineStore.getState().convert("报告.docx", { cwd: "/ws" });
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    expect(res.pageCount).toBe(12);
    expect(res.missingFonts).toEqual(["Courier", "Noto Sans CJK SC"]);
    // 走的是引擎那条接口（不是 blob），cwd / path 都在 query 上。
    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toContain("/api/fs/office");
    expect(url).toContain(encodeURIComponent("/ws"));
    vi.unstubAllGlobals();
  });

  it("503 是「引擎不可用」而不是错误，并把这个会话的判定钉成 false", async () => {
    useOfficeEngineStore.setState({ usable: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "内置 Office 引擎不可用" }), { status: 503 })));
    const res = await useOfficeEngineStore.getState().convert("a.docx", { cwd: "/ws" });
    expect(res.status).toBe("unavailable");
    expect(useOfficeEngineStore.getState().usable).toBe(false);
    vi.unstubAllGlobals();
  });

  it("其它错误带上后端那句人话", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "转换超时：文档太大" }), { status: 504 })),
    );
    const res = await useOfficeEngineStore.getState().convert("a.docx", { cwd: "/ws" });
    expect(res).toEqual({ status: "error", message: "转换超时：文档太大" });
    vi.unstubAllGlobals();
  });

  it("表格不打这条接口（表格仍走内置解析器）", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await useOfficeEngineStore.getState().convert("表.xlsx", { cwd: "/ws" });
    expect(res.status).toBe("unavailable");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
