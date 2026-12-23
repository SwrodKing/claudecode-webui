import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChatPane } from "./ChatPane";
import { HISTORY_LOADING_DELAY_MS } from "./HistoryLoading";
import { useAppStore } from "../../store/useAppStore";
import { typeInto } from "../../test/composerInput";
import { askConfirm } from "../common/SystemDialogs";
import type { ConversationInfo, SessionInfo } from "../../transport/types";
import { resetBusyEnterCache, setBusyEnter } from "../../lib/busyEnter";
import { resetLinkOpenCache, setLinkOpen } from "../../lib/linkOpen";
import { useSidebarStore } from "../../store/useSidebarStore";
import { resetFileRefCache } from "../../lib/fileRef";

vi.mock("../common/SystemDialogs", () => ({ askConfirm: vi.fn(), askPrompt: vi.fn() }));

function conv(over: Partial<ConversationInfo> = {}): ConversationInfo {
  return {
    id: "c1",
    cwd: "/data/ws",
    title: "",
    created_at: "2026-01-01T00:00:00Z",
    last_active: "2026-01-01T00:00:00Z",
    messages: 0,
    archived: false,
    live: true,
    ...over,
  };
}

function session(id: string): SessionInfo {
  return { id, cwd: "/data/ws", state: "idle" };
}

