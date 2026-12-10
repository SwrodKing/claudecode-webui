import { describe, expect, it, vi } from "vitest";
import { attachTerminalTouchScroll, TOUCH_SLOP_PX, type TouchScrollTerminal } from "./terminalTouch";

type FakeTerminal = TouchScrollTerminal & {
  scrollLines: ReturnType<typeof vi.fn>;
  input: ReturnType<typeof vi.fn>;
  setAlternate: (value: boolean) => void;
  setApplicationCursorKeys: (value: boolean) => void;
};

function makeTerm(): FakeTerminal {
  let alternate = false;
  let cursorKeys = false;
  const term = {
    rows: 24,
    element: undefined as HTMLElement | undefined,
    scrollLines: vi.fn(),
    input: vi.fn(),
    setAlternate: (value: boolean) => {
      alternate = value;
    },
    setApplicationCursorKeys: (value: boolean) => {
      cursorKeys = value;
    },
  };
  Object.defineProperty(term, "buffer", {
    get: () => ({ active: { type: alternate ? "alternate" : "normal" } }),
  });
  Object.defineProperty(term, "modes", {
    get: () => ({ applicationCursorKeysMode: cursorKeys }),
  });
  return term as unknown as FakeTerminal;
}

/** jsdom 没有 TouchEvent 构造器：造一个带 `touches` 的普通 Event。 */
function touch(type: string, ys: number[]): Event {
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, "touches", { value: ys.map((clientY) => ({ clientY })) });
  return event;
}

function setup(term: FakeTerminal) {
  const host = document.createElement("div");
  const detach = attachTerminalTouchScroll(host, term);
  return { host, detach };
}

// jsdom 里 `.xterm-rows` 量不到高度，模块回落到 18px 的兜底格高。
const CELL = 18;

