import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MessageList } from "./MessageList";
import type { Item } from "../../lib/model";
import {
  resetCollapseTimingCache,
  resetFoldedRepliesCache,
  resetProcessViewCache,
  setCollapseTiming,
  setFoldedReplies,
  setProcessView,
} from "../../lib/viewMode";
import { useAppStore } from "../../store/useAppStore";

/**
 * 展开折叠块（思考过程 / 工具卡片）后要能继续贴底跟随。
 *
 * 跟随由 ResizeObserver 驱动：真浏览器里展开会让内容变高，这里用桩手动触发一次回调
 * 模拟「内容变高」，再断言滚动位置。规则只有一条——贴着底就跟、往上划过就不跟。
 */
let roCallbacks: ResizeObserverCallback[] = [];

function stubResizeObserver() {
  roCallbacks = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

function raf() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

/** 让所有观察器都报一次「尺寸变了」，并等跟随逻辑所在的 rAF 跑完。 */
async function fireResize() {
  for (const cb of roCallbacks) cb([], {} as ResizeObserver);
  await raf();
}

/** 内容变高：scrollHeight 跟着变大。 */
function grow(el: HTMLElement, scrollHeight: number) {
  Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
}

/** 挂载并放掉「初次贴底」那个 rAF，再按用户操作摆位置。 */
async function mountAndSettle(items: Item[]) {
  render(<MessageList items={items} />);
  const el = screen.getByTestId("message-scroller");
  Object.defineProperty(el, "scrollHeight", { value: 1000, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: 500, configurable: true });
  Object.defineProperty(el, "scrollTop", { value: 0, writable: true, configurable: true });
  await raf();
  return el;
}

beforeEach(() => {
  // 会话在跑，过程组才不会在挂载时按「已完成」收起。
  useAppStore.setState({ activeId: "s1", states: { s1: "busy" } });
  resetProcessViewCache();
  setProcessView("standard");
  resetCollapseTimingCache();
  setCollapseTiming("onComplete");
  resetFoldedRepliesCache();
  setFoldedReplies("all");
  stubResizeObserver();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const thinking: Item = {
  id: "th1",
  seq: 0,
  ts: 0,
  kind: "thinking",
  text: "先看看这份文件\n第二段",
};
const bash: Item = {
  id: "t2",
  seq: 1,
  ts: 0,
  kind: "tool",
  toolUseId: "tu2",
  name: "Bash",
  input: { command: "ls -la" },
  result: "a\nb\nc",
};
const answer: Item = { id: "a1", seq: 2, ts: 0, kind: "assistant", text: "答案", streaming: false };

describe("MessageList 展开后贴底跟随", () => {
  it("贴着底时，展开思考过程后继续跟到底部", async () => {
    const el = await mountAndSettle([thinking, answer]);
    // 初次跟随已经落到底：scrollTop = scrollHeight - clientHeight。
    el.scrollTop = 500;

    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    grow(el, 1400);
    await fireResize();

    expect(el.scrollTop).toBe(1400);
  });

  it("手动往上滑过就不再自动跟随（没有额外状态，只看方向）", async () => {
    const el = await mountAndSettle([thinking, answer]);
    // 先到底，再往上滚一次：贴底状态只认「往上滚」这个方向。
    el.scrollTop = 500;
    fireEvent.scroll(el);
    el.scrollTop = 200;
    fireEvent.scroll(el);

    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    grow(el, 1400);
    await fireResize();

    expect(el.scrollTop).toBe(200);
  });

  it("滚回底部后恢复自动跟随", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    el.scrollTop = 200;
    fireEvent.scroll(el);
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(200);

    // 往下滚回底部：scrollHeight - scrollTop - clientHeight = 0。
    el.scrollTop = 900;
    fireEvent.scroll(el);
    grow(el, 1600);
    await fireResize();

    expect(el.scrollTop).toBe(1600);
  });

  it("展开工具卡片同样跟随", async () => {
    const el = await mountAndSettle([bash, answer]);
    el.scrollTop = 500;

    fireEvent.click(screen.getByRole("button", { name: /运行命令|执行了命令/ }));
    grow(el, 1200);
    await fireResize();

    expect(el.scrollTop).toBe(1200);
  });

  // 回归（真实的「滚着滚着不跟了」）：跟随把 scrollTop 推到底之后，内容往往在
  // 下一个 scroll 事件被处理前又长高了一截。此时距底已经 > 100px，但用户并没有
  // 往上滚——按「距底多远」判会把跟随悄悄关掉。
  it("内容长高造成的距底变大不算「用户离开底部」", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;

    // 跟随把位置推到底（1400 - 500 = 900）。
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(1400);

    // 又长高了一大截，而 scrollTop 还停在旧位置：浏览器补发一次 scroll 事件。
    grow(el, 2000);
    fireEvent.scroll(el);

    // 仍然跟随：再长高时继续跟到底，不需要用户点按钮。
    grow(el, 2400);
    await fireResize();
    expect(el.scrollTop).toBe(2400);
  });
});

// 滚动区的高度不是固定的：输入区上方的审批卡片、任务清单、「少女祈祷中」计时行
// 出现/消失都会挤占它。高度一变，scrollTop 停在原处就不再是最底部（内容没动、视口
// 变矮了），于是「回到底部」按钮自己冒出来、还带个「有新内容」的圆点。
describe("MessageList 容器尺寸变化后贴底", () => {
  /** 视口变高/变矮（内容不变）。jsdom 不会替我们 clamp scrollTop，这里要自己按几何摆。 */
  function resizeViewport(el: HTMLElement, clientHeight: number) {
    Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
  }

  it("贴底时容器变矮（审批卡片/计时行挤进来）会重新贴到底", async () => {
    const el = await mountAndSettle([thinking, answer]);
    grow(el, 1000);
    // 内容 1000、视口 500：贴底是 scrollTop = 500。
    el.scrollTop = 500;
    fireEvent.scroll(el);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();

    // 视口矮成 300（卡片挤进来 200px）：新的底部是 700，停在 500 就不再贴底。
    resizeViewport(el, 300);
    await fireResize();

    expect(el.scrollTop).toBe(1000);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
  });

  // 卡片消失、容器变高时同理：贴底状态下视口长高了，位置也要跟到新的底部。
  it("贴底时容器变高（卡片消失）同样跟到底", async () => {
    const el = await mountAndSettle([thinking, answer]);
    grow(el, 1000);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    resizeViewport(el, 800);
    await fireResize();

    // 代码写的是 scrollTop = scrollHeight（内容 1000）；真浏览器会自己夹到
    // 1000-800=200。jsdom 不 clamp，所以这里只断言「往新的底部去了」。
    expect(el.scrollTop).toBeGreaterThanOrEqual(200);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
  });

  // 反过来：用户已经往上翻过，容器尺寸变化不该把他拽回底部。
  it("用户往上翻过就不动：尺寸变化不抢滚动位置", async () => {
    const el = await mountAndSettle([thinking, answer]);
    grow(el, 1000);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    el.scrollTop = 200;
    fireEvent.scroll(el);

    resizeViewport(el, 300);
    await fireResize();

    expect(el.scrollTop).toBe(200);
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });
});

// 别的设备/标签发的消息（后端 `prompt.echo` 补进来的）不是「我刚发的」：
// 往上翻着读历史时被拽回底部，正是注释里说「仍然遵守往上翻就停下」要避免的。
describe("MessageList 别人发的消息不抢滚动位置", () => {
  async function mountScrolled(items: Item[]) {
    const { rerender } = render(<MessageList items={items} resetKey="k" />);
    const el = screen.getByTestId("message-scroller");
    Object.defineProperty(el, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(el, "scrollTop", { value: 1500, writable: true, configurable: true });
    await raf();
    // 往上翻着读历史。
    el.scrollTop = 100;
    fireEvent.scroll(el);
    return { el, rerender };
  }

  it("往上翻着读历史时来了 echo：位置不动", async () => {
    const { el, rerender } = await mountScrolled([thinking, answer]);
    const echo: Item = { id: "u-echo", seq: 3, ts: 0, kind: "user", text: "别人的消息", echoed: true };
    rerender(<MessageList items={[thinking, answer, echo]} resetKey="k" />);
    expect(el.scrollTop).toBe(100);
  });

  it("自己发的仍然强制回到底部", async () => {
    const { el, rerender } = await mountScrolled([thinking, answer]);
    const mine: Item = { id: "u-mine", seq: 3, ts: 0, kind: "user", text: "我刚发的" };
    rerender(<MessageList items={[thinking, answer, mine]} resetKey="k" />);
    expect(el.scrollTop).toBe(2000);
  });
});

// 右侧栏轨迹点某一步 = 「我要看这一条」。从那一刻起不该再贴底跟随，否则下一帧流式
// 内容长高（或任何一次尺寸变化）会立刻把视口拽回底部——用户看到的是「跳过去闪一下
// 又弹回最新」，那颗点击等于白点。
describe("轨迹跳转后的跟随", () => {
  const firstUser: Item = { id: "u0", seq: 0, ts: 0, kind: "user", text: "跑一下" };
  const firstAnswer: Item = { id: "a0", seq: 1, ts: 0, kind: "assistant", text: "好了", streaming: false };
  const secondUser: Item = { id: "u1", seq: 2, ts: 0, kind: "user", text: "再来" };
  const secondAnswer: Item = { id: "a1", seq: 3, ts: 0, kind: "assistant", text: "又好了", streaming: false };

  it("跳到中间某条之后，内容继续长高也不会把视口拽回底部", async () => {
    render(
      <MessageList items={[firstUser, firstAnswer, secondUser, secondAnswer]} resetKey="jump-follow" />,
    );
    const el = screen.getByTestId("message-scroller");
    Object.defineProperty(el, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 500, configurable: true });
    // jsdom 不会像浏览器那样把 scrollTop 夹到 scrollHeight - clientHeight：
    // 自己补上，否则「钉到底部」写进去的 2000 会让后面的落点算错。
    let top = 0;
    Object.defineProperty(el, "scrollTop", {
      get: () => top,
      set: (v: number) => {
        top = Math.max(0, Math.min(v, 2000 - 500));
      },
      configurable: true,
    });
    await raf();
    el.scrollTop = 1500;
    fireEvent.scroll(el);

    // jsdom 没有真实几何：把目标摆在视口上方 400px（1500 - 400 - 8 = 1092）。
    const target = el.querySelector<HTMLElement>('[data-item-id="a0"]');
    expect(target).not.toBeNull();
    vi.spyOn(target!, "getBoundingClientRect").mockReturnValue({ top: -400 } as DOMRect);
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ top: 0 } as DOMRect);

    useAppStore.setState({ scrollRequest: null });
    act(() => useAppStore.getState().requestScrollToItem("a0"));
    await raf();
    expect(el.scrollTop).toBe(1092);

    // 内容继续长高：跟随不能把它拽回底部（2400）。
    grow(el, 2400);
    await fireResize();
    expect(el.scrollTop).toBe(1092);
  });
});

