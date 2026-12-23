import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_TERMINALS,
  adoptDraftRightTabsScope,
  dropRightTabsScope,
  loadRightTabs,
  loadRightTabsAny,
  maxFileSeq,
  maxTermSeq,
  moveTabTo,
  parseRightTabs,
  rekeyRightTabs,
  rekeyRightTabsScope,
  restoreTabs,
  rightTabsScope,
  saveRightTabs,
  subscribeRightTabsScope,
  tabInsertSlot,
  type RightTabsScopeEvent,
  type RightTabsState,
} from "./rightTabs";

const label = (kind: string) =>
  kind === "files" ? "文件" : kind === "git" ? "Git" : kind === "timeline" ? "时间线" : "轨迹";

/** 某条对话的存档作用域（`/clear` 换 id 的那些用例在这里起名字）。 */
const scopeOf = (sessionId: string) => rightTabsScope("/w", sessionId);

function state(over: Partial<RightTabsState> = {}): RightTabsState {
  return {
    cwd: "/w",
    tabs: [
      { id: "files-a", kind: "files", label: "文件", pane: "a" },
      { id: "term-1", kind: "terminal", label: "bash", pane: "a" },
    ],
    activeA: "term-1",
    activeB: "",
    split: false,
    ...over,
  };
}

describe("parseRightTabs", () => {
  it("认不出的根结构直接丢弃", () => {
    expect(parseRightTabs(null)).toBeNull();
    expect(parseRightTabs("x")).toBeNull();
    // 没有 cwd 的存档没有意义：它不知道该还原到哪个工作区。
    expect(parseRightTabs({ tabs: [] })).toBeNull();
  });

  it("id 与标题按 kind + pane 重建，不照抄存档里的串", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [
        { id: "someone-else", kind: "files", label: "Files", pane: "b" },
        { id: "term-7", kind: "terminal", label: "bash 7", pane: "a" },
      ],
      activeA: "term-7",
      activeB: "",
      split: false,
    })!;
    expect(parsed.tabs.map((tab) => tab.id)).toEqual(["files-b", "term-7"]);
    // 标题由调用方按当前语言补（存档里那份可能是切语言之前的）。
    expect(parsed.tabs[0].label).toBe("");
    expect(parsed.tabs[1].label).toBe("bash 7");
  });

  it("本轮改动标签按 kind + pane 重建 id，保留选中路径与刷新令牌", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [{ id: "whatever", kind: "review", label: "x", pane: "b", path: "/w/a.ts", reloadKey: 3 }],
      activeA: "",
      activeB: "",
      split: false,
    })!;
    expect(parsed.tabs).toEqual([
      { id: "review-b", kind: "review", label: "", pane: "b", path: "/w/a.ts", reloadKey: 3 },
    ]);
  });

  it("编辑改动标签按 kind + pane 重建 id，保留调用标识与路径", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [
        {
          id: "whatever",
          kind: "edit",
          label: "x",
          pane: "b",
          path: "/w/a.ts",
          toolUseId: "tu1",
          itemId: "t1",
          sessionId: "s1",
        },
        { kind: "edit", pane: "a", path: "/w/b.ts" },
        { kind: "edit", pane: "a", path: "", toolUseId: "tu2" },
      ],
      activeA: "",
      activeB: "",
      split: false,
    })!;
    expect(parsed.tabs).toEqual([
      {
        id: "edit-b",
        kind: "edit",
        label: "",
        pane: "b",
        path: "/w/a.ts",
        toolUseId: "tu1",
        itemId: "t1",
        sessionId: "s1",
      },
    ]);
  });

  it("丢掉不认识的 kind / pane / 终端 id，去掉重复项", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [
        { kind: "wat", pane: "a" },
        { kind: "files", pane: "c" },
        { id: "bash", kind: "terminal", pane: "a" },
        { id: "term-3", kind: "terminal", pane: "a" },
        { id: "term-3", kind: "terminal", pane: "a" },
      ],
    })!;
    expect(parsed.tabs.map((tab) => tab.id)).toEqual(["term-3"]);
  });

  it("终端标签保留合法的服务端 terminalId，非法值丢弃", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [
        { id: "term-1", kind: "terminal", label: "bash", pane: "a", terminalId: "t-abc123" },
        { id: "term-2", kind: "terminal", label: "bash 2", pane: "a", terminalId: "../bad" },
      ],
    })!;
    expect(parsed.tabs[0]).toMatchObject({ id: "term-1", terminalId: "t-abc123" });
    expect(parsed.tabs[1].terminalId).toBeUndefined();
  });

  it("终端数量夹在上限内（与后端 maxTerminals 一致）", () => {
    const tabs = Array.from({ length: MAX_TERMINALS + 4 }, (_, i) => ({
      id: `term-${i + 1}`,
      kind: "terminal",
      label: `bash ${i + 1}`,
      pane: "a",
    }));
    expect(parseRightTabs({ cwd: "/w", tabs })!.tabs).toHaveLength(MAX_TERMINALS);
  });

  it("子代理标签必须带 sessionId 与 agentId", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [
        { kind: "subagent", pane: "a", sessionId: "s1", agentId: "a1", label: "research" },
        { kind: "subagent", pane: "a", sessionId: "s1" },
      ],
    })!;
    expect(parsed.tabs).toHaveLength(1);
    expect(parsed.tabs[0]).toMatchObject({ id: "sub-s1-a1-a", sessionId: "s1", agentId: "a1" });
  });

  it("激活项必须指向这一栏里真实存在的标签", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [{ kind: "files", pane: "a" }],
      activeA: "files-b",
      activeB: "files-a",
    })!;
    expect(parsed.activeA).toBe("");
    // B 栏里没有这个标签（那条在 a 栏），按开始页处理。
    expect(parsed.activeB).toBe("");
  });
});

