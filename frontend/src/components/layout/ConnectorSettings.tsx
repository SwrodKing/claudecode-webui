// MCP 页上的「官方连接器」：几个厂商官方维护的远程 MCP 服务，一键加进配置。
//
// 它**不是单独一个区块**，而是内置能力那一排的第四块（搜索 / 浏览器 / 自动化任务 /
// 官方连接器）：折叠形态、标题行、摘要都与那三块一致 —— 同一排里混一种别的卡壳，
// 看起来就像贴错了位置。
//
// 三种接入形态（见 lib/mcpConnectors）在界面上是同一张卡片，差别只在展开后要不要
// 填一个凭据：
//   - OAuth：点「连接」→ 新窗口打开授权页 → 回来之后自动查状态；
//   - Header：展开就是一个凭据输入框 + 一句「去哪拿」；
//   - 已装的条目给「断开授权」「移除」。
//
// 状态从会话拿（`mcp_status`），不猜：探针只说明地址通不通，`connected` 只有会话知道。
// 没有活跃对话时整块提示「先打开一条对话才能授权」——控制请求只能发给活着的进程。

import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import { useMcpStore } from "../../store/useMcpStore";
import { mcpCallbackUrl } from "../../lib/mcpAuth";
import { MCP_CONNECTOR_GROUPS, MCP_CONNECTORS, buildConnectorServer, connectorSecretOf, type McpConnector } from "../../lib/mcpConnectors";
import { runtimeBase } from "../../lib/runtime";
import { Button } from "../common/Button";
import { Collapsible } from "../common/Collapsible";
import { askConfirm } from "../common/SystemDialogs";
import { IconExternal, IconGlobe } from "../common/Icons";
import type { McpServer } from "../../transport/types";

const inputClass =
  "w-full rounded-lg border border-line-strong bg-canvas px-2.5 py-1.5 text-[12.5px] text-ink outline-none placeholder:text-faint focus-visible:border-brand/60";

/**
 * 先占住那个新窗口 —— **必须同步、在第一个 `await` 之前**。
 *
 * 弹窗拦截只看「这一下点击」的用户手势：等 `POST /api/mcp/auth` 回来之后再
 * `window.open` 已经不是手势了，Chrome / Safari 直接返回 null、什么都不发生。
 * 曾经的钉钉 12 张卡全是这个症状（点「安装」毫无反应，也没有报错），因为
 * `install` 先 `await save`、`beginAuth` 再 `await startAuth`，两次都在开窗之前。
 *
 * 所以先开一张 about:blank，拿到地址之后再把它导航过去（见 `navigateAuthWindow`）。
 *
 * **这里不切 `opener`**：切了之后那张窗口的代理被视作跨域，随后对 `location` 的
 * 赋值会抛 SecurityError（Firefox/Gecko 与部分 WebView 必现），而那正是「新窗口
 * 闪一下就没了」的成因。切断挪到导航之后做。
 *
 * 飞牛 App 的 WebView 里 `window.open` 连手势都不认、一律返回 null —— 那时退回
 * 「把地址渲染成一条真的 `<a target=_blank>`」（见 `manualAuthUrl`），让用户自己点
 * 那一下，那是真手势，不会被拦。
 */
function reserveAuthWindow(): Window | null {
  try {
    return window.open("about:blank", "_blank");
  } catch {
    return null;
  }
}

/**
 * 把占位窗口导航到授权页；成功返回 true。
 *
 * 顺序是「**先导航、再尝试切断 opener**」，不能反过来：`win.opener = null` 会让
 * 这张窗口的代理立刻被当成跨域，Gecko 与部分 WebView 上紧接着的
 * `win.location = url` 就抛 SecurityError —— 外层 catch 到再 `close()` 掉，用户
 * 看到的就是「窗口闪一下就没了」（实测于连接器卡片，见坑库 search-browser-oauth）。
 *
 * 切断失败**只当没做成**，绝不动那个窗口：导航已经发生，用户在授权页上。
 */
function navigateAuthWindow(win: Window, url: string): boolean {
  try {
    // replace 而不是 href：占位那张 about:blank 不该留在用户的浏览历史里。
    win.location.replace(url);
  } catch {
    return false;
  }
  try {
    win.opener = null;
  } catch {
    // 跨域之后设不了 opener 是正常的（Chromium 能设、Gecko 会抛），忽略即可。
  }
  return true;
}

