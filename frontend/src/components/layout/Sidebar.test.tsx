import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Sidebar } from "./Sidebar";
import { useAppStore } from "../../store/useAppStore";
import { resetHiddenFeaturesCache } from "../../lib/sidebarFeatures";
import { resetExpandedCache } from "../../lib/workspaceExpand";
import { askConfirm } from "../common/SystemDialogs";

// 二次确认统一走 askConfirm：这里只关心「有没有先问、确认后才动手」，
// 弹窗本身的渲染由 SystemDialogs.test 覆盖。
vi.mock("../common/SystemDialogs", () => ({ askConfirm: vi.fn(), askPrompt: vi.fn() }));

function renderSidebar(over: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  return render(
    <Sidebar
      onToggleCollapse={() => {}}
      onOpenSettings={() => {}}
      onAddWorkspace={() => {}}
      onOpenFeature={() => {}}
      {...over}
    />,
  );
}

describe("Sidebar 品牌区", () => {
  beforeEach(() => {
    useAppStore.setState({ conversations: [], workspaces: [], currentWorkspace: "", activeId: null });
  });

  // 点标题/logo 会新建对话太容易误触：品牌区只做标识，「新对话」是独立按钮。
  it("品牌区不是按钮，点了不会新建会话", () => {
    renderSidebar();
    const brand = screen.getByText("Claude Code");
    expect(brand.closest("button")).toBeNull();
    expect(screen.queryByText("CONSOLE")).toBeNull();
  });
});

describe("Sidebar 独立 Web 入口", () => {
  /** 在 head 里挂 <base href>，测试完删掉。 */
  function setBase(href: string) {
    const el = document.createElement("base");
    el.setAttribute("href", href);
    document.head.appendChild(el);
    return () => el.remove();
  }

  /** 模拟「页面在飞牛桌面 iframe 里」（jsdom 里 parent === window）。 */
  function inFrame() {
    const original = window.parent;
    Object.defineProperty(window, "parent", { value: {}, configurable: true });
    return () => Object.defineProperty(window, "parent", { value: original, configurable: true });
  }

  beforeEach(() => {
    useAppStore.setState({ conversations: [], workspaces: [], currentWorkspace: "", activeId: null, info: null });
  });

  it("iframe + 网关前缀：页头是一颗指向 <origin><baseurl> 的新标签链接", () => {
    const base = setBase("/app/ClaudeCode/");
    const frame = inFrame();
    try {
      renderSidebar();
      const link = screen.getByRole("link", { name: "在新标签页独立打开" });
      expect(link).toHaveAttribute("href", `${window.location.origin}/app/ClaudeCode`);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    } finally {
      frame();
      base();
    }
  });

  it("不在 iframe 里（独立 Web / App WebView）：不摆这颗按钮", () => {
    const base = setBase("/app/ClaudeCode/");
    try {
      renderSidebar();
      expect(screen.queryByRole("link", { name: "在新标签页独立打开" })).toBeNull();
    } finally {
      base();
    }
  });

  it("飞牛 App 内（UA 带 App 标识）即使被嵌进 iframe 也不摆", () => {
    const base = setBase("/app/ClaudeCode/");
    const frame = inFrame();
    const ua = navigator.userAgent;
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Linux; Android 14) FNOS/1.2.3",
      configurable: true,
    });
    try {
      renderSidebar();
      expect(screen.queryByRole("link", { name: "在新标签页独立打开" })).toBeNull();
    } finally {
      Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
      frame();
      base();
    }
  });

  it("TCP 直连通道不摆（没有网关前缀，跳过去只会 404）", () => {
    const base = setBase("/app/ClaudeCode/");
    const frame = inFrame();
    useAppStore.setState({ info: { channel: "tcp" } as never });
    try {
      renderSidebar();
      expect(screen.queryByRole("link", { name: "在新标签页独立打开" })).toBeNull();
    } finally {
      frame();
      base();
    }
  });

  it("没有网关前缀（没注入 <base>）不摆", () => {
    const frame = inFrame();
    try {
      renderSidebar();
      expect(screen.queryByRole("link", { name: "在新标签页独立打开" })).toBeNull();
    } finally {
      frame();
    }
  });

  it("收起态侧栏同样给出这颗入口", () => {
    const base = setBase("/app/ClaudeCode/");
    const frame = inFrame();
    try {
      renderSidebar({ collapsed: true });
      const link = screen.getByRole("link", { name: "在新标签页独立打开" });
      expect(link).toHaveAttribute("href", `${window.location.origin}/app/ClaudeCode`);
    } finally {
      frame();
      base();
    }
  });
});

describe("Sidebar 自动化任务入口", () => {
  beforeEach(() => {
    useAppStore.setState({ conversations: [], workspaces: [], currentWorkspace: "", activeId: null });
  });

  // 自动化任务是「长期目标」类入口：和 DSH 一样放在历史记录之上（功能区）。
  // 它默认收在「更多」里（见 lib/sidebarFeatures.DEFAULT_HIDDEN），先固定回来。
  it("自动化任务排在历史记录之上，点击打开面板", () => {
    const onOpenFeature = vi.fn();
    renderSidebar({ onOpenFeature });
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定 自动化任务" }));

    const button = screen.getByRole("button", { name: "自动化任务" });
    fireEvent.click(button);
    expect(onOpenFeature).toHaveBeenCalledWith("schedules");

    const history = screen.getByRole("button", { name: "历史记录" });
    expect(button.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("Sidebar 历史记录入口", () => {
  beforeEach(() => {
    useAppStore.setState({ conversations: [], workspaces: [], currentWorkspace: "", activeId: null });
  });

  // 参照 DSH：功能入口在「新对话」与工作区之间的功能区，一行一个。
  it("历史记录在功能区（工作区上方），点击打开历史", () => {
    const onOpenFeature = vi.fn();
    renderSidebar({ onOpenFeature });

    const button = screen.getByRole("button", { name: "历史记录" });
    fireEvent.click(button);
    expect(onOpenFeature).toHaveBeenCalledWith("history");

    // DOM 顺序：历史记录必须排在「工作区」标题之前。
    const workspaces = screen.getByText("工作区");
    expect(button.compareDocumentPosition(workspaces) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("Sidebar 分组/排序/筛选菜单", () => {
  const cwd = "/w/demo";

  function seed() {
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      currentWorkspace: cwd,
      activeId: null,
      conversations: [
        {
          id: "c-live",
          cwd,
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 1,
          archived: false,
          live: false,
        },
        {
          id: "c-old",
          cwd,
          title: "会话乙",
          created_at: "",
          last_active: "2026-01-01T00:00:00Z",
          messages: 1,
          archived: true,
          live: false,
        },
      ],
    });
  }

  const openView = () => fireEvent.click(screen.getByLabelText("分组、排序与筛选"));

  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    seed();
  });

  it("菜单分三组，默认勾在按工作区 / 最近更新 / 隐藏已归档", () => {
    renderSidebar();
    openView();
    expect(screen.getByText("分组方式")).toBeInTheDocument();
    expect(screen.getByText("排序方式")).toBeInTheDocument();
    expect(screen.getByText("筛选会话")).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: "按工作区" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "最近更新" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "隐藏已归档" })).toHaveAttribute("aria-checked", "true");
  });

  it("切到「仅显示已归档」后只剩归档对话，选择落到 localStorage", () => {
    renderSidebar();
    expect(screen.getByText("会话甲")).toBeInTheDocument();
    expect(screen.queryByText("会话乙")).toBeNull();

    openView();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /仅显示已归档/ }));

    expect(screen.getByText("会话乙")).toBeInTheDocument();
    expect(screen.queryByText("会话甲")).toBeNull();
    expect(JSON.parse(localStorage.getItem("ccweb-sidebar-view") ?? "{}").archive).toBe("only");
  });

  it("切到「单列表」后不再有工作区分组行", () => {
    const { container } = renderSidebar();
    // 工作区分组行带着自己的路径（会话行没有这个标记）。
    expect(container.querySelector('[data-workspace="/w/demo"]')).not.toBeNull();

    openView();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "单列表" }));

    expect(container.querySelector('[data-workspace="/w/demo"]')).toBeNull();
    expect(screen.getByText("会话甲")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("ccweb-sidebar-view") ?? "{}").group).toBe("flat");
  });
});

