// 「设置 → MCP → 内置浏览器」：平替版（2026-12-09）。
//
// 旧实现：node 运行时 + playwright 包 + 子进程 runner（依赖 nodejs_v24，页面常报「缺少 node」）。
// 现实现：Claude Code 2 二进制**自带** `mcp-browser` 子命令（CDP 直驱 chrome-headless-shell），
// 不需要 node、不需要 playwright 包。本页只展示真实状态 + 内核安装/移除。

import { useEffect, useState } from "react";
import { useT } from "../../lib/i18n";
import { useBrowserStore } from "../../store/useBrowserStore";
import { Button } from "../common/Button";
import { askConfirm } from "../common/SystemDialogs";
import { IconAlert, IconCheck, IconDownload, IconMonitor, IconTrash } from "../common/Icons";

export function BrowserSettings() {
  const t = useT();
  const status = useBrowserStore((s) => s.status);
  const busy = useBrowserStore((s) => s.busy);
  const error = useBrowserStore((s) => s.error);
  const load = useBrowserStore((s) => s.load);
  const install = useBrowserStore((s) => s.install);
  const remove = useBrowserStore((s) => s.remove);

  const [open, setOpen] = useState(true);

  useEffect(() => {
    void load();
  }, [load]);

  const installed = status?.installed ?? false;
  const engine = status?.engine ?? "chrome-headless-shell (CDP)";
  const runner = status?.runner ?? "mcp-browser (built-in)";
  const tools = status?.mcp_server?.tools ?? [];
  const version = status?.version || "";

  const confirmRemove = async () => {
    const ok = await askConfirm({
      title: t("删除浏览器内核？", "Remove browser engine?"),
      message: t(
        `会删除已下载的 Chromium 无头内核（约 260MB）。\n\n已经打开浏览器的会话会失效，下次使用时需要重新安装。`,
        `This deletes the downloaded Chromium headless engine (~260MB).\n\nSessions with an open browser will break until you install it again.`,
      ),
      confirmText: t("删除", "Remove"),
      danger: true,
    });
    if (ok) await remove();
  };

  return (
    <div className="mb-5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left text-[12px] font-medium text-ink hover:bg-black/5 dark:hover:bg-white/5"
      >
        <IconMonitor size={13} />
        <span className="min-w-0 flex-1 truncate">{t("内置浏览器", "Built-in browser")}</span>
        <span className={`shrink-0 text-[11px] ${installed ? "text-muted" : "text-warn"}`}>
          {installed ? t("已就绪", "Ready") : t("未安装", "Not installed")}
        </span>
      </button>

      {open && (
        <div className="mt-1 pl-1">
          <p className="mb-2 text-[11px] leading-relaxed text-muted">
            {t(
              "让模型用真实浏览器打开页面：JS 渲染、登录态、点击翻页、截图确认布局。由本应用自带驱动，无需额外运行时。",
              "Lets the model drive a real browser: JS-rendered pages, login state, clicking, screenshots. Driven by this app itself; no extra runtime needed.",
            )}
          </p>

          {error && (
            <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
              <IconAlert size={12} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          <div className="space-y-1.5">
            {/* 驱动：本二进制自带（不再依赖 node/playwright） */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
              <span className="text-[12px] font-medium text-ink">{t("驱动", "Driver")}</span>
              <span className="font-mono text-[11px] text-muted">{runner}</span>
              <span className="ml-auto flex items-center gap-1 text-[11px] text-muted">
                <IconCheck size={12} className="text-brand" />
                {t("内置，无需 node", "built-in, no node needed")}
              </span>
            </div>

            {/* 内核：chrome-headless-shell */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
              <span className="text-[12px] font-medium text-ink">{t("内核", "Engine")}</span>
              <span className="font-mono text-[11px] text-muted">{engine}</span>
              {version && <span className="font-mono text-[10px] text-faint">{version}</span>}
              <span className="ml-auto flex items-center gap-1 text-[11px]">
                {installed ? (
                  <>
                    <IconCheck size={12} className="text-brand" />
                    <span className="text-muted">{t("可用", "Available")}</span>
                  </>
                ) : (
                  <span className="text-faint">{t("未安装", "Not installed")}</span>
                )}
              </span>
            </div>

            {/* 工具面：MCP 会话里模型能用的工具 */}
            {tools.length > 0 && (
              <div className="rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-medium text-ink">{t("工具面", "Tools")}</span>
                  <span className="text-[11px] text-muted">{t(`${tools.length} 个`, `${tools.length} tools`)}</span>
                </div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {tools.map((name: string) => (
                    <span key={name} className="rounded bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-muted dark:bg-white/10">
                      {name}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="mt-2 flex items-center gap-2">
            <Button
              variant={installed ? "secondary" : "primary"}
              size="sm"
              icon={<IconDownload size={13} />}
              disabled={busy}
              onClick={() => void install()}
            >
              {busy ? t("处理中…", "Working…") : installed ? t("重新安装", "Reinstall") : t("安装内核", "Install engine")}
            </Button>
            {installed && (
              <button
                type="button"
                onClick={() => void confirmRemove()}
                disabled={busy}
                className="rounded-md p-1.5 text-muted transition hover:bg-black/5 hover:text-danger disabled:opacity-30 dark:hover:bg-white/10"
                aria-label={t("删除内核", "Remove engine")}
                title={t("删除内核", "Remove engine")}
              >
                <IconTrash size={14} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
