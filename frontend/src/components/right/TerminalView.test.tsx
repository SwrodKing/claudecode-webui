import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

// jsdom 没有 ResizeObserver（组件用它跟着容器尺寸重排终端）。
class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", StubResizeObserver);

// xterm 在 jsdom 里建不起来（canvas 尺寸测量、DOM 层都要真浏览器），这里只验证
// 外壳与底栏的布局契约，终端实例本身用空壳顶掉。
const terminals: Array<Record<string, unknown>> = [];
const connections: Array<{
  sendInput: ReturnType<typeof vi.fn>;
  takeover: ReturnType<typeof vi.fn>;
  handlers: {
    onOutput: (data: string) => void;
    onStatus: (detail: Record<string, unknown>) => void;
    onReset?: () => void;
  };
  options: Record<string, unknown>;
}> = [];
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    // 与真 xterm 一样把传入的 options 收下：主题断言要读它（`options.theme`）。
    options: Record<string, unknown>;
    buffer = { active: { type: "normal" } };
    modes = { applicationCursorKeysMode: false };
    scrollLines = vi.fn();
    input = vi.fn();
    clear = vi.fn();
    paste = vi.fn();
    loadAddon = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    /** 与真 xterm 一样暴露 unicode 版本（unicode11 addon 靠 proposed API 设它）。 */
    unicode = { activeVersion: "6" };
    /** 组件订阅的输入回调：测试用它模拟「软键盘敲了一个字符」。 */
    dataHandler: ((data: string) => void) | null = null;
    constructor(options: Record<string, unknown> = {}) {
      this.options = options;
      terminals.push(this as unknown as Record<string, unknown>);
    }
    open(host?: HTMLElement) {
      // 真 xterm 在这里建出隐藏的 `.xterm-helper-textarea`（输入法组合事件挂在它上面）。
      const textarea = document.createElement("textarea");
      textarea.className = "xterm-helper-textarea";
      host?.appendChild(textarea);
    }
    focus = vi.fn();
    reset = vi.fn();
    resize = vi.fn();
    write() {}
    dispose() {}
    onData(cb: (data: string) => void) {
      this.dataHandler = cb;
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class { activate() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("../../transport/terminal", () => ({
  TerminalConnection: class {
    sendInput = vi.fn();
    takeover = vi.fn();
    resize = vi.fn();
    getTerminalId = vi.fn(() => "t-mock");
    handlers;
    options;
    constructor(
      _cwd: string,
      _cols: number,
      _rows: number,
      _token: string,
      handlers: {
        onOutput: (data: string) => void;
        onStatus: (detail: Record<string, unknown>) => void;
        onReset?: () => void;
      },
      options: Record<string, unknown> = {},
    ) {
      this.handlers = handlers;
      this.options = options;
      connections.push(this as unknown as (typeof connections)[number]);
    }
    connect() {}
    close() {}
  },
  deleteTerminal: vi.fn(async () => {}),
  handBackTerminal: vi.fn(async () => "returned"),
  updateTerminalConversation: vi.fn(async () => {}),
}));

import TerminalView from "./TerminalView";
import { handBackTerminal } from "../../transport/terminal";
import { useAppStore } from "../../store/useAppStore";

const realMatchMedia = window.matchMedia;

/** 把「这是触屏设备」那条判据翻成真（组件读 `matchMedia` 的窄视口那一支）。 */
function stubMedia(matches: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => true,
  })) as unknown as Window["matchMedia"];
}

afterEach(() => {
  window.matchMedia = realMatchMedia;
});

describe("TerminalView 底栏", () => {
  it("新终端把标签名作为 title 传给连接，供关闭标签后的终端会话菜单识别", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active title="bash 2" />);
    expect(connections.at(-1)?.options.title).toBe("bash 2");
  });

  it("移动端底栏留出底部安全区，桌面端回落成普通内边距", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);

    // 底栏是屏幕最下面那一行：不留安全区，iPhone 的 Home Indicator 会盖在
    // 「已连接 / shell / 目录」这行字上（截图复现过）。
    const bar = screen.getByText("连接中…").closest("div.shrink-0")!;
    expect(bar.className).toContain("pb-[calc(var(--ccweb-safe-bottom)+4px)]");
    expect(bar.className).toContain("md:pb-1");
  });
});

