// fnos.ts —— 飞牛（fnOS）目录授权。
//
// 为什么需要它：本应用以独立应用用户（ClaudeCode）运行，用户能在自己的目录里
// 浏览，但 claude 子进程要真正读写真目录，还得系统把该目录的 ACL 授予应用用户。
// 飞牛只提供「需要用户参与」的授权入口：宿主桥接的 authorizeUserFile(path) 会弹出
// 飞牛自己的确认页，用户确认后 trim_acl 才会写入。后端 API（trim.file.*）只能查/删
// 授权，不能授权，所以这一步只能在前端做。
//
// 两条宿主通路都要认：飞牛桌面把微应用放在 iframe 里（postMessage 桥接），
// 飞牛 App 里则是顶层 WebView（没有 parent），SDK 用 UA 判断后走
// flutter_inappwebview 的 callHandler。只看 iframe 会让 App 内被误判成「不在宿主」。
// 不做版本分流：dsh 的 utils/fnosApp.ts 按 App 版本分流（1.38.0 之前原生
// pickUserFile 会把个人目录按共享授权处理），本应用一律直调。
//
// 拿不到宿主（直接开浏览器访问端口、本地 make dev）时不阻塞添加目录：返回 skipped，
// 调用方按旧行为继续。理由是本项目也支持脱离飞牛网关直连，硬失败会让那种部署完全
// 加不了工作区；真实缺 ACL 时的报错仍会在 claude 侧暴露。

// 宿主外（独立浏览器 / 通过飞牛网关打开的独立页）走官方另一条路：路由授权
// （openAppAuth → 飞牛系统授权页 → redirectUri 回调页 → postMessage 回来），见
// lib/fnosRouteAuth.ts 与 lib/fnosAuth.ts。它要求页面挂在飞牛网关前缀下
// （/app-auth/* 只在那里存在），所以直连端口（make dev、局域网直连）仍按 skipped
// 放行：那种部署加不了 ACL 也不能因此彻底加不了工作区，真实缺 ACL 的报错会在
// claude 侧暴露。

import type { TrimApp } from "@trimjs/web-app";
import { authCallbackPath, authStatusOutcome, authSucceeded, newAuthState, type AuthResult } from "./fnosAuth";
import { awaitRouteAuth } from "./fnosRouteAuth";
import { runtimeBase } from "./runtime";

type TrimAppModule = typeof import("@trimjs/web-app");

/** 后端 `TRIM_APPNAME` 的默认值（见 config.go）；调用方拿不到 info 时用它。 */
export const DEFAULT_FNOS_APP_NAME = "ClaudeCode";

/**
 * 等宿主桥接的上限。宿主无应答时 SDK 会先跑 1.5s（宿主探测）+ 5s（扩展宿主探测），
 * 再退化到一条永不 settle 的连接；10 秒足够覆盖这一段，也远大于正常握手耗时。
 */
const READY_TIMEOUT_MS = 10_000;

let instance: TrimApp | null = null;
let modulePromise: Promise<TrimAppModule> | null = null;

/** 页面是否在 iframe 里（飞牛桌面微应用）。 */
function inHostFrame(): boolean {
  return typeof window !== "undefined" && window.parent !== window;
}

/**
 * 页面是否在**飞牛桌面微应用的 iframe** 里（不含 App 内顶层 WebView）。
 *
 * 与 `fnosHostAvailable()` 的区别：后者三条都认（iframe / flutter 桥 / App UA），
 * 这里只认 iframe——看见「页面被宿主夹着」这件事本身。侧栏页头「在新标签页独立打开」
 * 用它做判据（见 `canOpenStandalone`）。
 */
export function fnosInFrame(): boolean {
  return inHostFrame();
}

/**
 * 「在新标签页独立打开」按钮要不要出现 —— 纯函数。
 *
 * 只对**飞牛桌面微应用 iframe**（`inFrame`，取自 `fnosInFrame`）、**不是飞牛 App 内
 * WebView**（`inApp`，取自 `isFnosApp`）且不是 TCP 直连通道时出现：那是唯一一种
 * 「页面被宿主夹着」的形态，换到顶层独立 Web 才是真的换了一种访问方式。飞牛 App 内
 * 是顶层 WebView、独立 Web（网关直开）、调试通道本来就已经是顶层页面，摆这颗按钮没有意义。
 */
