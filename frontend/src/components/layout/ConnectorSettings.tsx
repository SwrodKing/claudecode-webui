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

  const install = async (withAuth: boolean) => {
    if (!saved && connector.auth.kind !== "oauth" && !secret.trim()) {
      setError(t(`先填 ${credentialLabel(t, connector)}`, `Enter the ${credentialLabel(t, connector)} first`));
      return;
    }
    const draft = buildConnectorServer(connector, secret);
    const ok = await save({ ...draft, scope: "user", disabled: false, config_path: "" });
    if (!ok) return;
    if (withAuth) await beginAuth();
  };

  const beginAuth = async () => {
    if (!activeId) {
      setError(t("先打开一条对话，授权请求要发给那个 claude 进程", "Open a conversation first — authorization runs inside that claude process"));
      return;
    }
    const res = await startAuth(activeId, "user", connector.name, mcpCallbackUrl(runtimeBase()));
    if (!res) return;
    if (res.callback_port) {
      // 不该出现（我们一直带 redirectUri）。真出现说明 CLI 没接受我们给的地址，
      // 转去自己监听了 localhost —— 而 NAS 上那个地址浏览器根本到不了。
      // **把那一轮作废**：CLI 那边还挂着一个等 localhost 的授权，不清掉的话
      // 下一次「连接」可能撞上它（"a sign-in is already in progress"）。
      setError(
        t(
          `claude 没有接受 ${res.redirect_uri ?? "回调地址"}，而是改去监听 localhost（浏览器到不了 NAS 的这个地址）。已取消这一轮，请检查反代的 X-Forwarded-Proto / Host。`,
          `claude rejected ${res.redirect_uri ?? "our callback URL"} and fell back to a localhost listener the browser cannot reach on a NAS. That attempt has been cancelled — check X-Forwarded-Proto / Host on the reverse proxy.`,
        ),
      );
      if (activeId) await logout(activeId, connector.name);
      return;
    }
    authPending.current = true;
    window.open(res.auth_url, "_blank", "noopener,noreferrer");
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
            <Button size="sm" variant={saved ? "primary" : "ghost"} disabled={authing === connector.name} onClick={() => void (saved ? beginAuth() : install(true))}>
              {authing === connector.name ? t("授权中…", "Authorizing…") : saved ? t("连接", "Connect") : t("安装", "Install")}
            </Button>
          )}
          {connector.auth.kind !== "oauth" && !saved && (
            <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
              {t("配置", "Set up")}
            </Button>
          )}
          {saved && (
            <Button size="sm" variant="ghost" onClick={() => setOpen((v) => !v)}>
              {open ? t("收起", "Close") : t("编辑", "Edit")}
            </Button>
          )}
        </div>
      </div>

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
              {/* 分组只在有 group 时出现（目前只有钉钉）：它有 12 个独立服务，
                  平铺时「日历 / 文档 / 待办…」会淹掉上面的 Notion / Linear。 */}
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
