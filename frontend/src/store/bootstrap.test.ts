// 首屏恢复：只认「上次打开的那条」，**没有回落到当前工作区最近一条**。
//
// 那条回落（`savedConv ?? latestConversation(...)`）会把「记忆里的对话已经不存在 /
// 被归档 / 被删」悄悄变成「站进另一条旧对话」——用户在里面接着说的时候，上下文
// 是别人的。首屏说不清「你上次在哪」就摆草稿态新对话页：那是唯一一个「什么都没替
// 用户猜」的落点，要进旧对话自己点一下就行。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationInfo } from "../transport/types";

const ACTIVE_KEY = "ccweb-active-session";
const DRAFT_KEY = "ccweb-new-chat";

/** 后端那份对话列表，用例按需改。 */
let conversations: ConversationInfo[] = [];
/** 非空时 /api/conversations 以该错误失败。 */
let conversationsError: unknown = null;

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (path === "/api/info") {
        return {
          version: "test",
          base_url: "",
          socket: "",
          claude_bin: "",
          claude_version: "2.1.337",
          claude_installed: true,
          claude_active: "2.1.337",
          projects_root: "/root",
          data_dir: "/data",
          claude_home: "/home",
          settings_file: "/data/settings.json",
          workspaces_file: "/data/workspaces.json",
          current_workspace: "/w",
          auth_required: false,
          frontend: true,
          max_sessions: 8,
          started_at: "2026-01-01T00:00:00Z",
        };
      }
      if (path === "/api/settings") return { locale: "zh" };
      if (path === "/api/workspaces") return { workspaces: [{ path: "/w", name: "w" }], current: "/w", root: "/root" };
      if (path === "/api/sessions") return { sessions: [] };
      if (path === "/api/conversations") {
        if (conversationsError) throw conversationsError;
        return { conversations };
      }
      if (path === "/api/claude/status") return { installed: ["2.1.337"], active: "2.1.337" };
      if (path === "/api/sandbox") return { available: true };
      return {};
    }),
  };
});

const { useAppStore, __resetSyncState } = await import("./useAppStore");

/** 只为不让系统通道真的去连 socket。 */
class FakeWS {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  send() {}
  close() {
    this.readyState = 3;
  }
}

function conv(id: string, over: Partial<ConversationInfo> = {}): ConversationInfo {
  return { id, cwd: "/w", title: id, messages: 2, archived: false, live: false, ...over } as ConversationInfo;
}

let opened: Array<{ id: string }>;
let openConversation: ReturnType<typeof vi.fn>;

function reset(list: ConversationInfo[], saved?: string, draft = false) {
  conversations = list;
  conversationsError = null;
  opened = [];
  localStorage.clear();
  if (saved) localStorage.setItem(ACTIVE_KEY, saved);
  if (draft) localStorage.setItem(DRAFT_KEY, "1");
  __resetSyncState();
  openConversation = vi.fn(async (id: string) => {
    opened.push({ id });
    return true;
  });
  useAppStore.setState({
    activeId: null,
    newChatDraft: false,
    conversations: [],
    workspaces: [],
    currentWorkspace: "",
    sessions: [],
    items: {},
    error: null,
    loading: false,
    openConversation: openConversation as never,
  } as never);
}

const draftOpen = () => useAppStore.getState().newChatDraft && useAppStore.getState().activeId === null;

describe("bootstrap 首屏恢复", () => {
  beforeEach(() => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  });

  it("记忆里的那条还在，打开它", async () => {
    reset([conv("saved"), conv("other")], "saved");

    await useAppStore.getState().bootstrap();

    expect(opened).toEqual([{ id: "saved" }]);
    expect(useAppStore.getState().newChatDraft).toBe(false);
  });

  it("记忆里的那条已被归档：摆新对话页，不去打开别的旧对话", async () => {
    reset([conv("saved", { archived: true }), conv("other")], "saved");

    await useAppStore.getState().bootstrap();

    // 关键断言：`other` 是当前工作区最近一条，但**不许**被自动打开。
    expect(opened).toEqual([]);
    expect(draftOpen()).toBe(true);
  });

  it("记忆里的那条已被删除：摆新对话页", async () => {
    reset([conv("other")], "saved");

    await useAppStore.getState().bootstrap();

    expect(opened).toEqual([]);
    expect(draftOpen()).toBe(true);
  });

  it("没有任何记忆：摆新对话页，而不是打开最近一条", async () => {
    reset([conv("recent"), conv("older")]);

    await useAppStore.getState().bootstrap();

    expect(opened).toEqual([]);
    expect(draftOpen()).toBe(true);
    // 落点要能被刷新记住，否则下一次刷新又回到「什么都没有」。
    expect(localStorage.getItem(DRAFT_KEY)).toBe("1");
  });

  it("「上次停在草稿态新对话页」的标记优先于记忆里的那条", async () => {
    reset([conv("saved")], "saved", true);

    await useAppStore.getState().bootstrap();

    expect(opened).toEqual([]);
    expect(draftOpen()).toBe(true);
  });
});

describe("bootstrap 对话列表失败", () => {
  beforeEach(() => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  });

  // 列表拉取失败不能当成「没有对话」：否则会清掉 ccweb-active-session 并摆成
  // 新对话页，刷新之后也回不到原对话。
  it("保留上次打开记录、不写草稿标记、报出错误", async () => {
    reset([conv("saved")], "saved");
    conversationsError = new Error("网关超时");

    await useAppStore.getState().bootstrap();

    expect(openConversation).not.toHaveBeenCalled();
    expect(localStorage.getItem(ACTIVE_KEY)).toBe("saved");
    expect(localStorage.getItem(DRAFT_KEY)).not.toBe("1");
    expect(useAppStore.getState().error).toContain("网关超时");
  });

  // 首屏列表要写进「服务端曾经列出过」的基线：否则别处删掉当前对话时第一次刷新
  // 判不出 fate，基线更新后永远漏掉。
  it("首屏列表初始化删除检测基线", async () => {
    reset([conv("saved"), conv("other")], "saved");
    await useAppStore.getState().bootstrap();
    useAppStore.setState({ activeId: "saved" });

    conversations = [conv("other")];
    await useAppStore.getState().refreshConversations();

    expect(useAppStore.getState().toast?.text).toContain("在别处被删除");
  });
});
