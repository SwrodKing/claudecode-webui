// 「设置 → 部署」：claude 二进制只读信息 + 命令沙箱依赖。
// claude 由飞牛共享安装提供（fpk main 注入路径），本应用不检查更新、不下载、不切换版本。

import { useEffect, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useT } from "../../lib/i18n";
import { Button } from "../common/Button";
import { IconAlert, IconCheck, IconDownload } from "../common/Icons";
import { Section, SettingRow, SettingRows } from "./settings/Section";

function StatusPill({ tone, icon, children }: {
  tone: "ok" | "warn" | "muted";
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  const cls = tone === "ok" ? "bg-ok/10 text-ok"
    : tone === "warn" ? "bg-warn/10 text-warn"
    : "border border-line text-muted";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] ${cls}`}>
      {icon}{children}
    </span>
  );
}

export function DeploySettings() {
  const t = useT();
  const claude = useAppStore((s) => s.claude);
  const loadClaudeStatus = useAppStore((s) => s.loadClaudeStatus);
  const sandbox = useAppStore((s) => s.sandbox);
  const loadSandboxStatus = useAppStore((s) => s.loadSandboxStatus);
  const installSandbox = useAppStore((s) => s.installSandbox);
  const [sandboxBusy, setSandboxBusy] = useState(false);

  useEffect(() => {
    void loadClaudeStatus();
    void loadSandboxStatus();
  }, [loadClaudeStatus, loadSandboxStatus]);

  const active = claude?.active ?? "";
  const installed = claude?.installed ?? [];

  return (
    <div className="mx-auto max-w-2xl pb-2">
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold text-ink">{t("部署", "Deployment")}</h3>
        <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
          {t(
            "claude 二进制由飞牛共享安装提供；本应用不下载、不更新、不切换版本。",
            "The claude binary comes from the shared fnOS installation; no download, update, or version switching here.",
          )}
        </p>
      </div>

      <div className="mt-5 space-y-5">
        <Section title={t("claude 二进制", "claude binary")}>
          <SettingRows>
            <SettingRow title={t("当前版本", "Current version")}>
              <div className="flex items-center gap-2">
                <StatusPill tone={installed.length > 0 ? "ok" : "warn"}
                  icon={installed.length > 0 ? <IconCheck size={10} /> : <IconAlert size={10} />}>
                  {active || t("未检测到", "Not detected")}
                </StatusPill>
              </div>
            </SettingRow>
          </SettingRows>
        </Section>

        <Section title={t("命令沙箱依赖", "Command sandbox dependency")}>
          <SettingRows>
            <SettingRow
              title="bubblewrap"
              desc={
                <>
                  {t(
                    "「工作区内修改」与「仅查看」两档权限靠命令沙箱实现。装上之后沙箱会自动开启。",
                    "The Edit workspace and Read only permission modes rely on the command sandbox. Installing it enables the sandbox automatically.",
                  )}
                  {sandbox?.available && sandbox.version && (
                    <span className="mt-1 block truncate font-mono text-[10px] text-faint">
                      {sandbox.version}
                      {sandbox.managed ? t(" · 由本应用托管", " · managed by this app") : t(" · 来自系统", " · from the system")}
                    </span>
                  )}
                </>
              }
            >
              <div className="flex items-center gap-2">
                <StatusPill tone={sandbox?.available ? "ok" : "warn"}
                  icon={sandbox?.available ? <IconCheck size={10} /> : <IconAlert size={10} />}>
                  {sandbox?.available ? t("已安装", "Installed") : t("未安装", "Not installed")}
                </StatusPill>
                <Button
                  variant={sandbox?.available ? "secondary" : "primary"}
                  size="sm"
                  icon={<IconDownload size={13} />}
                  disabled={sandboxBusy}
                  onClick={async () => {
                    setSandboxBusy(true);
                    try { await installSandbox(); } finally { setSandboxBusy(false); }
                  }}
                >
                  {sandboxBusy ? t("安装中…", "Installing…") : sandbox?.available ? t("重新安装", "Reinstall") : t("安装", "Install")}
                </Button>
              </div>
            </SettingRow>
          </SettingRows>
          {sandbox && !sandbox.available && sandbox.note && (
            <p className="mt-2 break-words text-[10.5px] leading-relaxed text-faint">{sandbox.note}</p>
          )}
        </Section>
      </div>
    </div>
  );
}