/** 一行连接器。 */
export function ConnectorRow({ connector }: { connector: McpConnector }) {
  const t = useT();
  const activeId = useAppStore((s) => s.activeId);
  const data = useMcpStore((s) => s.data);
  const runtime = useMcpStore((s) => s.runtime);
  const authing = useMcpStore((s) => s.authing);
  const save = useMcpStore((s) => s.save);
  const remove = useMcpStore((s) => s.remove);
  const startAuth = useMcpStore((s) => s.startAuth);
  const logout = useMcpStore((s) => s.logout);
  const loadRuntime = useMcpStore((s) => s.loadRuntime);
  const setError = useMcpStore((s) => s.setError);

  // 已装的服务（用户级；连接器一律写用户级 —— 换工作区还要重配一次是没道理的）。
  const saved: McpServer | undefined = useMemo(
    () => data.user.find((s) => s.name === connector.name),
    [data.user, connector.name],
  );
  const [secret, setSecret] = useState(() => (saved ? connectorSecretOf(connector, saved) : ""));
  // authPending 表示「刚点过连接、还在等回调」。它决定要不要为这个卡片开轮询；
  // 用 ref 而不是 state：它只影响副作用要不要定时，不参与渲染。
  const authPending = useRef(false);
  const [open, setOpen] = useState(false);
  // 已经算好、但**没能自动打开**的授权地址（WebView 拦了 window.open）。
  // 非空时界面上多一条可点的链接，用户自己点那一下就是真手势。
  const [manualAuthUrl, setManualAuthUrl] = useState("");
  // 本行的授权失败原因：与 store 的 `error`（页面顶部那条）是同一个值，这里只是
  // 把它显示在**用户眼睛底下**——这一组在页面下方，顶上的错误条他看不到。
  const [authError, setAuthError] = useState("");

  /**
   * 失败原因写两处：store 的 `error`（页面顶部那条，全页共用）与本行的 `authError`。
   *
   * 后者是**必须**的：这一组在页面下方，用户滚到这儿点「安装」，顶部那条错误
   * 在视口之外——他只看到「点了一下、窗口闪一下、什么都没发生」。
   */
  const fail = (msg: string) => {
    setAuthError(msg);
    setError(msg);
  };

  // 已装的条目第一次展开时把凭据回填进来（掩码也算：后端认「掩码 = 沿用旧值」）。
  useEffect(() => {
    if (open && saved) setSecret(connectorSecretOf(connector, saved));
  }, [open, saved, connector]);

  const rt = runtime[connector.name];
  const connected = rt?.status === "connected";
  const needsAuth = rt?.status === "needs-auth";
  const failed = rt?.status === "failed";

  // 授权在新窗口里完成，回到本页时要补一次状态，否则用户得手动重进这一页才看到
  // 「已连接」。
  //
  // 三条触发都要，缺一条就有一类用户拿不到结果：
  //   ① `focus` —— 桌面切回标签页（最常见）；
  //   ② `visibilitychange` —— 手机上从浏览器切回我们的 WebView，`focus` 不一定来；
  //   ③ **定时轮询 20 秒**，最多 2 分钟 —— 用户在新窗口里点完「同意」之后**直接关掉
  //      那个窗口**时，本窗口从来没有失去过焦点，①② 都不会触发，状态会永远停在
  //      「需要授权」。轮询只在「刚点过连接」之后跑，不是常驻（12 个连接器各挂一个
  //      常驻 setInterval 就是 NAS 上的噪音）。
  //
  // 轮询只查状态、不发别的请求：`loadRuntime` 是 `GET /api/mcp/status`，一条本地
  // 控制请求。
  useEffect(() => {
    if (!authing && !authPending.current) return;
    if (!activeId) return;
    const refresh = () => {
      if (activeId) void loadRuntime(activeId);
    };
    const onVis = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVis);
    const timer = window.setInterval(refresh, 20_000);
    const stop = window.setTimeout(() => {
      authPending.current = false;
      window.clearInterval(timer);
    }, 120_000);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVis);
      window.clearInterval(timer);
      window.clearTimeout(stop);
    };
  }, [authing, activeId, loadRuntime]);

  const statusText = () => {
    if (saved?.disabled) return t("已停用", "Disabled");
    if (connected) {
      const n = rt?.tools?.length ?? 0;
      return t(`已连接 · ${n} 个工具`, `Connected · ${n} tools`);
    }
    if (needsAuth) return t("需要授权", "Needs authorization");
    if (failed) return t("连接失败", "Connection failed");
    if (saved) return t("已添加 · 重开会话后连接", "Added · connects when a session starts");
    return t("未添加", "Not added");
  };

  const install = async (withAuth: boolean, win: Window | null = null) => {
    if (!saved && connector.auth.kind !== "oauth" && !secret.trim()) {
      win?.close();
      fail(t(`先填 ${credentialLabel(t, connector)}`, `Enter the ${credentialLabel(t, connector)} first`));
      return;
    }
    const draft = buildConnectorServer(connector, secret);
    const ok = await save({ ...draft, scope: "user", disabled: false, config_path: "" });
    if (!ok) {
      win?.close();
      return;
    }
    if (withAuth) await beginAuth(win);
  };

  /**
   * `win` 是点击那一刻**同步**占下的窗口（见 `reserveAuthWindow`）。
   *
   * 三条失败路径都要收尾：拿不到地址 / CLI 退去监听 localhost / 导航失败 ——
   * 前两条关掉那张 about:blank（留着就是一张白页），最后一条把地址交给
   * `manualAuthUrl` 让用户自己点。
   */
  const beginAuth = async (win: Window | null) => {
    if (!activeId) {
      win?.close();
      fail(t("先打开一条对话，授权请求要发给那个 claude 进程", "Open a conversation first — authorization runs inside that claude process"));
      return;
    }
    const res = await startAuth(activeId, "user", connector.name, mcpCallbackUrl(runtimeBase()));
    if (!res) {
      // 失败原因由 store 的 `startAuth` 写进 `error`（HTTP 状态、CLI 回包之类），
      // 这里把它搬到本行——顶部那条在视口之外。
      setAuthError(useMcpStore.getState().error ?? "");
      win?.close();
      return;
    }
    if (res.callback_port) {
      // 不该出现（我们一直带 redirectUri）。真出现说明 CLI 没接受我们给的地址，
      // 转去自己监听了 localhost —— 而 NAS 上那个地址浏览器根本到不了。
      // **把那一轮作废**：CLI 那边还挂着一个等 localhost 的授权，不清掉的话
      // 下一次「连接」可能撞上它（"a sign-in is already in progress"）。
      win?.close();
      fail(
        t(
          `claude 没有接受 ${res.redirect_uri ?? "回调地址"}，而是改去监听 localhost（浏览器到不了 NAS 的这个地址）。已取消这一轮，请检查反代的 X-Forwarded-Proto / Host。`,
          `claude rejected ${res.redirect_uri ?? "our callback URL"} and fell back to a localhost listener the browser cannot reach on a NAS. That attempt has been cancelled — check X-Forwarded-Proto / Host on the reverse proxy.`,
        ),
      );
      if (activeId) await logout(activeId, connector.name);
      return;
    }
    authPending.current = true;
    // 占下的那张 about:blank 可能已经被用户关掉，也可能压根没开出来（WebView），
    // 也可能导航被拦 —— 三种都退回「渲染一条可点的链接」，不再赌第二次 window.open。
    if (win && !win.closed && navigateAuthWindow(win, res.auth_url)) {
      setManualAuthUrl("");
    } else {
      // 导航失败时那张窗口还停在 about:blank 上，收掉它，别留一张白页。
      win?.close();
      setManualAuthUrl(res.auth_url);
    }
  };

  /**
   * 点击入口：**先做不需要网络的检查、再同步占窗、最后才进异步**。
   *
   * 顺序颠倒的代价是实测过的：先占窗再发现「没有活跃对话」，那张窗口开出来又立刻
   * 被 `close()`，用户看到的就是「闪一下就没了」——而真正的原因（要先打开一条对话）
   * 写在页面顶部的错误条里，而这一组在页面下方，滚到这儿的人根本看不到。
   * 所以这类前置失败**根本不占窗**，直接写进本行的错误提示（`manualAuthUrl` 那条
   * 黄字的位置），就在用户眼睛底下。
   */
  const startAuthFlow = () => {
    setManualAuthUrl("");
    setAuthError("");
    setError(null);
    if (!activeId) {
      fail(t("先打开一条对话，授权请求要发给那个 claude 进程", "Open a conversation first — authorization runs inside that claude process"));
      return;
    }
    const win = reserveAuthWindow();
    void (saved ? beginAuth(win) : install(true, win));
  };

  const uninstall = async () => {
    const ok = await askConfirm({
      title: t(`移除「${connector.title}」？`, `Remove ${connector.title}?`),
      message: t(
        "会删掉这条 MCP 配置；服务端那边的授权需要去厂商后台自行撤销。",
        "This deletes the MCP entry; revoke the grant on the vendor side separately.",
      ),
      danger: true,
      confirmText: t("移除", "Remove"),
    });
    if (ok) await remove("user", connector.name);
  };

  return (
    <div className="rounded-xl border border-line bg-panel/40 p-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[12.5px] font-medium text-ink">{connector.title}</span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                connected
                  ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                  : needsAuth || failed
                    ? "bg-amber-50 text-warn dark:bg-amber-950/30"
                    : "bg-panel-strong text-muted"
              }`}
            >
              {statusText()}
            </span>
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
            {t(connector.desc.zh, connector.desc.en)}
          </p>
          {rt?.error && <p className="mt-1 break-words text-[10.5px] text-warn">{rt.error}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {connector.auth.kind === "oauth" && !connected && (
            <Button size="sm" variant={saved ? "primary" : "ghost"} disabled={authing === connector.name} onClick={startAuthFlow}>
              {authing === connector.name ? t("授权中…", "Authorizing…") : saved ? t("连接", "Connect") : t("安装", "Install")}
            </Button>
          )}
          {/* 展开/收起只有这一颗，判据是 `saved || open || 有表单`（**不是 `saved`**）：
              ① 未添加的 Header 卡就是靠它把表单打开（文案「配置」）；
              ② 移除之后 `saved` 变 undefined 而 `open` 还是 true —— 按 `saved` 渲染
                 的话那一刻按钮整颗消失，表单留在展开状态却再也收不起来。
              OAuth 未添加的卡片没有表单（凭据由 CLI 存），所以不给这颗按钮。
              文案三档：收起 / 编辑（已添加）/ 配置（未添加）。 */}
          {(saved || open || connector.auth.kind !== "oauth") && (
            <Button size="sm" variant="ghost" onClick={() => setOpen((v) => !v)}>
              {open ? t("收起", "Close") : saved ? t("编辑", "Edit") : t("配置", "Set up")}
            </Button>
          )}
        </div>
      </div>

      {/* 授权这条路上的失败原因**写在本行**，不只在页面顶部的错误条里：
          这一组在页面下方，滚到这儿点「安装」的人看不到顶上那条，
          看到的就是「点了一下，窗口闪一下，什么都没发生」。 */}
      {authError && <p className="mt-1.5 break-words text-[10.5px] leading-relaxed text-warn">{authError}</p>}

      {manualAuthUrl && (
        <p className="mt-1.5 text-[11px] leading-relaxed text-warn">
          {t("浏览器拦住了自动打开的新窗口，请点这里完成授权：", "The browser blocked the new window — open the authorization page here:")}{" "}
          <a href={manualAuthUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-brand underline underline-offset-2">
            {t("打开授权页", "Open authorization page")}
          </a>
        </p>
      )}

      {open && (
        <div className="mt-2 space-y-2 border-t border-line pt-2">
          {connector.auth.kind !== "oauth" && (
            <label className="block">
              <span className="mb-1 block text-[11px] text-muted">{credentialLabel(t, connector)}</span>
              <input
                className={`${inputClass} font-mono`}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder={connector.auth.kind === "bearer" ? "Bearer token" : "token"}
                autoComplete="off"
                spellCheck={false}
              />
              <span className="mt-1 block text-[10.5px] leading-relaxed text-faint">
                {t(connector.auth.where.zh, connector.auth.where.en)}
              </span>
              {connector.auth.where.zh.includes("2 小时") && (
                <span className="mt-1 block text-[10.5px] leading-relaxed text-warn">
                  {t(
                    "这个 token 会过期：失效后模型会收到 401，回来换一个新的即可。",
                    "This token expires: after it does, tool calls return 401 — come back and paste a fresh one.",
                  )}
                </span>
              )}
            </label>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="primary" disabled={authing === connector.name} onClick={() => void install(false)}>
              {saved ? t("保存", "Save") : t("添加", "Add")}
            </Button>
            {saved && connected && (
              // 没有活跃对话时按钮禁用而不是点了没反应：mcp_clear_auth 是控制请求，
              // 得发给一条活着的会话。灰掉比「点了什么都不发生」诚实。
              <Button
                size="sm"
                variant="ghost"
                disabled={authing === connector.name || !activeId}
                title={activeId ? undefined : t("先打开一条对话", "Open a conversation first")}
                onClick={() => {
                  if (!activeId) {
                    setError(t("先打开一条对话，断开授权要发给那个 claude 进程", "Open a conversation first — signing out runs inside that claude process"));
                    return;
                  }
                  void logout(activeId, connector.name);
                }}
              >
                {t("断开授权", "Sign out")}
              </Button>
            )}
            {saved && (
              <Button size="sm" variant="ghost" onClick={() => void uninstall()}>
                {t("移除", "Remove")}
              </Button>
            )}
            {connector.auth.kind === "oauth" && (
              <span className="ml-auto inline-flex items-center gap-1 text-[10.5px] text-faint">
                <IconExternal size={11} />
                {t("授权页在新窗口打开", "Authorization opens in a new window")}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** 凭据在界面上的叫法：不同厂商给的东西不是一回事，别统一叫「token」。 */
function credentialLabel(t: ReturnType<typeof useT>, c: McpConnector): string {
  if (c.auth.kind === "bearer") return t("访问令牌", "Access token");
  if (c.auth.kind === "header") {
    // 企业微信用的是整条 URL 里的 apikey，腾讯会议与飞书是一个专用头。
    return c.auth.header === "Authorization" ? t("apikey", "apikey") : t(c.auth.header, c.auth.header);
  }
  return t("凭据", "Credential");
}

/** 整块（默认收起）。 */
export function ConnectorSettings() {
  const t = useT();
  const data = useMcpStore((s) => s.data);
  const runtime = useMcpStore((s) => s.runtime);
  const activeId = useAppStore((s) => s.activeId);
  const loadRuntime = useMcpStore((s) => s.loadRuntime);

  // 打开这一页时拉一次会话状态：`needs-auth` 与 `connected` 只有那个进程知道。
  useEffect(() => {
    void loadRuntime(activeId ?? "");
  }, [activeId, loadRuntime]);

  const installed = data.user.filter((s) => MCP_CONNECTORS.some((c) => c.name === s.name));
  const connectedCount = MCP_CONNECTORS.filter((c) => runtime[c.name]?.status === "connected").length;

  // 摘要：收起时就说明「装了几个、连了几个」。不知道状态时（没有活跃对话）
  // 只说装了哪些，不把「不知道」写成「未连接」。
  // 摘要措辞避开「添加」二字：页头的按钮就叫「添加」，折叠行里再出现一次会让人
  // 在无障碍树里分不清哪颗是哪颗（组件测试也是这么撞上的）。
  const summary = !installed.length
    ? t("未接入", "None")
    : !activeId
      ? t(`已接入 ${installed.length} 个`, `${installed.length} added`)
      : t(`${connectedCount}/${installed.length} 已连接`, `${connectedCount}/${installed.length} connected`);

  return (
    <div className="mb-5" data-mcp-card="connectors">
      <Collapsible title={t("官方连接器", "Official connectors")} icon={<IconGlobe size={13} />} summary={summary} tone="muted">
        <div className="space-y-2">
          <p className="text-[11px] leading-relaxed text-muted">
            {t(
              "厂商官方维护的远程 MCP 服务，装上就能在对话里直接使用。连接器一律写到用户级配置，换工作区不用重配；改完要重开会话才生效。",
              "Vendor-maintained remote MCP servers, usable in conversations once added. Connectors are written to user scope, so they survive workspace switches. Reopen a conversation to apply.",
            )}
          </p>
          {!activeId && (
            <p className="text-[11px] leading-relaxed text-warn">
              {t(
                "授权要发给正在运行的 claude 进程：先打开一条对话，再回来点「连接」。",
                "Authorization runs inside a live claude process — open a conversation first, then come back.",
              )}
            </p>
          )}
          {MCP_CONNECTOR_GROUPS.map((g) => (
            <div key={g.title ?? "_"} className="space-y-2">
              {/* 分组只在有 group 时出现：一个厂商多个独立服务时（如曾经的钉钉 12 个），
                  平铺会把上面那些单条厂商淹掉。 */}
              {g.title && <h4 className="pt-1 text-[11px] font-medium text-muted">{g.title}</h4>}
              {g.items.map((c) => (
                <ConnectorRow key={c.name} connector={c} />
              ))}
            </div>
          ))}
        </div>
      </Collapsible>
    </div>
  );
}