describe("Sidebar 会话悬浮预览", () => {
  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: "/w/demo", name: "demo", last_used: "", exists: true }],
      currentWorkspace: "/w/demo",
      activeId: null,
      conversations: [
        {
          id: "c-hover",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: false,
        },
      ],
    });
  });

  it("鼠标悬停一会儿弹出概览：标题、路径与状态", async () => {
    vi.useFakeTimers();
    renderSidebar();
    const row = screen.getByText("会话甲").closest("button");
    expect(row).not.toBeNull();
    fireEvent.pointerEnter(row!, { pointerType: "mouse" });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    const tip = screen.getByRole("tooltip");
    expect(tip).toHaveTextContent("会话甲");
    expect(tip).toHaveTextContent("/w/demo");
    expect(tip).toHaveTextContent("2 条消息");
    expect(tip).toHaveTextContent("未运行");

    fireEvent.pointerLeave(row!);
    expect(screen.queryByRole("tooltip")).toBeNull();
    vi.useRealTimers();
  });

  // 工作区也要有概览（对齐 DSH）：悬停名字弹卡片，内容走 WorkspacePreview。
  it("悬停工作区弹出工作区概览", async () => {
    vi.useFakeTimers();
    const { container } = renderSidebar();
    const row = container.querySelector('[data-workspace="/w/demo"]');
    expect(row).not.toBeNull();
    fireEvent.pointerEnter(row!, { pointerType: "mouse" });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    const tip = screen.getByRole("tooltip");
    expect(tip).toHaveTextContent("demo");
    expect(tip).toHaveTextContent("/w/demo");
    expect(tip).toHaveTextContent("1 个对话");

    fireEvent.pointerLeave(row!);
    expect(screen.queryByRole("tooltip")).toBeNull();
    vi.useRealTimers();
  });
  // 分叉出来的对话：行上只有一个编号后缀（长标题会被截掉），完整来源在卡片里。
  it("分叉出来的对话在概览里说明来源", async () => {
    vi.useFakeTimers();
    useAppStore.setState({
      conversations: [
        {
          id: "c-src",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: false,
        },
        {
          id: "c-fork",
          cwd: "/w/demo",
          title: "会话甲（1）",
          created_at: "",
          last_active: "2026-01-02T01:00:00Z",
          messages: 2,
          archived: false,
          live: false,
          forked_from: "c-src",
        },
      ],
    });
    renderSidebar();
    const row = screen.getByText("会话甲（1）").closest("button");
    fireEvent.pointerEnter(row!, { pointerType: "mouse" });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(screen.getByRole("tooltip")).toHaveTextContent("分叉自：会话甲");
    vi.useRealTimers();
  });

  // 原对话不在列表里（删了 / 归档后被隐藏）：不显示那一行，别给一个点不开的来源。
  it("原对话不在列表时不显示来源那一行", async () => {
    vi.useFakeTimers();
    useAppStore.setState({
      conversations: [
        {
          id: "c-fork",
          cwd: "/w/demo",
          title: "会话甲（1）",
          created_at: "",
          last_active: "2026-01-02T01:00:00Z",
          messages: 2,
          archived: false,
          live: false,
          forked_from: "c-gone",
        },
      ],
    });
    renderSidebar();
    const row = screen.getByText("会话甲（1）").closest("button");
    fireEvent.pointerEnter(row!, { pointerType: "mouse" });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(screen.getByRole("tooltip")).not.toHaveTextContent("分叉自");
    vi.useRealTimers();
  });
});

describe("Sidebar 会话行的来源标记", () => {
  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: "/w/demo", name: "demo", last_used: "", exists: true }],
      currentWorkspace: "/w/demo",
      activeId: null,
      conversations: [],
    });
  });

  const renderWith = (extra: Partial<import("../../transport/types").ConversationInfo>) => {
    useAppStore.setState({
      conversations: [
        {
          id: "c-origin",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: false,
          ...extra,
        },
      ],
    });
    return renderSidebar();
  };

  it("普通对话两枚图标都不画", () => {
    const { container } = renderWith({});
    expect(container.querySelector('[data-origin="bot"]')).toBeNull();
    expect(container.querySelector('[data-origin="schedule"]')).toBeNull();
  });

  it("机器人对话画一枚机器人图标，说明带来源名", () => {
    const { container } = renderWith({ bot: "运维助手 · 运维群" });
    const mark = container.querySelector('[data-origin="bot"]');
    expect(mark).not.toBeNull();
    expect(mark).toHaveAttribute("aria-label", "来自聊天：运维助手 · 运维群");
    expect(container.querySelector('[data-origin="schedule"]')).toBeNull();
  });

  // 两个标记独立、可同时有：一条任务的对话同时绑在群里时，两者都要出现。
  it("机器人 + 自动化任务同时存在时两枚并排", () => {
    const { container } = renderWith({ bot: "运维助手 · 运维群", schedule: "每日巡检" });
    expect(container.querySelector('[data-origin="bot"]')).not.toBeNull();
    const sched = container.querySelector('[data-origin="schedule"]');
    expect(sched).not.toBeNull();
    expect(sched).toHaveAttribute("aria-label", "自动化任务：每日巡检");
  });
});