describe("终端触摸滚动", () => {
  it("手指上移 = 向下滚，按格高折成行数", () => {
    const term = makeTerm();
    const { host } = setup(term);

    host.dispatchEvent(touch("touchstart", [200]));
    host.dispatchEvent(touch("touchmove", [200 - CELL * 3]));

    expect(term.scrollLines).toHaveBeenCalledTimes(1);
    expect(term.scrollLines).toHaveBeenCalledWith(3);
  });

  it("手指下移 = 向上滚", () => {
    const term = makeTerm();
    const { host } = setup(term);

    host.dispatchEvent(touch("touchstart", [100]));
    host.dispatchEvent(touch("touchmove", [100 + CELL * 2]));

    expect(term.scrollLines).toHaveBeenCalledWith(-2);
  });

  it("slop 之内不动：点终端仍然是一次点击（要能聚焦、唤出输入法）", () => {
    const term = makeTerm();
    const { host } = setup(term);

    host.dispatchEvent(touch("touchstart", [100]));
    host.dispatchEvent(touch("touchmove", [100 - (TOUCH_SLOP_PX - 1)]));
    host.dispatchEvent(touch("touchend", []));

    expect(term.scrollLines).not.toHaveBeenCalled();
  });

  it("不足一格的位移累计着，不会被丢掉", () => {
    const term = makeTerm();
    const { host } = setup(term);

    // 先走 8px 越过 slop（这一段要算进 carry），再分四次每次 6px：
    // 8 + 6 × 4 = 32px → 1 行（18px），余 14px 留在下一段。
    host.dispatchEvent(touch("touchstart", [200]));
    host.dispatchEvent(touch("touchmove", [192]));
    for (const y of [186, 180, 174, 168]) host.dispatchEvent(touch("touchmove", [y]));

    expect(term.scrollLines).toHaveBeenCalledTimes(1);
    expect(term.scrollLines).toHaveBeenCalledWith(1);

    // 余下的 14px 再走 4px 就够第二行：证明余量确实留着。
    host.dispatchEvent(touch("touchmove", [164]));
    expect(term.scrollLines).toHaveBeenLastCalledWith(1);
    expect(term.scrollLines).toHaveBeenCalledTimes(2);
  });

  it("多指（捏合缩放）整段手势都不接管", () => {
    const term = makeTerm();
    const { host } = setup(term);

    host.dispatchEvent(touch("touchstart", [200, 300]));
    host.dispatchEvent(touch("touchmove", [100, 200]));

    expect(term.scrollLines).not.toHaveBeenCalled();
  });

  it("真的滚动时 preventDefault，挡住页面回弹 / 下拉刷新", () => {
    const term = makeTerm();
    const { host } = setup(term);

    host.dispatchEvent(touch("touchstart", [200]));
    const move = touch("touchmove", [200 - CELL]);
    host.dispatchEvent(move);

    expect(move.defaultPrevented).toBe(true);
  });

  it("备用屏（vim / tmux）发方向键，不滚 scrollback", () => {
    const term = makeTerm();
    term.setAlternate(true);
    const { host } = setup(term);

    host.dispatchEvent(touch("touchstart", [200]));
    host.dispatchEvent(touch("touchmove", [200 - CELL * 2]));
    // 第二个参数 `false` 是关键：置真会被 xterm 当读者在打字，视口被拽回底部。
    expect(term.input).toHaveBeenCalledTimes(2);
    expect(term.input).toHaveBeenNthCalledWith(1, "\x1b[B", false);
    expect(term.scrollLines).not.toHaveBeenCalled();

    host.dispatchEvent(touch("touchmove", [200]));
    expect(term.input).toHaveBeenLastCalledWith("\x1b[A", false);
  });

  it("备用屏 + 应用光标键模式发 SS3 方向键（vim / tmux）", () => {
    const term = makeTerm();
    term.setAlternate(true);
    term.setApplicationCursorKeys(true);
    const { host } = setup(term);

    host.dispatchEvent(touch("touchstart", [200]));
    host.dispatchEvent(touch("touchmove", [200 - CELL]));
    expect(term.input).toHaveBeenCalledWith("\x1bOB", false);

    host.dispatchEvent(touch("touchmove", [200]));
    expect(term.input).toHaveBeenLastCalledWith("\x1bOA", false);
  });

  it("普通缓冲区行数不满一屏时仍然滚 scrollback（不发方向键）", () => {
    // 这条是防回归：`buffer.hasScrollback` 在「行数还没超过一屏」时也是 false，
    // 照抄那条判据会在 shell 提示符上把上箭头（历史）打进去。
    const term = makeTerm();
    const { host } = setup(term);

    host.dispatchEvent(touch("touchstart", [200]));
    host.dispatchEvent(touch("touchmove", [200 - CELL]));

    expect(term.scrollLines).toHaveBeenCalledWith(1);
    expect(term.input).not.toHaveBeenCalled();
  });

  it("按在滚动条上不接管：xterm 自己的滑块拖拽在处理（两边抢会一拖一跳）", () => {
    const term = makeTerm();
    const { host } = setup(term);
    // xterm 6 的滑块是 `.xterm-scrollable-element > .scrollbar.vertical > .slider`，
    // 它自己有 pointerdown → GlobalPointerMoveMonitor 的拖拽逻辑。
    const scrollable = document.createElement("div");
    scrollable.className = "xterm-scrollable-element";
    const bar = document.createElement("div");
    bar.className = "scrollbar vertical";
    const slider = document.createElement("div");
    slider.className = "slider";
    bar.appendChild(slider);
    scrollable.appendChild(bar);
    host.appendChild(scrollable);

    const down = new Event("touchstart", { cancelable: true });
    Object.defineProperty(down, "touches", { value: [{ clientY: 200 }] });
    slider.dispatchEvent(down);
    const move = new Event("touchmove", { cancelable: true });
    Object.defineProperty(move, "touches", { value: [{ clientY: 100 }] });
    slider.dispatchEvent(move);

    expect(term.scrollLines).not.toHaveBeenCalled();
    expect(term.input).not.toHaveBeenCalled();
  });

  it("卸载之后不再响应", () => {
    const term = makeTerm();
    const { host, detach } = setup(term);
    detach();

    host.dispatchEvent(touch("touchstart", [200]));
    host.dispatchEvent(touch("touchmove", [100]));

    expect(term.scrollLines).not.toHaveBeenCalled();
  });
});
