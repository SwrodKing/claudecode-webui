// 侧栏会话菜单里「会改状态」的两个动作：归档（回新对话页）与分叉（复制上下文）。
import { beforeEach, describe, expect, it, vi } from "vitest";

/** 记录 apiFetch 的调用；归档只关心 PATCH 是否发出。 */
const calls: Array<{ url: string; init?: RequestInit }> = [];
/** fork 的假回包；测试改它来覆盖「后端没给 id」这条路径。 */
let forkReply: { ok: boolean; id?: string } = { ok: true, id: "c-fork" };
/** 归档 PATCH 的闸门：不 resolve 就等于「请求还在路上」，用来断言乐观更新。 */
let patchGate: Promise<void> | null = null;
/** 归档 PATCH 失败的开关。 */
let patchFails = false;
/** 模拟后端 409：`activity` 是它看到的活动清单（不带 force 时才会走到这条）。 */
let patchBlocked: Array<{ kind: string; count?: number }> | null = null;
/** 确认框的回答；归档运行中的对话前会问一次。 */
let confirmAnswer = true;

vi.mock("../components/common/SystemDialogs", () => ({
  askConfirm: vi.fn(async () => confirmAnswer),
  askPrompt: vi.fn(),
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "/api/conversations/fork") return forkReply;
      if (url === "/api/conversations" && init?.method === "PATCH") {
        if (patchGate) await patchGate;
        if (patchFails) throw new Error("归档失败：后端不可达");
        const body = init.body ? (JSON.parse(String(init.body)) as { force?: boolean }) : {};
        if (patchBlocked && !body.force) {
          // 形状与 apiFetch 抛的一致：`status` 在外层、`code`/`activity` 在 body 里。
          // store 按形状判（不 `instanceof`），所以这里不必造一个真的 ApiError。
          throw Object.assign(new Error("这条对话还有正在进行的工作，归档会先停掉它们"), {
            status: 409,
            body: { code: "conversation/active", activity: patchBlocked },
          });
        }
      }
      return { ok: true };
    }),
  };
});

const { useAppStore } = await import("./useAppStore");
const { askConfirm } = await import("../components/common/SystemDialogs");

function seed() {
  calls.length = 0;
  forkReply = { ok: true, id: "c-fork" };
  patchGate = null;
  patchFails = false;
  patchBlocked = null;
  confirmAnswer = true;
  localStorage.clear();
  useAppStore.setState({
    activeId: "c1",
    currentWorkspace: "/w",
    workspaces: [{ path: "/w", name: "w", last_used: "", exists: true }],
    conversations: [
      { id: "c1", cwd: "/w", title: "第一个对话", messages: 2, archived: false, live: false },
      { id: "c2", cwd: "/w", title: "第二个对话", messages: 1, archived: false, live: false },
    ],
    items: {},
    // 会话级状态也要复位：上一个用例留下的 `states: {c1:"busy"}` 会让归档走
    // 「本机先问」那条路，409 兜底那条路径就再也测不到了。
    states: {},
    perms: {},
    liveTasks: {},
    queued: {},
    error: null,
    // 真去 openConversation 会建 WS：测试里换成假的，断言它没被调用。
    openConversation: vi.fn(async () => true),
    refreshConversations: vi.fn(async () => {}),
    disconnect: vi.fn(),
  } as never);
}

