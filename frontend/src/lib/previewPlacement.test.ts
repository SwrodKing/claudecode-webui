import { describe, expect, it } from "vitest";
import { placePreview } from "./previewPlacement";

const viewport = { width: 1200, height: 800 };
const anchor = { left: 500, right: 780, top: 200, bottom: 236 };

describe("placePreview", () => {
  it("默认放在锚点右侧，纵向与锚点顶对齐", () => {
    const pos = placePreview(anchor, 300, 150, viewport);
    expect(pos.side).toBe("right");
    expect(pos.left).toBe(anchor.right + 8);
    expect(pos.top).toBe(anchor.top);
  });

  it("右侧放不下时翻到左边，不跑出视口", () => {
    const pos = placePreview({ ...anchor, left: 900, right: 1180 }, 300, 150, viewport);
    expect(pos.side).toBe("left");
    expect(pos.left).toBe(900 - 8 - 300);
    expect(pos.left + pos.width).toBeLessThanOrEqual(viewport.width - 8);
  });

  // 两侧都放不下（面板本身比视口还宽）时宁可窄一点，也不能整张卡跑到视口外面——
  // 那等于悬停了一行、什么都没弹出来。
  it("宽度按视口收窄，两侧都放不下时仍落在视口内", () => {
    const pos = placePreview({ left: 20, right: 1180, top: 100, bottom: 136 }, 300, 150, viewport);
    expect(pos.width).toBeLessThanOrEqual(viewport.width - 16);
    expect(pos.left).toBeGreaterThanOrEqual(8);
    expect(pos.left + pos.width).toBeLessThanOrEqual(viewport.width - 8);
  });

  // 纵向：贴着视口底部的那几行，卡片要往上收，不能溢出视口。
  it("锚点贴近视口底部时纵向夹回视口内", () => {
    const pos = placePreview({ ...anchor, top: 700, bottom: 736 }, 300, 300, viewport);
    expect(pos.top).toBeGreaterThanOrEqual(8);
    expect(pos.top + pos.maxHeight).toBeLessThanOrEqual(viewport.height - 8);
  });
});
