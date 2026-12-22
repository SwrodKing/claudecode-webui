import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MessageList } from "./MessageList";
import type { Item } from "../../lib/model";
import {
  resetCollapseTimingCache,
  resetFoldedRepliesCache,
  resetProcessViewCache,
  setFoldedReplies,
  setCollapseTiming,
  setProcessView,
} from "../../lib/viewMode";
import { useAppStore } from "../../store/useAppStore";
import { OpenReviewContext } from "./openReview";
import { ToolEditDiffContext, ToolOpenFileContext } from "../tools/ToolFileRow";

/**
 * 轮末改动卡的「还在不在」查询（`useTurnChangesPresent`）会打 `/api/fs/stat`。
 * 这个文件里的用例默认按「都还在」处理；要验「轮中删掉的探针不进卡」的用例自己
 * 给 `statProbe` 设 404。
 */
const { statProbe } = vi.hoisted(() => ({ statProbe: vi.fn(async (_path: string): Promise<unknown> => ({})) }));
vi.mock("../../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runtime")>();
  return { ...actual, apiFetch: (path: string) => statProbe(path) };
});

/**
 * 会话此刻在不在跑：过程组「运行中 / 保留期」只认这个（回放的转录里没有 result 行，
 * 不能靠扫列表猜）。默认按「空闲」处理，需要「进行中」的用例自己调。
 */
function setSessionRunning(running: boolean) {
  useAppStore.setState({ activeId: "s1", states: { s1: running ? "busy" : "ready" }, sessions: [] });
}

beforeEach(() => {
  setSessionRunning(false);
  statProbe.mockReset();
  statProbe.mockImplementation(async () => ({}));
  // 过程展示偏好存在模块缓存里：每个用例从默认的「标准」开始。
  resetProcessViewCache();
  setProcessView("standard");
  resetCollapseTimingCache();
  setCollapseTiming("onComplete");
  resetFoldedRepliesCache();
  setFoldedReplies("all");
});

function userItem(i: number): Item {
  return { id: `u${i}`, seq: i, ts: 0, kind: "user", text: `消息 ${i}` };
}
function assistantItem(i: number): Item {
  return { id: `a${i}`, seq: i, ts: 0, kind: "assistant", text: `回复 ${i}`, streaming: false };
}
const many = (n: number) => Array.from({ length: n }, (_, i) => userItem(i));

/** jsdom 里滚动几何全是 0：按需给元素补上可测的尺寸。 */
function sizedScroller(scrollHeight = 1000, clientHeight = 500) {
  const el = screen.getByTestId("message-scroller");
  Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
  Object.defineProperty(el, "scrollTo", { value: vi.fn(), configurable: true });
  Object.defineProperty(el, "scrollTop", { value: 0, writable: true, configurable: true });
  return el as HTMLElement;
}

/**
 * 模拟用户往上滚：贴底状态只看**滚动方向**（往上滚 = 要离开底部），
 * 所以必须真的造出一次 scrollTop 变小的过程，单次事件不算。
 */
function scrollUp(el: HTMLElement, to = 0) {
  el.scrollTop = 1000 - 500; // 先到底
  fireEvent.scroll(el);
  el.scrollTop = to;
  fireEvent.scroll(el);
}

// 手机上整屏能左右滑动、两边被裁掉：只写 `overflow-y-auto` 时另一轴的 `visible`
// 按 CSS 规则被算成 `auto`，消息区其实一直是横向滚动容器——一条不含断点的长文件名
// 就能把它推出去。这里钉住「外框不许横滚」，横向滚动只留给代码块与表格自己。
describe("MessageList 禁止整屏横向滚动", () => {
  it("滚动区裁掉横向溢出", () => {
    render(<MessageList items={many(3)} />);
    const scroller = screen.getByTestId("message-scroller");
    expect(scroller.className).toContain("overflow-x-hidden");
    expect(scroller.className).toContain("overflow-y-auto");
  });

  it("超长文件名按任意点折行，不靠横向滚动", () => {
    const long = "verylongfilenamewithoutanybreakpoint-" + "x".repeat(120) + ".txt";
    render(<MessageList items={[{ id: "u1", seq: 1, ts: 0, kind: "user", text: `看一下这个文件：${long}` }]} />);
    // `break-words` 对没有断点的长串无效（它只在「单词」层面断），必须用 anywhere。
    const bubble = screen.getByText(/看一下这个文件/);
    expect(bubble.className).toContain("[overflow-wrap:anywhere]");
    expect(bubble.className).not.toContain("break-words");
  });
});

describe("MessageList 长对话", () => {
  it("默认只渲染最近 80 条，点「加载更多」再展开一批", () => {
    render(<MessageList items={many(200)} />);

    expect(screen.getByText("消息 199")).toBeInTheDocument();
    expect(screen.queryByText("消息 0")).toBeNull();

    // 按钮不写条数：一次翻上来多少条由窗口/分页决定，不是固定值。
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));

    // 展开后是最近 160 条：从 40 开始
    expect(screen.getByText("消息 40")).toBeInTheDocument();
    expect(screen.queryByText("消息 39")).toBeNull();
    expect(screen.getByRole("button", { name: "加载更多" })).toBeInTheDocument();
  });

  // 回归：「加载更早」按钮与第一条消息之间那 20px，原来由同一个 `space-y-5` 容器提供
  // （容器里放的是按钮和每一轮的 Fragment）。行树抽成 `TurnRows` 之后它变成兄弟节点，
  // 容器一旦跟着挪进 `TurnRows` 里，这里就会贴在一起（`space-y-5` 只作用于直接子元素，
  // 套在按钮自己身上无效——它只有一个子元素）。
  it("「加载更多」与消息行仍在同一个 space-y-5 容器里", () => {
    setProcessView("detailed"); // 只有非紧凑档才有这层间距
    render(<MessageList items={many(200)} />);
    const container = screen.getByRole("button", { name: /加载更多/ }).closest(".space-y-5");
    expect(container).not.toBeNull();
    // 按钮那一格 + 行树，正好两个直接子元素。
    expect(container!.children).toHaveLength(2);
  });

  // 回归：一轮超过 80 条时，旧实现点一次只把 limit 从 80 加到 160，windowStart
  // 仍停在最后一轮开头（raw > lastUser），画面完全不变——用户要连点好几次才能
  // 翻到上一轮。现在点一次至少跨过一个轮首。
  it("一轮超过 80 条时，一次点击就露出上一轮", () => {
    const bigTurn = (tag: string, seq: number): Item[] => [
      { id: `${tag}-u`, seq, ts: 0, kind: "user", text: `第 ${tag} 轮` },
      ...Array.from({ length: 163 }, (_, i) => ({
        id: `${tag}-t${i}`,
        seq: seq + i + 1,
        ts: 0,
        kind: "tool" as const,
        toolUseId: `${tag}-tu${i}`,
        name: "Bash",
        input: {},
      } as Item)),
      { id: `${tag}-a`, seq: seq + 164, ts: 0, kind: "assistant", text: `答 ${tag}`, streaming: false },
    ];
    render(<MessageList items={[...bigTurn("a", 0), ...bigTurn("b", 165)]} />);
    expect(screen.queryByText("第 a 轮")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(screen.getByText("第 a 轮")).toBeInTheDocument();
  });

  // 回归：一轮的过程（工具调用）轻易超过 80 条，按条数硬切会把这一轮的
  // 用户消息整个切出去——界面上只剩「正在分析请求」，用户以为刚发的话丢了。
  it("长过程的那一轮：用户消息必须还在窗口里", () => {
    const items: Item[] = [{ id: "keep", seq: 0, ts: 0, kind: "user", text: "这一轮的问题" }];
    for (let i = 0; i < 200; i += 1) {
      items.push({ id: `t${i}`, seq: i + 1, ts: 0, kind: "tool", toolUseId: `tu${i}`, name: "Bash", input: {} } as Item);
    }
    render(<MessageList items={items} />);
    expect(screen.getByText("这一轮的问题")).toBeInTheDocument();
    // 整轮都在窗口里，没有「加载更多」的入口。
    expect(screen.queryByRole("button", { name: /加载更多/ })).toBeNull();
  });

  it("往上翻时出现回到底部按钮，点击后消失", () => {
    render(<MessageList items={many(5)} />);
    const el = sizedScroller();

    // 往上滚 = 要离开底部（贴底与否只看方向，不看距底多远）
    scrollUp(el);
    const fab = screen.getByRole("button", { name: "回到底部" });
    expect(fab).toBeInTheDocument();

    fireEvent.click(fab);
    expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
  });

  // 「加载更多」是「我要往上读」：展开后视口不能停在底部（刚展开的内容全在视口上方），
  // 而且要解除跟随——否则下一条流式内容会立刻把人拽回最新。
  it("贴底时点「加载更多」会解除跟随", () => {
    render(<MessageList items={many(200)} />);
    const el = sizedScroller();
    el.scrollTop = 500;
    fireEvent.scroll(el);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /加载更多/ }));
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();
  });

  // 回归：一轮结束、过程自动收起时内容会**变短**，浏览器把 scrollTop 夹到新的底部。
  // 那是一次朝上的位移，但不是用户在往上滚——先判方向会把跟随关掉，界面上就是
  // 「跑完一轮突然冒出『回到底部』，之后的回复再也不跟」。
  it("内容变短（收起过程）造成的位置回退不算「用户往上滚」", () => {
    render(<MessageList items={many(5)} />);
    const el = sizedScroller(1000, 500);
    el.scrollTop = 500;
    fireEvent.scroll(el); // 贴底

    // 过程收起：内容短到不够一屏，浏览器把 scrollTop 夹回 0。
    Object.defineProperty(el, "scrollHeight", { value: 400, configurable: true });
    el.scrollTop = 0;
    fireEvent.scroll(el);

    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
  });

  // 惯性停在距底十几像素处时，用户已经觉得「到底了」；容差太小就永远恢复不了跟随。
  it("滚到距底一两个像素以内就恢复跟随", () => {
    render(<MessageList items={many(5)} />);
    const el = sizedScroller(1000, 500);
    scrollUp(el);
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();

    el.scrollTop = 500 - 12;
    fireEvent.scroll(el);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
  });

  it("不贴底时来了新消息，按钮提示「有新内容」", () => {
    const { rerender } = render(<MessageList items={many(5)} />);
    const el = sizedScroller();
    scrollUp(el);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeInTheDocument();

    // 不是自己发的（别的设备 / 回复），所以只点亮提示，不抢滚动位置。
    rerender(<MessageList items={[...many(5), userItem(99), assistantItem(100)]} />);
    expect(screen.getByRole("button", { name: "有新内容，回到底部" })).toBeInTheDocument();
  });

  // 用户往上翻着读历史、直接发一句话：必须立刻回到底部并恢复跟随，
  // 否则自己刚发的气泡与后面的回复全在视口外，看起来像「发了没反应」。
  it("自己发消息时强行回到底部并恢复跟随", () => {
    const { rerender } = render(<MessageList items={many(5)} />);
    const el = sizedScroller();
    scrollUp(el);
    expect(screen.getByRole("button", { name: "回到底部" })).toBeInTheDocument();

    rerender(<MessageList items={[...many(5), userItem(99)]} />);
    expect(el.scrollTop).toBe(el.scrollHeight);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
  });

  it("自己发消息之后，后续的回复继续贴底跟随", async () => {
    const { rerender } = render(<MessageList items={many(5)} />);
    const el = sizedScroller();
    scrollUp(el);

    rerender(<MessageList items={[...many(5), userItem(99)]} />);
    // 回复进来时内容变高，跟随着喂到新的底部（跟随写在 rAF 里，等一帧）。
    Object.defineProperty(el, "scrollHeight", { value: 2000, configurable: true });
    rerender(<MessageList items={[...many(5), userItem(99), assistantItem(100)]} />);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(el.scrollTop).toBe(2000);
  });

  // 切对话会把窗口与跟随一起复位。判「刚展开了更早的消息」如果拿 `hidden` 比，
  // 这里会被误判（切对话时 hidden 也会变），于是复位后的跟随马上又被关掉。
  it("切换对话后仍然贴底跟随", () => {
    const { rerender } = render(<MessageList items={many(5)} resetKey="a" />);
    const el = sizedScroller(1000, 500);
    scrollUp(el);
    expect(screen.getByRole("button", { name: /回到底部/ })).toBeInTheDocument();

    rerender(<MessageList items={many(5)} resetKey="b" />);
    expect(el.scrollTop).toBe(el.scrollHeight);
    expect(screen.queryByRole("button", { name: /回到底部/ })).toBeNull();
  });

  it("切换对话（resetKey 变化）后回到只渲染最近一批", () => {
    const { rerender } = render(<MessageList items={many(200)} resetKey="a" />);
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(screen.queryByText("消息 39")).toBeNull();

    rerender(<MessageList items={many(200)} resetKey="b" />);
    expect(screen.queryByText("消息 0")).toBeNull();
    expect(screen.getByRole("button", { name: "加载更多" })).toBeInTheDocument();
  });
});

