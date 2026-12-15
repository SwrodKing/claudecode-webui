import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SchedulePage } from "./SchedulePage";
import { useAppStore } from "../../store/useAppStore";
import { useScheduleStore, type ScheduleDraft } from "../../store/useScheduleStore";
import type { ScheduleTask } from "../../transport/types";

const task: ScheduleTask = {
  id: "t1",
  name: "每日巡检",
  prompt: "跑一遍测试",
  target: { kind: "new-reuse" },
  workspace: "/w/demo",
  rule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" },
  status: "active",
  next_run: "2026-11-19T01:00:00Z",
  created_at: "2026-11-18T00:00:00Z",
  updated_at: "2026-11-18T00:00:00Z",
};

beforeEach(() => {
  useAppStore.setState({
    workspaces: [{ path: "/w/demo", name: "demo", last_used: "", exists: true }],
    currentWorkspace: "/w/demo",
  });
  // 面板一打开就 load()；测试里不发请求，直接给一份数据。
  useScheduleStore.setState({
    tasks: [task],
    error: null,
    loading: false,
    saving: false,
    load: async () => {},
  });
});

describe("SchedulePage", () => {
  it("列表显示名称、状态与规则摘要", () => {
    render(<SchedulePage onClose={() => {}} />);
    expect(screen.getByText("每日巡检")).toBeTruthy();
    expect(screen.getByText("已开启")).toBeTruthy();
    expect(screen.getByText("每天 09:00")).toBeTruthy();
  });

  // 编辑是**弹窗**（与 BOT 页的「添加机器人」同一个形状）：点任务打开弹窗，
  // 关掉回到列表。原来是整页两态，改弹窗的理由是编辑器有七八项设置，整页切换会
  // 让「改一项再回去看列表」变成两次页面跳转。
  it("点任务打开编辑弹窗，关掉回到列表", () => {
    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("每日巡检"));
    const dialog = screen.getByRole("dialog", { name: "编辑自动化任务" });
    expect(within(dialog).getByText("任务名称")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "保存" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("已开启")).toBeTruthy();
  });

  it("「新建」打开空白编辑器，创建按钮在", () => {
    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("新建"));
    const dialog = screen.getByRole("dialog", { name: "新建自动化任务" });
    expect(within(dialog).getByText("任务内容")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "创建" })).toBeTruthy();
    // 新建态没有「立即执行 / 暂停 / 删除」。
    expect(within(dialog).queryByText("立即执行")).toBeNull();
  });

  // 回归：时间那一行**不能是 `<label>`**。
  //
  // `<label>` 会把其中任意位置的点击转发给第一个 labelable 后代，而 `<button>`
  // （TimeInput 的触发器）也是 labelable——于是点「时间」两个字、点右边的时区
  // 文字，都会把时间面板打开（用户截图报过）。判据是「点时间那行的其它文字，
  // 时间面板不出现」。
  it("点「时间」字样或时区不会打开时间面板", () => {
    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("新建"));
    const dialog = screen.getByRole("dialog", { name: "新建自动化任务" });

    // 面板是挂在 body 上的 Portal，不在 dialog 里——查询要用 screen，不能 within(dialog)。
    // 先确认基线：直接点触发器是能打开的。
    fireEvent.click(within(dialog).getByRole("button", { name: "时间" }));
    expect(screen.getAllByRole("button", { name: "09" }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.queryAllByRole("button", { name: "09" })).toHaveLength(0);

    // 点标签文字与右侧时区：都不该打开面板。
    fireEvent.click(within(dialog).getByText("时间"));
    expect(screen.queryAllByRole("button", { name: "09" })).toHaveLength(0);
    fireEvent.click(within(dialog).getByText("Asia/Shanghai"));
    expect(screen.queryAllByRole("button", { name: "09" })).toHaveLength(0);
  });

  // 「下方空间不足时向上展开」不在这里测：jsdom 的 getBoundingClientRect 全是 0，
  // 必须 stub 几何才走得到那一支，那条用例放在 `common/TimeInput.test.tsx` 里
  // （离被测组件更近，也不会因为这里多一层 Dialog 而绕）。

  // 会话设置（模型 / 推理 / 权限 / 模式）是逐任务的，与 BOT 的默认设置同一个形状：
  // 定时任务投递时没人看着，这几项必须在建任务时定下来。
  it("编辑器里能设模型、权限档位与会话模式", () => {
    useAppStore.setState({
      settings: {
        providers: [
          {
            id: "p1",
            name: "P1",
            base_url: "",
            auth: "x-api-key",
            models_path: "",
            models: ["m1"],
            model_meta: { m1: { reasoning_efforts: ["low", "high"] } },
            subagent_model: "",
            has_key: true,
          },
        ],
        selected: { provider: "p1", model: "m1", effort: "" },
        permission_mode: "workspaceEdit",
        permission_mode_no_sandbox: "default",
        sandbox_enabled: true,
        auto_compact_window: "auto",
        disable_unknown_model_window: false,
      } as never,
    });
    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("新建"));
    const dialog = screen.getByRole("dialog", { name: "新建自动化任务" });
    expect(within(dialog).getByRole("button", { name: "模型" })).toBeTruthy();
    // 推理等级跟「实际会用哪个模型」走：没显式选模型时也渲染（与 BOT 页同一条）。
    expect(within(dialog).getByRole("button", { name: "推理等级" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "权限档位" })).toBeTruthy();
    // 会话模式是标准 / 极简 / 聊天三档下拉（不再是「极简」一颗开关）。
    expect(within(dialog).getByRole("button", { name: "会话模式" })).toBeTruthy();
  });

  // 页头「新建」是主题色按钮（编辑动作都进了弹窗页脚）；旁边那颗「刷新」是兜底
  // 入口（主路是系统通道的 `schedules.changed` 推送）。
  it("页头「新建」用统一尺寸与主题色；刷新按钮是兜底", () => {
    render(<SchedulePage onClose={() => {}} />);
    const primary = screen.getByRole("button", { name: "新建" });
    const primaryClasses = primary.className.split(/\s+/);
    expect(primaryClasses).toContain("bg-brand");
    expect(primaryClasses).toContain("px-2.5");
    expect(primaryClasses).toContain("py-1.5");
    // 刷新是次要按钮：点了就走 store 的 load。
    expect(screen.getByRole("button", { name: "刷新" }).className.split(/\s+/)).not.toContain("bg-brand");
  });

  it("点刷新重拉一次任务列表", async () => {
    const load = vi.fn(async () => {});
    useScheduleStore.setState({ load });
    try {
      render(<SchedulePage onClose={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2)); // 挂载一次 + 点刷新一次
    } finally {
      useScheduleStore.setState({ load: async () => {} });
    }
  });

  it("列表为空时给一句人话", () => {
    useScheduleStore.setState({ tasks: [] });
    render(<SchedulePage onClose={() => {}} />);
    expect(screen.getByText(/还没有自动化任务/)).toBeTruthy();
  });

  // 整页视图（不再是弹窗）：页头 h-14 与对话区对齐，动作在页头右侧，
  // 内容区自己滚动、自己留安全区——「返回列表 / 新建」不再沉在屏幕最下方。
  it("整页视图：页头动作 + 可滚动内容区", () => {
    render(<SchedulePage onClose={() => {}} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "自动化任务" })).toBeTruthy();

    const body = screen.getByText("每日巡检").closest(".dsh-scroll") as HTMLElement;
    expect(body).toBeTruthy();
    // 三条缺一不可：`flex-1` 拿到剩余高度、`min-h-0` 允许它被压到视口内（否则 flex 子项
    // 按内容撑开、`overflow-y-auto` 永远没有溢出，手指划它不会有反应——技能页踩过同一个坑）、
    // `overflow-y-auto` 才是滚动容器本身（滚动归属的约定见 frontend/AGENTS.md 26.1）。
    const bodyClasses = body.className.split(/\s+/);
    expect(bodyClasses).toContain("flex-1");
    expect(bodyClasses).toContain("min-h-0");
    expect(bodyClasses).toContain("overflow-y-auto");
    expect(body.className).toContain("px-4");
    expect(body.className).toContain("pb-[calc(env(safe-area-inset-bottom");
  });

  it("页头的关闭按钮回到对话区", () => {
    const onClose = vi.fn();
    render(<SchedulePage onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 运行记录：成功那条显示「成功」而不是对话 id（一串 UUID 对用户没有信息量），
  // 点它仍然能打开那次投递的对话——打开了才回对话区（与历史记录页同一条规矩），
  // 打不开就留在这一页，否则功能页盖在上面，用户以为点了没反应。
  it("运行记录里打开对话成功才回对话区", async () => {
    const onClose = vi.fn();
    const openConversation = vi.fn(async () => true);
    useAppStore.setState({ openConversation });
    useScheduleStore.setState({
      deliveries: async () => [{ at: "2026-11-19T01:00:00Z", conversation_id: "c-9", prompt: "跑一遍测试" }],
    });

    render(<SchedulePage onClose={onClose} />);
    fireEvent.click(screen.getByText("每日巡检"));

    expect(await screen.findByText("成功")).toBeTruthy();
    expect(screen.queryByText("c-9")).toBeNull();

    fireEvent.click(screen.getByText("成功"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(openConversation).toHaveBeenCalledWith("c-9");
  });

  it("对话打不开时留在自动化任务页", async () => {
    const onClose = vi.fn();
    const openConversation = vi.fn(async () => false);
    useAppStore.setState({ openConversation });
    useScheduleStore.setState({
      deliveries: async () => [{ at: "2026-11-19T01:00:00Z", conversation_id: "c-9", prompt: "跑一遍测试" }],
    });

    render(<SchedulePage onClose={onClose} />);
    fireEvent.click(screen.getByText("每日巡检"));
    fireEvent.click(await screen.findByText("成功"));

    await waitFor(() => expect(openConversation).toHaveBeenCalledWith("c-9"));
    expect(onClose).not.toHaveBeenCalled();
  });

  // 失败那条写「失败 + 原因」，成功那条写「成功」——不显示对话 id。
  it("运行记录：失败显示失败与原因", async () => {
    useScheduleStore.setState({
      deliveries: async () => [
        { at: "2026-11-19T01:00:00Z", prompt: "跑一遍测试", error: "工作区不可用" },
      ],
    });
    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("每日巡检"));
    expect(await screen.findByText(/失败 · 工作区不可用/)).toBeTruthy();
  });

  // 执行位置可以选「指定对话」：选完弹窗挑一条，工作区跟着那条对话走
  // （对话属于它自己的目录，`--resume` 按 cwd 找转录，不一致时每轮投递都失败）。
  it("执行位置选指定对话：弹窗挑一条，工作区跟着对齐并带 id 提交", async () => {
    const save = vi.fn(async (_draft: ScheduleDraft) => task);
    useScheduleStore.setState({ save });
    useAppStore.setState({
      conversations: [
        {
          id: "c-1",
          cwd: "/w/other",
          title: "部署脚本",
          created_at: "2026-01-01T00:00:00Z",
          last_active: "2026-01-01T00:00:00Z",
          last_message_at: "2026-03-01T00:00:00Z",
          messages: 3,
          archived: false,
          live: false,
        },
      ],
      refreshConversations: async () => {},
    });

    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("新建"));
    const dialog = screen.getByRole("dialog", { name: "新建自动化任务" });

    // 默认是「新建对话并复用」，没有挑对话的按钮。
    expect(within(dialog).queryByText("选择一条对话…")).toBeNull();

    // 把执行位置换成「指定对话」。
    fireEvent.click(within(dialog).getByRole("button", { name: "执行位置" }));
    fireEvent.click(screen.getByRole("option", { name: "指定对话" }));
    fireEvent.click(within(dialog).getByText("选择一条对话…"));

    // 弹窗里挑一条：挑完弹窗关闭，按钮上显示标题。
    const picker = screen.getByRole("dialog", { name: "选择对话" });
    fireEvent.click(within(picker).getByText("部署脚本"));
    expect(screen.queryByRole("dialog", { name: "选择对话" })).toBeNull();
    expect(within(dialog).getByText("部署脚本")).toBeTruthy();

    fireEvent.change(within(dialog).getByPlaceholderText("例如：每日巡检"), { target: { value: "巡检" } });
    fireEvent.change(within(dialog).getByPlaceholderText("到点后发给 Claude 的那句话"), { target: { value: "跑测试" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const draft = save.mock.calls[0]![0];
    expect(draft.target).toEqual({ kind: "conversation", conversation_id: "c-1" });
    expect(draft.workspace).toBe("/w/other");
  });

  // 「指定对话」不摆会话设置：那条对话有自己的模型 / 推理 / 权限 / 模式，
  // 任务只是往里投一句话。摆一个不生效的下拉，用户会以为「选了仅查看就真的只读」。
  it("执行位置选指定对话时隐藏会话设置，且不提交 settings", async () => {
    const save = vi.fn(async (_draft: ScheduleDraft) => task);
    useScheduleStore.setState({ save });
    useAppStore.setState({
      conversations: [
        {
          id: "c-1",
          cwd: "/w/other",
          title: "部署脚本",
          created_at: "2026-01-01T00:00:00Z",
          last_active: "2026-01-01T00:00:00Z",
          messages: 3,
          archived: false,
          live: false,
        },
      ],
      refreshConversations: async () => {},
    });

    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("新建"));
    const dialog = screen.getByRole("dialog", { name: "新建自动化任务" });

    // 默认（新建对话并复用）有会话设置。
    expect(within(dialog).getByRole("button", { name: "权限档位" })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "执行位置" }));
    fireEvent.click(screen.getByRole("option", { name: "指定对话" }));
    fireEvent.click(within(dialog).getByText("选择一条对话…"));
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择对话" })).getByText("部署脚本"));

    // 换成指定对话：整块会话设置消失，换一句「沿用这条对话自己的」。
    expect(within(dialog).queryByRole("button", { name: "权限档位" })).toBeNull();
    expect(within(dialog).queryByRole("switch", { name: "极简模式" })).toBeNull();
    expect(within(dialog).getByText(/沿用这条对话自己的/)).toBeTruthy();

    fireEvent.change(within(dialog).getByPlaceholderText("例如：每日巡检"), { target: { value: "巡检" } });
    fireEvent.change(within(dialog).getByPlaceholderText("到点后发给 Claude 的那句话"), { target: { value: "跑测试" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].settings).toEqual({});
  });

  // 选了「指定对话」却没挑一条：后端会拒绝，但错误条离这一行很远，先在表单里说。
  it("指定对话没挑时提交被拦下", async () => {
    const save = vi.fn(async (_draft: ScheduleDraft) => task);
    useScheduleStore.setState({ save });
    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("新建"));
    const dialog = screen.getByRole("dialog", { name: "新建自动化任务" });
    fireEvent.change(within(dialog).getByPlaceholderText("例如：每日巡检"), { target: { value: "巡检" } });
    fireEvent.change(within(dialog).getByPlaceholderText("到点后发给 Claude 的那句话"), { target: { value: "跑测试" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "执行位置" }));
    fireEvent.click(screen.getByRole("option", { name: "指定对话" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "创建" }));

    expect(await within(dialog).findByText(/先选一条对话/)).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  // 选了对话之后工作区就是那条对话的目录：**不给下拉**（摆一个能选别的值的控件
  // 等于邀请用户造一条「对话与工作区对不上」的任务，后端会拒绝保存）。
  // 目录还没授权时给一个直接入口，而不是只丢一句「会被拒绝」。
  it("指定对话时工作区只读；未授权时能就地添加", async () => {
    const authorizeWorkspace = vi.fn(async () => ({ state: "added" as const }));
    useAppStore.setState({
      conversations: [
        {
          id: "c-1",
          cwd: "/w/other",
          title: "部署脚本",
          created_at: "2026-01-01T00:00:00Z",
          last_active: "2026-01-01T00:00:00Z",
          messages: 3,
          archived: false,
          live: false,
        },
      ],
      refreshConversations: async () => {},
      authorizeWorkspace,
    });

    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("新建"));
    const dialog = screen.getByRole("dialog", { name: "新建自动化任务" });

    // 默认档位（新建对话并复用）有工作区下拉。
    expect(within(dialog).getByRole("button", { name: "关联工作区" })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "执行位置" }));
    fireEvent.click(screen.getByRole("option", { name: "指定对话" }));
    fireEvent.click(within(dialog).getByText("选择一条对话…"));
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择对话" })).getByText("部署脚本"));

    // 换成只读展示：没有那颗下拉了，**工作区名**写在旁边（不是完整路径），
    // 完整路径挂在 `title` 上供悬浮查看。
    expect(within(dialog).queryByRole("button", { name: "关联工作区" })).toBeNull();
    const label = within(dialog).getByText("other");
    expect(label.getAttribute("title")).toBe("/w/other");
    expect(within(dialog).queryByText("/w/other")).toBeNull();

    // 该目录不在授权列表里：给出入口，点了就走 authorizeWorkspace。
    fireEvent.click(within(dialog).getByRole("button", { name: "添加为工作区" }));
    await waitFor(() => expect(authorizeWorkspace).toHaveBeenCalledWith("/w/other"));
  });

  // 工作区下拉的选项显示**工作区名**（用户配的名字，没配用目录名），不是绝对路径。
  it("工作区下拉只显示工作区名", () => {
    useAppStore.setState({
      workspaces: [
        { path: "/vol1/@appshare/ClaudeCode/claudecode-webui", name: "webui", last_used: "", exists: true },
        { path: "/w/plain", name: "", last_used: "", exists: true },
      ],
      currentWorkspace: "/vol1/@appshare/ClaudeCode/claudecode-webui",
    });
    render(<SchedulePage onClose={() => {}} />);
    fireEvent.click(screen.getByText("新建"));
    const dialog = screen.getByRole("dialog", { name: "新建自动化任务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "关联工作区" }));
    expect(screen.getByRole("option", { name: "webui" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "plain" })).toBeTruthy();
    expect(screen.queryByText("/vol1/@appshare/ClaudeCode/claudecode-webui")).toBeNull();
  });
});

vi.mock("../../lib/runtime", async (orig) => {
  const actual = await orig<typeof import("../../lib/runtime")>();
  return { ...actual, apiFetch: vi.fn(async () => ({ tasks: [] })) };
});
