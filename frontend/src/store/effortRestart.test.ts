import { beforeEach, describe, expect, it, vi } from "vitest";

/** 记录 apiFetch 的调用，按 URL 给不同响应。 */
const calls: Array<{ url: string; init?: RequestInit }> = [];
/** 让某一次 POST /api/session 失败（测试「起不来」的收尾）。 */
let sessionPostFails = false;
/** 让 DELETE /api/session 回 404（进程已被空闲回收 / 别的设备关掉）。 */
let sessionDeleteFails = false;
/** `/api/sessions` 的返回；用例可以换成自己那一套（模型 / 档位不同的会话）。 */
let sessionsPayload: unknown[] = [
  { id: "s1", cwd: "/w", provider: "gw", model: "m1", effort: "high", state: "ready" },
];
/**
 * `PUT /api/settings` 的回包。
 *
 * 真实后端回的是**整份**设置（`saveSettings` 拿它直接替换 store 里的 settings），
 * 回 `{}` 会让 store 里的模型目录整个消失——需要按模型元数据判断的用例就查不到东西了。
 */
let settingsPayload: Record<string, unknown> = {
  providers: [],
  selected: { provider: "gw", model: "m1", effort: "low" },
};

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "/api/settings") {
        if (init?.method === "PUT") {
          const patch = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
          settingsPayload = { ...settingsPayload, ...patch };
          return settingsPayload;
        }
        return settingsPayload;
      }
      if (url === "/api/sessions") {
        return { sessions: sessionsPayload };
      }
      if (url.startsWith("/api/session?id=") && sessionDeleteFails) {
        throw new Error("manager: 会话 s1 不存在");
      }
      if (url === "/api/session" && init?.method === "POST") {
        if (sessionPostFails) throw new Error("manager: 会话池已满");
        return { id: "s1", cwd: "/w", provider: "gw", model: "m1", effort: "low", state: "starting" };
      }
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");

function seed(state: string) {
  calls.length = 0;
  useAppStore.setState({
    activeId: "s1",
    conversations: [{ id: "s1", cwd: "/w", title: "对话", messages: 2 }] as never,
    sessions: [{ id: "s1", cwd: "/w", provider: "gw", model: "m1", effort: "high", state }] as never,
    states: { s1: state },
    items: {},
    subagentItems: {},
    perms: {},
    inits: {},
    conns: {},
    usage: {},
    doneIds: {},
    settings: { providers: [], selected: { provider: "gw", model: "m1", effort: "high" } } as never,
    error: null,
    // 重开会话会真的建 WS：测试里换掉收发两条腿。
    connect: vi.fn(),
    disconnect: vi.fn(),
  } as never);
}

describe("切推理等级后让它生效", () => {
  beforeEach(() => seed("ready"));

  it("空闲会话按同一 id 关掉再 --resume 拉起，上下文不丢", async () => {
    await useAppStore.getState().selectModel("gw", "m1", "low");

    const del = calls.find((c) => c.url.startsWith("/api/session?id="));
    expect(del?.init?.method).toBe("DELETE");
    const resume = calls.find((c) => c.url === "/api/session" && c.init?.method === "POST");
    expect(JSON.parse(String(resume?.init?.body))).toEqual({ cwd: "/w", resume: "s1" });
    expect(useAppStore.getState().connect).toHaveBeenCalledWith("s1");
  });

  // 进行中也立刻重开：延迟到「这一轮结束」会把档位变成逐会话的待办状态，
  // 而档位是全局设置——别的对话也会跟着挂上「将在重开会话后生效」（截图复现过）。
  // 打断这一轮由 ChatPane 在调用前二次确认。
  it("进行中也立刻按同一 id 重开，不等 result", async () => {
    seed("busy");
    await useAppStore.getState().selectModel("gw", "m1", "low");
    expect(calls.some((c) => c.url.startsWith("/api/session?id="))).toBe(true);
    const resume = calls.find((c) => c.url === "/api/session" && c.init?.method === "POST");
    expect(JSON.parse(String(resume?.init?.body))).toEqual({ cwd: "/w", resume: "s1" });
  });

  it("还没发过消息的对话也按同一 id 重起，不新建对话", async () => {
    seed("ready");
    useAppStore.setState({
      conversations: [{ id: "s1", cwd: "/w", title: "", messages: 0 }] as never,
      items: {},
    } as never);

    await useAppStore.getState().selectModel("gw", "m1", "low");

    // 没有转录时后端会用 StartFresh 按同一个 UUID 新建（根 AGENTS 4.4），
    // 所以前端照样发 resume：**不换 id**，否则每切一次就多一条「新对话」。
    const created = calls.filter((c) => c.url === "/api/session" && c.init?.method === "POST");
    expect(created.length).toBe(1);
    expect(JSON.parse(String(created[0].init?.body))).toEqual({ cwd: "/w", resume: "s1" });
  });

  it("档位没变就不重开（换模型时尤其不能白杀一次进程）", async () => {
    await useAppStore.getState().selectModel("gw", "m1", "high");
    expect(calls.some((c) => c.url.startsWith("/api/session?id="))).toBe(false);
  });
});