describe("MessageList 轮次刻度", () => {
  function conversation(turns: number): Item[] {
    const out: Item[] = [];
    for (let i = 0; i < turns; i += 1) {
      out.push({ id: `u${i}`, seq: i * 2, ts: 0, kind: "user", text: `问题 ${i}` });
      out.push({ id: `a${i}`, seq: i * 2 + 1, ts: 0, kind: "assistant", text: `回答 ${i}`, streaming: false });
    }
    return out;
  }

  it("每条用户消息一个刻度，当前轮高亮", () => {
    render(<MessageList items={conversation(3)} />);
    expect(screen.getByRole("button", { name: /跳到第 1 轮：问题 0/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /跳到第 3 轮：问题 2/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /跳到第 1 轮/ })).toHaveAttribute("aria-current", "true");
  });

  // 刻度是从正文右侧硬挤出来的 20px，3px 高的刻度在手机上也不好点；
  // 手机上整条隐藏，并保留原生滚动条当「还能滚」的提示。
  it("刻度栏只在 md 以上渲染", () => {
    render(<MessageList items={conversation(3)} />);
    expect(screen.getByTestId("turn-rail")).toHaveClass("hidden", "md:flex");
  });

  it("点被窗口截掉的刻度会先展开再跳", () => {
    render(<MessageList items={conversation(100)} />);
    // 默认只渲染最近 80 条，第一条问题早被截掉
    expect(screen.queryByText("问题 0")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /跳到第 1 轮/ }));
    expect(screen.getByText("问题 0")).toBeInTheDocument();
  });

  // 回归：滚到底时视口顶部还停在最后一条回答的开头（一轮的末尾可能就是整屏），
  // 按「视口顶部落在哪一轮」算会一直亮着倒数第二轮。
  it("滚到底时刻度高亮最后一轮", async () => {
    render(<MessageList items={conversation(3)} />);
    const el = sizedScroller();
    // 先往上滚（刻度跟位置走），再滚回底部。
    scrollUp(el);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(screen.getByRole("button", { name: /跳到第 1 轮/ })).toHaveAttribute("aria-current", "true");

    el.scrollTop = 500; // scrollHeight - clientHeight = 500，到底
    fireEvent.scroll(el);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    expect(screen.getByRole("button", { name: /跳到第 3 轮/ })).toHaveAttribute("aria-current", "true");
  });
});

describe("MessageList 滚动性能", () => {
  function conversation(turns: number): Item[] {
    const out: Item[] = [];
    for (let i = 0; i < turns; i += 1) {
      out.push({ id: `u${i}`, seq: i * 2, ts: 0, kind: "user", text: `问题 ${i}` });
      out.push({ id: `a${i}`, seq: i * 2 + 1, ts: 0, kind: "assistant", text: `回答 ${i}`, streaming: false });
    }
    return out;
  }

  const flushFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

  it("滚动帧只读缓存，不再逐轮 querySelector + 读几何", async () => {
    render(<MessageList items={conversation(60)} />);
    const el = sizedScroller();

    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect");
    const querySpy = vi.spyOn(Element.prototype, "querySelector");
    rectSpy.mockClear();
    querySpy.mockClear();

    // 连续滚 8 帧：旧实现每帧对每一轮做一次 querySelector + getBoundingClientRect，
    // 60 轮就是 480 次查询与 8 次强制布局。
    for (let i = 0; i < 8; i += 1) {
      fireEvent.scroll(el);
      await flushFrame();
    }

    expect(rectSpy.mock.calls.length).toBe(0);
    expect(querySpy.mock.calls.length).toBe(0);
    rectSpy.mockRestore();
    querySpy.mockRestore();
  });

  // 离屏跳过布局/绘制只留给高度稳定的紧凑过程行。正文气泡的高度不可估（一行字 vs
  // 两千像素的代码块），估错了会在滚动帧里现算布局并把滚动位置顶跳；而且被跳过的
  // 内容不做样式/布局，挂在上面的入场动画会等到「变得相关」才从头播一遍——滚过一屏
  // 就重放一次淡入，正是「上下消息慢半拍」的来源。
  describe("离屏跳过与入场动画", () => {
    it("正文气泡不挂 content-visibility，且保留入场动画", () => {
      setSessionRunning(false);
      render(<MessageList items={[userItem(0), assistantItem(0)]} />);
      const bubble = screen.getByText("回复 0");
      const row = bubble.closest(".animate-rise") as HTMLElement | null;
      expect(row).not.toBeNull();
      expect(row!.style.contentVisibility).toBe("");
      expect(row!.style.containIntrinsicSize).toBe("");
    });

    it("紧凑过程行保留离屏跳过，但不挂入场动画（否则滚动时重放淡入）", () => {
      setSessionRunning(true); // 过程组在跑时才不会被收起
      setProcessView("standard");
      const thinking: Item = { id: "th1", seq: 1, ts: 0, kind: "thinking", text: "先看看" };
      render(<MessageList items={[userItem(0), thinking]} />);

      const row = screen.getByText("思考").closest("[style]") as HTMLElement | null;
      expect(row).not.toBeNull();
      expect(row!.style.contentVisibility).toBe("auto");
      expect(row!.style.containIntrinsicSize).toBe("auto 32px");
      expect(row!.className).not.toContain("animate-rise");
    });

    it("展开的过程组内部一律不跳过（用户正看着，估算只会让高度反复回缩）", () => {
      setSessionRunning(true);
      setProcessView("detailed");
      const thinking: Item = { id: "th1", seq: 1, ts: 0, kind: "thinking", text: "先看看" };
      render(<MessageList items={[userItem(0), thinking]} />);

      // 详细档不分组，思考行直接铺开：这时它是「用户主动看的正文」，不该跳过。
      const row = screen.getByText("思考").closest(".animate-rise") as HTMLElement | null;
      expect(row).not.toBeNull();
      expect(row!.style.contentVisibility).toBe("");
    });
  });
});

describe("MessageList 本轮用量", () => {
  // 耗时只在收起行（TurnCollapse 的「已完成，用时 …」）出现，回答下面那行不重复；
  // 成功回合的 result 条更是一个字都不写（见 ResultBar），所以整屏至多一处。
  it("耗时不在回答下面重复，成功回合的 result 也不报", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问题" },
      {
        id: "a1",
        seq: 1,
        ts: 0,
        kind: "assistant",
        text: "答案",
        streaming: false,
        turn: { durationMs: 5000, usage: { contextTokens: 9_000, turnInputTokens: 1200, outputTokens: 300 } },
      },
      { id: "r1", seq: 2, ts: 0, kind: "result", durationMs: 5000, denials: [], isError: false },
    ];
    render(<MessageList items={items} />);
    // 回答下面报的是消耗，不是「00:05」那样的耗时。
    expect(screen.queryByText("00:05")).toBeNull();
    expect(screen.getByText(/本轮 1\.5K tok/)).toBeInTheDocument();
  });
});

describe("MessageList 复制入口", () => {
  // 一轮里模型会写好几段过渡正文（夹在思考与工具调用之间）：只给最终回答一个复制按钮。
  const user = (): Item => ({ id: "u1", seq: 0, ts: 0, kind: "user", text: "问题" });
  const stage = (text: string): Item => ({ id: "a1", seq: 0, ts: 0, kind: "assistant", text, streaming: false });
  const final = (text: string): Item => ({ id: "a2", seq: 0, ts: 0, kind: "assistant", text, streaming: false });
  const thinking = (): Item => ({ id: "th1", seq: 0, ts: 0, kind: "thinking", text: "推理内容" });
  const bash: Item = {
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Bash",
    input: { command: "ls" },
    result: "a",
  };
  const done: Item = { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 9000 };

  it("过渡正文没有复制按钮，只有最终回答有", () => {
    setSessionRunning(false);
    setProcessView("detailed");
    render(<MessageList items={[user(), stage("先看看目录"), thinking(), bash, final("改好了"), done]} />);
    expect(screen.getAllByRole("button", { name: "复制回复" })).toHaveLength(1);
  });

  it("对话进行中不渲染复制按钮：那时最后一条正文只是半句话", () => {
    setSessionRunning(true);
    setProcessView("detailed");
    render(<MessageList items={[user(), stage("先看看目录"), thinking(), bash, final("改好了")]} />);
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
  });

  it("对话进行中，历史轮次的复制按钮照常有", () => {
    setSessionRunning(true);
    setProcessView("detailed");
    // 上一轮已结束（后面开了新一轮），当前这一轮还在跑。
    const prev: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "上一问" },
      { id: "p1", seq: 1, ts: 0, kind: "assistant", text: "上一答", streaming: false },
      { id: "pr1", seq: 2, ts: 0, kind: "result", durationMs: 3000 },
    ];
    const cur: Item[] = [
      { id: "u2", seq: 3, ts: 0, kind: "user", text: "这一问" },
      { id: "c1", seq: 4, ts: 0, kind: "assistant", text: "还没写完", streaming: false },
    ];
    render(<MessageList items={[...prev, ...cur]} />);
    expect(screen.getAllByRole("button", { name: "复制回复" })).toHaveLength(1);
  });

  it("收起态下复制入口仍在（过程都收起来了，答案还得能复制）", () => {
    setSessionRunning(false);
    render(<MessageList items={[user(), stage("先看看目录"), thinking(), bash, final("改好了"), done]} />);
    // 收起的是过程（思考与工具调用）；正文输出照留。
    expect(screen.queryByText("推理内容")).toBeNull();
    expect(screen.getByText("改好了")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制回复" })).toBeInTheDocument();
  });
});

