import { beforeEach, describe, expect, it, vi } from "vitest";

// **打开对话 = 只回放历史，不起进程。**
//
// 以前这里会 `POST /api/session {resume}` 把 claude 拉起来，代价是每点开一条历史对话
// 就 spawn 一个约 176MB 的常驻进程（切十次对话就是十个，都占着常驻槽位），而用户可能
// 只是想翻一眼三个月前那段对话。进程现在只在**发消息**时起（`startSession`）。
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
  // host 侧用量投影（对齐 DSH 投影）：重开时随转录下发布栏占用 / 累计 / decode 速度。
  usage: { contextTokens: 1000, sessionInputTokens: 1000, decodeMs: 3_000, decodeTokens: 1_200 },
};

/** 记录每次 apiFetch 的 `method + path`：`touch` 用的 PATCH 与列表 GET 是同一个路径，
 *  只看 path 分不出「拉列表」和「写状态」。 */
const calls: { method: string; path: string }[] = [];
/** `/api/session` 的失败原因：默认「claude 没装」，用例可以换成 403 目录未授权。 */
let sessionError = "manager: claudebin: 未安装 claude";
/** `true` 时 `/api/session` 成功。 */
let sessionOk = false;

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", path });
      if (path.startsWith("/api/history/transcript")) return transcript;
      if (path === "/api/session") {
        if (sessionOk) return { id: "c1", cwd: "/w", state: "idle" };
        throw new Error(sessionError);
      }
      if (path.startsWith("/api/sessions")) return { sessions: [] };
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");

describe("openConversation：只回放历史，不起进程", () => {
  beforeEach(() => {
    calls.length = 0;
    sessionError = "manager: claudebin: 未安装 claude";
    sessionOk = false;
    useAppStore.setState({
      activeId: null,
      conversations: [{ id: "c1", cwd: "/w", title: "旧对话", messages: 2 }] as never,
      workspaces: [],
      sessions: [],
      items: {},
      blocked: {},
      error: null,
      starting: false,
      connect: (() => undefined) as never,
      disconnect: (() => undefined) as never,
    });
  });

  it("回放转录，一条 POST /api/session 都不发", async () => {
    const ok = await useAppStore.getState().openConversation("c1");

    expect(ok).toBe(true);
    const s = useAppStore.getState();
    expect((s.items.c1 ?? []).map((i) => i.kind)).toEqual(["user", "assistant"]);
    expect(s.activeId).toBe("c1");
    // 关键断言：打开一条对话不该 spawn 任何东西。
    expect(calls.some((c) => c.path === "/api/session")).toBe(false);
    expect(calls.some((c) => c.path.startsWith("/api/history/transcript"))).toBe(true);
    // 整会话 decode 统计随转录下发：底栏 tok/s 重启 / 重开之后不丢。
    expect(s.usage.c1?.decodeMs).toBe(3_000);
    expect(s.usage.c1?.decodeTokens).toBe(1_200);
  });

  /**
   * `touch` 只改 `last_active`，而那份时间前端不显示、也不参与排序（侧栏走
   * `conversationTime()`）。以前每次打开对话都会跟着重拉一遍整份列表：冷启动时它
   * 紧跟在首屏那次 `/api/conversations` 后面，后端要把转录目录再扫一遍、逐份 stat。
   * 只有「墓碑」（`superseded_by`）才需要回列表——那条用例在下面。
   */
  it("touch 之后不再整份重拉列表", async () => {
    await useAppStore.getState().openConversation("c1");
    // PATCH 是 fire-and-forget（`void ... .then`），把微任务与定时器让过去再看。
    await new Promise((r) => setTimeout(r, 0));

    const touched = calls.some((c) => c.method === "PATCH" && c.path === "/api/conversations");
    const listGets = calls.filter(
      (c) => c.method === "GET" && c.path.startsWith("/api/conversations"),
    );
    expect(touched).toBe(true);
    expect(listGets).toHaveLength(0);
  });

  // 进程已经在跑（别的设备刚起过、本机还没关过）：接上 WS 才能看到这一轮的实时流。
  it("进程已经在跑时接上连接", async () => {
    const connect = vi.fn();
    useAppStore.setState({ sessions: [{ id: "c1", cwd: "/w", state: "busy" }] as never, connect: connect as never });

    await useAppStore.getState().openConversation("c1");

    expect(connect).toHaveBeenCalledWith("c1");
    expect(calls.some((c) => c.path === "/api/session")).toBe(false);
  });

  it("进程没在跑时不建连接（打开只是看历史）", async () => {
    const connect = vi.fn();
    useAppStore.setState({ connect: connect as never });

    await useAppStore.getState().openConversation("c1");

    expect(connect).not.toHaveBeenCalled();
  });
});

