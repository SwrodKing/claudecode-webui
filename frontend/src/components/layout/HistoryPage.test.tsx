import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HistoryPage } from "./HistoryPage";
import { useAppStore } from "../../store/useAppStore";
import { askConfirm } from "../common/SystemDialogs";

vi.mock("../common/SystemDialogs", () => ({ askConfirm: vi.fn(), askPrompt: vi.fn() }));

const cwd = "/w/demo";

describe("HistoryPage", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      conversations: [
        { id: "c-1", cwd, title: "会话甲", created_at: "", last_active: "2026-01-02T00:00:00Z", messages: 3, archived: false, live: false },
        { id: "c-2", cwd, title: "会话乙", created_at: "", last_active: "2026-01-01T00:00:00Z", messages: 1, archived: false, live: false },
      ],
      refreshConversations: vi.fn(async () => {}),
    });
  });

  // 手机上自动聚焦会立刻弹键盘，把大半个列表顶走。
  it("打开时搜索框不自动聚焦", () => {
    render(<HistoryPage onClose={() => {}} />);
    const box = screen.getByPlaceholderText("搜索历史会话");
    expect(document.activeElement).not.toBe(box);
  });

  // 去掉 autoFocus 不能连带把搜索弄坏：仍然按标题过滤。
  it("搜索仍按标题过滤", () => {
    render(<HistoryPage onClose={() => {}} />);
    expect(screen.getByText("会话甲")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("搜索历史会话"), { target: { value: "乙" } });

    expect(screen.queryByText("会话甲")).toBeNull();
    expect(screen.getByText("会话乙")).toBeInTheDocument();
  });

  // 只发了图片的对话没有标题（后端不拿 id 兜底）：这一页也要显示「未命名」，
  // 与侧栏那一行对得上，而且能按它搜到——否则那一行看起来像坏数据。
  it("没有标题但有消息的行显示「未命名」", () => {
    useAppStore.setState({
      conversations: [
        { id: "c-img", cwd, title: "", created_at: "", last_active: "2026-01-03T00:00:00Z", messages: 2, archived: false, live: false },
      ],
    });
    render(<HistoryPage onClose={() => {}} />);
    expect(screen.getByText("未命名")).toBeInTheDocument();
    // 不能显示成 id。
    expect(screen.queryByText("c-img")).toBeNull();

    fireEvent.change(screen.getByPlaceholderText("搜索历史会话"), { target: { value: "未命名" } });
    expect(screen.getByText("未命名")).toBeInTheDocument();
  });

  // 底部多了「共 N 条对话」和一颗与右上角重复的「关闭」按钮，全是噪音：
  // 计数随搜索变化没有意义，关闭已有 × / Esc / 遮罩三条路。
  //
  // 注意「计数回来了」是另一回事：页头那两个数（总条数 / 15 天内过期条数）用的是
  // **完整**列表、不跟搜索框变，见 `HistoryPage 列表统计与排序` 那组用例。
  it("底部没有计数与多余的关闭按钮，只剩右上角那颗关闭", () => {
    const onClose = vi.fn();
    render(<HistoryPage onClose={onClose} />);

    expect(screen.queryByText(/共 \d+ 条对话/)).toBeNull();
    // 「关闭」只剩 Dialog 标题栏那颗图标按钮。
    const closes = screen.getAllByRole("button", { name: "关闭" });
    expect(closes).toHaveLength(1);

    fireEvent.click(closes[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("HistoryPage 行操作", () => {
  const archiveConversation = vi.fn(async () => true);
  const deleteConversation = vi.fn(async () => true);
  const askConfirmMock = vi.mocked(askConfirm);

  beforeEach(() => {
    localStorage.clear();
    archiveConversation.mockClear();
    deleteConversation.mockClear();
    askConfirmMock.mockReset();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      conversations: [
        { id: "c-1", cwd, title: "会话甲", created_at: "", last_active: "2026-01-02T00:00:00Z", messages: 3, archived: false, live: false },
        { id: "c-2", cwd, title: "会话乙", created_at: "", last_active: "2026-01-01T00:00:00Z", messages: 1, archived: true, live: false },
      ],
      refreshConversations: vi.fn(async () => {}),
      archiveConversation,
      deleteConversation,
    });
  });

  // 一列 /vol1/@appshare/... 只是噪音：路径留在 title 里悬浮可见就够了。
  it("行里不再显示工作区路径", () => {
    render(<HistoryPage onClose={() => {}} />);
    expect(screen.queryByText(cwd)).toBeNull();
    // 但路径仍可通过悬浮提示看到。
    expect(screen.getAllByTitle(cwd)).toHaveLength(2);
  });

  // 固定按钮：已归档的行是「取消归档」，未归档的行是「归档」——同一颗按钮两种语义，
  // 给未归档的行摆一颗点了没反应的「取消归档」等于骗人。
  it("右侧有固定的归档 / 删除按钮，按行状态切换语义", () => {
    render(<HistoryPage onClose={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "归档 会话甲" }));
    expect(archiveConversation).toHaveBeenCalledWith("c-1", true);

    fireEvent.click(screen.getByRole("button", { name: "取消归档 会话乙" }));
    expect(archiveConversation).toHaveBeenCalledWith("c-2", false);

    expect(screen.getByRole("button", { name: "删除 会话甲" })).toBeInTheDocument();
  });

  // 同一颗图标两种语义，只靠 tooltip 分辨不出来：已归档行的「取消归档」用主题色，
  // 未归档行的「归档」保持灰色。
  it("「取消归档」用主题色，「归档」仍是灰色", () => {
    render(<HistoryPage onClose={() => {}} />);

    const unarchive = screen.getByRole("button", { name: "取消归档 会话乙" });
    expect(unarchive.className).toContain("text-brand");
    expect(unarchive.className).not.toContain("text-muted");

    const archive = screen.getByRole("button", { name: "归档 会话甲" });
    expect(archive.className).toContain("text-muted");
    expect(archive.className).not.toContain("text-brand");
  });

  // 已归档的对话不能点进去（对齐 DSH）：这一页在「全部 / 仅已归档」下会列出它们，
  // 误点一下就等于把刚归档的那条又拉回对话区。要打开得先点右侧那颗「取消归档」。
  it("已归档的行点了不打开，只提示先取消归档", async () => {
    const openConversation = vi.fn(async () => true);
    useAppStore.setState({ openConversation, toast: null });
    render(<HistoryPage onClose={() => {}} />);

    fireEvent.click(screen.getByText("会话乙"));
    expect(openConversation).not.toHaveBeenCalled();
    expect(useAppStore.getState().toast?.text).toContain("取消归档");

    // 未归档的那条照常能进（别把整页都拦掉）。
    fireEvent.click(screen.getByText("会话甲"));
    await waitFor(() => expect(openConversation).toHaveBeenCalledWith("c-1", false, expect.any(Function)));
  });

  it("删除必须先二次确认", async () => {
    askConfirmMock.mockResolvedValue(false);
    render(<HistoryPage onClose={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "删除 会话甲" }));
    await waitFor(() => expect(askConfirmMock).toHaveBeenCalled());
    expect(deleteConversation).not.toHaveBeenCalled();

    askConfirmMock.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: "删除 会话甲" }));
    await waitFor(() => expect(deleteConversation).toHaveBeenCalledWith("c-1"));
  });

  it("右键菜单与行内按钮是同一组选项", async () => {
    askConfirmMock.mockResolvedValue(true);
    render(<HistoryPage onClose={() => {}} />);

    fireEvent.contextMenu(screen.getAllByTitle(cwd)[1]); // 会话乙（已归档）
    const menu = await screen.findByRole("menu");
    expect(menu).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: /取消归档/ }));
    await waitFor(() => expect(archiveConversation).toHaveBeenCalledWith("c-2", false));

    fireEvent.contextMenu(screen.getAllByTitle(cwd)[0]);
    fireEvent.click(await screen.findByRole("menuitem", { name: /删除/ }));
    await waitFor(() => expect(deleteConversation).toHaveBeenCalledWith("c-1"));
  });

  // 同一行再右键一次 = 收起（与侧栏、页头的「更多」同一套循环开合）。
  it("同一行再右键一次收起菜单", async () => {
    render(<HistoryPage onClose={() => {}} />);
    const row = screen.getAllByTitle(cwd)[0];
    fireEvent.contextMenu(row);
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    fireEvent.contextMenu(row);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

// 多选删除：**只有多选，没有全选**。每一条都是磁盘上一份不可恢复的转录，
// 「全选」会把「清理几条」变成一次手滑删掉整个工作区的历史。
describe("HistoryPage 多选删除", () => {
  const deleteConversations = vi.fn(async (ids: string[]) => ids.length);
  const deleteConversation = vi.fn(async () => true);
  const askConfirmMock = vi.mocked(askConfirm);

  beforeEach(() => {
    localStorage.clear();
    deleteConversations.mockClear();
    deleteConversation.mockClear();
    askConfirmMock.mockReset();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      conversations: [
        { id: "c-1", cwd, title: "会话甲", created_at: "", last_active: "2026-01-02T00:00:00Z", messages: 3, archived: false, live: false },
        { id: "c-2", cwd, title: "会话乙", created_at: "", last_active: "2026-01-01T00:00:00Z", messages: 1, archived: false, live: false },
        { id: "c-3", cwd, title: "会话丙", created_at: "", last_active: "2025-12-31T00:00:00Z", messages: 2, archived: false, live: false },
      ],
      refreshConversations: vi.fn(async () => {}),
      deleteConversation,
      deleteConversations,
    });
  });

  it("默认没有多选态，也没有「全选」这类入口", () => {
    render(<HistoryPage onClose={() => {}} />);
    const select = screen.getByRole("button", { name: "多选" });
    // 它是一颗**有边框的次按钮**：页头右侧那颗 × 是图标，光秃秃的灰字会看着像一条
    // 与关闭键同级的说明文字，而不是「能点、会进入下一个模式」的入口。
    expect(select.className).toContain("border-line-strong");
    // 「全选」不存在——这是刻意的，别加回来。
    expect(screen.queryByRole("button", { name: /全选/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^删除 \d+ 条$/ })).toBeNull();
  });

  it("进多选后点行是勾选而不是打开；按钮数字跟着勾选走", async () => {
    const openConversation = vi.fn(async () => true);
    useAppStore.setState({ openConversation });
    render(<HistoryPage onClose={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "多选" }));
    // 进多选后行内那两颗固定按钮整组隐藏（删除已在页头，同时可点只会误触）。
    expect(screen.queryByRole("button", { name: "归档 会话甲" })).toBeNull();
    // 一条都没勾时删除按钮是禁用的。
    expect(screen.getByRole("button", { name: "删除 0 条" })).toBeDisabled();

    fireEvent.click(screen.getByText("会话甲"));
    expect(openConversation).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "删除 1 条" })).toBeEnabled();

    fireEvent.click(screen.getByText("会话乙"));
    expect(screen.getByRole("button", { name: "删除 2 条" })).toBeInTheDocument();

    // 再点一次取消勾选。
    fireEvent.click(screen.getByText("会话甲"));
    expect(screen.getByRole("button", { name: "删除 1 条" })).toBeInTheDocument();
  });

  it("批量删除先确认，确认后按勾选的 id 一次交下去", async () => {
    askConfirmMock.mockResolvedValue(false);
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "多选" }));
    fireEvent.click(screen.getByText("会话甲"));
    fireEvent.click(screen.getByText("会话丙"));

    fireEvent.click(screen.getByRole("button", { name: "删除 2 条" }));
    await waitFor(() => expect(askConfirmMock).toHaveBeenCalledWith(expect.objectContaining({ danger: true })));
    expect(deleteConversations).not.toHaveBeenCalled();

    askConfirmMock.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: "删除 2 条" }));
    await waitFor(() => expect(deleteConversations).toHaveBeenCalledWith(["c-1", "c-3"]));
  });

  it("全部删成功后退回普通列表并提示；取消则清空勾选", async () => {
    askConfirmMock.mockResolvedValue(true);
    useAppStore.setState({ toast: null });
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "多选" }));
    fireEvent.click(screen.getByText("会话甲"));
    fireEvent.click(screen.getByRole("button", { name: "删除 1 条" }));

    await waitFor(() => expect(useAppStore.getState().toast?.text).toContain("已删除 1 条"));
    // 退回普通态：行内按钮回来了。
    expect(await screen.findByRole("button", { name: "归档 会话甲" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "多选" })).toBeInTheDocument();
  });

  // 有失败就留在多选态：用户要看着哪几条没删掉、再试一次。
  it("部分失败时停在多选态，不谎报全部删掉", async () => {
    deleteConversations.mockResolvedValueOnce(1);
    askConfirmMock.mockResolvedValue(true);
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "多选" }));
    fireEvent.click(screen.getByText("会话甲"));
    fireEvent.click(screen.getByText("会话乙"));
    fireEvent.click(screen.getByRole("button", { name: "删除 2 条" }));

    await waitFor(() => expect(deleteConversations).toHaveBeenCalled());
    // 还在多选态：页头仍是删除按钮，行内按钮仍隐藏。
    expect(screen.getByRole("button", { name: "删除 2 条" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "归档 会话甲" })).toBeNull();
  });

  // 搜索把勾过的那条筛掉之后，按钮上的数字必须跟着变小：
  // 否则用户会删掉一条自己此刻根本看不见的对话。
  it("搜索筛掉的条目不计入勾选数", async () => {
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "多选" }));
    fireEvent.click(screen.getByText("会话甲"));
    fireEvent.click(screen.getByText("会话乙"));
    expect(screen.getByRole("button", { name: "删除 2 条" })).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("搜索历史会话"), { target: { value: "甲" } });

    await waitFor(() => expect(screen.getByRole("button", { name: "删除 1 条" })).toBeInTheDocument());
  });
});

