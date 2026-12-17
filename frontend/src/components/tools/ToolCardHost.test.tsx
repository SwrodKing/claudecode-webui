import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import type { ToolItem } from "../../lib/model";
import { useAppStore } from "../../store/useAppStore";

const copyText = vi.fn();

vi.mock("../../lib/clipboard", () => ({
  copyText: (text: string) => copyText(text),
}));

beforeEach(() => {
  copyText.mockReset();
  copyText.mockResolvedValue(true);
  // `ListAgents` 的卡片会读 store 里的实时消息流（子代理名字与状态）：
  // 不清掉就会读到上一条用例留下的会话。
  useAppStore.setState({ activeId: null, items: {} });
});

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Bash",
    input: { command: "echo hi" },
    ...over,
  };
}

describe("ToolCardHost", () => {
  it("按工具名分派：Bash 卡片显示命令", () => {
    render(<ToolCardHost item={tool()} />);
    expect(screen.getByText(/echo hi/)).toBeInTheDocument();
    expect(screen.getByText("运行命令")).toBeInTheDocument();
  });

  it("Bash 有结果时显示输出行数摘要", () => {
    render(<ToolCardHost item={tool({ result: "line1\nline2" })} />);
    expect(screen.getByText("2 行")).toBeInTheDocument();
  });

  it("Edit 渲染 diff", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "Edit",
          input: { file_path: "/a.go", old_string: "old", new_string: "new" },
        })}
      />,
    );
    expect(screen.getByText(/\/a\.go/)).toBeInTheDocument();
    expect(screen.getByText("old")).toBeInTheDocument();
    expect(screen.getByText("new")).toBeInTheDocument();
  });

  // 工具集会随 CLI 版本漂移，未知工具必须有兜底卡片，否则界面出现空白。
  it("未知工具走兜底卡片并显示工具名", () => {
    render(<ToolCardHost item={tool({ name: "SomeFutureTool", input: { a: 1 } })} />);
    // 未收录的工具只有一个裸名字，看不出这是模型在调工具：加「调用工具」前缀。
    expect(screen.getByText("调用工具 SomeFutureTool")).toBeInTheDocument();
    // 入参按形状摊开（`a 1` 一枚胶囊），不再整份 JSON 进「参数」折叠块
    // （见 `GenericCard` 文件头）。
    expect(screen.getByText("a 1")).toBeInTheDocument();
    // 结果还没回来时写「运行中…」。
    expect(screen.getByText("运行中…")).toBeInTheDocument();
  });

  it("运行中的工具标记为运行中", () => {
    render(<ToolCardHost item={tool({ name: "Whatever" })} />);
    expect(screen.getByText("运行中…")).toBeInTheDocument();
  });
});

describe("Write 与工具结果图片", () => {
  it("Write 显示写入内容，而不是「File created successfully」", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "Write",
          input: { file_path: "/w/新建.md", content: "第一行\n第二行\n" },
          result: "File created successfully at /w/新建.md",
        })}
      />,
    );
    expect(screen.getByText("写入")).toBeInTheDocument();
    expect(screen.getByText(/新建\.md/)).toBeInTheDocument();
    expect(screen.getByText("第一行")).toBeInTheDocument();
    expect(screen.getByText("第二行")).toBeInTheDocument();
  });

  it("已注册的卡片也会画 tool_result 图片", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "Bash",
          input: { command: "screenshot" },
          result: "[图片 image/png，约 1 KB]",
          images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
        })}
      />,
    );
    const img = screen.getByAltText("工具结果图片") as HTMLImageElement;
    expect(img.src).toContain("data:image/png;base64,");
  });

  it("缩略图可点开大图，标题用 Read 的文件路径", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "Read",
          input: { file_path: "/tmp/shot.png" },
          result: "[图片 image/png，约 1 KB]",
          images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
        })}
      />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /预览图片/ }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getAllByText("/tmp/shot.png").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /关闭|Close/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("灯箱里不给「在右侧栏打开」（工具结果没有工作区相对路径）", () => {
    render(
      <ToolCardHost
        item={tool({ images: [{ mediaType: "image/jpeg", data: "AAA" }] })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /预览图片/ }));
    expect(screen.queryByRole("button", { name: /在右侧栏打开/ })).toBeNull();
  });
});