export function canOpenStandalone(opts: { inFrame: boolean; inApp?: boolean; channel?: string | null }): boolean {
  // TCP 直连端口没有网关前缀（`/app/...` 必然 404），也不是 iframe 形态。
  // 调试通道（`channel === "debug"`）按 unix 那一档处理，与 `canRevealInFnos` 同一条判据。
  if (opts.channel === "tcp") return false;
  if (opts.inApp) return false;
  return opts.inFrame;
}

/**
 * 独立 Web 入口地址：`<origin><baseurl>`（当前飞牛访问地址 + 网关前缀）。
 *
 * 只取 origin 与 base 前缀，不带当前 pathname / query / hash —— 独立 Web 由网关按
 * 前缀重新签发会话（见 `backend/AGENTS.md` 的 `trim_http_cgi` 说明），把 iframe
 * 里那份 query 凭据原样搬过去没有意义。
 * **不经 301 补尾斜杠**：飞牛网关的入口就是裸前缀
 * （`backend/AGENTS.md`：`url` 必须与 `gatewayPrefix` 逐字相同），301 会丢掉
 * 网关的 query 凭据。相对资源靠 index.html 注入的 `<base href>` 解析。
 * base 为空时（直连端口 / 根路径部署）返回空串，调用方据此不摆按钮。
 */
export function standaloneWebUrl(base: string, origin: string = typeof window === "undefined" ? "" : window.location.origin): string {
  const prefix = base.trim().replace(/\/+$/, "");
  if (!origin || prefix === "") return "";
  return `${origin}${prefix}`;
}

/**
 * UA 里是否带飞牛 App 标识（`FNOS/1.2.3`、`FNAppType/xxx`、`FNAppVer/1.2.3`）。
 *
 * 判据与 `@trimjs/web-app` 同一组 token：SDK 就是靠它们决定走移动端
 * （flutter_inappwebview.callHandler）还是 iframe 桥接。App 内是顶层页面、
 * 没有 parent frame，只判断 iframe 会漏掉它。
 */
export function isFnosApp(userAgent: string = typeof navigator === "undefined" ? "" : navigator.userAgent): boolean {
  return /FNOS\/\d|FNAppType\/|FNAppVer\//.test(userAgent);
}

/** 原生 WebView 桥是否已注入（Android 直接挂 window，iOS 在 platformReady 之后才有）。 */
function hasFlutterBridge(): boolean {
  return typeof window !== "undefined" && Boolean((window as unknown as { flutter_inappwebview?: unknown }).flutter_inappwebview);
}

/**
 * 飞牛 App 里**顶层 WebView**（不是桌面微应用的 iframe）的页面，要不要把
 * 顶部安全区归零。
 *
 * 为什么必须有这一档：Android 15 起系统强制 edge-to-edge，WebView 于是把状态栏
 * 高度报成 `env(safe-area-inset-top)`；可飞牛 App 的原生标题栏（返回 / 标题 /
 * ⋯ / ×）本来就在状态栏下面，WebView 的 frame 也在那一栏之下——再让一次就是
 * 「顶栏上方凭空多出一条空白」。实测截图里是 115px（约 54 CSS px），正好是
 * `.safe-top` 的 padding-top。
 *
 * 只认 Android：iOS 的 WKWebView 在同样的位置报 0，改了没有意义；桌面微应用是
 * iframe，安全区由 iframe 自己算（也读不到宿主的状态栏）。判据与 `inHost()` 的
 * 三条同源，只是把 iframe 那条排除掉。
 */
export function collapseTopInset(userAgent: string = typeof navigator === "undefined" ? "" : navigator.userAgent): boolean {
  return !inHostFrame() && isFnosApp(userAgent) && /Android/.test(userAgent);
}

/**
 * 把顶部安全区归零（写 `data-fnos-top-inset="none"`，由 `styles.css` 的
 * `.safe-top` 消费）。
 *
 * 不能靠 `padding-top: 0` 覆盖：`env()` 是运行期解析的取值，覆盖不掉，而
 * `.safe-top` 在页头 / 侧栏 / 右侧栏 / 对话框里共用同一套内边距。所以让所有人
 * 读一个自定义属性，判定只保留 `collapseTopInset` 这一处。
 */
