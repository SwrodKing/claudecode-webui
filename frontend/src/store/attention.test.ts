// 「别的对话在等审批」这条跨对话提示的数据源：系统通道推送 + 列表里的 pending。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationInfo } from "../transport/types";

/** 列表请求的假回包；`gate` 不 resolve 就等于「请求还在路上」。 */
let listReply: ConversationInfo[] = [];
let gate: Promise<void> | null = null;

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string) => {
      if (url === "/api/conversations") {
        if (gate) await gate;
        return { conversations: listReply };
      }
      return { ok: true };
    }),
  };
});

const { useAppStore } = await import("./useAppStore");

function conv(id: string, pending?: number): ConversationInfo {
  return {
    id,
    cwd: "/w",
    title: id,
    created_at: "2026-01-01T00:00:00Z",
    last_active: "2026-01-01T00:00:00Z",
    messages: 1,
    archived: false,
    live: true,
    ...(pending !== undefined ? { pending } : {}),
  };
}

describe("session.attention", () => {
  beforeEach(() => {
    gate = null;
    listReply = [];
    useAppStore.setState({ attention: {}, conversations: [] });
  });

  it("系统通道推来的条数直接落到 attention（载荷自带 id，不按连接的空 sid 分桶）", () => {
    useAppStore.getState().applyEvent("", { kind: "session.attention", data: { id: "a", pending: 2 } });
    expect(useAppStore.getState().attention.a).toBe(2);
    // 0 = 已经没人等了（别的设备做掉了 / 中断了 / 进程结束），提示要收掉。
    useAppStore.getState().applyEvent("", { kind: "session.attention", data: { id: "a", pending: 0 } });
    expect(useAppStore.getState().attention.a).toBe(0);
  });

  it("缺 id 的帧直接丢掉，负数夹成 0", () => {
    useAppStore.getState().applyEvent("", { kind: "session.attention", data: { pending: 1 } });
    expect(useAppStore.getState().attention).toEqual({});
    useAppStore.getState().applyEvent("", { kind: "session.attention", data: { id: "b", pending: -3 } });
    expect(useAppStore.getState().attention.b).toBe(0);
  });

  it("刷新列表时按 pending 整份对齐，列表里没有的 id 不残留", async () => {
    useAppStore.setState({ attention: { gone: 1 } });
    listReply = [conv("a", 2), conv("b")];
    await useAppStore.getState().refreshConversations();
    expect(useAppStore.getState().attention).toEqual({ a: 2 });
  });

  it("请求发出之后才到的推送比列表新，不能被这份快照盖回去", async () => {
    listReply = [conv("a", 1)];
    let release = () => {};
    gate = new Promise<void>((r) => {
      release = r;
    });
    const pendingRefresh = useAppStore.getState().refreshConversations();
    // 列表还在路上时到达：别的设备答掉了一条，剩 1 条……这里故意让推送说 3。
    useAppStore.getState().applyEvent("", { kind: "session.attention", data: { id: "a", pending: 3 } });
    release();
    await pendingRefresh;
    expect(useAppStore.getState().attention.a).toBe(3);
  });
});
