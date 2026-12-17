import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TopBar } from "./TopBar";
import type { SubagentEntry } from "../../lib/subagents";
import { useAppStore } from "../../store/useAppStore";

const subs: SubagentEntry[] = [
  { agentId: "a1", taskId: "a1", label: "先看代码", type: "Explore", status: "running" },
  { agentId: "a2", taskId: "a2", label: "写文件", type: "general-purpose", status: "completed" },
];

function bar(over: Partial<React.ComponentProps<typeof TopBar>> = {}) {
  return (
    <TopBar
      session={null}
      title="t"
      subagents={subs}
      onOpenSubagent={() => {}}
      onToggleSidebar={() => {}}
      onCopySession={async () => true}
      onDownloadSession={async () => true}
      rightOpen={false}
      onToggleRight={() => {}}
      showReveal={false}
      onRevealWorkspace={() => {}}
      {...over}
    />
  );
}

// 页头原来在桌面端也有一颗「收起侧栏」，与侧栏品牌行那颗同一个图标、又紧挨着标题，
// 一眼看不出区别。收起/展开归侧栏自己管，页头只留移动端的抽屉入口。
describe("TopBar 侧栏开关", () => {
  it("只留移动端的「打开侧栏」，不再有桌面的「收起侧栏」", () => {
    render(bar());
    expect(screen.getByLabelText("打开侧栏")).toBeInTheDocument();
    expect(screen.queryByLabelText("收起侧栏")).toBeNull();
  });

  // 标题右侧原来有一颗「进行中」的主题色圆点：在不在跑由计时行（少女祈祷中）与发送键
  // 形态说清楚，页头那颗点既没有文案、也不能点，只是多一处会闪的装饰。
  it("标题旁不再挂进行中的状态灯", () => {
    const { container } = render(bar({ session: { id: "c1" } as never }));
    const head = container.querySelector("h1");
    expect(head?.parentElement?.querySelector(".bg-brand")).toBeNull();
  });
});

// 三栏的表头必须等高：左侧栏品牌行 / 这里 / 右侧栏标签条。触屏上三处一起长到 60px
// （`pointer-coarse:h-15`），只改其中一处的话三条横线不在一条线上，一眼就看出来。
describe("TopBar 触屏尺寸与三栏对齐", () => {
  it("表头与左侧栏、右侧栏标签条同一档（56 → 64），标题与按钮跟着长", () => {
    const { container } = render(bar({ title: "会话标题" }));
    const row = container.querySelector("header > div") as HTMLElement;
    expect(row.className).toContain("h-14");
    expect(row.className).toContain("pointer-coarse:h-15");
    // 水平内边距不能跟着触屏放大：它对齐的是左右两栏的左右沿。
    expect(row.className).toContain("px-3");
    expect(row.className).not.toContain("pointer-coarse:px-");
    expect(container.querySelector("h1")!.className).toContain("pointer-coarse:text-[15px]");
    expect(screen.getByLabelText("打开侧栏").className).toContain("pointer-coarse:p-2");
  });
});

