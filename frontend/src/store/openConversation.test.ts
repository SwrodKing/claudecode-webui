import { beforeEach, describe, expect, it, vi } from "vitest";

// 会话起不来（claude 没装 / 版本被删 / 409）时，转录仍然要回放：
// 历史是磁盘上的 jsonl，跟子进程没有关系。曾经 catch 分支直接 return，
// 界面显示「开始新的对话」，看起来像整个对话丢了。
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

const calls: string[] = [];
/** `/api/session` 的失败原因：默认「claude 没装」，用例可以换成 403 目录未授权。 */
let sessionError = "manager: claudebin: 未安装 claude";
/** `true` 时 `/api/session` 成功（用于验「重新打开成功要撤掉 blocked」）。 */
let sessionOk = false;

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      calls.push(path);
      if (path.startsWith("/api/history/transcript")) return transcript;
      if (path.startsWith("/api/session")) {
        if (path === "/api/session" && sessionOk) return { id: "c1", cwd: "/w", state: "idle" };
        throw new Error(sessionError);
      }
      return {};
    }),
  };
});

const { useAppStore } = await import("./useAppStore");

describe("openConversation：会话启动失败", () => {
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
    });
  });

  it("仍然回放转录，并保留失败原因", async () => {
    const ok = await useAppStore.getState().openConversation("c1");

    expect(ok).toBe(false);
    const s = useAppStore.getState();
    const items = s.items.c1 ?? [];
    expect(items.map((i) => i.kind)).toEqual(["user", "assistant"]);
    expect(items[1]).toMatchObject({ kind: "assistant", text: "旧回答" });
    expect(s.error).toContain("未安装 claude");
    expect(calls.some((p) => p.startsWith("/api/history/transcript"))).toBe(true);
  });

  // 目录未授权（`gateway.ensureCwdAuthorized` 的 403）不是「断线」：进程根本没起来，
  // 所以没有连接、也没有红条。这条结论必须摆进 `blocked`，让对话区说清原因并给出
  // 「添加为工作区」的入口——留在全局错误条里的话，输入框会永远写着「正在重连…」。
  it("目录未授权走 blocked 横幅，而不是全局错误条", async () => {
    sessionError = "目录未授权：请先在左侧「工作区」里添加该目录";
    const ok = await useAppStore.getState().openConversation("c1");

    expect(ok).toBe(false);
    const s = useAppStore.getState();
    expect(s.blocked.c1).toMatchObject({ cwd: "/w" });
    expect(s.blocked.c1?.text).toContain("未授权");
    // 原因已经在横幅里说了，错误条不再重复一遍。
    expect(s.error).toBeNull();
    // 历史照旧回放。
    expect((s.items.c1 ?? []).length).toBe(2);
  });

  // 目录加回工作区之后再打开同一条：旧的结论要撤掉，否则横幅会一直挂在那儿。
  //
  // 撤的时机是「这次 open 真的起来了」（`clients.get(id).ready` → 直接走
  // 已连接分支）或「进了 resume 流程之前」。这条用例走的是后者之后成功的那条：
  // 让 `/api/session` 成功，断言 `blocked` 不再残留。
  it("重新打开成功时撤掉 blocked", async () => {
    useAppStore.setState({
      blocked: { c1: { cwd: "/w", text: "旧结论" } },
      // 不真开 WS（测试环境没有后端）。
      connect: (() => undefined) as never,
    });
    sessionOk = true;
    const ok = await useAppStore.getState().openConversation("c1");
    expect(ok).toBe(true);
    expect(useAppStore.getState().blocked.c1).toBeUndefined();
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

  it("在 supersededConversations 里也能打开，不报「不存在」", async () => {
    const ok = await useAppStore.getState().openConversation("c1");
    expect(ok).toBe(true);
    // 断言的那条是「找不到这条对话」——它只会在两份列表都没命中时出现。
    // （列表/会话接口在这个 fixture 里是半 mock 的，别的错误不在本用例范围内。）
    expect(useAppStore.getState().error).not.toContain("不存在");
    expect(useAppStore.getState().activeId).toBe("c1");
    // 转录照常回放：这是「找回」的实质。
    expect((useAppStore.getState().items.c1 ?? []).length).toBe(2);
  });
});
