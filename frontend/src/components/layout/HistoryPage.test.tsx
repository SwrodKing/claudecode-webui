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