describe("TopBar 会话模式标签", () => {
  /**
   * jsdom 不做布局：所有元素的 `getBoundingClientRect` 都是 0，`scrollWidth` 也是 0。
   * 判据要读「这一格多宽 / 标签多宽 / 标题本来多宽」，只能把这三个数喂进去。
   *
   * 桩写在 `HTMLElement.prototype` 上、按标签名分派：行是 DIV、标题是 H1、
   * 标签是带 `title` 的 SPAN。**不要**按 class 分派——类名一改测试就静默读到 0，
   * 而 0 宽时行为是「放得下」，用例会假过。
   */
  function stubMetrics({ room, tagW, titleNatural }: { room: number; tagW: number; titleNatural: number }) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const w = this.tagName === "SPAN" ? tagW : room;
      return { width: w, height: 20, top: 0, left: 0, right: w, bottom: 20, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.tagName === "H1" ? titleNatural : 0;
    });
  }

  afterEach(() => vi.restoreAllMocks());

  // 对齐 DSH：标题右侧一枚灰字说明这条对话跑在哪一档。**只读**——模式是 `--bare`
  // 启动参数，CLI 没有能改它的控制请求（见坑库 session-modes），所以摆一颗点了没反应
  // 的按钮比不摆更糟，这里必须是 span。
  it("给了 mode 就显示在标题右侧，且不是按钮", () => {
    stubMetrics({ room: 400, tagW: 64, titleNatural: 200 });
    render(bar({ mode: "standard" }));
    const tag = screen.getByTitle(/标准模式/);
    expect(tag).toHaveTextContent("标准模式");
    expect(tag.tagName).toBe("SPAN");
    expect(tag.className).not.toContain("hidden");
    // 标题在前、标签在后（「标题右侧」）。
    expect(tag.previousElementSibling?.tagName).toBe("H1");
    expect(screen.queryByRole("button", { name: /标准模式/ })).toBeNull();
  });

  it("极简模式有自己的文案", () => {
    stubMetrics({ room: 400, tagW: 64, titleNatural: 200 });
    render(bar({ mode: "minimal" }));
    expect(screen.getByTitle(/极简模式/)).toHaveTextContent("极简模式");
  });

  it("聊天模式有自己的文案（仍是只读 span）", () => {
    stubMetrics({ room: 400, tagW: 64, titleNatural: 200 });
    render(bar({ mode: "chat" }));
    const tag = screen.getByTitle(/聊天模式/);
    expect(tag).toHaveTextContent("聊天模式");
    expect(tag.tagName).toBe("SPAN");
    expect(screen.queryByRole("button", { name: /聊天模式/ })).toBeNull();
  });

  // 新对话页不给这个值：那一页已经有选择用的胶囊，页头再写一遍就是两处来源。
  it("不给 mode 时整枚标签不渲染", () => {
    render(bar());
    expect(screen.queryByText(/标准模式|极简模式/)).toBeNull();
  });

  // 用户截图报的就是这条：标题格只剩 ~190px 时，标签 64 + 间距 8 + 4 个字 72 = 144
  // 明明放得下，第一版用 `@max-[20rem]:hidden`（容器 320px）把它整枚挡掉了。
  it("位置够就用，哪怕这一格比 20rem 窄得多", () => {
    stubMetrics({ room: 190, tagW: 64, titleNatural: 300 });
    render(bar({ mode: "standard" }));
    expect(screen.getByTitle(/标准模式/).className).not.toContain("hidden");
  });

  // 长标题不该把标签挤掉：它带 `truncate`，本来就该截断。
  it("标题很长而这一格只有一个下限宽度时，仍然显示", () => {
    stubMetrics({ room: 150, tagW: 64, titleNatural: 900 });
    render(bar({ mode: "standard" }));
    expect(screen.getByTitle(/标准模式/).className).not.toContain("hidden");
  });

  // 标题短（「新对话」这类）时占用更少，标签留得下来的门更宽。
  it("标题越短越容易留得下", () => {
    stubMetrics({ room: 130, tagW: 64, titleNatural: 48 });
    render(bar({ mode: "standard", title: "短" }));
    expect(screen.getByTitle(/标准模式/).className).not.toContain("hidden");
  });

  // 真挤到标题快没了（窄屏 + 右侧栏抽出来），标签整枚让位：注脚让位给内容。
  it("位置真的不够时整枚收起", () => {
    stubMetrics({ room: 100, tagW: 64, titleNatural: 900 });
    render(bar({ mode: "standard" }));
    expect(screen.getByTitle(/标准模式/).className).toContain("hidden");
  });
});

