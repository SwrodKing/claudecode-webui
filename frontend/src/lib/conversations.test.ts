import { describe, expect, it } from "vitest";
import {
  ARCHIVE_BLOCKED_CODE,
  archiveBlockersOf,
  archiveWarning,
  belongs,
  conversationStatus,
  conversationTime,
  conversationRunning,
  latestConversation,
  localArchiveBlockers,
  pinnedFirst,
  samePath,
  sessionRunning,
  sortByRecent,
  timeValue,
  workspaceFor,
  workspaceNameFor,
} from "./conversations";
import type { ConversationInfo, WorkspaceEntry } from "../transport/types";

function conv(id: string, cwd: string, last: string, archived = false): ConversationInfo {
  return {
    id,
    cwd,
    title: id,
    created_at: last,
    last_active: last,
    messages: 1,
    archived,
    live: false,
  };
}

describe("conversations", () => {
  it("belongs 只按路径段匹配", () => {
    expect(belongs("/work", "/work")).toBe(true);
    expect(belongs("/work/sub", "/work")).toBe(true);
    expect(belongs("/work2", "/work")).toBe(false);
    expect(belongs("/work/", "/work")).toBe(true);
  });

  // 与 belongs 的差别就在「不认子目录」：需要「就是这一层」的地方不能拿 belongs 凑。
  it("samePath 只认同一个目录", () => {
    expect(samePath("/work", "/work")).toBe(true);
    expect(samePath("/work/", "/work")).toBe(true);
    expect(samePath("/work/sub", "/work")).toBe(false);
    expect(samePath("/work2", "/work")).toBe(false);
    // 空路径等于「没有 cwd」，不能因为两边都空就说它们相同。
    expect(samePath("", "")).toBe(false);
    expect(samePath(undefined, "")).toBe(false);
    expect(samePath(undefined, "/work")).toBe(false);
  });

  it("workspaceFor 选最长授权目录", () => {
    const ws = [
      { path: "/data", name: "d", last_used: "", exists: true },
      { path: "/data/proj", name: "p", last_used: "", exists: true },
    ] as WorkspaceEntry[];
    expect(workspaceFor("/data/proj/src", ws)).toBe("/data/proj");
    expect(workspaceFor("/other", ws)).toBe("");
  });

  // 界面上显示工作区名而不是绝对路径（自动化任务的「关联工作区」与选择对话列表
  // 都在用）。三条回落都要钉住：子目录归到它所属工作区、没配 name 用目录名、
  // 未授权目录用自己的目录名。
  it("workspaceNameFor 给显示名，不是完整路径", () => {
    const ws = [
      { path: "/data", name: "d", last_used: "", exists: true },
      { path: "/data/proj", name: "项目", last_used: "", exists: true },
      { path: "/data/plain", name: "", last_used: "", exists: true },
    ] as WorkspaceEntry[];
    expect(workspaceNameFor("/data/proj", ws)).toBe("项目");
    // 子目录归到它所属的最长工作区，不是子目录名。
    expect(workspaceNameFor("/data/proj/src", ws)).toBe("项目");
    // 没配 name 时用目录名。
    expect(workspaceNameFor("/data/plain", ws)).toBe("plain");
    // 未授权目录用自己的目录名。
    expect(workspaceNameFor("/etc/nginx", ws)).toBe("nginx");
    // 空路径给空串，不能变成「/」。
    expect(workspaceNameFor("", ws)).toBe("");
  });

  it("pinnedFirst 把置顶提到最前，组内顺序不变", () => {
    const list = [conv("a", "/w", "2026-01-03T00:00:00Z"), conv("b", "/w", "2026-01-02T00:00:00Z"), conv("c", "/w", "2026-01-01T00:00:00Z")];
    list[2].pinned = true;
    // 最近更新排序后 c 仍会被提到最前；其余保持原相对顺序。
    expect(pinnedFirst(sortByRecent(list)).map((c) => c.id)).toEqual(["c", "a", "b"]);
    expect(pinnedFirst(list).map((c) => c.id)).toEqual(["c", "a", "b"]);
    // 没有置顶时是纯拷贝，不改变顺序也不改原数组。
    const plain = pinnedFirst([list[0], list[1]]);
    expect(plain.map((c) => c.id)).toEqual(["a", "b"]);
    expect(list.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("latestConversation 跳过归档并按最近活跃排序", () => {
    const list = [conv("a", "/work", "2026-01-01T00:00:00Z"), conv("b", "/work", "2026-02-01T00:00:00Z", true), conv("c", "/work/sub", "2026-03-01T00:00:00Z")];
    expect(latestConversation("/work", list)?.id).toBe("c");
    expect(sortByRecent(list).map((c) => c.id)).toEqual(["c", "b", "a"]);
  });

  // 后端给的是 Go 的 RFC3339（时区偏移随值走），前端乐观更新写的是 `Z`：
  // 按字符串比大小会把同一时刻的两条定死一个错误顺序（实测过）。
  it("sortByRecent 按真实时刻排，不按时区字面量", () => {
    const list = [
      conv("local-tz", "/w", "2026-01-05T10:00:00.123456789+08:00"), // = 02:00:00.123Z
      conv("utc", "/w", "2026-01-05T02:00:00.5Z"),
      conv("older", "/w", "2026-01-05T09:00:00+08:00"), // = 01:00Z
    ];
    expect(sortByRecent(list).map((c) => c.id)).toEqual(["utc", "local-tz", "older"]);
  });

  it("timeValue 解析不了按最旧算，不抛错", () => {
    expect(timeValue(undefined)).toBe(0);
    expect(timeValue("")).toBe(0);
    expect(timeValue("not-a-time")).toBe(0);
    expect(timeValue("2026-01-05T02:00:00Z")).toBe(Date.parse("2026-01-05T02:00:00Z"));
  });

  // 侧栏那一行显示/排序用的是 `max(created_at, last_message_at)`，两个分量都不含
  // 打开时间（`last_active`）、也不含模型输出。对齐 DSH 的
  // `updatedAt = max(header.createdAt, sessionListMetadata.lastPromptAt)`。
  it("conversationTime = max(created_at, last_message_at)", () => {
    // 正常情况：说过话之后，创建时间在前、最后一句用户消息在后 → 取后者。
    expect(conversationTime({ created_at: "2026-01-01T00:00:00Z", last_message_at: "2026-03-01T00:00:00Z" })).toBe(
      "2026-03-01T00:00:00Z",
    );
    // 两个相等（第一句话就是刚建的）→ 同一个值。
    expect(conversationTime({ created_at: "2026-03-01T00:00:00Z", last_message_at: "2026-03-01T00:00:00Z" })).toBe(
      "2026-03-01T00:00:00Z",
    );
    // 还没说过话的新对话没有 last_message_at：用创建时间兜底（**不是** last_active）。
    expect(conversationTime({ created_at: "2026-03-01T00:00:00Z" })).toBe("2026-03-01T00:00:00Z");
    expect(conversationTime({ created_at: "2026-03-01T00:00:00Z", last_message_at: "" })).toBe(
      "2026-03-01T00:00:00Z",
    );
  });

  /**
   * 回归：点开一条旧对话之后，它**不能**跑到列表最前、时间也不能变成「刚刚」。
   *
   * 打开动作只推进 `last_active`（默认恢复哪一条），而侧栏用的是
   * `max(created_at, last_message_at)`，所以排序与显示都该原地不动。
   */
  it("sortByRecent 不因「刚打开过」把旧对话顶到最前", () => {
    // opened：11 个月前创建、11 个月前说过话，刚刚被点开（last_active = 现在）。
    const opened: ConversationInfo = {
      ...conv("opened", "/w", "2026-01-01T00:00:00Z"),
      last_active: "2026-12-04T00:00:00Z",
    };
    // recent：昨天说过话。
    const recent: ConversationInfo = {
      ...conv("recent", "/w", "2026-11-01T00:00:00Z"),
      created_at: "2026-11-01T00:00:00Z",
      last_message_at: "2026-12-03T00:00:00Z",
    };
    expect(sortByRecent([opened, recent]).map((c) => c.id)).toEqual(["recent", "opened"]);
    expect(conversationTime(opened)).toBe("2026-01-01T00:00:00Z");
  });

  /**
   * 回归：**模型输出不推动排序**（用户报的「三行『刚刚』来回洗牌」）。
   *
   * 这条在纯函数层面只能钉住「函数根本不看 `last_active`」——真正的回归守卫在
   * 后端 `history.Session.LastUserMessageAt` 的口径上（见
   * `history_test.TestSummarizeTracksLastUserMessageNotModelOutput`）。
   */
  it("conversationTime 完全忽略 last_active", () => {
    const c: ConversationInfo = {
      ...conv("a", "/w", "2026-12-04T10:00:00Z"),
      created_at: "2026-12-04T09:00:00Z",
      last_active: "2026-12-04T23:59:00Z", // 刚刚被点开
      last_message_at: "2026-12-04T10:00:00Z", // 最后一次说话是上午
    };
    expect(conversationTime(c)).toBe("2026-12-04T10:00:00Z");
  });
});

describe("conversationStatus", () => {
  const base = { pending: 0, live: true, state: "ready", done: false };

  it("优先级：待审批 > 进行中 > 完成未看 > 活跃 > 未运行", () => {
    // 需要审批时即使进程正忙也先报审批
    expect(conversationStatus({ ...base, pending: 1, state: "busy", done: true })).toBe("approval");
    expect(conversationStatus({ ...base, state: "busy" })).toBe("ongoing");
    expect(conversationStatus({ ...base, state: "starting" })).toBe("ongoing");
    expect(conversationStatus({ ...base, done: true })).toBe("done");
    expect(conversationStatus(base)).toBe("active");
    expect(conversationStatus({ ...base, live: false, state: undefined })).toBe("off");
  });

  it("进程已经不在时，残留的完成标记仍然显示绿点", () => {
    expect(conversationStatus({ pending: 0, live: false, done: true })).toBe("done");
  });

  // 用户报的「主对话已停止，子代理还在跑，左边的转圈没出现」：主任务把活交给后台
  // 子代理之后 CLI 把主会话标回 `ready`，`state` 于是回答不了「还在跑」这件事。
  it("主任务已 ready、后台子代理还在跑：仍然算进行中", () => {
    expect(conversationStatus({ ...base, agents: 1 })).toBe("ongoing");
    // 后台命令 / MCP 调用同理——它们也是「这条对话还有活在跑」。
    expect(conversationStatus({ ...base, jobs: 2 })).toBe("ongoing");
    // 两个都为零时回到「活跃但空闲」（行上不画点）。
    expect(conversationStatus({ ...base, agents: 0, jobs: 0 })).toBe("active");
    // 进程都没了就不该再转圈：agents 只可能是残留。
    expect(conversationStatus({ pending: 0, live: false, state: undefined, agents: 1, done: false })).toBe("off");
  });
});

describe("conversationRunning", () => {
  it("状态忙或还有后台活在跑，都算在跑", () => {
    expect(conversationRunning({ state: "busy" })).toBe(true);
    expect(conversationRunning({ state: "starting" })).toBe(true);
    expect(conversationRunning({ state: "ready", agents: 1 })).toBe(true);
    expect(conversationRunning({ state: "ready", jobs: 1 })).toBe(true);
    expect(conversationRunning({ state: "ready" })).toBe(false);
    expect(conversationRunning({})).toBe(false);
  });
});

describe("sessionRunning", () => {
  it("busy / starting 算在跑，其余不算", () => {
    expect(sessionRunning("busy", undefined)).toBe(true);
    expect(sessionRunning("starting", undefined)).toBe(true);
    expect(sessionRunning("ready", undefined)).toBe(false);
    expect(sessionRunning("closed", undefined)).toBe(false);
    expect(sessionRunning(undefined, undefined)).toBe(false);
  });

  it("states 缺席时回落到 sessions 那份快照", () => {
    // 进入一条别的设备正在跑的对话：`states` 要等 WS 快照才有，这时不能判成空闲
    // （判成空闲 ⇒ 尾轮收进「已完成」⇒ 收起行与改动卡闪一下）。
    expect(sessionRunning(undefined, "busy")).toBe(true);
    expect(sessionRunning(undefined, "starting")).toBe(true);
    expect(sessionRunning(undefined, "ready")).toBe(false);
  });

  it("states 有值就以它为准，不被过时的列表快照盖掉", () => {
    // 列表是几秒前的快照：这一轮刚刚跑完（states=ready），列表里还写着 busy。
    expect(sessionRunning("ready", "busy")).toBe(false);
    // 反过来：这一轮刚开跑（states=busy），列表里还是 ready。
    expect(sessionRunning("busy", "ready")).toBe(true);
  });
});

describe("归档前的活动判据", () => {
  it("空闲 / 没同步到状态时不拦", () => {
    expect(localArchiveBlockers({ state: "ready" })).toEqual([]);
    expect(localArchiveBlockers({})).toEqual([]);
    // `starting` 不算：那一轮还没开始，手里没有东西可丢（与后端同一档）。
    expect(localArchiveBlockers({ state: "starting" })).toEqual([]);
  });

  it("busy / 挂起审批 / 后台任务各成一档，ambient 不算活动", () => {
    expect(localArchiveBlockers({ state: "busy" })).toEqual([{ kind: "turn" }]);
    expect(localArchiveBlockers({ pending: 2 })).toEqual([{ kind: "permission", count: 2 }]);
    expect(
      localArchiveBlockers({
        tasks: [
          { task_type: "local_agent" },
          { task_type: "local_agent" },
          { task_type: "local_bash" },
          { task_type: "local_bash", ambient: true },
        ],
      }),
    ).toEqual([
      { kind: "subagent", count: 2 },
      { kind: "job", count: 1 },
    ]);
  });

  // 确认框的正文必须说清「不会自动继续」：归档等于杀进程，用户以为取消归档就能
  // 接着跑的话，回来看到的是一轮没有 result 的半截对话。
  it("archiveWarning 逐条列出来，并写明不会自动继续", () => {
    const text = archiveWarning([
      { kind: "turn" },
      { kind: "subagent", count: 2 },
      { kind: "job", count: 1 },
      { kind: "permission", count: 3 },
      { kind: "weird" },
    ]);
    expect(text).toContain("进行中的回合");
    expect(text).toContain("2 个运行中的子智能体");
    expect(text).toContain("一项后台任务");
    expect(text).toContain("3 条待审批的工具调用");
    // 认不出的类别也要有一句，不能静默吞掉。
    expect(text).toContain("weird");
    expect(text).toContain("不会自动继续");
  });
});

describe("archiveBlockersOf（后端 409 的形状判定）", () => {
  /** 造一条 `ApiError` 形状的对象：`lib/runtime` 的 ApiError 就是 `status` + `body`。 */
  const err = (status: number, body: unknown) => Object.assign(new Error("x"), { status, body });

  it("认得 conversation/active，取出活动清单", () => {
    const got = archiveBlockersOf(
      err(409, { code: ARCHIVE_BLOCKED_CODE, activity: [{ kind: "turn" }, { kind: "permission", count: 2 }] }),
    );
    expect(got).toEqual([{ kind: "turn" }, { kind: "permission", count: 2 }]);
  });

  // 没有 activity 的 409 也是「要确认」：后端可能只给了 code，确认框正文为空也要问一句，
  // 不能当成失败报红字。
  it("activity 缺席时按空清单处理（仍然要确认）", () => {
    expect(archiveBlockersOf(err(409, { code: ARCHIVE_BLOCKED_CODE }))).toEqual([]);
  });

  // 别的 409（例如并发冲突）不是「会打断工作」：它该走错误条，不该弹确认框。
  it("别的 code / 别的状态码都返回 null", () => {
    expect(archiveBlockersOf(err(409, { code: "session/conflict" }))).toBeNull();
    expect(archiveBlockersOf(err(500, { code: ARCHIVE_BLOCKED_CODE }))).toBeNull();
  });

  it("网络故障与退化输入不抛异常", () => {
    expect(archiveBlockersOf(null)).toBeNull();
    expect(archiveBlockersOf(undefined)).toBeNull();
    expect(archiveBlockersOf("boom")).toBeNull();
    expect(archiveBlockersOf(err(409, null))).toBeNull();
  });

  // activity 里混进脏值（null / 非对象）时逐条剔掉，不让它进确认框正文。
  it("活动清单里的脏值被剔掉", () => {
    expect(
      archiveBlockersOf(err(409, { code: ARCHIVE_BLOCKED_CODE, activity: [null, "x", { kind: "turn" }] })),
    ).toEqual([{ kind: "turn" }]);
  });
});