describe("Sidebar 会话行的管理入口", () => {
  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: "/w/demo", name: "demo", last_used: "", exists: true }],
      currentWorkspace: "/w/demo",
      activeId: null,
      conversations: [
        {
          id: "c-menu",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: false,
        },
      ],
    });
  });

  // 参照 DSH：右键会话行等同于点右上角那个「···」，不用先瞄准只有悬停才出现的按钮。
  it("右键会话行弹出与管理按钮相同的菜单", () => {
    const archiveConversation = vi.fn(async () => true);
    useAppStore.setState({ archiveConversation });

    renderSidebar();
    const more = screen.getByRole("button", { name: "管理对话 会话甲" });
    const row = more.parentElement!;
    // fireEvent 返回 false 表示 preventDefault 被调用过：浏览器原生右键菜单不能同时冒出来。
    expect(fireEvent.contextMenu(row)).toBe(false);

    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    expect(archiveConversation).toHaveBeenCalledWith("c-menu", true);
  });

  // 「⋯」与右键都要**循环开合**：菜单开着时再点同一颗 / 再右键同一行要收起来。
  // 写成 `setMenu({...})` 的版本只有「开」，第二下原地不动（用户报的就是这条）。
  it("再点一次「⋯」或再右键同一行都收起菜单", () => {
    renderSidebar();
    const more = screen.getByRole("button", { name: "管理对话 会话甲" });
    const row = more.parentElement!;

    fireEvent.click(more);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(more);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.contextMenu(row);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.contextMenu(row);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // 两套显示状态都靠 CSS：宽屏 + 鼠标时默认只露时间，悬停 / 聚焦 / 菜单打开时换成
  // 「⋯」；触屏（含平板，宽屏也算）没有 hover，「时间 + ⋯」常驻（归档 / 置顶只能
  // 从菜单点）。jsdom 不算媒体查询，只能钉住这一组类名，防止被改回「按宽度藏」
  // 或「悬停时按钮盖住标题」。
  it("宽屏+鼠标默认显示时间、悬停露出「⋯」；触屏（含平板）时间与「⋯」常驻", () => {
    renderSidebar();
    const more = screen.getByRole("button", { name: "管理对话 会话甲" });
    const actions = more.parentElement!;
    const row = actions.parentElement!;
    expect(row.className).toContain("group/session");
    expect(actions).toBe(row.lastElementChild);
    // `md-hover:` = 宽屏 **且** 有悬停指针。写成 `md:` 的话平板横屏（1024px）上
    // 这一组永远不出现——平板没有 hover，而那正是用户报的那条。
    expect(actions.className).toContain("md-hover:hidden");
    expect(actions.className).toContain("md-hover:group-hover/session:flex");

    // 归档 / 置顶与操作组同一份判据（`md-hover`）：触屏（含平板）不摆，
    // 那两件事在「⋯」菜单里点得到；一排塞三颗会把标题挤成一截。
    for (const name of ["归档 会话甲", "置顶 会话甲"]) {
      expect(screen.getByRole("button", { name }).className).toContain("hidden");
      expect(screen.getByRole("button", { name }).className).toContain("md-hover:inline-flex");
    }

    const time = row.querySelector("button .ml-auto");
    expect(time).not.toBeNull();
    expect(time!.className).toContain("md-hover:group-hover/session:hidden");

    // 点击（鼠标）后焦点会留在行内的 <button> 上：这里必须是 :focus-visible，
    // 用 :focus-within 的话鼠标移开后这一行还会挂着悬停态，要随便点别处才刷新。
    expect(actions.className).toContain("md-hover:group-has-focus-visible/session:flex");
    expect(actions.className).not.toContain("focus-within");
  });

  // 行内按钮即点即生效：归档不动转录，置顶只是列表偏好。
  it("行内的归档与置顶按钮直接改对话状态", () => {
    const archiveConversation = vi.fn(async () => true);
    const pinConversation = vi.fn(async () => true);
    useAppStore.setState({ archiveConversation, pinConversation });

    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "归档 会话甲" }));
    expect(archiveConversation).toHaveBeenCalledWith("c-menu", true);

    fireEvent.click(screen.getByRole("button", { name: "置顶 会话甲" }));
    expect(pinConversation).toHaveBeenCalledWith("c-menu", true);
  });

  // 同一颗图标承载两种语义（已归档是「取消归档」、未归档是「归档」），只靠 tooltip
  // 分不出来。已归档那一档用主题色，未归档保持灰色——两处（本侧栏与历史记录页）一致。
  it("「取消归档」用主题色，「归档」仍是灰色", () => {
    // 侧栏默认「隐藏已归档」，先切成全部可见，否则这一行根本不在列表里。
    localStorage.setItem("ccweb-sidebar-view", JSON.stringify({ group: "workspace", sort: "recent", archive: "all" }));
    useAppStore.setState({
      conversations: [
        {
          id: "c-menu",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: true,
          live: false,
        },
      ],
    });
    renderSidebar();

    const unarchive = screen.getByRole("button", { name: "取消归档 会话甲" });
    expect(unarchive.className).toContain("text-brand");
    expect(unarchive.className).toContain("hover:bg-brand/10");
    expect(unarchive.className).not.toContain("text-muted");

    // 回到未归档那一档：同一颗按钮换回灰色。
    act(() => {
      useAppStore.setState({
        conversations: [{ id: "c-menu", cwd: "/w/demo", title: "会话甲", created_at: "", last_active: "2026-01-02T00:00:00Z", messages: 2, archived: false, live: false }],
      });
    });
    const archive = screen.getByRole("button", { name: "归档 会话甲" });
    expect(archive.className).toContain("text-muted");
    expect(archive.className).not.toContain("text-brand");
  });

  // 「复制 Session ID」暂时下线（SHOW_COPY_SESSION_ID=false）：实现与「复制到剪贴板」的
  // 失败回落都还在，只是不在菜单里露出来。恢复时把开关改回 true，并把这个断言反过来。
  it("复制 Session ID 已下线，菜单里不出现", () => {
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /复制 Session ID/ })).toBeNull();
  });

  // 分叉：复制上下文到新会话，标题加自增编号便于在列表里区分（原对话一字不动）。
  // 为什么不是「（分叉）」：四个字的后缀在单行 truncate 上基本看不到（长标题它就没了），
  // 而且同一个源分叉两次会堆成「（分叉）（分叉）」。规则见 lib/forkTitle。
  it("菜单里的分叉会话带上自增编号标题", () => {
    const forkConversation = vi.fn(async () => true);
    useAppStore.setState({ forkConversation });

    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "分叉会话" }));
    expect(forkConversation).toHaveBeenCalledWith("c-menu", "会话甲（1）");
  });

  // 从一条已经带编号的对话再分叉：编号自增，而不是在整串后面再挂一个。
  it("对已分叉的对话再分叉时编号自增", () => {
    useAppStore.setState({
      conversations: [{ id: "c-menu", cwd: "/w/demo", title: "会话甲（1）", created_at: "", last_active: "2026-01-02T00:00:00Z", messages: 2, archived: false, live: false }],
    });
    const forkConversation = vi.fn(async () => true);
    useAppStore.setState({ forkConversation });

    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲（1）" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "分叉会话" }));
    expect(forkConversation).toHaveBeenCalledWith("c-menu", "会话甲（2）");
  });

  // 菜单里也有置顶（触屏唯一入口）。
  it("菜单里的置顶项可用", () => {
    const pinConversation = vi.fn(async () => true);
    useAppStore.setState({ pinConversation });

    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    expect(pinConversation).toHaveBeenCalledWith("c-menu", true);
  });

  // 「重启进程」只对已经起了进程的对话成立：没有进程时「重开」等于新建，那是另一件事。
  it("没有进程的对话不显示重启进程", () => {
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    expect(screen.queryByRole("menuitem", { name: "重启进程" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "结束进程" })).toBeNull();
  });

  // 进程没在跑时给「启动进程」：等同发送消息那一刻的 spawn——按这条对话记录里的
  // 模型 / 提供商 / 推理档位 / 权限档位起（`startSession` 走同一套优先级）。
  // 它不打断任何东西，所以**不弹二次确认**。
  it("没有进程的对话可以启动进程", async () => {
    const startSession = vi.fn(async () => true);
    useAppStore.setState({ startSession });

    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    const item = screen.getByRole("menuitem", { name: "启动进程" });
    // 与「重启 / 结束」同一类：动的是进程，不是列表属性。
    expect(item.className).toContain("text-brand");
    await act(async () => {
      fireEvent.click(item);
    });
    expect(startSession).toHaveBeenCalledWith("c-menu");
    expect(vi.mocked(askConfirm)).not.toHaveBeenCalled();
  });

  // 两条互斥：进程在跑时菜单里是「重启 / 结束」，没有「启动」。
  it("进程在跑时不显示启动进程", () => {
    useAppStore.setState({
      conversations: [
        {
          id: "c-menu",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: true,
        },
      ],
    });
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    expect(screen.queryByRole("menuitem", { name: "启动进程" })).toBeNull();
  });

  // 归档的对话不给启动：归档等价于杀进程，而且它点不进去（只弹「先取消归档」），
  // 起了也发不了消息，只是白占一个常驻槽位。
  it("已归档的对话不显示启动进程", () => {
    // 归档行只在「全部 / 仅已归档」筛选下渲染（默认是隐藏归档）。
    localStorage.setItem("ccweb-sidebar-view", JSON.stringify({ group: "workspace", sort: "recent", archive: "all" }));
    useAppStore.setState({
      conversations: [
        {
          id: "c-menu",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: true,
          live: false,
        },
      ],
    });
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    expect(screen.queryByRole("menuitem", { name: "启动进程" })).toBeNull();
  });

  // 起不来的原因要说得出口：目录未授权时 store 只写 `blocked`，而那条黄条画在
  // 对话区、只对当前打开的那条生效——从侧栏点后台对话的启动，不补一条 toast
  // 就完全是「点了没反应」。
  it("启动失败时把原因说出来", async () => {
    const startSession = vi.fn(async () => false);
    const showToast = vi.fn();
    // `showToast` 是 store 上的真实现（后面「已归档对话」那组靠它断言），
    // setState 会一直留到下一个用例：用完必须换回去。
    const realToast = useAppStore.getState().showToast;
    useAppStore.setState({
      startSession,
      showToast,
      blocked: { "c-menu": { cwd: "/w/demo", text: "目录未授权：/w/demo" } },
    });

    try {
      renderSidebar();
      fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "启动进程" }));
      });
      expect(showToast).toHaveBeenCalledWith("目录未授权：/w/demo");
    } finally {
      useAppStore.setState({ showToast: realToast, blocked: {} });
    }
  });

  // 重启会中断正在进行的一轮：先二次确认，确认后才按同一 id 重开（上下文不丢）。
  it("重启进程先二次确认，确认后才重开", async () => {
    const restartSession = vi.fn(async () => true);
    useAppStore.setState({
      restartSession,
      conversations: [
        {
          id: "c-menu",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: true,
        },
      ],
    });
    const confirm = vi.mocked(askConfirm);

    confirm.mockResolvedValueOnce(false);
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    // 两条都是「对正在跑的进程动手」：用主题色与灰条目区分开。
    for (const name of ["重启进程", "结束进程"]) {
      expect(screen.getByRole("menuitem", { name }).className).toContain("text-brand");
    }
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "重启进程" }));
    });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "重启进程" }));
    expect(restartSession).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "管理对话 会话甲" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "重启进程" }));
    });
    expect(restartSession).toHaveBeenCalledWith("c-menu");
  });
});

describe("Sidebar 新建的空对话（对齐 DSH 的 blank 行）", () => {
  const cwd = "/w/demo";

  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      currentWorkspace: cwd,
      activeId: "c-new",
      items: {},
      conversations: [
        {
          id: "c-new",
          cwd,
          // 后端在首条消息落盘前不写标题，对话区与侧栏都显示「新对话」。
          title: "",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 0,
          archived: false,
          live: true,
        },
      ],
    });
  });

  // 空对话只有「删除」这一件事可表达：归档 / 置顶需要一条有内容的对话才有对象，
  // 所以行内只留「···」。但删除必须留着——直接关标签页留下的空壳没有别的管理入口。
  it("还没发过消息：不摆归档 / 置顶，但保留更多按钮与右键菜单（只有删除）", async () => {
    const { container } = renderSidebar();
    for (const name of [/归档/, /置顶/]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.getByRole("button", { name: "管理对话 新对话" })).toBeInTheDocument();

    // 右键同样弹同一个菜单（锚在整行上），菜单里只有「删除」。
    const row = container.querySelector('[data-active="true"]') as HTMLElement;
    await act(async () => {
      fireEvent.contextMenu(row);
    });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem").map((el) => el.textContent)).toEqual(["删除"]);
  });

  // 删除空对话同样要二次确认（它结束进程、把这一行从列表移除）。
  it("空对话的删除先确认再动手，落点是同工作区的下一条", async () => {
    const deleteConversation = vi.fn(async () => true);
    useAppStore.setState({
      deleteConversation,
      conversations: [
        {
          id: "c-new",
          cwd,
          title: "",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 0,
          archived: false,
          live: true,
        },
      ],
    });
    const confirm = vi.mocked(askConfirm);
    confirm.mockClear();
    confirm.mockResolvedValueOnce(false);
    renderSidebar();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "管理对话 新对话" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "删除对话" }));
    expect(deleteConversation).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "管理对话 新对话" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    });
    // 落点（同工作区下一条，没有就空态）由 store 的 deleteConversation 决定，
    // 这里只钉住「侧栏确实把这次删除交下去了」。
    expect(deleteConversation).toHaveBeenCalledWith("c-new");
  });

  // 判定复用 `isNewChat` 的实时信号：发送后 items 立刻非空，不必等 600ms 后那次列表刷新。
  it("发出第一条消息后恢复操作组", () => {
    act(() => {
      useAppStore.setState({
        items: { "c-new": [{ id: "u1", seq: 1, ts: Date.now(), kind: "user", text: "第一条消息" }] },
      });
    });
    renderSidebar();
    expect(screen.getByRole("button", { name: "管理对话 第一条消息" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "归档 第一条消息" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "置顶 第一条消息" })).toBeInTheDocument();
  });

  // 反过来这一侧更重要：判定必须先看**元数据**。打开历史对话时 items 是异步回放的，
  // 只按「本机有没有消息流」判的话，那几百毫秒里每一行都像空对话——管理入口整组消失，
  // 用户想归档 / 置顶一条有内容的对话时会发现按钮根本不在。
  it("历史对话在转录还没回放时不判成空对话", () => {
    useAppStore.setState({
      items: {},
      conversations: [
        {
          id: "c-old",
          cwd,
          title: "旧对话",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 12,
          archived: false,
          live: false,
        },
      ],
      activeId: "c-old",
    });
    renderSidebar();
    expect(screen.getByRole("button", { name: "管理对话 旧对话" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "归档 旧对话" })).toBeInTheDocument();
  });
});

