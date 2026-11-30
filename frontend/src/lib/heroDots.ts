// 新对话页的人像点阵。
//
// 数据来自一张立绘（见 `heroDots.data.ts` 的说明）：整幅图缩到 400px 宽后逐像素
// 取「离白多远」当覆盖强度，按 1.9 的网格做 3×3 覆盖率采样，覆盖量量化成 8 档。
// **颜色全部丢掉**，运行时只用品牌色画圆点——所以这里不需要图片资源，
// 也不会因为主题、DPI、缩放重新采样。
//
// 为什么不存坐标数组：点阵在规则网格上，坐标由 `(列, 行) × STEP` 算出来，
// 没必要逐点存。2959 个点压成 1889 字节，坐标数组要 20KB 以上。

import { heroDotsBitmap, heroDotsCols, heroDotsRows, heroDotsStep } from "./heroDots.data";

/** 8 档覆盖率对应的不透明度。中间几档用于柔化轮廓。 */
const LEVEL_ALPHA = [0, 0.18, 0.32, 0.46, 0.6, 0.74, 0.88, 1] as const;

export interface HeroDot {
  /** viewBox 坐标系里的位置 */
  x: number;
  y: number;
  /** 0–1：边缘那一圈点据此收缩半径并减淡 */
  coverage: number;
}

/** 点阵外框，给 `viewBox` 用。 */
export const HERO_DOTS_WIDTH = heroDotsCols * heroDotsStep;
export const HERO_DOTS_HEIGHT = heroDotsRows * heroDotsStep;

/**
 * 解码点阵。
 *
 * 用 `atob` 而不是 `Buffer`：前者浏览器与 jsdom 都有，`Buffer` 只在 Node 里有。
 * 非浏览器环境（极端情况下 atob 缺席）回落到手写的 base64 解码，避免整块背景
 * 因为一个环境差异就消失。
 */
export function decodeHeroDots(bitmap: string): HeroDot[] {
  const bytes = base64ToBytes(bitmap);
  const cols = heroDotsCols + 1;
  const total = cols * (heroDotsRows + 1);
  const out: HeroDot[] = [];

  let acc = 0;
  let bits = 0;
  let byte = 0;
  for (let cell = 0; cell < total; cell++) {
    while (bits < 3 && byte < bytes.length) {
      acc = ((acc << 8) | bytes[byte++]) & 0xffffff;
      bits += 8;
    }
    if (bits < 3) break;
    const level = (acc >> (bits - 3)) & 0x7;
    bits -= 3;
    if (level === 0) continue;
    out.push({
      x: +((cell % cols) * heroDotsStep).toFixed(1),
      y: +(Math.floor(cell / cols) * heroDotsStep).toFixed(1),
      coverage: LEVEL_ALPHA[level],
    });
  }
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64ToBytes(input: string): Uint8Array {
  if (typeof atob === "function") {
    const raw = atob(input);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }
  const clean = input.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64.indexOf(clean[i]);
    const b = B64.indexOf(clean[i + 1]);
    const c = B64.indexOf(clean[i + 2]);
    const d = B64.indexOf(clean[i + 3]);
    out[o++] = (a << 2) | (b >> 4);
    if (c >= 0) out[o++] = ((b & 0xf) << 4) | (c >> 2);
    if (d >= 0) out[o++] = ((c & 0x3) << 6) | d;
  }
  return out.subarray(0, o);
}

/** 解码一次，缓存在模块里（同一份数据反复渲染不该重复解）。 */
let cached: HeroDot[] | null = null;

export function heroDots(): HeroDot[] {
  if (!cached) cached = decodeHeroDots(heroDotsBitmap);
  return cached;
}