describe("换模型时的容量重启", () => {
  beforeEach(() => seed("ready"));

  /** 两个模型声明了不同的上下文窗口（同一提供商）。 */
  function seedCapacities() {
    sessionsPayload = [{ id: "s1", cwd: "/w", provider: "gw", model: "small", effort: "", state: "ready" }];
    const providers = [
      {
        id: "gw",
        name: "网关",
        models: ["small", "big"],
        model_meta: {
          small: { context_window: 200_000, supports_image: false, reasoning_efforts: [] },
          big: { context_window: 1_000_000, supports_image: false, reasoning_efforts: [] },
        },
      },
    ];
    settingsPayload = { providers, selected: { provider: "gw", model: "small", effort: "" } };
    useAppStore.setState({
      settings: settingsPayload as never,
      sessions: [{ id: "s1", cwd: "/w", provider: "gw", model: "small", effort: "", state: "ready" }],
    } as never);
  }

  // 上下文窗口 / 最大输出是 `CLAUDE_CODE_MAX_*_TOKENS` 两个进程环境变量，
  // `set_model` 热切换改不到它们：不重启的话 CLI 会一直按旧模型的窗口压缩，
  // `modelUsage.contextWindow` 也照旧报旧值（界面上的分母是老的）。
  it("容量变了要按同一 id 重开，不只是热切换", async () => {
    seedCapacities();

    await useAppStore.getState().selectModel("gw", "big", "");

    expect(calls.some((c) => c.url.startsWith("/api/session?id="))).toBe(true);
    const resume = calls.find((c) => c.url === "/api/session" && c.init?.method === "POST");
    expect(JSON.parse(String(resume?.init?.body))).toEqual({ cwd: "/w", resume: "s1" });
  });

  it("容量一样就只热切换，不白杀一次进程", async () => {
    seedCapacities();

    await useAppStore.getState().selectModel("gw", "small", "");

    expect(calls.some((c) => c.url.startsWith("/api/session?id="))).toBe(false);
  });

  // 新对话页的空壳也可能已经起了进程（新建后还没发消息）：那时换到容量不同的模型
  // 同样是热切换只换模型名，窗口仍是旧的。这条分支以前漏了容量判定。
  it("空壳已经起了进程时也要判容量", async () => {
    seedCapacities();
    useAppStore.setState({
      conversations: [{ id: "s1", cwd: "/w", title: "", messages: 0 }] as never,
      items: {},
    } as never);

    await useAppStore.getState().selectModel("gw", "big", "");

    expect(calls.some((c) => c.url.startsWith("/api/session?id="))).toBe(true);
  });
});