describe("Sidebar 新建对话后关闭移动端抽屉", () => {
  const path = "/w/demo";

  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path, name: "demo", last_used: "", exists: true }],
      currentWorkspace: path,
      activeId: null,
      starting: false,
      conversations: [],
    });
  });

  // 抽屉里的「新对话」在手机上必须让出位置，否则点完还挡在对话上面。
  it("主「新对话」按钮调 onClose", () => {
    const onClose = vi.fn();
    const createSession = vi.fn(async () => {});
    useAppStore.setState({ createSession });

    renderSidebar({ onClose });
    fireEvent.click(screen.getByRole("button", { name: "新对话" }));

    expect(createSession).toHaveBeenCalledWith(path);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 工作区行上的「+」也是新建对话的入口，行为必须一致。
  it("工作区行的「+」新建对话后调 onClose", () => {
    const onClose = vi.fn();
    const startConversationIn = vi.fn(async () => {});
    useAppStore.setState({ startConversationIn });

    renderSidebar({ onClose });
    fireEvent.click(screen.getByRole("button", { name: `在该工作区新建对话 ${path}` }));

    expect(startConversationIn).toHaveBeenCalledWith(path);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 桌面侧栏不传 onClose，逻辑不能因此报错。
  it("没有 onClose 时照常新建", () => {
    const createSession = vi.fn(async () => {});
    useAppStore.setState({ createSession });

    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "新对话" }));

    expect(createSession).toHaveBeenCalledWith(path);
  });
});

describe("Sidebar 工作区行与移动端抽屉", () => {
  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [
        { path: "/w/demo", name: "demo", last_used: "", exists: true },
        { path: "/w/other", name: "other", last_used: "", exists: true },
      ],
      currentWorkspace: "/w/demo",
      activeId: null,
      conversations: [],
    });
  });

  // 移动端长按会先被浏览器当成「选中这段文字」：iOS 按下约 500ms 就把整行涂蓝并
  // 弹出「拷贝 / 查询」，那时手指一动是拖选而不是滚动——工作区的长按拖动排序也
  // 永远轮不到。规则写在 `styles.css` 的 `.side-row` 上（`user-select: none` +
  // `-webkit-touch-callout: none`），所以两件事在这里锁住：① 这些行必须都带
  // `side-row`，② 那个类上确实有这条规则（jsdom 不跑样式表，只能看源码）。
  it("工作区行与会话行走 .side-row（禁止文本选中就挂在这个类上）", () => {
    useAppStore.setState({
      conversations: [
        {
          id: "c-1",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: false,
        },
      ],
    });
    const { container } = renderSidebar();

    const wsRow = container.querySelector('[data-workspace="/w/demo"]')!;
    expect(wsRow.className.split(/\s+/)).toContain("side-row");
    const convRow = screen.getByText("会话甲").closest(".side-row");
    expect(convRow).not.toBeNull();
  });

  // 触屏上每一行都长高一档（24 → 34px）。**这条规则只写在 `styles.css` 的
  // `.side-row` 上**：左侧栏所有行是同一个壳，逐行加 `pointer-coarse:py-*` 时漏掉
  // 其中一行（「展开其余」「设置」这些边缘行最容易漏），相邻两行就成了两种高度。
  // jsdom 不跑样式表，所以这里锁住的是同一件事的另一半：这些行**都不带**逐行的
  // padding 变体（带了就说明有人绕开了那个壳），以及它们确实都走 `.side-row`。
  it("触屏行高统一交给 .side-row，行本身不带逐行的 padding 变体", () => {
    useAppStore.setState({
      conversations: [
        {
          id: "c-1",
          cwd: "/w/demo",
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: false,
        },
      ],
    });
    const { container } = renderSidebar();
    const rows = container.querySelectorAll(".side-row");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.className).not.toContain("pointer-coarse:py-");
    }
  });

  // 展开/收起一组的会话列表不是导航，抽屉不该被收掉——否则刚展开的就看不见了。
  it("点当前工作区只切换展开，不关抽屉", () => {
    const onClose = vi.fn();

    renderSidebar({ onClose });
    const row = screen.getByText("demo").closest("button");
    expect(row).not.toBeNull();
    const expandedBefore = row!.getAttribute("aria-expanded");

    fireEvent.click(row!);

    expect(row!.getAttribute("aria-expanded")).not.toBe(expandedBefore);
    expect(onClose).not.toHaveBeenCalled();
  });

  // 展开别的工作区同样只是看一眼列表：不能顺手切过去、更不能替用户打开它最近的对话。
  it("点别的工作区只展开，不切工作区、不打开它的对话", () => {
    const onClose = vi.fn();
    const openConversation = vi.fn(async () => true);
    useAppStore.setState({
      openConversation,
      conversations: [
        {
          id: "c-other",
          cwd: "/w/other",
          title: "旧对话",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 2,
          archived: false,
          live: false,
        },
      ],
    });

    renderSidebar({ onClose });
    const row = screen.getByText("other").closest("button");
    expect(row).not.toBeNull();
    expect(row!.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(row!);

    expect(row!.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("旧对话")).toBeInTheDocument();
    expect(openConversation).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  // 移动端抽屉关一次就整个卸载（`App` 里是 `{sidebarOpen && <Sidebar/>}`）。
  // 展开状态留在组件 useState 里的话，下次打开只剩「当前对话那一组」——
  // 用户刚展开的另一组一次次消失。
  it("抽屉关上再打开：展开过的工作区还在（不只当前对话那一组）", () => {
    const first = renderSidebar();
    fireEvent.click(screen.getByText("other").closest("button")!);
    expect(screen.getByText("other").closest("button")).toHaveAttribute("aria-expanded", "true");
    first.unmount();

    renderSidebar();
    expect(screen.getByText("demo").closest("button")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("other").closest("button")).toHaveAttribute("aria-expanded", "true");
  });

  // 用户把所有组都收起来之后，重新打开侧栏不该被「自动展开当前工作区」撑回去。
  it("全部收起之后重新打开：仍然是全部收起", () => {
    const first = renderSidebar();
    fireEvent.click(screen.getByText("demo").closest("button")!);
    expect(screen.getByText("demo").closest("button")).toHaveAttribute("aria-expanded", "false");
    first.unmount();

    renderSidebar();
    expect(screen.getByText("demo").closest("button")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("other").closest("button")).toHaveAttribute("aria-expanded", "false");
  });

  // 会话中换到别的工作区（点开另一组的对话）：那一组要被展开，否则用户找不到自己
  // 刚打开的那条对话在哪。
  it("当前工作区换了：那一组自动展开，其余保持原样", () => {
    renderSidebar();
    expect(screen.getByText("other").closest("button")).toHaveAttribute("aria-expanded", "false");

    act(() => {
      useAppStore.setState({ currentWorkspace: "/w/other" });
    });

    expect(screen.getByText("other").closest("button")).toHaveAttribute("aria-expanded", "true");
    // 原来那一组不动（用户没收起它，凭什么替人收）。
    expect(screen.getByText("demo").closest("button")).toHaveAttribute("aria-expanded", "true");
  });
});

describe("Sidebar 回对话区", () => {
  const cwd = "/w/demo";

  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      currentWorkspace: cwd,
      activeId: null,
    });
  });

  const seedOne = () => {
    useAppStore.setState({
      conversations: [
        {
          id: "c-1",
          cwd,
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 3,
          archived: false,
          live: false,
        },
      ],
    });
  };

  // 功能页打开时点**已经在用的**那条对话：activeId 没变，靠上层观察状态永远收不到，
  // 所以「回对话区」必须挂在点击这个动作上。
  it("点当前这条对话也会回对话区", () => {
    seedOne();
    useAppStore.setState({ activeId: "c-1" });
    const onOpenChat = vi.fn();
    const openConversation = vi.fn(async () => true);
    useAppStore.setState({ openConversation });

    renderSidebar({ onOpenChat });
    fireEvent.click(screen.getByText("会话甲"));

    expect(onOpenChat).toHaveBeenCalledTimes(1);
    expect(openConversation).toHaveBeenCalledWith("c-1");
  });

  it("「新对话」同样先回对话区", () => {
    const onOpenChat = vi.fn();
    useAppStore.setState({ createSession: vi.fn(async () => {}) });

    renderSidebar({ onOpenChat });
    fireEvent.click(screen.getByRole("button", { name: "新对话" }));

    expect(onOpenChat).toHaveBeenCalledTimes(1);
  });

  // 工作区行尾的「+」是另一个新建入口：漏了它，功能区整页视图（MCP/插件…）开着时
  // 新对话只会被建在后台，界面还停在功能页上。
  it("工作区行尾的「+」也先回对话区", () => {
    const onOpenChat = vi.fn();
    const startConversationIn = vi.fn(async () => {});
    useAppStore.setState({ startConversationIn });

    renderSidebar({ onOpenChat });
    fireEvent.click(screen.getByRole("button", { name: `在该工作区新建对话 ${cwd}` }));

    expect(onOpenChat).toHaveBeenCalledTimes(1);
    expect(startConversationIn).toHaveBeenCalledWith(cwd);
  });
});

