import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { CliSettings } from "./CliSettings";
import { SystemDialogs } from "../../common/SystemDialogs";
import { useAppStore } from "../../../store/useAppStore";

// 「设置 → CLI」放的都是与会话进程直接相关的值：子代理的并发 / 嵌套深度映射成
// claude 子进程环境变量（新会话生效），空闲回收与常驻会话数由宿主自己执行。
describe("设置 → CLI", () => {
  const saveSettings = vi.fn(async () => true);
  const applySandbox = vi.fn(async () => ({ ok: true }));

  beforeEach(() => {
    localStorage.clear();
    saveSettings.mockClear();
    applySandbox.mockClear();
    useAppStore.setState({
      settings: {
        idle_minutes: 10,
        max_sessions: 8,
        subagent_max_concurrent: 10,
        subagent_spawn_depth: 1,
        sandbox_enabled: true,
      } as never,
      info: null,
      sessions: [],
      // 沙箱依赖的探测结果也要复位：它决定权限菜单给出哪一套档位，
      // 上一个用例把它改成「不可用」之后，下一个用例会拿到原生那几档。
      sandbox: null,
      settingsSaving: false,
      saveSettings: saveSettings as never,
      applySandbox: applySandbox as never,
    });
  });

  it("各项都在：默认会话模式、时间线、默认权限、并发子代理、递归深度、命令沙箱、常驻会话数、空闲回收、转录保留期、提交署名、非必要流量", () => {
    render(<CliSettings />);
    for (const title of [
      "默认会话模式",
      "时间线",
      "默认权限",
      "并发子代理",
      "子代理递归深度",
      "命令沙箱",
      "自动审查",
      "常驻会话数",
      "空闲回收",
      "转录保留期",
      "提交署名",
      "非必要流量",
    ]) {
      expect(screen.getByText(title)).toBeInTheDocument();
    }
    // 定时报告随「时间线」一起开启，不再有单独的开关。
    expect(screen.queryByText("时间线定时报告")).toBeNull();
    // 会话标题与 CLI 无关（宿主直接请求模型，不改进程启动参数），住在「通用」。
    expect(screen.queryByText("会话标题")).toBeNull();
  });

  // 子代理那两项是**唯一要新建会话才生效**的两项（其余改完立刻生效），所以排在最末：
  // 夹在中间时「改完没反应」会被当成 bug。这条用文档顺序钉住，别为了美观挪回去。
  it("子代理两项排在「免审批命令前缀」之前，提交署名在最末", () => {
    const { container } = render(<CliSettings />);
    // 行的根节点就是 `Section.SettingRow` 那个带 `last:border-b-0` 的 div。
    const rows = [...container.querySelectorAll("div")].filter(
      (el) => el.className.includes("border-b") && el.className.includes("last:border-b-0"),
    );
    const titles = rows.map((row) => row.firstElementChild?.textContent ?? "");
    expect(titles).toHaveLength(14);
    // 时间线紧跟默认会话模式：决定新会话能力，定时报告随它一起启用。
    expect(titles[1]).toContain("时间线");
    // 持久终端紧随时间线：同属新会话的模型能力开关。
    expect(titles[2]).toContain("持久终端");
    // 自动审查紧跟在命令沙箱后面：同属「权限菜单里有哪些档位」的开关。
    expect(titles[5]).toContain("自动审查");
    // 与「空闲回收」挨着，但排在子代理那两项之前：它同属「只作用于新建会话」那组。
    expect(titles[7]).toContain("空闲回收");
    expect(titles[8]).toContain("转录保留期");
    expect(titles[9]).toContain("并发子代理");
    expect(titles[10]).toContain("子代理递归深度");
    // 前缀豁免在前：它同属「只作用于新建会话」的一组，但性质特殊
    // （不改沙箱边界，只改问不问人）。
    expect(titles[11]).toContain("免审批命令前缀");
    // 提交署名与非必要流量在整页最末：两者都不归 ccweb 执行，只是把 CLI 的
    // 一个设置项转成开关（前者 attribution，后者 DISABLE_NONESSENTIAL_TRAFFIC），
    // 改完只影响新会话。
    expect(titles[12]).toContain("提交署名");
    expect(titles[13]).toContain("非必要流量");
  });

  // 保留期是 claude 的 `cleanupPeriodDays`：默认 180、范围 30–3650，落的是
  // `cleanup_period_days` 补丁。**0 必须被夹到 1**——CLI 对 0 的处理是拒绝启动，
  // 那会让所有会话都起不来。
  it("转录保留期默认 180，失焦时落补丁", async () => {
    useAppStore.setState({ settings: { cleanup_period_days: 180 } as never });
    render(<CliSettings />);
    const input = screen.getByRole("textbox", { name: "转录保留期" }) as HTMLInputElement;
    expect(input.value).toBe("180");
    await act(async () => {
      fireEvent.change(input, { target: { value: "365" } });
      fireEvent.blur(input);
    });
    expect(saveSettings).toHaveBeenCalledWith({ cleanup_period_days: 365 });
  });

  it("转录保留期夹在 30–3650 之间：0 落成 30、过大落成 3650", async () => {
    useAppStore.setState({ settings: { cleanup_period_days: 180 } as never });
    const { unmount } = render(<CliSettings />);
    await act(async () => {
      const input = screen.getByRole("textbox", { name: "转录保留期" });
      fireEvent.change(input, { target: { value: "0" } });
      fireEvent.blur(input);
    });
    expect(saveSettings).toHaveBeenCalledWith({ cleanup_period_days: 30 });
    unmount();

    saveSettings.mockClear();
    useAppStore.setState({ settings: { cleanup_period_days: 180 } as never });
    render(<CliSettings />);
    await act(async () => {
      const input = screen.getByRole("textbox", { name: "转录保留期" });
      fireEvent.change(input, { target: { value: "99999" } });
      fireEvent.blur(input);
    });
    expect(saveSettings).toHaveBeenCalledWith({ cleanup_period_days: 3650 });
  });

  it("转录保留期与当前值相同时不发补丁", async () => {
    useAppStore.setState({ settings: { cleanup_period_days: 180 } as never });
    render(<CliSettings />);
    await act(async () => {
      const input = screen.getByRole("textbox", { name: "转录保留期" });
      fireEvent.blur(input);
    });
    expect(saveSettings).not.toHaveBeenCalled();
  });

  // 提交署名默认关闭：设置里没有这个字段时下拉必须显示「关闭」，
  // 而且它**不是** applySandbox 那条路（不需要重开会话，只对新建会话生效）。
  it("提交署名默认显示关闭，选「开启」落 commit_attribution 补丁", async () => {
    useAppStore.setState({ settings: { idle_minutes: 10 } as never });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "提交署名" });
    expect(trigger).toHaveTextContent("关闭");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "开启" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ commit_attribution: true });
    expect(applySandbox).not.toHaveBeenCalled();
  });

  it("提交署名已是开启时选「关闭」落 false 补丁", async () => {
    useAppStore.setState({ settings: { commit_attribution: true } as never });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "提交署名" });
    expect(trigger).toHaveTextContent("开启");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "关闭" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ commit_attribution: false });
  });

  // 非必要流量开关默认「拦截」（注入 DISABLE_NONESSENTIAL_TRAFFIC）；选「允许」落
  // nonessential_traffic_allowed: true（不注入）。注意这颗开关与提交署名方向相反：
  // 它的默认值就是「拦」，所以默认态必须显示「拦截」而不是「允许」。
  it("非必要流量默认拦截，选「允许」落 nonessential_traffic_allowed: true", async () => {
    useAppStore.setState({ settings: { idle_minutes: 10 } as never });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "非必要流量" });
    expect(trigger).toHaveTextContent("拦截");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "允许" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ nonessential_traffic_allowed: true });
    expect(applySandbox).not.toHaveBeenCalled();
  });

  it("非必要流量已允许时选「拦截」落 false 补丁", async () => {
    useAppStore.setState({ settings: { nonessential_traffic_allowed: true } as never });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "非必要流量" });
    expect(trigger).toHaveTextContent("允许");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "拦截" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ nonessential_traffic_allowed: false });
  });

  // 沙箱开关是**进程启动参数**：改它必须重开存活的会话，所以先确认。
  // 一条会话都没在跑时不问——没有进程要重开。
  it("切换命令沙箱：没有存活会话时直接保存并重开（不问）", async () => {
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "命令沙箱" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "关闭" }).click();
    });
    expect(applySandbox).toHaveBeenCalledWith(false);
    expect(screen.queryByText("关闭命令沙箱？")).toBeNull();
  });

  it("切换命令沙箱：有存活会话时先确认，取消就不动", async () => {
    useAppStore.setState({ sessions: [{ id: "a" }, { id: "b" }] as never });
    render(
      <>
        <SystemDialogs />
        <CliSettings />
      </>,
    );
    await act(async () => {
      screen.getByRole("button", { name: "命令沙箱" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "关闭" }).click();
    });
    expect(await screen.findByText("关闭命令沙箱？")).toBeInTheDocument();
    expect(screen.getByText(/重开 2 个正在运行的会话/)).toBeInTheDocument();

    await act(async () => {
      screen.getByText("取消").click();
    });
    expect(applySandbox).not.toHaveBeenCalled();
  });

  it("切换命令沙箱：有存活会话时确认后落 applySandbox", async () => {
    useAppStore.setState({ sessions: [{ id: "a" }] as never });
    render(
      <>
        <SystemDialogs />
        <CliSettings />
      </>,
    );
    await act(async () => {
      screen.getByRole("button", { name: "命令沙箱" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "关闭" }).click();
    });
    await act(async () => {
      screen.getByText("继续并重开").click();
    });
    expect(applySandbox).toHaveBeenCalledWith(false);
  });

  // 依赖缺失时不允许打开：后端启动检测会照旧把沙箱关掉，界面上留着「开启」
  // 只会让人以为它生效了。
  it("依赖不可用时切「开启」只弹提示，不发请求", async () => {
    useAppStore.setState({
      settings: { sandbox_enabled: false } as never,
      sandbox: { available: false, note: "未安装" } as never,
    });
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "命令沙箱" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "开启" }).click();
    });
    expect(applySandbox).not.toHaveBeenCalled();
    expect(useAppStore.getState().toast?.text).toContain("安装沙箱依赖");
  });

  it("自动审查默认关闭，选「开启」落 auto_mode_enabled 补丁", async () => {
    useAppStore.setState({ settings: { idle_minutes: 10 } as never });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "自动审查" });
    expect(trigger).toHaveTextContent("关闭");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "开启" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ auto_mode_enabled: true });
  });

  // 自动审查是会话级档位，开启后也不能出现在设置页的默认权限菜单里。
  it("自动审查开启后，默认权限菜单仍不包含该档位", async () => {
    for (const sandbox of [true, false]) {
      useAppStore.setState({
        settings: {
          permission_mode: sandbox ? "workspaceEdit" : "default",
          permission_mode_no_sandbox: "default",
          sandbox_enabled: sandbox,
          auto_mode_enabled: true,
        } as never,
      });
      const { unmount } = render(<CliSettings />);
      await act(async () => {
        screen.getByRole("button", { name: "默认权限" }).click();
      });
      expect(screen.queryByRole("option", { name: /^自动审查/ })).toBeNull();
      unmount();
    }
  });

  // 默认权限从「通用」搬到这里，紧挨着决定它档位集合的命令沙箱（见 lib/permissionModes）。
  it("默认权限走下拉，选中后落 permission_mode 补丁", async () => {
    useAppStore.setState({ settings: { permission_mode: "workspaceEdit", sandbox_enabled: true } as never });
    render(<CliSettings />);
    expect(screen.getByRole("button", { name: "默认权限" })).toHaveTextContent("工作区内修改");
    await act(async () => {
      screen.getByRole("button", { name: "默认权限" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: /^仅查看/ }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ permission_mode: "readOnly" });
  });

  // 沙箱关着时这一行改的是**另一份**默认（`permission_mode_no_sandbox`）。
  // 两份各存各的：切开关不动任何一份，所以切回去还是原来那一档，用户的选择
  // 不会被回落值吃掉。
  it("沙箱关着时改的是沙箱关那一份默认，不覆盖沙箱开那份", async () => {
    useAppStore.setState({
      settings: {
        permission_mode: "workspaceEdit",
        permission_mode_no_sandbox: "default",
        sandbox_enabled: false,
      } as never,
    });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "默认权限" });
    expect(trigger).toHaveTextContent("默认模式");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: /^接受编辑/ }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ permission_mode_no_sandbox: "acceptEdits" });
    expect(saveSettings).not.toHaveBeenCalledWith({ permission_mode: "acceptEdits" });
  });

  // 图标与输入框工具条那一份是同一套映射：两处菜单摆在一起时同一档得是同一个形状。
  // 触发器那枚也跟着当前档位换，不是写死一枚盾牌。
  it("默认权限的菜单项与触发器都带档位图标", () => {
    useAppStore.setState({ settings: { permission_mode: "readOnly", sandbox_enabled: true } as never });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "默认权限" });
    expect(trigger.querySelector("svg")).not.toBeNull();

    fireEvent.click(trigger);
    // 计划模式不在菜单里（已撤档，见 lib/permissionModes 的 PLAN_PERMISSION_MODE）。
    for (const name of [/^仅查看/, /^工作区内修改/, /^完全权限/]) {
      expect(screen.getByRole("option", { name }).querySelector("svg")).not.toBeNull();
    }
    expect(screen.queryByRole("option", { name: /^计划模式/ })).toBeNull();
    // 设置页这一份仍然带说明行（与对话框那份的差别就在这里）。
    expect(screen.getByText("能看能跑只读命令，写文件会被拒绝")).toBeInTheDocument();
  });

  // 撤档之前选过 plan 的配置里还躺着它：设置页要如实显示，不能折成别的档
  // （折了就是让界面撒谎——「工作区内修改」承诺免审批，而进程实际只读）。
  it("配置里仍停在 plan 时下拉如实显示它，而不是折成别的档", () => {
    useAppStore.setState({ settings: { permission_mode: "plan", sandbox_enabled: true } as never });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "默认权限" });
    expect(trigger).toHaveTextContent("计划模式");
    fireEvent.click(trigger);
    expect(screen.getByRole("option", { name: /^计划模式/ })).toBeInTheDocument();
  });

  // 危险档位设成默认同样要二次确认（与输入框工具条那条同一套判定）。
  it("默认权限选「完全权限」先确认，取消则不落补丁", async () => {
    useAppStore.setState({ settings: { permission_mode: "workspaceEdit", sandbox_enabled: true } as never });
    render(
      <>
        <SystemDialogs />
        <CliSettings />
      </>,
    );
    await act(async () => {
      screen.getByRole("button", { name: "默认权限" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: /^完全权限/ }).click();
    });
    expect(await screen.findByText("切换到「完全权限」？")).toBeInTheDocument();
    await act(async () => {
      screen.getByText("保持当前设置").click();
    });
    expect(saveSettings).not.toHaveBeenCalledWith({ permission_mode: "bypassPermissions" });
  });

  // 沙箱关着时这一档没有沙箱可跳：名字与说明都得如实（见 lib/labels / permissionModes）。
  it("沙箱关着时那一档叫「跳过权限」，说明里不提沙箱", async () => {
    useAppStore.setState({
      settings: { permission_mode_no_sandbox: "default", sandbox_enabled: false } as never,
    });
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "默认权限" }).click();
    });
    expect(screen.getByRole("option", { name: /^跳过权限/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /^完全权限/ })).toBeNull();
    expect(screen.queryByText(/跳出沙箱/)).toBeNull();
  });

  // 并发上限是输入框：只收数字，失焦时夹到 1–50 并落补丁。
  it("并发子代理是输入框，失焦时落 subagent_max_concurrent 补丁", async () => {
    render(<CliSettings />);
    const input = screen.getByRole("textbox", { name: "并发子代理" });
    await act(async () => {
      fireEvent.change(input, { target: { value: "23" } });
      fireEvent.blur(input);
    });
    expect(saveSettings).toHaveBeenCalledWith({ subagent_max_concurrent: 23 });
  });

  it("并发子代理只收数字，字母与符号被吞掉", async () => {
    render(<CliSettings />);
    const input = screen.getByRole("textbox", { name: "并发子代理" });
    await act(async () => {
      fireEvent.change(input, { target: { value: "1a2 个" } });
    });
    expect(input).toHaveValue("12");
  });

  it("并发子代理超出上限时夹到 50", async () => {
    render(<CliSettings />);
    const input = screen.getByRole("textbox", { name: "并发子代理" });
    await act(async () => {
      fireEvent.change(input, { target: { value: "999" } });
      fireEvent.blur(input);
    });
    expect(input).toHaveValue("50");
    expect(saveSettings).toHaveBeenCalledWith({ subagent_max_concurrent: 50 });
  });

  // 清空后失焦不能发 subagent_max_concurrent: 0（后端会 400），直接回填原值。
  it("并发子代理清空后失焦回填原值，不发请求", async () => {
    render(<CliSettings />);
    const input = screen.getByRole("textbox", { name: "并发子代理" });
    await act(async () => {
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.blur(input);
    });
    expect(input).toHaveValue("10");
    expect(saveSettings).not.toHaveBeenCalled();
  });

  // 深度 1 是「关闭嵌套」，标签必须自己说清楚，否则「1 层」看起来像缺省没读出来。
  it("递归深度走下拉，1 层标注为关闭嵌套", async () => {
    render(<CliSettings />);
    expect(screen.getByRole("button", { name: "子代理递归深度" })).toHaveTextContent("1 层（不嵌套）");
    await act(async () => {
      screen.getByRole("button", { name: "子代理递归深度" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "3 层" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ subagent_spawn_depth: 3 });
  });

  // 保存失败时 store 里的值没变：输入框必须回填真实生效的那个数，
  // 否则界面会一直显示一个从没落盘的 25。
  it("并发子代理保存失败时回填原值", async () => {
    const failing = vi.fn(async () => false);
    useAppStore.setState({ saveSettings: failing as never });
    render(<CliSettings />);
    const input = screen.getByRole("textbox", { name: "并发子代理" });
    await act(async () => {
      fireEvent.change(input, { target: { value: "25" } });
      fireEvent.blur(input);
    });
    expect(failing).toHaveBeenCalledWith({ subagent_max_concurrent: 25 });
    expect(input).toHaveValue("10");
  });

  it("常驻会话数按 2 个步进，落的是 max_sessions 补丁", async () => {
    useAppStore.setState({ settings: { max_sessions: 8 } as never });
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "增加常驻会话数" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ max_sessions: 10 });
  });

  it("常驻会话数向下也按 2 个步进", async () => {
    useAppStore.setState({ settings: { max_sessions: 10 } as never });
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "减少常驻会话数" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ max_sessions: 8 });
  });

  // 手改成 7 之后按一次要落到最近档位（10），而不是 7+2=9。
  it("常驻会话数把非档位值归到最近档位再步进", async () => {
    useAppStore.setState({ settings: { max_sessions: 7 } as never });
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "增加常驻会话数" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ max_sessions: 10 });
  });

  it("常驻会话数到达 6/12 时按钮禁用", () => {
    useAppStore.setState({ settings: { max_sessions: 6 } as never });
    const { unmount } = render(<CliSettings />);
    expect(screen.getByRole("button", { name: "减少常驻会话数" })).toBeDisabled();
    unmount();

    useAppStore.setState({ settings: { max_sessions: 12 } as never });
    render(<CliSettings />);
    expect(screen.getByRole("button", { name: "增加常驻会话数" })).toBeDisabled();
  });

  it("空闲回收按 5 分钟步进，落的是 idle_minutes 补丁", async () => {
    useAppStore.setState({ settings: { idle_minutes: 10 } as never });
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "延长空闲回收" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ idle_minutes: 15 });
  });

  it("空闲回收向下也按 5 分钟步进", async () => {
    useAppStore.setState({ settings: { idle_minutes: 15 } as never });
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "缩短空闲回收" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ idle_minutes: 10 });
  });

  // 配置文件被手改成不在档位上的值时，按一次要落到最近的档位，而不是 7+5=12。
  it("空闲回收把非档位值归到最近档位再步进", async () => {
    useAppStore.setState({ settings: { idle_minutes: 7 } as never });
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "延长空闲回收" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ idle_minutes: 10 });
  });

  it("空闲回收到达边界时按钮禁用", () => {
    useAppStore.setState({ settings: { idle_minutes: 5 } as never });
    const { unmount } = render(<CliSettings />);
    expect(screen.getByRole("button", { name: "缩短空闲回收" })).toBeDisabled();
    unmount();

    useAppStore.setState({ settings: { idle_minutes: 60 } as never });
    render(<CliSettings />);
    expect(screen.getByRole("button", { name: "延长空闲回收" })).toBeDisabled();
  });
});