export function applyFnosSafeArea(doc: Document = document, userAgent?: string): void {
  if (!collapseTopInset(userAgent)) return;
  doc.documentElement.dataset.fnosTopInset = "none";
}

/** 页面是否可能拿到飞牛宿主桥接：桌面 iframe，或飞牛 App 内 WebView。 */
function inHost(): boolean {
  return inHostFrame() || hasFlutterBridge() || isFnosApp();
}

function loadSdk(): Promise<TrimAppModule> {
  // 模块只加载一次；失败不缓存 rejection（下次调用可重试）。
  modulePromise ??= import("@trimjs/web-app").catch((e) => {
    modulePromise = null;
    throw e;
  });
  return modulePromise;
}

/**
 * 页面加载时调用：宿主只在 iframe 挂载后的 60 秒内应答握手，
 * 拖到用户点「添加授权目录」才 new 会静默握手失败，按钮点了没反应。
 */
export function primeFnosSdk(): void {
  if (!inHost()) return;
  void loadSdk()
    .then((mod) => {
      instance ??= new mod.TrimApp();
    })
    .catch((e) => console.warn("[fnos] SDK 加载失败", e));
}

/** 等宿主桥接就绪；超时/加载失败返回 null，由调用方降级。 */
async function trimReady(timeoutMs = READY_TIMEOUT_MS): Promise<TrimApp | null> {
  let mod: TrimAppModule;
  try {
    mod = await loadSdk();
  } catch (e) {
    console.warn("[fnos] SDK 加载失败", e);
    return null;
  }
  instance ??= new mod.TrimApp();
  const sdk = instance;

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.warn("[fnos] 宿主桥接未在", timeoutMs, "ms 内就绪");
      resolve(null);
    }, timeoutMs);
  });
  const ready = sdk.ready().then(
    () => sdk,
    (e: unknown) => {
      console.warn("[fnos] 宿主桥接握手失败", e);
      return null;
    },
  );
  try {
    return await Promise.race([ready, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 宿主授权回包里本模块关心的字段（`@trimjs/web-app` 的 AppBridgeResponse 子集）。 */
export interface AuthorizeResponseLike {
  code?: number;
  msg?: string;
  data?: unknown;
}

/** 授权结果：ok = ACL 已写入；cancel = 用户放弃；error = 宿主明确报错。 */
export type AuthorizeVerdict =
  | { state: "ok" }
  | { state: "denied"; reason: "cancel" }
  | { state: "denied"; reason: "message"; message: string };

/** 宿主表示「用户关掉了确认框」的文案（中英文都见过）。 */
const CANCEL_TEXTS = ["operation failed", "操作失败", "cancel", "canceled", "cancelled", "取消", "已取消", "用户取消"];

/**
 * 把宿主回包折成 ok / cancel / error —— 纯函数，便于单测。
 *
 * 飞牛的返回形状不稳定：成功是 `{ code: 0, data: true }`，取消可能是
 * `{ code: 1, msg: "Operation failed" }`（历史 `pickUserFile` 的形状）也可能
 * 直接 resolve undefined。取消不能当失败报红，真实错误也不能被吞成「已取消」。
 */
export function classifyAuthorizeResult(res: AuthorizeResponseLike | null | undefined): AuthorizeVerdict {
  if (!res) return { state: "denied", reason: "cancel" };
  // data 显式 false：宿主明确表示这次没有授权成功。
  if (res.code === 0 && res.data !== false) return { state: "ok" };
  const msg = String(res.msg ?? "").trim();
  if (!msg) return { state: "denied", reason: "cancel" };
  const lower = msg.toLowerCase();
  if (CANCEL_TEXTS.some((text) => lower === text || lower.includes(text))) return { state: "denied", reason: "cancel" };
  return { state: "denied", reason: "message", message: msg };
}

/** 目录选择器参数的展示文案由调用方给（lib 不碰 i18n）。 */
export interface FnosPickParams {
  title?: string;
  okText?: string;
  /** 飞牛里的 appname（`/api/info` 的 `trim_app`）：独立 Web 走路由授权时要用。 */
  appName?: string;
  /**
   * 独立 Web 下弹窗被浏览器拦截时的兜底：把授权页地址交回调用方渲染成可点链接。
   * 用户点一下之后授权页照样会回调，等待中的结果继续生效。
   */
  onNeedClick?: (url: string) => void;
  /**
   * 只允许选择的扩展名（以 `.` 开头，如 `['.md']`）。宿主的文件选择器据此灰掉/隐藏其它类型。
   *
   * 只是**选择器的门帘**：拿到的路径仍然要在调用方与后端各校验一次——
   * 不同宿主版本的过滤能力不一致，不能把它当唯一防线。
   */
  accept?: string[];
}

/** 选择器结果：ok 时带选中的目录；取消/失败与授权同一套语义。 */
export type FnosPickOutcome =
  | { state: "ok"; path: string }
  | { state: "denied"; reason: "cancel" }
  | { state: "denied"; reason: "message"; message: string }
  | { state: "skipped"; reason: FnosAuthSkipReason };

/**
 * 把选择器回包折成 ok / cancel / error —— 纯函数，便于单测。
 *
 * 与 authorizeUserFile 的区别：选择器的成功标志是 **data 里有路径**，
 * `{ code: 0, data: [] }` 表示「用户什么都没选」，不能当成成功。
 */
export function classifyPickResult(res: AuthorizeResponseLike | null | undefined): FnosPickOutcome {
  const paths = pickedPaths(res);
  if (paths.length > 0) return { state: "ok", path: paths[0] };
  return classifyDenial(res);
}

/** 回包里的全部路径（选择器支持多选，取消时是空数组）。 */
function pickedPaths(res: AuthorizeResponseLike | null | undefined): string[] {
  const data = Array.isArray(res?.data) ? res.data : [];
  return data.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

/** 没有路径时的失败语义：空回包或「操作失败」= 用户取消，其余带原文报错。 */
function classifyDenial(
  res: AuthorizeResponseLike | null | undefined,
): { state: "denied"; reason: "cancel" } | { state: "denied"; reason: "message"; message: string } {
  const msg = String(res?.msg ?? "").trim();
  if (!msg) return { state: "denied", reason: "cancel" };
  const lower = msg.toLowerCase();
  if (CANCEL_TEXTS.some((text) => lower === text || lower.includes(text))) return { state: "denied", reason: "cancel" };
  return { state: "denied", reason: "message", message: msg };
}

/** 多选文件的结果：ok 时带全部路径。 */
export type FnosFilesOutcome =
  | { state: "ok"; paths: string[] }
  | { state: "denied"; reason: "cancel" }
  | { state: "denied"; reason: "message"; message: string }
  | { state: "skipped"; reason: FnosAuthSkipReason };

/** 把选择器回包折成「全部路径」——多选时不能只取第一个。 */
export function classifyPickPaths(res: AuthorizeResponseLike | null | undefined): FnosFilesOutcome {
  const paths = pickedPaths(res);
  if (paths.length > 0) return { state: "ok", paths };
  return classifyDenial(res);
}

/**
 * 打开飞牛的**文件**选择器（不是目录），挑完即授权给本应用。
 *
 * 返回的是 NAS 上的绝对路径：图片/PDF 由后端读成附件，其余类型作为路径引用写进
 * 消息，让 claude 自己用 Read 工具读——不做任意宿主文件读取。
 *
 * 宿主外（独立 Web，挂在飞牛网关下）走官方路由授权：`openAppAuth("pickUserFile",
 * { directory: false, accept })`，用户在飞牛授权页挑完文件后由回调页送回结果。
 */
export async function pickFnosFiles(params: FnosPickParams = {}): Promise<FnosFilesOutcome> {
  if (!inHost()) {
    const route = await openRouteAuth("pickUserFile", {
      appName: params.appName || DEFAULT_FNOS_APP_NAME,
      accept: params.accept,
      onNeedClick: params.onNeedClick,
    });
    if (route.state !== "opened") return route;
    const result = await route.wait();
    if (result.state === "ok") {
      return result.paths.length > 0 ? { state: "ok", paths: result.paths } : { state: "denied", reason: "cancel" };
    }
    return result;
  }
  const sdk = await trimReady();
  if (!sdk) return { state: "skipped", reason: "bridge" };
  try {
    const res = await sdk.pickUserFile({
      directory: false,
      multiple: true,
      title: params.title,
      okText: params.okText,
      // accept 是宿主选择器的过滤条件；老宿主可能忽略它，所以调用方
      // 仍要按扩展名自己再筛一遍（见 SkillImportDialog 的 isSkillFile）。
      ...(params.accept && params.accept.length > 0 ? { accept: params.accept } : {}),
      sidebarGroup: ["myFiles", "external", "favorites", "team"],
    });
    return classifyPickPaths(res);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { state: "denied", reason: "message", message };
  }
}

/** 跳过授权的原因：不在宿主里（独立浏览器）/ 宿主桥接不可用。 */
export type FnosAuthSkipReason = "standalone" | "bridge";

export type FnosAuthOutcome =
  | AuthorizeVerdict
  | { state: "skipped"; reason: FnosAuthSkipReason };

/**
 * 独立 Web（不在宿主里）能不能走路由授权。
 *
 * 官方要求路由授权与统一网关一起用：授权页在 `/app-auth/*`、回调页在
 * `<baseurl>/callback`，两者都只在网关前缀下存在。直连端口（baseurl 为空，
 * `make dev` / 局域网直连）打开 `/app-auth/…` 必然 404——那种部署直接跳过，
 * 与以前一样按「没有授权入口」放行，不把用户送到一个死链上。
 */
export function canRouteAuth(base: string = runtimeBase()): boolean {
  return base.trim() !== "";
}

/** 路由授权的最终结果：授权成功（带被授权的路径）/ 取消 / 报错。 */
export type FnosRouteAuthResult =
  | { state: "ok"; paths: string[] }
  | { state: "denied"; reason: "cancel" }
  | { state: "denied"; reason: "message"; message: string };

/** `openRouteAuth` 的结局：授权页已打开（`wait` 拿结果），或没法打开。 */
type RouteAuthOpen =
  | { state: "opened"; wait: () => Promise<FnosRouteAuthResult> }
  | { state: "denied"; reason: "cancel" }
  | { state: "denied"; reason: "message"; message: string }
  | { state: "skipped"; reason: FnosAuthSkipReason };

/**
 * 把回调页送回来的 `AuthResult` 折成结果 —— 纯函数，便于单测。
 *
 * `state` 必须与发起时那串随机值一致：不一致就是别的窗口 / 重放 / 伪造的回包，
 * 不能当成授权成功（回调页拿不到那串随机值，它只转交）。
 */
export function classifyRouteAuthResult(result: AuthResult, expectedState: string): FnosRouteAuthResult {
  if (!authSucceeded(result, expectedState)) {
    if (result.state && result.state !== expectedState) {
      return { state: "denied", reason: "message", message: "授权结果与本次请求不匹配（state 不一致），请重试。" };
    }
    if (authStatusOutcome(result) === "cancel") return { state: "denied", reason: "cancel" };
    return { state: "denied", reason: "message", message: result.error || "授权没有完成，请重试。" };
  }
  return { state: "ok", paths: result.paths };
}

/**
 * 打开飞牛的路由授权页（`buildAppAuthUrl` + `window.open`），并在页面里等回调。
 *
 * 两条官方方法：
 *   - `pickUserFile`：让用户挑一个目录并授权（`directory: true`）或文件（`accept`）；
 *   - `authorizeUserFile`：给一个已知路径申请授权（添加工作区时「应用用户写不进去」
 *     走的就是它）。
 *
 * **先登记等待再开窗**（见 lib/fnosRouteAuth 的注释）：授权页在本地网关上一跳就回来，
 * 先开窗后挂监听会丢消息。窗口句柄是开窗之后才有的，所以用 `wait.watch(win)` 补挂。
 *
 * `onNeedClick` 给「弹窗被拦」时用：浏览器拦下 `window.open` 时（移动端 / 非手势）
 * 把地址交给调用方渲染成一条可点的链接；用户点了之后授权页照样会回调，我们继续等。
 * 不传它就按「开不了授权页」直接失败。
 */
async function openRouteAuth(
  method: "pickUserFile" | "authorizeUserFile",
  params: { appName: string; directory?: boolean; path?: string; accept?: string[]; onNeedClick?: (url: string) => void },
): Promise<RouteAuthOpen> {
  if (!canRouteAuth()) return { state: "skipped", reason: "standalone" };
  const sdk = await sdkInstance();
  if (!sdk) return { state: "skipped", reason: "bridge" };
  const state = newAuthState();
  const wait = awaitRouteAuth(state);
  let url: string;
  try {
    url = await sdk.buildAppAuthUrl(method, {
      appName: params.appName,
      ...(params.directory ? { directory: true } : {}),
      ...(params.accept && params.accept.length > 0 ? { accept: params.accept } : {}),
      ...(params.path ? { path: params.path } : {}),
      redirectUri: authCallbackPath(runtimeBase()),
      state,
    });
  } catch (e) {
    wait.cancel();
    const message = e instanceof Error ? e.message : String(e);
    return { state: "denied", reason: "message", message };
  }
  // 自己开窗（而不是 sdk.openAppAuth）：它把 `window.open` 的返回值吞掉了，
  // 而我们得拿句柄盯「用户把授权窗口关了」——关掉不会产生任何回调。
  let win: Window | null = null;
  try {
    win = window.open(url, "_blank", "width=750,height=630");
  } catch {
    win = null;
  }
  if (!win) {
    if (params.onNeedClick) {
      params.onNeedClick(url);
    } else {
      wait.cancel();
      return {
        state: "denied",
        reason: "message",
        message: "浏览器拦截了新窗口，无法打开飞牛授权页；请允许本页弹窗后重试。",
      };
    }
  } else {
    wait.watch(win);
  }
  return {
    state: "opened",
    wait: async () => {
      const r = await wait.result;
      if (r.status === "result") return classifyRouteAuthResult(r.result, state);
      if (r.status === "timeout") {
        return { state: "denied", reason: "message", message: "等待飞牛授权超时，请重试。" };
      }
      // closed / cancelled：用户把授权窗口关掉了（没确认）。
      return { state: "denied", reason: "cancel" };
    },
  };
}

/**
 * 请飞牛把 path 的 ACL 授予本应用用户。
 *
 * 宿主内（桌面微应用 iframe / App WebView）：宿主桥接 `authorizeUserFile(path)`。
 * 宿主外（独立 Web，挂在飞牛网关下）：走路由授权页（`authorizeUserFile` 方法），
 * 用户确认后回调页把结果送回来。返回 skipped 表示这条路走不通（直连端口 / 宿主桥接
 * 不可用），调用方按旧行为继续登记目录即可；返回 denied 表示用户取消或飞牛报错，
 * 必须停下来。
 */
export async function authorizeFnosDir(
  path: string,
  opts: { appName?: string; onNeedClick?: (url: string) => void } = {},
): Promise<FnosAuthOutcome> {
  if (!inHost()) {
    const route = await openRouteAuth("authorizeUserFile", {
      appName: opts.appName || DEFAULT_FNOS_APP_NAME,
      path,
      onNeedClick: opts.onNeedClick,
    });
    if (route.state !== "opened") return route;
    const result = await route.wait();
    if (result.state === "ok") return { state: "ok" };
    return result;
  }
  const sdk = await trimReady();
  if (!sdk) return { state: "skipped", reason: "bridge" };
  try {
    return classifyAuthorizeResult(await sdk.authorizeUserFile(path));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { state: "denied", reason: "message", message };
  }
}

/**
 * 打开飞牛的目录选择器并让用户当场授权（pickUserFile + directory）。
 *
 * 与「在输入框里手输路径 + 授权确认」相比，这条路是用户自己挑的目录，
 * 挑选即授权。返回后调用方把选择器落到该目录上（`WorkspaceDialog` 里是进目录浏览），
 * 真正登记工作区由用户自己点「添加」——那时 `POST /api/fs/access` 探测已经通过，
 * 不会再弹第二次确认框。
 *
 * 宿主外（独立 Web，挂在飞牛网关下）走官方路由授权：`openAppAuth("pickUserFile",
 * { directory: true })` 打开飞牛授权页，用户在那边选完目录、确认后由回调页送回路径。
 */
export async function pickFnosDir(params: FnosPickParams = {}): Promise<FnosPickOutcome> {
  if (!inHost()) {
    const route = await openRouteAuth("pickUserFile", {
      appName: params.appName || DEFAULT_FNOS_APP_NAME,
      directory: true,
      onNeedClick: params.onNeedClick,
    });
    if (route.state !== "opened") return route;
    const result = await route.wait();
    if (result.state !== "ok") return result;
    // 目录授权只支持单选：取第一条路径，空列表按「用户什么都没选」处理。
    const path = result.paths.find((p) => p.trim() !== "");
    return path ? { state: "ok", path } : { state: "denied", reason: "cancel" };
  }
  const sdk = await trimReady();
  if (!sdk) return { state: "skipped", reason: "bridge" };
  try {
    const res = await sdk.pickUserFile({
      directory: true,
      title: params.title,
      okText: params.okText,
      // 与飞牛桌面目录选择器一致的分组（不列「他人共享」，避免误授权）。
      sidebarGroup: ["myFiles", "external", "favorites", "team"],
    });
    return classifyPickResult(res);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { state: "denied", reason: "message", message };
  }
}

export interface FnosOpenOutcome {
  ok: boolean;
  reason?: "standalone" | "bridge" | string;
}

/** `openFnosFile` 的结果：fallback 表示宿主不支持直接打开，已改为在文件夹里显示。 */
export interface FnosOpenFileOutcome extends FnosOpenOutcome {
  fallback?: boolean;
}

/**
 * 当前页面能不能调宿主能力（桌面 iframe / App WebView）。
 *
 * 右侧栏文件面板据此决定菜单里给不给「在文件夹显示 / 文件详情」——
 * 不在宿主里只留「复制路径」，不要摆一堆点了就报错的项。
 */
export function fnosHostAvailable(): boolean {
  return inHost();
}

/**
 * 「从飞牛选择」入口要不要出现 —— 纯函数（`@` 菜单 / 输入框 `+` 菜单 / 技能导入用它）。
 *
 * 两条通路二选一，缺一条就摆不出入口：
 *   - 宿主内（桌面 iframe / App WebView）：宿主桥接的 `pickUserFile`；
 *   - 独立 Web（挂在飞牛网关下，`routeAuth` 默认为真）：官方路由授权 `openAppAuth`。
 *
 * TCP 直连端口一律不给：那条路上既没有宿主，也没有网关前缀（`/app-auth/*` 不存在）。
 *
 * 摆一个点了就报「当前不在飞牛宿主中」的入口，比不摆更糟：用户会以为功能坏了。
 */
export function canPickFnos(opts: { channel?: string | null; inHost: boolean; routeAuth?: boolean }): boolean {
  if (opts.channel === "tcp") return false;
  return opts.inHost || (opts.routeAuth ?? canRouteAuth());
}

/**
 * 顶部「在飞牛打开工作区」按钮要不要出现 —— 纯函数。
 *
 * 在 `canPickFnos` 的基础上再加两条：必须有工作区路径（新对话页可能还没选目录），
 * 且**必须真在宿主里**——`openFileManager` 是宿主能力，没有路由授权版本。
 */
export function canRevealInFnos(opts: { path: string; channel?: string | null; inHost: boolean }): boolean {
  return opts.inHost && opts.channel !== "tcp" && opts.path.trim() !== "";
}

/** 在飞牛里看文件/文件夹详情（宿主能力，App 需要 appApi >= v1.0）。 */
export async function showFnosFileDetails(paths: string[]): Promise<FnosOpenOutcome> {
  if (!inHost()) return { ok: false, reason: "standalone" };
  const sdk = await trimReady();
  if (!sdk) return { ok: false, reason: "bridge" };
  try {
    await sdk.showFileDetails(paths);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 文件所在目录（`/a/b.txt` → `/a`，根目录下的文件 → `/`）。
 *
 * 回退到文件管理器时只能定位目录：把文件路径原样递过去会落在错误的位置。
 */
export function folderOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(0, idx) : "/";
}

/**
 * 用飞牛宿主登记的默认应用打开文件（等同文件管理器里的「打开方式」）。
 *
 * 与 `openFnosFileManager` 的分工：那个只认**目录**，所以这里无法直接打开时退回
 * 文件所在目录——用户会落在文件夹里而不是文档里，但这比报错强：老宿主没有
 * `openFile`、App 端没实现该方法时都会走到这条路，静默降级与 dsh 的插件一致。
 * 调用方不需要为 `fallback` 再弹一次提示。
 */
export async function openFnosFile(path: string): Promise<FnosOpenFileOutcome> {
  // 宿主只认 NAS 绝对路径；相对路径递过去会打开一个和用户想的不相干的位置。
  if (!path.startsWith("/")) return { ok: false, reason: "路径必须是绝对路径" };
  if (!inHost()) return { ok: false, reason: "standalone" };
  const sdk = await trimReady();
  if (!sdk) return { ok: false, reason: "bridge" };
  try {
    const result = await sdk.openFile(path);
    // 宿主明确回 false 才表示不支持；undefined / null 是「收下了但没回包」。
    if (result === false) throw new Error("宿主不支持直接打开文件");
    return { ok: true };
  } catch {
    try {
      await sdk.openFileManager(folderOf(path));
      return { ok: true, fallback: true };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }
}

/** 在飞牛文件管理器里显示某个目录（「在文件夹显示」）。 */
export async function openFnosFileManager(path: string): Promise<FnosOpenOutcome> {
  if (!inHost()) return { ok: false, reason: "standalone" };
  const sdk = await trimReady();
  if (!sdk) return { ok: false, reason: "bridge" };
  try {
    await sdk.openFileManager(path);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** 目录授权的入口选择结果。 */
export type FnosDirAuthOutcome =
  | { state: "ok"; path: string }
  /** 宿主外：已在新窗口打开飞牛授权页，结果靠回调页 postMessage 回来。 */
  | { state: "opened" }
  | { state: "denied"; reason: "cancel" }
  | { state: "denied"; reason: "message"; message: string }
  | { state: "skipped"; reason: FnosAuthSkipReason };

/** 与飞牛选择器一致的分组（不列「他人共享」，避免误授权）。 */
const DIR_SIDEBAR_GROUPS = ["myFiles", "external", "favorites", "team"] as const;

/**
 * 取 SDK 实例但不等宿主握手。
 *
 * 独立浏览器里没有宿主可握手，`trimReady()` 会白等 10 秒才超时——而宿主外的授权
 * （openAppAuth）根本不需要宿主，只需要一个 TrimApp 实例来拼 URL。
 */
async function sdkInstance(): Promise<TrimApp | null> {
  try {
    const mod = await loadSdk();
    instance ??= new mod.TrimApp();
    return instance;
  } catch (e) {
    console.warn("[fnos] SDK 加载失败", e);
    return null;
  }
}

/**
 * 「设置 → 目录」的添加动作：让当前用户授权一个目录给本应用。
 *
 * 两条通路，**不分飞牛 App 版本**（版本分流是 dsh 的事，本应用一律直调）：
 *   - 宿主内（桌面微应用 iframe / App WebView）：`pickUserFile({directory:true})`，
 *     用户选完即授权，直接拿到路径；
 *   - 独立浏览器：`openAppAuth("pickUserFile", …)` 打开飞牛授权页，用户确认后系统跳回
 *     `redirectUri`（我们的回调页），由它 postMessage 通知这边刷新。
 *
 * 判断走哪条只用宿主探测（`inHost()`），不用 `sdk.isStandaloneWeb`：后者要等初始化
 * 结束才可信，而独立浏览器里那次初始化会白等 10 秒超时。
 *
 * 注意 openAppAuth 必须由用户点击触发（浏览器会拦截非手势窗口），所以这里不开定时器。
 */
export async function addFnosDirAuth(opts: {
  appName: string;
  state: string;
  redirectUri: string;
  /** 选择器文案（lib 不碰 i18n，由调用方给）。 */
  title?: string;
  okText?: string;
}): Promise<FnosDirAuthOutcome> {
  if (!inHost()) {
    const sdk = await sdkInstance();
    if (!sdk) return { state: "skipped", reason: "bridge" };
    try {
      await sdk.openAppAuth(
        "pickUserFile",
        {
          appName: opts.appName,
          directory: true,
          sidebarGroup: [...DIR_SIDEBAR_GROUPS],
          redirectUri: opts.redirectUri,
          state: opts.state,
        },
        { target: "_blank", features: "width=750,height=630" },
      );
      return { state: "opened" };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { state: "denied", reason: "message", message };
    }
  }
  const sdk = await trimReady();
  if (!sdk) return { state: "skipped", reason: "bridge" };
  try {
    const res = await sdk.pickUserFile({
      directory: true,
      title: opts.title,
      okText: opts.okText,
      sidebarGroup: [...DIR_SIDEBAR_GROUPS],
    });
    return classifyPickResult(res);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { state: "denied", reason: "message", message };
  }
}
