import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { BrowserBody, BrowserCard, browserFilePath, browserSummary } from "./BrowserCard";
import { ToolCardHost } from "./ToolCardHost";
import { MarkdownLinkContext } from "../common/Markdown";
import { ToolCwdContext, ToolOpenFileContext, resetFileStatCache } from "./ToolFileRow";
import type { ToolItem } from "../../lib/model";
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
    if (rel === "shot.png") return { path: rel, dir: false, size: 4096, mtime: 0 };
    throw new Error("not found");
  });
  useSidebarStore.setState({ openRequest: null });
  useAppStore.setState({ activeId: null, items: {}, toast: null });
});

function tool(name: string, input: unknown = {}, over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: `mcp__ccweb-browser__${name}`,
    input,
    ...over,
  };
}

function withCwd(node: React.ReactNode, openFile?: (path: string) => void) {
  const wrapped = <ToolCwdContext.Provider value={CWD}>{node}</ToolCwdContext.Provider>;
  return openFile ? <ToolOpenFileContext.Provider value={openFile}>{wrapped}</ToolOpenFileContext.Provider> : wrapped;
}

describe("BrowserCard", () => {
  // 这一条是用户报的那张截图的回归：兜底卡片把入参摊成 JSON，「打开网页」的标题行
  // 右边一片空白，地址要展开花括号才看得到。
  it("打开网页：地址摆在标题行，而不是参数 JSON 里", () => {
    const { container } = render(
      withCwd(<ToolCardHost item={tool("browser_open", { url: "https://x.test/a" }, { result: "已打开：https://x.test/a\n标题：A" })} />),
    );
    expect(screen.getByText("打开网页")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "https://x.test/a" });
    expect(link.getAttribute("href")).toBe("https://x.test/a");
    // 不再出现那块带着花括号的参数 JSON。
    expect(container.textContent).not.toContain('"url"');
  });

  it("javascript: 地址不生成可点链接（只显示纯文本）", () => {
    const { container } = render(
      withCwd(<BrowserCard item={tool("browser_open", { url: "javascript:alert(1)" })} />),
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.textContent).toContain("javascript:alert(1)");
  });

  it("点地址走对话里那条链接的路（右侧栏浏览器标签），没有接收方时交给浏览器", () => {
    const open = vi.fn(() => true);
    const { rerender } = render(
      <MarkdownLinkContext.Provider value={open}>
        {withCwd(<BrowserCard item={tool("browser_open", { url: "https://x.test/a" })} />)}
      </MarkdownLinkContext.Provider>,
    );
    const link = screen.getByRole("link", { name: "https://x.test/a" });
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(open).toHaveBeenCalledWith("https://x.test/a");
    expect(event.defaultPrevented).toBe(true);

    // 没装处理函数（独立卡片场景）：不拦，让浏览器按 target=_blank 开。
    rerender(withCwd(<BrowserCard item={tool("browser_open", { url: "https://x.test/a" })} />));
    const plain = new MouseEvent("click", { bubbles: true, cancelable: true });
    screen.getByRole("link", { name: "https://x.test/a" }).dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
  });

  it("截图：绝对路径给出体积，相对路径只显示原文", async () => {
    render(withCwd(<ToolCardHost item={tool("browser_screenshot", { path: `${CWD}/shot.png` })} />));
    expect(await screen.findByText("4.0 KB")).toBeInTheDocument();

    render(withCwd(<ToolCardHost item={tool("browser_screenshot", { path: ".scratch/zoom.png" })} />));
    const rel = screen.getByText(".scratch/zoom.png");
    // 相对路径没有落点：不是按钮，点不动（模型给的相对基准不一定是会话 cwd）。
    expect(rel.closest("button")).toBeNull();
  });

  it("点击元素把 ref 摆在标题行；结果只有一句话时默认展开", () => {
    render(withCwd(<ToolCardHost item={tool("browser_click", { ref: "e3" }, { result: "已点击。当前地址：https://x.test/" })} />));
    expect(screen.getByText("点击元素")).toBeInTheDocument();
    expect(screen.getByText("ref e3")).toBeInTheDocument();
    // 一句话的结果不需要再点一次展开。
    expect(screen.getByText("已点击。当前地址：https://x.test/")).toBeInTheDocument();
  });

  it("页面快照的长结果默认收起，标题写行数", () => {
    const long = Array.from({ length: 12 }, (_, i) => `e${i}  link`).join("\n");
    render(withCwd(<ToolCardHost item={tool("browser_snapshot", {}, { result: long })} />));
    expect(screen.getByText("12 行")).toBeInTheDocument();
    expect(screen.queryByText(/e0 {2}link/)).toBeNull();
  });

  it("browser_eval 的脚本按代码块显示，参数行只留调参字段", () => {
    const { container } = render(
      withCwd(<ToolCardHost item={tool("browser_eval", { script: "document.title", max_chars: 500 })} />),
    );
    expect(screen.getByText("脚本")).toBeInTheDocument();
    expect(container.textContent).toContain("document.title");
    expect(container.textContent).toContain("max_chars=500");
    // 脚本不重复进参数行。
    expect(container.textContent).not.toContain("script=document.title");
  });

  it("没有目标字段的 status / close 不占标题行右侧", () => {
    const { container } = render(withCwd(<ToolCardHost item={tool("browser_status", {}, { result: "浏览器未启动。" })} />));
    const title = screen.getByText("浏览器状态");
    // `titleSharesRow` 为假：标题占满剩余宽度，不被 45% 提前截断。
    expect(title.className).toContain("flex-1");
    expect(container.textContent).toContain("浏览器未启动。");
  });

  // 节点副标题（路径行）那一档**不能用百分比上限**：路径按钮是内容宽度，`max-width`
  // 的包含块又由内容决定，Chromium 在这种循环里把百分比当 `auto`，标题被压到极窄
  // ——「打开网页」截成「打开…」而右边一片空白（预览截图复现）。两个字的内置工具
  // （`读取` / `编辑`）恰好没暴露，所以这条钉在浏览器卡片上。
  it("路径行作副标题时标题不被 45% 压窄", async () => {
    render(withCwd(<ToolCardHost item={tool("browser_screenshot", { path: `${CWD}/shot.png` })} />));
    const title = screen.getByText("网页截图");
    expect(title.className).not.toContain("max-w-[45%]");
    expect(title.className).not.toContain("max-w-[50%]");
    await screen.findByText("4.0 KB");
  });

  // schema 之外的字段（后端加了、这边没跟上）不丢：折成「其它参数」。
  it("认不出的字段进「其它参数」", () => {
    render(withCwd(<ToolCardHost item={tool("browser_click", { ref: "e3", future_flag: true })} />));
    fireEvent.click(screen.getByText("其它参数"));
    expect(screen.getByText(/"future_flag"/)).toBeInTheDocument();
  });
});