describe("ToolCardHost 紧凑模式", () => {
  it("默认只占一行：工具名 + 摘要，正文要点开", () => {
    render(<ToolCardHost dense item={tool({ result: "line1\nline2" })} />);
    expect(screen.getByText("运行命令")).toBeInTheDocument();
    expect(screen.getByText("echo hi")).toBeInTheDocument();
    expect(screen.queryByText("输出")).toBeNull();

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("输出")).toBeInTheDocument();
  });

  it("紧凑行的 Bash 摘要用模型写的 description，命令在展开后", () => {
    const { container } = render(
      <ToolCardHost
        dense
        item={tool({ input: { command: "cd /w && grep -rn todo src", description: "查找待办标记" } })}
      />,
    );
    const row = screen.getByRole("button", { expanded: false });
    expect(row.textContent).toContain("查找待办标记");
    // 命令首行不再挤在这一行里（那是展开后的事）。
    expect(row.textContent).not.toContain("grep -rn");
    fireEvent.click(row);
    // **不能按整段文本找**：命令正文过语法着色之后被拆成了多个 `<span>`
    // （`grep` 是行首词、`-rn` 是字符串……），`getByText` 匹配的是单个节点的文本。
    // 这里要的是「这段命令出现在展开后的正文里」，读容器的 textContent 才是那个意思。
    expect(container.textContent).toContain("grep -rn todo src");
  });

  it("没有 description 的 Bash 仍退回命令首行", () => {
    render(<ToolCardHost dense item={tool()} />);
    expect(screen.getByRole("button", { expanded: false }).textContent).toContain("echo hi");
  });

  it("失败在行内标红，不用展开就能看见", () => {
    render(<ToolCardHost dense item={tool({ result: "boom", isError: true })} />);
    expect(screen.getByText("失败")).toBeInTheDocument();
  });

  it("未知工具也有摘要：折叠后不能变成一行空白", () => {
    render(<ToolCardHost dense item={tool({ name: "SomeFutureTool", input: { note: "看看这个" } })} />);
    expect(screen.getByText("调用工具 SomeFutureTool")).toBeInTheDocument();
    expect(screen.getByText("看看这个")).toBeInTheDocument();
  });

  it("Edit 紧凑行摘要带文件路径，展开仍是 diff", () => {
    render(
      <ToolCardHost
        dense
        item={tool({ name: "Edit", input: { file_path: "/a.go", old_string: "old", new_string: "new" } })}
      />,
    );
    const row = screen.getByRole("button", { expanded: false });
    // 路径是折叠按钮**外面**的兄弟节点（嵌套 button 是非法 HTML，点路径也不该顺手展开卡片），
    // 所以断言看的是整行，不是那颗按钮。
    expect(row.parentElement!.textContent).toContain("/a.go");
    fireEvent.click(row);
    expect(screen.getByText("old")).toBeInTheDocument();
  });
});

