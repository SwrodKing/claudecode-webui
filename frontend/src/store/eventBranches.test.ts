// `applyEvent` 里那几个**没有任何测试覆盖**的分支。
//
// 为什么单独一个文件：这些分支的共同点是「不写消息流」，所以平时的用例（发消息、
// 看气泡）碰不到它们，而它们各自的失效方式都很安静：
//
//   - `session.ready`   零覆盖。它写 `inits`/`modes`/`states`/`conversations` 四处，
//                       是重连后「命令列表 / 权限模式」的唯一来源之一；写错的症状是
//                       重连之后 `/` 菜单空了、权限菜单掉回默认。
//   - `git.changed`     零覆盖（`gitWatch.test` 只测了 `notifyGitChanged` 本身，
//                       没走 `applyEvent`）。空 cwd 那条「不知道是哪个仓库，全都刷新一遍」
//                       是旧后端 / 重连补刷的唯一入口。
//   - `conversations.changed` / `claude.update`  零覆盖。两者都是「收到信号就去拉」，
//                       失效症状是侧栏 / 部署页停在旧状态，且**永远不会自己好**。
//   - `error`           零覆盖。它把后端报错追加成一条消息气泡。
//   - `default`         零覆盖。占位分支存在的意义就是「未知 kind 必须什么都不写」
//                       （AGENTS「未知类型忽略」），写漏了会让未来新增的 kind 提前
//                       污染某个桶。
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      calls.push(path);
      if (path.startsWith("/api/sessions")) return { sessions: [] };
      if (path.startsWith("/api/conversations")) return { conversations: [] };
      if (path.startsWith("/api/claude/status")) return { installed: [], active: "", versions: [] };
      return {};
    }),
  };
});

const { __resetIds } = await import("../lib/normalize");
const { __resetSyncState, useAppStore } = await import("./useAppStore");

function reset() {
  calls.length = 0;
  __resetIds();
  __resetSyncState();
  useAppStore.setState({
    activeId: "c1",
    conversations: [{ id: "c1", cwd: "/w", title: "对话", messages: 1, live: false }] as never,
    workspaces: [],
    sessions: [],
    items: {},
    usage: {},
    states: {},
    inits: {},
    modes: {},
    perms: {},
    liveTasks: {},
    info: null,
    claude: null,
    error: null,
  });
}

describe("session.ready", () => {
  beforeEach(reset);

  // 重连之后 `inits` 只能从这条帧来：它是 `/` 命令菜单、模型显示名与「这个版本支持
  // 哪些能力」的唯一来源。丢了的话界面看起来正常，只是输入 `/` 什么都没有。
  it("把 init 落进 inits，并顺手按它报的模式写 modes", () => {
    useAppStore.getState().applyEvent("c1", {
      kind: "session.ready",
      data: { init: { current_permission_mode: "acceptEdits", commands: ["/clear"], model: "m" } } as never,
    });
    const s = useAppStore.getState();
    expect(s.inits.c1).toMatchObject({ current_permission_mode: "acceptEdits", model: "m" });
    expect(s.modes.c1).toBe("acceptEdits");
  });

  // `session.ready` 是「这条会话连上了」的信号：状态机与侧栏的 live 点都要跟着动，
  // 否则侧栏会一直显示成「已结束」，用户以为要重新打开。
  it("同时把状态机与列表里的 live 打开", () => {
    useAppStore.getState().applyEvent("c1", { kind: "session.ready", data: {} } as never);
    const s = useAppStore.getState();
    expect(s.states.c1).toBe("ready");
    expect(s.conversations.find((c) => c.id === "c1")).toMatchObject({ live: true, state: "ready" });
  });

  // 帧里没有 init（旧后端 / 极端情况）时不能崩，也不能把一个空的 init 写进去覆盖掉
  // 已有的那份：那样 `/` 菜单会在重连后突然空掉。
  it("缺 init 时不覆盖已有的 inits", () => {
    useAppStore.setState({ inits: { c1: { commands: ["/old"] } as never } });
    useAppStore.getState().applyEvent("c1", { kind: "session.ready", data: {} } as never);
    expect(useAppStore.getState().inits.c1).toMatchObject({ commands: ["/old"] });
  });

  // 只报状态、不报模式时，`modes` 不该被写成空串（那会让权限菜单显示成空选中项）。
  it("init 里没有 current_permission_mode 时不写 modes", () => {
    useAppStore.setState({ modes: { c1: "default" } });
    useAppStore.getState().applyEvent("c1", { kind: "session.ready", data: { init: {} } } as never);
    expect(useAppStore.getState().modes.c1).toBe("default");
  });
});