// 连点两次 ± 会各发一个 PATCH：落库顺序与点击顺序无关的话，最终生效的可能是
// 先点的那个档位（界面上停在 10，保存完又跳回 8）。保存必须串行。
describe("设置 → CLI：档位连点", () => {
  it("连点两次依次发两个补丁，最终显示最后点到的档位", async () => {
    const calls: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const save = vi.fn(async (patch: { max_sessions?: number }) => {
      if (patch.max_sessions !== undefined) calls.push(patch.max_sessions);
      await gate;
      return true;
    });
    useAppStore.setState({
      settings: {
        idle_minutes: 10,
        max_sessions: 8,
        subagent_max_concurrent: 10,
        subagent_spawn_depth: 1,
      } as never,
      settingsSaving: false,
      saveSettings: save as never,
    });

    // 用 within(container) 限定在自己这棵树里：上一个用例留下的实例可能还挂着。
    const { container } = render(<CliSettings />);
    const view = within(container);
    const inc = view.getByRole("button", { name: "增加常驻会话数" });
    // 两次真实点击之间会有一次渲染（`shownSessions` 已在 10），所以分两次点。
    await act(async () => {
      fireEvent.click(inc);
    });
    await act(async () => {
      fireEvent.click(inc);
    });
    // 草稿先到 12（8 → 10 → 12）：第二次点击是在第一次的回包之前发生的。
    expect(inc.parentElement).toHaveTextContent("−12+");
    expect(calls).toEqual([10]); // 第二个补丁排在第一个后面

    await act(async () => {
      release();
      await gate;
    });
    await act(async () => {});
    // 补丁按点击顺序落库（真实 store 也会在保存后把新值写回 settings）。
    expect(calls).toEqual([10, 12]);
  });

  // 控件是**一颗按钮**（与「查看快捷键」同一形态）：列表长短不定，塞进设置行会
  // 把下面几行挤出屏幕，所以编辑在弹窗里做。
  it("免审批命令前缀：设置行是一颗按钮，点开才出编辑弹窗", () => {
    useAppStore.setState({
      settings: {
        idle_minutes: 10,
        max_sessions: 8,
        subagent_max_concurrent: 10,
        subagent_spawn_depth: 1,
        sandbox_enabled: true,
        bash_prefixes: ["python3", "go"],
      } as never,
      sessions: [],
      settingsSaving: false,
      saveSettings: vi.fn(async () => true) as never,
    });

    render(<CliSettings />);
    // 行内不再有可编辑的 textarea。
    expect(screen.queryByRole("textbox", { name: "免审批命令前缀" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "编辑前缀" }));
    expect(screen.getByRole("dialog", { name: "免审批命令前缀" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "第 1 条前缀" })).toHaveValue("python3");
    expect(screen.getByRole("textbox", { name: "第 2 条前缀" })).toHaveValue("go");
  });

  // 沙箱关掉时后端不加这些规则（见 settings.BashToolRulesFor）：没有沙箱时
  // 免审批等于让命令无隔离执行。界面必须如实说，否则用户以为填了却没生效。
  it("免审批命令前缀：沙箱关掉时说明这些前缀不生效", () => {
    useAppStore.setState({
      settings: {
        idle_minutes: 10,
        max_sessions: 8,
        subagent_max_concurrent: 10,
        subagent_spawn_depth: 1,
        sandbox_enabled: false,
        bash_prefixes: ["python3"],
      } as never,
      sessions: [],
      settingsSaving: false,
      saveSettings: vi.fn(async () => true) as never,
    });

    render(<CliSettings />);
    expect(screen.getByText(/这些前缀暂不生效/)).toBeInTheDocument();
  });

  it("免审批命令前缀：沙箱开着时不显示那条失效提示", () => {
    useAppStore.setState({
      settings: {
        idle_minutes: 10,
        max_sessions: 8,
        subagent_max_concurrent: 10,
        subagent_spawn_depth: 1,
        sandbox_enabled: true,
        bash_prefixes: ["python3"],
      } as never,
      sessions: [],
      settingsSaving: false,
      saveSettings: vi.fn(async () => true) as never,
    });

    render(<CliSettings />);
    expect(screen.queryByText(/这些前缀暂不生效/)).not.toBeInTheDocument();
  });
});

