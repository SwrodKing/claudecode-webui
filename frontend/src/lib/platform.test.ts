import { describe, expect, it } from "vitest";
import { acceptForPlatform, isAndroidPlatform } from "./platform";

describe("isAndroidPlatform", () => {
  it("认 Android 手机 / 平板 / 飞牛 App 的 WebView", () => {
    expect(isAndroidPlatform("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36")).toBe(true);
    // 飞牛 App 内是顶层 WebView，UA 里同时有 Android 与 FNOS token
    expect(isAndroidPlatform("Mozilla/5.0 (Linux; Android 13; FNOS/1.38.0) AppleWebKit/537.36")).toBe(true);
    // 平板
    expect(isAndroidPlatform("Mozilla/5.0 (Linux; Android 12; SM-X700) AppleWebKit/537.36")).toBe(true);
  });

  it("不误伤桌面与 iOS", () => {
    expect(isAndroidPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120")).toBe(false);
    // 桌面 Linux 的 UA 里是 X11，没有 Android —— 这是「只认 Android 一个 token」的理由
    expect(isAndroidPlatform("Mozilla/5.0 (X11; Linux x86_64) Chrome/120")).toBe(false);
    // iPad 是触屏，但 accept 行为与桌面一致，不能按触屏判
    expect(isAndroidPlatform("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) Safari/604.1")).toBe(false);
    expect(isAndroidPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1")).toBe(false);
    expect(isAndroidPlatform("")).toBe(false);
  });
});

describe("acceptForPlatform", () => {
  const desktop = "image/*,.pdf,.txt";
  const mime = "image/*,application/pdf,text/*";

  it("Android 只用 MIME（扩展名会被系统丢弃，导致选择器里没有「文件」入口）", () => {
    expect(acceptForPlatform(desktop, mime, "Mozilla/5.0 (Linux; Android 14)")).toBe(mime);
  });

  it("桌面与 iOS 用扩展名 + MIME", () => {
    expect(acceptForPlatform(desktop, mime, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe(desktop);
    expect(acceptForPlatform(desktop, mime, "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)")).toBe(desktop);
  });

  it("Android 分支里不含任何扩展名（写了也会被丢弃，只是噪音）", () => {
    const out = acceptForPlatform(desktop, mime, "Mozilla/5.0 (Linux; Android 14)");
    expect(out.split(",").every((part) => !part.startsWith("."))).toBe(true);
  });
});
