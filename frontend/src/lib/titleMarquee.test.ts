import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MIN_TITLE_REVEAL_PX,
  TITLE_SCROLL_PX_PER_MS,
  cancelTitleScroll,
  revealDuration,
  revealOffset,
  startTitleScroll,
} from "./titleMarquee";

describe("revealOffset", () => {
  it("没有溢出时不动", () => {
    expect(revealOffset(100, 100)).toBe(0);
    expect(revealOffset(90, 100)).toBe(0);
  });

  // 只差几个像素时滚动看起来像抖动，不是「露出尾部」。
  it("溢出不超过阈值不滚", () => {
    expect(revealOffset(100 + MIN_TITLE_REVEAL_PX, 100)).toBe(0);
    expect(revealOffset(100 + MIN_TITLE_REVEAL_PX + 1, 100)).toBe(MIN_TITLE_REVEAL_PX + 1);
  });

  it("正常溢出滚到尾部", () => {
    expect(revealOffset(220, 120)).toBe(100);
  });

  // 元素还没布局（jsdom、字体未加载）时拿到 NaN，不能把它当偏移量赋值出去。
  it("非法尺寸当作不用滚", () => {
    expect(revealOffset(Number.NaN, 100)).toBe(0);
    expect(revealOffset(100, Number.NaN)).toBe(0);
  });
});

describe("revealDuration", () => {
  // 用户报过「滚太快了」：浏览器版 `scroll-behavior: smooth` 的时长与距离无关，
  // 300px 也是几百毫秒甩到底。这里必须按距离算。
  it("时长与距离成正比", () => {
    expect(revealDuration(70)).toBeCloseTo(1000, 5);
    expect(revealDuration(140)).toBeCloseTo(2000, 5);
    expect(revealDuration(700) / revealDuration(70)).toBeCloseTo(10, 5);
  });

  it("速度就是常量本身", () => {
    expect(revealDuration(TITLE_SCROLL_PX_PER_MS * 1000)).toBeCloseTo(1000, 5);
  });

  // **不许封顶**：用户明确要求「不要因为标题长短变速度」。设时长上限就等于让
  // 长标题快进——同样是匀速算法，眼睛感受到的却是两种速度。
  it("很长的标题也不加速（不封顶）", () => {
    const long = 5000;
    expect(revealDuration(long)).toBeCloseTo(long / TITLE_SCROLL_PX_PER_MS, 5);
    // 每像素花的毫秒数恒定 —— 这才是「速度不变」的准确表述。
    expect(revealDuration(long) / long).toBeCloseTo(revealDuration(70) / 70, 10);
  });

  it("不值得滚时是 0", () => {
    expect(revealDuration(0)).toBe(0);
    expect(revealDuration(-5)).toBe(0);
    expect(revealDuration(Number.NaN)).toBe(0);
  });
});

describe("startTitleScroll", () => {
  let el: HTMLElement;
  let pending: Map<number, FrameRequestCallback>;
  let nextHandle: number;
  let now: number;

  beforeEach(() => {
    el = document.createElement("span");
    // jsdom 不实现 scrollLeft 的布局语义，但赋值/读回是可用的。
    el.scrollLeft = 0;
    pending = new Map();
    nextHandle = 1;
    now = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const handle = nextHandle++;
      pending.set(handle, cb);
      return handle;
    });
    // 真的要能把排队的回调摘掉，否则「取消之后不再推进」这条用例是假的。
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      pending.delete(handle);
    });
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** 推进一帧。 */
  const frame = (at: number) => {
    now = at;
    const queue = [...pending.values()];
    pending.clear();
    for (const cb of queue) cb(at);
  };

  it("按距离匀速推进，到尾部停住", () => {
    startTitleScroll(el, 140);
    expect(pending.size).toBe(1);

    frame(1000); // 一半时长
    expect(el.scrollLeft).toBeCloseTo(70, 0);

    frame(2000); // 到点
    expect(el.scrollLeft).toBeCloseTo(140, 0);
    // 到尾部之后不再排新帧（否则会一直空转）。
    expect(pending.size).toBe(0);
  });

  // 从当前位置续滚（上一次没滚完就被重新触发）：不能跳回开头，也不能因为
  // 「整段距离」重新计时而变慢——时长按**还要走多远**算。
  it("从当前偏移继续，不跳回开头", () => {
    el.scrollLeft = 30;
    startTitleScroll(el, 130);
    // 还要走 100px（1428ms），走到 1000ms 时约 70px → 30 + 70。
    frame(1000);
    expect(el.scrollLeft).toBeCloseTo(100, 0);
    frame(1429);
    expect(el.scrollLeft).toBeCloseTo(130, 0);
  });

  it("已经到尾部时不再排帧", () => {
    el.scrollLeft = 100;
    startTitleScroll(el, 100);
    expect(pending.size).toBe(0);
  });

  // 系统的「减少动态效果」要的是能读到，不是动画。
  it("prefers-reduced-motion 时直接跳到尾部", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    startTitleScroll(el, 120);
    expect(el.scrollLeft).toBe(120);
    expect(pending.size).toBe(0);
  });

  // 重新触发（比如指针在这一行上又动了）时，旧的那条帧循环必须停掉，
  // 否则两个循环会互相拉扯同一个 scrollLeft。
  it("重复调用会取消上一次的滚动", () => {
    startTitleScroll(el, 200);
    startTitleScroll(el, 300);
    // 只剩一个在排。
    expect(pending.size).toBe(1);
    frame(1000);
    expect(el.scrollLeft).toBeGreaterThan(0);
    expect(el.scrollLeft).toBeLessThan(300);
  });

  it("cancelTitleScroll 之后不再推进", () => {
    startTitleScroll(el, 300);
    cancelTitleScroll(el);
    expect(pending.size).toBe(0);
    const before = el.scrollLeft;
    frame(5000);
    expect(el.scrollLeft).toBe(before);
  });
});
