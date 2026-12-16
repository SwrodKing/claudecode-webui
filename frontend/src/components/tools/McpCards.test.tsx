import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import { MarkdownLinkContext } from "../common/Markdown";
import { ToolCwdContext, ToolOpenFileContext, resetFileStatCache } from "./ToolFileRow";
import type { ToolItem } from "../../lib/model";
import { OFFICE_TOOLS, SCHEDULE_TOOLS } from "../../lib/officeTools";
import { WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from "../../lib/webTools";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";

const CWD = "/vol1/ws/project";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", async () => {
  const actual = await vi.importActual<typeof import("../../lib/runtime")>("../../lib/runtime");
  return { ...actual, apiFetch: (path: string) => apiFetch(path) };
});

beforeEach(() => {
  resetFileStatCache();
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string) => {
    const rel = new URLSearchParams(path.split("?")[1] ?? "").get("path") ?? "";
    if (rel === "report.docx") return { path: rel, dir: false, size: 20 * 1024, mtime: 0 };
    throw new Error("not found");
  });
  useSidebarStore.setState({ openRequest: null });
  useAppStore.setState({ activeId: null, items: {}, toast: null });
});

function tool(name: string, input: unknown = {}, over: Partial<ToolItem> = {}): ToolItem {
  return { id: "i1", seq: 0, ts: 0, kind: "tool", toolUseId: "tu1", name, input, ...over };
}

function withCwd(node: React.ReactNode, openFile?: (path: string) => void) {
  const wrapped = <ToolCwdContext.Provider value={CWD}>{node}</ToolCwdContext.Provider>;
  return openFile ? <ToolOpenFileContext.Provider value={openFile}>{wrapped}</ToolOpenFileContext.Provider> : wrapped;
}

const SEARCH_RESULT = `查询：国际新闻，共 10 条结果（来源：DuckDuckGo）

1. 今天全世界都在看的新闻
   https://news.qq.com/rain/a/20261209A0BWZ100
   站点：news.qq.com
   日期：2026-12-09
   摘要：中俄蒙举行安全事务高级代表会晤

2. 另一条
   https://example.com/b
   摘要：第二条摘要`;

