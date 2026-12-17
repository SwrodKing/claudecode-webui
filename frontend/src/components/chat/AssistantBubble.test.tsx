import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AssistantBubble } from "./AssistantBubble";
import { MarkdownMediaContext } from "../common/Markdown";
import { I18nProvider } from "../../lib/i18n";

// 本地时间 14:23（用本地时区构造，测试机器在哪个时区都成立）。
const ANSWER_AT = new Date(2026, 0, 2, 14, 23, 45).getTime();

const copyText = vi.fn();

vi.mock("../../lib/clipboard", () => ({
  copyText: (text: string) => copyText(text),
}));

// 把「现在」钉在这条回答的当天：时刻行只对**当天之外**的消息补月日
// （见 `labels.clockTime`），冻住日期之后断言才是稳定的「14:23」，不随跑测的
// 那一天漂移。只假 `Date`，`waitFor` 的轮询计时器仍是真实的。
beforeEach(() => {
  copyText.mockReset();
  copyText.mockResolvedValue(true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 0, 2, 23, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AssistantBubble 复制回复", () => {
  // 触屏没有 hover：按钮必须常驻可见，否则手机上根本找不到复制入口。
  it("回答结束后复制按钮直接可见", () => {
    render(<AssistantBubble text="这是回答正文" streaming={false} />);
    expect(screen.getByRole("button", { name: "复制回复" })).toBeInTheDocument();
  });

  it("点一下复制原始正文并给出「已复制」", async () => {
    render(<AssistantBubble text="**加粗**的回答" streaming={false} />);
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));

    await waitFor(() => expect(copyText).toHaveBeenCalledWith("**加粗**的回答"));
    // 复制的是 Markdown 原文，不是渲染后的 DOM 文本。
    expect(await screen.findByText("已复制")).toBeInTheDocument();
  });

  it("回合结束后在复制按钮旁给出回答时间与本轮消耗", () => {
    render(
      <AssistantBubble
        text="答案"
        streaming={false}
        ts={ANSWER_AT}
        turn={{
          durationMs: 42_100,
          // 这一轮（含工具调用里的输入侧）合计 1.1M tok，输出只有 9.1K。
          usage: {
            contextTokens: 9_000,
            turnInputTokens: 1_100_000,
            outputTokens: 9_330,
            genMs: 4_000,
            genTokens: 840,
            apiMs: 126_000,
          },
        }}
      />,
    );
    // 14:23 是这条回答产生的时刻（固定 24 小时制），不是「这一轮跑了 42 秒」。
    expect(screen.getByText("14:23 · 本轮 1.1M tok")).toBeInTheDocument();
  });

  // 耗时是「过程」的信息，收起行（TurnCollapse 的「已完成，用时 3 分 15 秒」）已经说了。
  // 在结论下面再报一遍，读者得先分辨「04:53」是几点还是多久。
  it("不报本轮耗时", () => {
    render(<AssistantBubble text="答案" streaming={false} turn={{ durationMs: 293_100 }} />);
    expect(screen.queryByText("04:53")).toBeNull();
  });

  // 速度是窗口加权的估算（工具循环里会上下跳），摆在结论下面读起来像个精确指标。
  // 要看速度去底栏那个用量弹层，那里有完整口径。
  it("不报 tok/s", () => {
    render(
      <AssistantBubble
        text="答案"
        streaming={false}
        turn={{
          durationMs: 42_100,
          usage: { contextTokens: 9_000, turnInputTokens: 1_100_000, outputTokens: 9_330, genMs: 4_000, genTokens: 840 },
        }}
      />,
    );
    expect(screen.queryByText(/tok\/s/)).toBeNull();
  });

  // 英文界面默认是 12 小时制（`02:23 PM`），与中文那侧的 14:23 是两种写法。
  // 「固定 24 小时制」就是这个用例钉住的东西。
  it("英文界面也是 24 小时制", () => {
    render(
      <I18nProvider locale="en">
        <AssistantBubble
          text="answer"
          streaming={false}
          ts={ANSWER_AT}
          turn={{ usage: { contextTokens: 9_000, turnInputTokens: 1000, outputTokens: 100 } }}
        />
      </I18nProvider>,
    );
    expect(screen.getByText(/^14:23 · turn/)).toBeInTheDocument();
    expect(screen.queryByText(/PM|AM/)).toBeNull();
  });

  it("没有时间戳时只报消耗，不留一个空的点", () => {
    render(<AssistantBubble text="答案" streaming={false} turn={{ usage: { contextTokens: 9_000, turnInputTokens: 1_100_000, outputTokens: 9_330 } }} />);
    expect(screen.getByText("本轮 1.1M tok")).toBeInTheDocument();
  });

  it("流式中不显示用量（还没结算）", () => {
    render(<AssistantBubble text="半句" streaming ts={ANSWER_AT} turn={{ durationMs: 1_000 }} />);
    expect(screen.queryByText(/本轮/)).toBeNull();
    expect(screen.queryByText("14:23")).toBeNull();
  });

  it("流式未结束、或正文为空时不给复制入口", () => {
    const { unmount } = render(<AssistantBubble text="半句" streaming />);
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
    unmount();

    render(<AssistantBubble text="   " streaming={false} />);
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
  });

  // 一轮里的过渡正文不配复制按钮（见 MessageList 的 replyCopy），只有最终回答给。
  it("showCopy=false 时不渲染复制按钮，用量行照常", () => {
    render(
      <AssistantBubble
        text="过渡正文"
        streaming={false}
        showCopy={false}
        ts={ANSWER_AT}
        turn={{ usage: { contextTokens: 9_000, turnInputTokens: 1_100_000, outputTokens: 9_330 } }}
      />,
    );
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
    expect(screen.getByText("14:23 · 本轮 1.1M tok")).toBeInTheDocument();
  });

  it("copyText 给了就复制它（整轮正文），不是这一条自己的正文", async () => {
    render(
      <AssistantBubble text="最终答案" streaming={false} copyText={"先看目录\n\n最终答案"} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith("先看目录\n\n最终答案"));
  });
});

describe("AssistantBubble 内嵌图片", () => {
  function renderWithMedia(streaming: boolean) {
    return render(
      <MarkdownMediaContext.Provider value={{ cwd: "/data/ws", open: () => {} }}>
        <AssistantBubble text={"![生图](generated-images/a.png)"} streaming={streaming} />
      </MarkdownMediaContext.Provider>,
    );
  }

  it("回答里的图片默认折叠，折叠态不渲染 img", () => {
    const { container } = renderWithMedia(false);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: /生图/ }).getAttribute("aria-expanded")).toBe("false");
  });

  it("流式输出时也不提前加载图片", () => {
    const { container } = renderWithMedia(true);
    expect(container.querySelector("img")).toBeNull();
  });

  it("展开后才渲染 img，并可再次收起", () => {
    const { container } = renderWithMedia(false);
    fireEvent.click(screen.getByRole("button", { name: /生图/ }));
    expect(container.querySelector("img")?.getAttribute("src")).toContain("/api/fs/raw");
    fireEvent.click(screen.getByRole("button", { name: "收起图片" }));
    expect(container.querySelector("img")).toBeNull();
  });
});
