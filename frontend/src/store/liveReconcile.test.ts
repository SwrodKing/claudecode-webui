// 「本机以为在跑，后端那边其实已经没了」的两条收口路径（store 层）。
//
// 场景照抄用户报的：一台设备锁屏 / 切屏，期间那条对话在别的设备上跑完、甚至被归档
// 删除；回来之后本机界面还停在「进行中」，计时器一路走到十几分钟，没有任何东西会
// 去核对。这里守的是「谁去核对、核对出来之后界面怎么收」。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationInfo } from "../transport/types";

const h = vi.hoisted(() => ({
  /** `GET /api/sessions` 的回包。 */
  sessions: [] as Array<{ id: string; cwd: string; state: string }>,
  /** `GET /api/conversations` 的回包。 */
  conversations: [] as ConversationInfo[],
  /** `POST /api/conversations` 之类写操作的次数。 */
  writes: [] as string[],
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string, init?: { method?: string }) => {
      if (init?.method && init.method !== "GET") h.writes.push(path);
      if (path === "/api/sessions") return { sessions: h.sessions };
      if (path.startsWith("/api/conversations")) return { conversations: h.conversations };
      if (path.startsWith("/api/history/transcript")) return { lines: [] };
      return {};
    }),
  };
});

const { useAppStore, __resetSyncState, __reconcileLiveForTest, bindLiveReconcile, __putClientForTest, __hasClientForTest } =
  await import("./useAppStore");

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

function seed() {
  h.sessions = [];
  h.conversations = [conv("c1"), conv("c2")];
  h.writes.length = 0;
  __resetSyncState();
  // 上一个用例可能把 visibilityState 钉成 hidden（`configurable: true` 覆盖得到），
  // 复位成 jsdom 的默认值，别让「隐藏时什么都不做」那条漏到下一个文件/用例。
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  localStorage.clear();
  useAppStore.setState({
    activeId: "c1",
    conversations: [conv("c1"), conv("c2")],
    supersededConversations: [],
    workspaces: [{ path: "/w", name: "w", last_used: "", exists: true }] as never,
    currentWorkspace: "/w",
    sessions: [{ id: "c1", cwd: "/w", state: "busy" }] as never,
    items: {
      c1: [{ id: "u1", seq: 1, ts: 1, kind: "user", text: "跑一遍测试" }],
    } as never,
    states: { c1: "busy" },
    perms: { c1: [{ request_id: "p1" }] } as never,
    conns: { c1: { state: "open" } } as never,
    error: null,
    toast: null,
    // 不真的开 WS：这些用例只关心列表与状态的一致性。
    connect: (() => undefined) as never,
    disconnect: vi.fn(),
  } as never);
}

describe("会话列表核对（reconcileLive 的收口部分）", () => {
  beforeEach(() => seed());

  // 先让「服务端列出过 c1」这件事成立（第二次刷新才判得出「这次没了」）。
  async function knownToServer() {
    await useAppStore.getState().refreshConversations();
  }

  it("别的设备归档了当前这条：回新对话页、断开连接、清掉桶、说一句话", async () => {
    await knownToServer();
    h.conversations = [conv("c1", { archived: true }), conv("c2")];

    await useAppStore.getState().refreshConversations();

    const s = useAppStore.getState();
    expect(s.activeId).toBeNull();
    expect(s.newChatDraft).toBe(true);
    expect(s.states.c1).toBeUndefined();
    expect(s.items.c1).toBeUndefined();
    expect(s.perms.c1).toBeUndefined();
    expect(s.toast?.text).toContain("在别处被归档");
  });

  it("别的设备删除了当前这条：落到同工作区最近的一条，并说一句话", async () => {
    await knownToServer();
    h.conversations = [conv("c2")];

    await useAppStore.getState().refreshConversations();

    const s = useAppStore.getState();
    expect(s.toast?.text).toContain("在别处被删除");
    expect(s.states.c1).toBeUndefined();
    expect(s.items.c1).toBeUndefined();
    // 落点由 openConversation 决定（这里它会切到 c2）。
    expect(s.activeId).toBe("c2");
  });

  // 用户自己在本机删掉当前对话时走的是同一个列表刷新：不能既给自己弹一句「在别处被
  // 删除」，又把落点挑两遍（`deleteConversation` 自己会挑一次）。
  it("本机自己删除当前这条时不走「别处」这条路", async () => {
    await knownToServer();
    h.conversations = [conv("c2")];

    // 直接走真正的 deleteConversation：它会给 id 打上「本机在动它」的标记。
    const ok = await useAppStore.getState().deleteConversation("c1");
    expect(ok).toBe(true);
    const s = useAppStore.getState();
    expect(s.toast).toBeNull();
  });

  it("服务端从没列出过它（刚新建）时不动——否则每次刷新都会被踢回新对话页", async () => {
    // 第一份回包里没有 c1（模拟「本地先 upsert、回包还没带上它」）。
    h.conversations = [conv("c2")];
    useAppStore.setState({ activeId: "c1" });

    await useAppStore.getState().refreshConversations();

    expect(useAppStore.getState().activeId).toBe("c1");
    expect(useAppStore.getState().toast).toBeNull();
  });

  it("没变化时什么都不做", async () => {
    await knownToServer();
    const before = useAppStore.getState().activeId;

    await useAppStore.getState().refreshConversations();

    expect(useAppStore.getState().activeId).toBe(before);
    expect(useAppStore.getState().toast).toBeNull();
  });
});