describe("归档对话", () => {
  beforeEach(() => seed());

  // 参照 DSH：归档掉当前对话就回「新对话」页 —— 那个「下一条」只是按最近活跃猜的，
  // 用户归档完想停下来时却被拉进另一个对话、又起一个 claude 进程。
  it("归档当前对话后回到新对话页，不自动打开下一条", async () => {
    const ok = await useAppStore.getState().archiveConversation("c1", true);

    expect(ok).toBe(true);
    expect(useAppStore.getState().activeId).toBeNull();
    expect(useAppStore.getState().openConversation).not.toHaveBeenCalled();
    expect(useAppStore.getState().disconnect).toHaveBeenCalledWith("c1");
    // 刷新页面后也不能又回到刚被归档的那条。
    expect(localStorage.getItem("ccweb2-active-session")).toBeNull();
    expect(JSON.parse(String(calls.find((c) => c.url === "/api/conversations")?.init?.body))).toEqual({
      id: "c1",
      archived: true,
    });
  });

  // 归档后面挂着一次整份列表重建（会把 ~/.claude/projects 下每份转录重扫一遍，
  // NAS 上可到秒级）。等它等于让一次勾选卡住一屏，所以先就地改这一行。
  it("点下去那一行立刻变成已归档，不等请求回包", async () => {
    let release = () => {};
    patchGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const p = useAppStore.getState().archiveConversation("c2", true);

    const row = useAppStore.getState().conversations.find((c) => c.id === "c2");
    expect(row?.archived).toBe(true);
    // 当前对话不是 c2：界面不该跳走。
    expect(useAppStore.getState().activeId).toBe("c1");

    release();
    await expect(p).resolves.toBe(true);
    expect(useAppStore.getState().conversations.find((c) => c.id === "c2")?.archived).toBe(true);
  });

  it("归档失败时把这一行改回来，并回到原来那条对话", async () => {
    patchFails = true;
    const ok = await useAppStore.getState().archiveConversation("c1", true);

    expect(ok).toBe(false);
    const s = useAppStore.getState();
    expect(s.conversations.find((c) => c.id === "c1")?.archived).toBe(false);
    expect(s.activeId).toBe("c1");
    expect(s.error).toContain("归档失败");
  });

  it("归档别的对话不动当前对话", async () => {
    await useAppStore.getState().archiveConversation("c1", true);
    expect(useAppStore.getState().activeId).toBeNull();

    useAppStore.setState({ activeId: "c2" });
    await useAppStore.getState().archiveConversation("c1", false);
    expect(useAppStore.getState().activeId).toBe("c2");
  });

  // 归档一条还有活在跑的对话 = 杀进程、这一轮作废且不会自动继续。所以要么先问、
  // 要么带 force 才发——不能像以前那样点一下就走（对齐 DSH 的 archive confirm）。
  it("本机已知它在忙时先问一句，取消就什么都不发", async () => {
    confirmAnswer = false;
    useAppStore.setState({ states: { c1: "busy" } } as never);

    const ok = await useAppStore.getState().archiveConversation("c1", true);

    expect(ok).toBe(false);
    const opts = vi.mocked(askConfirm).mock.calls[0][0];
    expect(opts.danger).toBe(true);
    expect(String(opts.message)).toContain("不会自动继续");
    // 取消之后一个 PATCH 都不该发，那一行也不该变。
    expect(calls.filter((c) => c.init?.method === "PATCH")).toHaveLength(0);
    expect(useAppStore.getState().conversations.find((c) => c.id === "c1")?.archived).toBe(false);
    expect(useAppStore.getState().activeId).toBe("c1");
  });

  it("确认之后带 force 重发", async () => {
    useAppStore.setState({ states: { c1: "busy" } } as never);

    const ok = await useAppStore.getState().archiveConversation("c1", true);

    expect(ok).toBe(true);
    const patch = calls.filter((c) => c.init?.method === "PATCH").at(-1);
    expect(JSON.parse(String(patch?.init?.body))).toEqual({ id: "c1", archived: true, force: true });
    expect(useAppStore.getState().conversations.find((c) => c.id === "c1")?.archived).toBe(true);
  });

  // 后端 409 是兜底：本机判不出来（那一轮挂在别的设备上）时照样要问，
  // 而不是把那条 409 当成「归档失败」报红字。
  it("本机判不出来时由后端 409 兜底：问一句，确认后带 force 重发", async () => {
    patchBlocked = [{ kind: "turn" }, { kind: "subagent", count: 2 }];

    const ok = await useAppStore.getState().archiveConversation("c1", true);

    expect(ok).toBe(true);
    const opts = vi.mocked(askConfirm).mock.calls[0][0];
    expect(String(opts.message)).toContain("2 个运行中的子智能体");
    expect(JSON.parse(String(calls.filter((c) => c.init?.method === "PATCH").at(-1)?.init?.body))).toEqual({
      id: "c1",
      archived: true,
      force: true,
    });
    expect(useAppStore.getState().error).toBeNull();
  });

  // 取消之后那一行必须回到原状，而且别把用户留在「新对话」页上：
  // 他刚拒绝了一次操作，对话还在原处等着。
  it("409 之后用户取消：回滚这一行并回到原来那条对话", async () => {
    patchBlocked = [{ kind: "turn" }];
    confirmAnswer = false;

    const ok = await useAppStore.getState().archiveConversation("c1", true);

    expect(ok).toBe(false);
    const s = useAppStore.getState();
    expect(s.conversations.find((c) => c.id === "c1")?.archived).toBe(false);
    expect(s.activeId).toBe("c1");
  });

  // 队列里那几条再也不会被发出去（进程都没了，没有「本轮正常结束的 result」）。
  // 留着的话取消归档重开时会看见一屏从没发出去的旧消息。
  it("归档时丢掉这条对话的待发送队列，并说一声", async () => {
    useAppStore.setState({
      queued: { c1: [{ id: "q1", text: "还没发", attachments: [], label: "附件：", ts: 1 }] },
      showToast: vi.fn(),
    } as never);

    await useAppStore.getState().archiveConversation("c1", true);

    expect(useAppStore.getState().queued.c1).toEqual([]);
    expect(useAppStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining("待发送"));
  });

  // 取消归档是「把这一行放回来」，没有任何工作会被打断，不该弹确认。
  it("取消归档不问、不丢队列", async () => {
    useAppStore.setState({
      states: { c1: "busy" },
      queued: { c1: [{ id: "q1", text: "还没发", attachments: [], label: "附件：", ts: 1 }] },
    } as never);

    await useAppStore.getState().archiveConversation("c1", false);

    expect(askConfirm).not.toHaveBeenCalled();
    expect(useAppStore.getState().queued.c1).toHaveLength(1);
  });
});

