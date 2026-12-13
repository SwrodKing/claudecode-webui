// 打开一条对话时「要不要接实时流」的判据。
//
// 报障：本设备进入一条**没有进程**的对话，然后在其他设备或通过 IM 发送消息，
// 本设备上只能看见底部计时器一路走、写着「多少秒没有响应」，实时对话要刷新整页
// 才出现。**与机器人无关**，普通对话一样中招。
//
// 根因：`openConversation` 判「这条对话有没有进程」只读本地 `sessions` 快照，
// 而进程完全可能在那份快照**之后**才起来（别的设备 `POST /api/session`、IM 机器人、
// 自动化任务都不经过本机）。按旧快照判成「没进程」，于是一条 WS 都不连：
// 转录回放是磁盘那一刻的样子，之后模型吐的正文、`result`、后端广播的
// `prompt.echo`（别处发的那句话）全部收不到。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationInfo } from "../transport/types";

const h = vi.hoisted(() => ({
  /** `GET /api/sessions` 的回包（后端此刻真的有进程的那些）。 */
  sessions: [] as Array<{ id: string; cwd: string; state: string }>,
  conversations: [] as ConversationInfo[],
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (path === "/api/sessions") return { sessions: h.sessions };
      if (path.startsWith("/api/conversations")) return { conversations: h.conversations };
      if (path.startsWith("/api/history/transcript")) return { lines: [] };
      return {};
    }),
  };
});

const { useAppStore, __resetSyncState } = await import("./useAppStore");

function conv(id: string, extra: Partial<ConversationInfo> = {}): ConversationInfo {
  return {
    id,
    cwd: "/w",
    title: id,
    created_at: "2026-01-01T00:00:00Z",
    last_active: "2026-01-01T00:00:00Z",
    messages: 2,
    archived: false,
    live: false,
    ...extra,
  };
}

let connect: ReturnType<typeof vi.fn>;

function seed(list: ConversationInfo[], sessions: Array<{ id: string; cwd: string; state: string }>) {
  h.conversations = list;
  h.sessions = sessions;
  connect = vi.fn();
  __resetSyncState();
  localStorage.clear();
  useAppStore.setState({
    activeId: null,
    conversations: list,
    supersededConversations: [],
    workspaces: [{ path: "/w", name: "w", last_used: "", exists: true }] as never,
    currentWorkspace: "/w",
    // 本地那份快照里**没有**这条对话的进程：IM 机器人是在它之后起的。
    sessions: [],
    items: {},
    states: {},
    conns: {},
    error: null,
    connect: connect as never,
    disconnect: vi.fn() as never,
  } as never);
}

describe("openConversation：进程在快照之后才起来也要接上实时流", () => {
  beforeEach(() => {
    seed([conv("bot")], []);
  });

  it("后端有进程、本地快照没有：仍然 connect（IM 机器人 / 别的设备起的那条）", async () => {
    h.sessions = [{ id: "bot", cwd: "/w", state: "busy" }];

    await useAppStore.getState().openConversation("bot");

    expect(connect).toHaveBeenCalledWith("bot");
    // 顺手把会话列表对齐：后面别的判断不该再回到旧快照上。
    expect(useAppStore.getState().sessions.some((s) => s.id === "bot")).toBe(true);
  });

  it("对话列表那一行已经写了 live:true：直接连，不必再问一次后端", async () => {
    // 这条是「别处起进程」的常态：`conversation.state` 推送已经把 live 写到那一行上，
    // 本机 `sessions` 快照则可能还停在很久以前。
    seed([conv("bot", { live: true, state: "busy" })], []);
    h.sessions = [];

    await useAppStore.getState().openConversation("bot");

    expect(connect).toHaveBeenCalledWith("bot");
  });

  it("后端也没有进程：不 connect（连上去只会得到 404 并无限重连）", async () => {
    h.sessions = [];

    await useAppStore.getState().openConversation("bot");

    expect(connect).not.toHaveBeenCalled();
  });
});

describe("conversation.state 的 live:true 把当前对话接上实时流", () => {
  beforeEach(() => {
    seed([conv("bot"), conv("other")], []);
  });

  it("正开着这条：接上（机器人起进程后唯一会到本机的信号）", () => {
    useAppStore.setState({ activeId: "bot" });

    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "bot", live: true, state: "busy" },
    });

    expect(connect).toHaveBeenCalledWith("bot");
  });

  it("没打开这条：不接（等用户打开时 openConversation 自己会问后端）", () => {
    useAppStore.setState({ activeId: "other" });

    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "bot", live: true, state: "busy" },
    });

    expect(connect).not.toHaveBeenCalled();
  });

  it("closed 不接", () => {
    useAppStore.setState({ activeId: "bot" });

    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "bot", live: false, state: "closed" },
    });

    expect(connect).not.toHaveBeenCalled();
  });
});

// 用户报的完整序列，与 IM 无关，普通对话一样中招：
//   ① 本机进入一条**没有进程**的对话（只回放历史，不 spawn、不连 WS）；
//   ② 别的设备 / IM 在这条对话里发消息，后端起了进程；
//   ③ 本机界面上只有一个自己走字的计时器，正文要刷新整页才出现。
describe("完整序列：本机先进入无进程对话，别处才起进程", () => {
  beforeEach(() => {
    seed([conv("c1")], []);
  });

  it("进入时没进程 → 不连；别处起进程的推送到了 → 接上实时流", async () => {
    // ① 打开：后端也没有进程。
    h.sessions = [];
    await useAppStore.getState().openConversation("c1");
    expect(connect).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeId).toBe("c1");

    // ② 别处起了进程：后端推 conversation.state {live:true, busy}。
    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "c1", live: true, state: "busy" },
    });

    // ③ 这一条就是「正文能不能实时到达」的唯一分界。
    expect(connect).toHaveBeenCalledWith("c1");
  });

  it("推送先于打开到达（用户正在打开时别处起了进程）也不丢", async () => {
    // ② 先到：这时用户还没进这条对话（activeId 是别的），不该接。
    useAppStore.setState({ activeId: null });
    h.sessions = [{ id: "c1", cwd: "/w", state: "busy" }];
    useAppStore.getState().applyEvent("", {
      kind: "conversation.state",
      data: { id: "c1", live: true, state: "busy" },
    });
    expect(connect).not.toHaveBeenCalled();

    // ① 用户随后打开：这一次要问后端（本地 sessions 快照里本来没有它）。
    await useAppStore.getState().openConversation("c1");
    expect(connect).toHaveBeenCalledWith("c1");
  });
});