describe("TerminalView 主题", () => {
  it("滚动条滑块用全站那组灰，不落到 xterm 的「前景色 20%」兜底", () => {
    // 不设这三项时 xterm 用 `foreground` 的 20% 透明兜底，与旁边面板的
    // `--c-scroll` 对不上（浅色下几乎看不见，深色下偏白）。宽度与靠右在
    // styles.css 里（`.ccweb-term .xterm-scrollable-element > .scrollbar…`）。
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = terminals.at(-1)! as unknown as { options: Record<string, unknown> };
    const theme = term.options.theme as Record<string, string>;
    expect(theme.scrollbarSliderBackground).toBe("#d6d6da");
    expect(theme.scrollbarSliderHoverBackground).toBe("#b9b9bf");
    expect(theme.scrollbarSliderActiveBackground).toBe("#b9b9bf");
  });
});

describe("TerminalView 触摸滚动", () => {
  it("单指纵向拖动会滚到终端上，卸载后不再接管", () => {
    const { container, unmount } = render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = terminals.at(-1)! as unknown as { scrollLines: ReturnType<typeof vi.fn> };
    // 宿主是那个 `.ccweb-term`（xterm 的根元素由 `open()` 塞进去，jsdom 里没有）。
    const host = container.querySelector(".ccweb-term")!;

    const touch = (type: string, ys: number[]) => {
      const event = new Event(type, { cancelable: true });
      Object.defineProperty(event, "touches", { value: ys.map((clientY) => ({ clientY })) });
      host.dispatchEvent(event);
    };
    // 量不到 `.xterm-rows`，按 18px 的兜底格高折行。
    touch("touchstart", [200]);
    touch("touchmove", [200 - 36]);
    expect(term.scrollLines).toHaveBeenCalledWith(2);

    unmount();
    term.scrollLines.mockClear();
    touch("touchstart", [200]);
    touch("touchmove", [200 - 36]);
    expect(term.scrollLines).not.toHaveBeenCalled();
  });
});

