import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useTurnChangesPresent } from "./useTurnChangesPresent";
import type { TurnChanges } from "./turnChanges";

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

function changes(files: Array<{ path: string; added?: number; removed?: number }>): TurnChanges {
  const rows = files.map((f) => ({
    path: f.path,
    display: f.path.replace(`${CWD}/`, ""),
    added: f.added ?? 1,
    removed: f.removed ?? 0,
  }));
  return {
    files: rows,
    total: rows.length,
    added: rows.reduce((n, r) => n + r.added, 0),
    removed: rows.reduce((n, r) => n + r.removed, 0),
    created: 0,
    cwd: CWD,
  };
}

describe("useTurnChangesPresent", () => {
  it("检查回来之前原样返回（不闪），回来之后剔除已删除的文件", async () => {
    let resolve: (v: unknown) => void = () => {};
    apiFetch.mockImplementation(() => new Promise((r) => (resolve = r)));
    const src = changes([{ path: `${CWD}/src/a.ts` }, { path: `${CWD}/probe.sh` }]);
    const { result } = renderHook(() => useTurnChangesPresent(src, true));
    // 第一帧：还没问到，两个文件都在。
    expect(result.current!.total).toBe(2);

    await act(async () => {
      resolve({});
    });
    // 全部 200 → 一个都不删。
    expect(result.current!.total).toBe(2);
  });

  it("404 的文件被剔除；只剩被删的那个时整卡消失（返回 null）", async () => {
    const { ApiError } = await import("./runtime");
    apiFetch.mockRejectedValue(new ApiError(404, "文件不存在", null));
    const src = changes([{ path: `${CWD}/probe.sh` }]);
    const { result } = renderHook(() => useTurnChangesPresent(src, true));
    await waitFor(() => expect(result.current).toBeNull());
  });

  it("enabled=false（流式进行中 / 子代理面板）时不发请求、也不改结果", async () => {
    apiFetch.mockResolvedValue({});
    const src = changes([{ path: `${CWD}/a.ts` }]);
    const { result } = renderHook(() => useTurnChangesPresent(src, false));
    expect(result.current).toBe(src);
    await waitFor(() => expect(apiFetch).not.toHaveBeenCalled());
  });

  it("同一批文件（签名相同、对象不同）不重复发请求", async () => {
    apiFetch.mockResolvedValue({});
    const a = changes([{ path: `${CWD}/a.ts` }]);
    const b = changes([{ path: `${CWD}/a.ts`, added: 9 }]);
    const { result, rerender } = renderHook(({ c }) => useTurnChangesPresent(c, true), {
      initialProps: { c: a },
    });
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
    rerender({ c: b });
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("文件清单换了（新一轮）就重新问，且上一轮的 gone 不会删掉新一轮的同名文件", async () => {
    const { ApiError } = await import("./runtime");
    let call = 0;
    apiFetch.mockImplementation(async () => {
      call += 1;
      // 第一次查：a.ts 已被删；第二次查：a.ts 又回来了。
      if (call === 1) throw new ApiError(404, "文件不存在", null);
      return {};
    });
    const first = changes([{ path: `${CWD}/a.ts` }]);
    const second = changes([{ path: `${CWD}/a.ts` }, { path: `${CWD}/b.ts` }]);
    const { result, rerender } = renderHook(({ c }) => useTurnChangesPresent(c, true), {
      initialProps: { c: first },
    });
    await waitFor(() => expect(result.current).toBeNull());

    rerender({ c: second });
    // 新一轮先原样显示（还没查），再查完保留两个。
    await waitFor(() => expect(result.current?.total).toBe(2));
    // 第一次 1 个文件、第二次 2 个文件，各问一次。
    expect(apiFetch).toHaveBeenCalledTimes(3);
  });
});
