// 「插件」整页视图：驱动 `claude plugin`，管理已安装插件与 marketplace。
//
// 布局对齐 DSH 的插件页：页头（标题 + 一句说明 + 右上动作）→ 两个页签（已安装 /
// 插件市场）→ 各自的内容。**两件事分开**：已安装回答「我现在有什么」，市场回答
// 「还能装什么、从哪来」。以前它们和「市场来源」输入框挤在同一列里，谁也说不清
// 哪块归谁，而市场目录一有几千条就把已安装列表顶出屏幕。
//
// 三处必须说清楚的事：
//   1. 插件能在会话里执行命令（hooks）或起进程（自带 MCP server），安装等于运行第三方代码。
//   2. 插件在**会话启动时**加载：装/停用/更新之后要重开会话才生效。
//   3. 变更操作是后端后台任务（克隆 marketplace 最长 120s），所以按钮是
//      「发请求 → 轮询 job → 结束后刷新列表」，页头会挂一条任务状态。

import { useEffect, useState } from "react";
import { useT } from "../../lib/i18n";
import { Button } from "../common/Button";
import { askConfirm } from "../common/SystemDialogs";
import { IconAlert, IconCheck, IconRefresh } from "../common/Icons";
import { PageShell } from "./FeaturePage";
import { usePluginStore } from "../../store/usePluginStore";
import { useAppStore } from "../../store/useAppStore";
import type { PluginAvailable, PluginEntry, PluginJob } from "../../transport/types";
import { InstalledTab } from "./plugins/InstalledTab";
import { MarketTab } from "./plugins/MarketTab";
import { PluginDetailsView } from "./plugins/PluginDetailsView";
import { InstallDialog, type InstallScope, type InstallTarget } from "./plugins/InstallDialog";

/**
 * 任务类型 → 两句人话：进行中与已完成分开说。
 *
 * 拼成「正在停用完成」只会让人愣一下，所以两个阶段各有一套文案。
 */
function jobLabel(job: PluginJob, t: (zh: string, en: string) => string): { running: string; done: string } {
  const map: Record<string, [{ running: string; done: string }, { running: string; done: string }]> = {
    install: [{ running: "正在安装", done: "已安装" }, { running: "Installing", done: "Installed" }],
    enable: [{ running: "正在启用", done: "已启用" }, { running: "Enabling", done: "Enabled" }],
    disable: [{ running: "正在停用", done: "已停用" }, { running: "Disabling", done: "Disabled" }],
    update: [{ running: "正在更新", done: "已更新" }, { running: "Updating", done: "Updated" }],
    uninstall: [{ running: "正在卸载", done: "已卸载" }, { running: "Uninstalling", done: "Uninstalled" }],
    "marketplace-add": [{ running: "正在添加市场", done: "市场已添加" }, { running: "Adding marketplace", done: "Marketplace added" }],
    "marketplace-update": [{ running: "正在刷新市场", done: "市场已刷新" }, { running: "Refreshing marketplace", done: "Marketplace refreshed" }],
    "marketplace-remove": [{ running: "正在移除市场", done: "市场已移除" }, { running: "Removing marketplace", done: "Marketplace removed" }],
    refresh: [{ running: "正在拉取可用插件", done: "可用插件已刷新" }, { running: "Loading available plugins", done: "Available refreshed" }],
  };
  const hit = map[job.kind];
  if (!hit) return { running: job.kind, done: job.kind };
  return { running: t(hit[0].running, hit[1].running), done: t(hit[0].done, hit[1].done) };
}

type Tab = "installed" | "market";