describe("MessageList API 错误消息", () => {
  // CLI 把网关 / 上游的报错包装成一条 assistant 消息（`isApiErrorMessage`，normalize
  // 标了 `apiError`）。它不是模型的回答：不能渲染成正文气泡（让人把网关的 JSON 当
  // 正文读），也不能给复制 / 分叉——它不是「模型说了什么」。
  const apiError = (text: string): Item => ({
    id: "ae1",
    seq: 0,
    ts: 0,
    kind: "assistant",
    text,
    streaming: false,
    apiError: true,
  });
  const user = (): Item => ({ id: "u1", seq: 0, ts: 0, kind: "user", text: "问题" });
  const answer = (text: string): Item => ({ id: "a1", seq: 0, ts: 0, kind: "assistant", text, streaming: false });
  const done: Item = { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 9000 };
  const GATEWAY_429 =
    'API Error: Request rejected (429) · {"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-12-09 12:00:40 UTC+8 重置，您也可以切换其他模型继续使用。","requestId":"01a2563721d403dc0a4ded43c843baa8","resetAt":1796788840,"extra":{"resetAt":1796788840}}';

  it("API 错误按错误卡片渲染，不进正文气泡", () => {
    setSessionRunning(false);
    render(<MessageList items={[user(), apiError(GATEWAY_429), done]} />);
    // 卡片默认收起：一行摘要就够判断「这轮为什么失败」。
    expect(screen.getByText("上游报错")).toBeInTheDocument();
    expect(screen.getByText("HTTP 429")).toBeInTheDocument();
    expect(screen.getByText("6004")).toBeInTheDocument();
    expect(screen.getByText("Request rejected (429)")).toBeInTheDocument();
    // 正文与请求 id 这类细节折在里面，点开才出现。
    expect(screen.queryByText(/您的使用量已超出频率限制/)).toBeNull();
    expect(screen.queryByText("01a2563721d403dc0a4ded43c843baa8")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /上游报错/ }));
    expect(screen.getByText(/您的使用量已超出频率限制/)).toBeInTheDocument();
    const requestId = screen.getByText("01a2563721d403dc0a4ded43c843baa8");
    expect(requestId).toBeInTheDocument();
    // 不在回答气泡的引用容器里（它不是模型说的话）。
    expect(requestId.closest("[data-quote-source]")).toBeNull();
  });

  it("整段 JSON 不摊在正文里（字段已拆开，不再折一份原文）", () => {
    setSessionRunning(false);
    const { container } = render(<MessageList items={[user(), apiError(GATEWAY_429), done]} />);
    fireEvent.click(screen.getByRole("button", { name: /上游报错/ }));
    // 键名与转义字符一个都不该出现在界面上。
    expect(container.textContent).not.toContain('"requestId"');
    expect(container.textContent).not.toContain('"code"');
    expect(screen.queryByText("原始响应")).toBeNull();
  });

  it("API 错误不拿复制按钮，也不影响正常回答的复制入口", () => {
    setSessionRunning(false);
    render(<MessageList items={[user(), answer("正常回答"), apiError("API Error: 429 rate limit"), done]} />);
    // 只有正常回答那一条给复制入口（API 错误不是「模型说了什么」）。
    expect(screen.getAllByRole("button", { name: "复制回复" })).toHaveLength(1);
  });
});

describe("MessageList 过程展示", () => {
  const thinking = (text: string): Item => ({ id: "th1", seq: 0, ts: 0, kind: "thinking", text });
  const read = (): Item => ({
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Read",
    input: { file_path: "/w/a.md" },
    result: "内容",
  });
  const bash = (): Item => ({
    id: "t2",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu2",
    name: "Bash",
    input: { command: "ls -la" },
    result: "a\nb",
  });
  const answer: Item = { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "答案", streaming: false };
  /** 整轮结束的信号：收起只在它（或会话空闲）之后发生。 */
  const done: Item = { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 9000 };
  const user = (): Item => ({ id: "u1", seq: 0, ts: 0, kind: "user", text: "问题" });
  const turn = [user(), thinking("这是思考首行"), read(), bash(), answer];

  it("标准模式：不分组，每一步各占一行，工具操作折成一行", () => {
    setSessionRunning(true);
    render(<MessageList items={turn} />);
    // 没有组头：思考、Read、Bash 各自一行（工具名走中文标题，见 lib/tools.toolLabel）。
    expect(screen.queryByText("已读取文件并执行了命令")).toBeNull();
    expect(screen.getByText("思考")).toBeInTheDocument();
    expect(screen.getByText("读取")).toBeInTheDocument();
    expect(screen.getByText("运行命令")).toBeInTheDocument();
    expect(screen.getByText("答案")).toBeInTheDocument();
  });

  it("标准模式：工具行不是死行，点开看正文", () => {
    setSessionRunning(true);
    render(<MessageList items={turn} />);
    fireEvent.click(screen.getByRole("button", { name: /运行命令/ }));
    expect(screen.getByText("输出")).toBeInTheDocument();
  });

  it("简洁模式：连续的过程折成一行组头，默认收起", () => {
    setSessionRunning(true);
    setProcessView("concise");
    render(<MessageList items={turn} />);
    // 这一轮已经收尾（有 result），组头按「已结束」拼一句人话、不带单步摘要。
    expect(screen.getByText("已读取文件并执行了命令")).toBeInTheDocument();
    expect(screen.queryByText("ls -la")).toBeNull();
    expect(screen.getByText("答案")).toBeInTheDocument();
  });

  // 简洁档把每一步都折起来了，组头是唯一能看出「这一步到底在干什么」的地方：
  // 以前不管组里还有没有东西在跑，一律按「已结束」写死词（截图里两步 web_search 的
  // 组头是「已调用工具」），进行中的那一组也在说「已」，还看不出在搜什么。
  it("简洁模式：进行中的组头写「正在…」并挂上这一步的摘要", () => {
    setSessionRunning(true);
    setProcessView("concise");
    const search = (id: string): Item => ({
      id,
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: id,
      name: "mcp__ccweb-web__web_search",
      input: { query: "来点新闻" },
    });
    const first = search("s1");
    // 第一步已经回来了，第二步还在跑：组头跟的是**正在跑的那一步**。
    const running = { ...search("s2"), input: { query: "今天的头条" } } as Item;
    render(<MessageList items={[{ ...first, result: "ok" } as Item, running]} />);
    expect(screen.getByText("正在搜索网页 · 今天的头条")).toBeInTheDocument();
    expect(screen.queryByText("已调用工具")).toBeNull();
  });

  it("简洁模式：这一轮收尾后组头回到「已…」，不再带单步摘要", () => {
    setSessionRunning(false);
    setProcessView("concise");
    const search = (id: string): Item => ({
      id,
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: id,
      name: "mcp__ccweb-web__web_search",
      input: { query: "来点新闻" },
      result: "ok",
    });
    render(<MessageList items={[user(), search("s1"), search("s2"), answer, done]} />);
    // 轮级收起：整轮过程收进「已完成」那一行，组头也就不在界面上了。
    expect(screen.getByText("已完成，用时 9 秒")).toBeInTheDocument();
    // 展开这一轮：组头说的是「做了什么」，不是「那一刻在搜什么」。
    fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
    expect(screen.getByText("已搜索网页")).toBeInTheDocument();
    expect(screen.queryByText(/今天|来点新闻/)).toBeNull();
  });

  it("详细模式：运行中直接铺开每一步的完整卡片", () => {
    setSessionRunning(true);
    setProcessView("detailed");
    render(<MessageList items={[user(), thinking("思考中"), bash(), answer]} />);
    // 卡片形态：命令直接铺在正文里，且带「输出」折叠块（紧凑行里要再点一层）。
    expect(screen.getByText("ls -la")).toBeInTheDocument();
    expect(screen.getByText("输出")).toBeInTheDocument();
  });

  it("正在跑的轮永远不收：整轮过程保持可见", () => {
    setSessionRunning(true);
    render(<MessageList items={turn} />);
    // 没有 result，也没有「已完成」那一行。
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    expect(screen.getByText("ls -la")).toBeInTheDocument();
  });

  it("收起是轮级的：一轮结束就把整轮过程收起来，只留正文", () => {
    setSessionRunning(false);
    render(<MessageList items={[...turn, done]} />);
    // 过程（思考与工具）全都不见了，只剩用户消息、收起那一行与正文。
    expect(screen.queryByText("ls -la")).toBeNull();
    expect(screen.queryByText("/w/a.md")).toBeNull();
    expect(screen.queryByText("思考")).toBeNull();
    expect(screen.getByText("答案")).toBeInTheDocument();
    expect(screen.getByText("已完成，用时 9 秒")).toBeInTheDocument();
  });

  // 放到轮首会跑到用户气泡上方：一进来先看见「已完成」会以为刚发的话被折没了。
  it("收起那一行在用户消息下方、回答上方", () => {
    setSessionRunning(false);
    const { container } = render(<MessageList items={[...turn, done]} />);
    const text = container.textContent ?? "";
    const userAt = text.indexOf("问题");
    const collapseAt = text.indexOf("已完成，用时");
    const answerAt = text.indexOf("答案");
    expect(userAt).toBeGreaterThanOrEqual(0);
    expect(collapseAt).toBeGreaterThan(userAt);
    expect(collapseAt).toBeLessThan(answerAt);
  });

  it("点开收起的那一行，过程按当前档位还原回原位", () => {
    setSessionRunning(false);
    render(<MessageList items={[...turn, done]} />);
    fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
    expect(screen.getByText("ls -la")).toBeInTheDocument();
    expect(screen.getByText("/w/a.md")).toBeInTheDocument();
    expect(screen.getByText("思考")).toBeInTheDocument();
  });

  it("点开之后不会被下一次渲染合回去", () => {
    setSessionRunning(false);
    const items = [...turn, done];
    const { rerender } = render(<MessageList items={items} />);
    fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
    expect(screen.getByText("ls -la")).toBeInTheDocument();

    // 新内容到达（或父组件重渲染）不该改用户手动开合的那一轮。
    rerender(<MessageList items={[...items]} />);
    expect(screen.getByText("ls -la")).toBeInTheDocument();
  });

  // 作答完的提问要**两层都画**（对齐 DSH）：过程里留一步「提问 · 已回答」（点开是完整
  // 选项卡片），正文流里再挂一枚问答气泡。收起过程只藏步骤，气泡是用户说的话，得留下。
  it("已作答的提问：过程里保留这一步，正文流里另有气泡；收起后只剩气泡", () => {
    setSessionRunning(false);
    const ask: Item = {
      id: "ask1",
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: "ask1",
      name: "AskUserQuestion",
      input: { questions: [{ question: "用哪个数据库？", options: [{ label: "SQLite" }] }] },
      result: 'Your questions have been answered: "用哪个数据库？"="SQLite". You can now continue with these answers in mind.',
    };
    render(<MessageList items={[user(), thinking("这是思考首行"), ask, answer, done]} />);

    // 收起态：步骤（思考、提问）都不画，问答气泡留在正文里。
    expect(screen.queryByText("思考")).toBeNull();
    expect(screen.getByRole("button", { name: /已完成/ })).toBeInTheDocument();
    expect(screen.queryByText("提问")).toBeNull();
    // 只有气泡里有题目（步骤那一行收起来了）
    expect(screen.getAllByText("用哪个数据库？")).toHaveLength(1);
    expect(screen.getByText("SQLite")).toBeInTheDocument();

    // 点开收起那一行：步骤回来（提问这一步也在），气泡照旧。
    fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
    expect(screen.getByText("思考")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /提问/ })).toBeInTheDocument();
    // 题目出现两次：步骤行的副标题（`toolSummary` 取第一题）+ 气泡里的那一份。
    expect(screen.getAllByText("用哪个数据库？")).toHaveLength(2);
  });

  it("没有过程可收的轮次不挂那一行（纯问答不该多一行）", () => {
    setSessionRunning(false);
    render(<MessageList items={[user(), answer, done]} />);
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    expect(screen.getByText("答案")).toBeInTheDocument();
  });

  it("转录回放拿不到 result，也就给不出耗时：那一行只写「已完成」", () => {
    setSessionRunning(false);
    render(<MessageList items={[user(), thinking("思考中"), bash(), answer]} />);
    expect(screen.getByText("已完成")).toBeInTheDocument();
    expect(screen.queryByText(/用时/)).toBeNull();
  });

  it("详细模式：单独的工具仍是完整卡片", () => {
    setSessionRunning(true);
    setProcessView("detailed");
    render(<MessageList items={[user(), bash(), answer]} />);
    expect(screen.getByText("输出")).toBeInTheDocument();
  });

  it("紧凑行始终有可展开入口：点开能看到输出", () => {
    setSessionRunning(true);
    render(<MessageList items={[user(), bash(), answer]} />);
    fireEvent.click(screen.getByRole("button", { name: /运行命令/ }));
    expect(screen.getByText("输出")).toBeInTheDocument();
  });
});

