import { beforeEach, describe, expect, it, vi } from "vitest";

// 两条都是从 DSH 的源码里对出来的（dsh-client-ui-conversation）：
//   ① `settling`：历史还在回放时**先别下结论说这是新对话**，否则有内容的旧对话
//      会先闪一下居中 hero、再「啪」地跳回贴底布局。
//   ② 换工作区时草稿跟着走：新对话页的草稿按工作区分桶，先把 currentWorkspace
//      切过去就等于把用户刚打的话留在旧那一格里。
const h = vi.hoisted(() => ({
  transcriptGate: null as null | (() => void),
  transcript: { id: "c1", cwd: "/w", lines: [] as unknown[] },
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (path.startsWith("/api/history/transcript")) {
        await new Promise<void>((resolve) => {
          h.transcriptGate = resolve;
        });
        return h.transcript;
      }
      if (path.startsWith("/api/sessions")) return { sessions: [] };
      if (path === "/api/session") return { id: "c1", cwd: "/w", state: "idle" };
      if (path.startsWith("/api/workspaces")) {
        return { workspaces: [{ path: "/b", name: "b", last_used: "", exists: true }], current: "/b", root: "/" };
      }
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");
const { readDraft, writeDraft } = await import("../lib/drafts");

const conv = { id: "c1", cwd: "/w", title: "旧对话", messages: 3, archived: false };

function seed() {
  h.transcriptGate = null;
  localStorage.clear();
  useAppStore.setState({
    activeId: null,
    currentWorkspace: "/w",
    workspaces: [{ path: "/w", name: "w", last_used: "", exists: true }],
    conversations: [conv] as never,
    sessions: [],
    items: {},
    replayingHistory: {},
    blocked: {},
    error: null,
    starting: false,
    newChatDraft: false,
    connect: (() => undefined) as never,
    disconnect: (() => undefined) as never,
    refreshSessions: vi.fn(async () => {}) as never,
    refreshConversations: vi.fn(async () => {}) as never,
  } as never);
}

describe("settling：历史回放期间不下「这是新对话」的结论", () => {
  beforeEach(seed);

  it("有内容的旧对话在转录回来之前被标记为回放中", async () => {
    const p = useAppStore.getState().openConversation("c1");
    // 转录还卡在闸门后面：此刻 items 是空的，但不该被当成空对话。
    expect(useAppStore.getState().replayingHistory.c1).toBe(true);
    h.transcriptGate?.();
    await p;
    // 落定之后标记要撤掉，否则那条对话永远画不出消息。
    expect(useAppStore.getState().replayingHistory.c1).toBeUndefined();
  });

  it("对话列表已证明是空对话时不压（豁免）：压住只会白等一次往返", async () => {
    useAppStore.setState({
      conversations: [{ id: "c9", cwd: "/w", title: "", messages: 0, archived: false }] as never,
    } as never);
    const p = useAppStore.getState().openConversation("c9");
    // 摘要已经证明它是空的：直接按新对话页处理，不进 settling。
    expect(useAppStore.getState().replayingHistory.c9).toBeUndefined();
    h.transcriptGate?.();
    await p;
  });

  it("起不来时也要撤掉标记（否则那条对话永远停在空白）", async () => {
    const p = useAppStore.getState().openConversation("c1");
    h.transcriptGate?.();
    await p;
    const s = useAppStore.getState();
    expect(s.replayingHistory.c1).toBeUndefined();
    expect(s.starting).toBe(false);
  });
});

describe("新对话页换工作区：草稿**不**跟着走", () => {
  beforeEach(seed);

  // `draftKeyFor` 的约定原话是「别让两个目录共用同一份草稿」。曾经照 DSH 的
  // `selectWorkspace` 在这里 moveDraft 过——但 DSH 的空会话**有真实 id**，它搬的是
  // 「同一个会话换归属」；我们没有 id，搬的就是「A 的草稿覆盖到 B」。
  it("在 A 打了一半切到 B：B 的新对话页是空的，A 那份留在原处", async () => {
    useAppStore.setState({ activeId: null, newChatDraft: true } as never);
    writeDraft("ws:/w", "A 里打了一半的话");

    await useAppStore.getState().startConversationIn("/b");

    expect(readDraft("ws:/b")).toBe("");
    // 切回 A 时字还在——这正是分桶的意义。
    expect(readDraft("ws:/w")).toBe("A 里打了一半的话");
  });

  it("已经在一个有内容的对话里换工作区同样不动草稿", async () => {
    useAppStore.setState({ activeId: "c1" } as never);
    writeDraft("ws:/w", "新对话页残留的字");

    await useAppStore.getState().startConversationIn("/b");

    expect(readDraft("ws:/w")).toBe("新对话页残留的字");
    expect(readDraft("ws:/b")).toBe("");
  });
});
