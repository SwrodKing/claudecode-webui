import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTimelineStore, dropTimelineEntry, rekeyTimelineEntry } from "./useTimelineStore";

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return { ...actual, apiFetch: vi.fn() };
});
const { apiFetch } = await import("../lib/runtime");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
  useTimelineStore.setState({ entries: {} });
});

describe("useTimelineStore", () => {
  it("在途请求期间再次 load 会记一次补拉，旧请求结束后重新拉", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    vi.mocked(apiFetch)
      .mockReturnValueOnce(first.promise as never)
      .mockReturnValueOnce(second.promise as never);

    const p1 = useTimelineStore.getState().load("s1");
    const p2 = useTimelineStore.getState().load("s1");
    expect(p1).toBe(p2);
    expect(apiFetch).toHaveBeenCalledTimes(1);

    first.resolve({ enabled: true, conversation_id: "s1", trees: [], active_tree_id: "" });
    await p1;
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
    second.resolve({
      enabled: true,
      conversation_id: "s1",
      trees: [{ id: "tree-1", title: "新树" }],
      active_tree_id: "tree-1",
    });
    await vi.waitFor(() => expect(useTimelineStore.getState().entries.s1?.trees[0]?.id).toBe("tree-1"));
  });

  it("删除对话时清掉缓存，/clear 换 id 时搬走缓存", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      enabled: true,
      conversation_id: "old",
      trees: [{ id: "tree-1", title: "旧树" }],
      active_tree_id: "tree-1",
    });
    await useTimelineStore.getState().load("old");
    expect(useTimelineStore.getState().entries.old?.trees).toHaveLength(1);
    rekeyTimelineEntry("old", "new");
    expect(useTimelineStore.getState().entries.old).toBeUndefined();
    expect(useTimelineStore.getState().entries.new?.trees).toHaveLength(1);
    dropTimelineEntry("new");
    expect(useTimelineStore.getState().entries.new).toBeUndefined();
  });
});