describe("核对会话列表时的 running 状态收口", () => {
  beforeEach(() => {
    seed();
    h.sessions = [];
  });

  /**
   * 这就是用户报的那一条：进程早没了（后端 `/api/sessions` 里根本没有 c1），
   * 而本机 `states.c1` 还停在 `busy`——计时器照走、审批卡还挂着、流式光标还在闪。
   */
  it("后端已经没有这个进程：收成 closed、清审批、收掉流式气泡", async () => {
    useAppStore.setState({
      items: {
        c1: [
          { id: "u1", seq: 1, ts: 1, kind: "user", text: "跑一遍测试" },
          { id: "a1", seq: 2, ts: 2, kind: "assistant", text: "写一半", streaming: true },
        ],
      } as never,
      states: { c1: "busy", c2: "busy" },
    });

    await __reconcileLiveForTest();

    const s = useAppStore.getState();
    expect(s.states.c1).toBe("closed");
    // 同一条消息的最后一帧：
    expect((s.items.c1 ?? []).at(-1)).toMatchObject({ kind: "assistant", streaming: false });
    // 进程已退出，挂起的审批再也批准不了。
    expect(s.perms.c1).toEqual([]);
    // `/api/sessions` 是唯一真源：后端两条都没报，所以 c2 一样是「进程没了」——
    // 这正是「别的设备上新建 / 跑过、本机列表里还标着 busy」那种情形。
    expect(s.states.c2).toBe("closed");
  });

  it("后端说它已经不在跑：跟后端走（不做「进程没了」的收尾）", async () => {
    h.sessions = [{ id: "c1", cwd: "/w", state: "ready" }];
    useAppStore.setState({
      items: { c1: [{ id: "a1", seq: 2, ts: 2, kind: "assistant", text: "写一半", streaming: true }] } as never,
    });

    await __reconcileLiveForTest();

    const s = useAppStore.getState();
    expect(s.states.c1).toBe("ready");
    // 会话还在：那个流式气泡可能真的还在写，不能替它收尾。
    expect((s.items.c1 ?? []).at(-1)).toMatchObject({ streaming: true });
  });

  it("后端也有这条、也还在跑：什么都不改", async () => {
    h.sessions = [{ id: "c1", cwd: "/w", state: "busy" }];

    await __reconcileLiveForTest();

    expect(useAppStore.getState().states.c1).toBe("busy");
  });
});

describe("历史记录页的墓碑对话", () => {
  beforeEach(() => {
    seed();
    h.sessions = [];
  });

  // 历史记录页拉的是 include_superseded=1，那份回包会带回被 `/clear` 取代的墓碑。
  // 拿它当判定基准的话，用户点开一条墓碑、切回侧栏（那份回包永远不含墓碑）时，
  // 就会被判成「刚被别处删除」，从一份还在磁盘上的历史里被踢走。
  it("历史页那份回包不污染判定基准", async () => {
    h.conversations = [conv("live1")];
    await useAppStore.getState().refreshConversations(); // 侧栏视图：基准 = {live1}

    h.conversations = [conv("live1"), conv("old")];
    await useAppStore.getState().refreshConversations(true); // 历史页视图

    // 用户在历史页点开了那条墓碑对话。
    useAppStore.setState({ activeId: "old" });

    // 切回侧栏：那份回包里没有 old（墓碑不进侧栏），但它是「后端认识、只是这一份视图
    // 不列」，不该判成被删除。
    h.conversations = [conv("live1")];
    await useAppStore.getState().refreshConversations(false);

    expect(useAppStore.getState().activeId).toBe("old");
    expect(useAppStore.getState().toast).toBeNull();
  });
});

describe("页面重新可见时的核对", () => {
  beforeEach(() => {
    seed();
    h.sessions = [];
  });

  // 锁屏回来最常见的情形：WS 半开、连 `onclose` 都没触发，而用户第一眼看到的就是
  // 那个走了十几分钟的计时器。所以「重新可见」必须自己去问一次后端。
  it("visibilitychange 变可见时核对一次，把陈旧的 busy 收成 closed", async () => {
    bindLiveReconcile(() => useAppStore.getState());

    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(useAppStore.getState().states.c1).toBe("closed"));
  });

  it("隐藏时什么都不做（后台的页面不该去打服务）", async () => {
    bindLiveReconcile(() => useAppStore.getState());

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 20));
    expect(useAppStore.getState().states.c1).toBe("busy");
  });
});

describe("残留 WS 客户端收口", () => {
  beforeEach(seed);

  // 后端进程没了（重启 / 空闲回收），本机还留着一条 reconnecting 的 WS 客户端，
  // 而本地 state 停在 ready（不是 busy/starting，reconcileLiveStates 不会碰它）。
  // 不收掉的话 sendPrompt 看到 clients.get(id) 就跳过 startSession，永远发不出去。
  it("后端没有该会话时关闭并删除残留客户端，状态收成 closed", async () => {
    h.sessions = [];
    const close = vi.fn();
    __putClientForTest("c1", { id: "c1", ready: false, alive: false, status: "reconnecting", close });
    useAppStore.setState({ states: { c1: "ready" }, sessions: [{ id: "c1", cwd: "/w", state: "ready" }] as never });

    await __reconcileLiveForTest();

    expect(close).toHaveBeenCalled();
    expect(__hasClientForTest("c1")).toBe(false);
    expect(useAppStore.getState().states.c1).toBe("closed");
  });

  it("后端仍在跑时保留客户端", async () => {
    h.sessions = [{ id: "c1", cwd: "/w", state: "ready" }];
    const close = vi.fn();
    __putClientForTest("c1", { id: "c1", ready: true, alive: true, status: "open", close });
    useAppStore.setState({ states: { c1: "ready" } });

    await __reconcileLiveForTest();

    expect(close).not.toHaveBeenCalled();
    expect(__hasClientForTest("c1")).toBe(true);
  });
});
