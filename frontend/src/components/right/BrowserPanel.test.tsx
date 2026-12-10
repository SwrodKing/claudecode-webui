import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_HINT_COLLAPSE_MS,
  BROWSER_LOAD_TIMEOUT_MS,
  BrowserPanel,
  currentEntry,
  displayUrl,
  pushHistory,
  stepHistory,
} from "./BrowserPanel";

// 浏览器标签的核心是两件纯函数（历史栈、地址栏写法的归一化）与三条交互：
// 提交地址、后退/前进、刷新真的重新请求。iframe 本身在 jsdom 里不加载远程文档，
// 所以这里只钉住「我们交给它的 src 是什么」。

describe("pushHistory / stepHistory", () => {
  it("首次导航入栈", () => {
    const h = pushHistory({ entries: [], index: -1 }, "https://a.com/");
    expect(h).toEqual({ entries: ["https://a.com/"], index: 0 });
  });

  it("同一条地址不重复入栈（刷新不该留下两个格子）", () => {
    const h = pushHistory({ entries: [], index: -1 }, "https://a.com/");
    expect(pushHistory(h, "https://a.com/")).toBe(h);
  });

  it("从历史中间导航会截断右边的将来", () => {
    let h = pushHistory({ entries: [], index: -1 }, "https://a.com/");
    h = pushHistory(h, "https://b.com/");
    h = pushHistory(h, "https://c.com/");
    const back = stepHistory(h, -1)!;
    const back2 = stepHistory(back, -1)!;
    const branched = pushHistory(back2, "https://d.com/");
    expect(branched.entries).toEqual(["https://a.com/", "https://d.com/"]);
    expect(branched.index).toBe(1);
  });

  it("到头了返回 null（按钮据此置灰）", () => {
    const h = pushHistory({ entries: [], index: -1 }, "https://a.com/");
    expect(stepHistory(h, -1)).toBeNull();
    expect(stepHistory(h, 1)).toBeNull();
    expect(currentEntry(h)).toBe("https://a.com/");
  });
});

describe("displayUrl", () => {
  // 协议不剥：`http://192.168.1.5:8080` 与 `https://…` 是两个结果不同的地址，
  // 而地址栏是用户唯一能看到「现在到底是哪个」的地方。
  it("保留协议，只去掉末尾斜杠", () => {
    expect(displayUrl("https://news.qq.com/rain/a/1")).toBe("https://news.qq.com/rain/a/1");
    expect(displayUrl("http://192.168.1.5:8080/")).toBe("http://192.168.1.5:8080");
    expect(displayUrl("")).toBe("");
  });
});

