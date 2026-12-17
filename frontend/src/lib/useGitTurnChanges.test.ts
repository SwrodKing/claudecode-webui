import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useGitTurnChanges } from "./useGitTurnChanges";
import type { GitTurnChangesResponse } from "./gitTurnChanges";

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

const answer: GitTurnChangesResponse = {
  available: true,
  root: "/w/app",
  changes: {
    files: [{ path: "/w/app/a.ts", display: "a.ts", added: 1, removed: 0 }],
    total: 1,
    added: 1,
    removed: 0,
    created: 0,
    cwd: "/w/app",
  },
};

describe("useGitTurnChanges", () => {
  it("启用后按会话 id 请求一次，拿到结果并返回", async () => {
    apiFetch.mockResolvedValue(answer);
    const { result } = renderHook(() => useGitTurnChanges("s1", "u1", true));
    await waitFor(() => expect(result.current).toEqual(answer));
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls[0][0]).toBe("/api/session/turn-changes?id=s1");
  });

  it("未启用（流式进行中 / 子代理面板 / 没有轮头）时不发请求", async () => {
    const { result } = renderHook(() => useGitTurnChanges("s1", "u1", false));
    expect(result.current).toBeNull();
    await waitFor(() => expect(apiFetch).not.toHaveBeenCalled());
  });

  it("同一轮（同一 turnKey）不重复请求；换了一轮重新问", async () => {
    apiFetch.mockResolvedValue(answer);
    const { rerender, result } = renderHook(
      ({ key }: { key: string }) => useGitTurnChanges("s1", key, true),
      { initialProps: { key: "u1" } },
    );
    await waitFor(() => expect(result.current).toEqual(answer));
    rerender({ key: "u1" });
    expect(apiFetch).toHaveBeenCalledTimes(1);
    rerender({ key: "u2" });
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
  });

  it("请求失败时 fail-open 返回 null（由调用方退回工具推导）", async () => {
    apiFetch.mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() => useGitTurnChanges("s1", "u1", true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBeNull();
  });

  it("上一轮晚到的响应不会挂到新一轮上", async () => {
    let resolveOld: (v: GitTurnChangesResponse) => void = () => {};
    apiFetch.mockImplementationOnce(() => new Promise((r) => (resolveOld = r)));
    apiFetch.mockResolvedValue(answer);
    const { rerender, result } = renderHook(
      ({ key }: { key: string }) => useGitTurnChanges("s1", key, true),
      { initialProps: { key: "u1" } },
    );
    rerender({ key: "u2" });
    await waitFor(() => expect(result.current).toEqual(answer));
    await act(async () => {
      resolveOld({ available: false });
    });
    expect(result.current).toEqual(answer);
  });
});