// 手机上长按选文本 / 按住屏幕读一段话时内容还在流式增长：跟随会在手指底下继续推，
// 选中直接跑掉。按住期间只暂停，松手没动过就恢复（轻点一下不该让会话从此不跟随）。
describe("按住屏幕期间暂停跟随", () => {
  it("按住时不推内容，松手后贴回底部", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    fireEvent.pointerDown(el, { clientY: 100 });
    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(500);

    fireEvent.pointerUp(el, { clientY: 100 });
    expect(el.scrollTop).toBe(1400);
  });

  it("按住后拖动过（读者在滚）就不恢复跟随", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    fireEvent.pointerDown(el, { clientY: 300 });
    fireEvent.pointerMove(el, { clientY: 240 });
    el.scrollTop = 200;
    fireEvent.scroll(el);
    fireEvent.pointerUp(el, { clientY: 240 });

    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(200);
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });

  it("滚轮往上滚立刻解除跟随（不必等 scroll 事件）", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();

    fireEvent.wheel(el, { deltaY: -40 });
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });
  /**
   * **判据是「这个元素纵向真的能滚」**，不是「它是不是 `pre`」。
   *
   * 以前一律按选择器（`pre, .dsh-scroll, .code-scroll`）当作嵌套滚动区直接 `return`。
   * 可代码块的纵轴现在是**放行**的（滚轮沿滚动链交给对话区），滚轮落在上面时滚动
   * 的就是会话本身——还按嵌套处理的话，跟随意图不会解除，流式内容立刻把人拽回底部。
   * 反过来，真的能纵向滚的嵌套区（限高代码块、输出块）滚的才是它自己。
   */
  it("能纵向滚的嵌套区里的滚轮不动跟随", async () => {
    const el = await mountAndSettle([bash, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    // 工具卡片里的输出块：限高、纵向自己滚，读者并没有离开会话底部。
    const nested = document.createElement("pre");
    nested.className = "cmd-scroll";
    Object.defineProperty(nested, "scrollHeight", { value: 900, configurable: true });
    Object.defineProperty(nested, "clientHeight", { value: 300, configurable: true });
    // 它停在中间：往上滚确实还有余量，所以这次滚轮滚的是它自己。
    Object.defineProperty(nested, "scrollTop", { value: 300, writable: true, configurable: true });
    el.appendChild(nested);

    fireEvent.wheel(nested, { deltaY: -40 });
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
    nested.remove();
  });

  // 代码块的纵轴是放行的（`overflow-y` 没被关掉、没有可滚的纵向内容），滚轮落在
  // 它上面时滚动的是会话本身——必须照样解除跟随，否则流式内容会把人拽回底部。
  it("纵向滚不动的代码块里的滚轮照样解除跟随", async () => {
    const el = await mountAndSettle([bash, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    const nested = document.createElement("pre");
    nested.className = "code-scroll";
    // 纵向正好装得下：滚的是会话，不是它自己。
    Object.defineProperty(nested, "scrollHeight", { value: 300, configurable: true });
    Object.defineProperty(nested, "clientHeight", { value: 300, configurable: true });
    el.appendChild(nested);

    fireEvent.wheel(nested, { deltaY: -40 });
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
    nested.remove();
  });
});

// 不贴底时收起一段内容（一轮结束把过程折起来、折叠一张卡片），浏览器会按新的
// scrollHeight 重排；读者正在看的那一行必须留在原来的屏幕位置，否则「点一下收起，
// 正文跳一段」，人得重新找读到哪儿了。
describe("内容变短时钉住读者视线", () => {
  const q1: Item = { id: "q1", seq: 0, ts: 0, kind: "user", text: "问题" };
  const r1: Item = { id: "r1", seq: 1, ts: 0, kind: "assistant", text: "回答一", streaming: false };
  const q2: Item = { id: "q2", seq: 2, ts: 0, kind: "user", text: "再问" };
  const r2: Item = { id: "r2", seq: 3, ts: 0, kind: "assistant", text: "回答二", streaming: false };
  const items = [q1, r1, q2, r2];

  /** jsdom 没有布局：按给定的「行顶/行底」摆位置，滚动区自身顶在 0。 */
  function place(el: HTMLElement, table: Record<string, [number, number]>) {
    Object.defineProperty(el, "getBoundingClientRect", {
      value: () => ({ top: 0 } as DOMRect),
      configurable: true,
    });
    for (const [id, [top, bottom]] of Object.entries(table)) {
      const row = el.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
      if (!row) continue;
      Object.defineProperty(row, "getBoundingClientRect", {
        value: () => ({ top, bottom } as DOMRect),
        configurable: true,
      });
    }
  }

  it("收起一段内容后，读者正在看的那一行还在原位", async () => {
    const { rerender } = render(<MessageList items={items} resetKey="anchor" />);
    const el = screen.getByTestId("message-scroller");
    Object.defineProperty(el, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(el, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(el, "scrollTop", { value: 800, writable: true, configurable: true });

    // 视口顶（scrollTop=800）落在 q2 与 r2 的交界：r2 是第一条越过视口顶的行。
    place(el, { q1: [-800, -700], r1: [-700, -600], q2: [-600, 0], r2: [0, 400] });
    // 一次同长度的新数组：让 layout effect 记下内容高度（2000）。
    rerender(<MessageList items={[...items]} resetKey="anchor" />);

    el.scrollTop = 800;
    fireEvent.scroll(el); // 读者在中间：跟随解除
    // 停手 150ms 后才刷新锚点（见 onScroll 的 settle）。
    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    // 内容变短 400px：r2 上方少了一段，它的顶部上移到 -400。
    Object.defineProperty(el, "scrollHeight", { value: 1600, configurable: true });
    place(el, { q1: [-800, -700], r1: [-700, -600], q2: [-600, 0], r2: [-400, 0] });
    rerender(<MessageList items={[...items]} resetKey="anchor" />);

    // 视线钉在 r2 的顶部：scrollTop 跟着少 400，而不是停在 800 让正文跳走。
    expect(el.scrollTop).toBe(400);
  });
});

// 触摸滚动一开始（滚动交给 compositor）、以及长按选择手势，浏览器都会发
// `pointercancel` 并且**不再补 `pointerup`**；手指真正离开屏幕是 `touchend`。
//
// 曾经把 `pointercancel` 当松手：那一刻 `press` 被清空，而 `press` 正是三条贴底写入
// （items 的 layout effect、内容 ResizeObserver、容器 ResizeObserver）唯一的守卫——
// 于是在整段滚动过程中，流式思考每长高一帧就把 `scrollTop` 写回底部，手指每滑几像素
// 就被拽回去；`onScroll` 的归因又因为落点落在 24px 容差内把 `following` 判回 true，
// 越滚越回底。手机上表现就是「消息一直往底部撤回、抖」，只有使劲一甩才滚得动。
describe("触摸滚动期间 pointercancel 不结束手势", () => {
  // **这是这次问题的核心回归**：触摸滚动每帧只动几像素，而流式思考每帧都在长高。
  // 只要 `press` 在滚动途中被清掉，三条贴底守卫就全失效——内容每长高一帧就把视口写回
  // 底部，手指的几像素位移被吃掉；`onScroll` 的归因又因为落点落在 24px 容差内把
  // `following` 判回 true，于是越滚越回底，只有一帧滑过 24px 才滚得动。
  it("手指缓慢上滑的整段过程中，视口始终停在手指的位置", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    fireEvent.pointerDown(el, { clientY: 400, pointerType: "touch" });
    // 真实浏览器：触摸滚动一开始就把 pointer 收走（滚动交给 compositor），
    // 之后只有 `scroll` 事件，没有 `pointermove`，直到 `touchend`。
    fireEvent.pointerCancel(el, { clientY: 400 });

    let height = 1000;
    let top = 500;
    for (let i = 0; i < 10; i += 1) {
      // 一帧：内容长高 8px（流式思考），手指向上滑 6px。
      height += 8;
      top -= 6;
      grow(el, height);
      await fireResize();
      el.scrollTop = top;
      fireEvent.scroll(el);
    }

    // 视口停在手指的位置，没有被贴底跟随吃掉。
    expect(el.scrollTop).toBe(top);
    // 手势还没结束：此刻仍不该出现「回到底部」。
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();

    fireEvent.touchEnd(el);
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });

  it("pointercancel 之后内容长高也不把视口拽回底部", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    // 手指按上去、开始滑动：浏览器把 pointer 收走（滚动转交 compositor）。
    fireEvent.pointerDown(el, { clientY: 400, pointerType: "touch" });
    fireEvent.pointerCancel(el, { clientY: 400 });

    // 手势还没结束：贴底写入必须继续被暂停，内容长高不影响视口。
    el.scrollTop = 420;
    fireEvent.scroll(el);
    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(420);
  });

  it("touchend 之后才结算：手指划过就停止跟随，出现「回到底部」", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    fireEvent.pointerDown(el, { clientY: 400, pointerType: "touch" });
    fireEvent.pointerCancel(el, { clientY: 400 });
    el.scrollTop = 300;
    fireEvent.scroll(el);

    // 手指离开屏幕：结算成「读者往上滚过」，从此不跟。
    fireEvent.touchEnd(el);
    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(300);
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });

  it("touchend 时已经真回到最底部则恢复跟随", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    fireEvent.pointerDown(el, { clientY: 400, pointerType: "touch" });
    fireEvent.pointerCancel(el, { clientY: 400 });
    // 内容 1000 / 视口 500：贴底就是 500。
    el.scrollTop = 500;
    fireEvent.scroll(el);
    fireEvent.touchEnd(el);

    grow(el, 1600);
    await fireResize();
    expect(el.scrollTop).toBe(1600);
  });

  it("鼠标（非 touch）松手仍按 pointerup 结算", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    // 鼠标拖选文本：pointerup 就来（没有 touchend）。
    fireEvent.pointerDown(el, { clientY: 100, pointerType: "mouse" });
    fireEvent.pointerUp(window);
    grow(el, 1400);
    await fireResize();
    // 没动过 → 恢复跟随并贴底。
    expect(el.scrollTop).toBe(1400);
  });

  it("touchend 没到达时由 10 秒兜底结算，跟随不会永久停摆", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    // 只把 set/clearTimeout 换成假时钟：`requestAnimationFrame` 必须保持真实，
    // 否则 `mountAndSettle` / `fireResize` 等不到那一帧。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.pointerDown(el, { clientY: 400, pointerType: "touch" });
      // 手指没离开、touchend 也没来（WebView 吞事件）。
      el.scrollTop = 300;
      fireEvent.scroll(el);
      act(() => vi.advanceTimersByTime(10_000));
    } finally {
      vi.useRealTimers();
    }

    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(300);
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });
});