describe("紧凑行", () => {
  it("摘要写清这一步作用在什么上", () => {
    render(<ToolCardHost dense item={tool("browser_click", { ref: "e3" })} />);
    expect(screen.getByText("点击元素")).toBeInTheDocument();
    expect(screen.getByText("ref e3")).toBeInTheDocument();
  });

  // 绝对文件路径那一格换成 `ToolFileRow`（带体积、可点），摘要让位——两边都渲染就是
  // 同一段路径出现两次。
  it("绝对文件路径折成可点的路径行，摘要留空", async () => {
    render(withCwd(<ToolCardHost dense item={tool("browser_screenshot", { path: `${CWD}/shot.png` })} />));
    expect(await screen.findByText("4.0 KB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /shot\.png/ })).toBeInTheDocument();
    expect(screen.getAllByText(/shot\.png/)).toHaveLength(1);
  });

  it("相对路径仍是纯文本摘要", () => {
    const { container } = render(<ToolCardHost dense item={tool("browser_screenshot", { path: ".scratch/zoom.png" })} />);
    expect(container.textContent).toContain(".scratch/zoom.png");
  });

  // 未登记的 MCP 工具照旧不显示参数（`ToolCardHost` 的默认口径没被这条改动带歪）。
  it("别的 MCP 工具仍然只显示工具名", () => {
    render(<ToolCardHost dense item={{ ...tool("x", { path: "/w/a.txt" }), name: "mcp__fs__stat" }} />);
    expect(screen.queryByText("/w/a.txt")).toBeNull();
  });
});

describe("browserSummary / browserFilePath", () => {
  it("文件路径不给摘要，交出去给路径行", () => {
    const shot = tool("browser_screenshot", { path: `${CWD}/shot.png` });
    expect(browserSummary(shot)).toBe("");
    expect(browserFilePath(shot)).toBe(`${CWD}/shot.png`);

    const relShot = tool("browser_screenshot", { path: ".scratch/zoom.png" });
    expect(browserSummary(relShot)).toBe(".scratch/zoom.png");
    expect(browserFilePath(relShot)).toBe("");
  });

  it("链接与定位信息进摘要", () => {
    expect(browserSummary(tool("browser_open", { url: "https://x.test" }))).toBe("https://x.test");
    expect(browserSummary(tool("browser_press", { key: "Enter" }))).toBe("key Enter");
    expect(browserSummary(tool("browser_status"))).toBe("");
  });
});

describe("BrowserBody", () => {
  it("没有结果时写「等待结果」，不是空白", () => {
    render(<BrowserBody item={tool("browser_open", { url: "https://x.test" })} />);
    expect(screen.getByText("（等待结果）")).toBeInTheDocument();
  });

  it("失败时结果用危险色", () => {
    const { container } = render(
      <BrowserBody item={tool("browser_open", { url: "https://x.test" }, { result: "打不开", isError: true })} />,
    );
    expect(container.querySelector("pre.text-danger")).not.toBeNull();
  });

  // 展开后的每一块都要自己带框（与兜底卡片的「参数 / 结果」两个折叠块同一套语汇）。
  // 以前短结果裸贴在对话背景上、脚本 `frame={false}`，几段内容读起来是一串散字
  // 而不是一张卡片（用户按截图指出过）。
  it("短结果、调参行、脚本各自带框", () => {
    const { container } = render(
      <BrowserBody
        item={tool(
          "browser_eval",
          { script: "document.title", max_chars: 500 },
          { result: '["a"]' },
        )}
      />,
    );
    // 脚本是 `CodeBlock`（框在 `pre` 上）、调参行与短结果各是一个 `div`。
    const boxes = container.querySelectorAll(".rounded-xl.border");
    expect(boxes.length).toBe(3);
    expect(container.textContent).toContain("max_chars=500");
  });

  // 长结果进折叠块（框由 Collapsible 自带），不能既折叠又包一层。
  it("长结果进折叠块，不重复包框", () => {
    const long = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n");
    const { container } = render(<BrowserBody item={tool("browser_text", {}, { result: long })} />);
    expect(screen.getByText("8 行")).toBeInTheDocument();
    expect(container.querySelector("div.rounded-xl.border")?.textContent).toContain("结果");
  });
});