// 转录回放里没有 result 行（claude 只把它写 stdout）：只看「后面有没有 result」
// 会把所有历史轮次判成还在跑，于是整段历史都不收起、也没有耗时。
describe("MessageList 回放历史", () => {
  const user: Item = { id: "u1", seq: 0, ts: 0, kind: "user", text: "问题" };
  const read: Item = {
    id: "t1",
    seq: 1,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Read",
    input: { file_path: "/w/a.md" },
    result: "内容",
  };
  const bash: Item = {
    id: "t2",
    seq: 2,
    ts: 0,
    kind: "tool",
    toolUseId: "tu2",
    name: "Bash",
    input: { command: "ls -la" },
    result: "a",
  };
  const answer: Item = { id: "a1", seq: 3, ts: 0, kind: "assistant", text: "答案", streaming: false };

  it("会话空闲时，没有 result 的历史轮次同样收起来", () => {
    setSessionRunning(false);
    render(<MessageList items={[user, read, bash, answer]} />);
    expect(screen.queryByText("ls -la")).toBeNull();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    expect(screen.getByText("答案")).toBeInTheDocument();
  });

  it("会话在跑时，同样的列表按「还在进行中」处理：过程不收起", () => {
    setSessionRunning(true);
    render(<MessageList items={[user, read, bash, answer]} />);
    expect(screen.getByText("ls -la")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
  });
});

describe("MessageList 收起时机", () => {
  const user = (id: string): Item => ({ id, seq: 0, ts: 0, kind: "user", text: id });
  const thinking = (): Item => ({ id: "th1", seq: 0, ts: 0, kind: "thinking", text: "思考中" });
  const read = (): Item => ({
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Read",
    input: { file_path: "/w/a.md" },
    result: "内容",
  });
  const bash = (): Item => ({
    id: "t2",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu2",
    name: "Bash",
    input: { command: "ls -la" },
    result: "a",
  });
  const answer: Item = { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "答案", streaming: false };
  const done: Item = { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 9000 };

  it("下次发送时收起：整轮结束后过程仍然展开", () => {
    setCollapseTiming("onNextSend");
    setSessionRunning(false);
    render(<MessageList items={[user("u1"), thinking(), read(), bash(), answer, done]} />);
    expect(screen.getByText("ls -la")).toBeInTheDocument();
  });

  it("下次发送时收起：发出下一条消息才把它收起来", () => {
    setCollapseTiming("onNextSend");
    setSessionRunning(false);
    const items = [user("u1"), thinking(), read(), bash(), answer, done];
    const { rerender } = render(<MessageList items={items} />);
    expect(screen.getByText("ls -la")).toBeInTheDocument();

    // 新一轮开始：上一轮不再是最新的一轮，于是收起来。
    rerender(<MessageList items={[...items, user("u2")]} />);
    expect(screen.queryByText("ls -la")).toBeNull();
    expect(screen.getByText("已完成，用时 9 秒")).toBeInTheDocument();
  });

  it("完成时收起：整轮结束就收（默认）", () => {
    setSessionRunning(false);
    render(<MessageList items={[user("u1"), thinking(), read(), bash(), answer, done]} />);
    expect(screen.queryByText("ls -la")).toBeNull();
    expect(screen.getByText("已完成，用时 9 秒")).toBeInTheDocument();
  });

  // 会话正在跑最新一轮时，前面的轮次必然早已结束——它们的思考与工具不该跟着摊开。
  it("对话进行中，历史轮次照常收起，只有当前这一轮铺开", () => {
    setSessionRunning(true);
    const prev: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "上一问" },
      { id: "pth", seq: 1, ts: 0, kind: "thinking", text: "上一轮的思考" },
      { id: "p1", seq: 2, ts: 0, kind: "assistant", text: "上一答", streaming: false },
      { id: "pr1", seq: 3, ts: 0, kind: "result", durationMs: 3000 },
    ];
    const cur: Item[] = [
      { id: "u2", seq: 4, ts: 0, kind: "user", text: "这一问" },
      { id: "cth", seq: 5, ts: 0, kind: "thinking", text: "这一轮的思考" },
      { id: "c1", seq: 6, ts: 0, kind: "assistant", text: "还没写完", streaming: false },
    ];
    render(<MessageList items={[...prev, ...cur]} />);
    // 历史轮次的思考收起来了，当前这一轮的还在外面。
    expect(screen.queryByText("上一轮的思考")).toBeNull();
    expect(screen.getByText("这一轮的思考")).toBeInTheDocument();
  });

  // 插话（priority=now）是往正在跑的这一轮里补一句，不切轮：切了的话这一轮的思考
  // 会被劈成两半——前半截当成「已完成」收起来（还冒出复制按钮），后半截重新铺开。
  it("插话不切轮：整轮过程仍然铺开，也不冒复制按钮", () => {
    setSessionRunning(true);
    const items: Item[] = [
      user("u1"),
      thinking(),
      bash(),
      { id: "i1", seq: 0, ts: 0, kind: "user", text: "顺便看一下日志", interjected: true },
      { id: "th2", seq: 0, ts: 0, kind: "thinking", text: "插话后的思考" },
    ];
    render(<MessageList items={items} />);
    // 没有「已完成」那一行：这一轮还在跑，插话没把它劈开。
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    // 插话前后的过程都在。
    expect(screen.getByText("思考中")).toBeInTheDocument();
    expect(screen.getByText("插话后的思考")).toBeInTheDocument();
    // 也没有复制入口（这一轮没结束）。
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
  });

  it("插话那一句本身照常显示成气泡", () => {
    setSessionRunning(true);
    const items: Item[] = [
      user("u1"),
      bash(),
      { id: "i1", seq: 0, ts: 0, kind: "user", text: "顺便看一下日志", interjected: true },
    ];
    render(<MessageList items={items} />);
    expect(screen.getByText("顺便看一下日志")).toBeInTheDocument();
  });

  // 实测（2.1.328）：插话没赶上当前回合时，CLI 先把这一轮收尾（result）、再开一轮跑
  // 插话。消息流因此是 `… result → 插话 → 新的思考/工具`。按「本段里有 result 就算
  // 结束」的话，插话之后的过程会和前半截一起收进「已完成」那一行——截图复现过。
  it("插话落在 result 之后：后半段过程仍铺开，不挂「已完成」", () => {
    setSessionRunning(true);
    const done: Item = { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 15000 };
    const items: Item[] = [
      user("u1"),
      thinking(),
      done,
      { id: "i1", seq: 0, ts: 0, kind: "user", text: "开始页隐藏+号", interjected: true },
      { id: "th2", seq: 0, ts: 0, kind: "thinking", text: "插话后的思考" },
      bash(),
    ];
    render(<MessageList items={items} />);
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    expect(screen.getByText("思考中")).toBeInTheDocument();
    expect(screen.getByText("插话后的思考")).toBeInTheDocument();
    expect(screen.getByText("ls -la")).toBeInTheDocument();
  });

  // 实测（2.1.328）真实顺序：本地气泡先落地，CLI 交棒补发的 result 随后到，新一轮的
  // 思考再晚一帧。那一瞬间 result 是段里最后一条内容 → 判据成立 → 收起行闪一下
  // 「已完成」，约 1 秒后又被推翻（截图复现过）。
  it("插话之后紧跟的 result 是交棒：不闪「已完成」，过程一直铺开", () => {
    setSessionRunning(true);
    const bridge: Item = { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 16000 };
    const items: Item[] = [
      user("u1"),
      thinking(),
      bash(),
      { id: "i1", seq: 0, ts: 0, kind: "user", text: "来点国际新闻", interjected: true },
      bridge,
    ];
    const { rerender } = render(<MessageList items={items} />);
    // 交棒那一帧：这一轮没结束，不挂收起行。
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    expect(screen.getByText("ls -la")).toBeInTheDocument();

    // 新一轮的思考到达：状态不变，过程照旧铺着（没有折起再展开的跳变）。
    rerender(
      <MessageList
        items={[...items, { id: "th2", seq: 0, ts: 0, kind: "thinking", text: "插话后的思考" }]}
      />,
    );
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    expect(screen.getByText("ls -la")).toBeInTheDocument();
    expect(screen.getByText("插话后的思考")).toBeInTheDocument();
  });

  // 实测（2.1.337）：插话落在模型正在写正文/思考时，CLI 直接中断本轮并发一条
  // **跟用户按 Esc 逐字相同**的 result（is_error + error_during_execution +
  // aborted_streaming + 同一段诊断），只多一个 `queued_turn_count:1`。
  // 只按 isError/subtype 判的话，收起行会挂出来「已完成，用时 11 秒」、约 1 秒后
  // 被 init 推翻——用户截图报的就是这个。
  it("插话打断本轮的那条 result 带队列数：收起行不出现、过程一直铺开", () => {
    setSessionRunning(true);
    const bridge: Item = {
      id: "r1",
      seq: 0,
      ts: 0,
      kind: "result",
      durationMs: 11000,
      isError: false,
      subtype: "interrupt",
      queuedTurns: 1,
    };
    const items: Item[] = [
      user("u1"),
      thinking(),
      bash(),
      { id: "i1", seq: 0, ts: 0, kind: "user", text: "和国际新闻", interjected: true },
      bridge,
    ];
    const { rerender } = render(<MessageList items={items} />);
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    expect(screen.getByText("ls -la")).toBeInTheDocument();

    // 新一轮跑起来：照旧铺开，没有折起再展开的跳变。
    rerender(
      <MessageList items={[...items, { id: "th2", seq: 0, ts: 0, kind: "thinking", text: "插话后的思考" }]} />,
    );
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    expect(screen.getByText("插话后的思考")).toBeInTheDocument();
  });

  // 用户截图那一次的真实形状（实测 2.1.337）：插话落在模型正在写正文时，CLI 先把
  // **被打断前已生成的那段正文**以完整 assistant 帧补发下来，而它排在本地插话气泡
  // 之后（本地气泡是乐观插入、插话那一刻就落地了）：
  //
  //     user(问题) → assistant(过渡正文) → user(插话) → assistant(被截断的正文) → result
  //
  // 收起行照样不能出现——交棒判定要越过最后那段 assistant 继续往前找插话。
  it("插话落在写正文：被打断的正文排在插话之后，收起行仍不出现", () => {
    setSessionRunning(true);
    const bridge: Item = {
      id: "r1",
      seq: 0,
      ts: 0,
      kind: "result",
      durationMs: 11000,
      isError: true,
      subtype: "error_during_execution",
      queuedTurns: 1,
    };
    const items: Item[] = [
      user("u1"),
      thinking(),
      bash(),
      { id: "i1", seq: 0, ts: 0, kind: "user", text: "来点国内新闻", interjected: true },
      // 被打断前已经生成、由 CLI 补发下来的那段正文。
      { id: "a-cut", seq: 0, ts: 0, kind: "assistant", text: "我先搜一下国内要闻", streaming: false },
      bridge,
    ];
    render(<MessageList items={items} />);
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
    expect(screen.getByText("ls -la")).toBeInTheDocument();
    expect(screen.getByText("我先搜一下国内要闻")).toBeInTheDocument();
  });

  it("跑到一半永远不收，哪怕选的是「完成时收起」", () => {
    setSessionRunning(true);
    render(<MessageList items={[user("u1"), thinking(), read(), bash(), answer]} />);
    expect(screen.getByText("ls -la")).toBeInTheDocument();
  });
});

