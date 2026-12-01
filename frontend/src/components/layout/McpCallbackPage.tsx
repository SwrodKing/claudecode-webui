import { useEffect, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { apiUrl } from "../../lib/runtime";
import { mcpCallbackSucceeded, readMcpCallback } from "../../lib/mcpAuth";

/**
 * 远程 MCP 授权回来时落到的页面。
 *
 * 它**不挂应用壳层**（`main.tsx` 按路径直接渲染）：不经过令牌门、不建 WS。授权回来时
 * 用户不该被丢进一个半初始化的应用里；而且这条回调常常来自另一台设备（手机扫码），
 * 那边的浏览器根本没有我们的登录态。
 *
 * 它只做一件事：把整个回调地址 POST 给后端，由后端转交给发起授权的那条会话去换 token。
 * **不在前端拼回调地址**——授权服务器给的 query 顺序、额外参数都可能变，原样转发最稳。
 *
 * 会话 id 不由这里给：授权常常在另一台设备上完成，发起方拿不到它。后端按 URL 里的
 * state 反查（见 gateway.mcp_pending.go）。
 */
export function McpCallbackPage() {
  const t = useT();
  const [query] = useState(() => readMcpCallback(window.location.search));
  // 授权码是一次性的：第二次提交必然被 CLI 拒（invalid_grant），而 dev 下的
  // StrictMode 会把 effect 跑两遍、第二次覆盖掉第一次的成功结果——页面就变成
  // 「授权没有完成」，而其实已经成功了。用 ref 保证只提交一次。
  const submitted = useRef(false);
  const [state, setState] = useState<"working" | "ok" | "fail">("working");
  const [detail, setDetail] = useState("");

  useEffect(() => {
    if (submitted.current) return;
    submitted.current = true;
    if (!mcpCallbackSucceeded(query)) {
      setState("fail");
      setDetail(query.errorDescription || query.error || t("没有拿到授权码", "No authorization code was returned"));
      return;
    }
    let alive = true;
    // 原样转发整个地址（含 code 与 state）：state 的比对在后端与 CLI 之间完成，
    // 这里不解码、不缓存，也就没有「本地校验写错反而放行」的可能。
    const callbackUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;
    fetch(apiUrl("/api/mcp/auth/callback"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_url: callbackUrl }),
      cache: "no-store",
    })
      .then(async (res) => {
        const text = await res.text();
        let body: { ok?: boolean; note?: string; error?: string } | null = null;
        try {
          body = text ? (JSON.parse(text) as { ok?: boolean; note?: string; error?: string }) : null;
        } catch {
          body = null;
        }
        if (!alive) return;
        if (res.ok && body?.ok) {
          setState("ok");
          setDetail(body.note ?? "");
        } else {
          setState("fail");
          // 后端每条失败都带一句人话。拿不到时**按状态码分档说**，别把
          // 「HTTP 410」直接摆给用户——那既不是原因也给不出下一步。
          setDetail(body?.error || httpAdvice(res.status, t));
        }
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setState("fail");
        setDetail(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [query, t]);

  const title =
    state === "ok"
      ? t("授权完成", "Authorization complete")
      : state === "fail"
        ? t("授权没有完成", "Authorization did not complete")
        : t("正在完成授权…", "Finishing authorization…");

  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-canvas px-6">
      <div className="w-full max-w-sm space-y-3 text-center">
        <p className="text-[15px] font-semibold text-ink">{title}</p>
        {detail && <p className="text-[11.5px] break-words text-warn">{detail}</p>}
        <p className="text-[11.5px] leading-relaxed text-muted">
          {state === "ok"
            ? t("可以关掉这一页，回到应用里继续。", "You can close this page and go back to the app.")
            : state === "fail"
              ? t("回到设置 → MCP 重新点一次「连接」。", "Go back to Settings → MCP and press Connect again.")
              : t("请稍候。", "Please wait.")}
        </p>
      </div>
    </div>
  );
}

/**
 * 后端没给原因时的兜底说法。
 *
 * 410 是最常见的一种：这张授权已过期（15 分钟）或进程重启过，内存里那张表没了。
 * 「HTTP 410」对用户没有信息量，而「重新发起一次」才是他该做的事。
 */
function httpAdvice(status: number, t: (zh: string, en: string) => string): string {
  if (status === 410) {
    return t("这次授权已过期（超过 15 分钟，或应用重启过），请重新发起。", "This authorization expired (older than 15 minutes, or the app restarted). Start it again.");
  }
  if (status === 409) {
    return t("那条对话已经不在运行了，请重新打开它再发起授权。", "That conversation is no longer running. Reopen it and start again.");
  }
  if (status === 502) {
    return t("claude 拒绝了这次回调（授权码可能已失效），请重新发起。", "claude rejected this callback (the code may have expired). Start again.");
  }
  return t(`回调没有成功（HTTP ${status}），请重新发起。`, `The callback did not succeed (HTTP ${status}). Start again.`);
}
