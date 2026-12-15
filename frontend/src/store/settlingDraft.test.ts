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

describe("新对话页换工作区：胶囊带草稿走，侧栏「+」不带", () => {
  beforeEach(seed);

  // 对齐 DSH 的 `selectWorkspace`：站在新对话页用胶囊换工作区时，当前草稿（正文+引用）
  // 跟着带到目标工作区，源清空；目标原有正文被覆盖。侧栏「+」不传 `carryDraft`，
  // 保持 `draftKeyFor` 的按工作区分桶（A 的字留在 A）。
  it("胶囊换工作区（carryDraft）：正文带过去并清空源", async () => {
    useAppStore.setState({ activeId: null, newChatDraft: true } as never);
    writeDraft("ws:/w", "A 里打了一半的话");

    await useAppStore.getState().startConversationIn("/b", { carryDraft: true });

    expect(readDraft("ws:/b")).toBe("A 里打了一半的话");
    expect(readDraft("ws:/w")).toBe("");
  });

  it("胶囊换工作区：源非空时覆盖目标原有的正文", async () => {
    useAppStore.setState({ activeId: null, newChatDraft: true } as never);
    writeDraft("ws:/w", "A 里打的");
    writeDraft("ws:/b", "B 里原来打的");

    await useAppStore.getState().startConversationIn("/b", { carryDraft: true });

    expect(readDraft("ws:/b")).toBe("A 里打的");
    expect(readDraft("ws:/w")).toBe("");
  });

  it("胶囊换工作区：源为空时目标原样不动", async () => {
    useAppStore.setState({ activeId: null, newChatDraft: true } as never);
    writeDraft("ws:/b", "B 里原来打的");

    await useAppStore.getState().startConversationIn("/b", { carryDraft: true });

    expect(readDraft("ws:/b")).toBe("B 里原来打的");
  });

  it("侧栏「+」（不传 carryDraft）：草稿不跟着走，A 那份留在原处", async () => {
    useAppStore.setState({ activeId: null, newChatDraft: true } as never);
    writeDraft("ws:/w", "A 里打了一半的话");

    await useAppStore.getState().startConversationIn("/b");

    expect(readDraft("ws:/b")).toBe("");
    expect(readDraft("ws:/w")).toBe("A 里打了一半的话");
  });

  it("已经在一个有内容的对话里换工作区同样不动草稿", async () => {
    useAppStore.setState({ activeId: "c1", newChatDraft: false } as never);
    writeDraft("ws:/w", "新对话页残留的字");

    await useAppStore.getState().startConversationIn("/b", { carryDraft: true });

    expect(readDraft("ws:/w")).toBe("新对话页残留的字");
    expect(readDraft("ws:/b")).toBe("");
  });
});
