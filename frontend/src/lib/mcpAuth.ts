// 远程 MCP 授权（OAuth）的前端纯逻辑：回调地址、回调页的解析、授权页的打开方式。
//
// 为什么回调走我们自己的 SPA：各家授权服务器的 DCR 对 redirect_uri 的限制不一样，
// 但「任意 https 地址」这一档覆盖了 Notion / Linear / 钉钉（实测 2026-12）。
// 飞书与腾讯文档只认 localhost 或自家域名，NAS 部署下这条走不通 —— 那两家改用
// Header 凭据（TAT / token），界面上如实说明，不摆一个点了必然失败的按钮。
//
// 回调页与飞牛的目录授权回调页（lib/fnosAuth）是两条独立的路径，别合并：
// 那一条的参数形状是飞牛定的（status / path / state），这一条是 OAuth 的
// （code / state），而且它不经过 postMessage —— 授权常常在另一台设备上完成。

/** OAuth 回调在应用前缀下的固定路径。 */
export const MCP_CALLBACK_PATH = "/oauth/mcp/callback";

/** 回调地址（绝对）：`<origin><base>/oauth/mcp/callback`。 */
export function mcpCallbackUrl(base: string): string {
  const prefix = base.replace(/\/+$/, "");
  return `${window.location.origin}${prefix}${MCP_CALLBACK_PATH}`;
}

/** 当前 pathname 是不是 MCP 授权回调页。 */
export function isMcpCallbackPath(pathname: string, base: string): boolean {
  const want = `${base.replace(/\/+$/, "")}${MCP_CALLBACK_PATH}`;
  return pathname.replace(/\/+$/, "") === want;
}

export interface McpCallbackQuery {
  /** 授权码；空表示这次回调不是成功授权（用户拒绝 / 服务端报错）。 */
  code: string;
  state: string;
  error: string;
  errorDescription: string;
}

/** 解析回调页的 query。字段名同时认 OAuth 标准（code/state）与 `?error=`。 */
export function readMcpCallback(search: string): McpCallbackQuery {
  const q = new URLSearchParams(search);
  return {
    code: q.get("code") ?? "",
    state: q.get("state") ?? "",
    error: q.get("error") ?? "",
    errorDescription: q.get("error_description") ?? "",
  };
}

/** 这次回调是否拿到了授权码。 */
export function mcpCallbackSucceeded(c: McpCallbackQuery): boolean {
  return !!c.code && !c.error;
}
