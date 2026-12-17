import { beforeEach, describe, expect, it, vi } from "vitest";

// **打开对话只回放历史**：转录是磁盘上的 jsonl，跟子进程无关。
//
// 以前这里的重点是「转录与起会话并行」，因为打开会 `POST /api/session` 把进程拉起来。
// 现在打开根本不起进程（见 store 的 `openConversation`），那一层并行也就没有了：
// 打开 = 一次转录请求 + 切工作区。进程留到 `startSession`（发送那一刻）。
const transcript = {
  id: "c1",
  cwd: "/w",
  lines: [
    { type: "user", message: { role: "user", content: "旧问题" }, timestamp: "2026-01-01T00:00:00Z" },
    {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "旧回答" }], model: "m" },
      timestamp: "2026-01-01T00:00:05Z",
    },
  ],
};

const conv = { id: "c1", cwd: "/w", title: "旧对话", messages: 2 };

const h = vi.hoisted(() => ({
  calls: [] as string[],
  /** 让转录请求停在半路，用来断言「历史还没到」那一刻的界面状态。 */
  transcriptGate: null as null | (() => void),
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      h.calls.push(path);
      if (path.startsWith("/api/history/transcript")) {
        await new Promise<void>((resolve) => {
          h.transcriptGate = resolve;
        });
        return transcript;
      }
      if (path.startsWith("/api/sessions")) return { sessions: [] };
      if (path === "/api/session") return { id: "c1", cwd: "/w" };
      if (path.startsWith("/api/conversations")) return { conversations: [conv] };
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");

function seed() {
  h.calls.length = 0;
  h.transcriptGate = null;
  useAppStore.setState({
    activeId: null,
    conversations: [conv] as never,
    workspaces: [],
    sessions: [],
    items: {},
    error: null,
    starting: false,
    toast: null,
    connect: (() => undefined) as never,
    disconnect: (() => undefined) as never,
  } as never);
}

describe("openConversation：只回放历史", () => {
  beforeEach(seed);

  it("转录铺进消息流，且不发 /api/session", async () => {
    const opening = useAppStore.getState().openConversation("c1");

    await vi.waitFor(() => {
      expect(h.transcriptGate).not.toBeNull();
    });
    h.transcriptGate?.();
    await expect(opening).resolves.toBe(true);

    expect((useAppStore.getState().items.c1 ?? []).map((i) => i.kind)).toEqual(["user", "assistant"]);
    expect(h.calls).not.toContain("/api/session");
    expect(useAppStore.getState().starting).toBe(false);
  });
});

describe("openConversation：历史记录页的「先收起」回调", () => {
  beforeEach(seed);

  it("onHistory 在历史铺好时触发一次，此时 items 已经有内容", async () => {
    const seen: number[] = [];
    const opening = useAppStore.getState().openConversation("c1", false, () => {
      seen.push((useAppStore.getState().items.c1 ?? []).length);
    });

    h.transcriptGate?.();
    await opening;
    expect(seen).toEqual([2]);
  });
});

describe("openConversation：并发与意图序号", () => {
  beforeEach(seed);

  // 双击侧栏同一行（或一次点击 + 一次回车）会打进两次 openConversation：
  // 第二次走「已经在开」的分支，两次都要正常收尾（历史回调各一次、`starting` 不被
  // 点亮——这条路径根本不起进程）。
  it("同一条对话被并发打开时两次都能收尾", async () => {
    const first = useAppStore.getState().openConversation("c1");
    const second = useAppStore.getState().openConversation("c1");
    await vi.waitFor(() => {
      expect(h.transcriptGate).not.toBeNull();
    });
    h.transcriptGate?.();
    await Promise.all([first, second]);
    expect(useAppStore.getState().starting).toBe(false);
    expect(useAppStore.getState().replayingHistory.c1).toBeUndefined();
  });

  // 打开期间归档：迟到的转录回放不能把 activeId 抢回去。
  it("open 期间归档：迟到的回包不再抢回 activeId", async () => {
    const opening = useAppStore.getState().openConversation("c1");
    await vi.waitFor(() => {
      expect(h.transcriptGate).not.toBeNull();
    });
    await useAppStore.getState().archiveConversation("c1", true);
    expect(useAppStore.getState().activeId).toBeNull();

    h.transcriptGate?.();
    await opening;
    expect(useAppStore.getState().activeId).toBeNull();
    expect(useAppStore.getState().starting).toBe(false);
  });

  // 已归档的对话不能从任何入口被打开（store 是兜底闸门，不只是侧栏那两个入口）。
  it("已归档的对话拒绝打开，并给一句轻提示", async () => {
    useAppStore.setState({ conversations: [{ ...conv, archived: true }] as never });
    const before = h.calls.length;
    const ok = await useAppStore.getState().openConversation("c1");
    expect(ok).toBe(false);
    expect(h.calls.length).toBe(before); // 一个请求都不该发
    expect(useAppStore.getState().toast?.text).toContain("已归档");
    expect(useAppStore.getState().starting).toBe(false);
  });
});

// 同一个 id 被并发打开时，第二个调用方（历史记录页）只等**转录落定**，
// 不该等任何别的东西——现在也确实没有别的要等了（不起进程）。
describe("openConversation：并发打开时历史回调", () => {
  beforeEach(seed);

  it("两个调用方都能拿到历史回调", async () => {
    let second = false;
    const first = useAppStore.getState().openConversation("c1");
    const secondCall = useAppStore.getState().openConversation("c1", false, () => {
      second = true;
    });

    h.transcriptGate?.();
    await Promise.all([first, secondCall]);

    expect(second).toBe(true);
    expect((useAppStore.getState().items.c1 ?? []).length).toBe(2);
  });
});

describe("openConversation：同一条并发打开仍要接上实时连接", () => {
  beforeEach(seed);

  it("第二次打开补上 connect（第一次的 seq 已过期）", async () => {
    const connect = vi.fn();
    useAppStore.setState({
      conversations: [{ ...conv, live: true }] as never,
      connect: connect as never,
    });
    const first = useAppStore.getState().openConversation("c1");
    const second = useAppStore.getState().openConversation("c1");
    await vi.waitFor(() => {
      expect(h.transcriptGate).not.toBeNull();
    });
    h.transcriptGate?.();
    await Promise.all([first, second]);
    expect(connect).toHaveBeenCalledWith("c1");
  });
});
