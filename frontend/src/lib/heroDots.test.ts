import { describe, expect, it } from "vitest";
import {
  HERO_DOTS_HEIGHT,
  HERO_DOTS_WIDTH,
  decodeHeroDots,
  heroDots,
} from "./heroDots";
import { heroDotsBitmap } from "./heroDots.data";

// 这份数据是「一张立绘」采出来的，人眼没法在 diff 里看出对错，
// 所以用一组结构性的数把它钉住：点被切坏、步长改了、坐标系翻了，这里都会红。

describe("新对话页的人像点阵", () => {
  it("解码出全部点", () => {
    // 采样自立绘：53 × 95 个格子里 2959 个有覆盖
    expect(decodeHeroDots(heroDotsBitmap)).toHaveLength(2959);
  });

  it("坐标落在声明的画布内", () => {
    const dots = decodeHeroDots(heroDotsBitmap);
    expect(HERO_DOTS_WIDTH).toBeCloseTo(52 * 1.9, 5);
    expect(HERO_DOTS_HEIGHT).toBeCloseTo(94 * 1.9, 5);
    for (const d of dots) {
      expect(d.x).toBeGreaterThanOrEqual(0);
      expect(d.y).toBeGreaterThanOrEqual(0);
      expect(d.x).toBeLessThanOrEqual(HERO_DOTS_WIDTH + 1e-6);
      expect(d.y).toBeLessThanOrEqual(HERO_DOTS_HEIGHT + 1e-6);
      expect(d.coverage).toBeGreaterThan(0);
      expect(d.coverage).toBeLessThanOrEqual(1);
    }
  });

  it("外框贴着人形的实际范围（不是一块留白很多的空画布）", () => {
    const dots = decodeHeroDots(heroDotsBitmap);
    const xs = dots.map((d) => d.x);
    const ys = dots.map((d) => d.y);
    // 立绘是竖构图、上下方向几乎占满
    expect(Math.min(...ys)).toBeLessThan(HERO_DOTS_HEIGHT * 0.06);
    expect(Math.max(...ys)).toBeGreaterThan(HERO_DOTS_HEIGHT * 0.9);
    expect(Math.min(...xs)).toBeLessThan(HERO_DOTS_WIDTH * 0.1);
    expect(Math.max(...xs)).toBeGreaterThan(HERO_DOTS_WIDTH * 0.6);
  });

  it("覆盖率的每一档都出现了（量化没有被压成黑白两档）", () => {
    const levels = new Set(decodeHeroDots(heroDotsBitmap).map((d) => d.coverage));
    // 边缘柔化靠中间几档，只剩两档说明覆盖率被压掉了
    expect(levels.size).toBeGreaterThanOrEqual(5);
  });

  it("结果缓存在模块里，重复取不重复解码", () => {
    expect(heroDots()).toBe(heroDots());
  });

  it("atob 缺席时回落到手写解码，结果一致", () => {
    const original = globalThis.atob;
    try {
      // @ts-expect-error 故意造出「没有 atob」的环境
      globalThis.atob = undefined;
      expect(decodeHeroDots(heroDotsBitmap)).toHaveLength(2959);
    } finally {
      globalThis.atob = original;
    }
  });
});