// 松手可能发生在滚动区外（拖出去再松开），也可能收不到 pointerup（移动端滚动换成
// pointercancel）。漏一次 press 就永远清不掉，跟随再也回不来。
describe("松手兜底", () => {
  it("在滚动区外松手也能恢复跟随", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    fireEvent.pointerDown(el, { clientY: 100 });
    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(500);

    fireEvent.pointerUp(window);
    expect(el.scrollTop).toBe(1400);
  });

  it("正文元素上的滚轮仍然解除跟随（不能被当成嵌套滚动）", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    const body = screen.getByText("答案");
    fireEvent.wheel(body, { deltaY: -40 });
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });
});

// 键盘翻页是没有 pointer 事件的阅读手势：只看 `pointerdown` / `wheel` 时，
// 读者按 PageUp 翻上去，流式内容照样会把他拽回底部。
//
// 监听挂在 `window` 上（滚动区是无 `tabIndex` 的 div，焦点很少在它身上），
// 所以这里从 `document.body` 派发，模拟「焦点不在输入框里」的真实情形。
describe("键盘翻页也是阅读手势", () => {
  it("按 PageUp 立刻解除跟随，内容长高也不再拽回底部", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();

    fireEvent.keyDown(document.body, { key: "PageUp" });
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();

    el.scrollTop = 300;
    fireEvent.scroll(el);
    grow(el, 1400);
    await fireResize();
    expect(el.scrollTop).toBe(300);
  });

  it("焦点在输入框里按方向键不算阅读手势（那是在移动光标）", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    const input = document.createElement("textarea");
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
    input.remove();
  });

  it("非滚动键（打字 / 快捷键）不算阅读手势", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    fireEvent.keyDown(document.body, { key: "a" });
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
  });
});