describe("设置 → CLI → 时间线", () => {
  it("默认显示关闭，选「开启」写入 timeline_enabled: true", async () => {
    const save = vi.fn(async () => true);
    useAppStore.setState({
      settings: {
        idle_minutes: 10,
        max_sessions: 8,
        subagent_max_concurrent: 10,
        subagent_spawn_depth: 1,
        sandbox_enabled: true,
      } as never,
      info: null,
      sessions: [],
      sandbox: null,
      settingsSaving: false,
      saveSettings: save as never,
      applySandbox: vi.fn(async () => ({ ok: true })) as never,
    });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "时间线" });
    expect(trigger).toHaveTextContent("关闭");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "开启" }).click();
    });
    expect(save).toHaveBeenCalledWith({ timeline_enabled: true });
  });

  it("已是开启时选「关闭」写入 timeline_enabled: false", async () => {
    const save = vi.fn(async () => true);
    useAppStore.setState({
      settings: {
        idle_minutes: 10,
        max_sessions: 8,
        subagent_max_concurrent: 10,
        subagent_spawn_depth: 1,
        sandbox_enabled: true,
        timeline_enabled: true,
      } as never,
      info: null,
      sessions: [],
      sandbox: null,
      settingsSaving: false,
      saveSettings: save as never,
      applySandbox: vi.fn(async () => ({ ok: true })) as never,
    });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "时间线" });
    expect(trigger).toHaveTextContent("开启");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "关闭" }).click();
    });
    expect(save).toHaveBeenCalledWith({ timeline_enabled: false });
  });
});

describe("设置 → CLI → 持久终端", () => {
  it("默认关闭，选「开启」写入 terminal_enabled: true", async () => {
    const save = vi.fn(async () => true);
    useAppStore.setState({
      settings: {
        idle_minutes: 10,
        max_sessions: 8,
        subagent_max_concurrent: 10,
        subagent_spawn_depth: 1,
        sandbox_enabled: true,
      } as never,
      info: null,
      sessions: [],
      sandbox: null,
      settingsSaving: false,
      saveSettings: save as never,
      applySandbox: vi.fn(async () => ({ ok: true })) as never,
    });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "持久终端" });
    expect(trigger).toHaveTextContent("关闭");
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "开启" }).click();
    });
    expect(save).toHaveBeenCalledWith({ terminal_enabled: true });
  });
});