describe("联网搜索卡片", () => {
  // 用户报的那张截图：参数被摊成 `{"query":…}` 的 JSON、结果是一整段等宽文本。
  it("逐条结果，标题与链接可点，不再是一块 JSON", () => {
    const open = vi.fn(() => true);
    const { container } = render(
      <MarkdownLinkContext.Provider value={open}>
        {withCwd(<ToolCardHost item={tool(WEB_SEARCH_TOOL, { query: "国际新闻", max_results: 15 }, { result: SEARCH_RESULT })} />)}
      </MarkdownLinkContext.Provider>,
    );
    expect(screen.getByText("联网搜索")).toBeInTheDocument();
    expect(screen.getByText("今天全世界都在看的新闻")).toBeInTheDocument();
    expect(screen.getByText("中俄蒙举行安全事务高级代表会晤")).toBeInTheDocument();
    expect(screen.getByText("DuckDuckGo")).toBeInTheDocument();
    expect(container.textContent).not.toContain('"query"');

    const link = screen.getByRole("link", { name: "https://news.qq.com/rain/a/20261209A0BWZ100" });
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(open).toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("降级原因与截断提示都要写出来", () => {
    const result = `查询：新闻，共 9 条结果（来源：Bing）\n说明：DeepSeek 调用失败（HTTP 429）\n\n1. 标题\n   https://a.test\n   摘要：内容`;
    const { container } = render(withCwd(<ToolCardHost item={tool(WEB_SEARCH_TOOL, { query: "新闻" }, { result })} />));
    expect(container.textContent).toContain("DeepSeek 调用失败（HTTP 429）");
    // 只解析出 1 条而头部写 9 条 → 说明被截断。
    expect(container.textContent).toContain("显示前 1 条");
  });

  // 后端改了措辞时退回原文，**绝不能变成空白**。
  it("认不出的结果原样显示", () => {
    const { container } = render(
      withCwd(<ToolCardHost item={tool(WEB_SEARCH_TOOL, { query: "x" }, { result: "MCP tool was moved to the deferred tool list" })} />),
    );
    expect(container.textContent).toContain("MCP tool was moved to the deferred tool list");
  });

  it("没搜到结果时说明原因，不是空卡", () => {
    const result = "没有找到结果（查询：不存在）。可以换个说法，或用 web_fetch 直接打开已知链接。";
    const { container } = render(withCwd(<ToolCardHost item={tool(WEB_SEARCH_TOOL, { query: "不存在" }, { result })} />));
    expect(container.textContent).toContain("可以换个说法");
  });

  // 十条结果一张卡就一屏多：整张列表要包在一个框里、内部限高滚动，不能把后面的正文
  // 全推走；也不带 `.dsh-scroll`（限高块常很短，`contain` 会截断滚轮链）。
  it("结果列表包在框里并内部滚动（框头不随内容滚）", () => {
    const { container } = render(
      withCwd(<ToolCardHost item={tool(WEB_SEARCH_TOOL, { query: "国际新闻" }, { result: SEARCH_RESULT })} />),
    );
    const list = container.querySelector("ul") as HTMLElement;
    expect(list.className).toContain("max-h-80");
    expect(list.className).toContain("overflow-y-auto");
    expect(list.className).toContain("thin-scroll");
    // 引擎那一行在滚动区外面：滚下去还看得见用的是谁、截断了几条。
    const engine = screen.getByText("DuckDuckGo");
    expect(list.contains(engine)).toBe(false);
    // 每个条目的框去掉了：外面已经有框，里面再套一层就成了盒子里的盒子。
    expect(list.contains(screen.getByText("今天全世界都在看的新闻"))).toBe(true);
  });
});

describe("网页抓取卡片", () => {
  const FETCH_RESULT = `来源：直连抓取（静态 HTML，未执行 JavaScript；要读动态页 / PDF 用内置浏览器）
说明：没有配置搜索密钥，正在用直连抓取兜底
标题：Example Domain
地址：https://example.com

This domain is for use in documentation examples.`;

  it("拆出来源、标题、地址与正文", () => {
    const { container } = render(
      withCwd(<ToolCardHost item={tool(WEB_FETCH_TOOL, { url: "https://example.com" }, { result: FETCH_RESULT })} />),
    );
    expect(screen.getByText("网页抓取")).toBeInTheDocument();
    expect(screen.getByText("Example Domain")).toBeInTheDocument();
    expect(container.textContent).toContain("This domain is for use in documentation examples.");
    expect(container.textContent).toContain("没有配置搜索密钥");
    expect(screen.getByRole("link", { name: "https://example.com" })).toBeInTheDocument();
  });

  // 没有来源头 = DeepSeek 那一路的正文（Markdown）：按 Markdown 渲染（标题成 h1，
  // 不再是字面的 `# 标题` 文本）。
  it("没有来源头（DeepSeek 那一路）时按 Markdown 渲染整段", () => {
    const { container } = render(
      withCwd(<ToolCardHost item={tool(WEB_FETCH_TOOL, { url: "https://x.test" }, { result: "# 标题\n\n正文。" })} />),
    );
    expect(container.querySelector("h1")?.textContent).toBe("标题");
    expect(container.textContent).toContain("正文。");
  });

  // 实测 2026-12：DeepSeek `/fetch` 回的是 JSON 信封，旧转录里仍是这个形状
  // （后端 `search.Fetch` 现在解开了，但历史对话不会重写）。卡片要能认出来并渲染成
  // Markdown，不是一坨花括号。
  it("旧转录里的 DeepSeek JSON 信封：解开 content 后按 Markdown 渲染", () => {
    const envelope = JSON.stringify({
      content: "**标题**: Example Domain\n\n# 标题\n\nThis domain is for use in documentation examples.",
      content_length: 80,
      content_type: "text/markdown",
      status_code: 200,
      title: "Example Domain",
      truncated: false,
      url: "https://example.com",
    });
    const { container } = render(
      withCwd(<ToolCardHost item={tool(WEB_FETCH_TOOL, { url: "https://example.com" }, { result: envelope })} />),
    );
    expect(screen.getByText("Example Domain")).toBeInTheDocument();
    expect(screen.getByText("DeepSeek")).toBeInTheDocument();
    // 正文按 Markdown 渲染（`# 标题` 是 h1，不是字面文本）。
    expect(container.querySelector("h1")?.textContent).toBe("标题");
    expect(container.textContent).toContain("documentation examples");
    // 不能再把花括号摆出来。
    expect(container.textContent).not.toContain('"content"');
  });

  // 直连抓取（`来源：` 四行头）仍是纯文本：`<pre>` 保住换行与缩进（不按 Markdown 压）。
  it("直连抓取正文仍走 <pre>，不按 Markdown 渲染", () => {
    const { container } = render(
      withCwd(<ToolCardHost item={tool(WEB_FETCH_TOOL, { url: "https://example.com" }, { result: FETCH_RESULT })} />),
    );
    // 四行头被拆出来（标题与地址在单独的框里），正文在 `<pre>` 里。
    const pre = container.querySelector("pre");
    expect(pre?.textContent).toContain("This domain is for use in documentation examples.");
    expect(container.textContent).toContain("直连抓取");
  });
});

describe("Office 卡片", () => {
  it("生成的文档路径可点，标题带产物类型", async () => {
    const open = vi.fn();
    render(
      withCwd(
        <ToolCardHost
          item={tool(
            OFFICE_TOOLS.create,
            { kind: "docx", path: `${CWD}/report.docx`, blocks: [{ paragraph: "一" }, { paragraph: "二" }] },
            { result: `已生成 docx：${CWD}/report.docx\n2 段、0 张表。` },
          )}
        />,
        open,
      ),
    );
    expect(screen.getByText("生成 Office 文档 docx")).toBeInTheDocument();
    expect(await screen.findByText("20 KB")).toBeInTheDocument();
    // 规模不进卡片：这条调用的意义是「生成了哪个文件、多大」，结构与内容都在文件里。
  });

  it("渲染结果里的图摆在正文", () => {
    const { container } = render(
      withCwd(
        <ToolCardHost
          item={tool(
            OFFICE_TOOLS.render,
            { path: `${CWD}/deck.pptx`, pages: [1, 2], dpi: 110 },
            { result: "已渲染 2 张图（文档共 5 页）：第 1 页（1240x1754）、第 2 页（1240x1754）" },
          )}
        />,
      ),
    );
    expect(screen.getByText("渲染文档预览 · 2 张")).toBeInTheDocument();
    expect(container.textContent).toContain("pages");
    expect(container.textContent).toContain("dpi=110");
  });

  // 环境检查那一步的结论是「这台机器到底能干什么」，折进状态胶囊，不必展开。
  it("office_env 的结论进状态胶囊", () => {
    render(
      withCwd(
        <ToolCardHost
          item={tool(OFFICE_TOOLS.env, {}, { result: "Office 工具链状态\n\n结论：能看 / 转已有文档，但生成不了新文档（Python 库没装）。" })}
        />,
      ),
    );
    expect(screen.getByText("只能看 / 转")).toBeInTheDocument();
  });
});

describe("自动化任务卡片", () => {
  it("新建：标题带任务名，摘要写规则，正文给出指令原文", () => {
    render(
      withCwd(
        <ToolCardHost
          item={tool(
            SCHEDULE_TOOLS.create,
            { name: "每日巡检", prompt: "看看磁盘还剩多少", rule: { kind: "daily", time: "09:00" }, target: "new-each" },
            { result: "已创建自动化任务：每日巡检（id s-1）。每天 09:00，下次运行 2026-12-20 09:00，工作区 /vol1/ws。" },
          )}
        />,
      ),
    );
    expect(screen.getByText("新建自动化任务 每日巡检")).toBeInTheDocument();
    expect(screen.getByText("每天 09:00")).toBeInTheDocument();
    expect(screen.getByText("看看磁盘还剩多少")).toBeInTheDocument();
  });

  it("列表：逐条一行任务，条数进标题", () => {
    const result = `共 2 条自动化任务：

- id s-1｜每日巡检｜已开启｜每天 09:00｜下次 2026-12-20 09:00｜权限 readOnly
- id s-2｜周报｜已暂停｜每周 1 09:00｜下次 —`;
    const { container } = render(withCwd(<ToolCardHost item={tool(SCHEDULE_TOOLS.list, {}, { result })} />));
    expect(screen.getByText("自动化任务 · 2 条")).toBeInTheDocument();
    expect(screen.getByText("每日巡检")).toBeInTheDocument();
    expect(screen.getByText("已暂停")).toBeInTheDocument();
    expect(container.textContent).toContain("下次 2026-12-20 09:00");
  });

  it("修改：标题说明是暂停还是删除", () => {
    render(withCwd(<ToolCardHost item={tool(SCHEDULE_TOOLS.edit, { id: "s-1", action: "pause" }, { result: "已更新：…" })} />));
    expect(screen.getByText("暂停 修改自动化任务")).toBeInTheDocument();
  });

  // schema 之外的字段仍然要露出来（后端加字段、前端没跟上的兜底）。
  it("认不出的字段进「其它参数」", () => {
    render(withCwd(<ToolCardHost item={tool(SCHEDULE_TOOLS.create, { name: "x", prompt: "p", rule: { kind: "daily" }, future: true })} />));
    fireEvent.click(screen.getByText("其它参数"));
    expect(screen.getByText(/"future"/)).toBeInTheDocument();
  });
});