describe("模型选择的作用范围", () => {
  beforeEach(() => seed("ready"));

  // 已有对话换模型：落进**它自己**的记录（重开按这份起），同时把「新建对话的
  // 默认值」更新成这一份。别的已有对话不受影响——它们各自有记录，不会跟着换。
  it("已有对话落自己的记录，并把新建默认值更新成这一份", async () => {
    await useAppStore.getState().selectModel("gw", "m1", "high");

    const patch = calls.find((c) => c.url === "/api/conversations");
    expect(patch?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(patch?.init?.body))).toEqual({ id: "s1", provider: "gw", model: "m1", effort: "high" });
    const put = calls.find((c) => c.url === "/api/settings" && c.init?.method === "PUT");
    expect(JSON.parse(String(put?.init?.body))).toEqual({ selected: { provider: "gw", model: "m1", effort: "high" } });
  });

  it("已有对话跨提供商：先落记录，再按同一 id 重开", async () => {
    await useAppStore.getState().selectModel("other", "m2", "");

    const patch = calls.find((c) => c.url === "/api/conversations");
    expect(JSON.parse(String(patch?.init?.body))).toEqual({ id: "s1", provider: "other", model: "m2", effort: "" });
    const created = calls.filter((c) => c.url === "/api/session" && c.init?.method === "POST");
    expect(created.length).toBe(1);
    expect(JSON.parse(String(created[0].init?.body))).toEqual({ cwd: "/w", resume: "s1" });
  });

  it("新对话页选模型 = 改新建对话的默认值（写全局设置），不写某条记录", async () => {
    seed("ready");
    useAppStore.setState({
      conversations: [{ id: "s1", cwd: "/w", title: "", messages: 0 }] as never,
      items: {},
    } as never);

    await useAppStore.getState().selectModel("gw", "m1", "low");

    const put = calls.find((c) => c.url === "/api/settings" && c.init?.method === "PUT");
    expect(JSON.parse(String(put?.init?.body))).toEqual({ selected: { provider: "gw", model: "m1", effort: "low" } });
    expect(calls.some((c) => c.url === "/api/conversations" && c.init?.method === "PATCH")).toBe(false);
  });
});

describe("跨提供商切换模型", () => {
  beforeEach(() => seed("ready"));

  // 地址与密钥在进程启动时固定，只能重启进程；但必须按**同一个对话 id** 重开，
  // 不能像以前那样 close + create —— 那会把上下文留在旧对话里，还会多出一条「新对话」。
  it("按同一 id 关掉再 --resume，不新建对话", async () => {
    await useAppStore.getState().selectModel("other", "m2", "");

    const del = calls.find((c) => c.url.startsWith("/api/session?id="));
    expect(del?.init?.method).toBe("DELETE");
    const created = calls.filter((c) => c.url === "/api/session" && c.init?.method === "POST");
    expect(created.length).toBe(1);
    expect(JSON.parse(String(created[0].init?.body))).toEqual({ cwd: "/w", resume: "s1" });
  });

  it("进行中切换也走同一 id 重启（中断这一轮，确认由界面负责）", async () => {
    seed("busy");
    await useAppStore.getState().selectModel("other", "m2", "");

    const created = calls.filter((c) => c.url === "/api/session" && c.init?.method === "POST");
    expect(created.length).toBe(1);
    expect(JSON.parse(String(created[0].init?.body))).toEqual({ cwd: "/w", resume: "s1" });
    expect(useAppStore.getState().error).toBeNull();
  });

  // 连点两次模型菜单 / 切档位与切提供商撞在一起：只该有一次 DELETE + POST，
  // 否则后一次会把前一次刚拉起来的进程再关掉。
  it("同一 id 同时重开只跑一份", async () => {
    const [a, b] = await Promise.all([
      useAppStore.getState().restartSession("s1"),
      useAppStore.getState().restartSession("s1"),
    ]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(calls.filter((c) => c.url.startsWith("/api/session?id=")).length).toBe(1);
    expect(calls.filter((c) => c.url === "/api/session" && c.init?.method === "POST").length).toBe(1);
  });

  // 进程已经被空闲回收 / 别的设备关掉时 DELETE 会 404：那不算失败，照样要把它拉起来。
  it("DELETE 失败不影响重开", async () => {
    sessionDeleteFails = true;
    try {
      const ok = await useAppStore.getState().restartSession("s1");
      expect(ok).toBe(true);
      expect(calls.filter((c) => c.url === "/api/session" && c.init?.method === "POST").length).toBe(1);
      expect(useAppStore.getState().error).toBeNull();
    } finally {
      sessionDeleteFails = false;
    }
  });

  // 新进程起不来时必须把界面从「正在启动」放下来：那个状态只由新的 connect 收掉，
  // 而这次根本没连上——不放下来输入框会一直禁用、连接横幅一直转。
  it("重开失败要把状态放回 closed 并给出原因", async () => {
    sessionPostFails = true;
    try {
      const ok = await useAppStore.getState().restartSession("s1");
      expect(ok).toBe(false);
      const s = useAppStore.getState();
      expect(s.states.s1).toBe("closed");
      expect(s.conns.s1?.state).toBe("closed");
      expect(s.error).toContain("会话池已满");
    } finally {
      sessionPostFails = false;
    }
  });
});
