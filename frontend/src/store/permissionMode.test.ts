import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ url: string; init?: RequestInit }> = [];

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "/api/settings") {
        const patch = init?.body ? JSON.parse(String(init.body)) : {};
        return {
          providers: [],
          selected: { provider: "", model: "" },
          permission_mode: patch.permission_mode ?? "default",
        };
      }
      return {};
    }),
  };
});

const { useAppStore, __putClientForTest } = await import("./useAppStore");

function reset() {
  calls.length = 0;
  useAppStore.setState({
    activeId: null,
    conversations: [],
    sessions: [],
    items: {},
    subagentItems: {},
    perms: {},
    states: {},
    inits: {},
    conns: {},
    usage: {},
    doneIds: {},
    modes: {},
    newChatPermission: null,
    settings: {
      providers: [],
      selected: { provider: "", model: "" },
      permission_mode: "default",
      permission_mode_no_sandbox: "default",
      sandbox_enabled: true,
    } as never,
    error: null,
  } as never);
}

describe("权限模式", () => {
  beforeEach(reset);

  it("CLI 报上来的模式覆盖界面自己记的那份", () => {
    useAppStore.getState().applyEvent("s1", { kind: "session.state", data: { mode: "plan" } } as never);
    expect(useAppStore.getState().modes.s1).toBe("plan");
  });

  it("重连快照用 info.mode，而不是启动时的 init 快照", () => {
    useAppStore.getState().applyEvent("s1", {
      kind: "session.snapshot",
      data: {
        init: { current_permission_mode: "default" },
        info: { state: "ready", mode: "plan" },
        permissions: [],
      },
    } as never);
    // 用户在这次连接之前就把会话切到了 plan：界面必须显示 plan。
    expect(useAppStore.getState().modes.s1).toBe("plan");
  });

  it("新对话页上切档：只记这一次新建，不写设置", async () => {
    // 用户报的正是这个：对话框里的权限一改，设置里的默认值跟着变。
    // 草稿态没有会话 id、没有可落元数据的记录，所以这次选择只作用于**这一次新建**
    // （`newChatPermission`），首条消息落地时带给后端。
    await useAppStore.getState().setPermissionMode("plan");
    expect(useAppStore.getState().newChatPermission).toBe("plan");
    const patch = calls.find((c) => c.url === "/api/settings" && c.init?.method === "PUT");
    expect(patch).toBeUndefined();
    expect(useAppStore.getState().settings?.permission_mode).toBe("default");
  });

  it("已有对话（进程没在跑）上切档：只 PATCH 这条记录，不写设置", async () => {
    useAppStore.setState({
      activeId: "s1",
      conversations: [
        { id: "s1", cwd: "/w", title: "有内容的对话", messages: 3, permission_mode: "workspaceEdit" } as never,
      ],
    });
    await useAppStore.getState().setPermissionMode("readOnly");
    const patch = calls.find((c) => c.url === "/api/conversations" && c.init?.method === "PATCH");
    expect(patch).toBeTruthy();
    expect(JSON.parse(String(patch?.init?.body)).permission_mode).toBe("readOnly");
    // **不碰设置**：那是「新建对话时默认用哪一档」，只有设置页能动它。
    expect(calls.find((c) => c.url === "/api/settings" && c.init?.method === "PUT")).toBeUndefined();
    expect(useAppStore.getState().settings?.permission_mode).toBe("default");
  });
});

describe("遗留空壳（有 id、无进程）的权限档位", () => {
  beforeEach(reset);

  it("切档时同步 modes / 记录，发送时把档位带给 startSession", async () => {
    const shell = { id: "shell-1", cwd: "/w", title: "", messages: 0, archived: false, live: false };
    const sent: unknown[] = [];
    const fakeClient = {
      id: "shell-1",
      ready: true,
      alive: true,
      status: "open",
      send: (frame: unknown) => {
        sent.push(frame);
        return true;
      },
      close: () => undefined,
    };
    const started = vi.fn(async (_id: string, _mode?: string, permission?: string) => {
      expect(permission).toBe("readOnly");
      __putClientForTest("shell-1", fakeClient);
      return true;
    });
    useAppStore.setState({
      activeId: "shell-1",
      conversations: [shell] as never,
      items: {},
      modes: {},
      sessions: [],
      newChatPermission: null,
      startSession: started as never,
      connect: (() => undefined) as never,
    });

    useAppStore.getState().setPermissionMode("readOnly");
    expect(useAppStore.getState().modes["shell-1"]).toBe("readOnly");
    expect(useAppStore.getState().newChatPermission).toBe("readOnly");

    const ok = await useAppStore.getState().sendPrompt("你好");
    expect(ok).toBe(true);
    expect(started).toHaveBeenCalledWith("shell-1", undefined, "readOnly");
    expect(sent.length).toBeGreaterThan(0);
  });
});