// 误触 `/clear` 之后，旧转录还在磁盘上但侧栏不列它。这一页是唯一的找回入口：
// 请求要带 include_superseded，行上要说清来历，点开就等于「回到清空前那份」。
describe("HistoryPage 被 /clear 取代的旧历史", () => {
  const refreshConversations = vi.fn(async () => {});
  const openConversation = vi.fn(async () => true);

  beforeEach(() => {
    localStorage.clear();
    refreshConversations.mockClear();
    openConversation.mockClear();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      conversations: [
        { id: "c-new", cwd, title: "清空后", created_at: "", last_active: "2026-01-02T00:00:00Z", messages: 1, archived: false, live: false },
      ],
      supersededConversations: [
        {
          id: "c-old",
          cwd,
          title: "清空前",
          created_at: "",
          last_active: "2026-01-01T00:00:00Z",
          messages: 9,
          archived: false,
          live: false,
          superseded_by: "c-new",
        },
      ],
      refreshConversations,
      openConversation,
    });
  });

  it("进页面就带 include_superseded 拉一次列表", () => {
    render(<HistoryPage onClose={() => {}} />);
    expect(refreshConversations).toHaveBeenCalledWith(true);
  });

  it("两条都列出来，旧的那条标注「被 /clear 清空前」", () => {
    render(<HistoryPage onClose={() => {}} />);
    expect(screen.getByText("清空后")).toBeInTheDocument();
    expect(screen.getByText("清空前")).toBeInTheDocument();
    // 标注与时间挤在同一行元信息里，所以按子串匹配（整行还有「N 天前 · 」）。
    expect(screen.getByText(/被 \/clear 清空前的历史/)).toBeInTheDocument();
  });

  // 这就是「找回」本身：点开走 openConversation，后端 Touch 会清掉墓碑，
  // 之后它自己回到侧栏。所以这里**不能**被归档规则顺手拦掉。
  it("点旧的那条会真的打开它", async () => {
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByText("清空前"));
    await waitFor(() => expect(openConversation).toHaveBeenCalledWith("c-old", false, expect.any(Function)));
  });
});