describe("存档读写", () => {
  beforeEach(() => localStorage.clear());

  it("一份对话一份存档：别的对话那一排不会串过来", () => {
    saveRightTabs(rightTabsScope("/w", "s1"), state());
    expect(loadRightTabs(rightTabsScope("/w", "s1"), "/w")).not.toBeNull();
    expect(loadRightTabs(rightTabsScope("/w", "s2"), "/w")).toBeNull();
    // 没有作用域时不读也不写（那份存档本来就没有意义）。
    expect(loadRightTabs("", "/w")).toBeNull();
    saveRightTabs("", state());
    expect(loadRightTabs("", "/w")).toBeNull();
  });

  it("存档记的 cwd 对不上就不接（换工作区不搬旧目录的一排），但存档不删", () => {
    const scope = rightTabsScope("/w", "s1");
    saveRightTabs(scope, state());
    expect(loadRightTabs(scope, "/other")).toBeNull();
    // 回到原来的工作区它还该在。
    expect(loadRightTabs(scope, "/w")).not.toBeNull();
  });

  it("新对话页按工作区分桶：同一个工作区里进出新对话页是同一份", () => {
    expect(rightTabsScope("/w", null)).toBe("c:/w");
    expect(rightTabsScope("/w", null)).toBe(rightTabsScope("/w", null));
    expect(rightTabsScope("/w", "s1")).not.toBe(rightTabsScope("/w", null));
    expect(rightTabsScope("", null)).toBe("");
  });

  it("坏 JSON 不会把侧栏卡死", () => {
    localStorage.setItem(`ccweb-right-tabs:${rightTabsScope("/w", "s1")}`, "{oops");
    expect(loadRightTabs(rightTabsScope("/w", "s1"), "/w")).toBeNull();
  });
});