// 浏览器 Ctrl+F 页内查找命中会自己滚动过去，那不是读者的滚动操作，但同样会改视口；
// 不接的话贴底跟随会跟它抢位置。
describe("页内查找命中（beforematch）也解除跟随", () => {
  it("beforematch 之后内容长高不再拽回底部", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    fireEvent(el, new Event("beforematch"));
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });
});

// 原生 `scrollend`：滚动真停下来时收尾。
//
// 测试里 jsdom 声称支持却从不派发它，所以 `test-setup.ts` 把 `__ccwebNoScrollEnd`
// 打开、让所有用例走 150ms 定时器那条退化路径。这个用例显式打开原生路径，验证
// **组件真的据此收尾**：锚点刷新（`captureAnchor`）只在收尾时发生，而它决定了
// 「收起一段内容后读者的视线还在不在原处」——用那个可观察后果来断言，
// 而不是「我挂的监听被调用了」（我在同一个元素上挂的 spy 无论如何都会响）。
describe("原生 scrollend 收尾", () => {
  const q1: Item = { id: "q1", seq: 0, ts: 0, kind: "user", text: "问题" };
  const r1: Item = { id: "r1", seq: 1, ts: 0, kind: "assistant", text: "回答", streaming: false };

  it("打开原生路径后，scrollend 会刷新锚点（收起内容时视线仍被钉住）", async () => {
    const g = globalThis as { __ccwebNoScrollEnd?: boolean };
    g.__ccwebNoScrollEnd = false;
    try {
      const { rerender } = render(<MessageList items={[q1, r1]} resetKey="se" />);
      const el = screen.getByTestId("message-scroller");
      Object.defineProperty(el, "scrollHeight", { value: 2000, configurable: true });
      Object.defineProperty(el, "clientHeight", { value: 500, configurable: true });
      Object.defineProperty(el, "scrollTop", { value: 800, writable: true, configurable: true });

      const place = (table: Record<string, [number, number]>) => {
        Object.defineProperty(el, "getBoundingClientRect", { value: () => ({ top: 0 }) as DOMRect, configurable: true });
        for (const [id, [top, bottom]] of Object.entries(table)) {
          const row = el.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
          if (!row) continue;
          Object.defineProperty(row, "getBoundingClientRect", {
            value: () => ({ top, bottom }) as DOMRect,
            configurable: true,
          });
        }
      };
      // 视口顶（scrollTop=800）落在 r1 的顶端：r1 是越过视口顶的那一行。
      place({ q1: [-800, -400], r1: [0, 400] });
      // 一次同长度的新数组：让 layout effect 记下内容高度（2000）。
      rerender(<MessageList items={[{ ...q1 }, { ...r1 }]} resetKey="se" />);

      el.scrollTop = 800;
      fireEvent.scroll(el); // 读者在中间：跟随解除
      // 收尾交给原生 scrollend（不是 150ms 定时器）。
      fireEvent(el, new Event("scrollend"));

      // 内容变短 400px：r1 上移到视口顶。
      Object.defineProperty(el, "scrollHeight", { value: 1600, configurable: true });
      place({ q1: [-800, -400], r1: [-400, 0] });
      rerender(<MessageList items={[{ ...q1 }, { ...r1 }]} resetKey="se" />);

      // 锚点已在 scrollend 时刷新过 → 视线跟着上移 400。
      expect(el.scrollTop).toBe(400);
    } finally {
      g.__ccwebNoScrollEnd = true;
    }
  });
});