// 页头统计 + 排序 + 行上的保留期倒计时。
//
// 倒计时的判据是**转录文件的 mtime**（`file_mod_time`），不是创建 / 打开 / 最后说话：
// claude 的 sweep 就按 mtime 判定，见 lib/retention 与坑库 persistence-replay 4.4.2。
describe("HistoryPage 列表统计与排序", () => {
  const DAY = 86_400_000;
  const now = Date.now();
  const daysAgo = (d: number) => new Date(now - d * DAY).toISOString();

  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      conversations: [
        // 还剩 3 天（快过期）
        { id: "c-soon", cwd, title: "乙快到期", created_at: daysAgo(20), last_active: daysAgo(1), last_message_at: daysAgo(1), file_mod_time: daysAgo(177), messages: 3, archived: false, live: false },
        // 还剩 150 天
        { id: "c-later", cwd, title: "丙还行", created_at: daysAgo(40), last_active: daysAgo(2), last_message_at: daysAgo(2), file_mod_time: daysAgo(30), messages: 1, archived: false, live: false },
        // 没有转录（新建的空对话）→ 没有倒计时
        { id: "c-empty", cwd, title: "甲空对话", created_at: daysAgo(0), last_active: daysAgo(0), messages: 0, archived: false, live: false },
      ],
      supersededConversations: [],
      // 保留期取设置里那份（唯一真源，与交给 CLI 的 --settings 同一个数）。
      settings: { cleanup_period_days: 180 } as never,
      refreshConversations: vi.fn(async () => {}),
    });
  });

  it("页头显示总条数与 15 天内过期条数", () => {
    render(<HistoryPage onClose={() => {}} />);
    expect(screen.getByText(/3 条对话/)).toBeInTheDocument();
    expect(screen.getByText(/1 条 15 天内过期/)).toBeInTheDocument();
  });

  // 这两个数说的是「这台机器上有多少历史」，与此刻搜了什么无关——跟着搜索框变就
  // 变成了「搜出来的结果里有几条快过期」，用户会拿它当总量读。
  it("统计不跟搜索框变", () => {
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText("搜索历史会话"), { target: { value: "快到期" } });
    expect(screen.getByText(/3 条对话/)).toBeInTheDocument();
    expect(screen.getByText(/1 条 15 天内过期/)).toBeInTheDocument();
  });

  it("行上按保留期显示还剩多少天，快过期的用警示色", () => {
    render(<HistoryPage onClose={() => {}} />);
    const soon = screen.getByText(/还剩 3 天过期/);
    expect(soon.className).toContain("text-warn");
    const later = screen.getByText(/还剩 150 天过期/);
    expect(later.className).not.toContain("text-warn");
  });

  // 新建的空对话没有转录文件 → 没有倒计时。显示成「已过保留期」是撒谎
  // （那一条根本没有文件可删）。
  it("没有转录的条目没有倒计时", () => {
    render(<HistoryPage onClose={() => {}} />);
    expect(screen.getByText("甲空对话")).toBeInTheDocument();
    // 整页只有两条带倒计时（乙快到期 / 丙还行），空对话那条一个都没有。
    expect(screen.getAllByText(/还剩 .* 天过期|已过保留期|今天过期/)).toHaveLength(2);
  });

  // 设置还没拉回来（`settings: null`）时整列不显示倒计时，
  // 而不是每条都算成「今天过期」。
  it("拿不到保留期时不显示倒计时", () => {
    useAppStore.setState({ settings: null });
    render(<HistoryPage onClose={() => {}} />);
    expect(screen.queryByText(/过期/)).toBeNull();
    expect(screen.queryByText(/天内过期/)).toBeNull();
    expect(screen.getByText(/3 条对话/)).toBeInTheDocument();
  });

  it("默认按最近更新排，切到「保留时间」后快过期的排最上面", async () => {
    render(<HistoryPage onClose={() => {}} />);
    const order = () => screen.getAllByText(/甲空对话|乙快到期|丙还行/).map((e) => e.textContent);
    expect(order()).toEqual(["甲空对话", "乙快到期", "丙还行"]);

    fireEvent.click(screen.getByRole("button", { name: "排序方式" }));
    fireEvent.click(screen.getByRole("option", { name: /保留时间/ }));
    // 没有倒计时的空对话沉到最后。
    await waitFor(() => expect(order()).toEqual(["乙快到期", "丙还行", "甲空对话"]));

    fireEvent.click(screen.getByRole("button", { name: "排序方式" }));
    fireEvent.click(screen.getByRole("option", { name: /名称排列/ }));
    await waitFor(() => expect(order()).toEqual(["丙还行", "甲空对话", "乙快到期"]));
  });

  // 只存本机：换台设备各看各的。
  it("排序方式记进 localStorage", () => {
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "排序方式" }));
    fireEvent.click(screen.getByRole("option", { name: /名称排列/ }));
    expect(localStorage.getItem("ccweb-history-sort")).toBe("title");
  });
});

