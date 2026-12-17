import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const refresh = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../store/useAppStore", () => ({ refreshSubagentUsage: refresh }));

import { useSubagentUsagePoll } from "./useSubagentUsagePoll";

describe("useSubagentUsagePoll", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    refresh.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // `context: fork` 的技能子代理没有 task_progress、转发帧也没有 usage；
  // 运行期间只能定时扫子代理转录，否则列表上的用量一直空到结束。
  it("运行中立即拉一次并按 4 秒周期刷新；结束时补一次终值", async () => {
    const { rerender, unmount } = renderHook(({ running }) => useSubagentUsagePoll("s1", running), {
      initialProps: { running: true },
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenLastCalledWith("s1");

    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    expect(refresh).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(8_000);
    });
    expect(refresh).toHaveBeenCalledTimes(4);

    rerender({ running: false });
    expect(refresh).toHaveBeenCalledTimes(5);

    await act(async () => {
      vi.advanceTimersByTime(8_000);
    });
    expect(refresh).toHaveBeenCalledTimes(5);
    unmount();
  });

  it("没有子代理在跑时不请求", () => {
    const { unmount } = renderHook(() => useSubagentUsagePoll("s1", false));
    expect(refresh).not.toHaveBeenCalled();
    unmount();
  });

  it("没有会话时不请求", () => {
    const { unmount } = renderHook(() => useSubagentUsagePoll(null, true));
    expect(refresh).not.toHaveBeenCalled();
    unmount();
  });
});