function setup(activeId: string | null, conversations: ConversationInfo[], sessions: SessionInfo[] = []) {
  useAppStore.setState({
    activeId,
    conversations,
    sessions,
    items: {},
    perms: {},
    inits: {},
    states: {},
    conns: {},
    usage: {},
    starting: false,
    currentWorkspace: "/data/ws",
    workspaces: [{ path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" }],
  } as never);
  const { container } = render(
    <ChatPane
      onToggleSidebar={() => {}}
      onAddWorkspace={() => {}}
      rightOpen={false}
      onToggleRight={() => {}}
    />,
  );
  return { container };
}

beforeEach(() => {
  useAppStore.setState({ settings: null } as never);
  useSidebarStore.setState({ openTerminalRequests: [] });
  vi.mocked(askConfirm).mockReset();
  // 「繁忙时的发送行为」是模块级缓存的偏好：每个用例从默认的「排队」开始。
  localStorage.removeItem("ccweb-busy-enter");
  resetBusyEnterCache();
  // 「链接在侧栏打开」同理：默认开。
  localStorage.removeItem("ccweb-link-open");
  resetLinkOpenCache();
});

describe("ChatPane 新对话布局", () => {
  // 点了「新对话」后 activeId 已经有了，但一条消息都没发：仍然要居中，
  // 并且保留工作区选择器（否则新建后布局立刻变成贴底、选择器消失）。
  it("刚建的空会话也用居中布局并显示工作区选择器", () => {
    setup("c1", [conv({ messages: 0 })], [session("c1")]);
    expect(screen.getByRole("button", { name: "工作区" })).toBeInTheDocument();
    // 居中页的品牌区只有一句口号：工作区已就绪时不再挂副标题
    // （「输入消息即可开始」已经在输入框的占位符里）。
    expect(screen.getByText("前往思想前沿")).toBeInTheDocument();
    expect(screen.queryByText(/输入消息即可开始新的对话/)).not.toBeInTheDocument();
    expect(screen.queryByText(/授权一个目录作为工作区/)).not.toBeInTheDocument();
  });

  it("没有会话时同样是居中布局", () => {
    setup(null, []);
    expect(screen.getByRole("button", { name: "工作区" })).toBeInTheDocument();
  });

  // 新对话页的工作区胶囊换工作区时带草稿走（对齐 DSH 的 `selectWorkspace`）：
  // 与侧栏「+」同一个 `startConversationIn`，但必须带上 `carryDraft: true`。
  it("工作区胶囊选另一个目录时带 carryDraft 调 startConversationIn", () => {
    const startConversationIn = vi.fn(async () => {});
    setup(null, []);
    act(() => {
      useAppStore.setState({
        startConversationIn: startConversationIn as never,
        workspaces: [
          { path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" },
          { path: "/data/other", name: "other", created_at: "2026-01-01T00:00:00Z" },
        ] as never,
      } as never);
    });
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /other/ }));
    expect(startConversationIn).toHaveBeenCalledWith("/data/other", { carryDraft: true });
  });

  // 居中看的是**标题**（和下面的输入框同一条中轴），不是「图标 + 标题」整体：
  // 只让整体居中的话标题会被左侧图标推右半个图标宽。右侧那块等宽空位就是补偿。
  it("口号标题在中轴上，图标贴在它左侧并留出等宽空位", () => {
    setup("c1", [conv({ messages: 0 })], [session("c1")]);
    const row = screen.getByText("前往思想前沿").parentElement as HTMLElement;
    const [mark, , spacer] = Array.from(row.children) as HTMLElement[];
    expect(mark.tagName).toBe("IMG");
    expect(spacer.getAttribute("aria-hidden")).toBe("true");
    expect(spacer.style.width).toBe(mark.style.width);
  });

  // 历史对话的转录是异步拉回来的：items 暂时为空也不能当成新对话，
  // 否则每次点开旧对话都会先闪一下新对话页。
  it("有消息的对话不显示工作区选择器", () => {
    setup("c1", [conv({ messages: 4 })], [session("c1")]);
    expect(screen.queryByRole("button", { name: "工作区" })).not.toBeInTheDocument();
  });

  // 背景人像只在新对话页出现：它有消息时是噪音，而且消息区是滚动容器，
  // 绝对定位的背景会跟着内容跑。
  it("新对话页有人像点阵背景，有消息的对话没有", () => {
    setup("c1", [conv({ messages: 0 })], [session("c1")]);
    expect(screen.getByTestId("hero-dots")).toBeInTheDocument();
    cleanup();

    setup("c2", [conv({ id: "c2", messages: 4, title: "已有对话" })], [session("c2")]);
    expect(screen.queryByTestId("hero-dots")).not.toBeInTheDocument();
  });

  // 历史还在回放时**不能**用居中外壳：居中外壳把输入框摆在页面正中，回放一结束就切到
  // 贴底布局——用户打开一条旧对话时，输入框先出现在最上面、再「啪」地掉到最下面
  // （用户截图报的就是这个）。回放通常只有几十到一两百毫秒，那一跳比什么都显眼。
  it("历史回放期间用贴底布局，输入框不跑到最上面", () => {
    setup("c1", [conv({ messages: 4 })], [session("c1")]);
    act(() => {
      useAppStore.setState({ replayingHistory: { c1: true } } as never);
    });
    // 居中页的两件标志物都不该出现：品牌口号与工作区选择器。
    expect(screen.queryByText("前往思想前沿")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "工作区" })).not.toBeInTheDocument();
  });

  // 页头与标签页的标题必须跟这一页的名字走：新对话页**没有进程**（`session` 为 null），
  // 旧写法按「有没有进程」回落到品牌名，于是页头写着「Claude Code」、居中页面写着
  // 「新对话」，同一页两个名字（用户截图报过）。
  it("新对话页的页头与 document.title 都是「新对话」", () => {
    setup(null, []);
    expect(document.title).toBe("新对话");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("新对话");
    cleanup();

    // 刚点「新建对话」、还没发消息（有会话行与进程）也是同一结果。
    setup("c1", [conv({ messages: 0 })], [session("c1")]);
    expect(document.title).toBe("新对话");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("新对话");
  });

  // 贴底布局靠消息区那格 `flex-1` 把输入框推到底部。回放期间若把整块消息区都从
  // DOM 里拿掉（不只是不画内容），输入框会直接贴在页头下面——「打开历史对话，
  // 输入框跑到最上面」正是这么来的。所以回放期间**消息区占位必须在**。
  it("历史回放期间消息区仍然占位（否则输入框贴到页头下面）", () => {
    const { container } = setup("c1", [conv({ messages: 4 })], [session("c1")]);
    const scroller = () => container.querySelector(".min-h-0.flex-1.overflow-hidden");
    expect(scroller()).not.toBeNull();
    act(() => {
      useAppStore.setState({ replayingHistory: { c1: true } } as never);
    });
    expect(scroller()).not.toBeNull();
    // 占位盒子里不画消息（不摆「开始新的对话」这句错话）。
    expect(screen.queryByText("开始新的对话")).toBeNull();
  });

  // 回放期间给一句话（`HistoryLoading`，延迟 200ms 才出现）：以前这段白等是
  // 彻底无声的——一条 6 MB 转录在端口通道上要等好几秒，界面上一个字都没有。
  it("历史回放期间挂上加载提示（过了阈值才显示）", () => {
    // fake timers 必须**在挂载之前**开：`HistoryLoading` 的定时器是在 mount 那一刻
    // 注册的，挂完再开只对之后的定时器生效，推进时间也点不着它（踩过一次）。
    // 用完立刻还原——`MessageList` 与滚动跟随都靠真实计时器。
    vi.useFakeTimers();
    try {
      setup("c1", [conv({ messages: 4 })], [session("c1")]);
      act(() => {
        useAppStore.setState({ replayingHistory: { c1: true } } as never);
      });
      // 刚挂载时不显示：快过阈值的回放不该闪一行字再消失。
      expect(screen.queryByTestId("history-loading")).toBeNull();
      // 也不该是 MessageList（items 为空时它会写「开始新的对话」这句错话）。
      expect(document.querySelector('[data-testid="message-scroller"]')).toBeNull();

      // 推进过阈值才出现——这一半才是「回放期间有话说」。
      act(() => {
        vi.advanceTimersByTime(HISTORY_LOADING_DELAY_MS + 10);
      });
      expect(screen.getByTestId("history-loading")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("回放结束后立刻换回消息列表，不留占位", async () => {
    setup("c1", [conv({ messages: 4 })], [session("c1")]);
    act(() => {
      useAppStore.setState({ replayingHistory: { c1: true } } as never);
    });
    act(() => {
      useAppStore.setState({ replayingHistory: {} } as never);
    });
    // 占位换回 MessageList：本用例的 items 是空的，所以落到的就是它的空态文案
    // （回放填了真实 items 时自然就是消息流，这里只钉「不再挂在 settling 上」）。
    await waitFor(() => expect(screen.getByText("开始新的对话")).toBeInTheDocument());
    expect(screen.queryByTestId("history-loading")).toBeNull();
  });

  // `starting` 的语义是「claude 进程在起」，界面据此写「正在启动 Claude…」（输入框
  // 与「新对话」按钮还会跟着禁用）。打开一条已停止的对话不 spawn，所以回放期间
  // **一个字都不该说**——用户截图报的就是「进入一条旧对话先显示正在启动 Claude…」。
  it("历史回放期间不写「正在启动 Claude…」，输入框照常可用", () => {
    setup("c1", [conv({ messages: 4 })], [session("c1")]);
    act(() => {
      useAppStore.setState({ replayingHistory: { c1: true }, starting: false } as never);
    });
    expect(screen.queryByText("正在启动 Claude…")).toBeNull();
    expect(screen.getByLabelText("消息输入框")).not.toBeDisabled();
  });
});

describe("ChatPane 指令菜单的技能来源", () => {
  /**
   * 把磁盘技能预置进 store 的缓存。
   *
   * 预置之后 `loadDiskSkills` 会在缓存那一层直接返回（`diskSkills[cwd] !== undefined`），
   * 不打任何请求——测试环境里本来也没有 `fetch`。
   */
  const seed = (cwd: string, skills: { name: string; description?: string }[]) => {
    useAppStore.setState({ diskSkills: { [cwd]: skills } } as never);
  };
  /** 打开 `/` 菜单并读回候选里的技能名（不含三条内置）。 */
  const openAndReadNames = () => {
    typeInto("/");
    const list = screen.getByLabelText("指令候选");
    return [...list.querySelectorAll("li .font-mono")].map((n) => n.textContent?.replace(/^\//, "") ?? "");
  };

  // 回归：`init` 要等进程起来才有，而新对话页与刚打开的历史对话都还没有进程——
  // 那时菜单只剩三条内置，用户会以为技能丢了（实测截图报的就是这个）。
  it("没有 initialize 回包时，用磁盘上读到的技能兜底", () => {
    seed("/data/ws", [
      { name: "vue-best-practices", description: "Vue guidance" },
      { name: "vue-testing-best-practices", description: "Vue testing" },
    ]);
    setup("c1", [conv({ messages: 0 })], [session("c1")]);

    const names = openAndReadNames();
    expect(names).toEqual(
      expect.arrayContaining(["compact", "context", "usage", "vue-best-practices", "vue-testing-best-practices"]),
    );
    // 指令仍然在前（与 DSH 一致），技能在后面。
    expect(names.indexOf("compact")).toBeLessThan(names.indexOf("vue-best-practices"));
  });

  it("有 initialize 回包时以 CLI 为准，磁盘那份不参与", () => {
    seed("/data/ws", [{ name: "disk-only-skill", description: "" }]);
    setup("c1", [conv({ messages: 4 })], [session("c1")]);
    act(() => {
      useAppStore.setState({
        inits: { c1: { commands: [{ name: "cli-skill", description: "" }] } },
      } as never);
    });

    const names = openAndReadNames();
    expect(names).toContain("cli-skill");
    expect(names).not.toContain("disk-only-skill");
  });
});

// 对话里链接的去处由「设置 → 通用 → 链接在侧栏打开」决定：开（默认）走右侧栏的
// 浏览器标签，关掉退回浏览器新标签页（这条功能之前的行为）。
// 移动端右侧栏是默认收起的抽屉：改动卡点一行必须「先登记请求、再打开侧栏」，
// 只登记不打开的话 `RightSidebarDock` 不挂载、请求没人消费，点了毫无反应（用户报过）。
describe("ChatPane 轮末改动卡", () => {
  function setViewport(width: number) {
    Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  }

  function seedTerminalRequest() {
    useSidebarStore.setState({
      cwd: "/data/ws",
      openTerminalRequests: [{ sessionId: "c1", terminalId: "t-1", seq: 1 }],
    });
    useAppStore.setState({
      activeId: "c1",
      conversations: [conv({ messages: 1 })],
      sessions: [session("c1")],
      items: { c1: [{ id: "u1", seq: 0, ts: 1, kind: "user", text: "hi", streaming: false }] },
      perms: {},
      inits: {},
      states: { c1: "ready" },
      conns: {},
      usage: {},
      starting: false,
      replayingHistory: {},
      currentWorkspace: "/data/ws",
      workspaces: [{ path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" }],
    } as never);
  }

  it("停靠态（宽屏）下模型打开终端时右侧栏收着会自动展开", async () => {
    const original = window.innerWidth;
    setViewport(1200);
    try {
      seedTerminalRequest();
      const onToggleRight = vi.fn();
      render(
        <ChatPane onToggleSidebar={() => {}} onAddWorkspace={() => {}} rightOpen={false} onToggleRight={onToggleRight} />,
      );
      await waitFor(() => expect(onToggleRight).toHaveBeenCalledTimes(1));
    } finally {
      setViewport(original);
    }
  });

  it("移动窄屏（浮层态）下模型打开终端时不自动展开右侧栏，请求留在队列里", async () => {
    const original = window.innerWidth;
    setViewport(390);
    try {
      seedTerminalRequest();
      const onToggleRight = vi.fn();
      render(
        <ChatPane onToggleSidebar={() => {}} onAddWorkspace={() => {}} rightOpen={false} onToggleRight={onToggleRight} />,
      );
      // 等一轮宏任务确认 effect 已经跑过，依然没有触发展开。
      await act(async () => {});
      expect(onToggleRight).not.toHaveBeenCalled();
      expect(useSidebarStore.getState().openTerminalRequests).toHaveLength(1);
    } finally {
      setViewport(original);
    }
  });
  it("点改动卡：登记本轮改动请求并打开右侧栏", async () => {
    useSidebarStore.setState({ openRequest: null, openUrlRequest: null, openReviewRequest: null, cwd: "/data/ws" });
    useAppStore.setState({
      activeId: "c1",
      conversations: [conv({ messages: 2 })],
      sessions: [session("c1")],
      items: {
        c1: [
          { id: "u1", seq: 0, ts: 1, kind: "user", text: "改一下", streaming: false },
          {
            id: "t1",
            seq: 1,
            ts: 2,
            kind: "tool",
            toolUseId: "tu1",
            name: "Write",
            input: { file_path: "/data/ws/a.ts", content: "x\n" },
            result: "ok",
            doneAt: 3,
          },
          { id: "a1", seq: 2, ts: 4, kind: "assistant", text: "改好了", streaming: false },
        ],
      },
      perms: {},
      inits: {},
      states: { c1: "ready" },
      conns: {},
      usage: {},
      starting: false,
      replayingHistory: {},
      currentWorkspace: "/data/ws",
      workspaces: [{ path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" }],
    } as never);
    const onToggleRight = vi.fn();
    render(
      <ChatPane onToggleSidebar={() => {}} onAddWorkspace={() => {}} rightOpen={false} onToggleRight={onToggleRight} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "查看本轮改动" }));
    expect(onToggleRight).toHaveBeenCalledTimes(1);
    expect(useSidebarStore.getState().openReviewRequest).toMatchObject({
      sessionId: "c1",
      path: "/data/ws/a.ts",
    });
  });
});

// 思考链里的改文件工具路径：本轮改动 review 不可用时（这里是历史轮）落成右侧栏
// 「编辑改动」标签——同样要「先登记请求、再打开侧栏」，否则移动端抽屉收着时点了没反应。
describe("ChatPane 思考链编辑路径", () => {
  it("进行中的轮：编辑路径登记编辑改动请求并打开右侧栏", async () => {
    useSidebarStore.setState({
      openRequest: null,
      openUrlRequest: null,
      openReviewRequest: null,
      openEditDiffRequest: null,
      cwd: "/data/ws",
    });
    useAppStore.setState({
      activeId: "c1",
      conversations: [conv({ messages: 3 })],
      sessions: [session("c1")],
      items: {
        c1: [
          { id: "u1", seq: 0, ts: 1, kind: "user", text: "改一下", streaming: false },
          {
            id: "t1",
            seq: 1,
            ts: 2,
            kind: "tool",
            toolUseId: "tu1",
            name: "Edit",
            input: { file_path: "/data/ws/a.ts", old_string: "a", new_string: "a\nb" },
            result: "ok",
            doneAt: 3,
          },
          { id: "a1", seq: 2, ts: 4, kind: "assistant", text: "正在继续", streaming: true },
        ],
      },
      perms: {},
      inits: {},
      states: { c1: "busy" },
      conns: {},
      usage: {},
      starting: false,
      replayingHistory: {},
      currentWorkspace: "/data/ws",
      workspaces: [{ path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" }],
    } as never);
    const onToggleRight = vi.fn();
    render(
      <ChatPane onToggleSidebar={() => {}} onAddWorkspace={() => {}} rightOpen={false} onToggleRight={onToggleRight} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "查看 a.ts 的本次改动" }));
    expect(onToggleRight).toHaveBeenCalledTimes(1);
    expect(useSidebarStore.getState().openEditDiffRequest).toMatchObject({
      sessionId: "c1",
      toolUseId: "tu1",
      itemId: "t1",
      path: "/data/ws/a.ts",
    });
  });
});

describe("ChatPane 正文链接的去处", () => {
  function setupLink() {
    useSidebarStore.setState({ openRequest: null, openUrlRequest: null, cwd: "/data/ws" });
    useAppStore.setState({
      activeId: "c1",
      conversations: [conv({ messages: 2 })],
      sessions: [session("c1")],
      items: {
        c1: [
          { id: "u1", seq: 0, ts: 1, kind: "user", text: "看这条", streaming: false },
          { id: "a1", seq: 1, ts: 2, kind: "assistant", text: "见 [文档](https://example.com/a)", streaming: false },
        ],
      },
      perms: {},
      inits: {},
      states: { c1: "ready" },
      conns: {},
      usage: {},
      starting: false,
      // 历史回放那一档是**跨用例残留**的（store 是模块级的，别的用例会把它置真）：
      // 留着的话消息区只画占位、不画正文，这条用例就点不到链接。
      replayingHistory: {},
      currentWorkspace: "/data/ws",
      workspaces: [{ path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" }],
    } as never);
    const onToggleRight = vi.fn();
    render(
      <ChatPane onToggleSidebar={() => {}} onAddWorkspace={() => {}} rightOpen={false} onToggleRight={onToggleRight} />,
    );
    return { onToggleRight };
  }

  it("默认：点正文链接登记「在浏览器打开」的请求，并打开右侧栏", () => {
    const { onToggleRight } = setupLink();
    fireEvent.click(screen.getByText("文档"));
    expect(useSidebarStore.getState().openUrlRequest?.url).toBe("https://example.com/a");
    expect(onToggleRight).toHaveBeenCalled();
  });

  it("关掉开关：不登记请求、也不开侧栏，交回浏览器", () => {
    setLinkOpen("browser");
    const { onToggleRight } = setupLink();
    fireEvent.click(screen.getByText("文档"));
    expect(useSidebarStore.getState().openUrlRequest).toBeNull();
    expect(onToggleRight).not.toHaveBeenCalled();
  });
});

describe("ChatPane 回答正文里的文件引用", () => {
  it("行内代码里的工作区文件点击后登记打开请求并打开右侧栏", async () => {
    resetFileRefCache();
    useSidebarStore.setState({ openRequest: null, cwd: "/data/ws" });
    useAppStore.setState({
      activeId: "c1",
      conversations: [conv({ messages: 3 })],
      sessions: [session("c1")],
      items: {
        c1: [
          { id: "u1", seq: 0, ts: 1, kind: "user", text: "写个文档", streaming: false },
          {
            id: "t1",
            seq: 1,
            ts: 2,
            kind: "tool",
            toolUseId: "tu1",
            name: "Write",
            input: { file_path: "/data/ws/docs/guide.md", content: "# 指南\n" },
            result: "ok",
            doneAt: 3,
          },
          { id: "a1", seq: 2, ts: 4, kind: "assistant", text: "已经写好 `docs/guide.md`。", streaming: false },
        ],
      },
      perms: {},
      inits: {},
      states: { c1: "ready" },
      conns: {},
      usage: {},
      starting: false,
      replayingHistory: {},
      currentWorkspace: "/data/ws",
      workspaces: [{ path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" }],
    } as never);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/fs/stat")) {
        return new Response(JSON.stringify({ path: "docs/guide.md", dir: false, size: 10, mtime: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    try {
      const onToggleRight = vi.fn();
      render(
        <ChatPane onToggleSidebar={() => {}} onAddWorkspace={() => {}} rightOpen={false} onToggleRight={onToggleRight} />,
      );
      fireEvent.click(await screen.findByRole("button", { name: "在右侧栏预览 docs/guide.md" }));
      expect(useSidebarStore.getState().openRequest?.path).toBe("docs/guide.md");
      expect(onToggleRight).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("本轮改动的代码文件不会自动变成可点引用", async () => {
    resetFileRefCache();
    useSidebarStore.setState({ openRequest: null, cwd: "/data/ws" });
    useAppStore.setState({
      activeId: "c1",
      conversations: [conv({ messages: 3 })],
      sessions: [session("c1")],
      items: {
        c1: [
          { id: "u1", seq: 0, ts: 1, kind: "user", text: "改一下", streaming: false },
          {
            id: "t1",
            seq: 1,
            ts: 2,
            kind: "tool",
            toolUseId: "tu1",
            name: "Write",
            input: { file_path: "/data/ws/src/a.ts", content: "export const a = 1;\n" },
            result: "ok",
            doneAt: 3,
          },
          { id: "a1", seq: 2, ts: 4, kind: "assistant", text: "已经改好 `src/a.ts`。", streaming: false },
        ],
      },
      perms: {},
      inits: {},
      states: { c1: "ready" },
      conns: {},
      usage: {},
      starting: false,
      replayingHistory: {},
      currentWorkspace: "/data/ws",
      workspaces: [{ path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" }],
    } as never);
    render(
      <ChatPane onToggleSidebar={() => {}} onAddWorkspace={() => {}} rightOpen={false} onToggleRight={() => {}} />,
    );
    await screen.findByText("已经改好");
    expect(screen.queryByRole("button", { name: /在右侧栏预览/ })).toBeNull();
    expect(screen.getByText("src/a.ts").tagName).toBe("CODE");
  });
});

describe("ChatPane 回合计时", () => {
  function setupTurn(state: "busy" | "ready") {
    useAppStore.setState({
      activeId: "c1",
      conversations: [conv({ messages: 1 })],
      sessions: [{ id: "c1", cwd: "/data/ws", state }],
      items: {
        c1: [{ id: "u1", seq: 0, ts: Date.now() - 5_000, kind: "user", text: "跑一下测试", streaming: false }],
      },
      perms: {},
      inits: {},
      states: { c1: state },
      conns: {},
      usage: {},
      starting: false,
      currentWorkspace: "/data/ws",
      workspaces: [{ path: "/data/ws", name: "ws", created_at: "2026-01-01T00:00:00Z" }],
    } as never);
    render(
      <ChatPane
        onToggleSidebar={() => {}}
          onAddWorkspace={() => {}}
        rightOpen={false}
        onToggleRight={() => {}}
      />,
    );
  }

  it("工作中显示「少女祈祷中」与已进行时间", () => {
    setupTurn("busy");
    expect(screen.getByText("少女祈祷中")).toBeInTheDocument();
    expect(screen.getByText("5s")).toBeInTheDocument();
  });

  it("空闲时不显示计时行", () => {
    setupTurn("ready");
    expect(screen.queryByText("少女祈祷中")).not.toBeInTheDocument();
  });

  // 底栏那行操作提示必须与「繁忙时的发送行为」一致：偏好在哪一档、Enter 投递哪一档。
  // 写反了用户照着提示按，得到的是相反的结果（而且不会报错）。
  it("底栏提示跟着发送行为：默认排队", () => {
    setupTurn("busy");
    expect(screen.getByText("Enter 排队 · Ctrl+Enter 立即插话")).toBeInTheDocument();
  });

  it("底栏提示跟着发送行为：偏好插话时两档互换", () => {
    setBusyEnter("steer");
    setupTurn("busy");
    expect(screen.getByText("Enter 插话 · Ctrl+Enter 排队")).toBeInTheDocument();
    expect(screen.queryByText("Enter 排队 · Ctrl+Enter 立即插话")).toBeNull();
  });

  // 手机上底栏只剩用量：左边那格操作提示整格不渲染（`hidden sm:inline`），否则
  // 「只有一段小字 + 用量挤在角落」两头都不好看。这里锁住「它带 `hidden sm:inline`」——
  // jsdom 不算媒体查询，那正是能钉的地方；顺带确认用量那格没有被一起收掉。
  it("手机上不显示操作提示，用量那句仍在", () => {
    setupTurn("ready");
    const hint = screen.getByText("Enter 发送 · Shift+Enter 换行");
    expect(hint.className).toContain("hidden");
    expect(hint.className).toContain("sm:inline");
    // 没有 usage 快照时用量那块退化成纯文字（`summaryText`：轮数 / 事件数），仍是底栏
    // 唯一还看得见的内容。
    expect(screen.getByText("1 轮")).toBeInTheDocument();
  });
});

describe("ChatPane 没有连接横幅", () => {
  // 打开一条对话不再起进程（见 store 的 `openConversation`），所以「连不上」不是这一页
  // 会遇到的常态：进程要么在发消息时刚起、要么压根没起。`closed` 是「这条对话的进程
  // 没在跑」——那是正常状态，不是错误，界面不该为它出红条 + 「重连」按钮。
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["connecting", "reconnecting", "failed", "closed"])("连接状态 %s 都不出横幅", (state) => {
    setup("c1", [conv({ messages: 2 })], [session("c1")]);
    act(() => {
      useAppStore.setState({ conns: { c1: { state, attempt: 3 } } } as never);
    });
    expect(screen.queryByRole("button", { name: /重连/ })).toBeNull();
    expect(screen.queryByText(/连接已关闭/)).toBeNull();
    expect(screen.queryByText(/重试 .* 次仍未成功/)).toBeNull();
  });

  // 进程没在跑时发送必须**可点**：点下去 store 会先 startSession 再发。
  // 按连接状态禁用等于「永远发不出第一条消息」。
  it("没有连接时输入框仍可用（发送时才起进程）", () => {
    setup("c1", [conv({ messages: 2 })], []);
    const box = screen.getByLabelText("消息输入框");
    // contentEditable 的输入框没有 `disabled`，禁用态由 `aria-disabled` 表达。
    expect(box).not.toHaveAttribute("aria-disabled", "true");
    typeInto("你好");
    expect(screen.getByRole("button", { name: "发送" })).not.toBeDisabled();
  });
});

describe("ChatPane 跨对话审批横幅", () => {
  // 标题是首条用户消息（最长 48 字），而横幅是单行。整句一起 truncate 时手机上
  // 看到的是「「工作区内修改模式的bash审批还是太多了…」——固定文案被标题吃掉，
  // 横幅变成一句没说完的话。所以标题必须单独一段、可省略，前后文案不吃截断。
  it("长标题只省略标题本身，固定文案完整保留", () => {
    const long = "命令审批中不需要原样显示命令和描述，重复了，只需要一个";
    setup("c1", [conv({ id: "c1", messages: 2 })], [session("c1")]);
    act(() => {
      useAppStore.setState({
        conversations: [conv({ id: "c1", messages: 2 }), conv({ id: "c2", title: long })],
        attention: { c2: 1 },
      } as never);
    });
    // 固定文案在独立的 span 里，不跟着标题被截掉。
    expect(screen.getByText("」等待确认")).toBeInTheDocument();
    const title = screen.getByTitle(long);
    expect(title.className).toContain("truncate");
    expect(screen.getByRole("button", { name: "过去处理" })).toBeInTheDocument();
  });

  it("多条时只报条数与最近的那条", () => {
    setup("c1", [conv({ id: "c1", messages: 2 })], [session("c1")]);
    act(() => {
      useAppStore.setState({
        conversations: [conv({ id: "c1", messages: 2 }), conv({ id: "c2", title: "B" }), conv({ id: "c3", title: "A" })],
        attention: { c2: 1, c3: 2 },
      } as never);
    });
    expect(screen.getByText("2 个对话待确认 · 「")).toBeInTheDocument();
  });

  it("没有别处等确认时不渲染横幅", () => {
    setup("c1", [conv({ id: "c1", messages: 2 })], [session("c1")]);
    expect(screen.queryByRole("button", { name: "过去处理" })).toBeNull();
  });
});

describe("ChatPane 目录未授权", () => {
  // 这条对话的 cwd 不在任何已授权工作区里（测试期留下的、工作区被移除之后的历史）：
  // `POST /api/session` 必然 403，进程没起来，所以 `conns` 是空的（`idle`）。
  // 输入框若按「不在 open 就是在重连」显示，用户会一直等一件不会发生的事，
  // 而红条只在 failed / closed 出，从来不会出现——界面上没有任何可点的东西。
  function setupBlocked() {
    setup("c1", [conv({ cwd: "/tmp/gone", messages: 2 })], []);
    act(() => {
      useAppStore.setState({
        blocked: { c1: { cwd: "/tmp/gone", text: "该目录未授权，添加为工作区后才能继续对话" } },
      } as never);
    });
  }

  it("给一条带入口的黄条，不冒充断线", () => {
    setupBlocked();
    expect(screen.getByText(/该目录未授权/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /添加为工作区/ })).toBeInTheDocument();
    // 没有连接、也没有红条：那不是「连接已断开」这类状态。
    expect(screen.queryByText(/连接已关闭/)).not.toBeInTheDocument();
    expect(screen.queryByText(/重试 .* 次仍未成功/)).not.toBeInTheDocument();
  });

  it("输入框说真话：目录未授权，不说「正在重连…」", () => {
    setupBlocked();
    expect(screen.getByLabelText("消息输入框")).not.toHaveAttribute("aria-placeholder", "正在重连…");
    expect(screen.getByLabelText("消息输入框")).toHaveAttribute("aria-placeholder", "该目录未授权，添加为工作区后才能继续对话");
  });
});

describe("ChatPane 模型提问的收起", () => {
  function ask(over: Record<string, unknown> = {}) {
    return {
      request_id: "ask-1",
      tool_name: "AskUserQuestion",
      display_name: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "用哪个数据库？",
            header: "数据库",
            options: [{ label: "Postgres" }, { label: "SQLite" }],
          },
        ],
      },
      ...over,
    };
  }

  function setupAsk(p = ask()) {
    setup("c1", [conv({ messages: 2 })], [session("c1")]);
    act(() => {
      useAppStore.setState({ perms: { c1: [p] } } as never);
    });
  }

  // 浮层是 `absolute bottom-full` 盖在消息区上的，不占布局高度。收起只是把卡片自己
  // 变矮，被压在下面的那几行正文一行都露不出来——而「收起先读上面那段」正是它的目的。
  // 所以收起之后必须离开浮层、进文档流。
  it("收起后卡片离开浮层，正文不再被盖住", () => {
    setupAsk();
    const before = screen.getByRole("dialog", { name: "模型提问" });
    // 展开态在浮层里：祖先带 pointer-events-none（浮层不接收空白处的点击）。
    expect(before.closest(".pointer-events-none")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "收起提问" }));

    const after = screen.getByRole("dialog", { name: "模型提问" });
    expect(after.closest(".pointer-events-none")).toBeNull();
    // 收起态只剩标题行。
    expect(screen.getByText("模型提问")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("展开回到浮层，草稿不丢", () => {
    setupAsk();
    fireEvent.click(screen.getByRole("radio", { name: /SQLite/ }));
    fireEvent.click(screen.getByRole("button", { name: "收起提问" }));
    fireEvent.click(screen.getByRole("button", { name: "展开提问" }));
    expect(screen.getByRole("radio", { name: /SQLite/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("dialog", { name: "模型提问" }).closest(".pointer-events-none")).not.toBeNull();
  });

  // 审批卡不参与这一套：它没有「收起」这个动作，收起表也不该按它记账。
  it("非提问的审批仍在浮层里", () => {
    setup("c1", [conv({ messages: 2 })], [session("c1")]);
    act(() => {
      useAppStore.setState({
        perms: { c1: [{ request_id: "p1", tool_name: "Bash", display_name: "Bash", input: { command: "rm -rf /x" } }] },
      } as never);
    });
    expect(screen.getByText(/需要授权/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "模型提问" })).toBeNull();
  });
});

describe("ChatPane 跨提供商切模型", () => {
  // 地址与密钥在进程启动时固定：换提供商必须重启进程（同一对话 id），
  // 而重启会中断正在跑的一轮，所以选择之前要二次确认。
  const settings = {
    providers: [
      { id: "gw-a", name: "网关 A", models: ["deepseek"], model_meta: {} },
      { id: "gw-b", name: "网关 B", models: ["qwen"], model_meta: {} },
    ],
    selected: { provider: "gw-a", model: "deepseek", effort: "" },
  };

  function setupProviderSwitch(state: "busy" | "ready", answer: boolean) {
    const selectModel = vi.fn();
    setup(
      "c1",
      [conv({ messages: 2 })],
      [{ id: "c1", cwd: "/data/ws", state, provider: "gw-a", model: "deepseek" }],
    );
    act(() => {
      useAppStore.setState({ settings: settings as never, selectModel } as never);
    });
    // 确认框的答案要在点击之前就绪：点下去就会立刻 await 它。
    vi.mocked(askConfirm).mockResolvedValue(answer);
    // 模型菜单是两级：一级「模型」→ 二级里点另一家的模型。
    fireEvent.click(screen.getByRole("button", { name: "模型与推理等级" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /模型/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /qwen/ }));
    return selectModel;
  }

  it("确认前不动会话：取消就不发设置、不重启", async () => {
    const selectModel = setupProviderSwitch("ready", false);

    await waitFor(() => expect(askConfirm).toHaveBeenCalled());
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("确认之后才交给 store（同一 id 重启）", async () => {
    const selectModel = setupProviderSwitch("ready", true);

    await waitFor(() => expect(selectModel).toHaveBeenCalledWith("gw-b", "qwen", ""));
  });

  it("正在进行的一轮也照样确认，文案写明会被中断", async () => {
    setupProviderSwitch("busy", false);

    await waitFor(() => expect(askConfirm).toHaveBeenCalled());
    const options = vi.mocked(askConfirm).mock.calls[0][0];
    expect(String(options.message)).toContain("正在进行的一轮会被中断");
    expect(options.confirmText).toBe("重启并切换");
  });

  // 同一提供商内换模型是热切换（`set_model` 控制请求），不重启、不打断这一轮，
  // 所以不该弹确认框——多一次点击只会让人以为又要中断。
  it("同提供商换模型不弹确认，直接交给 store", async () => {
    const selectModel = vi.fn();
    const sameProvider = {
      providers: [{ id: "gw-a", name: "网关 A", models: ["deepseek", "deepseek-lite"], model_meta: {} }],
      selected: { provider: "gw-a", model: "deepseek", effort: "" },
    };
    setup(
      "c1",
      [conv({ messages: 2 })],
      [{ id: "c1", cwd: "/data/ws", state: "ready", provider: "gw-a", model: "deepseek" }],
    );
    act(() => {
      useAppStore.setState({ settings: sameProvider as never, selectModel } as never);
    });
    vi.mocked(askConfirm).mockResolvedValue(false);

    fireEvent.click(screen.getByRole("button", { name: "模型与推理等级" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /模型/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /deepseek-lite/ }));

    await waitFor(() => expect(selectModel).toHaveBeenCalledWith("gw-a", "deepseek-lite", ""));
    expect(askConfirm).not.toHaveBeenCalled();
  });
});

// 上下文窗口 / 最大输出是**进程启动参数**（`CLAUDE_CODE_MAX_CONTEXT_TOKENS` /
// `CLAUDE_CODE_MAX_OUTPUT_TOKENS`）。同一提供商内换模型走 `set_model` 热切换，进程
// 环境不跟着变，CLI 会一直按旧模型的窗口判断压缩、`modelUsage.contextWindow` 也照旧
// 报旧值——界面上的「已用 / 窗口」分母是老的。所以容量变了同样要重启。
describe("ChatPane 换模型时的容量重启", () => {
  const capacities = {
    providers: [
      {
        id: "gw-a",
        name: "网关 A",
        models: ["small", "big"],
        model_meta: {
          small: { name: "Small", context_window: 204_800, supports_image: false },
          big: { name: "Big", context_window: 1_048_576, supports_image: false },
        },
      },
    ],
    selected: { provider: "gw-a", model: "small", effort: "" },
  };

  function setupCapacity(state: "busy" | "ready", answer: boolean, model = "small") {
    const selectModel = vi.fn();
    setup(
      "c1",
      [conv({ messages: 2 })],
      [{ id: "c1", cwd: "/data/ws", state, provider: "gw-a", model }],
    );
    act(() => {
      useAppStore.setState({ settings: capacities as never, selectModel } as never);
    });
    vi.mocked(askConfirm).mockResolvedValue(answer);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理等级" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /模型/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Big/ }));
    return selectModel;
  }

  it("窗口变了要确认，取消就不换", async () => {
    const selectModel = setupCapacity("ready", false);

    await waitFor(() => expect(askConfirm).toHaveBeenCalled());
    expect(String(vi.mocked(askConfirm).mock.calls[0][0].message)).toContain("200K → 1M");
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("确认之后才交给 store", async () => {
    const selectModel = setupCapacity("ready", true);

    await waitFor(() => expect(selectModel).toHaveBeenCalledWith("gw-a", "big", ""));
  });

  it("进行中也照样确认，文案写明会被中断", async () => {
    setupCapacity("busy", false);

    await waitFor(() => expect(askConfirm).toHaveBeenCalled());
    const options = vi.mocked(askConfirm).mock.calls[0][0];
    expect(options.title).toBe("切换模型");
    expect(String(options.message)).toContain("正在进行的一轮会被中断");
    expect(options.confirmText).toBe("重启并切换");
  });
});

// 窗口是进程启动参数，CLI 报的 `modelUsage.contextWindow` 会一直是**进程启动时那个
// 模型**的窗口。同一提供商内热切换之后，界面上的分母必须跟着当前选中的模型走，
// 否则「换了模型，上下文占用还是按老窗口算」（用户报的就是这个）。
describe("ChatPane 上下文窗口的分母", () => {
  const settings = {
    providers: [
      {
        id: "gw-a",
        name: "网关 A",
        models: ["small", "big"],
        model_meta: {
          small: { name: "Small", context_window: 204_800, supports_image: false },
          big: { name: "Big", context_window: 1_048_576, supports_image: false },
        },
      },
    ],
    selected: { provider: "gw-a", model: "small", effort: "" },
  };

  function setupWindow(model: string, contextWindow: number) {
    setup("c1", [conv({ messages: 2 })], [{ id: "c1", cwd: "/data/ws", state: "ready", provider: "gw-a", model }]);
    act(() => {
      useAppStore.setState({
        settings: settings as never,
        // 快照里留着旧进程报的窗口（200K）：热切换之后 CLI 不会改口。
        usage: { c1: { contextTokens: 100_000, contextWindow } },
      } as never);
    });
    fireEvent.click(screen.getByRole("button", { name: /上下文占用/ }));
    return screen.getByRole("dialog", { name: "用量" });
  }

  it("CLI 报的旧窗口不会盖掉当前模型声明的窗口", () => {
    // 100000 / 1048576 ≈ 9.5% → 10%，而不是 100000 / 200000 = 50%。
    const panel = setupWindow("big", 200_000);
    expect(panel).toHaveTextContent("已用100K / 1M");
    expect(panel).toHaveTextContent("10%");
  });

  it("模型没声明窗口时仍用 CLI 报的", () => {
    setup("c1", [conv({ messages: 2 })], [{ id: "c1", cwd: "/data/ws", state: "ready", provider: "gw-a", model: "plain" }]);
    act(() => {
      useAppStore.setState({
        settings: {
          providers: [{ id: "gw-a", name: "网关 A", models: ["plain"], model_meta: { plain: { name: "Plain" } } }],
          selected: { provider: "gw-a", model: "plain", effort: "" },
        } as never,
        usage: { c1: { contextTokens: 100_000, contextWindow: 200_000 } },
      } as never);
    });
    fireEvent.click(screen.getByRole("button", { name: /上下文占用/ }));
    expect(screen.getByRole("dialog", { name: "用量" })).toHaveTextContent("已用100K / 200K");
  });
});

describe("ChatPane 切推理等级", () => {
  // `--effort` 只在进程启动时固定，切档位必须重启进程；重启会中断正在进行的一轮，
  // 所以和切提供商一样要二次确认。**不做「等这一轮结束自动重开」**：档位是全局设置，
  // 延迟重开是逐会话状态，两者一叠加，别的对话也会挂上「将在重开会话后生效」。
  const withEfforts = {
    providers: [
      {
        id: "gw-a",
        name: "网关 A",
        models: ["deepseek"],
        model_meta: { deepseek: { name: "DeepSeek", reasoning_efforts: ["low", "high"], supports_image: false } },
      },
    ],
    selected: { provider: "gw-a", model: "deepseek", effort: "high" },
  };

  function setupEffort(state: "busy" | "ready", answer: boolean, effort = "high") {
    const selectModel = vi.fn();
    setup(
      "c1",
      [conv({ messages: 2 })],
      [{ id: "c1", cwd: "/data/ws", state, provider: "gw-a", model: "deepseek", effort }],
    );
    act(() => {
      useAppStore.setState({ settings: withEfforts as never, selectModel } as never);
    });
    vi.mocked(askConfirm).mockResolvedValue(answer);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理等级" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /推理等级/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
    return selectModel;
  }

  it("取消就不改设置、不重启", async () => {
    const selectModel = setupEffort("ready", false);

    await waitFor(() => expect(askConfirm).toHaveBeenCalled());
    expect(selectModel).not.toHaveBeenCalled();
  });

  it("确认之后才交给 store", async () => {
    const selectModel = setupEffort("ready", true);

    await waitFor(() => expect(selectModel).toHaveBeenCalledWith("gw-a", "deepseek", "low"));
  });

  it("进行中也照样确认，文案写明会被中断", async () => {
    setupEffort("busy", false);

    await waitFor(() => expect(askConfirm).toHaveBeenCalled());
    const options = vi.mocked(askConfirm).mock.calls[0][0];
    expect(options.title).toBe("切换推理等级");
    expect(String(options.message)).toContain("正在进行的一轮会被中断");
    expect(options.confirmText).toBe("重启并切换");
  });

  // 档位没变时菜单里那一项已经是选中的，点了不重复提交、也不弹框。
  // 注意这里的设置页默认是 "high"、这条对话是 "low"：输入框读的是**这条对话**
  // 的档位（全局默认只决定新建对话），所以 Low 已经是选中项。
  it("档位没变就不弹确认", async () => {
    const selectModel = setupEffort("ready", false, "low");

    expect(selectModel).not.toHaveBeenCalled();
    expect(askConfirm).not.toHaveBeenCalled();
  });

  // 全局默认换了档位不会追着已有对话改：输入框显示的仍是这条对话自己的档位。
  it("设置页改了全局默认，已有对话仍显示自己的档位", () => {
    setupEffort("ready", false, "low");

    fireEvent.click(screen.getByRole("button", { name: "模型与推理等级" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /推理等级/ }));
    expect(screen.getByRole("menuitemradio", { name: "Low" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "High" }).getAttribute("aria-checked")).toBe("false");
  });

  // 同一提供商，但新模型不支持当前档位 → effort 回落到「默认」，这同样要重启进程。
  // 模型热切换是无感的，档位变了却会打断这一轮，不能让这条路绕过确认。
  it("同提供商换到不支持当前档位的模型也要确认", async () => {
    const selectModel = vi.fn();
    const mixed = {
      providers: [
        {
          id: "gw-a",
          name: "网关 A",
          models: ["deepseek", "plain"],
          model_meta: {
            deepseek: { name: "DeepSeek", reasoning_efforts: ["low", "high"], supports_image: false },
            plain: { name: "Plain", reasoning_efforts: [], supports_image: false },
          },
        },
      ],
      selected: { provider: "gw-a", model: "deepseek", effort: "high" },
    };
    setup(
      "c1",
      [conv({ messages: 2 })],
      [{ id: "c1", cwd: "/data/ws", state: "ready", provider: "gw-a", model: "deepseek", effort: "high" }],
    );
    act(() => {
      useAppStore.setState({ settings: mixed as never, selectModel } as never);
    });
    vi.mocked(askConfirm).mockResolvedValue(false);

    fireEvent.click(screen.getByRole("button", { name: "模型与推理等级" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /模型/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /plain/i }));

    await waitFor(() => expect(askConfirm).toHaveBeenCalled());
    expect(vi.mocked(askConfirm).mock.calls[0][0].title).toBe("切换推理等级");
    expect(selectModel).not.toHaveBeenCalled();
  });

  // 跨对话的「将在重开会话后生效」提示必须彻底消失：档位是全局设置，别的对话里
  // 那条提示说的是「这条对话的进程不是在这个档位下起的」，而它根本不是。
  it("底栏不再显示跨对话的档位提示", () => {
    setup(
      "c1",
      [conv({ messages: 2 })],
      [{ id: "c1", cwd: "/data/ws", state: "ready", provider: "gw-a", model: "deepseek", effort: "low" }],
    );
    act(() => {
      useAppStore.setState({ settings: withEfforts as never } as never);
    });
    expect(screen.queryByText(/推理等级将在重开会话后生效/)).toBeNull();
    expect(screen.queryByText(/本轮结束后按新的推理等级重开/)).toBeNull();
  });
});

describe("沙箱依赖缺失的提示", () => {
  // toast 只是「刚探测到」的一次性回执，用户关掉页面再进来就看不到了；
  // 而「工作区内修改这个档位怎么没了」是每次都要面对的事实，所以顶部那条横幅
  // 必须常驻（只要 sandbox.available 是 false 就渲染）。
  it("探测到依赖不可用时在页面顶部挂一条常驻横幅", () => {
    useAppStore.setState({
      sandbox: { available: false, path: "", version: "", managed: false, dir: "/data/sandbox", note: "未安装 bubblewrap" },
    } as never);
    setup("c1", [conv({ messages: 1 })], [session("c1")]);
    expect(screen.getByText(/未安装命令沙箱依赖 bubblewrap/)).toBeInTheDocument();
  });

  it("依赖可用时不渲染那条横幅", () => {
    useAppStore.setState({
      sandbox: { available: true, path: "/data/sandbox/bwrap", version: "bubblewrap 0.8.0", managed: true, dir: "/data/sandbox", note: "" },
    } as never);
    setup("c1", [conv({ messages: 1 })], [session("c1")]);
    expect(screen.queryByText(/未安装命令沙箱依赖/)).toBeNull();
  });
});

describe("托管运行时缺失的提示", () => {
  // 与沙箱那条同一个理由：内置浏览器与 Office 的工具还在列表里，调用时才报
  // 「找不到 node」。不挂一条常驻横幅，用户只会以为工具坏了，而真相是
  // 「环境少了一块、去设置里装一次就好」。
  it("运行时缺失时挂常驻横幅", () => {
    useAppStore.setState({ runtimesMissing: true, runtimesOutdated: false } as never);
    setup("c1", [conv({ messages: 1 })], [session("c1")]);
    expect(screen.getByText(/托管运行时未安装（Node\.js \/ Python）/)).toBeInTheDocument();
  });

  // 升级 ccweb 后钉的版本变了、旧托管版本还在：横幅要说「需要更新」，不能说「未安装」。
  it("只有旧版本时横幅说需要更新", () => {
    useAppStore.setState({ runtimesMissing: true, runtimesOutdated: true } as never);
    setup("c1", [conv({ messages: 1 })], [session("c1")]);
    expect(screen.getByText(/本应用升级后，部分托管运行时需要更新/)).toBeInTheDocument();
    expect(screen.queryByText(/托管运行时未安装/)).toBeNull();
  });

  it("运行时就绪时不渲染那条横幅", () => {
    useAppStore.setState({ runtimesMissing: false, runtimesOutdated: false } as never);
    setup("c1", [conv({ messages: 1 })], [session("c1")]);
    expect(screen.queryByText(/托管运行时未安装/)).toBeNull();
  });
});