describe("MessageList 收起后的回复", () => {
  const user = (): Item => ({ id: "u1", seq: 0, ts: 0, kind: "user", text: "问题" });
  const stage: Item = { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "阶段回复", streaming: false };
  const read: Item = {
    id: "t1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Read",
    input: { file_path: "/w/a.md" },
    result: "x",
  };
  const final: Item = { id: "a2", seq: 0, ts: 0, kind: "assistant", text: "最终答案", streaming: false };
  const bash: Item = {
    id: "t2",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu2",
    name: "Bash",
    input: { command: "ls" },
    result: "y",
  };
  const result: Item = { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 9000 };

  it("仅最终回答：已结束的轮次只留最后一条回答", () => {
    setFoldedReplies("final");
    render(<MessageList items={[user(), stage, read, bash, final, result]} />);
    expect(screen.queryByText("阶段回复")).toBeNull();
    expect(screen.getByText("最终答案")).toBeInTheDocument();
  });

  it("全部回复：阶段回复照常可见（默认）", () => {
    render(<MessageList items={[user(), stage, read, bash, final, result]} />);
    expect(screen.getByText("阶段回复")).toBeInTheDocument();
    expect(screen.getByText("最终答案")).toBeInTheDocument();
  });

  // 过渡正文是过程的一部分：过程展开着的时候它必须看得见，收起才随过程一起藏起来。
  // 无条件藏掉的话，点开收起行只找回思考与工具，那段正文再也见不到（DSH 里它是随过程
  // 一起进出的）。
  it("点开收起行：过渡正文随过程一起回来，收起时再一起藏起来", () => {
    setFoldedReplies("final");
    render(<MessageList items={[user(), stage, read, bash, final, result]} />);
    // 默认「完成时收起」：过程与过渡正文一起藏起来，只剩最终回答。
    expect(screen.queryByText("阶段回复")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
    expect(screen.getByText("阶段回复")).toBeInTheDocument();
    expect(screen.getByText("最终答案")).toBeInTheDocument();

    // 再点一次收起来，过渡正文跟着消失。
    fireEvent.click(screen.getByRole("button", { name: /已完成/ }));
    expect(screen.queryByText("阶段回复")).toBeNull();
    expect(screen.getByText("最终答案")).toBeInTheDocument();
  });

  // 没有过程的轮没有「已完成」那一行可点，收起行不存在 → 过渡正文藏了就无处可寻。
  it("没有过程的轮不隐藏过渡正文（没有收起行可以点开）", () => {
    setFoldedReplies("final");
    const items: Item[] = [
      user(),
      { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "上半句", streaming: false },
      { id: "a2", seq: 0, ts: 0, kind: "assistant", text: "下半句", streaming: false },
      result,
    ];
    render(<MessageList items={items} />);
    expect(screen.getByText("上半句")).toBeInTheDocument();
    expect(screen.getByText("下半句")).toBeInTheDocument();
  });

  it("仍有过程在跑时，阶段回复不消失", () => {
    setFoldedReplies("final");
    setSessionRunning(true);
    render(<MessageList items={[user(), stage, read, bash]} />);
    expect(screen.getByText("阶段回复")).toBeInTheDocument();
  });

  it("下次发送时收起：最新一轮完成后阶段回复仍然保留，发下一条才隐去", () => {
    setFoldedReplies("final");
    setCollapseTiming("onNextSend");
    const items = [user(), stage, read, bash, final, result];
    const { rerender } = render(<MessageList items={items} />);
    expect(screen.getByText("阶段回复")).toBeInTheDocument();

    rerender(<MessageList items={[...items, { id: "u2", seq: 0, ts: 0, kind: "user", text: "下一问" }]} />);
    expect(screen.queryByText("阶段回复")).toBeNull();
    expect(screen.getByText("最终答案")).toBeInTheDocument();
  });
});

describe("成功回合的结尾", () => {
  it("不再单独挂一个耗时胶囊（耗时已经在回答下面那一行）", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问题" },
      { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "答案", streaming: false },
      { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 9000 },
    ];
    const { container } = render(<MessageList items={items} />);
    expect(container.textContent).not.toContain("9.0s");
  });
});

describe("被中断的回合", () => {
  it("中断标记渲染成一句「已中断」，不是一条用户消息", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "来点新闻" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "半截回答", streaming: false },
      { id: "i1", seq: 2, ts: 0, kind: "interrupt", marker: "[Request interrupted by user]", reason: "user" },
      { id: "r1", seq: 3, ts: 0, kind: "result", isError: false, subtype: "interrupt" },
    ];
    const { container } = render(<MessageList items={items} />);
    expect(screen.getByText("已中断")).toBeInTheDocument();
    // CLI 的原始标记不露出来，也不再有第二条用户气泡。
    expect(container.textContent).not.toContain("Request interrupted");
    expect(screen.getAllByText(/来点新闻/)).toHaveLength(1);
    // 中断不是失败：不出现「本轮出错」。
    expect(screen.queryByText("本轮出错")).toBeNull();
  });

  // 进程/会话被结束（重启、被回收）不是用户按的停止：恢复对话时 CLI 补写另一条标记。
  it("会话被动结束说「本轮未完成」，不说「已中断」", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "跑一下测试" },
      {
        id: "i1",
        seq: 1,
        ts: 0,
        kind: "interrupt",
        marker: "[Request interrupted: the session ended before this agent finished.]",
        reason: "session",
      },
    ];
    render(<MessageList items={items} />);
    expect(screen.getByText("会话已结束，本轮未完成")).toBeInTheDocument();
    expect(screen.queryByText("已中断")).toBeNull();
  });
});

