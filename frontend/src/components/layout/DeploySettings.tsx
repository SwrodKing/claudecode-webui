// 「设置 → 部署」：claude 二进制的版本管理 + 命令沙箱依赖。
//
// 应用不再内置 claude：二进制按版本从 npm 平台包下载到数据目录，按版本号隔离
// 存放，面板里可以切换生效版本。切换只影响之后新建的会话——已经在跑的 claude
// 进程把二进制载入了内存，不会也不需要热替换。
//
// 这一页回答的第一性问题只有一个：**现在能不能用、跑的是哪个版本、有没有更新**。
// 所以顶部只在需要动手时给一块提示（没装任何版本 / 有更新），下面才是「能改什么」
// （已安装清单 / 下载源 / 安装 / 沙箱依赖）。已安装且已是最新时那块是空的——
// 那时这一页唯一的信息由清单第一行（带「使用中」徽章）给。
//
// 三条硬约定（细节见 `frontend/AGENTS.md` 第 26.0 条）：
//   - 不显示安装路径，只报来源（托管 / 系统）；
//   - 「已完成」用徽章表达，**不摆禁用按钮**；
//   - 状态胶囊只走主题令牌（`StatusPill`），不要在这里写死 emerald/amber 色值。

import { useEffect, useState, type ReactNode } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useT } from "../../lib/i18n";
import { formatBytes } from "../../lib/attachments";
import { Select } from "../common/Select";
import { Button } from "../common/Button";
import { askConfirm } from "../common/SystemDialogs";
import {
  IconAlert,
  IconCheck,
  IconClose,
  IconDownload,
  IconRefresh,
  IconTrash,
} from "../common/Icons";
import type { ClaudeJobPhase, ClaudeSource, ClaudeVersion } from "../../transport/types";
import { Section, SettingRow, SettingRows } from "./settings/Section";

const SOURCES: { value: ClaudeSource; zh: string; en: string }[] = [
  { value: "npmmirror", zh: "阿里云镜像", en: "Alibaba Cloud mirror" },
  { value: "tencent", zh: "腾讯云镜像", en: "Tencent Cloud mirror" },
  { value: "huawei", zh: "华为云镜像", en: "Huawei Cloud mirror" },
  { value: "official", zh: "官方 npm registry", en: "Official npm registry" },
];

/** 阶段 → 文案。phase 是后端定义的字符串，映射不到时原样显示。 */
function phaseLabel(phase: ClaudeJobPhase, t: (zh: string, en: string) => string): string {
  switch (phase) {
    case "downloading":
      return t("下载中", "Downloading");
    case "extracting":
      return t("解包中", "Extracting");
    case "verifying":
      return t("校验并试运行", "Verifying");
    case "done":
      return t("安装完成", "Installed");
    case "error":
      return t("安装失败", "Failed");
    case "cancelled":
      return t("已取消", "Cancelled");
    default:
      return phase;
  }
}

/**
 * 状态胶囊：版本徽章与沙箱依赖共用。
 *
 * **色调只走主题令牌**（`ok` / `warn` / `muted`），不要像以前那样给沙箱那一颗
 * 单独写 `bg-emerald-50 dark:bg-emerald-950/40` —— 同一页里两处「已安装」用两套
 * 色值，切主题时其中一处必然漂移。
 */