// 目录未授权（`gateway.ensureCwdAuthorized` 的 403）要到**发送时**才会被发现：
// 打开对话不发 `/api/session`。那时结论必须摆进 `blocked`，让对话区说清原因并给出
// 「添加为工作区」的入口——留在全局错误条里的话，用户不知道该往哪点。
describe("startSession：起进程时才发现目录未授权", () => {
  beforeEach(() => {
    calls.length = 0;
    sessionError = "manager: claudebin: 未安装 claude";
    sessionOk = false;
    useAppStore.setState({
      activeId: "c1",
      conversations: [{ id: "c1", cwd: "/w", title: "旧对话", messages: 2 }] as never,
      workspaces: [],
      sessions: [],
      items: {},
      blocked: {},
      error: null,
      starting: false,
      connect: (() => undefined) as never,
    });
  });

  it("目录未授权走 blocked 横幅，而不是全局错误条", async () => {
    sessionError = "目录未授权：请先在左侧「工作区」里添加该目录";
    const ok = await useAppStore.getState().startSession("c1");

    expect(ok).toBe(false);
    const s = useAppStore.getState();
    expect(s.blocked.c1).toMatchObject({ cwd: "/w" });
    expect(s.blocked.c1?.text).toContain("未授权");
    // 原因已经在横幅里说了，错误条不再重复一遍。
    expect(s.error).toBeNull();
  });

  it("其它原因（claude 未安装）走全局错误条", async () => {
    const ok = await useAppStore.getState().startSession("c1");

    expect(ok).toBe(false);
    expect(useAppStore.getState().error).toContain("未安装 claude");
    expect(useAppStore.getState().blocked.c1).toBeUndefined();
  });

  it("起来之后撤掉旧的 blocked 结论", async () => {
    useAppStore.setState({ blocked: { c1: { cwd: "/w", text: "旧结论" } } } as never);
    sessionOk = true;
    const ok = await useAppStore.getState().startSession("c1");

    expect(ok).toBe(true);
    expect(useAppStore.getState().blocked.c1).toBeUndefined();
  });

  // 进程已经在跑：直接接上，不重复 spawn（`openConversation` 之后紧接着发送是常态）。
  it("进程已经在跑时不重复 spawn", async () => {
    const connect = vi.fn();
    useAppStore.setState({ sessions: [{ id: "c1", cwd: "/w", state: "ready" }] as never, connect: connect as never });

    const ok = await useAppStore.getState().startSession("c1");

    expect(ok).toBe(true);
    expect(connect).toHaveBeenCalledWith("c1");
    expect(calls.some((c) => c.path === "/api/session")).toBe(false);
  });
});

// 被 `/clear` 取代的旧历史只存在于 `supersededConversations`（历史记录页那一份）。
// 点开它就是「找回」：只查 `conversations` 会让这条唯一入口报「对话不存在」。
describe("openConversation：从历史页找回被 /clear 取代的对话", () => {
  beforeEach(() => {
    calls.length = 0;
    sessionOk = true;
    useAppStore.setState({
      activeId: null,
      conversations: [],
      supersededConversations: [
        { id: "c1", cwd: "/w", title: "清空前", messages: 5, archived: false, live: false, superseded_by: "c2" },
      ] as never,
      workspaces: [],
      sessions: [],
      items: {},
      blocked: {},
      error: null,
      starting: false,
      connect: (() => undefined) as never,
    });
  });

  /**
   * 墓碑是唯一的例外：后端 `Touch` 会清掉 `superseded_by`，这条历史要从历史记录页
   * 回到侧栏，所以这一次**必须**重拉列表。
   */
  it("墓碑被 touch 清掉后重拉列表", async () => {
    await useAppStore.getState().openConversation("c1");
    await new Promise((r) => setTimeout(r, 0));

    expect(
      calls.some((c) => c.method === "GET" && c.path.startsWith("/api/conversations")),
    ).toBe(true);
  });

  it("在 supersededConversations 里也能打开，不报「不存在」", async () => {
    const ok = await useAppStore.getState().openConversation("c1");
    expect(ok).toBe(true);
    // 断言的那条是「找不到这条对话」——它只会在两份列表都没命中时出现。
    expect(useAppStore.getState().error ?? "").not.toContain("不存在");
    expect(useAppStore.getState().activeId).toBe("c1");
    // 转录照常回放：这是「找回」的实质。
    expect((useAppStore.getState().items.c1 ?? []).length).toBe(2);
  });
});
