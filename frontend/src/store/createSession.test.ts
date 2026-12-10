import { beforeEach, describe, expect, it, vi } from "vitest";

// 两条契约，分开验：
//   ① `createSession` = 进入**草稿态**新对话页：不 spawn、不占会话槽位、不生成 id。
//   ② `materializeNewChat` = 落地：发第一条消息时才 spawn，并把当时的模式带给后端。
//
// 以前①就 spawn（每个「+」一个约 176MB 的常驻进程，只等一句还没打的消息），
// 而且起进程就得定下模型/提供商/推理档位/权限档位/会话模式五个启动参数。现在这些
// 都在②那一刻才定，所以在新对话页上改选择器完全不需要重启进程。
const conv = { id: "c1", cwd: "/w", title: "旧对话", messages: 2 };
const created = { id: "c2", cwd: "/w", state: "idle" };

const h = vi.hoisted(() => ({
  calls: [] as string[],
  // 每次 `POST /api/session` 的请求体：会话模式要随它发给后端。
  bodies: [] as Array<Record<string, unknown>>,
  fail: false,
  // `/api/conversations` 的响应：默认只有那条有内容的旧对话。要观察「收空壳」
  // 时得把空壳也放进去——只在 setState 里给它不够，`refreshConversations` 会立刻用
  // 这里的响应把列表盖回去。
  list: null as null | unknown[],
  /**
   * `/api/conversations` 的闸门：resolve 之前列表刷新一直挂着。
   *
   * 用它复现「新对话刚落地、列表还没回来」那个窗口：那段时间此前侧栏里既没有
   * 草稿行（`setActive` 已经撤掉）也没有真实行（后端清单还没到）。
   */
  listGate: null as null | Promise<void>,
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string, init?: { body?: string }) => {
      h.calls.push(path);
      if (path === "/api/session") {
        if (init?.body) h.bodies.push(JSON.parse(init.body) as Record<string, unknown>);
        if (h.fail) throw new Error("manager: claudebin: 未安装 claude");
        return created;
      }
      if (path.startsWith("/api/sessions")) return { sessions: [created] };
      if (path.startsWith("/api/conversations")) {
        if (h.listGate) await h.listGate;
        return { conversations: h.list ?? [conv] };
      }
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");
const { resetSessionModeCache, setSessionModePref } = await import("../lib/sessionMode");

function reset() {
  h.calls.length = 0;
  h.bodies.length = 0;
  h.fail = false;
  h.list = null;
  h.listGate = null;
  localStorage.clear();
  resetSessionModeCache();
  useAppStore.setState({
    activeId: "c1",
    conversations: [conv] as never,
    workspaces: [{ path: "/w", name: "w", created_at: "2026-01-01T00:00:00Z" }],
    currentWorkspace: "/w",
    sessions: [{ id: "c1", cwd: "/w", state: "idle" }] as never,
    items: {},
    error: null,
    starting: false,
    // 新对话页的临时档位：null = 没选过，用设置里那一档。
    newChatMode: null,
    // 不真的开 WS：这些用例只关心「页面落在哪、什么时候 spawn」。
    connect: (() => undefined) as never,
  } as never);
}

const sessionPosts = () => h.calls.filter((p) => p === "/api/session").length;

describe("createSession：进入草稿态新对话页（不 spawn）", () => {
  beforeEach(reset);

  it("立刻回到新对话页，且一条 POST /api/session 都不发", async () => {
    await useAppStore.getState().createSession();

    expect(useAppStore.getState().activeId).toBeNull();
    // **核心契约**：没有进程、没有 id。旧实现这里会立刻 POST。
    expect(sessionPosts()).toBe(0);
  });

  it("记住「在新对话页」这个意图，刷新后还停在这儿", async () => {
    await useAppStore.getState().createSession();
    // bootstrap 靠这个键区分「草稿态新对话页」与「什么都没选」（后者会去打开最近一条）。
    expect(localStorage.getItem("ccweb2-new-chat")).toBe("1");
  });

  it("站到一条真实对话上就清掉那个意图", async () => {
    await useAppStore.getState().createSession();
    useAppStore.getState().setActive("c1");
    expect(localStorage.getItem("ccweb2-new-chat")).toBeNull();
  });

  it("没有当前工作区时报错，不进入草稿态", async () => {
    useAppStore.setState({ currentWorkspace: "" } as never);
    await useAppStore.getState().createSession();
    expect(useAppStore.getState().error).toContain("授权目录");
  });
});

describe("createSession：复用工作区里已有的空壳", () => {
  beforeEach(reset);

  // 旧版本留下的空壳带着一个活进程，不进去的话用户会同时看到两条「新对话」。
  it("已有空对话时直接进去，不再新建", async () => {
    const openConversation = vi.fn(async () => true);
    useAppStore.setState({
      conversations: [conv, { id: "c0", cwd: "/w", title: "", messages: 0, archived: false, live: false }] as never,
      openConversation: openConversation as never,
    });

    await useAppStore.getState().createSession();

    expect(openConversation).toHaveBeenCalledWith("c0");
    expect(sessionPosts()).toBe(0);
  });

  it("别的工作区的空对话不算", async () => {
    useAppStore.setState({
      conversations: [conv, { id: "c9", cwd: "/other", title: "", messages: 0, archived: false, live: false }] as never,
    });
    await useAppStore.getState().createSession("/w");
    // 不复用它（会跑到错的目录里），但也不新建——停在草稿态。
    expect(useAppStore.getState().activeId).toBeNull();
    expect(sessionPosts()).toBe(0);
  });

  // 会话全局唯一：A 里有内容对话、B 里躺着一条空壳时，在 A 点「新对话」不能
  // 复用 B 的空壳（claude 会跑到 B 去），但也不能把这个空壳留在那儿占槽位。
  it("别的工作区有空壳：收掉它，自己停在草稿态", async () => {
    const closeSession = vi.fn(async () => {});
    const shell = { id: "s1", cwd: "/b", title: "", messages: 0, archived: false, live: true };
    h.list = [conv, shell];
    useAppStore.setState({
      conversations: [conv, shell] as never,
      closeSession: closeSession as never,
    });

    await useAppStore.getState().createSession("/w");

    expect(useAppStore.getState().activeId).toBeNull();
    expect(sessionPosts()).toBe(0);
    expect(closeSession).toHaveBeenCalledWith("s1");
  });

  // `DELETE /api/session` 只能结束进程：对一条没有进程的空壳发它必定 404，而且
  // 那条记录照样留在列表里——于是每点一次「新对话」就重复点名、重复报红条。
  it("没有进程的空壳不去点 DELETE（会 404，且关不掉）", async () => {
    const closeSession = vi.fn(async () => {});
    const shell = { id: "s3", cwd: "/b", title: "", messages: 0, archived: false, live: false };
    h.list = [conv, shell];
    useAppStore.setState({
      conversations: [conv, shell] as never,
      closeSession: closeSession as never,
    });

    await useAppStore.getState().createSession("/w");

    expect(useAppStore.getState().activeId).toBeNull();
    expect(closeSession).not.toHaveBeenCalled();
  });

  // 反过来这一侧更要命：有内容的对话永远不能被顺手关掉。
  it("别的工作区那条有内容就不动它", async () => {
    const closeSession = vi.fn(async () => {});
    const other = { id: "s2", cwd: "/b", title: "别人的对话", messages: 3, archived: false, live: true };
    h.list = [conv, other];
    useAppStore.setState({ conversations: [conv, other] as never, closeSession: closeSession as never });

    await useAppStore.getState().createSession("/w");

    expect(closeSession).not.toHaveBeenCalled();
  });
});

describe("materializeNewChat：发首条消息时才落地", () => {
  beforeEach(reset);

  it("在草稿态上调它才 POST，并把模式带给后端", async () => {
    await useAppStore.getState().createSession();
    expect(sessionPosts()).toBe(0);

    const id = await useAppStore.getState().materializeNewChat();

    expect(id).toBe("c2");
    expect(sessionPosts()).toBe(1);
    expect(h.bodies[0]).toMatchObject({ cwd: "/w", mode: "standard" });
    expect(useAppStore.getState().activeId).toBe("c2");
  });

  it("已经有会话时是幂等的：直接返回 id，不再 spawn", async () => {
    const id = await useAppStore.getState().materializeNewChat();
    expect(id).toBe("c1");
    expect(sessionPosts()).toBe(0);
  });

  /**
   * 落地那一刻列表里必须已经有这一行，否则侧栏会空一拍：草稿行随 `setActive`
   * 撤掉，而 `/api/conversations` 还没回来（NAS 上要重扫全部转录）。用户看到的是
   * 「新对话」原地消失 → 冒出一行标题，中间那一帧工作区组还会写「暂无对话」。
   */
  it("会话建好就立刻出现在列表里（不等 /api/conversations）", async () => {
    await useAppStore.getState().createSession();
    let release: () => void = () => undefined;
    h.listGate = new Promise<void>((r) => {
      release = r;
    });

    // 只跑到「拿到会话、还没等列表回来」那一刻：`refreshSessions` 也是 await，
    // 所以在这里等着看中途的列表状态。
    const pending = useAppStore.getState().materializeNewChat();
    // `setActive("c2")` 与乐观插入在同一个同步段里（列表刷新是 void 出去的），
    // 所以等到 activeId 变过去，就正好停在「行已插入、列表还没回来」那一刻。
    await vi.waitFor(() => expect(useAppStore.getState().activeId).toBe("c2"));

    // 列表刷新还挂着：这一行也必须已经在了，且形态是「空对话」（不是空白）。
    const row = useAppStore.getState().conversations.find((c) => c.id === "c2");
    expect(row).toMatchObject({ id: "c2", cwd: "/w", title: "", messages: 0, live: true });
    // 新对话页的标记已经撤掉（站到真实对话上了）。
    expect(useAppStore.getState().newChatDraft).toBe(false);
    // 而且**只有一条**：草稿行与真实行不能同时出现（顺序反了就会有一帧两条）。
    expect(useAppStore.getState().conversations.filter((c) => c.messages === 0 && !c.title)).toHaveLength(1);

    release();
    await pending;
  });

  // 刷新晚回来时标题要跟上，而且不能因为乐观插入把整行盖成空的。
  it("列表刷新回来后标题与消息数按后端那份走", async () => {
    await useAppStore.getState().createSession();
    h.list = [{ id: "c2", cwd: "/w", title: "第一句话", messages: 2, created_at: "", last_active: "2026-01-02T00:00:00Z", archived: false, live: true }];

    await useAppStore.getState().materializeNewChat();
    await vi.waitFor(() => {
      const row = useAppStore.getState().conversations.find((c) => c.id === "c2");
      expect(row?.title).toBe("第一句话");
    });
  });

  it("新对话页上选了极简：落地按极简起，且不改设置里的默认档", async () => {
    setSessionModePref("standard");
    await useAppStore.getState().createSession();
    useAppStore.setState({ newChatMode: "minimal" } as never);

    await useAppStore.getState().materializeNewChat();

    expect(h.bodies[0].mode).toBe("minimal");
    // 临时档只属于这一次新建：落地之后清掉，下一张新对话页回到本机默认。
    expect(useAppStore.getState().newChatMode).toBeNull();
  });

  it("设置里的默认档是极简、新对话页没临时选过：按极简落地", async () => {
    setSessionModePref("minimal");
    await useAppStore.getState().createSession();
    await useAppStore.getState().materializeNewChat();
    expect(h.bodies[0].mode).toBe("minimal");
  });

  it("起不来：停在草稿态并报原因，不把用户扔到空页上", async () => {
    await useAppStore.getState().createSession();
    h.fail = true;

    const id = await useAppStore.getState().materializeNewChat();

    expect(id).toBeNull();
    const s = useAppStore.getState();
    expect(s.activeId).toBeNull();
    expect(s.starting).toBe(false);
    expect(s.error).toContain("未安装 claude");
  });
});

describe("sendPrompt：站在草稿态新对话页上发首条消息", () => {
  beforeEach(reset);

  it("先落地再发送（不是去捡工作区里最近的那条旧对话）", async () => {
    await useAppStore.getState().createSession();
    // 发送本身会因为「没有连接」失败，但落地必须已经发生。
    const openConversation = vi.fn(async () => false);
    useAppStore.setState({ openConversation: openConversation as never });

    await useAppStore.getState().sendPrompt("第一句话");

    expect(sessionPosts()).toBe(1);
    expect(h.bodies[0]).toMatchObject({ cwd: "/w" });
    // 旧对话一次都没被打开过（这正是曾经那个「归档后消息进了旧对话」的 bug）。
    expect(openConversation).not.toHaveBeenCalledWith("c1");
  });
});