function StatusPill({
  tone,
  icon,
  children,
}: {
  tone: "ok" | "warn" | "muted";
  icon?: ReactNode;
  children: ReactNode;
}) {
  const cls =
    tone === "ok"
      ? "bg-ok/10 text-ok"
      : tone === "warn"
        ? "bg-warn/10 text-warn"
        : "border border-line text-muted";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] ${cls}`}>
      {icon}
      {children}
    </span>
  );
}

export function DeploySettings() {
  const t = useT();
  const claude = useAppStore((s) => s.claude);
  const claudeError = useAppStore((s) => s.claudeError);
  const loadClaudeStatus = useAppStore((s) => s.loadClaudeStatus);
  const checkClaudeUpdate = useAppStore((s) => s.checkClaudeUpdate);
  const installClaude = useAppStore((s) => s.installClaude);
  const cancelClaudeInstall = useAppStore((s) => s.cancelClaudeInstall);
  const clearClaudeJob = useAppStore((s) => s.clearClaudeJob);
  const deleteClaudeVersion = useAppStore((s) => s.deleteClaudeVersion);
  const setClaudeActive = useAppStore((s) => s.setClaudeActive);
  const setClaudeSource = useAppStore((s) => s.setClaudeSource);
  // 命令沙箱依赖（bubblewrap）：沙箱是「工作区内命令免审批」的前提，
  // 但它要一个额外的可执行文件，所以装在这里、开关在「设置 → CLI」。
  const sandbox = useAppStore((s) => s.sandbox);
  const loadSandboxStatus = useAppStore((s) => s.loadSandboxStatus);
  const installSandbox = useAppStore((s) => s.installSandbox);
  const [sandboxBusy, setSandboxBusy] = useState(false);

  const [versions, setVersions] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [picked, setPicked] = useState("");
  const [installing, setInstalling] = useState(false);
  /** 清除下载记录在请求中：按钮期间禁用，避免连点发出两条清空请求。 */
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    void loadClaudeStatus();
    void loadSandboxStatus();
  }, [loadClaudeStatus, loadSandboxStatus]);

  // 安装完成后刷新可用列表，避免"刚装完还是旧的最新版"。
  useEffect(() => {
    if (claude?.job?.phase === "done" || claude?.job?.phase === "error" || claude?.job?.phase === "cancelled") {
      setInstalling(false);
    }
  }, [claude?.job?.phase]);

  const installed = claude?.installed ?? [];
  const active = claude?.active ?? "";
  const latest = claude?.latest ?? "";
  const job = claude?.job ?? null;
  const busy = installing || (job !== null && (job.phase === "downloading" || job.phase === "extracting" || job.phase === "verifying"));
  const outdated = Boolean(claude?.update_available && latest && active);

  const check = async () => {
    setChecking(true);
    const res = await checkClaudeUpdate();
    setChecking(false);
    if (res) {
      setVersions(res.versions);
      if (!picked) setPicked(res.latest);
    }
  };

  const install = async (version: string) => {
    if (!version) return;
    setInstalling(true);
    await installClaude(version, claude?.source);
    setInstalling(false);
  };

  const removeVersion = async (v: ClaudeVersion) => {
    // 还有会话在这个二进制上跑时，删除会先把它们结束掉（后端会等进程退出再删目录），
    // 所以确认框必须把这个影响说清楚：那是用户正在跑的对话。
    const inUse = v.in_use ?? 0;
    const ok = await askConfirm({
      title: t("删除 claude 版本", "Delete claude version"),
      message:
        inUse > 0
          ? t(
              `删除 ${v.version}？有 ${inUse} 个对话正在使用该版本，它们会先被结束，然后移除该版本目录。`,
              `Delete ${v.version}? ${inUse} conversation(s) are still using it — they will be ended first, then the version directory is removed.`,
            )
          : t(
              `删除 ${v.version}？该版本目录会被移除；当前生效的版本不能删。`,
              `Delete ${v.version}? Its version directory is removed; the active version cannot be deleted.`,
            ),
      danger: true,
      confirmText: t("删除", "Delete"),
    });
    if (ok) await deleteClaudeVersion(v.version);
  };

  const pct = job && job.total > 0 ? Math.min(100, Math.round((job.downloaded / job.total) * 100)) : 0;

  /**
   * 清除下载记录。**不弹确认**：它只抹掉一行状态，「装好的版本」与磁盘上的东西
   * 一个都不动——相比之下删版本会真的删目录、结束对话，那才需要二次确认。
   */
  const clearJob = async () => {
    setClearing(true);
    try {
      await clearClaudeJob();
    } finally {
      setClearing(false);
    }
  };

  // 可安装列表：优先用「检查更新」的结果；没查过就只给最新版（后端的状态里
  // `latest` 是上一次检查的缓存，进程刚起来时可能为空）。
  const candidates = versions.length > 0 ? versions : latest ? [latest] : [];
  // 下拉里显示的版本必须就是「安装」按钮会装的那个：picked 为空时下拉回落
  // candidates[0]，而按钮却因为 !picked 一直禁用，看起来像是装不了。
  const installVersion = picked || candidates[0] || "";
  const pickedInstalled = installed.some((v) => v.version === installVersion);

  return (
    <div className="mx-auto max-w-2xl pb-2">
      {/* 页头只留标题与一句说明：**「检查更新」不在这里**。
          它是「安装与更新」那一块的动作（查的是 registry 有什么可装、可升级），
          钉在页头右上角时读起来像整页的全局动作，离它真正作用的那两行（下载源 /
          要安装的版本）隔着整份已安装清单。没装任何版本时也不影响：那一块本来就
          给得出「检查更新」，而顶部提示块会说清「会话起不来、去哪装」。 */}
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold text-ink">{t("部署", "Deployment")}</h3>
        <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
          {t(
            "claude 二进制按版本安装在本机，切换只影响之后新建的会话。",
            "claude binaries are installed per version on this machine; switching only affects conversations started afterwards.",
          )}
        </p>
      </div>

      {/* 需要行动的两种状态各占一块，**已安装且已是最新时这里什么都不画**：
          那种情况下这一页唯一的信息是「跑的是哪个版本」，而下面清单的第一行
          （带「使用中」徽章）已经说了。再摆一张状态卡就是同一句话在同一屏出现两次。 */}
      {installed.length === 0 && !busy ? (
        <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-warn/40 bg-warn/[0.07] px-3 py-2.5">
          <IconAlert size={14} className="mt-0.5 shrink-0 text-warn" />
          <div className="min-w-0 text-[11.5px] leading-relaxed text-ink">
            <div className="font-medium">{t("尚未安装任何版本", "No version installed")}</div>
            <div className="mt-0.5 text-muted">
              {t(
                "claude 会话无法启动。选一个下载源，在下面安装最新版。",
                "Conversations cannot start. Pick a download source and install the latest version below.",
              )}
            </div>
          </div>
        </div>
      ) : outdated ? (
        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-brand/35 bg-brand-soft px-3 py-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand/15 text-brand">
            <IconDownload size={14} />
          </span>
          <span className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-ink">
            {t(
              `有可用的新版本 ${latest}，当前运行的是 ${active}。`,
              `Version ${latest} is available; ${active} is running.`,
            )}
          </span>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void install(latest)}>
            {t(`更新到 ${latest}`, `Update to ${latest}`)}
          </Button>
        </div>
      ) : null}

      <div className="mt-5 space-y-5">
        <Section
          title={t("已安装版本", "Installed versions")}
          desc={t(
            "点「切换」把某个版本设为新建会话使用的二进制；正在跑的会话不受影响。",
            "Use “Switch” to select the binary for new conversations; running sessions are unaffected.",
          )}
        >
          {installed.length === 0 ? (
            <p className="rounded-lg border border-dashed border-line-strong px-3 py-5 text-center text-[11.5px] text-faint">
              {t("暂无已安装版本", "Nothing installed yet")}
            </p>
          ) : (
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
              {installed.map((v) => {
                const isActive = v.version === active;
                return (
                  <li
                    key={v.version}
                    // 窄屏时右侧那一组（体积 + 按钮）整体换到下一行：版本号与徽章
                    // 不该被「切换」挤成两半，而体积本身是最不值得占宽度的一项。
                    className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2"
                  >
                    <span className={`font-mono text-[12px] ${isActive ? "font-medium text-ink" : "text-ink-2"}`}>
                      {v.version}
                    </span>
                    {isActive ? (
                      <StatusPill tone="ok" icon={<IconCheck size={10} />}>
                        {t("使用中", "In use")}
                      </StatusPill>
                    ) : (
                      v.version === latest && <StatusPill tone="muted">{t("最新", "Latest")}</StatusPill>
                    )}
                    {(v.in_use ?? 0) > 0 && (
                      <StatusPill tone="muted">{t(`${v.in_use} 个对话使用中`, `${v.in_use} in use`)}</StatusPill>
                    )}
                    <span className="ml-auto shrink-0 font-mono text-[10.5px] text-faint">{formatBytes(v.size)}</span>
                    {/* 生效版本那一行**没有按钮**：以前这里摆一颗禁用的「当前」，
                        它在视觉上就是一颗灰掉的按钮，读起来像「点了没反应」而不是
                        「不需要操作」。这一行的状态已经由「使用中」那枚徽章说清楚了。 */}
                    {!isActive && (
                      <div className="flex shrink-0 items-center gap-1">
                        {/* 行内按钮的**可见文字只有两个字**（「切换」），完整说法放
                            `aria-label`：四字标签在 320px 宽里会把版本号挤成省略号，
                            而「切换到此版本」这层语义并不需要一直挂在屏幕上。 */}
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          aria-label={t("切换到此版本", "Use this version")}
                          onClick={() => void setClaudeActive(v.version)}
                        >
                          {t("切换", "Switch")}
                        </Button>
                        <button
                          type="button"
                          onClick={() => void removeVersion(v)}
                          disabled={busy}
                          className="rounded-md p-1.5 text-muted transition hover:bg-black/5 hover:text-danger disabled:opacity-30 dark:hover:bg-white/10"
                          aria-label={`${t("删除版本", "Delete version")} ${v.version}`}
                          title={t("删除版本", "Delete version")}
                        >
                          <IconTrash size={14} />
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Section>

        {/* 下载源与「选哪个版本装」是同一件事的两半（源只影响下载），所以并进同一块：
            分成两个 Section 时中间隔着一条分隔线，读起来像两个互不相关的设置。
            **「检查更新」也在这块里**：它查的是「registry 有什么可装、可升级」，
            与下面这两行是同一件事，钉在页头右上角只会让它离作用对象隔着整份清单。 */}
        <Section
          title={t("安装与更新", "Install & update")}
          actions={
            <Button
              size="sm"
              variant="secondary"
              icon={<IconRefresh size={13} />}
              disabled={checking || busy}
              onClick={() => void check()}
            >
              {checking ? t("检查中…", "Checking…") : t("检查更新", "Check for updates")}
            </Button>
          }
        >
          <SettingRows>
            <SettingRow
              title={t("下载源", "Download source")}
              desc={t("claude 平台包从哪个 npm 镜像取。国内网络优先用镜像。", "Which npm mirror the platform package comes from.")}
            >
              <Select
                variant="pill"
                value={claude?.source ?? "npmmirror"}
                ariaLabel={t("下载源", "Download source")}
                onChange={(v) => void setClaudeSource(v)}
                options={SOURCES.map((s) => ({ value: s.value, label: t(s.zh, s.en) }))}
                menuWidth={180}
              />
            </SettingRow>

            <SettingRow
              title={t("要安装的版本", "Version to install")}
              desc={
                candidates.length === 0
                  ? t("还没有可安装的版本列表，先点上面「检查更新」。", "No installable versions yet — use “Check for updates” above first.")
                  : t(`共 ${candidates.length} 个可选版本`, `${candidates.length} available`)
              }
            >
              <div className="flex items-center gap-2">
                {candidates.length > 0 && (
                  <Select
                    variant="pill"
                    value={installVersion}
                    ariaLabel={t("要安装的版本", "Version to install")}
                    onChange={setPicked}
                    // 下拉里只给版本号，**不追加「· 已安装」**：装没装由右边那枚徽章说，
                    // 两处同时标注时选中的那一条会在同一行里出现两次「已安装」。
                    options={candidates.map((v) => ({ value: v, label: v }))}
                    menuWidth={180}
                  />
                )}
                {/* 选中的版本已经装过时**不给按钮**，给一枚徽章：一颗 `disabled` 的
                    `primary` 按钮仍然是品牌色的实心块（只是淡了一点），看起来像
                    「能点、只是暂时不让你点」，而这里的事实是「这件事已经做完了」。 */}
                {pickedInstalled ? (
                  <StatusPill tone="ok" icon={<IconCheck size={10} />}>
                    {t("已安装", "Installed")}
                  </StatusPill>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<IconDownload size={13} />}
                    disabled={busy || !installVersion}
                    onClick={() => void install(installVersion)}
                  >
                    {busy ? t("安装中…", "Installing…") : t("安装", "Install")}
                  </Button>
                )}
              </div>
            </SettingRow>
          </SettingRows>

          {/* 进度块紧跟操作行：它就是那颗按钮的反馈，隔一段距离放着会让人以为
              没点着（以前它和按钮之间还夹着「更新到 X」那颗按钮）。 */}
          {job && (
            <div className="mt-3 rounded-xl border border-line bg-panel px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]">
                <StatusPill
                  tone={job.phase === "error" ? "warn" : job.phase === "done" ? "ok" : "muted"}
                  icon={job.phase === "done" ? <IconCheck size={10} /> : undefined}
                >
                  {phaseLabel(job.phase, t)}
                </StatusPill>
                <span className="font-mono text-[11.5px] text-ink">{job.version}</span>
                {/* 右端这一组（字节数 + 动作）整体 `ml-auto`。
                    **不要把 `ml-auto` 分开挂在两个子元素上**：flex 会把剩余空间在两处
                    均分，字节数会被推到中间去。 */}
                <div className="ml-auto flex items-center gap-2">
                  {job.total > 0 && job.phase !== "error" && (
                    <span className="font-mono text-[10.5px] text-faint">
                      {formatBytes(job.downloaded)} / {formatBytes(job.total)}
                    </span>
                  )}
                  {busy ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<IconClose size={13} />}
                      onClick={() => void cancelClaudeInstall()}
                    >
                      {t("取消安装", "Cancel")}
                    </Button>
                  ) : (
                    // 终态才给「清除记录」：进行中那条进度是「取消安装」的承载体，
                    // 清掉它等于让一次仍在跑的下载从界面上消失。
                    <button
                      type="button"
                      onClick={() => void clearJob()}
                      disabled={clearing}
                      className="rounded-md p-1.5 text-muted transition hover:bg-black/5 hover:text-ink disabled:opacity-30 dark:hover:bg-white/10"
                      aria-label={t("清除下载记录", "Clear download record")}
                      title={t("清除下载记录", "Clear download record")}
                    >
                      <IconTrash size={13} />
                    </button>
                  )}
                </div>
              </div>
              {job.phase !== "error" && job.phase !== "cancelled" && (
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/10">
                  <div
                    className="h-full rounded-full bg-brand transition-[width] duration-300"
                    style={{ width: `${job.phase === "done" ? 100 : pct}%` }}
                  />
                </div>
              )}
              {job.phase === "error" && job.error && (
                <p className="mt-1.5 break-words text-[10.5px] leading-relaxed text-danger">{job.error}</p>
              )}
              {job.phase === "cancelled" && (
                <p className="mt-1.5 text-[10.5px] leading-relaxed text-muted">
                  {t("安装已取消，临时文件已清理。", "Installation cancelled; temporary files were cleaned up.")}
                </p>
              )}
            </div>
          )}
        </Section>

        {claudeError && (
          <p className="flex items-start gap-1.5 rounded-lg border border-danger/30 bg-danger/[0.06] px-3 py-2 text-[11px] leading-relaxed text-danger">
            <IconAlert size={13} className="mt-[1px] shrink-0" />
            <span className="min-w-0 break-words">{claudeError}</span>
          </p>
        )}

        {/* 命令沙箱依赖：与 claude 版本无关的另一件可执行文件，但它同样属于
            「这台机器上要装点什么才能用」，所以放在这一页。
            装完自动把沙箱打开（store.installSandbox 里做），不必再回 CLI 页拨开关。 */}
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
                  {/* 只报版本与来源（托管 / 系统），**不显示安装路径**：这一页
                      回答的是「装没装、用的哪个版本」，路径既不是用户能改的选项，
                      又在窄屏上必然截断成半行看不懂的东西，需要它的是排障而不是配置。 */}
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
                <StatusPill
                  tone={sandbox?.available ? "ok" : "warn"}
                  icon={sandbox?.available ? <IconCheck size={10} /> : <IconAlert size={10} />}
                >
                  {sandbox?.available ? t("已安装", "Installed") : t("未安装", "Not installed")}
                </StatusPill>
                <Button
                  variant={sandbox?.available ? "secondary" : "primary"}
                  size="sm"
                  icon={<IconDownload size={13} />}
                  disabled={sandboxBusy}
                  onClick={async () => {
                    setSandboxBusy(true);
                    try {
                      await installSandbox();
                    } finally {
                      setSandboxBusy(false);
                    }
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
