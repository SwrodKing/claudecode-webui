import { beforeEach, describe, expect, it, vi } from "vitest";

// 新对话页几乎总已经站着一条空壳（首屏 bootstrap / 点「+」按默认档起的进程）。
// 胶囊上改档只写 `newChatMode`，而把 `mode` 发给后端的只有 `createSession`——
// 发消息走的是 `activeId` 上那条**已经在跑的进程**。不重开就等于没选：界面写着
// 极简、模型却能调 MCP。这里钉住「点选那一刻就按同一 id 重开」。
const calls: Array<{ url: string; init?: RequestInit }> = [];
/**
 * 后端此刻这条会话真实的模式。
 *
 * 必须是**有状态**的：前端换档后会 `refreshSessions` 回读进程报的那一份，
 * 用它判断「收敛了没有」。mock 若每次都凭空回一个值，那条回读就永远对不上，
 * 收敛循环会误判成「还没换过来」再重启一次——测出来的行为不是真的。
 */
let serverMode = "standard";
/** 让后端「不支持 --bare」：POST 照旧成功，但报回来的模式仍是标准。 */
let ignoreMinimal = false;

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.startsWith("/api/sessions")) {
        return { sessions: [{ id: "s1", cwd: "/w", mode: serverMode, state: "ready" }] };
      }
      if (url === "/api/session" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        // 与后端 manager 同一条规矩：不认识 --bare 就按标准起，并如实报 standard。
        serverMode = body.mode === "minimal" && !ignoreMinimal ? "minimal" : "standard";
        return { id: body.resume ?? "s1", cwd: "/w", mode: serverMode, state: "starting" };
      }
      if (url.startsWith("/api/conversations")) return { conversations: [] };
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");
const { resetSessionModeCache } = await import("../lib/sessionMode");

/** 一条还没发过消息的空对话（`isNewChat` 认的那一种）。 */
const blank = (mode?: string) => ({ id: "s1", cwd: "/w", title: "", messages: 0, archived: false, live: true, mode });

function seed(conv: ReturnType<typeof blank>) {
  calls.length = 0;
  serverMode = conv.mode ?? "standard";
  ignoreMinimal = false;
  useAppStore.setState({
    activeId: "s1",
    conversations: [conv] as never,
    sessions: [{ id: "s1", cwd: "/w", mode: conv.mode, state: "ready" }] as never,
    items: {},
    perms: {},
    conns: {},
    states: {},
    usage: {},
    newChatMode: null,
    error: null,
    connect: vi.fn() as never,
    disconnect: vi.fn() as never,
  } as never);
}

const posts = () => calls.filter((c) => c.url === "/api/session" && c.init?.method === "POST");
const deletes = () => calls.filter((c) => c.url.startsWith("/api/session?id="));

describe("新对话页换档：点选那一刻就落到进程上", () => {
  beforeEach(() => {
    localStorage.clear();
    resetSessionModeCache();
  });

  it("空对话按标准起着，选极简：按**同一 id** 重开成极简", async () => {
    seed(blank("standard"));

    useAppStore.getState().setNewChatMode("minimal");
    await vi.waitFor(() => expect(posts().length).toBe(1));

    // 同一 id：换 id 会把草稿（按 id 存）弄丢，还会在侧栏多一条「新对话」。
    expect(JSON.parse(String(posts()[0].init?.body))).toEqual({ cwd: "/w", resume: "s1", mode: "minimal" });
    expect(deletes().length).toBe(1);
    expect(useAppStore.getState().newChatMode).toBe("minimal");
  });

  it("已经是极简：不重开（白杀一次进程）", async () => {
    seed(blank("minimal"));

    useAppStore.getState().setNewChatMode("minimal");
    await Promise.resolve();

    expect(posts()).toHaveLength(0);
  });

  it("已经有内容的对话：不重开，模式早就定死", async () => {
    seed({ ...blank("standard"), messages: 3, title: "旧对话" });

    useAppStore.getState().setNewChatMode("minimal");
    await Promise.resolve();

    expect(posts()).toHaveLength(0);
  });

  it("还没有空壳（activeId 为空）：什么都不做，等 createSession 按这一档新建", async () => {
    seed(blank("standard"));
    useAppStore.setState({ activeId: null } as never);

    useAppStore.getState().setNewChatMode("minimal");
    await Promise.resolve();

    expect(posts()).toHaveLength(0);
  });

  // 进程起不来极简（老版本不认识 `--bare`、或记录里的模式压过请求里那份）：
  // 界面继续写着「极简」就是骗人——必须说出来，不能静默降级。
  // **只说观察到的事实**，不猜是哪条路径：前端分辨不出来，猜错原因比不说更糟。
  it("进程没起来极简：报出事实，不静默降级", async () => {
    seed(blank("standard"));
    ignoreMinimal = true;

    useAppStore.getState().setNewChatMode("minimal");
    await vi.waitFor(() => expect(useAppStore.getState().error).toContain("未能切换到极简模式"));
  });

  // `restartSession` 按 id 去重：快速点「极简 → 标准」时第二次拿到的是第一次那份
  // 在途任务，起来的是极简进程而界面写着标准——正是这次要修的那个不一致。
  it("快速点两档：最终收敛到最后一档", async () => {
    seed(blank("standard"));

    useAppStore.getState().setNewChatMode("minimal");
    useAppStore.getState().setNewChatMode("standard");
    await vi.waitFor(() => expect(useAppStore.getState().sessions[0]?.mode).toBe("standard"), { timeout: 3000 });
    // 收敛结束后不该再有任何在途重开（不然还会把进程翻回极简）。
    await new Promise((r) => setTimeout(r, 50));

    expect(useAppStore.getState().newChatMode).toBe("standard");
    // 最后一档是「标准」：起出来的进程必须真的是标准。
    const last = posts().at(-1);
    expect(JSON.parse(String(last?.init?.body)).mode).toBe("standard");
  });
});