describe("/clear 换 id 与删除对话", () => {
  beforeEach(() => localStorage.clear());

  it("换 id 时存档跟着搬，旧键删掉", () => {
    saveRightTabs(scopeOf("old"), state());
    rekeyRightTabs(scopeOf("old"), scopeOf("new"));
    expect(localStorage.getItem(`ccweb-right-tabs:${scopeOf("new")}`)).not.toBeNull();
    expect(localStorage.getItem(`ccweb-right-tabs:${scopeOf("old")}`)).toBeNull();
  });

  it("新 id 上已经有存档就不覆盖（那台设备先开过东西）", () => {
    saveRightTabs(scopeOf("old"), state());
    const newer = state({ tabs: [{ id: "git-a", kind: "git", label: "", pane: "a" }], activeA: "git-a" });
    saveRightTabs(scopeOf("new"), newer);
    rekeyRightTabsScope("old", "new");
    expect(loadRightTabs(scopeOf("new"), "/w")!.tabs.map((t) => t.id)).toEqual(["git-a"]);
    expect(localStorage.getItem(`ccweb-right-tabs:${scopeOf("old")}`)).toBeNull();
  });

  it("作用域事件同时搬存档（侧栏只订阅事件，不再自己读盘）", () => {
    saveRightTabs(scopeOf("old"), state());
    const seen: RightTabsScopeEvent[] = [];
    const off = subscribeRightTabsScope((event) => seen.push(event));
    rekeyRightTabsScope("old", "new");
    // 搬完之后存档已经在新键下。
    expect(localStorage.getItem(`ccweb-right-tabs:${scopeOf("new")}`)).not.toBeNull();
    dropRightTabsScope("new");
    saveRightTabs(scopeOf("newer"), state());
    off();
    rekeyRightTabsScope("newer", "other");
    expect(seen).toEqual([
      { kind: "rekey", from: "old", to: "new" },
      { kind: "drop", id: "new" },
    ]);
    // 退订之后不再收到事件（存档照常搬：那是 `lib/rightTabs` 自己的事，
    // 与有没有 UI 在听无关）。
    expect(seen).toHaveLength(2);
  });

  it("删除对话只删它自己那一份", () => {
    saveRightTabs(scopeOf("s1"), state());
    dropRightTabsScope("s1");
    expect(loadRightTabs(scopeOf("s1"), "/w")).toBeNull();
  });

  // 新对话页还没有 id（按工作区分桶），发第一条消息落地后才拿到 id：那一排标签
  // （可能已经有终端在跑）要跟着搬过去，否则 activeId 一变右栏就空了。
  it("新对话页落地成真实对话：草稿那份搬到新 id 下", () => {
    const draft = rightTabsScope("/w", null);
    saveRightTabs(draft, state());
    const seen: RightTabsScopeEvent[] = [];
    const off = subscribeRightTabsScope((event) => seen.push(event));
    adoptDraftRightTabsScope("/w", "sess-9");
    off();
    expect(seen).toEqual([{ kind: "adopt", cwd: "/w", id: "sess-9" }]);
    expect(loadRightTabs(rightTabsScope("/w", "sess-9"), "/w")).not.toBeNull();
    expect(localStorage.getItem(`ccweb-right-tabs:${draft}`)).toBeNull();
    // 没有草稿存档时什么都不做（不该凭空造一份）。
    adoptDraftRightTabsScope("/other", "sess-10");
    expect(localStorage.getItem(`ccweb-right-tabs:${rightTabsScope("/other", "sess-10")}`)).toBeNull();
  });
});

