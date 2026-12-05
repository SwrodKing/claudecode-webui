import { beforeEach, describe, expect, it, vi } from "vitest";

// **进程只在发消息时起**（对齐「打开历史 = 看，不是跑」）。
//
// 踩过的形态：打开一条历史对话 → `POST /api/session {resume}` → spawn 一个约 176MB
// 的常驻进程；切十次对话就是十个，全占着常驻槽位，而用户只是想翻一眼旧对话。
// 现在 `openConversation` 只回放转录，`sendPrompt` 里才 `startSession`。
const conv = { id: "c1", cwd: "/w", title: "旧对话", messages: 2 };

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

const h = vi.hoisted(() => ({
  calls: [] as string[],
  sessionBodies: [] as Array<Record<string, unknown>>,
  /** 非 null 时转录请求停在它上面，用来制造「回放中发消息」的竞态窗口。 */
  transcriptGate: null as null | Promise<void>,
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
      h.calls.push(path);
      if (path.startsWith("/api/history/transcript")) {
        if (h.transcriptGate) await h.transcriptGate;
        return transcript;
      }
      if (path.startsWith("/api/conversations")) return { conversations: [conv] };
      if (path.startsWith("/api/sessions")) return { sessions: [] };
      if (path === "/api/session" && init?.method === "POST") {
        h.sessionBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return { id: "c1", cwd: "/w", state: "idle" };
      }
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");

function seed() {
  h.calls.length = 0;
  h.sessionBodies.length = 0;
  h.transcriptGate = null;
  useAppStore.setState({
    activeId: null,
    conversations: [conv] as never,
    workspaces: [],
    sessions: [],
    items: {},
    blocked: {},
    error: null,
    starting: false,
    connect: (() => undefined) as never,
    disconnect: (() => undefined) as never,
  } as never);
}

describe("进程只在发消息时起", () => {
  beforeEach(seed);

  it("打开一条已停止的对话：只回放历史，不发 POST /api/session", async () => {
    const ok = await useAppStore.getState().openConversation("c1");

    expect(ok).toBe(true);
    expect(h.calls).not.toContain("/api/session");
    expect((useAppStore.getState().items.c1 ?? []).length).toBe(2);
  });

  // `starting` 的语义是「claude 进程在起」，界面据此写「正在启动 Claude…」（并禁用
  // 输入框与「新对话」）。打开一条已停止的对话**不 spawn**，所以它一个字节都不该动：
  // 挂了的话进入一条旧对话会先闪一句「正在启动 Claude…」，而进程压根没起来
  // （用户截图报的就是这个）。
  it("打开一条已停止的对话不点亮 starting", async () => {
    const opening = useAppStore.getState().openConversation("c1");
    // 回放还在途：此刻 starting 必须是 false，回放中那一档由 replayingHistory 表达。
    expect(useAppStore.getState().starting).toBe(false);
    expect(useAppStore.getState().replayingHistory.c1).toBe(true);
    await opening;
    expect(useAppStore.getState().starting).toBe(false);
  });

  // 别处的 `starting` 不能被这次打开的回放收尾误关：它只由真正起进程的那次管。
  it("回放收尾不会把别处正在起的 starting 关掉", async () => {
    useAppStore.setState({ starting: true } as never);
    await useAppStore.getState().openConversation("c1");
    expect(useAppStore.getState().starting).toBe(true);
  });

  it("发送时才起进程：POST /api/session 带 resume 与这条对话的 cwd", async () => {
    const connect = vi.fn();
    useAppStore.setState({ connect: connect as never });
    await useAppStore.getState().openConversation("c1");
    expect(h.calls).not.toContain("/api/session");

    // 这里不真开 WS：发送会在握手处失败（`waitForOpen`），但 `POST /api/session`
    // 已经发出去了——那正是本用例要断言的事。
    const sent = await useAppStore.getState().sendPrompt("接着聊");

    expect(sent).toBe(false);
    expect(h.sessionBodies).toHaveLength(1);
    expect(h.sessionBodies[0]).toMatchObject({ cwd: "/w", resume: "c1" });
    expect(connect).toHaveBeenCalledWith("c1");
  });

  it("进程已经在跑时发送不重复 spawn", async () => {
    const connect = vi.fn();
    useAppStore.setState({
      activeId: "c1",
      sessions: [{ id: "c1", cwd: "/w", state: "ready" }] as never,
      connect: connect as never,
    } as never);

    await useAppStore.getState().sendPrompt("接着聊");

    expect(h.sessionBodies).toHaveLength(0);
  });

  // **竞态**：点开一条对话、趁转录还在读就发消息。
  //
  // `openConversation` 与 `startSession` 各有一张「同一条对话正在…」的表。混用一张的话，
  // `startSession` 会命中那条「历史正在读」的 promise 并拿到 true——但进程一个都没起，
  // 消息静默不发（随后 `waitForOpen` 超时报「连接尚未就绪」）。NAS 上转录读取要几百
  // 毫秒，这个窗口很容易撞上。
  it("转录还在回放时发消息，照样会起进程", async () => {
    // 让转录停在半路。
    let releaseTranscript!: () => void;
    h.transcriptGate = new Promise<void>((resolve) => {
      releaseTranscript = resolve;
    });

    const opening = useAppStore.getState().openConversation("c1");
    // 转录请求已经发出去、还挂在闸门上。
    await vi.waitFor(() => {
      expect(h.calls.some((p) => p.startsWith("/api/history/transcript"))).toBe(true);
    });

    // 转录还没回来就发送。
    const sending = useAppStore.getState().sendPrompt("趁着还在读就发");
    releaseTranscript();
    await opening;
    await sending;

    // 进程必须真的被拉起来（而不是拿「历史读完了」当成「进程起好了」）。
    expect(h.sessionBodies).toHaveLength(1);
    expect(h.sessionBodies[0]).toMatchObject({ cwd: "/w", resume: "c1" });
  });
});