describe("工具卡片的复制入口", () => {
  it("命令块上有一颗复制按钮，复制的是整条命令（含换行）", async () => {
    render(<ToolCardHost item={tool({ input: { command: "cd /tmp\necho hi" } })} />);
    fireEvent.click(screen.getByRole("button", { name: "复制命令" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith("cd /tmp\necho hi"));
  });

  it("回执是图标换勾：按钮的可访问名跟着变成「已复制」", async () => {
    render(<ToolCardHost item={tool()} />);
    fireEvent.click(screen.getByRole("button", { name: "复制命令" }));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeInTheDocument();
  });

  // 命令是横向可滚的：按钮浮在上面的话会一直压着文字，只有拖到最右侧才看得见那几个
  // 字（截图复现过）。`pr-*` 也救不了——滚动时内边距跟着文字一起走。
  it("复制按钮不在可滚动的命令块上面", () => {
    const { container } = render(<ToolCardHost item={tool({ input: { command: `ls ${"x".repeat(200)}` } })} />);
    const pre = container.querySelector("pre") as HTMLElement;
    const button = screen.getByRole("button", { name: "复制命令" });
    expect(pre.contains(button)).toBe(false);
    // 兄弟节点：滚动的是命令，按钮在它右边（深色底由外层那一行给）。
    expect(pre.nextElementSibling).toBe(button);
    expect(pre.className).toContain("min-w-0");
    expect(pre.className).toContain("overflow-x-auto");
  });

  // overlay 滚动条的滑块是画在内容**上面**的：默认样式下那条横条会横穿这一行命令
  // （截图复现过）。所以命令块自己画滚动条 + 在文字下面留一条带子给滑块。
  it("命令块的横向滚动条不会盖住文字", () => {
    render(<ToolCardHost item={tool({ input: { command: `ls ${"x".repeat(200)}` } })} />);
    const pre = screen.getByRole("button", { name: "复制命令" }).parentElement!.querySelector("pre") as HTMLElement;
    expect(pre.className).toContain("cmd-scroll");
    // 10px 的带子：8–10px 的 overlay 滑块只会落在这里，不压字。
    expect(pre.className).toContain("pb-2.5");
  });

  // **命令块不再劫持滚轮**（曾经把纵向滚轮换算成横向）。换算必须 `preventDefault`，
  // 而命令块常常占大半屏——鼠标停在上面就再也滚不动对话，是用户报过的硬伤。
  // 现在纵轴一律交还浏览器原生滚动链：`overscroll-behavior-x` 只管横向，纵轴保持
  // 默认（`auto`），滚轮照常上卷。
  it("命令块不劫持纵向滚轮（滚轮要能滚对话）", () => {
    render(<ToolCardHost item={tool({ input: { command: `ls ${"x".repeat(400)}` } })} />);
    const pre = screen.getByRole("button", { name: "复制命令" }).parentElement!.querySelector("pre") as HTMLElement;
    // jsdom 不给布局：手动造一个横向溢出的状态，证明「哪怕有横向滚动条也不拦」。
    Object.defineProperty(pre, "scrollWidth", { value: 1200, configurable: true });
    Object.defineProperty(pre, "clientWidth", { value: 400, configurable: true });
    pre.scrollLeft = 0;
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    pre.dispatchEvent(event);
    expect(pre.scrollLeft).toBe(0); // 不再被换算成横向
    expect(event.defaultPrevented).toBe(false); // 放行，交给对话区
  });

  // 命令是「可以拿去执行的一行东西」，所以用绿字；但**底色不跟着变绿**——
  // 绿底 + 绿字看起来像另一套主题混进来（用户原话「太诡异了」），浅色下就是
  // 代码块那块浅灰（`--c-code`），与正文代码块的区别只该是字色。
  it("命令区是绿字，但底色沿用代码块的浅灰", () => {
    render(<ToolCardHost item={tool({ input: { command: "ls -la" } })} />);
    const pre = screen.getByRole("button", { name: "复制命令" }).parentElement!.querySelector("pre") as HTMLElement;
    expect(pre.className).toContain("text-cmd-ink");
    expect(pre.className).not.toContain("text-code-ink");
    const block = pre.parentElement!;
    // 容器用命令区自己的令牌（深色下它与代码块是两档底色），但**不许**出现绿色系类名。
    expect(block.className).toContain("bg-cmd");
    expect(block.className).not.toContain("bg-green");
  });

  // 命令名单独有色：`curl` / `git` / `npx` 由 shiki 的 shellscript 语法分词成
  // `--shiki-token-function`，这才是 dsh 那边「curl 高亮」的来源（它的终端块命令行
  // 本身是纯文本）。**不要为此手写命令名单**——语法认得所有 shell。
  //
  // 测试环境默认关掉高亮（`test-setup.ts` 的 `__ccwebNoHighlight`）：否则懒加载 chunk
  // 何时回来会让别的用例里「`getByText` 找纯文本」偶发翻红。这一条测的就是高亮本身，
  // 显式打开并等引擎到位。
  it("命令名被分词着色，而不是整行一个颜色", async () => {
    (globalThis as { __ccwebNoHighlight?: boolean }).__ccwebNoHighlight = false;
    try {
      const cmd = "curl --unix-socket /tmp/x.sock -X POST http://localhost/api";
      render(<ToolCardHost item={tool({ input: { command: cmd } })} />);
      const pre = screen.getByRole("button", { name: "复制命令" }).parentElement!.querySelector("pre") as HTMLElement;
      // 语法是懒加载的（独立 chunk），首个渲染可能是纯文本，等到它到位重渲染。
      await waitFor(() => {
        const spans = [...pre.querySelectorAll("code span")];
        expect(spans.length).toBeGreaterThan(1);
      });
      const spans = [...pre.querySelectorAll("code span")].map((s) => ({
        text: s.textContent ?? "",
        color: (s as HTMLElement).style.color,
      }));
      // `$` 提示符排在第一位，命令名紧跟其后。
      expect(spans.some((s) => s.text === "curl" && s.color.includes("shiki-token-function"))).toBe(true);
      // 参数走字符串色相，与命令名分开。
      expect(spans.some((s) => s.text === "--unix-socket" && s.color.includes("shiki-token-string"))).toBe(true);
      // 普通正文/空格落在基础色上（命令区把它指到绿色令牌，见 styles.css 的 `.bg-cmd`）。
      expect(spans.some((s) => s.color.includes("shiki-foreground"))).toBe(true);
    } finally {
      (globalThis as { __ccwebNoHighlight?: boolean }).__ccwebNoHighlight = true;
    }
  });

  // 输出默认是收起的：复制入口得在折叠块标题行上，不用先展开再选中。
  it("输出不用展开就能复制", async () => {
    render(<ToolCardHost item={tool({ result: "line1\nline2" })} />);
    expect(screen.queryByText("line1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "复制输出" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith("line1\nline2"));
  });
});

describe("工具名的中文标题", () => {
  it("读写类只有两个字：路径紧跟其后，后面没有重复的「文件」", () => {
    render(<ToolCardHost dense item={tool({ name: "Read", input: { file_path: "/w/a.md" } })} />);
    expect(screen.getByText("读取")).toBeInTheDocument();
    render(<ToolCardHost dense item={tool({ name: "Grep", input: { pattern: "todo" } })} />);
    expect(screen.getByText("搜索内容")).toBeInTheDocument();
  });

  it("未收录的工具回落原名，不能变成空标题", () => {
    render(<ToolCardHost dense item={tool({ name: "SomeFutureTool", input: { a: 1 } })} />);
    expect(screen.getByText("调用工具 SomeFutureTool")).toBeInTheDocument();
  });

  // MCP 工具的整串前缀会吃掉标题几乎全部宽度；参数也不显示——这一行只回答
  // 「调用了谁」。完整名字留在卡片的 title 悬停里。
  //
  // 用 `stat` 而不是 `web_fetch`：后者已经收录了短名（收成「网页抓取」，见
  // `lib/tools.MCP_TOOL_LABELS`），拿它测「未收录的工具补前缀」已经不对题。
  it("MCP 调用只显示工具名，不显示参数", () => {
    render(<ToolCardHost dense item={tool({ name: "mcp__fs__stat", input: { path: "/w/a.txt" } })} />);
    // 未收录的 MCP 工具是「只认得出名字」的那一档：前面补「调用工具」。
    const name = screen.getByText("调用工具 stat");
    expect(name).toBeInTheDocument();
    // 完整名字在悬停提示里，仍查得到归属。
    expect(name.getAttribute("title")).toBe("mcp__fs__stat");
    expect(screen.queryByText(/\/w\/a\.txt/)).toBeNull();
  });

  // 联网工具给中文名：这条服务本来就是内置 WebSearch/WebFetch 的替代品。
  it("MCP 的联网工具写成「联网搜索」「网页抓取」", () => {
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-web__web_search", input: { query: "新闻" } })} />);
    expect(screen.getByText("联网搜索")).toBeInTheDocument();
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-web__web_fetch", input: { url: "https://x.test" } })} />);
    expect(screen.getByText("网页抓取")).toBeInTheDocument();
  });

  // 注册过的 MCP 工具可以自己给摘要（`ToolRegistration.summary`）：联网搜索那一步
  // **查询串就是全部信息**，只写「联网搜索」等于什么都没说。未注册的 MCP 工具照旧
  // 不显示参数（上一条用例钉住）。
  it("联网搜索的步骤行写出查询串，抓取写出地址", () => {
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-web__web_search", input: { query: "国际新闻" } })} />);
    expect(screen.getByText("国际新闻")).toBeInTheDocument();
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-web__web_fetch", input: { url: "https://x.test/a" } })} />);
    expect(screen.getByText("https://x.test/a")).toBeInTheDocument();
  });

  // 内置浏览器的每一步也是一句人话，不是一串 `browser_*`。
  it("浏览器操作写成中文说法", () => {
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-browser__browser_click", input: {} })} />);
    expect(screen.getByText("点击元素")).toBeInTheDocument();
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-browser__browser_screenshot", input: {} })} />);
    expect(screen.getByText("网页截图")).toBeInTheDocument();
    expect(screen.queryByText(/browser_/)).toBeNull();
  });

  // 三组 MCP 工具各有专属图标：一屏里不靠读字也能分出「联网 / 浏览器 / 自动化」。
  // 断言钉的是每枚图标独有的那段 path（`Icons.tsx` 里各 `Icon` 的 `d`），
  // 比「有没有 svg」能区分出到底画的是哪一枚。
  it("三组 MCP 工具各有专属图标，不是通用扳手", () => {
    const { container: web } = render(
      <ToolCardHost dense item={tool({ name: "mcp__ccweb-web__web_search", input: {} })} />,
    );
    // IconGlobe：那条经线弧。
    expect(web.querySelector('path[d^="M3.5 12h17"]')).not.toBeNull();

    const { container: browser } = render(
      <ToolCardHost dense item={tool({ name: "mcp__ccweb-browser__browser_click", input: {} })} />,
    );
    // IconMonitor：底座与支架。
    expect(browser.querySelector('path[d="M8 21h8M12 17v4"]')).not.toBeNull();

    const { container: schedule } = render(
      <ToolCardHost dense item={tool({ name: "mcp__ccweb__schedule_create", input: {} })} />,
    );
    // IconClock：指针。
    expect(schedule.querySelector('path[d="M12 7.5V12l3 2"]')).not.toBeNull();
  });

  // 没收录的 MCP 工具仍回扳手：不知道是什么就画通用图标，不猜。
  it("未收录的 MCP 工具用扳手图标", () => {
    const { container } = render(<ToolCardHost dense item={tool({ name: "mcp__fs__stat", input: {} })} />);
    // IconWrench 的那条 `d`。
    expect(container.querySelector('path[d^="M14.7 6.3"]')).not.toBeNull();
  });

  // 子代理那一行前面是角色词，后面跟任务描述：只写描述的话，读起来像模型自己
  // 说了一句话。描述仍只在同一个位置出现一次（摘要与标题重复时不重复渲染）。
  it("子代理步骤写成「创建子智能体 <描述>」", () => {
    const { container } = render(
      <ToolCardHost
        dense
        item={tool({
          name: "Agent",
          input: { description: "审查后端", prompt: "p", subagent_type: "general-purpose" },
        })}
      />,
    );
    expect(screen.getByText("创建子智能体 审查后端")).toBeInTheDocument();
    expect(container.textContent?.match(/审查后端/g)).toHaveLength(1);
  });

  // 审查技能的结果是一份 JSON findings 数组（外面包着 `Result:` 那层模板）：
  // 展开后应该是一张张发现卡片，而不是把几十行 JSON 原样铺成 pre。
  it("技能结果里的审查 JSON 渲染成发现卡片", () => {
    const json = JSON.stringify([
      {
        file: "frontend/src/a.tsx",
        line: 10,
        summary: "摘要会渲染成卡片",
        failure_scenario: "触发场景会被折叠",
        severity: "important",
      },
    ]);
    const result = `Skill "code-review" completed (forked execution).\n\nResult:\n${json}`;
    const { container } = render(
      <ToolCardHost item={tool({ name: "Skill", input: { skill: "code-review" }, result })} />,
    );
    expect(screen.getByText("1 条发现")).toBeInTheDocument();
    fireEvent.click(screen.getByText("结果"));
    expect(screen.getByText("摘要会渲染成卡片")).toBeInTheDocument();
    expect(screen.getByText("重要")).toBeInTheDocument();
    expect(screen.getByText("frontend/src/a.tsx")).toBeInTheDocument();
    expect(container.querySelector("pre")).toBeNull();
    // 长列表在卡片内部滚动，不把整页撑长。
    const scroller = screen.getByText("摘要会渲染成卡片").closest(".thin-scroll");
    expect(scroller?.className).toContain("max-h-80");
    expect(scroller?.className).toContain("overflow-y-auto");
  });

  // context: fork 的技能由 CLI 跑成真正的子代理（local_agent）：卡片仍是「调用技能」，
  // 但也要有子代理那套状态与「查看对话」入口（兜底卡片以前不画这些）。
  it("挂着子代理的技能卡片显示用量与「查看对话」", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "Skill",
          input: { skill: "code-review" },
          result: 'Skill "code-review" completed (forked execution).\n\nResult:\n[]',
          subagent: {
            taskId: "a386",
            agentId: "a386",
            status: "completed",
            taskType: "local_agent",
            description: "/code-review",
            usage: { totalTokens: 1000, consumedTokens: 23_200_000 },
          },
        })}
      />,
    );
    expect(screen.getByText("调用技能")).toBeInTheDocument();
    expect(screen.getByText("23.2M tokens 消耗")).toBeInTheDocument();
    expect(screen.getByText("查看对话")).toBeInTheDocument();
  });

  // 45% 的上限是给**摘要**留位置用的。右边那一格是空的时候还按它卡，标题就先被截成
  // 「调用工具 browser_screensh…」，而右侧一片空白（截图复现过）。
  //
  // 用 `browser_future` 而不是 `browser_screenshot`：后者已经收录了短名（「网页截图」，
  // 见 `lib/tools.MCP_TOOL_LABELS`），拿它测「未收录的工具补前缀」不对题。
  it("没有摘要时标题占满整行，不被 45% 提前截断", () => {
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-browser__browser_future", input: {} })} />);
    const title = screen.getByText("调用工具 browser_future");
    expect(title.className).toContain("flex-1");
    expect(title.className).not.toContain("max-w-[45%]");
  });

  it("有摘要时标题仍让位，摘要不丢", () => {
    render(<ToolCardHost dense item={tool({ input: { command: "ls", description: "看看临时目录" } })} />);
    const title = screen.getByText("运行命令");
    expect(title.className).toContain("max-w-[45%]");
    expect(screen.getByText("看看临时目录")).toBeInTheDocument();
  });

  // 两档的上限不同：紧凑行 45%、详细模式 50%（详细模式的卡片本来就更宽）。
  // 曾经把这两档合并成一个共用常量，等于把详细模式悄悄收紧成 45%——回归过了。
  it("详细模式的摘要上限仍是 50%，不被紧凑行那档带偏", () => {
    render(<ToolCardHost item={tool({ input: { command: "ls", description: "看看临时目录" } })} />);
    const title = screen.getByText("运行命令");
    expect(title.className).toContain("max-w-[50%]");
    expect(title.className).not.toContain("max-w-[45%]");
  });
});