describe("最终回答前面的分隔线", () => {
  /** 拿某个 item 那一行（渲染层把 id 挂在 data-item-id 上）。 */
  const rowOf = (id: string): HTMLElement => {
    const el = document.querySelector(`[data-item-id="${id}"]`);
    if (!el) throw new Error(`找不到 ${id} 那一行`);
    return el as HTMLElement;
  };

  it("跨过思考与工具之后的那段正文带分隔线，过渡正文不带", () => {
    setProcessView("detailed"); // 详细档一步一行，不折成过程组，便于逐行断言
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "看一下这个文件" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "我先读一下。", streaming: false },
      { id: "t1", seq: 2, ts: 0, kind: "thinking", text: "需要先看内容" },
      { id: "b1", seq: 3, ts: 0, kind: "tool", toolUseId: "b1", name: "Read", input: {}, result: "ok" },
      { id: "a2", seq: 4, ts: 0, kind: "assistant", text: "结论是这样的。", streaming: false },
    ];
    render(<MessageList items={items} />);

    expect(rowOf("a1").className).not.toContain("border-t");
    expect(rowOf("a2").className).toContain("border-t");
    // 分隔线用主题色：和「已完成」下面那条是同一类边界（过程 / 结论的分界）。
    expect(rowOf("a2").className).toContain("border-brand/60");
  });

  // 折叠之后过渡正文全部连在一起：逐段加线就是满屏横线（实测截图复现过）。
  it("多段过渡正文只给最终回答画一条，中间那些不带线", () => {
    setProcessView("detailed");
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "做一下" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "现在实现。", streaming: false },
      { id: "t1", seq: 2, ts: 0, kind: "thinking", text: "想一下" },
      { id: "a2", seq: 3, ts: 0, kind: "assistant", text: "先看容器布局。", streaming: false },
      { id: "b1", seq: 4, ts: 0, kind: "tool", toolUseId: "b1", name: "Bash", input: {}, result: "ok" },
      { id: "a3", seq: 5, ts: 0, kind: "assistant", text: "现在补测试。", streaming: false },
      { id: "t2", seq: 6, ts: 0, kind: "thinking", text: "再想一下" },
      { id: "a4", seq: 7, ts: 0, kind: "assistant", text: "全部完成。", streaming: false },
    ];
    render(<MessageList items={items} />);

    // 中间那些过渡正文都不带线。
    expect(rowOf("a1").className).not.toContain("border-t");
    expect(rowOf("a2").className).not.toContain("border-t");
    expect(rowOf("a3").className).not.toContain("border-t");
    // 只有最终回答带。
    expect(rowOf("a4").className).toContain("border-t");
  });

  it("中间没跨过过程时不加线（上游把一条回复拆成多块）", () => {
    setProcessView("detailed");
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "在吗" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "在的，", streaming: false },
      { id: "a2", seq: 2, ts: 0, kind: "assistant", text: "你说。", streaming: false },
    ];
    render(<MessageList items={items} />);
    expect(rowOf("a1").className).not.toContain("border-t");
    expect(rowOf("a2").className).not.toContain("border-t");
  });

  // 跑到一半时最后一段正文只是「此刻说到哪」：按它画线，线会先挂在过渡正文上
  // （截图里那道压在思考过程上方的横线），等真正的结论来了又跳下去。
  it("一轮还没结束时一条线都不画，收尾之后才画在最终回答前面", () => {
    setProcessView("detailed");
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "做一下" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "我先看一下。", streaming: false },
      { id: "t1", seq: 2, ts: 0, kind: "thinking", text: "想一下" },
      { id: "a2", seq: 3, ts: 0, kind: "assistant", text: "还在改。", streaming: true },
    ];
    setSessionRunning(true);
    const { unmount } = render(<MessageList items={items} />);
    expect(rowOf("a1").className).not.toContain("border-t");
    expect(rowOf("a2").className).not.toContain("border-t");

    // 回合收尾（result 到达 / 会话空闲）之后，最终回答前面才出现那一条。
    unmount();
    setSessionRunning(false);
    const done: Item[] = [...items.slice(0, 3), { ...items[3], streaming: false } as Item];
    render(<MessageList items={done} />);
    expect(rowOf("a1").className).not.toContain("border-t");
    expect(rowOf("a2").className).toContain("border-t");
  });

  it("纯问答（没有任何过程）不会多出分隔线", () => {
    setProcessView("detailed");
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "1+1" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "2", streaming: false },
    ];
    render(<MessageList items={items} />);
    expect(rowOf("a1").className).not.toContain("border-t");
  });
});

// 没做完的轮（用户按 Esc / 出错）**没有最终回答**：最后那段正文是「按停止时写到哪」。
// 三条口径一起钉住（对齐 DSH 的 `turnProcessAlwaysOpen`）：
//   ① 不给它画「过程 → 结论」的分隔线；
//   ② 过程不收起来，收起行只剩「已停止」这句话、不是按钮；
//   ③ 「仅最终回答」档下过渡正文照常可见（否则只剩一句被打断的半截话）。
describe("被中断的轮不按「有结论」排版", () => {
  /** 用户按 Esc：过渡正文 → 思考 → 工具 → 半截正文 → 中断标记 → result(interrupt)。 */
  const interrupted: Item[] = [
    { id: "u1", seq: 0, ts: 0, kind: "user", text: "来点新闻" },
    { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "我先搜一下", streaming: false },
    { id: "t1", seq: 2, ts: 0, kind: "thinking", text: "想一下" },
    { id: "b1", seq: 3, ts: 0, kind: "tool", toolUseId: "b1", name: "Bash", input: {}, result: "ok" },
    { id: "a2", seq: 4, ts: 0, kind: "assistant", text: "国内要闻有", streaming: false },
    { id: "i1", seq: 5, ts: 0, kind: "interrupt", marker: "[Request interrupted by user]", reason: "user" },
    { id: "r1", seq: 6, ts: 0, kind: "result", isError: false, subtype: "interrupt" },
  ];

  it("最后那段正文前面不画分隔线", () => {
    setProcessView("detailed");
    const { container } = render(<MessageList items={interrupted} />);
    const row = container.querySelector('[data-item-id="a2"]') as HTMLElement;
    expect(row.className).not.toContain("border-t");
  });

  it("收起行写「已停止」，且不是可点的按钮", () => {
    render(<MessageList items={interrupted} />);
    const label = screen.getByText("已停止");
    expect(label).toBeInTheDocument();
    // 收不起来：这一行不是按钮、没有箭头（过程必须一直摊着）。
    expect(label.closest("button")).toBeNull();
    // 过程本身照常铺开（思考与工具都在）。
    expect(screen.getByText("想一下")).toBeInTheDocument();
  });

  it("「仅最终回答」档下过渡正文照常可见", () => {
    setFoldedReplies("final");
    render(<MessageList items={interrupted} />);
    // 过程没收起 ⇒ 一条都不藏：只剩半句话会让人看不懂发生了什么。
    expect(screen.getByText("我先搜一下")).toBeInTheDocument();
    expect(screen.getByText("国内要闻有")).toBeInTheDocument();
  });

  // 转录回放里没有 result 行：刷新之后同一轮也必须还是「已停止」，不能退回「已完成」。
  it("刷新之后（转录里没有 result 行）仍写「已停止」", () => {
    const replay = interrupted.filter((it) => it.kind !== "result");
    render(<MessageList items={replay} />);
    expect(screen.getByText("已停止")).toBeInTheDocument();
    expect(screen.queryByText(/已完成/)).toBeNull();
  });
});

// 轮末用量（「14:23 · 本轮 18.1K tok」）的挂载位置：
//   - 正常收尾的轮挂在**最后一条回答**下面（`AssistantBubble`）；
//   - 没有正常结论的轮（被中断 / 出错）挂在**轮末**——那时最后一段正文是「按停止时写到哪」，
//     徽标留在它下面等于说「这段半截话是结论，它花了 18.1K tok」（用户截图报过）。
// 口径与 DSH 一致：它的时间与用量都在 turn-tail 那一行上，从不贴在回复气泡下面。
describe("轮末用量的挂载位置", () => {
  const badge = {
    durationMs: 21_000,
    usage: { contextTokens: 9_000, turnInputTokens: 17_000, outputTokens: 1_100 },
  };
  /** 徽标所在的元素，以及它挂在哪条 item 行里（轮末那一份没有 `data-item-id`）。 */
  const badgeOf = (container: HTMLElement) => {
    const el = [...container.querySelectorAll("span")].find((n) => n.textContent?.includes("本轮"));
    if (!el) throw new Error("找不到轮末用量徽标");
    return { el, row: el.closest("[data-item-id]")?.getAttribute("data-item-id") ?? null };
  };

  it("正常收尾：挂在最后一条回答下面", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "跑一下测试" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "我先跑测试", streaming: false },
      { id: "b1", seq: 2, ts: 0, kind: "tool", toolUseId: "b1", name: "Bash", input: { command: "x" }, result: "ok" },
      { id: "a2", seq: 3, ts: 0, kind: "assistant", text: "全部通过", streaming: false, turn: badge },
      { id: "r1", seq: 4, ts: 0, kind: "result", durationMs: 21_000 },
    ];
    const { container } = render(<MessageList items={items} />);
    expect(badgeOf(container).row).toBe("a2");
  });

  // 用户截图那一次的形状：过渡正文 → 三次联网搜索 → 中断（没有第二段正文）。
  it("被中断：挂在轮末，不挂在最后那段正文下面", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "来点新闻" },
      {
        id: "a1",
        seq: 1,
        ts: 0,
        kind: "assistant",
        text: "我先抓取当前的几类热点新闻",
        streaming: false,
        turn: badge,
      },
      { id: "b1", seq: 2, ts: 0, kind: "tool", toolUseId: "b1", name: "WebSearch", input: {}, result: "ok" },
      { id: "i1", seq: 3, ts: 0, kind: "interrupt", marker: "[Request interrupted by user]", reason: "user" },
      { id: "r1", seq: 4, ts: 0, kind: "result", isError: false, subtype: "interrupt" },
    ];
    const { container } = render(<MessageList items={items} />);
    const { el, row } = badgeOf(container);
    expect(row).toBeNull(); // 轮末那一行，不属于任何一条消息
    expect(el.textContent).toContain("本轮 18.1K tok");
    // 它排在「已中断」之后（这一轮的最后一行）。
    const interruptRow = container.querySelector('[data-item-id="i1"]') as HTMLElement;
    expect(interruptRow.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("被打断的半截正文之后也一样：徽标不在 a2 下面", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "来点新闻" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "我先搜一下", streaming: false },
      { id: "b1", seq: 2, ts: 0, kind: "tool", toolUseId: "b1", name: "Bash", input: {}, result: "ok" },
      { id: "a2", seq: 3, ts: 0, kind: "assistant", text: "国内要闻有", streaming: false, turn: badge },
      { id: "i1", seq: 4, ts: 0, kind: "interrupt", marker: "[Request interrupted by user]", reason: "user" },
      { id: "r1", seq: 5, ts: 0, kind: "result", isError: false, subtype: "interrupt" },
    ];
    const { container } = render(<MessageList items={items} />);
    expect(badgeOf(container).row).toBeNull();
  });

  it("出错轮同样挂在轮末（不是「本轮出错」旁边那条回答下面）", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "跑一下" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "我试试", streaming: false, turn: badge },
      { id: "b1", seq: 2, ts: 0, kind: "tool", toolUseId: "b1", name: "Bash", input: { command: "x" }, result: "ok" },
      { id: "r1", seq: 3, ts: 0, kind: "result", isError: true, subtype: "error_during_execution", text: "boom" },
    ];
    const { container } = render(<MessageList items={items} />);
    expect(badgeOf(container).row).toBeNull();
    expect(screen.getByText("本轮出错")).toBeInTheDocument();
  });

  // 一轮里没有带用量的回答（纯工具回合）时不该冒一个空行出来。
  it("这一轮没有用量时不画轮末那一行", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "跑一下" },
      { id: "b1", seq: 1, ts: 0, kind: "tool", toolUseId: "b1", name: "Bash", input: { command: "x" }, result: "ok" },
      { id: "i1", seq: 2, ts: 0, kind: "interrupt", marker: "[Request interrupted by user]", reason: "user" },
      { id: "r1", seq: 3, ts: 0, kind: "result", isError: false, subtype: "interrupt" },
    ];
    const { container } = render(<MessageList items={items} />);
    expect(container.textContent).not.toContain("本轮");
  });

  // 还在跑的轮：轮末那一行也不画（数字只是「到此刻为止」的累计）。
  it("还没收尾的轮两边都不画", () => {
    setSessionRunning(true);
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "跑一下" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "我在跑", streaming: false, turn: badge },
      { id: "b1", seq: 2, ts: 0, kind: "tool", toolUseId: "b1", name: "Bash", input: { command: "x" } },
    ];
    const { container } = render(<MessageList items={items} />);
    expect(container.textContent).not.toContain("本轮");
  });
});