describe("Sidebar 退出登录", () => {
  beforeEach(() => {
    useAppStore.setState({
      conversations: [],
      workspaces: [],
      currentWorkspace: "",
      activeId: null,
      info: null,
    });
  });

  // 退出登录会清本地令牌并整页重载，页面上没有撤销入口——必须先问一句。
  it("需要鉴权时显示，确认后才调用 logout", async () => {
    const logout = vi.fn(async () => {});
    useAppStore.setState({ info: { auth_required: true } as never, logout });
    const confirm = vi.mocked(askConfirm);
    confirm.mockClear();

    confirm.mockResolvedValueOnce(false);
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toMatchObject({ title: "退出登录" });
    expect(logout).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("未启用鉴权时不显示", () => {
    useAppStore.setState({ info: { auth_required: false } as never });
    renderSidebar();
    expect(screen.queryByRole("button", { name: "退出登录" })).toBeNull();
  });
});

describe("Sidebar 手动排序的拖拽（对齐 DSH）", () => {
  const cwd = "/w/demo";

  function seed(pinned = false) {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    localStorage.setItem("ccweb-sidebar-view", JSON.stringify({ group: "workspace", sort: "manual", archive: "hide" }));
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      currentWorkspace: cwd,
      activeId: null,
      conversations: [
        {
          id: "c-a",
          cwd,
          title: "会话甲",
          created_at: "",
          last_active: "2026-01-02T00:00:00Z",
          messages: 1,
          archived: false,
          live: false,
          pinned,
        },
        {
          id: "c-b",
          cwd,
          title: "会话乙",
          created_at: "",
          last_active: "2026-01-01T00:00:00Z",
          messages: 1,
          archived: false,
          live: false,
        },
      ],
    });
  }

  function rowOf(title: string): HTMLElement {
    return screen.getByRole("button", { name: `管理对话 ${title}` }).parentElement!.parentElement!;
  }

  /** jsdom 不做布局：给行一个固定高度，落点的上/下半才判得出来。 */
  function stubLayout(row: HTMLElement, top = 100, height = 28) {
    row.getBoundingClientRect = () =>
      ({ top, height, left: 0, right: 200, bottom: top + height, width: 200, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
  }

  /** jsdom 没有 DragEvent，RTL 会退回 Event（丢掉 clientY）：手动补上指针位置。 */
  function dragOver(el: HTMLElement, dt: DataTransfer, clientY: number) {
    const ev = createEvent.dragOver(el, { dataTransfer: dt });
    Object.defineProperty(ev, "clientY", { value: clientY });
    fireEvent(el, ev);
  }

  function orderOf(key: string): string[] | undefined {
    return (JSON.parse(localStorage.getItem("ccweb-session-order") ?? "{}") as Record<string, string[]>)[key];
  }

  function fakeDataTransfer() {
    return {
      effectAllowed: "",
      dropEffect: "move",
      setDragImage: vi.fn(),
      setData: vi.fn(),
      getData: () => "",
    } as unknown as DataTransfer;
  }

  // 拖到目标行的上半 = 插到它前面，下半 = 插到它后面。提示线画在哪一半，
  // 松手就落在哪一半——旧实现没有提示线，落点还固定是「目标行的原下标」。
  it("拖到行的上半画上沿线、下半画下沿线", () => {
    seed();
    renderSidebar();
    const from = rowOf("会话甲");
    const target = rowOf("会话乙");
    stubLayout(from);
    stubLayout(target);

    const dt = fakeDataTransfer();
    fireEvent.dragStart(from, { dataTransfer: dt });

    dragOver(target, dt, 102);
    expect(target.querySelector('[data-drop-line="before"]')).not.toBeNull();
    expect(target.querySelector('[data-drop-line="after"]')).toBeNull();

    dragOver(target, dt, 126);
    expect(target.querySelector('[data-drop-line="after"]')).not.toBeNull();
    expect(target.querySelector('[data-drop-line="before"]')).toBeNull();

    // 离开这一行，提示线跟着消失（不会同时挂在两行上）。
    dragOver(from, dt, 102);
    expect(target.querySelector("[data-drop-line]")).toBeNull();
  });

  it("拖到自己身上不给提示线", () => {
    seed();
    renderSidebar();
    const from = rowOf("会话甲");
    stubLayout(from);

    const dt = fakeDataTransfer();
    fireEvent.dragStart(from, { dataTransfer: dt });
    dragOver(from, dt, 102);
    expect(from.querySelector("[data-drop-line]")).toBeNull();
  });

  it("落位后写进手动顺序，并把拖影清掉", () => {
    seed();
    renderSidebar();
    const from = rowOf("会话甲");
    const target = rowOf("会话乙");
    stubLayout(from);
    stubLayout(target);

    const dt = fakeDataTransfer();
    fireEvent.dragStart(from, { dataTransfer: dt });
    // 自己造的全尺寸拖影：交给 setDragImage 的是离屏替身，不是行本身。
    expect(dt.setDragImage).toHaveBeenCalledTimes(1);
    const ghost = (dt.setDragImage as unknown as { mock: { calls: [HTMLElement, number, number][] } }).mock.calls[0][0];
    expect(document.body.contains(ghost)).toBe(true);

    dragOver(target, dt, 126);
    fireEvent.drop(target, { dataTransfer: dt });

    expect(orderOf(cwd)).toEqual(["c-b", "c-a"]);
    expect(document.body.contains(ghost)).toBe(false);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // 置顶由 pinnedFirst 最后统一排序：跨置顶组落位会让提示线「画了但不生效」，
  // 所以干脆不给落点。
  it("置顶项与非置顶项之间不给落点", () => {
    seed(true);
    renderSidebar();
    const pinnedRow = rowOf("会话甲");
    const plainRow = rowOf("会话乙");
    stubLayout(pinnedRow);
    stubLayout(plainRow);

    const dt = fakeDataTransfer();
    fireEvent.dragStart(plainRow, { dataTransfer: dt });
    dragOver(pinnedRow, dt, 102);
    expect(pinnedRow.querySelector("[data-drop-line]")).toBeNull();

    fireEvent.drop(pinnedRow, { dataTransfer: dt });
    expect(orderOf(cwd)).toBeUndefined();
  });

  // 落位只认真正的 drop：拖到列表外松手（或 Esc 取消）不该偷偷改顺序，
  // 否则提示线成了「已经插过去了」的假象。
  it("在列表外松手（没有 drop）不落位，并清掉拖影", () => {
    seed();
    renderSidebar();
    const from = rowOf("会话甲");
    const target = rowOf("会话乙");
    stubLayout(from);
    stubLayout(target);

    const dt = fakeDataTransfer();
    fireEvent.dragStart(from, { dataTransfer: dt });
    dragOver(target, dt, 126);
    const ghost = (dt.setDragImage as unknown as { mock: { calls: [HTMLElement, number, number][] } }).mock.calls[0][0];

    fireEvent.dragEnd(from, { dataTransfer: { ...dt, dropEffect: "none" } as unknown as DataTransfer });

    expect(orderOf(cwd)).toBeUndefined();
    expect(document.body.contains(ghost)).toBe(false);
    expect(target.querySelector("[data-drop-line]")).toBeNull();
  });
});

describe("Sidebar 功能区入口", () => {
  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({ conversations: [], workspaces: [], currentWorkspace: "", activeId: null });
  });

  // 模型 / 插件 / MCP / 技能中心原来在「设置」页签里，现在和 DSH 一样摆到侧栏功能区。
  it("模型 / 插件 / MCP / 技能中心都在功能区，点击打开对应的整页视图", () => {
    const onOpenFeature = vi.fn();
    // 默认只露模型 / MCP / BOT / 历史记录；插件 / 技能中心 / 自动化任务 / 用量在
    // 「更多」里，先逐项固定回来（与用户的操作路径一致）。
    renderSidebar({ onOpenFeature });
    for (const name of ["插件", "技能中心", "自动化任务"]) {
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      fireEvent.click(screen.getByRole("menuitem", { name: `固定 ${name}` }));
    }

    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    expect(onOpenFeature).toHaveBeenLastCalledWith("models");
    fireEvent.click(screen.getByRole("button", { name: "插件" }));
    expect(onOpenFeature).toHaveBeenLastCalledWith("plugins");
    fireEvent.click(screen.getByRole("button", { name: "MCP" }));
    expect(onOpenFeature).toHaveBeenLastCalledWith("mcp");
    fireEvent.click(screen.getByRole("button", { name: "技能中心" }));
    expect(onOpenFeature).toHaveBeenLastCalledWith("skills");

    // 都在工作区列表之上（功能区在「新对话」与工作区之间），模型排第一。
    const workspaces = screen.getByText("工作区");
    for (const name of ["模型", "插件", "MCP", "技能中心", "自动化任务", "历史记录"]) {
      const button = screen.getByRole("button", { name });
      expect(button.compareDocumentPosition(workspaces) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    const models = screen.getByRole("button", { name: "模型" });
    for (const name of ["插件", "MCP", "技能中心", "自动化任务", "历史记录"]) {
      const other = screen.getByRole("button", { name });
      expect(models.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    // 固定完上面三项后，只剩默认收起的「用量」，所以「更多」还在。
    expect(screen.getByRole("button", { name: "更多" })).toBeInTheDocument();
  });

  it("BOT 页默认就露在功能区，排在同为 MCP 的位置之后", () => {
    const onOpenFeature = vi.fn();
    renderSidebar({ onOpenFeature });
    fireEvent.click(screen.getByRole("button", { name: "BOT" }));
    expect(onOpenFeature).toHaveBeenLastCalledWith("bots");
    const mcp = screen.getByRole("button", { name: "MCP" });
    const bots = screen.getByRole("button", { name: "BOT" });
    expect(mcp.compareDocumentPosition(bots) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // 底部只有「设置」（以及需要时的更新提示 / 退出登录）：连接状态不再常驻显示——
  // 它既不能点、也不改变任何行为，绿点只是噪音。
  it("侧栏底部不显示对话连接状态", () => {
    useAppStore.setState({ activeId: "conv1", states: { conv1: "ready" } });
    renderSidebar();
    expect(screen.queryByText("已连接")).toBeNull();
    expect(screen.queryByTitle("已连接")).toBeNull();
  });

  // 固定按钮就在每一行的右侧（对齐 DSH），取消固定后该行从列表消失、挪进「更多」。
  it("行尾的图钉取消固定：入口移入「更多」并缓存到浏览器", () => {
    const { unmount } = renderSidebar();
    // 插件默认就在「更多」里；先固定回主列表，再点图钉取消，走一遍完整往返。
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定 插件" }));
    fireEvent.click(screen.getByRole("button", { name: "取消固定 插件" }));

    expect(screen.queryByRole("button", { name: "插件" })).toBeNull();
    expect(JSON.parse(localStorage.getItem("ccweb-sidebar-feature-hidden") ?? "[]")).toEqual(
      expect.arrayContaining(["plugins"]),
    );
    // 「更多」只在有东西被取消固定时出现。
    expect(screen.getByRole("button", { name: "更多" })).toBeInTheDocument();

    unmount();
    renderSidebar();
    expect(screen.queryByRole("button", { name: "插件" })).toBeNull();
    expect(screen.getByRole("button", { name: "MCP" })).toBeInTheDocument();
  });

  it("「更多」里的入口照样能进，行尾图钉把它固定回主列表", () => {
    const onOpenFeature = vi.fn();
    renderSidebar({ onOpenFeature });

    fireEvent.click(screen.getByRole("button", { name: "取消固定 历史记录" }));
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "历史记录" }));
    expect(onOpenFeature).toHaveBeenCalledWith("history");

    // 重新固定：菜单里的行尾图钉（点击不关菜单、也不触发进入）。
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "固定 历史记录" }));
    const hidden = JSON.parse(localStorage.getItem("ccweb-sidebar-feature-hidden") ?? "[]");
    expect(hidden).not.toContain("history");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("button", { name: "历史记录" })).toBeInTheDocument();
  });
});

describe("Sidebar 工作区行（对齐 DSH）", () => {
  const cwd = "/w/demo";

  function conv(id: string, last: string) {
    return { id, cwd, title: id, created_at: "", last_active: last, messages: 1, archived: false, live: false };
  }

  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      currentWorkspace: cwd,
      activeId: null,
      conversations: [],
    });
  });

  // 计数徽章已去掉：工作区行只留「文件夹图标 + 名字」，收起与展开各是一张图。
  it("工作区行不再显示对话计数", () => {
    useAppStore.setState({ conversations: [conv("c-1", "2026-01-02T00:00:00Z"), conv("c-2", "2026-01-01T00:00:00Z")] });
    const { container } = renderSidebar();
    const row = container.querySelector(`[data-workspace="${cwd}"]`)!;
    expect(row.textContent).not.toMatch(/\d/);
    expect(row.querySelector('[data-ws-icon="open"]')).not.toBeNull();
    expect(row.querySelector('[data-ws-icon="closed"]')).toBeNull();
  });

  // 收起 ⇄ 展开是两张不同的图标；悬停时再叠一个方向箭头（同一图标位）。
  // 点展开后焦点留在工作区按钮上：箭头/操作组的显隐只能认 :focus-visible，
  // 认 :focus-within 的话鼠标移开了行还停在悬停态（实测复现过）。
  it("收起用闭合文件夹图标，点开换成打开文件夹图标，且悬停态不认残留焦点", () => {
    useAppStore.setState({ conversations: [conv("c-1", "2026-01-02T00:00:00Z")] });
    const { container } = renderSidebar();
    const row = container.querySelector(`[data-workspace="${cwd}"]`)!;
    expect(row.querySelector('[data-ws-icon="open"]')).not.toBeNull();
    expect(row.querySelector('[data-ws-icon="open"]')!.parentElement!.className).toContain("group-has-focus-visible");
    expect(row.querySelector('[data-ws-icon="open"]')!.parentElement!.className).not.toContain("focus-within");

    fireEvent.click(screen.getByText("demo").closest("button")!);
    expect(row.querySelector('[data-ws-icon="closed"]')).not.toBeNull();
    expect(row.querySelector('[data-ws-icon="open"]')).toBeNull();
  });

  // 组里有当前对话时图标带主题色：不展开也知道「人在哪一组」。
  it("组内有当前对话时图标带主题色", () => {
    useAppStore.setState({ conversations: [conv("c-1", "2026-01-02T00:00:00Z")], activeId: "c-1" });
    const { container } = renderSidebar();
    const slot = container.querySelector(`[data-workspace="${cwd}"] [data-ws-active]`)!;
    expect(slot.className).toContain("text-brand");
  });

  // 侧栏是导航不是清单：超过 5 条只露最近更新的 5 条，其余折叠成一行。
  it("超过 5 条会话只露最近更新的 5 条，点「展开其余」补齐", () => {
    const list = Array.from({ length: 7 }, (_, i) => conv(`c-${i}`, `2026-01-${String(10 - i).padStart(2, "0")}T00:00:00Z`));
    useAppStore.setState({ conversations: list });
    renderSidebar();

    for (const id of ["c-0", "c-1", "c-2", "c-3", "c-4"]) expect(screen.getByText(id)).toBeInTheDocument();
    for (const id of ["c-5", "c-6"]) expect(screen.queryByText(id)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "展开其余 2 个会话" }));
    expect(screen.getByText("c-5")).toBeInTheDocument();
    expect(screen.getByText("c-6")).toBeInTheDocument();
  });

  // 回归：折叠在「展开其余 N 个会话」里的对话被续聊（IM 机器人 / 定时任务 / 别的
  // 设备发消息）时，后端推一条单行 `conversation.activity`，侧栏要当场把它排到组首，
  // 不能等本轮结束的整份列表刷新。
  it("折叠在「展开其余」里的对话收到 conversation.activity 后立刻跳到顶部", () => {
    const list = Array.from({ length: 7 }, (_, i) => ({
      id: `c-${i}`,
      cwd,
      title: `c-${i}`,
      created_at: `2026-01-${String(10 - i).padStart(2, "0")}T00:00:00Z`,
      last_active: "",
      last_message_at: `2026-01-${String(10 - i).padStart(2, "0")}T00:00:00Z`,
      messages: 1,
      archived: false,
      live: false,
    }));
    useAppStore.setState({ conversations: list });
    renderSidebar();
    expect(screen.queryByText("c-6")).toBeNull();

    act(() => {
      useAppStore.getState().applyEvent("", {
        kind: "conversation.activity",
        data: { id: "c-6", last_message_at: "2026-02-01T00:00:00Z" },
      });
    });

    const titles = screen.getAllByText(/^c-[0-6]$/).map((el) => el.textContent);
    expect(titles[0]).toBe("c-6");
    expect(titles).toHaveLength(5);
    expect(screen.queryByRole("button", { name: "展开其余 2 个会话" })).toBeInTheDocument();
  });
});