describe("restoreTabs", () => {
  it("文件 / Git / 轨迹的标题按当前语言补", () => {
    const saved = state({
      tabs: [
        { id: "files-a", kind: "files", label: "Files", pane: "a" },
        { id: "git-b", kind: "git", label: "Git", pane: "b" },
      ],
    });
    const out = restoreTabs(saved, { activeSession: null, label })!;
    expect(out.tabs.map((tab) => tab.label)).toEqual(["文件", "Git"]);
  });

  it("时间线标签刷新后也按当前语言补标题（存档解析把通用标题清空了）", () => {
    const saved = state({
      tabs: [{ id: "timeline-a", kind: "timeline", label: "", pane: "a" }],
    });
    const out = restoreTabs(saved, { activeSession: "s1", label })!;
    expect(out.tabs[0]).toMatchObject({ id: "timeline-a", kind: "timeline", label: "时间线" });
  });

  it("别的对话的子代理标签不恢复，当前这条的恢复", () => {
    const saved = state({
      tabs: [
        { id: "sub-s1-a1-a", kind: "subagent", label: "s1", pane: "a", sessionId: "s1", agentId: "a1" },
        { id: "sub-s2-a2-a", kind: "subagent", label: "s2", pane: "a", sessionId: "s2", agentId: "a2" },
      ],
    });
    const out = restoreTabs(saved, { activeSession: "s1", label })!;
    expect(out.tabs.map((tab) => tab.sessionId)).toEqual(["s1"]);
  });

  it("编辑改动标签标题取文件名，别的对话的丢掉", () => {
    const saved = state({
      tabs: [
        {
          id: "edit-a",
          kind: "edit",
          label: "x",
          pane: "a",
          path: "/w/docs/a.md",
          toolUseId: "tu1",
          itemId: "t1",
          sessionId: "s1",
        },
        {
          id: "edit-b",
          kind: "edit",
          label: "x",
          pane: "b",
          path: "/w/docs/b.md",
          toolUseId: "tu2",
          itemId: "t2",
          sessionId: "s2",
        },
      ],
    });
    const out = restoreTabs(saved, { activeSession: "s1", label })!;
    expect(out.tabs).toHaveLength(1);
    expect(out.tabs[0]).toMatchObject({ label: "a.md", toolUseId: "tu1", itemId: "t1" });
  });

  it("当前对话还不知道时先留着（刷新时 bootstrap 是异步的）", () => {
    const saved = state({
      tabs: [{ id: "sub-s1-a1-a", kind: "subagent", label: "s1", pane: "a", sessionId: "s1", agentId: "a1" }],
    });
    expect(restoreTabs(saved, { activeSession: null, label })!.tabs).toHaveLength(1);
  });

  it("一条都不剩时当作没有存档；分栏要两栏都有标签才成立", () => {    const onlySub = state({
      tabs: [{ id: "sub-s9-a9-a", kind: "subagent", label: "x", pane: "a", sessionId: "s9", agentId: "a9" }],
    });
    expect(restoreTabs(onlySub, { activeSession: "s1", label })).toBeNull();

    const split = restoreTabs(state({ split: true }), { activeSession: null, label })!;
    // 只有 a 栏有标签：接回一个空着的右栏，用户还得手动并回去。
    expect(split.split).toBe(false);
  });

  it("两栏都有标签时把分栏接回来", () => {
    const out = restoreTabs(
      state({
        tabs: [
          { id: "files-a", kind: "files", label: "", pane: "a" },
          { id: "git-b", kind: "git", label: "", pane: "b" },
        ],
        activeA: "files-a",
        activeB: "git-b",
        split: true,
      }),
      { activeSession: null, label },
    )!;
    expect(out.split).toBe(true);
    expect(out.activeB).toBe("git-b");
  });
});

describe("maxTermSeq", () => {
  it("新终端接着存档里的最大序号往下编", () => {
    expect(maxTermSeq([{ id: "term-3", kind: "terminal", label: "bash 3", pane: "a" }])).toBe(3);
    expect(maxTermSeq([{ id: "files-a", kind: "files", label: "", pane: "a" }])).toBe(0);
  });
});