// 「续期」：只给快过期的行（外加它的右键菜单），二次确认之后调 store 那条动作。
//
// 它改的是**磁盘上转录文件的 mtime**——claude 的 sweep 只按它判定（见
// docs/pitfalls/persistence-replay 4.4.2），应用侧另存一个「延到某天」是块没有
// 执法者的牌子。所以按钮的显隐跟着倒计时走，而不是「每条都给一颗」。
describe("HistoryPage 续期", () => {
  const DAY = 86_400_000;
  const now = Date.now();
  const daysAgo = (d: number) => new Date(now - d * DAY).toISOString();
  const askConfirmMock = vi.mocked(askConfirm);
  const extendConversation = vi.fn(async () => true);

  beforeEach(() => {
    localStorage.clear();
    askConfirmMock.mockReset();
    extendConversation.mockClear();
    useAppStore.setState({
      workspaces: [{ path: cwd, name: "demo", last_used: "", exists: true }],
      conversations: [
        { id: "c-soon", cwd, title: "乙快到期", created_at: daysAgo(20), last_active: daysAgo(1), file_mod_time: daysAgo(177), messages: 3, archived: false, live: false },
        { id: "c-later", cwd, title: "丙还行", created_at: daysAgo(40), last_active: daysAgo(2), file_mod_time: daysAgo(30), messages: 1, archived: false, live: false },
      ],
      supersededConversations: [],
      settings: { cleanup_period_days: 180 } as never,
      refreshConversations: vi.fn(async () => {}),
      extendConversation,
    });
  });

  it("只有快过期的行有续期按钮", () => {
    render(<HistoryPage onClose={() => {}} />);
    expect(screen.getByRole("button", { name: /续期保留期 乙快到期/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /续期保留期 丙还行/ })).toBeNull();
  });

  // 续期会改磁盘上文件的时间，属于「点了就改环境」——先问一句，取消就什么都不发。
  it("先二次确认，取消则不发请求", async () => {
    askConfirmMock.mockResolvedValue(false);
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /续期保留期 乙快到期/ }));
    await waitFor(() => expect(askConfirmMock).toHaveBeenCalled());
    expect(extendConversation).not.toHaveBeenCalled();
  });

  // 续期的效果是「按当前保留期从头再走一遍」，不是「+30 天」——文案与请求都按这个来。
  it("确认之后续期，文案说的是按当前保留期重算", async () => {
    askConfirmMock.mockResolvedValue(true);
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /续期保留期 乙快到期/ }));
    await waitFor(() => expect(askConfirmMock).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("按 180 天重新计算"),
    })));
    expect(extendConversation).toHaveBeenCalledWith("c-soon");
  });

  // 右键菜单与行内按钮是同一组选项，别只在一处给入口。
  it("右键菜单里也有续期", async () => {
    askConfirmMock.mockResolvedValue(true);
    render(<HistoryPage onClose={() => {}} />);
    const rows = screen.getAllByTitle(cwd);
    fireEvent.contextMenu(rows[0]);
    const item = await screen.findByRole("menuitem", { name: /续期保留期/ });
    fireEvent.click(item);
    await waitFor(() => expect(extendConversation).toHaveBeenCalledWith("c-soon"));
  });

  // 「保留时间」这一档不再带那句「快过期的排在上面」：排序名本身就够了，
  // 菜单里多一行解释只是噪音（界面上一屏只有三个排序项）。
  it("排序菜单里没有长解释", async () => {
    render(<HistoryPage onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "排序方式" }));
    expect(screen.queryByText(/快过期的排在上面/)).toBeNull();
    expect(screen.getByRole("option", { name: "保留时间" })).toBeInTheDocument();
  });
});