describe("Sidebar 已归档对话", () => {
  beforeEach(() => {
    localStorage.clear();
    // 归档的行只在「全部 / 仅已归档」筛选下出现，正好是用户能点到它的场景。
    localStorage.setItem("ccweb-sidebar-view", JSON.stringify({ group: "workspace", sort: "recent", archive: "all" }));
    useAppStore.setState({
      activeId: null,
      currentWorkspace: "/w",
      workspaces: [{ path: "/w", name: "w", last_used: "", exists: true }],
      conversations: [
        { id: "c-1", cwd: "/w", title: "会话甲", created_at: "", last_active: "2026-01-02T00:00:00Z", messages: 2, archived: false, live: false },
        { id: "c-2", cwd: "/w", title: "会话乙", created_at: "", last_active: "2026-01-01T00:00:00Z", messages: 1, archived: true, live: false },
      ],
      openConversation: vi.fn(async () => true),
      toast: null,
    } as never);
  });

  // 对齐 DSH：已归档 = 从当前视图收起。点进去等于把刚归档的那条又拉回面前，
  // 所以只提示一句「先取消归档」。
  it("点已归档的那行只提示先取消归档，不打开", () => {
    renderSidebar();

    fireEvent.click(screen.getByText("会话乙"));
    expect(useAppStore.getState().openConversation).not.toHaveBeenCalled();
    expect(useAppStore.getState().toast?.text).toContain("取消归档");
  });

  it("未归档的那行照常打开", () => {
    renderSidebar();

    fireEvent.click(screen.getByText("会话甲"));
    expect(useAppStore.getState().openConversation).toHaveBeenCalledWith("c-1");
  });
});