// 工具的延迟加载（`ToolSearch`）：兜底卡片会把 `tool_reference` 块摊成一块 JSON，
// 而这条调用在过程里只说明「查了哪些工具、查到了没有」。
describe("ToolSearch 卡片", () => {
  const search = (over: Partial<ToolItem> = {}) =>
    tool({ name: "ToolSearch", input: { query: "web_search", max_results: 5 }, ...over });

  it("详细模式只逐条列出查到的工具，标题写个数", () => {
    render(
      <ToolCardHost
        item={search({
          input: { query: "web search fetch", max_results: 5 },
          result: JSON.stringify([{ type: "tool_reference", tool_name: "mcp__ccweb-web__web_search" }]),
          structured: { matches: ["mcp__ccweb-web__web_search"], total_deferred_tools: 16 },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("查找到 1 个工具")).toBeInTheDocument();
    // MCP 工具拆成「工具名 + 服务名」：只看 web_search 分不清是内置搜索还是第三方的。
    expect(screen.getByText("web_search")).toBeInTheDocument();
    expect(screen.getByText("ccweb-web")).toBeInTheDocument();
    // **卡片上只剩清单**：查询串、max_results、延迟工具总数、结果原文都不显示。
    expect(screen.queryByText(/web search fetch/)).not.toBeInTheDocument();
    expect(screen.queryByText(/最多 5 个/)).not.toBeInTheDocument();
    expect(screen.queryByText(/16 个延迟加载的工具/)).not.toBeInTheDocument();
  });

  // 没找到时正文为空（状态胶囊已经写了「没找到」），不摆原因说明、不摆原始结果。
  it("没找到时只标「没找到」，正文不渲染任何说明", () => {
    render(
      <ToolCardHost
        item={search({
          input: { query: "playwright browser screenshot", max_results: 5 },
          result: "No matching deferred tools found.",
          structured: {
            matches: [],
            failed_mcp_servers: [{ name: "plugin:playwright:playwright", error: "Skipping connection" }],
          },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("查找工具 · 无匹配")).toBeInTheDocument();
    expect(screen.getByText("没找到")).toBeInTheDocument();
    expect(screen.queryByText(/没连上/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No matching deferred tools/)).not.toBeInTheDocument();
    expect(screen.queryByText("plugin:playwright:playwright")).not.toBeInTheDocument();
  });

  // 紧凑行（用户截图里那一行）：标题要是一句人话，不是「调用工具 ToolSearch」，
  // 后面也不挂 query 摘要（`select:Read,Bash,…` 会把整行占满还读不出结论）。
  it("紧凑行标题写「查找工具」，不带「调用工具」前缀、不带 query 摘要", () => {
    render(
      <ToolCardHost
        dense
        item={search({
          input: { query: "select:Read,Bash,Edit,Write", max_results: 30 },
          result: "[]",
          doneAt: 1,
        })}
      />,
    );
    expect(screen.queryByText("调用工具 ToolSearch")).not.toBeInTheDocument();
    expect(screen.getByText("查找工具 · 无匹配")).toBeInTheDocument();
    expect(screen.queryByText(/select:Read/)).not.toBeInTheDocument();
  });
});

// 多会话（`ListAgents`）：兜底卡片会把 CLI 那段排版文本整段塞进来，开头一句
// 「This session is tmp-d7 [2f3aab] — …」占掉大半屏，而真正的清单是结构化的。
describe("ListAgents 卡片", () => {
  const listAgents = (over: Partial<ToolItem> = {}) => tool({ name: "ListAgents", input: {}, ...over });

  const twoSections = {
    sections: [
      {
        kind: "subagents",
        total: 2,
        rows: [
          { id: "a48fda72b7189b96f", type: "general-purpose", status: "running" },
          { id: "a6c95220760718866", type: "fork", status: "completed" },
        ],
      },
      {
        kind: "sessions",
        total: 1,
        rows: [{ name: "claudecode-webui-31", ref: "4cad54", type: "interactive", status: "idle" }],
      },
    ],
  };

  // CLI 只给内部 id，模型派活时说的那句话在本会话的 Agent 卡片上：卡片要把它映射成
  // 人话名字。**状态不跟着变**——那条调用记的是「那一刻」谁在跑（用户明确要求）。
  it("子代理显示 Agent 卡片上的描述，状态保持快照", () => {
    useAppStore.setState({
      activeId: "s1",
      items: {
        s1: [
          {
            id: "a1",
            seq: 0,
            ts: 0,
            kind: "tool",
            toolUseId: "tu-a1",
            name: "Agent",
            input: { description: "Summarize toolSearch.ts" },
            subagent: {
              taskId: "a48fda72b7189b96f",
              agentId: "a48fda72b7189b96f",
              status: "completed",
              description: "Summarize toolSearch.ts",
            },
          },
        ],
      },
    });
    render(<ToolCardHost item={listAgents({ structured: twoSections, result: "…", doneAt: 1 })} />);
    // 名字来自 Agent 卡片，不是那串内部 id。
    expect(screen.getByText("Summarize toolSearch.ts")).toBeInTheDocument();
    expect(screen.queryByText("a48fda72b7189b96f")).not.toBeInTheDocument();
    // 状态是快照：Agent 卡片已经 completed，这一行照旧写 running（调用那一刻的事实）。
    expect(screen.getByText("运行中")).toBeInTheDocument();
  });

  it("详细模式逐条列出子代理与对等会话，标题写个数", () => {
    render(<ToolCardHost item={listAgents({ structured: twoSections, result: "…", doneAt: 1 })} />);
    expect(screen.getByText("列出 3 个子代理 / 会话")).toBeInTheDocument();
    // 查不到对应 Agent 卡片时退回 id（宁可显示内部 id，也不要凭空编名字）。
    expect(screen.getByText("a48fda72b7189b96f")).toBeInTheDocument();
    expect(screen.getByText("a6c95220760718866")).toBeInTheDocument();
    expect(screen.getByText("claudecode-webui-31")).toBeInTheDocument();
    expect(screen.getByText("[4cad54]")).toBeInTheDocument();
    // `general-purpose` 是默认类型，写出来只是占位置；`fork` 才值得标。
    expect(screen.queryByText("general-purpose")).not.toBeInTheDocument();
    expect(screen.getByText("fork")).toBeInTheDocument();
    // 状态是中文人话。
    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    expect(screen.getByText("空闲")).toBeInTheDocument();
  });

  // 与 ToolSearch 同一口径：正文只剩清单，CLI 的原文与自我说明都不显示。
  it("不显示 CLI 的排版原文与自我说明", () => {
    render(
      <ToolCardHost
        item={listAgents({
          structured: twoSections,
          result:
            "This session is claudecode-webui-0a [799a95] — the name other sessions use to message it (it is not listed below; a message to it would be a message to yourself).\n\nSubagents (2):\n…",
          doneAt: 1,
        })}
      />,
    );
    expect(screen.queryByText(/This session is/)).not.toBeInTheDocument();
  });

  // 一个都没有时正文为空，状态写「没有」——不摆一句 No reachable agents。
  it("没有代理时只标「没有」，正文不渲染", () => {
    render(
      <ToolCardHost
        item={listAgents({
          structured: { sections: [], listing: "No reachable agents — no other Claude session is running on this machine right now." },
          result: "No reachable agents — no other Claude session is running on this machine right now.",
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("列出子代理 · 没有")).toBeInTheDocument();
    expect(screen.getByText("没有")).toBeInTheDocument();
    expect(screen.queryByText(/No reachable agents/)).not.toBeInTheDocument();
  });

  // 紧凑行：标题是人话，不是「调用工具 ListAgents」。
  it("紧凑行标题写「列出子代理」，不带「调用工具」前缀", () => {
    render(<ToolCardHost dense item={listAgents({ structured: twoSections, result: "…", doneAt: 1 })} />);
    expect(screen.queryByText("调用工具 ListAgents")).not.toBeInTheDocument();
    expect(screen.getByText("列出 3 个子代理 / 会话")).toBeInTheDocument();
  });
});

// 交付文件声明（后端 `ccweb mcp-ccweb` 的 present_files）：兜底卡片会把
// `{files:[{path,description}]}` 摊成一块 JSON，而这条调用在过程里只说明「交付了什么」。
describe("present_files 卡片", () => {
  const present = (files: unknown, over: Partial<ToolItem> = {}) =>
    tool({
      name: "mcp__ccweb__present_files",
      input: { files },
      result: "已声明以下文件为本轮交付",
      doneAt: 1,
      ...over,
    });

  it("单文件标题写文件名，正文给出路径与说明", () => {
    render(
      <ToolCardHost
        item={present([{ path: "/w/out/账单.xlsx", description: "本月账单" }])}
      />,
    );
    expect(screen.getByText("交付 账单.xlsx")).toBeInTheDocument();
    expect(screen.getByText("已声明")).toBeInTheDocument();
    // 详细模式的卡片不折叠：正文（路径 + 说明）直接就在。
    expect(screen.getByText("/w/out/账单.xlsx")).toBeInTheDocument();
    expect(screen.getByText("本月账单")).toBeInTheDocument();
  });

  it("多文件标题写个数", () => {
    render(<ToolCardHost item={present([{ path: "/w/a.docx" }, { path: "/w/b.png" }])} />);
    expect(screen.getByText("交付 2 个文件")).toBeInTheDocument();
  });

  it("失败时状态写「声明失败」，不写「完成」", () => {
    render(<ToolCardHost item={present([{ path: "/w/a.docx" }], { isError: true, result: "文件不存在" })} />);
    expect(screen.getByText("声明失败")).toBeInTheDocument();
  });
});