describe("文件标签（一个文件一个）", () => {
  it("路径是这条标签的全部内容：没有路径的存档条目直接丢掉", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [
        { id: "file-1", kind: "file", label: "a.ts", pane: "a", path: "src/a.ts" },
        { id: "file-2", kind: "file", label: "nope", pane: "a" },
        { id: "file-3", kind: "file", label: "b.ts", pane: "a", path: "" },
      ],
      activeA: "file-1",
      activeB: "",
      split: false,
    });
    expect(parsed!.tabs).toHaveLength(1);
    expect(parsed!.tabs[0]).toMatchObject({ id: "file-1", kind: "file", path: "src/a.ts" });
  });

  it("id 必须是 file-<序号> 的形状（存档不可信，认不出就丢掉）", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [
        { id: "hacked-99", kind: "file", label: "x", pane: "b", path: "a/x.ts" },
        { id: "file-3", kind: "file", label: "y", pane: "a", path: "a/y.ts" },
      ],
      activeA: "file-3",
      activeB: "",
      split: false,
    });
    expect(parsed!.tabs).toHaveLength(1);
    expect(parsed!.tabs[0]!.id).toBe("file-3");
  });

  it("续编序号取存档里的最大值", () => {
    expect(
      maxFileSeq([
        { id: "file-2", kind: "file", label: "a", pane: "a", path: "a" },
        { id: "file-11", kind: "file", label: "b", pane: "a", path: "b" },
        { id: "term-99", kind: "terminal", label: "bash", pane: "a" },
      ]),
    ).toBe(11);
    expect(maxFileSeq([])).toBe(0);
  });

  it("恢复时标题按路径重算（文件名与语言无关）", () => {
    const restored = restoreTabs(
      {
        cwd: "/w",
        tabs: [{ id: "file-1", kind: "file", label: "旧标题", pane: "a", path: "src/main.go" }],
        activeA: "file-1",
        activeB: "",
        split: false,
      },
      { activeSession: null, label },
    );
    expect(restored!.tabs[0]!.label).toBe("main.go");
  });

  // 工作区外的文件标签（`host`）：路径是绝对路径、走 /api/fs/host-*。
  // 存档是不可信输入，`host: true` 但路径不是绝对路径的那份要按工作区内处理。
  it("host 标记只跟绝对路径一起成立", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [
        { id: "file-1", kind: "file", label: "a.docx", pane: "a", path: "/tmp/a.docx", host: true },
        { id: "file-2", kind: "file", label: "b.ts", pane: "a", path: "src/b.ts", host: true },
        { id: "file-3", kind: "file", label: "c.ts", pane: "a", path: "src/c.ts" },
      ],
      activeA: "file-1",
      activeB: "",
      split: false,
    })!;
    expect(parsed.tabs[0]!.host).toBe(true);
    // 相对路径写成 host 的那条**不认 host**（否则会去请求 host-* 并拿到 400）。
    expect(parsed.tabs[1]!.host).toBeUndefined();
    expect(parsed.tabs[2]!.host).toBeUndefined();
  });

  it("host 标签刷新后照样接回来（连同 host 标记）", () => {
    const out = restoreTabs(
      {
        cwd: "/w",
        tabs: [{ id: "file-1", kind: "file", label: "a.docx", pane: "a", path: "/tmp/a.docx", host: true }],
        activeA: "file-1",
        activeB: "",
        split: false,
      },
      { activeSession: null, label },
    )!;
    expect(out.tabs[0]).toMatchObject({ kind: "file", path: "/tmp/a.docx", host: true, label: "a.docx" });
  });
});

// 标签拖动重排的两个纯函数（与 dsh 的 dockkit 同一条口径：插槽是标签之间的缝隙，
// 按含被拖那一个计数；落位时先摘掉自己再插）。
describe("tabInsertSlot", () => {
  // 三个标签：0..80、80..160、160..240，中线在 40 / 120 / 200。
  const rects = [
    { left: 0, width: 80 },
    { left: 80, width: 80 },
    { left: 160, width: 80 },
  ];

  it("按标签的水平中线判插槽", () => {
    expect(tabInsertSlot(rects, 0)).toBe(0);
    expect(tabInsertSlot(rects, 39)).toBe(0);
    expect(tabInsertSlot(rects, 40)).toBe(1); // 正好压在第一个的中线上 → 它后面
    expect(tabInsertSlot(rects, 119)).toBe(1);
    expect(tabInsertSlot(rects, 200)).toBe(3); // 越过最后一个的中线 → 末尾
    expect(tabInsertSlot(rects, 999)).toBe(3);
  });

  it("没有标签（空栏）时只有第 0 个插槽", () => {
    expect(tabInsertSlot([], 123)).toBe(0);
  });
});

