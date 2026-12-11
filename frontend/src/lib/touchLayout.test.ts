import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { TOUCH_LAYOUT_QUERY, isTouchLayout, useTouchLayout } from "./touchLayout";

type Listener = () => void;

/** jsdom 没有真实的媒体查询：给一个能手动翻的替身。 */
function stubMedia(matches: boolean) {
  const listeners = new Set<Listener>();
  const query = {
    matches,
    media: TOUCH_LAYOUT_QUERY,
    onchange: null,
    addEventListener: (_: string, fn: Listener) => listeners.add(fn),
    removeEventListener: (_: string, fn: Listener) => listeners.delete(fn),
    addListener: (fn: Listener) => listeners.add(fn),
    removeListener: (fn: Listener) => listeners.delete(fn),
    dispatchEvent: () => true,
  };
  window.matchMedia = (() => query) as unknown as Window["matchMedia"];
  return {
    query,
    fire(next: boolean) {
      query.matches = next;
      for (const fn of listeners) fn();
    },
  };
}

const realMatchMedia = window.matchMedia;

afterEach(() => {
  window.matchMedia = realMatchMedia;
  vi.unstubAllGlobals();
});

describe("触屏布局判定", () => {
  it("粗指针 / 窄视口命中时按触屏布局渲染", () => {
    stubMedia(true);
    expect(isTouchLayout()).toBe(true);
  });

  it("宽视口 + 细指针 + 非触屏 UA → 桌面布局，不摆键栏", () => {
    stubMedia(false);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", maxTouchPoints: 0 });
    expect(isTouchLayout()).toBe(false);
  });

  it("iPad 接上触控板（pointer 变 fine）时靠 UA + maxTouchPoints 兜底", () => {
    // WebKit / Blink 在接上妙控键盘后把**主**指针改报成 (pointer: fine)，
    // `(hover: none) and (pointer: coarse)` 随即失效——大屏触屏上不能因此丢掉键栏。
    stubMedia(false);
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      maxTouchPoints: 5,
    });
    expect(isTouchLayout()).toBe(true);
  });

  it("真 Mac（UA 相同、maxTouchPoints 为 0）不算触屏", () => {
    stubMedia(false);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 });
    expect(isTouchLayout()).toBe(false);
  });

  it("matchMedia 缺席（jsdom / 极老内核）也不炸", () => {
    window.matchMedia = undefined as unknown as Window["matchMedia"];
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", maxTouchPoints: 0 });
    expect(isTouchLayout()).toBe(false);
  });
});

describe("useTouchLayout", () => {
  it("旋转屏幕 / 输入能力变化时跟着变，卸载后不再监听", () => {
    const media = stubMedia(false);
    const { result, unmount } = renderHook(() => useTouchLayout());
    expect(result.current).toBe(false);

    act(() => media.fire(true));
    expect(result.current).toBe(true);

    unmount();
    // 监听已撤掉：再翻也不会有 setState（React 会报卸载后更新的警告，这里只确认不抛）。
    expect(() => act(() => media.fire(false))).not.toThrow();
  });
});
