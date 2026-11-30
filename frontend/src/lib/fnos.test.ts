import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyFnosSafeArea,
  authorizeFnosDir,
  canPickFnos,
  canRevealInFnos,
  classifyAuthorizeResult,
  classifyPickResult,
  collapseTopInset,
  folderOf,
  isFnosApp,
  openFnosFile,
} from "./fnos";

// 宿主 SDK 只在「在飞牛里」时可用，这里替换成假实现，专测 openFnosFile 的
// 成功 / 回退 / 失败三条路径（真机行为只能在 NAS 上验）。
const host = vi.hoisted(() => ({
  ready: vi.fn(),
  openFile: vi.fn(),
  openFileManager: vi.fn(),
}));

vi.mock("@trimjs/web-app", () => ({
  TrimApp: class {
    ready() {
      return host.ready();
    }
    openFile(path: string) {
      return host.openFile(path);
    }
    openFileManager(path: string) {
      return host.openFileManager(path);
    }
  },
}));

describe("classifyAuthorizeResult", () => {
  it("code 0 + data true 视为授权成功", () => {
    expect(classifyAuthorizeResult({ code: 0, msg: "", data: true })).toEqual({ state: "ok" });
    // 只给 code 0（没有 data）也算成功：宿主对成功回包不总是带 data。
    expect(classifyAuthorizeResult({ code: 0 })).toEqual({ state: "ok" });
  });

  it("data 显式 false 是用户放弃，不是成功", () => {
    expect(classifyAuthorizeResult({ code: 0, data: false })).toEqual({ state: "denied", reason: "cancel" });
  });

  it("宿主用 Operation failed / 操作失败 表示用户关掉了确认框", () => {
    expect(classifyAuthorizeResult({ code: 1, msg: "Operation failed", data: false })).toEqual({
      state: "denied",
      reason: "cancel",
    });
    expect(classifyAuthorizeResult({ code: 1, msg: "操作失败" })).toEqual({ state: "denied", reason: "cancel" });
    expect(classifyAuthorizeResult({ code: 1, msg: "已取消" })).toEqual({ state: "denied", reason: "cancel" });
  });

  it("没有回包、或只有 code 1 无文案，都按取消处理", () => {
    expect(classifyAuthorizeResult(undefined)).toEqual({ state: "denied", reason: "cancel" });
    expect(classifyAuthorizeResult(null)).toEqual({ state: "denied", reason: "cancel" });
    expect(classifyAuthorizeResult({ code: 1 })).toEqual({ state: "denied", reason: "cancel" });
  });

  it("真实错误要带出原文，不能被当成取消", () => {
    expect(classifyAuthorizeResult({ code: 1, msg: "Permission denied" })).toEqual({
      state: "denied",
      reason: "message",
      message: "Permission denied",
    });
  });
});

describe("authorizeFnosDir", () => {
  it("不在飞牛宿主 iframe 里时跳过（直连端口 / 本地开发）", async () => {
    // jsdom 里 window.parent === window，等价于独立浏览器页面。
    await expect(authorizeFnosDir("/vol1/1000/demo")).resolves.toEqual({
      state: "skipped",
      reason: "standalone",
    });
  });
});

describe("classifyPickResult", () => {
  it("data 里带路径才算选中", () => {
    expect(classifyPickResult({ code: 0, msg: "", data: ["/vol1/1000/a"] })).toEqual({ state: "ok", path: "/vol1/1000/a" });
    // 空字符串不算选中
    expect(classifyPickResult({ code: 0, data: ["", "  "] })).toEqual({ state: "denied", reason: "cancel" });
  });

  it("code 0 + 空数组是「什么都没选」，不能误判成成功", () => {
    expect(classifyPickResult({ code: 0, data: [] })).toEqual({ state: "denied", reason: "cancel" });
  });

  it("取消与真实错误分开处理", () => {
    expect(classifyPickResult(undefined)).toEqual({ state: "denied", reason: "cancel" });
    expect(classifyPickResult({ code: 1, msg: "Operation failed", data: [] })).toEqual({ state: "denied", reason: "cancel" });
    expect(classifyPickResult({ code: 1, msg: "仅管理员可进行此操作" })).toEqual({
      state: "denied",
      reason: "message",
      message: "仅管理员可进行此操作",
    });
  });
});

