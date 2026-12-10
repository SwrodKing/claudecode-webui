// 内置浏览器标签的地址归一化（纯函数，唯一入口）。
//
// 地址有两个来源：用户在地址栏里敲的，和对话正文里的链接。后者是**模型输出**——
// `javascript:` / `data:` / `file:` 一旦原样塞进 `<iframe src>`，就等于给那条消息
// 开了一个「在应用同源页面旁边执行脚本 / 读本机文件」的入口。所以一律先归一化、
// 只放行 http(s)，而不是「把字符串直接交给 iframe」。

/** 写过协议头：`https://x` / `javascript:…` / `data:…` 都命中。 */
const HTTP_RE = /^https?:\/\//i;
/** 没写协议但看着是域名：`example.com`、`nas:8080`。 */
const BARE_HOST_RE = /^(?:[a-z0-9-]+\.)+[a-z¡-￿]{2,}(?::\d{1,5})?(?:[/?#]|$)/i;
const BARE_HOST_PORT_RE = /^[a-z0-9.-]+:\d{1,5}(?:[/?#]|$)/i;
/**
 * IPv4 字面量（可带端口）：`192.168.1.5`、`10.0.0.1:8080`。
 *
 * 单独一条是因为 `BARE_HOST_RE` 的末段要求「2 个以上字母」——那是给域名尾缀的，
 * 于是 `192.168.1.5` 这种纯数字结尾的地址一条都过不了，界面上表现为「输 IP 没反应」。
 */
const BARE_IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?:[/?#]|$)/;
/** 方括号包起来的 IPv6（URL 里必须是这个写法）：`[::1]`、`[fe80::1]:8080`。 */
const BARE_IPV6_RE = /^\[[0-9a-f:.]+\](?::\d{1,5})?(?:[/?#]|$)/i;
/**
 * 单个标签的主机名（`localhost`、`nas`、`devbox`）。
 *
 * 局域网里很常见，但没有点号、也没有端口，前面几条都认不出来。判据收得很紧：
 * 只允许「字母数字与连字符」，且**必须至少含一个字母**——否则 `123` 这种纯数字串
 * 也会被当成主机名，那是把「打错的东西」变成一次网络请求。
 */
const BARE_LABEL_RE = /^(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:[/?#]|$)/i;

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * 从「没写协议的地址」里取出主机名（不含端口）。
 *
 * 不能简单 `split(":")`：IPv6 里全是冒号，`[::1]:8080` 会被切成碎片。所以先按
 * `/?#` 截到 authority，再按「方括号优先、否则最后一个冒号」取主机。
 */
function bareHostname(s: string): string {
  const authority = s.split(/[/?#]/)[0];
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    return end >= 0 ? authority.slice(0, end + 1) : authority;
  }
  const colon = authority.lastIndexOf(":");
  return colon >= 0 ? authority.slice(0, colon) : authority;
}

/**
 * 没写协议时补哪一个。
 *
 * **带点号的域名补 https，其余（IP / IPv6 / 本机 / 单标签主机名）补 http**：
 *   - 域名今天基本都有 TLS，补 http 只会白收一次 301；
 *   - 而 `192.168.1.5:8080`、`localhost:3000`、`nas:5000` 这些是局域网设备与开发
 *     服务器，绝大多数没有证书。给它们补 https 的结果是「明明开着的服务打不开」，
 *     而错误页上又看不出是协议猜错了。
 *
 * 判据取「主机名里有没有点号」而不是枚举本机名：`nas` / `devbox` / `my-box` 这类
 * 单标签主机名只有在局域网内才有意义，不可能有公网证书。显式写了 `http://` /
 * `https://` 的一律照用，这条只是「没写时」的默认值。
 */
function guessScheme(hostname: string): "http" | "https" {
  const h = hostname.toLowerCase();
  if (IPV4_RE.test(h) || h.startsWith("[")) return "http";
  if (!h.includes(".")) return "http";
  return "https";
}

/**
 * 归一化一个地址；认不出来（相对路径、危险协议、空串）返回 `null`。
 *
 * 没写协议时按 `guessScheme` 补：域名 `https`，IP / 本机 / 单标签主机名 `http`。
 */
export function normalizeBrowserUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!HTTP_RE.test(s)) {
    // 只有「看着就是主机」的才补协议：`./a.md`、`/api/x`、`javascript:alert(1)`
    // 都不是，直接丢掉——不要让它们被补成 `https://javascript:alert(1)` 之类的怪东西。
    const looksLikeHost =
      BARE_HOST_RE.test(s) ||
      BARE_HOST_PORT_RE.test(s) ||
      BARE_IPV4_RE.test(s) ||
      BARE_IPV6_RE.test(s) ||
      BARE_LABEL_RE.test(s);
    if (!looksLikeHost) return null;
    s = `${guessScheme(bareHostname(s))}://${s}`;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  return u.toString();
}

/**
 * 这条地址是不是**本应用自己**（同源）。
 *
 * 为什么必须挡住：iframe 要带 `allow-same-origin` 才跑得起来（见 `BrowserPanel`
 * 顶部的说明——不带的话 `localStorage` 直接 `SecurityError`，Next.js 那类站点整页
 * 崩成 `Application error`）。而同源 + `allow-scripts` 是 sandbox 的一个已知漏洞：
 * 页面里的脚本可以把自己那个 iframe 元素的 `sandbox` 属性摘掉，然后读到本应用的
 * `localStorage`——访问令牌就在那里。
 *
 * 本应用自己的页面本来也不需要「内嵌一个自己」：地址栏输入本机地址就是想在另一个
 * 标签页里开控制台，那是系统浏览器的活。
 *
 * 判定用 `window.location.origin`（含端口），**不是**主机名：同一台 NAS 上别端口的
 * 服务是另一个源，可以正常内嵌。
 */
export function isSameOriginAsApp(url: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URL(url).origin === window.location.origin;
  } catch {
    return false;
  }
}

/**
 * 这条地址能不能交给浏览器标签的 iframe：http(s) **且不是本应用自身**。
 *
 * 三处调用方都要用它，别只判 `normalizeBrowserUrl`：
 *   - `Markdown` 的 `InlineLink`（对话里的链接要不要拦下来开右侧栏）；
 *   - `BrowserPanel` 的 `submit`（地址栏）；
 *   - `RightSidebar` 的 `openBrowserTab`（标签）。
 */
export function canFrameUrl(raw: string): boolean {
  const url = normalizeBrowserUrl(raw);
  return url !== null && !isSameOriginAsApp(url);
}

/**
 * 浏览器标签上显示的名字：**主机名**（去掉 `www.`）。
 *
 * 不显示整条地址：右侧栏窄，标签条上一个长 URL 会被截成 `https://news.qq.co…`，
 * 既认不出站点也看不出页面；而这一排标签里只有浏览器标签是需要「一眼认出是哪
 * 个站」的那种。完整地址在面板顶部的地址栏里。
 */
export function browserTabLabel(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return host || "浏览器";
  } catch {
    return "浏览器";
  }
}