// 触屏上甩一下之后惯性（momentum / fling）跑在合成器线程上，这段期间 JS 写
// `scrollTop` 会被丢弃或被随后几帧覆盖；而惯性中的**第一次点按**还常被浏览器当成
// 「刹车」吃掉，`click` 根本不派发。两个症状合起来就是用户报的「点回到底部没反应」：
// 一下只停住惯性（或者连停都没停），得再点第二下。
describe("惯性滚动中点「回到底部」", () => {
  it("触屏按下就跳（不等 click），并把 overflow-y 摘一下刹住惯性", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    // 甩上去：惯性还在跑，落点 200。
    fireEvent.pointerDown(el, { clientY: 400, pointerType: "touch" });
    fireEvent.pointerCancel(el, { clientY: 400 });
    el.scrollTop = 200;
    fireEvent.scroll(el);
    fireEvent.touchEnd(el);
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();

    /**
     * 按下即刻生效：`pointerdown` 之后不再补 `click`（惯性期间的第一下会被吃掉），
     * 位置必须已经到底。
     */
    const fab = screen.getByRole("button", { name: /回到底部/ });
    fireEvent.pointerDown(fab, { pointerType: "touch", clientY: 480 });

    expect(el.scrollTop).toBe(1000);
    // 按钮立刻消失，而不是等一次永远不会来的 click。
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
  });

  it("点击过程中把 overflow-y 摘成 hidden 再原样放回去", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    fireEvent.keyDown(document.body, { key: "PageUp" }); // 解除跟随，露出按钮

    // 记下写入 scrollTop 那一刻的 overflow-y：必须是 hidden（合成器据此停下惯性）。
    const seen: string[] = [];
    const real = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop");
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get() {
        return real?.get ? real.get.call(this) : 0;
      },
      set(v: number) {
        seen.push(el.style.overflowY);
        if (real?.set) real.set.call(this, v);
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /回到底部/ }));

    expect(seen).toContain("hidden");
    // 摘完要放回去：留成 hidden 的话整个消息区再也滚不动。
    expect(el.style.overflowY).toBe("");
  });

  it("鼠标按下不抢跑（拖走取消的语义仍在 click 上）", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    fireEvent.keyDown(document.body, { key: "PageUp" });

    const fab = screen.getByRole("button", { name: /回到底部/ });
    fireEvent.pointerDown(fab, { pointerType: "mouse", clientY: 480 });
    // 还没点完：位置不动。
    expect(el.scrollTop).toBe(500);
    fireEvent.click(fab);
    expect(el.scrollTop).toBe(1000);
  });
});