describe("isFnosApp", () => {
  it("认出飞牛 App WebView 的 UA", () => {
    expect(isFnosApp("Mozilla/5.0 (iPhone) FNAppType/ios FNAppVer/1.38.0")).toBe(true);
    expect(isFnosApp("Mozilla/5.0 (Linux; Android 14) FNOS/1.38.0")).toBe(true);
    expect(isFnosApp("Mozilla/5.0 FNAppVer/1.40.1")).toBe(true);
  });

  it("普通浏览器 / 桌面 iframe 的 UA 不算 App", () => {
    expect(isFnosApp("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120")).toBe(false);
    expect(isFnosApp("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1")).toBe(false);
    expect(isFnosApp("")).toBe(false);
  });
});

describe("collapseTopInset", () => {
  // 只有「飞牛 App 的顶层 WebView + Android」这一档要多让一次：Android 15 起
  // 强制 edge-to-edge，WebView 把状态栏高度报成 safe-area-inset-top，而宿主
  // 原生标题栏已经占住那一块（截图里页头上方多出 115px 空白）。
  it("Android 飞牛 App 顶层页要把顶部安全区归零", () => {
    expect(collapseTopInset("Mozilla/5.0 (Linux; Android 15; PJZ110) FNAppType/android FNAppVer/1.40.1")).toBe(true);
    expect(collapseTopInset("Mozilla/5.0 (Linux; Android 14) FNOS/1.38.0")).toBe(true);
  });

  it("iOS 不归零（WKWebView 在那个位置报 0，没有重复的空白）", () => {
    expect(collapseTopInset("Mozilla/5.0 (iPhone) FNAppType/ios FNAppVer/1.38.0")).toBe(false);
  });

  it("独立浏览器与桌面微应用 iframe 都不归零", () => {
    expect(collapseTopInset("Mozilla/5.0 (Linux; Android 15; PJZ110) Chrome/131 Mobile Safari/537.36")).toBe(false);
    expect(collapseTopInset("")).toBe(false);
  });
});

describe("applyFnosSafeArea", () => {
  // 写在 <html> 上由 styles.css 的 `.safe-top` 消费：`env()` 是运行期取值，
  // 靠 padding-top: 0 覆盖不掉，所以判定只留这一处。
  afterEach(() => {
    delete document.documentElement.dataset.fnosTopInset;
  });

  it("命中那一档时写下 data-fnos-top-inset=none", () => {
    applyFnosSafeArea(document, "Mozilla/5.0 (Linux; Android 15) FNAppType/android FNAppVer/1.40.1");
    expect(document.documentElement.dataset.fnosTopInset).toBe("none");
  });

  it("其余通道什么都不写（交给 env() 自己回答）", () => {
    applyFnosSafeArea(document, "Mozilla/5.0 (iPhone) FNAppType/ios FNAppVer/1.38.0");
    expect(document.documentElement.dataset.fnosTopInset).toBeUndefined();
  });
});

describe("canPickFnos", () => {
  // `@` 菜单里的「从飞牛选择」：只要宿主内且不是 TCP 通道。
  it("宿主内 + unix 通道（或未知通道）才给入口", () => {
    expect(canPickFnos({ channel: "unix", inHost: true })).toBe(true);
    expect(canPickFnos({ inHost: true })).toBe(true);
  });

  it("不在宿主里或 TCP 端口访问都不给", () => {
    expect(canPickFnos({ channel: "unix", inHost: false })).toBe(false);
    expect(canPickFnos({ channel: "tcp", inHost: true })).toBe(false);
  });
});

