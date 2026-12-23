import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolSessionIdContext } from "../tools/ToolFileRow";
import { useAppStore } from "../../store/useAppStore";

const translateThinkingMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/thinkingTranslation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/thinkingTranslation")>();
  return { ...actual, translateThinking: translateThinkingMock };
});

beforeEach(() => {
  translateThinkingMock.mockReset();
  useAppStore.setState({ settings: null, info: null } as never);
});

describe("ThinkingBlock", () => {
  it("有正文时显示首行摘要", () => {
    render(<ThinkingBlock text={"先看布局\n再改样式"} />);
    expect(screen.getByText("思考")).toBeInTheDocument();
    expect(screen.getByText("先看布局")).toBeInTheDocument();
  });

  // 上游在工具调用之间会发纯空白的思考块。摘要退回字数时那一行是「思考过程 · 0 字」，
  // 点开只有个空格——既没信息也点不动（截图复现过）。
  it("正文全空白时不渲染这一行", () => {
    const { container } = render(<ThinkingBlock text={" \n\t "} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("流式且还没有字时也不渲染", () => {
    const { container } = render(<ThinkingBlock text="" streaming />);
    expect(container).toBeEmptyDOMElement();
  });

  // 摘要取「最后一个已完成段落的首行」（对齐 DSH `ReasoningRow`）。空行是模型自己
  // 划定的段落边界：段落首行写完就不动了，是稳定的标题；而「最后一行字符」永远在变，
  // 还常常截在句中，读起来是半截话（截图复现过「滚到左边尽头就停住」）。
  it("流式取最后一个已完成段落的首行，结束态退回首行", () => {
    const text = "先看布局\n再改样式\n\n这一段是新的段落\n它还没写完";
    const { rerender } = render(<ThinkingBlock text={text} streaming />);
    expect(screen.getByText("思考")).toBeInTheDocument();
    // 最后一个段落已经写了首行：取它，而不是取「它还没写完」那半句。
    expect(screen.getByText("这一段是新的段落")).toBeInTheDocument();
    expect(screen.queryByText("先看布局")).toBeNull();

    // 结束了：摘要退回首行——那是这段思考的标题（DSH 同一口径）。
    rerender(<ThinkingBlock text={text} />);
    expect(screen.getByText("思考")).toBeInTheDocument();
    expect(screen.getByText("先看布局")).toBeInTheDocument();
    expect(screen.queryByText("这一段是新的段落")).toBeNull();
  });

  // 还没出现空行时（第一段都还没写完）没有「已完成段落」，退回已收到的首行，
  // 别让摘要空着。
  it("一个段落都没写完时退回已收到的首行", () => {
    render(<ThinkingBlock text={"先看布局\n再改样式"} streaming />);
    expect(screen.getByText("先看布局")).toBeInTheDocument();
  });
});

// 思考正文走 Markdown：模型在推理里照样写行内代码、加粗、列表——按纯文本摊开时
// 这些标记原样出现在界面上，而思考经常就是在罗列文件与结论。
describe("ThinkingBlock 的 Markdown 渲染", () => {
  it("点开后正文按 Markdown 渲染，不是一堆星号与反引号", () => {
    render(<ThinkingBlock text={"看看 `src/lib` 下的 **关键** 文件"} />);
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    expect(screen.getByText("src/lib").tagName).toBe("CODE");
    expect(screen.getByText("关键").tagName).toBe("STRONG");
    expect(screen.queryByText(/\*\*关键\*\*/)).toBeNull();
  });

  it("列表与代码块也按结构渲染", () => {
    const text = "先做这几件事：\n\n- 读 `a.ts`\n- 读 `b.ts`\n\n```go\nfunc main() {}\n```";
    const { container } = render(<ThinkingBlock text={text} />);
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("pre code")?.textContent).toBe("func main() {}");
  });

  // 全篇斜体在中文里没有可读性（中文没有真正的斜体字形，浏览器只是把字机械地
  // 倾斜），而且 `*强调*` 本来就该是斜体，全篇斜体之后强调也就没意义了。
  it("正文不是斜体", () => {
    const { container } = render(<ThinkingBlock text={"先看布局"} />);
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    expect(container.querySelector(".italic")).toBeNull();
  });

  // 思考正文比回答正文低一档，且必须**跟着字号设置走**：以前是写死的 12px +
  // 六条 `[&_h1]:text-[13px]` 任意变体，字号调大之后思考还是 12px、里面却冒出
  // 13px 的标题。现在整条阶梯由 `.chat-reading` 重定义变量接管。
  it("正文挂 chat-reading 档位类，标题阶梯交给 CSS 变量", () => {
    const { container } = render(<ThinkingBlock text={"## 小标题\n\n正文"} />);
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    const root = container.querySelector(".chat-reading")!;
    expect(root).not.toBeNull();
    // 标题自己不再带写死的字号类（那是会跟设置脱钩的那一类）。
    const h2 = container.querySelector("h2")!;
    expect(h2.className).toContain("chat-heading-2");
    expect(h2.className).not.toMatch(/text-\[\d/);
  });

  // 流式光标要贴在正文末尾：作为兄弟节点挂进来会多占一行（space-y 的间距 +
  // 块级盒子），看起来像文末空了一行、光标自己浮在下面。
  it("流式光标挂在最后一个块内部", () => {
    const { container } = render(<ThinkingBlock text={"正在读文件"} streaming />);
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    const cursor = container.querySelector(".bg-brand.opacity-80");
    expect(cursor).not.toBeNull();
    expect(cursor!.closest("p")).not.toBeNull();
  });
});


describe("ThinkingBlock 思考翻译", () => {
  const enableTranslation = () => {
    useAppStore.setState({
      settings: {
        locale: "zh",
        font_size: 15,
        thinking_translation: { mode: "bing", provider: "", model: "" },
      } as never,
      info: { thinking_translation_max_chars: 4000 } as never,
    });
  };

  it("折叠时不请求，展开后翻译并可切回原文", async () => {
    enableTranslation();
    translateThinkingMock.mockResolvedValue("这是译文");
    render(
      <ToolSessionIdContext.Provider value="session-1">
        <ThinkingBlock text="Hello world" />
      </ToolSessionIdContext.Provider>,
    );
    expect(translateThinkingMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    expect(await screen.findByText("这是译文")).toBeInTheDocument();
    expect(translateThinkingMock).toHaveBeenCalledWith("session-1", "Hello world", expect.any(AbortSignal));

    fireEvent.click(screen.getByRole("button", { name: "查看原文" }));
    expect(screen.getAllByText("Hello world").length).toBeGreaterThan(0);
    expect(screen.queryByText("这是译文")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看译文" }));
    expect(screen.getByText("这是译文")).toBeInTheDocument();
    expect(translateThinkingMock).toHaveBeenCalledTimes(1);
  });

  it("失败时显示原文并可重试", async () => {
    enableTranslation();
    translateThinkingMock.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce("恢复译文");
    render(
      <ToolSessionIdContext.Provider value="session-1">
        <ThinkingBlock text="Hello world" />
      </ToolSessionIdContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    expect(await screen.findByText("翻译暂不可用，已显示原文")).toBeInTheDocument();
    expect(screen.getAllByText("Hello world").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "查看译文" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("恢复译文")).toBeInTheDocument();
    expect(translateThinkingMock).toHaveBeenCalledTimes(2);
  });

  it("折叠时中止在途翻译请求", () => {
    enableTranslation();
    let signal: AbortSignal | undefined;
    translateThinkingMock.mockImplementation((_session: string, _text: string, sig: AbortSignal) => {
      signal = sig;
      return new Promise<string>(() => {});
    });
    render(
      <ToolSessionIdContext.Provider value="session-1">
        <ThinkingBlock text="Hello world" />
      </ToolSessionIdContext.Provider>,
    );
    const toggle = screen.getByRole("button", { name: /思考/ });
    fireEvent.click(toggle);
    expect(signal?.aborted).toBe(false);
    fireEvent.click(toggle);
    expect(signal?.aborted).toBe(true);
  });
});
