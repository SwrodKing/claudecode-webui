import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyFnosSafeArea,
  authorizeFnosDir,
  canOpenStandalone,
  canPickFnos,
  canRevealInFnos,
  canRouteAuth,
  classifyAuthorizeResult,
  classifyPickResult,
  classifyRouteAuthResult,
  collapseTopInset,
  fnosInFrame,
  folderOf,
  isFnosApp,
  openFnosFile,
  pickFnosDir,
  pickFnosFiles,
  standaloneWebUrl,
} from "./fnos";
import { AUTH_MESSAGE } from "./fnosAuth";
import { resetRouteAuthForTests } from "./fnosRouteAuth";

// 宿主 SDK 只在「在飞牛里」时可用，这里替换成假实现，专测 openFnosFile 的
// 成功 / 回退 / 失败三条路径（真机行为只能在 NAS 上验）。
const host = vi.hoisted(() => ({
  ready: vi.fn(),
  openFile: vi.fn(),
  openFileManager: vi.fn(),
  buildAppAuthUrl: vi.fn(),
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
    buildAppAuthUrl(method: string, params: unknown) {
      return host.buildAppAuthUrl(method, params);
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

describe("canOpenStandalone / standaloneWebUrl", () => {
  // 侧栏页头的「在新标签页独立打开」：只在飞牛桌面 iframe（被宿主夹着）+ 非 TCP
  // 时出现。App WebView、独立 Web 本来就在顶层，摆出来没有意义。
  it("只在 iframe 里出现，且排除 TCP 直连与飞牛 App", () => {
    expect(canOpenStandalone({ inFrame: true, channel: "unix" })).toBe(true);
    // channel 缺省（老后端 / 还没拿到 info）按 unix 处理。
    expect(canOpenStandalone({ inFrame: true })).toBe(true);
    expect(canOpenStandalone({ inFrame: true, channel: "debug" })).toBe(true);
    expect(canOpenStandalone({ inFrame: false, channel: "unix" })).toBe(false);
    expect(canOpenStandalone({ inFrame: true, channel: "tcp" })).toBe(false);
    // App 内是顶层 WebView，即使被嵌进 iframe 也不算这一档。
    expect(canOpenStandalone({ inFrame: true, inApp: true, channel: "unix" })).toBe(false);
  });

  // 目标地址 = 当前飞牛访问地址（origin）+ baseurl：不带 iframe 自己的 pathname / query，
  // 也不补尾斜杠（飞牛网关的入口就是裸前缀，见 backend/AGENTS.md）。
  it("当前 origin + baseurl（裸前缀，不带尾斜杠）", () => {
    expect(standaloneWebUrl("/app/ClaudeCode", "https://fn1.kw.site:3333")).toBe("https://fn1.kw.site:3333/app/ClaudeCode");
    expect(standaloneWebUrl("/app/ClaudeCode/", "https://fn1.kw.site:3333")).toBe("https://fn1.kw.site:3333/app/ClaudeCode");
    expect(standaloneWebUrl("  /app/ClaudeCode  ", "http://nas:3333")).toBe("http://nas:3333/app/ClaudeCode");
  });

  it("没有网关前缀或 origin 为空时返回空串（不摆点了会 404 的按钮）", () => {
    expect(standaloneWebUrl("", "https://fn1.kw.site:3333")).toBe("");
    expect(standaloneWebUrl("  ", "https://fn1.kw.site:3333")).toBe("");
    expect(standaloneWebUrl("/app/ClaudeCode", "")).toBe("");
  });
});

describe("fnosInFrame", () => {
  it("jsdom 里 window.parent === window（不是 iframe）", () => {
    expect(fnosInFrame()).toBe(false);
  });

  it("挂在宿主 iframe 里（parent !== window）时为真", () => {
    const original = window.parent;
    Object.defineProperty(window, "parent", { value: {}, configurable: true });
    try {
      expect(fnosInFrame()).toBe(true);
    } finally {
      Object.defineProperty(window, "parent", { value: original, configurable: true });
    }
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

// ── 独立 Web（挂在飞牛网关下）的路由授权 ──────────────────────────────────
//
// 这条通路只在宿主外生效（jsdom 里 window.parent === window）。它需要两件东西：
// 一个 <base> 前缀（网关前缀，`/app-auth/*` 只在它下面存在）与 window.open 能开窗。

/** 挂一个 <base href="…">：runtimeBase() 读它。 */
function setBase(href: string) {
  let el = document.head.querySelector("base");
  if (!el) {
    el = document.createElement("base");
    document.head.appendChild(el);
  }
  el.setAttribute("href", href);
}

describe("classifyRouteAuthResult", () => {
  it("state 一致且 status=success 才算授权成功", () => {
    const r = classifyRouteAuthResult({ status: "success", state: "s1", paths: ["/vol1/a"] }, "s1");
    expect(r).toEqual({ state: "ok", paths: ["/vol1/a"] });
  });

  // 回调页拿不到发起时的随机串，它只转交：state 对不上就是别的窗口 / 重放 / 伪造。
  it("state 不一致按失败处理，不能当成成功", () => {
    const r = classifyRouteAuthResult({ status: "success", state: "other", paths: ["/vol1/a"] }, "s1");
    expect(r.state).toBe("denied");
    expect(r.state === "denied" && r.reason).toBe("message");
  });

  it("取消是 cancel，不是失败报红", () => {
    expect(classifyRouteAuthResult({ status: "cancel", state: "s1", paths: [] }, "s1")).toEqual({
      state: "denied",
      reason: "cancel",
    });
    expect(classifyRouteAuthResult({ status: "cancel", error: "access_denied", state: "s1", paths: [] }, "s1")).toEqual({
      state: "denied",
      reason: "cancel",
    });
  });

  it("飞牛给了错误码就把原文带出来", () => {
    const r = classifyRouteAuthResult({ status: "error", error: "1000002", state: "s1", paths: [] }, "s1");
    expect(r).toEqual({ state: "denied", reason: "message", message: "1000002" });
  });
});

describe("canRouteAuth", () => {
  it("有网关前缀才走路由授权", () => {
    expect(canRouteAuth("/app/ClaudeCode")).toBe(true);
    // 直连端口（make dev / 局域网直连）打开 /app-auth 必然 404。
    expect(canRouteAuth("")).toBe(false);
    expect(canRouteAuth("  ")).toBe(false);
  });
});

describe("独立 Web 的路由授权", () => {
  const openSpy = vi.fn();

  beforeEach(() => {
    resetRouteAuthForTests();
    // 前面 openFnosFile 那组把 UA 改成了飞牛 App 的（`inHost()` 因此为真）；
    // 这一组要测的是「宿主外」那条路，先恢复成普通浏览器。
    setHostUA("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131");
    host.buildAppAuthUrl.mockReset();
    host.buildAppAuthUrl.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      // 形状对齐真实 SDK（app-auth/<route>?appName=…&state=…&accept=…）：断言靠它。
      const route = method === "pickUserFile" ? "pick-user-file" : "authorize-user-file";
      const q = new URLSearchParams({ appName: String(params.appName), state: String(params.state) });
      if (Array.isArray(params.accept)) q.set("accept", params.accept.join(","));
      return `http://nas/app-auth/${route}?${q.toString()}`;
    });
    openSpy.mockReset();
    openSpy.mockReturnValue({ closed: false });
    vi.stubGlobal("open", openSpy);
    setBase("/app/ClaudeCode/");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.head.querySelector("base")?.remove();
    resetRouteAuthForTests();
  });

  /** 模拟回调页：按发起时那个 state 把结果 postMessage 回来。 */
  function deliver(result: Record<string, unknown>) {
    window.dispatchEvent(
      new MessageEvent("message", { origin: window.location.origin, data: { type: AUTH_MESSAGE, result } }),
    );
  }

  it("pickFnosDir：独立 Web 下打开授权页，回调回来得到目录", async () => {
    const p = pickFnosDir({ appName: "ClaudeCode" });
    // 等 buildAppAuthUrl / window.open 落定。
    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    const url = String(openSpy.mock.calls[0][0]);
    expect(url).toContain("pick-user-file");
    expect(url).toContain("appName=ClaudeCode");
    const state = new URL(url).searchParams.get("state")!;
    expect(state).not.toBe("");

    deliver({ status: "success", state, method: "pickUserFile", paths: ["/vol1/1000/picked"] });
    await expect(p).resolves.toEqual({ state: "ok", path: "/vol1/1000/picked" });
  });

  it("pickFnosDir：回调里没有路径（用户没选）按取消处理", async () => {
    const p = pickFnosDir({ appName: "ClaudeCode" });
    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    const state = new URL(String(openSpy.mock.calls[0][0])).searchParams.get("state")!;
    deliver({ status: "success", state, method: "pickUserFile", paths: [] });
    await expect(p).resolves.toEqual({ state: "denied", reason: "cancel" });
  });

  it("pickFnosDir：state 对不上的回包不能当成授权成功", async () => {
    const p = pickFnosDir({ appName: "ClaudeCode" });
    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    deliver({ status: "success", state: "forged", method: "pickUserFile", paths: ["/vol1/evil"] });
    // 伪造那条被忽略，等真实回包（或取消）——这里取消掉，证明它没被当成成功。
    deliver({ status: "cancel", state: new URL(String(openSpy.mock.calls[0][0])).searchParams.get("state")!, paths: [] });
    await expect(p).resolves.toEqual({ state: "denied", reason: "cancel" });
  });

  it("authorizeFnosDir：独立 Web 下走 authorizeUserFile 路由授权", async () => {
    const p = authorizeFnosDir("/vol1/1000/ws", { appName: "ClaudeCode" });
    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    const url = new URL(String(openSpy.mock.calls[0][0]));
    expect(url.pathname).toContain("authorize-user-file");
    deliver({ status: "success", state: url.searchParams.get("state")!, method: "authorizeUserFile", paths: [] });
    await expect(p).resolves.toEqual({ state: "ok" });
  });

  it("pickFnosFiles：独立 Web 下走路由授权，带回多选路径", async () => {
    const p = pickFnosFiles({ appName: "ClaudeCode", accept: [".md"] });
    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    const url = new URL(String(openSpy.mock.calls[0][0]));
    expect(url.searchParams.get("accept")).toBe(".md");
    deliver({ status: "success", state: url.searchParams.get("state")!, method: "pickUserFile", paths: ["/a/SKILL.md", "/b/SKILL.md"] });
    await expect(p).resolves.toEqual({ state: "ok", paths: ["/a/SKILL.md", "/b/SKILL.md"] });
  });

  // 弹窗被拦（移动端 / 非手势）：不失败，把地址交回调用方渲染成可点链接，
  // 用户点开之后授权页照样会回调，等待继续有效。
  it("弹窗被拦时把地址交回调用方，点开后的回调仍能兑现", async () => {
    openSpy.mockReturnValue(null);
    const onNeedClick = vi.fn();
    const p = authorizeFnosDir("/vol1/1000/ws", { appName: "ClaudeCode", onNeedClick });
    await vi.waitFor(() => expect(onNeedClick).toHaveBeenCalledTimes(1));
    const url = new URL(String(onNeedClick.mock.calls[0][0]));
    expect(url.pathname).toContain("authorize-user-file");
    deliver({ status: "success", state: url.searchParams.get("state")!, method: "authorizeUserFile", paths: [] });
    await expect(p).resolves.toEqual({ state: "ok" });
  });

  it("弹窗被拦且调用方没给兜底时按失败返回", async () => {
    openSpy.mockReturnValue(null);
    await expect(authorizeFnosDir("/vol1/1000/ws", { appName: "ClaudeCode" })).resolves.toEqual({
      state: "denied",
      reason: "message",
      message: expect.stringContaining("拦截"),
    });
  });

  // 直连端口（没有网关前缀）打不开 /app-auth：与以前一样按 skipped 放行。
  it("没有网关前缀时跳过授权，不打开窗口", async () => {
    setBase("/");
    await expect(pickFnosDir({ appName: "ClaudeCode" })).resolves.toEqual({ state: "skipped", reason: "standalone" });
    await expect(authorizeFnosDir("/vol1/1000/ws", { appName: "ClaudeCode" })).resolves.toEqual({
      state: "skipped",
      reason: "standalone",
    });
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe("canPickFnos 的独立 Web 形态", () => {
  it("有网关前缀时（独立 Web）也给「从飞牛选择」入口", () => {
    setBase("/app/ClaudeCode/");
    try {
      expect(canPickFnos({ channel: "unix", inHost: false })).toBe(true);
    } finally {
      document.head.querySelector("base")?.remove();
    }
  });

  it("TCP 直连端口一律不给", () => {
    expect(canPickFnos({ channel: "tcp", inHost: true, routeAuth: true })).toBe(false);
    expect(canPickFnos({ channel: "tcp", inHost: true })).toBe(false);
  });

  it("既不在宿主也没有网关前缀时不给", () => {
    document.head.querySelector("base")?.remove();
    expect(canPickFnos({ channel: "unix", inHost: false })).toBe(false);
  });
});