// 工作区上下拖动调整顺序（鼠标 + 触摸）。触屏上 HTML5 DnD 收不到 dragstart，
// 所以两条路都走 Pointer Events；触摸必须先长按，否则手指在侧栏上一滑就被当成
// 拖拽，列表没法滚。
describe("Sidebar 工作区拖动排序", () => {
  const paths = ["/w/a", "/w/b", "/w/c"];

  function seed() {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: paths.map((path) => ({ path, name: path.slice(-1), last_used: "", exists: true })),
      currentWorkspace: "/w/a",
      activeId: null,
      conversations: [],
    });
  }

  /** jsdom 没有布局：给每个工作区行摆一个 40px 高的位置，拖拽才量得到落点。 */
  function sizedRows(container: HTMLElement): HTMLElement[] {
    return paths.map((path, i) => {
      const row = container.querySelector<HTMLElement>(`[data-workspace="${path}"]`)!;
      Object.defineProperty(row, "getBoundingClientRect", {
        value: () => ({ top: i * 40, bottom: i * 40 + 40, height: 40 } as DOMRect),
        configurable: true,
      });
      return row;
    });
  }

  const order = (container: HTMLElement) =>
    Array.from(container.querySelectorAll<HTMLElement>("[data-workspace]")).map(
      (row) => row.dataset.workspace,
    );

  it("鼠标拖到最后一行的下半：插到末尾", () => {
    seed();
    const { container } = renderSidebar();
    const [a] = sizedRows(container);

    fireEvent.pointerDown(a, { pointerType: "mouse", button: 0, buttons: 1, pointerId: 1, clientX: 8, clientY: 20 });
    fireEvent.pointerMove(a, { pointerType: "mouse", buttons: 1, pointerId: 1, clientX: 8, clientY: 115 });
    fireEvent.pointerUp(a, { pointerType: "mouse", buttons: 0, pointerId: 1, clientX: 8, clientY: 115 });

    expect(order(container)).toEqual(["/w/b", "/w/c", "/w/a"]);
    expect(JSON.parse(localStorage.getItem("ccweb-workspace-order") ?? "[]")).toEqual([
      "/w/b",
      "/w/c",
      "/w/a",
    ]);
  });

  it("鼠标往上拖到第二行上半：插到它前面", () => {
    seed();
    const { container } = renderSidebar();
    const [, b] = sizedRows(container);
    const c = container.querySelector<HTMLElement>('[data-workspace="/w/c"]')!;

    fireEvent.pointerDown(c, { pointerType: "mouse", button: 0, buttons: 1, pointerId: 2, clientX: 8, clientY: 100 });
    fireEvent.pointerMove(c, { pointerType: "mouse", buttons: 1, pointerId: 2, clientX: 8, clientY: 45 });
    fireEvent.pointerUp(c, { pointerType: "mouse", buttons: 0, pointerId: 2, clientX: 8, clientY: 45 });

    expect(order(container)).toEqual(["/w/a", "/w/c", "/w/b"]);
    expect(b).not.toBeNull();
  });

  it("短按（没拖动）不改变顺序，点击照常展开这一组", () => {
    seed();
    const { container } = renderSidebar();
    // 用非当前工作区：当前那组挂载时就是展开的，点一下反而收起。
    const b = sizedRows(container)[1];
    const button = b.querySelector("button")!;

    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.pointerDown(b, { pointerType: "mouse", button: 0, buttons: 1, pointerId: 3, clientX: 8, clientY: 60 });
    fireEvent.pointerUp(b, { pointerType: "mouse", buttons: 0, pointerId: 3, clientX: 8, clientY: 61 });
    fireEvent.click(button);

    expect(order(container)).toEqual(paths);
    expect(localStorage.getItem("ccweb-workspace-order")).toBeNull();
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  it("触摸：手指先滑动按滚动处理，不起拖拽", () => {
    seed();
    const { container } = renderSidebar();
    const [a] = sizedRows(container);

    fireEvent.pointerDown(a, { pointerType: "touch", buttons: 1, pointerId: 4, clientX: 8, clientY: 20 });
    fireEvent.pointerMove(a, { pointerType: "touch", buttons: 1, pointerId: 4, clientX: 8, clientY: 60 });
    fireEvent.pointerUp(a, { pointerType: "touch", buttons: 0, pointerId: 4, clientX: 8, clientY: 60 });

    expect(order(container)).toEqual(paths);
  });

  it("触摸：长按 800ms 后拖到末尾", async () => {
    vi.useFakeTimers();
    seed();
    const { container } = renderSidebar();
    const [a] = sizedRows(container);

    fireEvent.pointerDown(a, { pointerType: "touch", buttons: 1, pointerId: 5, clientX: 8, clientY: 20 });
    await act(async () => {
      vi.advanceTimersByTime(820);
    });
    fireEvent.pointerMove(a, { pointerType: "touch", buttons: 1, pointerId: 5, clientX: 8, clientY: 115 });
    fireEvent.pointerUp(a, { pointerType: "touch", buttons: 0, pointerId: 5, clientX: 8, clientY: 115 });

    expect(order(container)).toEqual(["/w/b", "/w/c", "/w/a"]);
    vi.useRealTimers();
  });

  // 「按住 → 想一想 → 再滑」是手机上的常见手势。阈值太短时（曾经 300ms）那段停顿
  // 就会激活拖拽，document 上的 touchmove 把整段手势吞掉——刚展开一组之后忽然
  // 怎么划都滚不动，直到松手再来。
  it("触摸：按住 500ms 后才滑动仍按滚动处理，不起拖拽", async () => {
    vi.useFakeTimers();
    seed();
    const { container } = renderSidebar();
    const [a] = sizedRows(container);

    fireEvent.pointerDown(a, { pointerType: "touch", buttons: 1, pointerId: 7, clientX: 8, clientY: 20 });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    fireEvent.pointerMove(a, { pointerType: "touch", buttons: 1, pointerId: 7, clientX: 8, clientY: 60 });
    fireEvent.pointerUp(a, { pointerType: "touch", buttons: 0, pointerId: 7, clientX: 8, clientY: 60 });

    expect(container.querySelector(".opacity-50")).toBeNull();
    expect(order(container)).toEqual(paths);
    vi.useRealTimers();
  });

  // 上一次拖动的 pointerup 丢了（拖出窗口 / Ctrl+点击弹原生菜单 / 元素重挂）时，
  // 残留的 press 会让之后**只是划过**行的鼠标被当成拖拽。鼠标的 pointerId 恒定，
  // 光比 pointerId 是拦不住的，必须看 buttons。
  it("没按键的划过不会起拖拽（pointerup 丢了也不粘手）", () => {
    seed();
    const { container } = renderSidebar();
    const [a, b] = sizedRows(container);

    fireEvent.pointerDown(a, { pointerType: "mouse", button: 0, buttons: 1, pointerId: 1, clientX: 8, clientY: 20 });
    // 这一次 move 只有「划过」的语义：没有按键（buttons: 0）。
    fireEvent.pointerMove(b, { pointerType: "mouse", buttons: 0, pointerId: 1, clientX: 8, clientY: 100 });

    expect(container.querySelector(".opacity-50")).toBeNull();
    expect(order(container)).toEqual(paths);
    expect(localStorage.getItem("ccweb-workspace-order")).toBeNull();
  });

  it("拖动中 pointerup 落在窗口上也能收尾（行收不到 up 的兜底）", () => {
    seed();
    const { container } = renderSidebar();
    const [a] = sizedRows(container);

    fireEvent.pointerDown(a, { pointerType: "mouse", button: 0, buttons: 1, pointerId: 1, clientX: 8, clientY: 20 });
    fireEvent.pointerMove(a, { pointerType: "mouse", buttons: 1, pointerId: 1, clientX: 8, clientY: 115 });
    fireEvent.pointerUp(window, { pointerType: "mouse", buttons: 0, pointerId: 1, clientX: 8, clientY: 115 });

    // 兜底路径是「取消」，不改顺序，但拖拽状态必须收干净。
    expect(container.querySelector(".opacity-50")).toBeNull();
    expect(order(container)).toEqual(paths);
  });

  it("落点与原来一样时不写 localStorage（不把原始顺序钉死）", () => {
    seed();
    const { container } = renderSidebar();
    const [a] = sizedRows(container);

    // 把第一行拖到第二行的上半：结果与现在完全相同。
    fireEvent.pointerDown(a, { pointerType: "mouse", button: 0, buttons: 1, pointerId: 1, clientX: 8, clientY: 20 });
    fireEvent.pointerMove(a, { pointerType: "mouse", buttons: 1, pointerId: 1, clientX: 8, clientY: 50 });
    fireEvent.pointerUp(a, { pointerType: "mouse", buttons: 0, pointerId: 1, clientX: 8, clientY: 50 });

    expect(order(container)).toEqual(paths);
    expect(localStorage.getItem("ccweb-workspace-order")).toBeNull();
  });

  // 长按到点但没挪过：那仍是一次点击。按「激活了就吞 click」处理的话，
  // 用户点工作区行（尤其触屏上那颗 ⋯ / ＋）会毫无反应。
  it("长按后不移动就松手：点击照常展开这一组，不被当成拖拽吞掉", async () => {
    vi.useFakeTimers();
    seed();
    const { container } = renderSidebar();
    const b = sizedRows(container)[1];
    const button = b.querySelector("button")!;

    fireEvent.pointerDown(b, { pointerType: "touch", buttons: 1, pointerId: 6, clientX: 8, clientY: 60 });
    await act(async () => {
      vi.advanceTimersByTime(820);
    });
    fireEvent.pointerUp(b, { pointerType: "touch", buttons: 0, pointerId: 6, clientX: 8, clientY: 60 });
    fireEvent.click(button);

    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(order(container)).toEqual(paths);
    vi.useRealTimers();
  });

  // 触屏上拖拽要长按、键盘根本拿不到落点：菜单里的上移/下移是第二条通道，
  // 与会话排序的入口保持一致。
  it("工作区菜单的上移/下移也改顺序（拖拽之外的第二条路）", () => {
    seed();
    const { container } = renderSidebar();

    fireEvent.click(screen.getByRole("button", { name: "工作区操作 /w/b" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "上移" }));

    expect(order(container)).toEqual(["/w/b", "/w/a", "/w/c"]);
    expect(JSON.parse(localStorage.getItem("ccweb-workspace-order") ?? "[]")).toEqual(["/w/b", "/w/a", "/w/c"]);
  });

  it("首行的「上移」与末行的「下移」不可用", () => {
    seed();
    renderSidebar();

    fireEvent.click(screen.getByRole("button", { name: "工作区操作 /w/a" }));
    expect(screen.getByRole("menuitem", { name: "上移" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "下移" })).not.toBeDisabled();
  });
});

