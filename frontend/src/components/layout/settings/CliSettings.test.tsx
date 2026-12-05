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

  it("各项都在：默认权限、并发子代理、递归深度、命令沙箱、常驻会话数、空闲回收、会话标题", () => {
    render(<CliSettings />);
    for (const title of ["默认权限", "并发子代理", "子代理递归深度", "命令沙箱", "常驻会话数", "空闲回收", "会话标题"]) {
      expect(screen.getByText(title)).toBeInTheDocument();
    }
  });

  it("会话标题走下拉，选中「每条消息」落 title_cadence", async () => {
    render(<CliSettings />);
    await act(async () => {
      screen.getByRole("button", { name: "会话标题" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "每条消息" }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ title_cadence: "every-prompt" });
  });

  // 子代理那两项是**唯一要新建会话才生效**的两项（其余改完立刻生效），所以排在最末：
  // 夹在中间时「改完没反应」会被当成 bug。这条用文档顺序钉住，别为了美观挪回去。
  it("子代理两项排在「免审批命令前缀」之前，前缀编辑框在最末", () => {
    const { container } = render(<CliSettings />);
    // 行的根节点就是 `Section.SettingRow` 那个带 `last:border-b-0` 的 div。
    const rows = [...container.querySelectorAll("div")].filter(
      (el) => el.className.includes("border-b") && el.className.includes("last:border-b-0"),
    );
    const titles = rows.map((row) => row.firstElementChild?.textContent ?? "");
    expect(titles).toHaveLength(9);
    expect(titles[5]).toContain("会话标题");
    expect(titles[6]).toContain("并发子代理");
    expect(titles[7]).toContain("子代理递归深度");
    // 前缀豁免在最后：它同属「只作用于新建会话」的一组，但性质最特殊
    // （不改沙箱边界，只改问不问人），所以单独排在页尾。
    expect(titles[8]).toContain("免审批命令前缀");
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

  // 默认权限从「通用」搬到这里，紧挨着决定它档位集合的命令沙箱（见 lib/permissionModes）。
  it("默认权限走下拉，选中后落 permission_mode 补丁", async () => {
    useAppStore.setState({ settings: { permission_mode: "workspaceEdit", sandbox_enabled: true } as never });
    render(<CliSettings />);
    expect(screen.getByRole("button", { name: "默认权限" })).toHaveTextContent("工作区内修改");
    await act(async () => {
      screen.getByRole("button", { name: "默认权限" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: /^计划模式/ }).click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ permission_mode: "plan" });
  });

  // 图标与输入框工具条那一份是同一套映射：两处菜单摆在一起时同一档得是同一个形状。
  // 触发器那枚也跟着当前档位换，不是写死一枚盾牌。
  it("默认权限的菜单项与触发器都带档位图标", () => {
    useAppStore.setState({ settings: { permission_mode: "readOnly", sandbox_enabled: true } as never });
    render(<CliSettings />);
    const trigger = screen.getByRole("button", { name: "默认权限" });
    expect(trigger.querySelector("svg")).not.toBeNull();

    fireEvent.click(trigger);
    for (const name of [/^仅查看/, /^工作区内修改/, /^计划模式/, /^完全权限/]) {
      expect(screen.getByRole("option", { name }).querySelector("svg")).not.toBeNull();
    }
    // 设置页这一份仍然带说明行（与对话框那份的差别就在这里）。
    expect(screen.getByText("能看能跑只读命令，写文件会被拒绝")).toBeInTheDocument();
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
    expect(await screen.findByText("切换到「跳过权限」？")).toBeInTheDocument();
    await act(async () => {
      screen.getByText("保持当前设置").click();
    });
    expect(saveSettings).not.toHaveBeenCalledWith({ permission_mode: "bypassPermissions" });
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

  it("免审批命令前缀：一行一个渲染，失焦时把去空去重后的列表发出去", async () => {
    const save = vi.fn(async () => true);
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
      saveSettings: save as never,
    });

    render(<CliSettings />);
    const box = screen.getByRole("textbox", { name: "免审批命令前缀" });
    // 权威值是「一行一个」的形状。
    expect((box as HTMLTextAreaElement).value).toBe("python3\ngo");

    // 末尾追加一行、留空行、重复一项：提交时要清洗成三行。
    fireEvent.change(box, { target: { value: "python3\ngo\n\nnode\npython3\n" } });
    await act(async () => {
      fireEvent.blur(box);
    });
    expect(save).toHaveBeenCalledWith({ bash_prefixes: ["python3", "go", "node"] });
  });

  it("免审批命令前缀：含括号/星号时当场报错，不发请求", async () => {
    const save = vi.fn(async () => true);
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
      saveSettings: save as never,
    });

    render(<CliSettings />);
    const box = screen.getByRole("textbox", { name: "免审批命令前缀" });
    fireEvent.change(box, { target: { value: "python3(py" } });
    await act(async () => {
      fireEvent.blur(box);
    });
    // 畸形前缀会被 CLI 静默忽略，用户会以为生效了——必须在界面上挡住。
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByText(/含有不支持的字符/)).toBeInTheDocument();
  });

  it("免审批命令前缀：内容没变时失焦不发请求", async () => {
    const save = vi.fn(async () => true);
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
      saveSettings: save as never,
    });

    render(<CliSettings />);
    const box = screen.getByRole("textbox", { name: "免审批命令前缀" });
    // 失焦是高频动作：只加了个空行不该产生一个 PATCH。
    fireEvent.change(box, { target: { value: "python3\n\n" } });
    await act(async () => {
      fireEvent.blur(box);
    });
    expect(save).not.toHaveBeenCalled();
  });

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
    // 后端在沙箱关掉时不加这些规则（见 settings.BashToolRulesFor）：没有沙箱时
    // 免审批等于让命令无隔离执行。界面必须如实说，否则用户以为填了却没生效。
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