// 中断 / 出错轮的**动作行**（复制 / 分叉 / 时间 · 用量）也要移到轮末。
// 对齐 DSH：助手正文根本没有动作行，复制 / 分叉 / 时间 / 用量都在 `turn-tail` 上，
// 中断轮照样有——只是**分叉置灰**（`atSeq` 指向被打断的那半句，分叉出来是一段
// 本来就截断的对话，不是可续的起点）。
describe("中断轮的动作行在轮末", () => {
  /** 用户截图那一次的形状：过渡正文 → 搜索 → 半截正文 → 中断（正文都带 row，可回放）。 */
  const interrupted: Item[] = [
    { id: "u1", seq: 0, ts: 0, kind: "user", text: "来点新闻" },
    { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "我先抓取热点", streaming: false, row: 2 },
    { id: "b1", seq: 2, ts: 0, kind: "tool", toolUseId: "b1", name: "WebSearch", input: { query: "热点" }, result: "ok", row: 3 },
    { id: "a2", seq: 3, ts: 0, kind: "assistant", text: "总结如下", streaming: false, row: 4 },
    { id: "i1", seq: 4, ts: 0, kind: "interrupt", marker: "[Request interrupted by user]", reason: "user" },
    { id: "r1", seq: 5, ts: 0, kind: "result", isError: false, subtype: "interrupt" },
  ];

  it("正文下面不再挂动作行", () => {
    const { container } = render(<MessageList items={interrupted} />);
    const row = container.querySelector('[data-item-id="a2"]') as HTMLElement;
    // 复制 / 分叉都不在那段正文所在的行里。
    expect(row.querySelector('button[aria-label="复制回复"]')).toBeNull();
    expect(row.querySelector('button[aria-label="从这条回复分叉"]')).toBeNull();
  });

  it("复制按钮移到轮末，复制的是整轮正文", () => {
    const { container } = render(<MessageList items={interrupted} />);
    const copy = screen.getByRole("button", { name: "复制回复" });
    // 不在任何一条消息行里（轮末那一行没有 `data-item-id`）。
    expect(copy.closest("[data-item-id]")).toBeNull();
    // 它排在「已中断」之后（这一轮的最后一行）。
    const interruptRow = container.querySelector('[data-item-id="i1"]') as HTMLElement;
    expect(interruptRow.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // 置灰而不是藏起来：藏掉的话用户只会以为「这条回答没有分叉入口」，不知道是
  // 这一轮的性质决定的（DSH 的 `branchUnavailable` 同一条）。
  it("分叉按钮画出来但置灰，并给出原因", () => {
    render(<MessageList items={interrupted} />);
    const fork = screen.getByRole("button", { name: "从这条回复分叉" });
    expect(fork).toHaveAttribute("aria-disabled", "true");
    expect(fork.className).toContain("opacity-40");
    expect(fork.getAttribute("title")).toBe("仅可从已完成轮次的最后一条消息分支");
    // 点不动。
    const onFork = vi.fn();
    fireEvent.click(fork);
    expect(onFork).not.toHaveBeenCalled();
  });

  it("正常收尾的轮：动作行仍在回答下面，分叉可点", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "跑一下" },
      { id: "a1", seq: 1, ts: 0, kind: "assistant", text: "开始", streaming: false, row: 1 },
      { id: "b1", seq: 2, ts: 0, kind: "tool", toolUseId: "b1", name: "Bash", input: { command: "x" }, result: "ok" },
      { id: "a2", seq: 3, ts: 0, kind: "assistant", text: "全部通过", streaming: false, row: 3 },
      { id: "r1", seq: 4, ts: 0, kind: "result", durationMs: 21_000 },
    ];
    const { container } = render(<MessageList items={items} />);
    const row = container.querySelector('[data-item-id="a2"]') as HTMLElement;
    const fork = within(row).getByRole("button", { name: "从这条回复分叉" });
    expect(fork).not.toHaveAttribute("aria-disabled");
  });

  // **画不画和点不点得动是两件事**：实时刚打断时正文还没落盘（没有 `row`，算不出
  // 分叉点），但这一轮无论如何都不该分叉。按「算不算得出分叉点」决定画不画，同一轮
  // 在实时与刷新后就是两种长相（实测：实时没有按钮、刷新后一颗灰按钮）。
  it("实时还没落盘（没有 row）也画置灰的分叉按钮", () => {
    const liveNoRow: Item[] = interrupted.map((it) =>
      it.kind === "assistant" ? ({ ...it, row: undefined } as Item) : it,
    );
    render(<MessageList items={liveNoRow} />);
    const fork = screen.getByRole("button", { name: "从这条回复分叉" });
    expect(fork).toHaveAttribute("aria-disabled", "true");
    // 复制照常给（它不依赖行号）。
    expect(screen.getByRole("button", { name: "复制回复" })).toBeInTheDocument();
  });

  // 子代理面板（`forkable=false` → 不传 onFork）连灰按钮都不画：那里没有「分叉」这件事。
  it("不分叉的场景（子代理面板）不画那颗按钮", () => {
    render(<MessageList items={interrupted} forkable={false} />);
    expect(screen.queryByRole("button", { name: "从这条回复分叉" })).toBeNull();
  });
});

// 右侧栏「轨迹」点某一步：请求走 store，由 MessageList 展开窗口/收起轮并滚过去。
// 这里钉住最容易坏的那一段——目标在「最近 N 条」窗口外时必须先扩窗口，
// 否则 querySelector 找不到元素，点击看起来毫无反应。
describe("轨迹面板的跳转请求", () => {
  it("目标在窗口外时先扩大窗口再滚过去", async () => {
    const items = Array.from({ length: 200 }, (_, i) =>
      i % 2 === 0 ? userItem(i) : assistantItem(i),
    );
    useAppStore.setState({ scrollRequest: null });
    render(<MessageList items={items} resetKey="jump" />);
    // 窗口只渲染最近 80 条：最早那条一开始不在 DOM 里。
    expect(screen.queryByText("消息 0")).not.toBeInTheDocument();
    act(() => {
      useAppStore.getState().requestScrollToItem("u0");
    });
    // 扩窗口是异步的（状态 → render → layout effect），等它落下来。
    expect(await screen.findByText("消息 0")).toBeInTheDocument();
  });
});

// 轨迹里点一个**工具步骤**：在简洁档里它折在过程组里，组收起时子行没有 DOM。
// 以前只有非过程行带 `data-item-id`，于是跳转永远找不到目标、两次重试后退到轮头
// （用户消息）——看起来像点错了。组根现在带一份 id 清单作为兜底锚点。
describe("轨迹跳转落在过程组上", () => {
  it("过程组收起时也能定位到它，不退到轮头", async () => {
    setProcessView("concise");
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "跑一下" },
      { id: "t1", seq: 1, ts: 0, kind: "tool", toolUseId: "tu1", name: "Bash", input: { command: "ls" }, result: "a" } as Item,
      { id: "t2", seq: 2, ts: 0, kind: "tool", toolUseId: "tu2", name: "Bash", input: { command: "pwd" }, result: "/w" } as Item,
      { id: "a1", seq: 3, ts: 0, kind: "assistant", text: "好了", streaming: false },
    ];
    useAppStore.setState({ scrollRequest: null });
    const { container } = render(<MessageList items={items} resetKey="jump-process" />);
    sizedScroller();

    act(() => {
      useAppStore.getState().requestScrollToItem("t1");
    });
    // 展开这一轮之后组还在（简洁档默认收起）：子行没有 DOM，但组根带 id 清单。
    await act(async () => {});
    expect(container.querySelector('[data-item-id="t1"]')).toBeNull();
    expect(container.querySelector('[data-item-ids~="t1"]')).not.toBeNull();

    const scroller = screen.getByTestId("message-scroller") as HTMLElement;
    const spy = scroller.scrollTo as unknown as ReturnType<typeof vi.fn>;
    expect(spy).toHaveBeenCalled();
  });
});

/**
 * 本轮文件变动卡片（参照 DSH 的 turn-tail 改动卡）：
 * 挂在**轮末**，且与「过程收起」无关——它是这一轮的结果，不是过程。
 */