describe("git.changed", () => {
  beforeEach(reset);

  // 走的是 `applyEvent` → `notifyGitChanged` 这条完整路径（`gitWatch.test` 只直接调了
  // 后者）。断了的话 Git 面板不再自动刷新，只能手点右上角。
  it("带着 cwd 时转达那个仓库", async () => {
    const { subscribeGitChanged } = await import("./gitWatch");
    const got: string[] = [];
    const off = subscribeGitChanged((cwd) => got.push(cwd));
    try {
      useAppStore.getState().applyEvent("", { kind: "git.changed", data: { cwd: "/w/repo" } });
      expect(got).toEqual(["/w/repo"]);
    } finally {
      off();
    }
  });

  // 空 cwd = 「不知道是哪个仓库」（旧后端 / 重连后的补刷）：此时要通知**所有**面板
  // 各刷一次自己的。写成 `if (!cwd) return` 会让重连之后面板一直停在断线前的状态。
  it("没有 cwd 时仍要转达（空串 = 全都刷一遍）", async () => {
    const { subscribeGitChanged } = await import("./gitWatch");
    const got: string[] = [];
    const off = subscribeGitChanged((cwd) => got.push(cwd));
    try {
      useAppStore.getState().applyEvent("", { kind: "git.changed" });
      expect(got).toEqual([""]);
    } finally {
      off();
    }
  });
});

describe("收到信号就去拉（conversations.changed / claude.update）", () => {
  beforeEach(reset);

  // 定时任务可能在没人看屏幕时新建对话。不接这条推送，侧栏会停在旧列表上，
  // 而且**不会自己好**——下一次刷新要等用户手动切工作区。
  it("conversations.changed 拉一次对话列表", async () => {
    useAppStore.getState().applyEvent("", { kind: "conversations.changed" });
    await vi.waitFor(() => expect(calls.some((p) => p.startsWith("/api/conversations"))).toBe(true));
  });

  // 后端每小时查一次新版本，有更新就通过系统通道推过来。不接的话部署页与侧栏那颗
  // 「有更新」标记永远不出现（要等用户自己打开部署页才会拉一次）。
  it("claude.update 拉一次部署状态", async () => {
    useAppStore.getState().applyEvent("", { kind: "claude.update", data: { latest: "2.1.326" } });
    await vi.waitFor(() => expect(calls.some((p) => p.startsWith("/api/claude/status"))).toBe(true));
  });

  // 设备 A 加了提供商，设备 B（没刷新）进模型页要能看见。设置原来只在 bootstrap 里
  // 拉一次，本设备保存靠 PUT 的回包写回——别的设备既收不到通知也没有重拉的地方。
  it("settings.changed 重拉一次设置", async () => {
    useAppStore.getState().applyEvent("", { kind: "settings.changed" });
    await vi.waitFor(() => expect(calls).toContain("/api/settings"));
  });

  // 自动化任务同理：别的设备增删改 / 到点投递记账 / 模型通过 mcp-ccweb 建任务，
  // 都要让开着这一页的设备重拉一次（原来只在打开那一页时 load 一次，之后不动）。
  it("schedules.changed 重拉一次任务列表", async () => {
    const { useScheduleStore } = await import("./useScheduleStore");
    const load = vi.fn(async () => {});
    useScheduleStore.setState({ load });
    try {
      useAppStore.getState().applyEvent("", { kind: "schedules.changed" });
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    } finally {
      useScheduleStore.setState({ load: async () => {} });
    }
  });
});

describe("error", () => {
  beforeEach(reset);

  it("把后端报错追加成一条 error 消息", () => {
    useAppStore.getState().applyEvent("c1", { kind: "error", data: { message: "上游 500" } });
    const items = useAppStore.getState().items.c1 ?? [];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "error", text: "上游 500" });
  });

  // 帧里没带 message 时也要落一条（否则界面上什么都不出现，用户以为点空了）。
  it("缺 message 时兜一句「未知错误」", () => {
    useAppStore.getState().applyEvent("c1", { kind: "error" });
    expect((useAppStore.getState().items.c1 ?? [])[0]).toMatchObject({ kind: "error", text: "未知错误" });
  });

  it("追加在已有消息之后，不清空别人的", () => {
    useAppStore.setState({
      items: { c1: [{ id: "u1", seq: 0, ts: 0, kind: "user", text: "问题" }] as never },
    });
    useAppStore.getState().applyEvent("c1", { kind: "error", data: { message: "炸了" } });
    expect((useAppStore.getState().items.c1 ?? []).map((i) => i.kind)).toEqual(["user", "error"]);
  });
});

describe("未知事件类型", () => {
  beforeEach(reset);

  // AGENTS「未知类型忽略」的落地：后端加了新 kind 而前端还没升级时，这一帧必须
  // 安静地过去，不能写进任何一个桶。写漏了的话，下一个作者加分支时会先看到一堆
  // 「为什么 items 里多了一条」。
  it("未知 kind 不改动任何状态", () => {
    const before = useAppStore.getState();
    const snapshot = {
      items: before.items,
      states: before.states,
      inits: before.inits,
      modes: before.modes,
      perms: before.perms,
      conversations: before.conversations,
      activeId: before.activeId,
      error: before.error,
    };
    useAppStore.getState().applyEvent("c1", { kind: "某个未来才有的类型", data: { x: 1 } } as never);
    const after = useAppStore.getState();
    expect(after.items).toBe(snapshot.items);
    expect(after.states).toBe(snapshot.states);
    expect(after.inits).toBe(snapshot.inits);
    expect(after.modes).toBe(snapshot.modes);
    expect(after.perms).toBe(snapshot.perms);
    expect(after.conversations).toBe(snapshot.conversations);
    expect(after.activeId).toBe(snapshot.activeId);
    expect(after.error).toBe(snapshot.error);
  });
});
