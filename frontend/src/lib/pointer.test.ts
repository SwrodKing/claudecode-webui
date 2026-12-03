import { afterEach, describe, expect, it, vi } from "vitest";
import { hasFinePointer, hasTouchPointer } from "./pointer";

describe("hasFinePointer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // jsdom 没有 matchMedia：读不到就按桌面处理，不然每个测试都要桩一个。
  it("读不到 matchMedia 时按桌面（有精确指针）处理", () => {
    expect(hasFinePointer()).toBe(true);
  });

  it("按 (pointer: fine) 的匹配结果回答", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: fine)" }));
    expect(hasFinePointer()).toBe(true);

    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(hasFinePointer()).toBe(false);
  });
});

describe("hasTouchPointer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 与 hasFinePointer 是同一份判据的反面：两者永远不能同时为真。
  it("没有精确指针就是触屏", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(pointer: fine)" }));
    expect(hasTouchPointer()).toBe(false);

    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(hasTouchPointer()).toBe(true);
  });

  it("读不到 matchMedia 时按桌面处理", () => {
    expect(hasTouchPointer()).toBe(false);
  });
});