// 搜索在工具条里**就地展开**（对齐 DSH 的 section 头）：不再另起一行把下面的
// 工作区列表整体顶下去——正在看的那一行不该在点搜索的瞬间跟着跳。
describe("Sidebar 搜索工具条", () => {
  function seed() {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [
        { path: "/w/demo", name: "demo", last_used: "", exists: true },
        { path: "/w/other", name: "other", last_used: "", exists: true },
      ],
      currentWorkspace: "/w/demo",
      activeId: null,
      conversations: [
        { id: "c1", cwd: "/w/demo", title: "甲", created_at: "", last_active: "2026-01-01T00:00:00Z", messages: 1, archived: false, live: false },
        { id: "c2", cwd: "/w/other", title: "乙", created_at: "", last_active: "2026-01-01T00:00:00Z", messages: 1, archived: false, live: false },
      ],
    });
  }

  it("点搜索就地展开：标题收起、输入即过滤、Esc 关闭并清空", () => {
    seed();
    const { container } = renderSidebar();
    expect(screen.getByText("工作区")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    expect(screen.queryByText("工作区")).toBeNull();
    const input = screen.getByRole("textbox", { name: "搜索工作区或对话" });

    fireEvent.change(input, { target: { value: "demo" } });
    expect(container.querySelector('[data-workspace="/w/demo"]')).not.toBeNull();
    expect(container.querySelector('[data-workspace="/w/other"]')).toBeNull();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "搜索工作区或对话" })).toBeNull();
    expect(screen.getByText("工作区")).toBeInTheDocument();
    expect(container.querySelector('[data-workspace="/w/other"]')).not.toBeNull();
  });

  it("「取消」同样收起并清空查询，焦点还给搜索按钮", () => {
    seed();
    const { container } = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区或对话" }), {
      target: { value: "demo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    expect(screen.getByText("工作区")).toBeInTheDocument();
    expect(container.querySelector('[data-workspace="/w/other"]')).not.toBeNull();
    // 输入框卸载后焦点掉到 body 的话，键盘用户下一次 Tab 要从页面开头重数。
    // 重新查一次：搜索按钮在展开时也被卸载了，旧节点已经脱离文档。
    expect(screen.getByRole("button", { name: "搜索对话" })).toHaveFocus();
  });

  it("搜索没有命中时给一句「没有匹配」，不是「添加工作区」", () => {
    seed();
    const { container } = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区或对话" }), {
      target: { value: "zzz" },
    });

    expect(screen.queryByText("添加工作区")).toBeNull();
    expect(screen.getByText("没有匹配的工作区或对话")).toBeInTheDocument();
    expect(container.querySelector("[data-workspace]")).toBeNull();
  });

  it("焦点在「取消」上时 Esc 也能退出搜索（不必回到输入框）", () => {
    seed();
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    const cancel = screen.getByRole("button", { name: "取消" });
    cancel.focus();

    fireEvent.keyDown(cancel, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "搜索工作区或对话" })).toBeNull();
  });

  // 中文输入法用 Esc 取消候选时 keydown 也会冒上来（isComposing=true）：
  // 那一刻不能顺手关掉搜索、把已经敲进去的字清空。
  it("输入法正在组合时按 Esc 不关搜索", () => {
    seed();
    renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    const input = screen.getByRole("textbox", { name: "搜索工作区或对话" });
    fireEvent.change(input, { target: { value: "de" } });

    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(screen.getByRole("textbox", { name: "搜索工作区或对话" })).toHaveValue("de");
  });
});

describe("Sidebar 会话行的时间", () => {
  const cwd = "/w/demo";

  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      currentWorkspace: cwd,
      activeId: null,
      conversations: [],
    });
  });

  // 回归：行上的时间显示的是「最后一次对话活动」（last_message_at），不是
  // 「最后一次打开」（last_active）。后者每点开一次就是「刚刚」，历史对话的
  // 真实时间就此全部丢失。
  it("显示 last_message_at，而不是刚被打开过的 last_active", () => {
    useAppStore.setState({
      conversations: [
        {
          id: "opened",
          cwd,
          title: "半年前的对话",
          created_at: "2026-01-01T00:00:00Z",
          // 刚刚被点开过
          last_active: new Date().toISOString(),
          // 但真正说最后一句话是五天前
          last_message_at: new Date(Date.now() - 5 * 24 * 3600_000).toISOString(),
          messages: 2,
          archived: false,
          live: false,
        },
      ],
    });
    renderSidebar();
    expect(screen.queryByText("刚刚")).toBeNull();
    expect(screen.getByText("5 天前")).toBeInTheDocument();
  });

  // 还没说过话的新对话没有 `last_message_at`：用**创建时间**兜底（不是打开时间）。
  //
  // 曾经回落到 `last_active`，理由是「用户刚新建过它，得有个先后」。现在不用了：
  // `created_at` 本身就是那个「刚新建」的时刻，而回落到打开时间会把「点开看一眼」
  // 又算回排序里——那正是这次拆掉的语义。
  it("新对话没有 last_message_at 时用 created_at 兜底，不看 last_active", () => {
    useAppStore.setState({
      conversations: [
        {
          id: "blank",
          cwd,
          title: "",
          // 3 分钟前创建
          created_at: new Date(Date.now() - 3 * 60_000).toISOString(),
          // 刚刚被点开过：这个值不该被用于显示
          last_active: new Date().toISOString(),
          messages: 0,
          archived: false,
          live: true,
        },
      ],
    });
    renderSidebar();
    expect(screen.queryByText("刚刚")).toBeNull();
    expect(screen.getByText("3 分钟前")).toBeInTheDocument();
  });
});

describe("Sidebar 整栏滚动与工作区栏吸附", () => {
  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
    resetExpandedCache();
    useAppStore.setState({
      workspaces: [{ path: "/w/demo", name: "demo", last_used: "", exists: true }],
      currentWorkspace: "/w/demo",
      activeId: null,
      conversations: [
        {
          id: "c1",
          cwd: "/w/demo",
          title: "甲",
          created_at: "",
          last_active: "2026-01-01T00:00:00Z",
          messages: 1,
          archived: false,
          live: false,
        },
      ],
    });
  });

  // 对齐 DSH：功能区与工作区共用一个滚动视口，滚动时先整体滚走功能区，
  // 工作区工具条到达顶部后吸附，下面的列表继续滚。
  it("功能区、工作区工具条与列表同属一个滚动视口，工具条 sticky 吸附", () => {
    const { container } = renderSidebar();
    const scroller = container.querySelector(".dsh-scroll");
    expect(scroller).not.toBeNull();
    const history = screen.getByRole("button", { name: "历史记录" });
    const toolbar = container.querySelector("[data-workspace-toolbar]");
    const section = container.querySelector("[data-workspace-section]");
    const row = container.querySelector('[data-workspace="/w/demo"]');
    expect(toolbar).not.toBeNull();
    expect(section).not.toBeNull();
    expect(row).not.toBeNull();
    expect(scroller).toContainElement(history as HTMLElement);
    expect(scroller).toContainElement(toolbar as HTMLElement);
    expect(scroller).toContainElement(row as HTMLElement);
    // mr-2 让背景在滚动条槽前停住（移动端 overlay 滚动条不被 z-10 盖住）。
    expect(toolbar).toHaveClass("sticky", "top-0", "z-10", "bg-panel", "mr-2");
    expect(section).toContainElement(row as HTMLElement);
    expect(scroller).toHaveClass("overflow-y-auto");
    // 列表不再是第二个纵向滚动容器（单滚动链，手势不会被内层截住）。
    expect(section?.className).not.toContain("overflow-y-auto");
  });

  // 搜索展开时区块保持一屏高，结果再少也不会把功能区重新拉回工具条上方。
  it("搜索展开时工作区区块保持一屏高，关闭后恢复", () => {
    const { container } = renderSidebar();
    const section = () => container.querySelector("[data-workspace-section]")!;
    expect(section().className).not.toContain("min-h-[100cqh]");
    fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
    expect(section().className).toContain("min-h-[100cqh]");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(section().className).not.toContain("min-h-[100cqh]");
  });
});
