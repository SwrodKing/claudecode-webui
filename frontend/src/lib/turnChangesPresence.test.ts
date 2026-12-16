import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPaths, omitGoneFiles, type PathPresence } from "./turnChangesPresence";
import type { TurnChanges } from "./turnChanges";
import { ApiError } from "./runtime";

const CWD = "/w/app";

const apiFetch = vi.fn();
vi.mock("./runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./runtime")>();
  return {
    ...actual,
    apiFetch: (path: string, init?: RequestInit) => apiFetch(path, init),
  };
});

beforeEach(() => {
  apiFetch.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

/** 造一份汇总：绝对路径按 CWD 拼，与 `turnChanges` 的写法一致。 */
function changes(files: Array<{ path: string; added?: number; removed?: number; created?: boolean }>): TurnChanges {
  const rows = files.map((f) => ({
    path: f.path,
    display: f.path.replace(`${CWD}/`, ""),
    added: f.added ?? 1,
    removed: f.removed ?? 0,
    ...(f.created === true ? { created: true } : {}),
  }));
  return {
    files: rows,
    total: rows.length,
    added: rows.reduce((n, r) => n + r.added, 0),
    removed: rows.reduce((n, r) => n + r.removed, 0),
    created: rows.filter((r) => r.created === true).length,
    cwd: CWD,
  };
}

describe("omitGoneFiles", () => {
  it("只剔除确认已删除（gone）的文件，并重算全部派生数字", () => {
    const src = changes([
      { path: `${CWD}/src/a.ts`, added: 5, removed: 2 },
      { path: `${CWD}/probe/tmp.sh`, added: 10, created: true },
      { path: `${CWD}/src/b.ts`, added: 3, removed: 1 },
    ]);
    const presence = new Map<string, PathPresence>([
      [`${CWD}/src/a.ts`, "present"],
      [`${CWD}/probe/tmp.sh`, "gone"],
      [`${CWD}/src/b.ts`, "present"],
    ]);
    const out = omitGoneFiles(src, presence)!;
    expect(out.files.map((f) => f.display)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(out.total).toBe(2);
    expect(out.added).toBe(8);
    expect(out.removed).toBe(3);
    expect(out.created).toBe(0);
  });

  it("unknown（403 / 网络失败 / 超时）一律保留：宁可不删", () => {
    const src = changes([{ path: `${CWD}/src/a.ts` }]);
    const out = omitGoneFiles(src, new Map([[`${CWD}/src/a.ts`, "unknown"]]))!;
    expect(out.total).toBe(1);
  });

  it("表里没有的键按「还在」处理", () => {
    const src = changes([{ path: `${CWD}/src/a.ts` }]);
    expect(omitGoneFiles(src, new Map())!.total).toBe(1);
  });

  it("全被剔掉时返回 null（调用方整张卡不渲染）", () => {
    const src = changes([{ path: `${CWD}/probe/tmp.sh` }]);
    expect(omitGoneFiles(src, new Map([[`${CWD}/probe/tmp.sh`, "gone"]]))).toBeNull();
  });

  it("没有任何变化时返回原对象（不触发无谓重渲染）", () => {
    const src = changes([{ path: `${CWD}/src/a.ts` }]);
    expect(omitGoneFiles(src, new Map([[`${CWD}/src/a.ts`, "present"]]))).toBe(src);
  });

  it("输入为 null 时返回 null", () => {
    expect(omitGoneFiles(null, new Map())).toBeNull();
  });

  it("相对写法与绝对写法归到同一个键（与 turnChanges 的归并口径一致）", () => {
    const src = changes([{ path: "src/a.ts" }]);
    const out = omitGoneFiles(src, new Map([[`${CWD}/src/a.ts`, "gone"]]));
    expect(out).toBeNull();
  });
});

describe("checkPaths", () => {
  it("工作区内走 /api/fs/stat（cwd + 相对路径），工作区外走 /api/fs/host-stat（绝对路径）", async () => {
    apiFetch.mockResolvedValue({});
    const out = await checkPaths([`${CWD}/src/a.ts`, "/tmp/probe.sh"], CWD);
    expect(out.get(`${CWD}/src/a.ts`)).toBe("present");
    expect(out.get("/tmp/probe.sh")).toBe("present");
    const urls = apiFetch.mock.calls.map((c) => c[0] as string);
    expect(urls).toContain(`/api/fs/stat?cwd=${encodeURIComponent(CWD)}&path=${encodeURIComponent("src/a.ts")}`);
    expect(urls).toContain(`/api/fs/host-stat?path=${encodeURIComponent("/tmp/probe.sh")}`);
  });

  it("404 是 gone，其它错误一律 unknown（fail-open）", async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path.includes("gone")) throw new ApiError(404, "文件不存在", null);
      throw new ApiError(403, "目录未授权", null);
    });
    const out = await checkPaths([`${CWD}/gone.ts`, `${CWD}/denied.ts`], CWD);
    expect(out.get(`${CWD}/gone.ts`)).toBe("gone");
    expect(out.get(`${CWD}/denied.ts`)).toBe("unknown");
  });

  it("非 ApiError（断网 / 解析失败）也算 unknown", async () => {
    apiFetch.mockRejectedValue(new TypeError("Failed to fetch"));
    const out = await checkPaths([`${CWD}/a.ts`], CWD);
    expect(out.get(`${CWD}/a.ts`)).toBe("unknown");
  });

  it("同一个路径只问一次", async () => {
    apiFetch.mockResolvedValue({});
    await checkPaths([`${CWD}/a.ts`, `${CWD}/a.ts`, "a.ts"], CWD);
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("没有工作区时全部走 host-stat（绝对路径）", async () => {
    apiFetch.mockResolvedValue({});
    await checkPaths(["/w/app/a.ts"], "");
    const urls = apiFetch.mock.calls.map((c) => c[0] as string);
    expect(urls).toEqual([`/api/fs/host-stat?path=${encodeURIComponent("/w/app/a.ts")}`]);
  });
});