describe("分叉会话", () => {
  beforeEach(() => seed());

  // 新 id 由后端生成：前端拿到就打开，标题的编号后缀由调用方给（规则见 lib/forkTitle）。
  it("POST /api/conversations/fork 后打开新对话", async () => {
    const ok = await useAppStore.getState().forkConversation("c1", "第一个对话（1）");

    expect(ok).toBe(true);
    const call = calls.find((c) => c.url === "/api/conversations/fork");
    expect(call?.init?.method).toBe("POST");
    expect(JSON.parse(String(call?.init?.body))).toEqual({ id: "c1", title: "第一个对话（1）" });
    expect(useAppStore.getState().openConversation).toHaveBeenCalledWith("c-fork");
    expect(useAppStore.getState().refreshConversations).toHaveBeenCalled();
  });

  // 没有新 id 等于分叉没成：不能返回 true 让界面以为开了一条新对话。
  it("后端没返回 id 时算失败并写错误", async () => {
    forkReply = { ok: true };
    const ok = await useAppStore.getState().forkConversation("c1");

    expect(ok).toBe(false);
    expect(useAppStore.getState().openConversation).not.toHaveBeenCalled();
    expect(useAppStore.getState().error).toBeTruthy();
  });

  // 打开新对话失败（cwd 未授权 / 会话起不来）时，fork 的返回值要跟着失败，
  // openConversation 已经写过具体原因，这里只透传。
  it("新对话打不开时返回 false", async () => {
    useAppStore.setState({ openConversation: vi.fn(async () => false) });

    const ok = await useAppStore.getState().forkConversation("c1", "第一个对话（1）");

    expect(ok).toBe(false);
  });
});

describe("从某条回答处分叉", () => {
  beforeEach(() => seed());

  // atSeq 是转录行号：后端按「复制前 N 行」截断，所以要原样带过去。
  it("带上 at_seq 发给后端", async () => {
    const ok = await useAppStore.getState().forkConversation("c1", "第一个对话（1）", 7);

    expect(ok).toBe(true);
    const call = calls.find((c) => c.url === "/api/conversations/fork");
    expect(JSON.parse(String(call?.init?.body))).toEqual({ id: "c1", title: "第一个对话（1）", at_seq: 7 });
  });

  // 整份分叉时不带 at_seq：老后端不认识这个字段也能照常工作。
  it("不带 atSeq 时请求体里没有 at_seq", async () => {
    await useAppStore.getState().forkConversation("c1", "第一个对话（1）");

    const call = calls.find((c) => c.url === "/api/conversations/fork");
    expect(JSON.parse(String(call?.init?.body))).toEqual({ id: "c1", title: "第一个对话（1）" });
  });

  // 0 与「没给」等价（都是复制整份），不要写出 at_seq: 0 那种含混的请求。
  it("atSeq 为 0 时也不带 at_seq", async () => {
    await useAppStore.getState().forkConversation("c1", "第一个对话（1）", 0);

    const call = calls.find((c) => c.url === "/api/conversations/fork");
    expect(JSON.parse(String(call?.init?.body))).toEqual({ id: "c1", title: "第一个对话（1）" });
  });
});
