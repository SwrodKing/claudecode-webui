import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import type { ToolItem } from "../../lib/model";

const copyText = vi.fn();

vi.mock("../../lib/clipboard", () => ({
  copyText: (text: string) => copyText(text),
}));

beforeEach(() => {
  copyText.mockReset();
  copyText.mockResolvedValue(true);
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
    expect(screen.getByText("参数")).toBeInTheDocument();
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
  it("命令名被分词着色，而不是整行一个颜色", async () => {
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
  it("MCP 调用只显示工具名，不显示参数", () => {
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-web__web_fetch", input: { url: "https://x.test" } })} />);
    // MCP 工具名同样是「只认得出名字」的那一档：前面补「调用工具」。
    const name = screen.getByText("调用工具 web_fetch");
    expect(name).toBeInTheDocument();
    // 完整名字在悬停提示里，仍查得到归属。
    expect(name.getAttribute("title")).toBe("mcp__ccweb-web__web_fetch");
    expect(screen.queryByText(/https:\/\/x\.test/)).toBeNull();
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

  // 45% 的上限是给**摘要**留位置用的。右边那一格是空的时候还按它卡，标题就先被截成
  // 「调用工具 browser_screensh…」，而右侧一片空白（截图复现过）。
  it("没有摘要时标题占满整行，不被 45% 提前截断", () => {
    render(<ToolCardHost dense item={tool({ name: "mcp__ccweb-browser__browser_screenshot", input: {} })} />);
    const title = screen.getByText("调用工具 browser_screenshot");
    expect(title.className).toContain("flex-1");
    expect(title.className).not.toContain("max-w-[45%]");
  });

  it("有摘要时标题仍让位，摘要不丢", () => {
    render(<ToolCardHost dense item={tool({ input: { command: "ls", description: "看看临时目录" } })} />);
    const title = screen.getByText("运行命令");
    expect(title.className).toContain("max-w-[45%]");
    expect(screen.getByText("看看临时目录")).toBeInTheDocument();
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