describe("TerminalView 触屏辅助键栏", () => {
  it("桌面（非触屏）不摆键栏，底栏仍是屏幕最下面那一行", () => {
    stubMedia(false);
    const { container } = render(<TerminalView cwd="/vol1/1000/demo" active />);
    expect(container.querySelector("[data-terminal-keybar]")).toBeNull();
    expect(screen.getByText("连接中…").closest("div.shrink-0")!.className).toContain(
      "pb-[calc(var(--ccweb-safe-bottom)+4px)]",
    );
  });

  it("触屏上键栏在底栏下面（拇指够得着的位置），安全区随之交给键栏", () => {
    stubMedia(true);
    const { container } = render(<TerminalView cwd="/vol1/1000/demo" active />);

    const status = screen.getByText("连接中…").closest("div.shrink-0")!;
    const keybar = container.querySelector("[data-terminal-keybar]")!;
    expect(keybar).toBeTruthy();
    // 顺序：终端 → 底栏 → 键栏。两条安全区叠在一起会多一条白缝，所以底栏退回普通内边距。
    expect(status.nextElementSibling).toBe(keybar);
    expect(status.className).not.toContain("ccweb-safe-bottom");
    expect(keybar.className).toContain("pb-[calc(var(--ccweb-safe-bottom)+6px)]");
  });

  it("键栏按键走 term.input（与终端自己的输入同一条路）", () => {
    stubMedia(true);
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = terminals.at(-1)! as unknown as { input: ReturnType<typeof vi.fn> };

    fireEvent.pointerDown(screen.getByRole("button", { name: "ESC" }), { pointerType: "touch", button: 0 });
    expect(term.input).toHaveBeenCalledWith("\x1b");
  });

  it("Ctrl 是一次性修饰键：随后的软键盘字符被折成控制符，然后自动复位", () => {
    stubMedia(true);
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = terminals.at(-1)! as unknown as { dataHandler: (data: string) => void };
    const connection = connections.at(-1)!;

    fireEvent.pointerDown(screen.getByRole("button", { name: "Ctrl" }), { pointerType: "touch", button: 0 });
    expect(screen.getByRole("button", { name: "Ctrl" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Ctrl" }));
    // pointerdown 已经切过一次，同一次手势里迟到的兼容 click 不能再切回去。
    expect(screen.getByRole("button", { name: "Ctrl" }).getAttribute("aria-pressed")).toBe("true");

    // xterm 的 onData 回调在真实浏览器里由 DOM 事件触发，React 会收尾这批更新；
    // 测试里直接调用要自己包 act。
    act(() => term.dataHandler("c"));
    expect(connection.sendInput).toHaveBeenLastCalledWith("\x03");
    expect(screen.getByRole("button", { name: "Ctrl" }).getAttribute("aria-pressed")).toBe("false");

    // 复位之后再敲就回到原样（软键盘没有 Shift 之类的残留影响）。
    act(() => term.dataHandler("c"));
    expect(connection.sendInput).toHaveBeenLastCalledWith("c");
  });

  it("Alt 走 ESC 前缀", () => {
    stubMedia(true);
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = terminals.at(-1)! as unknown as { dataHandler: (data: string) => void };
    const connection = connections.at(-1)!;

    fireEvent.pointerDown(screen.getByRole("button", { name: "Alt" }), { pointerType: "touch", button: 0 });
    act(() => term.dataHandler("b"));
    expect(connection.sendInput).toHaveBeenLastCalledWith("\x1bb");
  });
});

describe("TerminalView 底栏操作", () => {
  afterEach(() => {
    // jsdom 里 `navigator.clipboard` 本来就不存在：用完把替身删掉，别漏给下一个用例。
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  });

  const lastTerm = () =>
    terminals.at(-1)! as unknown as {
      clear: ReturnType<typeof vi.fn>;
      paste: ReturnType<typeof vi.fn>;
      input: ReturnType<typeof vi.fn>;
      focus: ReturnType<typeof vi.fn>;
    };

  const stubClipboard = (readText: () => Promise<string>) => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
  };

  it("底栏不再摆状态灯与目录，只剩状态文案和三颗操作按钮", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const bar = screen.getByText("连接中…").closest("div.shrink-0")!;

    // 状态灯（那颗圆点）与路径（cwd 末段 `demo`）都拿掉了——这一行只回答
    // 「连没连上 / 是什么 shell」，再加两样东西只会把按钮挤小。
    expect(bar.querySelector(".rounded-full")).toBeNull();
    expect(bar.textContent).not.toContain("demo");
    expect([...bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "清屏",
      "粘贴",
      "重启终端",
    ]);
  });

  it("清屏只清终端画面，不往 PTY 发字节", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = lastTerm();
    fireEvent.click(screen.getByRole("button", { name: "清屏" }));
    expect(term.clear).toHaveBeenCalledTimes(1);
    // 发 `Ctrl+L` 是另一件事：要在 vim / tmux 里才「有用」，还会把字节写进当前行。
    expect(term.input).not.toHaveBeenCalled();
    expect(term.focus).toHaveBeenCalled();
  });

  it("粘贴走 term.paste（换行归一 + bracketed paste，与桌面端 Cmd+V 同一条路）", async () => {
    stubClipboard(async () => "echo 你好\necho bye");
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = lastTerm();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "粘贴" }));
    });
    // 不自己拼字符串再 sendInput：那样多行会被糊成一行、或者被 shell 逐行执行。
    expect(term.paste).toHaveBeenCalledWith("echo 你好\necho bye");
  });

  it("读不到剪贴板时说出口，并把焦点还给终端（系统键盘的粘贴要用它）", async () => {
    stubClipboard(async () => {
      throw new Error("denied");
    });
    const showToast = vi.fn();
    useAppStore.setState({ showToast });
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = lastTerm();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "粘贴" }));
    });
    expect(term.paste).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(term.focus).toHaveBeenCalled();
  });

  it("剪贴板是空的就不算失败：不粘贴、也不弹提示", async () => {
    stubClipboard(async () => "");
    const showToast = vi.fn();
    useAppStore.setState({ showToast });
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = lastTerm();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "粘贴" }));
    });
    expect(term.paste).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe("TerminalView 中文输入", () => {
  const lastTerm = () =>
    terminals.at(-1)! as unknown as {
      options: Record<string, unknown>;
      unicode: { activeVersion: string };
      loadAddon: ReturnType<typeof vi.fn>;
      dataHandler: ((data: string) => void) | null;
    };

  it("加载 Unicode 11 宽度表（`term.unicode` 是 proposed API，必须开 allowProposedApi）", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const term = lastTerm();
    // 不开这个开关，`loadAddon(Unicode11Addon)` 会直接抛
    // `You must set the allowProposedApi option to true`（实测）。
    expect(term.options.allowProposedApi).toBe(true);
    expect(term.loadAddon).toHaveBeenCalled();
    expect(term.unicode.activeVersion).toBe("11");
  });

  it("xterm 把自己的组合提交丢了（textarea 已被输入法清空）时，补发到 PTY", () => {
    vi.useFakeTimers();
    const { container } = render(<TerminalView cwd="/vol1/1000/demo" active />);
    const textarea = container.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    const connection = connections.at(-1)!;

    act(() => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart"));
      textarea.dispatchEvent(new CompositionEvent("compositionupdate", { data: "ni" }));
      textarea.dispatchEvent(new CompositionEvent("compositionupdate", { data: "你" }));
      textarea.dispatchEvent(new CompositionEvent("compositionend", { data: "你" }));
    });
    // 等过补发窗口（xterm 自己的投递是 setTimeout(0)）。
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(connection.sendInput).toHaveBeenLastCalledWith("你", true);
    vi.useRealTimers();
  });

  it("xterm 已经发出时不重复补发（中文变「你你」是另一种更烦人的 bug）", () => {
    vi.useFakeTimers();
    const { container } = render(<TerminalView cwd="/vol1/1000/demo" active />);
    const textarea = container.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    const connection = connections.at(-1)!;
    const term = lastTerm();

    act(() => {
      textarea.dispatchEvent(new CompositionEvent("compositionstart"));
      textarea.dispatchEvent(new CompositionEvent("compositionend", { data: "你" }));
      // xterm 正常投递（走 onData）
      term.dataHandler?.("你");
    });
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(connection.sendInput).toHaveBeenCalledTimes(1);
    expect(connection.sendInput).toHaveBeenLastCalledWith("你", true);
    vi.useRealTimers();
  });
});