/**
 * 手机上点「回到底部」，思维链却自己展开了。
 *
 * 那颗按钮在 `pointerdown` 就跳到底（惯性滚动里第一下会被当成刹车吃掉，只挂
 * `onClick` 时「点一下没反应」）。问题是它在按下当场就卸载了，而手指还在屏幕上：
 * 抬起时浏览器要派发 `click`，按指尖位置重新做命中判定，落到**此刻**在那个坐标上的
 * 行——往上翻着读历史时，右下角那一格常是一条过程行（「已完成」收起行、一条思考），
 * 于是它的 `onClick` 被触发。
 *
 * jsdom 不做命中判定，所以这里断言的是**可观察的成因**：按下之后按钮仍在（透明、
 * 出无障碍树、但仍可命中），把这次点击吃掉；`click` 到达或 600ms 兜底之后才卸载。
 */
describe("点「回到底部」时按钮留到这次点击结束", () => {
  /** 触屏按下「回到底部」。返回那颗按钮，供后续断言它在不在。 */
  async function pressFab() {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    fireEvent.keyDown(document.body, { key: "PageUp" });
    const fab = screen.getByRole("button", { name: /回到底部/ });
    fireEvent.pointerDown(fab, { pointerType: "touch", clientY: 480 });
    return { el, fab };
  }

  it("按下之后按钮仍在 DOM 里（否则 click 会落到下面的过程行上）", async () => {
    const { el, fab } = await pressFab();

    // 已经跳到底了——但按钮并没有卸载。
    expect(el.scrollTop).toBe(1000);
    expect(fab.isConnected).toBe(true);
    // 只是看不见、并且不在无障碍树与 Tab 序列里。
    expect(fab.className).toMatch(/opacity-0/);
    expect(fab.getAttribute("aria-hidden")).toBe("true");
    expect(fab.tabIndex).toBe(-1);
    // 仍然可命中：加 `pointer-events-none` 就又把点击放回下面的正文里了。
    expect(fab.className).not.toMatch(/pointer-events-none/);
  });

  it("这次点击（click）到了才卸载", async () => {
    const { fab } = await pressFab();
    fireEvent.click(fab);
    expect(fab.isConnected).toBe(false);
  });

  it("松手之后由 0ms 兜底卸载，不会一直挡着那一格", async () => {
    const { el, fab } = await pressFab();
    // 没有 `click`（拖动取消 / WebView 吞掉）：松手之后要自己收掉，否则那一角
    // 之后的点按全被这层隐形按钮吃掉。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.pointerUp(window);
      act(() => vi.advanceTimersByTime(10));
    } finally {
      vi.useRealTimers();
    }
    expect(el.scrollTop).toBe(1000);
    expect(fab.isConnected).toBe(false);
  });

  it("按住不放时按钮一直在（中途卸载就等于把 click 放回下面的过程行）", async () => {
    const { fab } = await pressFab();
    // 按住超过 1 秒：按钮必须还在。原先按下就排 600ms 兜底，按住久了抬起那一刻
    // 又变成「click 落到下面那一行」——同一个 bug 换个路径复现。
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 700));
    });
    expect(fab.isConnected).toBe(true);
    // 松手 → click 到达 → 卸载。
    fireEvent.pointerUp(window);
    fireEvent.click(fab);
    expect(fab.isConnected).toBe(false);
  });

  it("往上翻回去之后按钮照常出现（兜底卸载不影响下一次）", async () => {
    const el = await mountAndSettle([thinking, answer]);
    el.scrollTop = 500;
    fireEvent.scroll(el);
    fireEvent.keyDown(document.body, { key: "PageUp" });

    // 第一次：触屏按下 + click，按钮卸载。
    const first = screen.getByRole("button", { name: /回到底部/ });
    fireEvent.pointerDown(first, { pointerType: "touch", clientY: 480 });
    fireEvent.click(first);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();

    // 又往上翻：跟着 follow 的归因走，按钮要回来，而且再按一次仍然有效。
    el.scrollTop = 200;
    fireEvent.scroll(el);
    const again = screen.getByRole("button", { name: /回到底部/ });
    expect(again).not.toBe(first);
    fireEvent.pointerDown(again, { pointerType: "touch", clientY: 480 });
    expect(el.scrollTop).toBe(1000);
  });
});
