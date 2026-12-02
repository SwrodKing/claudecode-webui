import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/common/ErrorBoundary";
import { AuthCallbackPage } from "./components/layout/AuthCallbackPage";
import { McpCallbackPage } from "./components/layout/McpCallbackPage";
import { applyFnosSafeArea, primeFnosSdk } from "./lib/fnos";
import { isAuthCallbackPath } from "./lib/fnosAuth";
import { warmUpHighlighting } from "./lib/highlight";
import { isMcpCallbackPath } from "./lib/mcpAuth";
import { runtimeBase } from "./lib/runtime";
import "./styles.css";

const el = document.getElementById("root");
if (!el) throw new Error("找不到 #root 挂载点");

// 飞牛宿主的握手窗口只有 iframe 挂载后的 60 秒，必须在入口就发起，不能等用户点添加目录。
primeFnosSdk();

// 语法高亮的首次编译（约 0.3s）挪到空闲时做：否则它会落在「打开一条对话、正文里
// 第一块代码要渲染」的那一帧上，表现是正文先出一段白、再刷成有色。
warmUpHighlighting();

// 飞牛 App 的 Android WebView 会把状态栏高度报成顶部安全区，而宿主标题栏已经占住了
// 那一块——不归零就在页头上方多一条空白。判定见 lib/fnos.collapseTopInset。
applyFnosSafeArea();

// 飞牛路由授权的回调页单独渲染：不挂应用壳层，否则授权回来时用户会被令牌门挡住，
// 或者白白建立一个 WS 连接。判定见 lib/fnosAuth.isAuthCallbackPath。
const callback = isAuthCallbackPath(window.location.pathname, runtimeBase());
// 远程 MCP 的 OAuth 回调同样不挂壳层：它常常来自另一台设备（手机扫码），
// 那边没有登录态，令牌门会把一次成功的授权拦成「请输入访问密码」。
const mcpCallback = isMcpCallbackPath(window.location.pathname, runtimeBase());

createRoot(el).render(
  <StrictMode>
    <ErrorBoundary>
      {callback ? <AuthCallbackPage /> : mcpCallback ? <McpCallbackPage /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
);