describe("moveTabTo", () => {
  const ids = ["files-a", "git-a", "term-1"];

  it("往下拖：插槽要减一格（先摘掉自己再找落点）", () => {
    // 把第一个拖到 term-1 右边（插槽 3）：摘掉自己后 term-1 在下标 1，插到它后面 = 2
    expect(moveTabTo(ids, "files-a", 3)).toEqual(["git-a", "term-1", "files-a"]);
    // 拖到 git-a 前面（插槽 1）：原位，不变
    expect(moveTabTo(ids, "files-a", 1)).toEqual(ids);
  });

  it("往上拖：插槽直接用（自己那格已经被摘掉了）", () => {
    expect(moveTabTo(ids, "term-1", 0)).toEqual(["term-1", "files-a", "git-a"]);
    expect(moveTabTo(ids, "git-a", 0)).toEqual(["git-a", "files-a", "term-1"]);
  });

  it("插在自己左右两个缝隙上等于没动", () => {
    expect(moveTabTo(ids, "git-a", 1)).toEqual(ids);
    expect(moveTabTo(ids, "git-a", 2)).toEqual(ids);
  });

  it("越界的插槽夹回合法区间，认不出的 id 原样返回", () => {
    expect(moveTabTo(ids, "files-a", 99)).toEqual(["git-a", "term-1", "files-a"]);
    expect(moveTabTo(ids, "files-a", -5)).toEqual(ids);
    expect(moveTabTo(ids, "nope", 2)).toEqual(ids);
  });
});

describe("浏览器标签", () => {
  it("地址重新归一化，标题是主机名", () => {
    const parsed = parseRightTabs({
      cwd: "/w",
      tabs: [{ id: "whatever", kind: "browser", label: "旧标题", pane: "a", url: "https://www.example.com/a/" }],
    })!;
    expect(parsed.tabs[0]).toEqual({
      id: "browser-a",
      kind: "browser",
      label: "example.com",
      pane: "a",
      url: "https://www.example.com/a/",
    });
  });

  // 存档是不可信输入：旧版本可能存过一个现在看不上的协议，而那个串会被塞进 iframe。
  it("地址认不出就丢掉这条标签，不留空壳", () => {
    for (const url of ["javascript:alert(1)", "./a.md", "", "/api/fs/raw?cwd=/w"]) {
      const parsed = parseRightTabs({ cwd: "/w", tabs: [{ id: "browser-a", kind: "browser", pane: "a", url }] });
      expect(parsed!.tabs, url).toHaveLength(0);
    }
  });

  it("刷新后接回浏览器标签（连同地址）", () => {
    const out = restoreTabs(
      state({ tabs: [{ id: "browser-a", kind: "browser", label: "example.com", pane: "a", url: "https://example.com/" }] }),
      { activeSession: null, label },
    )!;
    expect(out.tabs[0]).toMatchObject({ kind: "browser", url: "https://example.com/", label: "example.com" });
  });
});

describe("loadRightTabsAny", () => {
  it("cwd 不匹配也读得到原存档（用于判断「存在但属于别的目录」）", () => {
    localStorage.clear();
    const scope = rightTabsScope("/w", "s1");
    saveRightTabs(scope, state());
    expect(loadRightTabs(scope, "/other")).toBeNull();
    expect(loadRightTabsAny(scope)?.cwd).toBe("/w");
  });
});