describe("TerminalView 持久连接状态", () => {
  it("只读连接显示接管输入横幅，点击后请求接管", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const connection = connections.at(-1)!;
    act(() => connection.handlers.onStatus({ phase: "open", writable: false }));
    expect(screen.getByText("此终端正由其他页面控制")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "接管输入" }));
    expect(connection.takeover).toHaveBeenCalledTimes(1);
  });

  it("收到服务端快照时重置本地 xterm 画面", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const connection = connections.at(-1)!;
    const term = terminals.at(-1)! as unknown as { reset: ReturnType<typeof vi.fn> };
    act(() => connection.handlers.onReset?.());
    expect(term.reset).toHaveBeenCalledTimes(1);
  });

  it("终端已不存在时给出新建入口，而不是只报连接断开", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const connection = connections.at(-1)!;
    act(() => connection.handlers.onStatus({ phase: "missing", message: "此终端已不存在" }));
    expect(screen.getAllByText("终端已不存在").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "新建终端" })).toBeInTheDocument();
  });
});

describe("TerminalView Agent 终端", () => {
  it("Agent 控制时显示 Agent 与沙箱徽标；用户接管后出现交还按钮", async () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const connection = connections.at(-1)!;
    act(() =>
      connection.handlers.onStatus({
        phase: "open",
        writable: true,
        origin: "agent",
        control: "agent",
        sandboxMode: "workspace-write",
        agentReleased: false,
      }),
    );
    expect(screen.getByText("Agent")).toBeInTheDocument();
    expect(screen.getByText("沙箱")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "交还给 Agent" })).toBeNull();

    act(() =>
      connection.handlers.onStatus({
        phase: "open",
        writable: true,
        origin: "agent",
        control: "user",
        sandboxMode: "workspace-write",
        agentReleased: false,
      }),
    );
    expect(screen.queryByText("Agent")).toBeNull();
    const button = screen.getByRole("button", { name: "交还给 Agent" });
    vi.mocked(handBackTerminal).mockClear();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(handBackTerminal).toHaveBeenCalledWith("t-mock", false);
  });

  it("Agent 释放后的终端不再显示交还按钮", () => {
    render(<TerminalView cwd="/vol1/1000/demo" active />);
    const connection = connections.at(-1)!;
    act(() =>
      connection.handlers.onStatus({
        phase: "open",
        writable: true,
        origin: "agent",
        control: "user",
        sandboxMode: "",
        agentReleased: true,
      }),
    );
    expect(screen.queryByRole("button", { name: "交还给 Agent" })).toBeNull();
  });
});