describe("TopBar 子智能体", () => {
  // 实时用量存在全局 store 里：每例结束清掉，别渗到下一个用例（断言失败时也要清）。
  afterEach(() => useAppStore.setState({ subagentTokens: {} }));

  it("有子代理时显示数量，点开能看到列表并打开对话", () => {
    const onOpen = vi.fn();
    render(bar({ onOpenSubagent: onOpen }));
    const trigger = screen.getByLabelText("子智能体 2 个");
    fireEvent.click(trigger);
    expect(screen.getByText("先看代码")).toBeInTheDocument();
    fireEvent.click(screen.getByText("先看代码"));
    expect(onOpen).toHaveBeenCalledWith("a1", "先看代码");
  });

  it("没有子代理时不显示触发器", () => {
    render(bar({ subagents: [] }));
    expect(screen.queryByLabelText(/子智能体/)).toBeNull();
  });

  it("列表里带 token 消耗与运行时间，类型移到第二行", () => {
    const withUsage: SubagentEntry[] = [
      {
        agentId: "u1",
        taskId: "u1",
        label: "用量子代理",
        type: "Explore",
        status: "completed",
        usage: { totalTokens: 12_800, toolUses: 3, durationMs: 83_000 },
      },
      {
        agentId: "u2",
        taskId: "u2",
        label: "在跑的子代理",
        type: "general-purpose",
        status: "running",
        startedAt: Date.now() - 5_000,
      },
    ];
    render(bar({ subagents: withUsage }));
    fireEvent.click(screen.getByLabelText("子智能体 2 个"));

    // 结束的用 CLI 的用量口径（tokens + duration_ms），运行中的按启动时刻走墙钟。
    // 两个数之间不留空格（`12.8K/1:23`）：右侧提示是 shrink-0 的，空出来的每一像素
    // 都是从第二行的进度文字里扣的。
    expect(screen.getByText("12.8K/1:23")).toBeInTheDocument();
    expect(screen.getByText("5s")).toBeInTheDocument();
    expect(screen.getByText("Explore")).toBeInTheDocument();
  });

  it("结束前也能看到实时用量：转发帧算出来的 token 不像进度事件那样要等工具调用", () => {
    // CLI 的 task_progress 只在子代理调用过工具后才发；纯思考的子代理结束前一条都没有。
    // 实时值来自 --forward-subagent-text 转发的 assistant 帧（store.subagentTokens）。
    useAppStore.setState({ subagentTokens: { s1: { u2: 48_500 } } });
    const running: SubagentEntry[] = [
      {
        agentId: "u2",
        taskId: "u2",
        label: "在跑的子代理",
        type: "general-purpose",
        status: "running",
        startedAt: Date.now() - 5_000,
      },
    ];
    render(bar({ session: { id: "s1", cwd: "/w", state: "ready" }, subagents: running }));
    fireEvent.click(screen.getByLabelText("子智能体 1 个"));
    expect(screen.getByText("48.5K/5s")).toBeInTheDocument();
  });

  it("第二行跟着子代理自己的工具调用走：CLI 的进度描述在 MCP 工具上是不动的", () => {
    // CLI 的 task_progress 是 `description: 活动描述 ?? 派发描述`，MCP / WebFetch 没有
    // 活动描述解析器 —— 那一行会从派发之后一直定住到结束（截图复现过）。
    // 兜底是子代理自己转发过来的最后一次工具调用（store.subagentItems）。
    const running: SubagentEntry[] = [
      {
        agentId: "u3",
        taskId: "u3",
        label: "找新闻",
        type: "general-purpose",
        status: "running",
        startedAt: Date.now() - 5_000,
        description: "查找一篇新闻",
        progressText: "查找一篇新闻",
        progressTool: "mcp__ccweb-web__web_fetch",
      },
    ];
    useAppStore.setState({
      subagentItems: {
        s1: {
          u3: [
            {
              id: "i1",
              seq: 0,
              ts: 0,
              kind: "tool",
              toolUseId: "tu1",
              name: "mcp__ccweb-web__web_fetch",
              input: { url: "https://example.com/news" },
            },
          ],
        },
      },
    });
    render(bar({ session: { id: "s1", cwd: "/w", state: "ready" }, subagents: running }));
    fireEvent.click(screen.getByLabelText("子智能体 1 个"));
    // 工具名用与主流程一致的中文说法（`toolLabel`），不是裸的 `web_fetch` / `Bash`。
    expect(screen.getByText("网页抓取 · https://example.com/news")).toBeInTheDocument();
    // 派发描述不是「在做什么」，不顶上去当进度。
    expect(screen.queryByText("网页抓取 · 查找一篇新闻")).toBeNull();
  });

  it("列表左侧的状态标记：运行中转圈、完成绿点、被中断主题色、失败红点", () => {
    const all: SubagentEntry[] = [
      { agentId: "r", taskId: "r", label: "在跑", status: "running" },
      { agentId: "c", taskId: "c", label: "跑完了", status: "completed" },
      { agentId: "s", taskId: "s", label: "被打断", status: "stopped" },
      { agentId: "f", taskId: "f", label: "失败了", status: "failed" },
    ];
    render(bar({ subagents: all }));
    fireEvent.click(screen.getByLabelText("子智能体 4 个"));

    const mark = (label: string) =>
      screen.getByText(label).closest("button")!.querySelector("[data-state]");
    // running 是进度环（svg.state-dot-spinner），其余是圆点，状态写在 data-state 上。
    expect(mark("在跑")!.classList.contains("state-dot-spinner")).toBe(true);
    expect(mark("跑完了")!.getAttribute("data-state")).toBe("done");
    expect(mark("被打断")!.getAttribute("data-state")).toBe("brand");
    expect(mark("失败了")!.getAttribute("data-state")).toBe("fail");
  });
});