export function PluginsSettings({
  cwd,
  onClose,
  onOpenSidebar,
}: {
  cwd: string;
  /** 回到对话（整页视图没有遮罩）。 */
  onClose?: () => void;
  /** 移动端抽屉入口。 */
  onOpenSidebar?: () => void;
}) {
  const t = useT();
  const data = usePluginStore((s) => s.data);
  const job = usePluginStore((s) => s.job);
  const error = usePluginStore((s) => s.error);
  const busy = usePluginStore((s) => s.busy);
  const loaded = usePluginStore((s) => s.loaded);
  const details = usePluginStore((s) => s.details);
  const loadingDetails = usePluginStore((s) => s.loadingDetails);
  const load = usePluginStore((s) => s.load);
  const refreshAvailable = usePluginStore((s) => s.refreshAvailable);
  const install = usePluginStore((s) => s.install);
  const setEnabled = usePluginStore((s) => s.setEnabled);
  const update = usePluginStore((s) => s.update);
  const uninstall = usePluginStore((s) => s.uninstall);
  const marketplace = usePluginStore((s) => s.marketplace);
  const openDetails = usePluginStore((s) => s.openDetails);
  const clearDetails = usePluginStore((s) => s.clearDetails);
  const avail = usePluginStore((s) => s.avail);
  const setAvailQuery = usePluginStore((s) => s.setAvailQuery);
  const setAvailMarket = usePluginStore((s) => s.setAvailMarket);
  const showMoreAvailable = usePluginStore((s) => s.showMoreAvailable);

  const [tab, setTab] = useState<Tab>("installed");
  /**
   * 待安装的目标：非空时弹安装确认框。
   *
   * 作用域与项目级工作区**都不在这里**——它们是弹窗自己的局部状态，只在这一次安装
   * 里有效。已安装那条自己的作用域随目标一起带进去，重装默认落回原地。
   */
  const [installTarget, setInstallTarget] = useState<InstallTarget | null>(null);
  // 项目级要选工作区：已授权目录来自全局状态，与 MCP / 技能两页同一份。
  const workspaces = useAppStore((s) => s.workspaces);

  useEffect(() => {
    void load(cwd);
  }, [cwd, load]);

  const running = job?.phase === "running";
  const installed = data.installed;

  /** 市场行点「安装」：先弹确认框，作用域与工作区在那里选。 */
  const askInstall = (item: PluginAvailable) => {
    const entry = installed.find((p) => p.id === item.plugin_id);
    setInstallTarget({
      pluginId: item.plugin_id,
      marketplace: item.marketplace,
      installed: entry !== undefined,
      scope: entry?.scope,
    });
  };

  /** 详情页点「安装 / 重新安装」：目标可能还没装过。 */
  const askInstallId = (id: string, installedScope?: string) => {
    setInstallTarget({
      pluginId: id,
      marketplace: "",
      installed: installed.some((p) => p.id === id),
      scope: installedScope,
    });
  };

  const confirmInstall = (scope: InstallScope, projectPath: string) => {
    if (!installTarget) return;
    void install(installTarget.pluginId, installTarget.marketplace, scope, projectPath);
    setInstallTarget(null);
  };

  const toggle = (p: PluginEntry) => {
    void setEnabled(p.id, p.scope, !p.enabled);
  };

  const confirmUninstall = async (p: PluginEntry) => {
    const ok = await askConfirm({
      title: t(`卸载插件「${p.id}」？`, `Uninstall "${p.id}"?`),
      message: t(
        "会删掉它的缓存副本与启用状态；插件自己的数据目录默认保留。",
        "Its cached copy and enable state are removed; the plugin's own data directory is kept.",
      ),
      danger: true,
      confirmText: t("卸载", "Uninstall"),
    });
    if (ok) await uninstall(p.id, p.scope, true);
  };

  const backToList = () => {
    clearDetails();
    void load(cwd);
  };

  // 详情整页替换列表（见 PluginDetailsView 的头注释：两层模态在手机上互相盖住）。
  const detailEntry = details ? installed.find((p) => p.id === details.id) : undefined;

  // 页头的「刷新」跟着当前页签走：在已安装页重读状态（快，list 命令），
  // 在市场页才拉一次目录（首次要联网，几十秒）。一个按钮干两件事听起来含糊，
  // 但「刷新」在哪个页签上显然指哪一页；反过来把目录刷新摆在已安装页，
  // 用户点一下会等几十秒，而他想要的只是重新读一次本机状态。
  const onRefresh = () => {
    if (tab === "installed") void load(cwd);
    else void refreshAvailable();
  };
  const refreshLabel = tab === "installed" ? t("刷新", "Refresh") : t("刷新目录", "Refresh catalog");

  return (
    <PageShell
      title={t("插件", "Plugins")}
      onClose={onClose}
      onOpenSidebar={onOpenSidebar}
      actions={
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || (!data.supported && !error)}
          onClick={onRefresh}
          icon={<IconRefresh size={13} />}
          aria-label={refreshLabel}
        >
          {refreshLabel}
        </Button>
      }
    >
      <div className="dsh-scroll h-full overflow-y-auto px-4 pb-[calc(env(safe-area-inset-bottom,0px)+24px)] pt-1 md:px-8">
        <div className="mx-auto w-full max-w-3xl">
          {details ? (
            <PluginDetailsView
              payload={details}
              entry={detailEntry}
              loading={loadingDetails}
              busy={busy}
              onBack={backToList}
              onInstall={(id) => askInstallId(id, detailEntry?.scope)}
              onUpdate={(p) => void update(p.id, p.scope)}
              onUninstall={(p) => void confirmUninstall(p)}
            />
          ) : (
            <>
              {/* 页签：DSH 的 pageTabs 形态——一行文字、底部一条细线、选中项压一条
                  2px 的实线。不用胶囊分段：那会与设置页的行内分段控件混淆，而这里是
                  「两个不同的页面」，不是同一件事的两个取值。 */}
              <div role="tablist" aria-label={t("插件", "Plugins")} className="flex items-end gap-5 border-b border-line">
                {(
                  [
                    ["installed", t("已安装", "Installed")],
                    ["market", t("插件市场", "Marketplace")],
                  ] as const
                ).map(([key, label]) => {
                  const active = tab === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setTab(key)}
                      className={`relative -mb-px shrink-0 border-b-2 pb-2 pt-1.5 text-[13px] transition ${
                        active
                          ? "border-ink font-medium text-ink"
                          : "border-transparent text-muted hover:text-ink"
                      }`}
                    >
                      {label}
                      {key === "installed" && installed.length > 0 && (
                        <span className="ml-1.5 text-[11px] font-normal text-faint">{installed.length}</span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="pt-4">
                {/* 只有「探测到不支持」才说版本不支持：读取失败会落在下面的 error 上，
                    混为一谈会让用户以为该去升级 claude，其实是刚才那一次请求挂了。 */}
                {!loaded && !error && <p className="py-2 text-[12px] text-muted">{t("读取插件状态…", "Loading plugin state…")}</p>}
                {loaded && !data.supported && !error && (
                  <p className="mb-3 rounded-lg bg-panel-strong px-2.5 py-2 text-[11.5px] leading-relaxed text-muted">
                    {data.reason || t("当前 claude 版本不支持 plugin 子命令。", "This claude version has no plugin subcommand.")}
                  </p>
                )}
                {data.supported && data.reason && !error && (
                  <p className="mb-3 rounded-lg bg-warn/10 px-2.5 py-2 text-[11.5px] leading-relaxed text-warn">{data.reason}</p>
                )}

                {error && (
                  <div className="mb-3 flex flex-wrap items-start justify-between gap-2 rounded-lg border border-danger/40 bg-danger/5 px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
                    <span className="min-w-0 break-words">{error}</span>
                    <Button size="sm" variant="ghost" onClick={() => void load(cwd)} icon={<IconRefresh size={12} />}>
                      {t("重试", "Retry")}
                    </Button>
                  </div>
                )}

                {job && (
                  <div
                    role="status"
                    className={`mb-3 flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11.5px] leading-relaxed ${
                      job.phase === "error" ? "bg-danger/5 text-danger" : "bg-panel-strong text-muted"
                    }`}
                  >
                    {job.phase === "error" ? (
                      <IconAlert size={12} className="mt-0.5 shrink-0" />
                    ) : (
                      <IconCheck size={12} className="mt-0.5 shrink-0" />
                    )}
                    <span className="min-w-0 break-words">
                      {job.phase === "running"
                        ? `${jobLabel(job, t).running}${job.target ? ` · ${job.target}` : ""}…`
                        : job.phase === "error"
                          ? `${jobLabel(job, t).running}失败：${job.error ?? ""}`
                          : `${jobLabel(job, t).done}${job.target ? ` · ${job.target}` : ""}`}
                    </span>
                  </div>
                )}

                {tab === "installed" ? (
                  <InstalledTab
                    installed={installed}
                    loaded={loaded}
                    busy={busy}
                    onDetails={(id) => void openDetails(id)}
                    onToggle={toggle}
                    onUpdate={(p) => void update(p.id, p.scope)}
                    onUninstall={(p) => void confirmUninstall(p)}
                  />
                ) : (
                  <MarketTab
                    installed={installed}
                    marketplaces={data.marketplaces}
                    supported={data.supported}
                    busy={busy}
                    refreshing={running && job?.kind === "refresh"}
                    avail={avail}
                    onSetQuery={setAvailQuery}
                    onSetMarket={setAvailMarket}
                    onInstall={askInstall}
                    onShowMore={() => void showMoreAvailable()}
                    onAddMarketplace={async (source) => {
                      await marketplace("add", { source });
                    }}
                    onUpdateMarketplace={(name) => void marketplace("update", { name })}
                    onRemoveMarketplace={(m) => void marketplace("remove", { name: m.name })}
                    onDetails={(id) => void openDetails(id)}
                    availableNote={data.available_note}
                  />
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* 安装确认框：任何一处「安装」都先过这里（作用域在弹窗里选）。
          `key` 按目标 id：换一条插件就换一份组件，作用域初值取 lastScope，
          不用在组件里盯 props 变化再 setState。 */}
      {installTarget && (
        <InstallDialog
          key={installTarget.pluginId}
          target={installTarget}
          busy={busy}
          workspaces={workspaces}
          cwd={cwd}
          onClose={() => setInstallTarget(null)}
          onConfirm={confirmInstall}
        />
      )}
    </PageShell>
  );
}