describe("BrowserPanel", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const iframe = (container: HTMLElement) =>
    container.querySelector("iframe") as HTMLIFrameElement | null;

  it("地址栏显示短写，回车导航时把协议补回、并通知标签", () => {
    const onNavigate = vi.fn();
    const { container } = render(<BrowserPanel url="" onNavigate={onNavigate} />);
    const input = screen.getByLabelText("地址栏");
    fireEvent.change(input, { target: { value: "example.com/a" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onNavigate).toHaveBeenCalledWith("https://example.com/a");
    // 面板自己的历史同时前进，iframe 指向新地址。
    expect(iframe(container)?.getAttribute("src")).toBe("https://example.com/a");
  });

  it("认不出的地址什么都不发生（不清空、不导航）", () => {
    const onNavigate = vi.fn();
    render(<BrowserPanel url="" onNavigate={onNavigate} />);
    const input = screen.getByLabelText("地址栏") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "javascript:alert(1)" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onNavigate).not.toHaveBeenCalled();
    expect(input.value).toBe("javascript:alert(1)");
  });

  it("后退 / 前进按历史走，到头置灰", () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<BrowserPanel url="https://a.com/" onNavigate={onNavigate} />);
    const input = () => screen.getByLabelText("地址栏") as HTMLInputElement;
    fireEvent.change(input(), { target: { value: "b.com" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onNavigate).toHaveBeenLastCalledWith("https://b.com/");

    const back = screen.getByRole("button", { name: "后退" }) as HTMLButtonElement;
    const forward = screen.getByRole("button", { name: "前进" }) as HTMLButtonElement;
    expect(back.disabled).toBe(false);
    expect(forward.disabled).toBe(true);

    fireEvent.click(back);
    expect(onNavigate).toHaveBeenLastCalledWith("https://a.com/");
    expect(input().value).toBe("https://a.com");

    // 标签接上新地址（真实链路里 `onNavigate` 会把标签状态改掉再传回来）。
    rerender(<BrowserPanel url="https://a.com/" onNavigate={onNavigate} />);
    expect((screen.getByRole("button", { name: "前进" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("刷新不只是重设同一个 src：iframe 被重挂一次", () => {
    const onNavigate = vi.fn();
    const { container } = render(<BrowserPanel url="https://a.com/" onNavigate={onNavigate} />);
    const first = iframe(container);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    const second = iframe(container)!;
    expect(second).not.toBe(first);
    expect(second.getAttribute("src")).toBe("https://a.com/");
    // 刷新不是一次导航：历史与标签上的地址都不变。
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("标签上的地址换了就跟着导航（对话里再点一条链接）", () => {
    const onNavigate = vi.fn();
    const { container, rerender } = render(<BrowserPanel url="https://a.com/" onNavigate={onNavigate} />);
    expect(iframe(container)?.getAttribute("src")).toBe("https://a.com/");
    rerender(<BrowserPanel url="https://b.com/" onNavigate={onNavigate} />);
    expect(iframe(container)?.getAttribute("src")).toBe("https://b.com/");
    // 是标签告诉我们的，别再回抛一次（否则两边互相追着改）。
    expect(onNavigate).not.toHaveBeenCalled();
  });

  // 「正在打开」必须有收尾：被拒绝嵌入的站点**也会**派发 load（内核给的是空错误页），
  // 所以真正的收尾是这条超时——真的挂住的请求永远不来 load。
  it("等不到 load 时按超时收掉「正在打开」", () => {
    vi.useFakeTimers();
    render(<BrowserPanel url="https://blocked.example/" onNavigate={() => {}} />);
    expect(screen.getByText("正在打开…")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(BROWSER_LOAD_TIMEOUT_MS);
    });
    expect(screen.queryByText("正在打开…")).toBeNull();
  });

  // 空白提示：只在网页区域内出现，展开 → 胶囊 → 点掉。
  // 跨域下判定不了「站点禁止嵌入」与「加载慢」，所以它是**措辞带条件**的提示，
  // 不是「确定被拒」的结论。
  it("空白提示盖在网页区域里，不在工具栏下面", () => {
    const { container } = render(<BrowserPanel url="https://a.com/" onNavigate={() => {}} />);
    const hint = container.querySelector("[data-browser-blank-hint]") as HTMLElement;
    expect(hint).not.toBeNull();
    // 与 iframe 同一个定位容器（网页区域），而不是工具条那条里。
    expect(hint.parentElement).toBe(container.querySelector("iframe")!.parentElement);
  });

  // 被拒绝嵌入的站点**也会派发 load**（内核给的是空错误页），所以「加载完了」不能
  // 当成「看到内容了」直接撤掉——那正好撤在唯一需要它的场合。它只是缩成小胶囊。
  it("load 之后展开的说明缩成小胶囊，不消失", () => {
    vi.useFakeTimers();
    const { container } = render(<BrowserPanel url="https://a.com/" onNavigate={() => {}} />);
    fireEvent.load(container.querySelector("iframe")!);
    expect(container.querySelector("[data-browser-blank-hint]")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(BROWSER_HINT_COLLAPSE_MS);
    });
    expect(container.querySelector("[data-browser-blank-hint]")).toBeNull();
    expect(container.querySelector("[data-browser-blank-hint-compact]")).not.toBeNull();
  });

  it("点展开的说明先缩成胶囊（不直接消失），再点胶囊重新展开", () => {
    const onNavigate = vi.fn();
    const { container } = render(<BrowserPanel url="https://a.com/" onNavigate={onNavigate} />);
    fireEvent.click(container.querySelector("[data-browser-blank-hint]")!);
    expect(container.querySelector("[data-browser-blank-hint]")).toBeNull();
    // 网页与地址栏都还在，说明只是缩起来了。
    expect(container.querySelector("iframe")).not.toBeNull();
    expect(screen.getByLabelText("地址栏")).toBeInTheDocument();
    fireEvent.click(container.querySelector("[data-browser-blank-hint-compact]")!);
    expect(container.querySelector("[data-browser-blank-hint]")).not.toBeNull();
  });

  it("换一页把说明重新展开", () => {
    const onNavigate = vi.fn();
    const { container, rerender } = render(<BrowserPanel url="https://a.com/" onNavigate={onNavigate} />);
    fireEvent.click(container.querySelector("[data-browser-blank-hint]")!);
    expect(container.querySelector("[data-browser-blank-hint]")).toBeNull();
    rerender(<BrowserPanel url="https://b.com/" onNavigate={onNavigate} />);
    expect(container.querySelector("[data-browser-blank-hint]")).not.toBeNull();
  });

  // 常驻横幅曾经每开一页都在说同一句话（用户点名要去掉）。
  it("没有常驻横幅：工具条下只有网页区域，说明可以缩成胶囊", () => {
    const { container } = render(<BrowserPanel url="https://a.com/" onNavigate={() => {}} />);
    fireEvent.click(container.querySelector("[data-browser-blank-hint]")!);
    expect(screen.queryByText(/禁止被嵌入/)).toBeNull();
    expect(screen.queryByText("还没有地址")).toBeNull();
    // 工具条下面也没有第二条横栏：面板里只有工具条 + 网页区域两块。
    expect(screen.getByLabelText("地址栏").closest("div")!.parentElement!.children).toHaveLength(2);
  });

  it("没有地址时给一句可做的事，不摆 iframe", () => {
    const { container } = render(<BrowserPanel url="" onNavigate={() => {}} />);
    expect(iframe(container)).toBeNull();
    expect(screen.getByText("在地址栏输入网址")).toBeInTheDocument();
  });

  // sandbox 的取舍：**必须**带 `allow-same-origin`，否则文档是不透明源、
  // localStorage 一访问就 SecurityError（实测 Chromium 159），Next.js 那类应用
  // 整页崩成「Application error: a client-side exception has occurred」。
  // 代价（同源 + allow-scripts 可摘掉自己的 sandbox）由「本应用地址不许进 iframe」
  // 这条挡着，见 lib/browserUrl 的 canFrameUrl。
  it("iframe 用沙箱，但必须放行 allow-same-origin", () => {
    const { container } = render(<BrowserPanel url="https://a.com/" onNavigate={() => {}} />);
    const sandbox = iframe(container)!.getAttribute("sandbox") ?? "";
    expect(sandbox).toContain("allow-scripts");
    expect(sandbox).toContain("allow-same-origin");
  });

  // 同源地址不许进 iframe：页面里的脚本能摘掉自己的 sandbox 去读本应用的令牌。
  it("本应用自身的地址不交给 iframe", () => {
    const onNavigate = vi.fn();
    render(<BrowserPanel url="" onNavigate={onNavigate} />);
    const input = screen.getByLabelText("地址栏") as HTMLInputElement;
    fireEvent.change(input, { target: { value: `${window.location.origin}/app/ClaudeCode/` } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onNavigate).not.toHaveBeenCalled();
  });
});