describe("canRevealInFnos", () => {
  // 三个条件缺一不可：宿主内、有工作区路径、不是 TCP 端口通道。
  it("宿主内 + 有工作区 + unix 通道才显示", () => {
    expect(canRevealInFnos({ path: "/vol1/1000/ws", channel: "unix", inHost: true })).toBe(true);
    // channel 缺省（老后端 / 还没拿到 info）按 unix 处理。
    expect(canRevealInFnos({ path: "/vol1/1000/ws", inHost: true })).toBe(true);
  });

  it("不在宿主里（独立浏览器 / make dev）不显示", () => {
    expect(canRevealInFnos({ path: "/vol1/1000/ws", channel: "unix", inHost: false })).toBe(false);
  });

  it("TCP 端口访问不显示：那条路上页面没有飞牛宿主", () => {
    expect(canRevealInFnos({ path: "/vol1/1000/ws", channel: "tcp", inHost: true })).toBe(false);
  });

  it("还没有工作区路径时不显示", () => {
    expect(canRevealInFnos({ path: "", channel: "unix", inHost: true })).toBe(false);
    expect(canRevealInFnos({ path: "   ", channel: "unix", inHost: true })).toBe(false);
  });
});

describe("folderOf", () => {
  it("取文件所在目录，根目录下的文件回 /", () => {
    expect(folderOf("/vol1/1000/ws/a.docx")).toBe("/vol1/1000/ws");
    expect(folderOf("/a.docx")).toBe("/");
    // 目录本身没有尾斜杠时不要退到上一级（宿主只递文件路径，这里只防误用）。
    expect(folderOf("/vol1/1000/ws/dir/")).toBe("/vol1/1000/ws/dir");
  });
});

const HOST_UA = "Mozilla/5.0 (Linux; Android 13) FNAppType/android FNAppVer/1.38.0";

function setHostUA(value: string): void {
  Object.defineProperty(navigator, "userAgent", { value, configurable: true });
}

describe("openFnosFile", () => {
  beforeEach(() => {
    setHostUA(HOST_UA);
    host.ready.mockReset().mockResolvedValue(undefined);
    host.openFile.mockReset().mockResolvedValue(undefined);
    host.openFileManager.mockReset().mockResolvedValue(undefined);
  });

  it("宿主支持时直接把文件交给默认应用", async () => {
    expect(await openFnosFile("/vol1/1000/ws/a.docx")).toEqual({ ok: true });
    expect(host.openFile).toHaveBeenCalledWith("/vol1/1000/ws/a.docx");
    expect(host.openFileManager).not.toHaveBeenCalled();
  });

  it("宿主回 false 时静默退回文件管理器（只能给所在目录）", async () => {
    host.openFile.mockResolvedValue(false);
    expect(await openFnosFile("/vol1/1000/ws/a.docx")).toEqual({ ok: true, fallback: true });
    expect(host.openFileManager).toHaveBeenCalledWith("/vol1/1000/ws");
  });

  it("老宿主没有 openFile（抛 TypeError）同样退回文件管理器", async () => {
    host.openFile.mockRejectedValue(new TypeError("t.openFile is not a function"));
    expect(await openFnosFile("/a/b.txt")).toEqual({ ok: true, fallback: true });
    expect(host.openFileManager).toHaveBeenCalledWith("/a");
  });

  it("两条路都失败时把宿主原因原样带出来", async () => {
    host.openFile.mockRejectedValue(new Error("unsupported"));
    host.openFileManager.mockRejectedValue(new Error("host down"));
    expect(await openFnosFile("/a/b.txt")).toEqual({ ok: false, reason: "host down" });
  });

  it("非绝对路径直接拒绝，不去碰宿主", async () => {
    const r = await openFnosFile("b.txt");
    expect(r.ok).toBe(false);
    expect(host.openFile).not.toHaveBeenCalled();
  });
});