describe("本轮文件变动卡片", () => {
  function editTurn(): Item[] {
    return [
      userItem(1),
      {
        id: "t1",
        seq: 1,
        ts: 0,
        kind: "tool",
        toolUseId: "tu1",
        name: "Edit",
        input: { file_path: "/w/a.ts", old_string: "a", new_string: "a\nb" },
        result: "ok",
        doneAt: 1,
      } as Item,
      assistantItem(2),
    ];
  }

  it("轮结束且改过文件：卡片出现在这一轮末尾，整轮过程收起时也还在", () => {
    render(<MessageList items={editTurn()} />);
    expect(screen.getByText("已编辑 a.ts")).toBeInTheDocument();
    // 默认（onComplete）收起了这一轮的过程，卡片不受影响。
    expect(screen.getByText(/已完成/)).toBeInTheDocument();
  });

  it("这一轮还在跑就不画：计数每步都在变", () => {
    setSessionRunning(true);
    render(<MessageList items={editTurn()} />);
    expect(screen.queryByText(/已编辑/)).toBeNull();
  });

  it("子代理面板（changedFiles=false）不画：同一批改动已经算进主轮", () => {
    render(<MessageList items={editTurn()} changedFiles={false} />);
    expect(screen.queryByText(/已编辑/)).toBeNull();
  });

  it("轮中写过、结束时已删掉的文件不进卡（stat 404）", async () => {
    const { ApiError } = await import("../../lib/runtime");
    statProbe.mockImplementation(async (path: string) => {
      // 探针文件已删除；a.ts 还在。
      if (path.includes("probe.sh")) throw new ApiError(404, "文件不存在", null);
      return {};
    });
    const items: Item[] = [
      userItem(1),
      {
        id: "t1",
        seq: 1,
        ts: 0,
        kind: "tool",
        toolUseId: "tu1",
        name: "Edit",
        input: { file_path: "/w/a.ts", old_string: "a", new_string: "a\nb" },
        result: "ok",
        doneAt: 1,
      } as Item,
      {
        id: "t2",
        seq: 2,
        ts: 0,
        kind: "tool",
        toolUseId: "tu2",
        name: "Write",
        input: { file_path: "/w/probe.sh", content: "echo hi\n" },
        result: "ok",
        doneAt: 2,
      } as Item,
      assistantItem(3),
    ];
    const { container } = render(<MessageList items={items} />);
    // 先按工具调用画出来（两个文件），stat 回来之后只剩 a.ts。
    expect(screen.getByText("已编辑 2 个文件")).toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
    const card = container.querySelector("[data-changed-files]")!;
    expect(within(card as HTMLElement).queryByText(/probe\.sh/)).toBeNull();
    expect(screen.getByText("已编辑 a.ts")).toBeInTheDocument();
  });

  it("git 侧结果可用时以它为准：Bash 改出来的文件也进卡", async () => {
    statProbe.mockImplementation(async (path: string) => {
      if (path.includes("/api/session/turn-changes")) {
        return {
          available: true,
          root: "/w",
          changes: {
            files: [
              { path: "/w/a.ts", display: "a.ts", added: 1, removed: 0 },
              { path: "/w/bash.ts", display: "bash.ts", added: 2, removed: 0, created: true },
            ],
            total: 2,
            added: 3,
            removed: 0,
            created: 1,
            cwd: "/w",
          },
        };
      }
      return {};
    });
    render(<MessageList items={editTurn()} />);
    // 工具调用只看到一个 a.ts；git 结果回来之后换成完整的两个文件。
    expect(screen.getByText("已编辑 a.ts")).toBeInTheDocument();
    expect(await screen.findByText("已编辑 2 个文件")).toBeInTheDocument();
    expect(screen.getByText("bash.ts")).toBeInTheDocument();
  });

  it("交付声明单独一张卡，与改动卡上下排", () => {
    const items: Item[] = [
      userItem(1),
      {
        id: "t1",
        seq: 1,
        ts: 0,
        kind: "tool",
        toolUseId: "tu1",
        name: "Edit",
        input: { file_path: "/w/a.ts", old_string: "a", new_string: "a\nb" },
        result: "ok",
        doneAt: 1,
      } as Item,
      {
        id: "t2",
        seq: 2,
        ts: 0,
        kind: "tool",
        toolUseId: "tu2",
        name: "mcp__ccweb__present_files",
        input: { files: [{ path: "/w/out/账单.xlsx", description: "本月账单" }] },
        result: "已声明以下文件为本轮交付",
        doneAt: 2,
      } as Item,
      assistantItem(3),
    ];
    const { container } = render(<MessageList items={items} />);
    // 两张卡都在，且改动卡在前、交付卡在后。
    expect(screen.getByText("已编辑 a.ts")).toBeInTheDocument();
    expect(screen.getByText("交付 1 个文件")).toBeInTheDocument();
    const changed = container.querySelector("[data-changed-files]")!;
    const delivered = container.querySelector("[data-delivered-files]")!;
    expect(changed.compareDocumentPosition(delivered) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("只声明交付、没改文件时只画交付卡", () => {
    const items: Item[] = [
      userItem(1),
      {
        id: "t1",
        seq: 1,
        ts: 0,
        kind: "tool",
        toolUseId: "tu1",
        name: "mcp__ccweb__present_files",
        input: { files: [{ path: "/w/out/a.pptx" }] },
        result: "ok",
        doneAt: 1,
      } as Item,
      assistantItem(2),
    ];
    const { container } = render(<MessageList items={items} />);
    expect(screen.getByText("交付 1 个文件")).toBeInTheDocument();
    expect(container.querySelector("[data-changed-files]")).toBeNull();
  });

  it("最新一轮已结束：点编辑路径打开本轮改动 diff，不打开当前文件", async () => {
    statProbe.mockImplementation(async (path: string) => {
      if (path.includes("/api/session/turn-changes")) {
        return {
          available: true,
          root: "/w",
          changes: {
            files: [{ path: "/w/a.ts", display: "a.ts", added: 1, removed: 0 }],
            total: 1,
            added: 1,
            removed: 0,
            created: 0,
            cwd: "/w",
          },
        };
      }
      return {};
    });
    const openReview = vi.fn();
    const openEditDiff = vi.fn();
    render(
      <OpenReviewContext.Provider value={openReview}>
        <ToolEditDiffContext.Provider value={openEditDiff}>
          <MessageList items={editTurn()} cwd="/w" />
        </ToolEditDiffContext.Provider>
      </OpenReviewContext.Provider>,
    );
    // 后端摘要回来之后，编辑行的路径从「打开当前文件」切到「查看本轮改动」。
    const link = await screen.findByRole("button", { name: "查看 a.ts 的本轮改动" });
    fireEvent.click(link);
    expect(openReview).toHaveBeenCalledWith("s1", "/w/a.ts");
    expect(openEditDiff).not.toHaveBeenCalled();
  });

  it("历史轮的编辑路径打开本次调用补丁（不是当前磁盘文件）", async () => {
    statProbe.mockImplementation(async (path: string) => {
      if (path.includes("/api/session/turn-changes")) {
        return { available: true, changes: null };
      }
      return {};
    });
    const openReview = vi.fn();
    const openEditDiff = vi.fn();
    const openFile = vi.fn();
    render(
      <OpenReviewContext.Provider value={openReview}>
        <ToolEditDiffContext.Provider value={openEditDiff}>
          <ToolOpenFileContext.Provider value={openFile}>
            <MessageList
              items={[
                ...editTurn(),
                { id: "u2", seq: 9, ts: 0, kind: "user", text: "继续" },
                assistantItem(10),
              ]}
              cwd="/w"
            />
          </ToolOpenFileContext.Provider>
        </ToolEditDiffContext.Provider>
      </OpenReviewContext.Provider>,
    );
    const link = await screen.findByRole("button", { name: "查看 a.ts 的本次改动" });
    fireEvent.click(link);
    expect(openEditDiff).toHaveBeenCalledWith("s1", {
      toolUseId: "tu1",
      itemId: "t1",
      path: "/w/a.ts",
    });
    expect(openReview).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("这一轮还在跑也不跳本轮改动（半截 diff 不能冻死），改走本次调用补丁", async () => {
    setSessionRunning(true);
    const openReview = vi.fn();
    const openEditDiff = vi.fn();
    const openFile = vi.fn();
    render(
      <OpenReviewContext.Provider value={openReview}>
        <ToolEditDiffContext.Provider value={openEditDiff}>
          <ToolOpenFileContext.Provider value={openFile}>
            <MessageList items={editTurn()} cwd="/w" />
          </ToolOpenFileContext.Provider>
        </ToolEditDiffContext.Provider>
      </OpenReviewContext.Provider>,
    );
    const link = await screen.findByRole("button", { name: "查看 a.ts 的本次改动" });
    fireEvent.click(link);
    expect(openEditDiff).toHaveBeenCalledWith("s1", {
      toolUseId: "tu1",
      itemId: "t1",
      path: "/w/a.ts",
    });
    expect(openReview).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("历史轮不画：卡片只属于最新一轮", () => {
    // 第一轮改过文件，但它已经不是「本轮」——卡片点开只能看到当前磁盘上的文件，
    // 不是那一轮的快照，所以整张卡不出现（那一轮的补丁在它自己的 Edit 卡片里）。
    render(
      <MessageList
        items={[
          ...editTurn(),
          { id: "u2", seq: 9, ts: 0, kind: "user", text: "继续" },
          { id: "a2", seq: 10, ts: 0, kind: "assistant", text: "好", streaming: false },
        ]}
      />,
    );
    expect(screen.queryByText(/已编辑/)).toBeNull();
  });
});

/**
 * 进入一条**还在跑**的对话时，尾轮必须从第一帧就按「进行中」渲染。
 *
 * 根因：`running` 只读 `states[sid]`，而它在 `session.snapshot` 之后才有值。
 * 转录回放到渲染这段窗口里它是空的 → `turnSpans(items, false)` 把尾轮判成
 * 「会话空闲 ⇒ 历史轮次 ⇒ 已结束」（回放里没有 result 行，这是它唯一的判据），
 * 于是收起行「已完成」与本轮改动卡闪一下，等快照到了再推翻。
 */
describe("进入进行中的对话（states 还没同步）", () => {
  function runningTurn(): Item[] {
    return [
      userItem(1),
      { id: "t1", seq: 1, ts: 0, kind: "thinking", text: "在看代码" },
      {
        id: "t2",
        seq: 2,
        ts: 0,
        kind: "tool",
        toolUseId: "tu2",
        name: "Edit",
        input: { file_path: "/w/a.ts", old_string: "a", new_string: "a\nb" },
      } as Item,
      assistantItem(3),
    ];
  }

  it("states 缺席但 sessions 说 busy：不许出现「已完成」", () => {
    useAppStore.setState({
      activeId: "s1",
      states: {},
      sessions: [{ id: "s1", cwd: "/w", state: "busy" }],
    });
    render(<MessageList items={runningTurn()} />);
    expect(screen.queryByRole("button", { name: /已完成/ })).toBeNull();
  });

  it("states 缺席但 sessions 说 busy：不许画本轮改动卡", () => {
    useAppStore.setState({
      activeId: "s1",
      states: {},
      sessions: [{ id: "s1", cwd: "/w", state: "busy" }],
    });
    render(<MessageList items={runningTurn()} />);
    expect(screen.queryByText(/已编辑/)).toBeNull();
  });
});