describe("TopBar 更多菜单", () => {
  it("有「下载 Session 日志」，没有「设置」（设置只在侧栏底部）", () => {
    render(bar({ session: { id: "s1", cwd: "/w", state: "ready" } }));
    fireEvent.click(screen.getByLabelText("更多"));
    expect(screen.getByRole("menuitem", { name: /下载 Session 日志/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "设置" })).toBeNull();
    // 复制 Markdown 还在。
    expect(screen.getByRole("menuitem", { name: /复制会话为 Markdown/ })).toBeInTheDocument();
  });

  it("点下载会回调，并在成功后把文案换成「已下载」", async () => {
    const onDownload = vi.fn(async () => true);
    render(bar({ session: { id: "s1", cwd: "/w", state: "ready" }, onDownloadSession: onDownload }));
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.click(screen.getByRole("menuitem", { name: /下载 Session 日志/ }));
    await waitFor(() => expect(onDownload).toHaveBeenCalled());

    fireEvent.click(screen.getByLabelText("更多"));
    expect(await screen.findByRole("menuitem", { name: "已下载" })).toBeInTheDocument();
  });

  // 触发按钮必须是**循环开合**：开着的时候再点同一颗要收起来。写成
  // `setAnchor(e.currentTarget)` 的版本只有「开」——点外部能关、点自己反而不行，
  // 读起来就是按钮坏了（用户报的就是这一条）。
  it("再点一次「更多」把菜单收起来（循环开合）", () => {
    render(bar({ session: { id: "s1", cwd: "/w", state: "ready" } }));
    const more = () => screen.getByLabelText("更多");

    fireEvent.click(more());
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.click(more());
    expect(more().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();

    // 第三次又是开：两下行为，不是「只关一次」。
    fireEvent.click(more());
    expect(more().getAttribute("aria-expanded")).toBe("true");
  });
});

// 页头共有三颗「更多」性质的触发器（更多 / 子智能体 / 后台操作），行为必须一致。
describe("TopBar 各菜单触发器都循环开合", () => {
  it("子智能体与后台操作同一套：再点一次收起", () => {
    render(
      bar({
        backgroundTasks: [
          { taskId: "t1", toolUseId: "u1", label: "npm test", toolName: "Bash", startedAt: Date.now() },
        ],
      }),
    );

    for (const label of ["子智能体 2 个", "后台操作 1 个进行中"]) {
      const trigger = () => screen.getByLabelText(label);
      fireEvent.click(trigger());
      expect(trigger().getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(trigger());
      expect(trigger().getAttribute("aria-expanded")).toBe("false");
    }
  });
});

describe("TopBar 在飞牛打开工作区", () => {
  const label = "在飞牛文件管理器中打开工作区";

  it("宿主内显示文件夹按钮，点击调回调", () => {
    const onReveal = vi.fn();
    render(bar({ showReveal: true, onRevealWorkspace: onReveal }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(onReveal).toHaveBeenCalledTimes(1);
  });

  it("不在宿主 / 端口访问时不渲染按钮", () => {
    render(bar({ showReveal: false }));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
  });
});

describe("TopBar 后台操作", () => {
  // **必须每例现算**：`startedAt` 写在模块级常量里的话，它的值是 import 那一刻算的，
  // 而断言写的是「12s」。跑测机器的 import 与用例执行之间只要跨过一秒，算出来就是
  // 13s —— 一个与代码无关、全量跑时偶尔红一次的 flake（实测复现过）。
  const bg = () => [
    {
      taskId: "task-1",
      toolUseId: "tu1",
      label: "npm test",
      toolName: "Bash",
      startedAt: Date.now() - 12_000,
      command: "npm test -- --run",
    },
    { taskId: "", toolUseId: "tu2", label: "看不到 task_id 的后台命令", toolName: "Bash", startedAt: Date.now() - 3_000 },
  ];

  it("与子智能体是两个入口：后台操作有自己的图标与列表", () => {
    render(bar({ backgroundTasks: bg() }));
    // 两个触发器同时在：子智能体（数量 2）与后台操作（数量 2）。
    expect(screen.getByLabelText("子智能体 2 个")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("后台操作 2 个进行中"));

    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.getByText("看不到 task_id 的后台命令")).toBeInTheDocument();
    // 后台操作的条目不会被当成子代理列进另一个菜单。
    expect(screen.queryByLabelText(/子智能体 3 个/)).toBeNull();
  });

  it("每一行的标记是转圈（进行中），不是静态圆点", () => {
    render(bar({ backgroundTasks: bg() }));
    fireEvent.click(screen.getByLabelText("后台操作 2 个进行中"));

    // 这个列表里只有还在跑的任务，标记必须显示「还在转」，与子智能体列表同一套语汇。
    const marks = [screen.getByText("npm test"), screen.getByText("看不到 task_id 的后台命令")].map(
      (el) => el.closest("button")!.querySelector("[data-state]")!,
    );
    for (const mark of marks) {
      expect(mark.getAttribute("data-state")).toBe("ongoing");
      expect(mark.classList.contains("state-dot-spinner")).toBe(true);
    }
  });

  it("每一行都带运行时间（由启动时刻算，不依赖进度事件）", () => {
    render(bar({ backgroundTasks: bg() }));
    fireEvent.click(screen.getByLabelText("后台操作 2 个进行中"));
    expect(screen.getByText("12s")).toBeInTheDocument();
    expect(screen.getByText("3s")).toBeInTheDocument();
  });

  it("点一行就地展开详情（默认折叠），再点收起，菜单不关", () => {
    render(bar({ backgroundTasks: bg() }));
    fireEvent.click(screen.getByLabelText("后台操作 2 个进行中"));

    // 默认折叠：详情里的标签一个都不在。
    expect(screen.queryByText("已运行")).toBeNull();

    fireEvent.click(screen.getByText("npm test"));
    expect(screen.getByText("已运行")).toBeInTheDocument();
    expect(screen.getByText("npm test -- --run")).toBeInTheDocument();
    // 菜单还开着：另一条任务仍在列表里。
    expect(screen.getByText("看不到 task_id 的后台命令")).toBeInTheDocument();

    fireEvent.click(screen.getByText("npm test"));
    expect(screen.queryByText("已运行")).toBeNull();
  });

  it("进行中的可以手动中止，且要就地二次确认", () => {
    const onStop = vi.fn();
    render(bar({ backgroundTasks: bg(), onStopTask: onStop }));
    fireEvent.click(screen.getByLabelText("后台操作 2 个进行中"));

    const stop = screen.getAllByLabelText("中止");
    // 只有拿得到 task_id 的那条才有中止按钮：点了只会报错的不摆。
    expect(stop).toHaveLength(1);

    // 第一下只换成该行的确认按钮，不回调、不关菜单（可以接着停别的）。
    fireEvent.click(stop[0]);
    expect(onStop).not.toHaveBeenCalled();
    const confirm = screen.getByLabelText("确认中止");
    expect(screen.getByText("npm test")).toBeInTheDocument();
    // 中止按钮在行尾，不是「展开详情」那一行：点它不该顺带把详情展开。
    expect(screen.queryByText("已运行")).toBeNull();

    // 第二下才真正中止。
    fireEvent.click(confirm);
    expect(onStop).toHaveBeenCalledWith("task-1");
  });

  it("列表清空后入口自动隐藏", () => {
    const { rerender } = render(bar({ backgroundTasks: bg() }));
    expect(screen.getByLabelText("后台操作 2 个进行中")).toBeInTheDocument();

    rerender(bar({ backgroundTasks: [] }));
    expect(screen.queryByLabelText(/后台操作/)).toBeNull();
  });

  it("没有后台操作时不会有空入口", () => {
    render(bar({ backgroundTasks: [] }));
    expect(screen.queryByLabelText(/后台操作/)).toBeNull();
  });
});
