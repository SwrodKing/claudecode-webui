// 悬停预览卡的落点：贴在锚点右侧，右边放不下就翻到左侧，纵向跟着锚点并夹在视口内。
//
// 为什么不能直接用 `Menu.anchoredPosition`：那个是「下拉菜单」，贴在触发元素**下方**
// 或上方。预览卡要的是「旁边的窗口」——列表里一行挨一行，上下都紧贴着别的行，
// 往下弹等于盖住下一条提交；往侧边弹才不遮住用户正在扫的那一列。
//
// 为什么也不能用 `layout/HoverPreview`：那个是给左侧栏用的，位置从 `aside` 的右沿
// 算起、永远是「往对话区域那一侧弹」。右侧栏自己的预览反过来——它要往**面板里面**
// 翻（也就是左边），弹到视口外面就什么都看不见了。

/** 卡片与视口边缘、与锚点之间留的缝。 */
const GAP = 8;
const MARGIN = 8;

export interface PreviewRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface PreviewViewport {
  readonly width: number;
  readonly height: number;
}

export interface PreviewPlacement {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly maxHeight: number;
  /** 卡片在锚点的哪一侧（`left` 是「翻到左边」）。 */
  readonly side: "left" | "right";
}

/**
 * 算一张预览卡的坐标。
 *
 * 三个约束，按优先级：
 * 1. **优先放在锚点右侧**（阅读方向的前方，不挡住刚扫过的内容）；
 * 2. 右侧放不下就翻到左侧；两侧都放不下就贴视口左上角附近，宽度按视口收窄
 *    （宁可窄一点，也不能整个跑到视口外面——那等于点了没反应）；
 * 3. 纵向与锚点顶对齐后夹在视口内，高度超了在卡片内部滚动，不往视口外溢。
 */
export function placePreview(
  anchor: PreviewRect,
  width: number,
  preferredHeight: number,
  viewport: PreviewViewport,
): PreviewPlacement {
  const maxWidth = Math.max(160, viewport.width - MARGIN * 2);
  const w = Math.min(width, maxWidth);
  const fitsRight = anchor.right + GAP + w <= viewport.width - MARGIN;
  const fitsLeft = anchor.left - GAP - w >= MARGIN;
  // 左右都放不下时选空间更大的那一侧，再被下面两个 clamp 夹回视口内。
  const rightSpace = viewport.width - anchor.right;
  const leftSpace = anchor.left;
  const side: "left" | "right" = fitsRight || (!fitsLeft && rightSpace >= leftSpace) ? "right" : "left";
  const rawLeft = side === "right" ? anchor.right + GAP : anchor.left - GAP - w;
  const left = Math.min(Math.max(MARGIN, rawLeft), Math.max(MARGIN, viewport.width - w - MARGIN));

  const spaceBelow = viewport.height - anchor.top - MARGIN;
  const maxHeight = Math.max(80, Math.min(preferredHeight, spaceBelow));
  const top = Math.min(Math.max(MARGIN, anchor.top), Math.max(MARGIN, viewport.height - maxHeight - MARGIN));

  return { left, top, width: w, maxHeight, side };
}
