import { beforeEach, describe, expect, it, vi } from "vitest";

// 「新对话页」上发首条消息 = 新建一条对话，不能去捡工作区里已有的旧对话。
//
// 踩过：归档当前对话之后 `activeId` 被置空、界面摆出新对话页，此时输入的第一句话
// 走的是 `ensureSession()`——而它的第一步是「打开该目录最近一条对话」。于是消息被
// 静默投进工作区里最近的那条旧对话（而且那条被顶到列表最前），用户以为在开新对话。
const oldConv = { id: "old-1", cwd: "/w", title: "旧对话", messages: 4, archived: false };

const h = vi.hoisted(() => ({
  calls: [] as string[],
  sessionBodies: [] as Array<Record<string, unknown>>,
  list: [] as unknown[],
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
      h.calls.push(path);
      if (path.startsWith("/api/conversations")) return { conversations: h.list };
      if (path.startsWith("/api/sessions")) return { sessions: [] };
      if (path === "/api/session" && init?.method === "POST") {
        h.sessionBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return { id: "new-1", cwd: "/w", state: "idle" };
      }
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");

describe("新对话页上发首条消息", () => {
  beforeEach(() => {
    h.calls.length = 0;
    h.sessionBodies.length = 0;
    h.list = [oldConv];
    useAppStore.setState({
      activeId: null,
      conversations: [oldConv] as never,
      workspaces: [{ path: "/w", name: "w", last_used: "", exists: true }],
      currentWorkspace: "/w",
      sessions: [],
      items: {},
      error: null,
      starting: false,
      newChatMode: null,
      // 不真的开 WS：这里只关心「目标是哪条对话」。
      connect: (() => undefined) as never,
      // 建好之后这条路径要按新 id 接连接；拿到 false 就直接收场（消息不进旧对话）。
      openConversation: vi.fn(async () => false) as never,
    } as never);
  });

  it("新建一条，而不是打开工作区里最近那条旧对话", async () => {
    await useAppStore.getState().sendPrompt("新的一句话");

    // 只发了一次 `POST /api/session`，而且**不带 resume**（带 resume 就是「打开旧对话」）。
    expect(h.sessionBodies).toHaveLength(1);
    expect(h.sessionBodies[0]).toMatchObject({ cwd: "/w" });
    expect(h.sessionBodies.map((b) => b.resume)).not.toContain("old-1");
    expect(useAppStore.getState().activeId).toBe("new-1");
  });
});
