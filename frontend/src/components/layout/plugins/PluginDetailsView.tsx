// 插件详情：页内视图，不是「弹窗上再开一层弹窗」。
//
// 手机上两层模态会互相盖住（底部 sheet 只露出半屏，清单根本翻不动），而组件清单
// 常常很长（CLI 原文 + token 成本表），需要整页滚动。所以它是列表页的一个替换视图，
// 由 PluginsSettings 在 `details` 非空时整页切换过来。
//
// 必须展示组件清单：插件就是可执行代码（`plugin.json` 能声明 hooks 与 mcpServers），
// 而 `install -y` 不会为这类插件弹确认。清单是用户唯一能看到的「它要做什么」。
//
// **这里只有「改这个插件」的动作，没有启停**：启停是列表行上的开关，属于「我现在
// 在用哪些」，不该在详情页出现第二次（两处开关状态一致，但一处点了另一处要跟着变，
// 而详情页是整页替换视图，列表此时并不在屏幕上）。内置插件既不来自市场（无更新/卸载）、
// 也不该重装，所以它的详情页没有任何动作按钮——它的清单本来就是为了「先看清楚」。

import { useT } from "../../../lib/i18n";
import { Button } from "../../common/Button";
import { IconAlert, IconChevronLeft, IconTrash } from "../../common/Icons";
import type { PluginDetailsPayload, PluginEntry } from "../../../transport/types";
import { PluginTag } from "./PluginRow";

export function PluginDetailsView({
  payload,
  entry,
  loading,
  busy,
  onBack,
  onInstall,
  onUpdate,
  onUninstall,
}: {
  payload: PluginDetailsPayload;
  /** 已安装时是那条记录；未安装（从市场点进来）时为 undefined。 */
  entry?: PluginEntry;
  loading: boolean;
  busy: boolean;
  onBack: () => void;
  /** 安装 / 重装：作用域由调用方的安装弹窗选，这里只发起。 */
  onInstall: (id: string) => void;
  onUpdate: (entry: PluginEntry) => void;
  onUninstall: (entry: PluginEntry) => void;
}) {
  const t = useT();
  const skills = payload.details.text ? payload.details.skills : payload.inspect.skills;
  const hooks = payload.details.text ? payload.details.hooks : payload.inspect.hooks ? 1 : 0;
  const mcp = payload.details.text ? payload.details.mcp_servers : payload.inspect.mcp_servers ? 1 : 0;
  const risky = hooks > 0 || mcp > 0;

  const facts: [string, string | number][] = [
    [t("技能", "Skills"), skills],
    [t("命令", "Commands"), payload.inspect.commands],
    ["Hooks", hooks],
    ["MCP server", mcp],
  ];

  // 只有非内置的已安装项才有「改这个插件」的动作；内置的既不能重装也不能更新。
  const actions = entry && !entry.builtin;

  return (
    <div className="space-y-4 pb-2">
      <div className="flex items-center gap-1.5">
        <Button size="sm" variant="ghost" onClick={onBack} icon={<IconChevronLeft size={12} />}>
          {t("返回", "Back")}
        </Button>
      </div>

      <div>
        <h3 className="break-all font-mono text-[14px] font-medium text-ink">{payload.id}</h3>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {entry ? (
            <>
              <PluginTag>{entry.builtin ? t("内置", "built-in") : entry.version || "?"}</PluginTag>
              <PluginTag>
                {entry.scope === "project" ? t("项目级", "project") : entry.scope === "local" ? t("本地", "local") : t("用户级", "user")}
              </PluginTag>
              <PluginTag tone={entry.enabled ? "neutral" : "warn"}>{entry.enabled ? t("已启用", "enabled") : t("已停用", "disabled")}</PluginTag>
            </>
          ) : (
            <PluginTag>{t("未安装", "not installed")}</PluginTag>
          )}
        </div>
      </div>

      {risky && (
        <p className="flex items-start gap-1.5 rounded-lg border border-danger/40 bg-danger/5 px-2.5 py-2 text-[11px] leading-relaxed text-danger">
          <IconAlert size={12} className="mt-0.5 shrink-0" />
          <span>
            {t(
              "这个插件会执行代码（hooks 或自带 MCP server）：只在信任来源时启用。",
              "This plugin runs code (hooks or bundled MCP servers). Only enable it if you trust the source.",
            )}
          </span>
        </p>
      )}

      {/* 组件清单四项：加载中不画。这时的值全是占位 0，画出来会被当成
          「这个插件什么都没有」，而真正的清单还在路上。 */}
      {!loading && (
        <dl className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          {facts.map(([label, n]) => (
            <div key={label} className="rounded-[10px] border border-line bg-panel/60 px-2.5 py-2">
              <dt className="text-[10px] text-faint">{label}</dt>
              <dd className="mt-0.5 text-[13px] text-ink">{n}</dd>
            </div>
          ))}
        </dl>
      )}

      {payload.inspect.dir && (
        <div className="break-all rounded-[10px] border border-line bg-panel/60 px-2.5 py-1.5 font-mono text-[10px] text-faint">
          {payload.inspect.dir}
        </div>
      )}

      {/* 加载中只给一句「读取中…」：这时的 payload 是占位值（清单为空、
          `inspect.found` 为 false），接着往下走会同时画出「读不到清单」那句，
          与本页实际还没读完互相矛盾。 */}
      {loading ? (
        <p className="py-6 text-center text-[11px] text-muted">{t("读取中…", "Loading…")}</p>
      ) : payload.details.text ? (
        // 自动换行而不是横向滚动：这是给人读的清单，右侧被切掉一半最容易误会成「显示不全」。
        <pre className="thin-scroll max-h-80 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words rounded-[10px] border border-line bg-code p-3 font-mono text-[10.5px] leading-relaxed text-code-ink">
          {payload.details.text}
        </pre>
      ) : (
        <p className="text-[11px] leading-relaxed text-muted">
          {payload.inspect.found
            ? t(
                "还没安装：以下是清单文件里能看到的内容；完整清单（含 token 成本）要装完才能读。",
                "Not installed yet: this comes from the manifest on disk. The full inventory (with token cost) is only available after install.",
              )
            : t(
                "读不到这个插件的清单文件（市场缓存里没有对应目录），也没安装过，所以只能先装上再在详情里看组件清单。",
                "No manifest found for this plugin (its marketplace cache has no matching directory) and it is not installed, so the inventory only shows up after installing.",
              )}
        </p>
      )}

      {(actions || entry === undefined) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-3">
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => onInstall(payload.id)}>
            {entry ? t("重新安装", "Reinstall") : t("安装", "Install")}
          </Button>
          {entry && (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onUpdate(entry)}>
                {t("更新", "Update")}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onUninstall(entry)} icon={<IconTrash size={12} />}>
                {t("卸载", "Uninstall")}
              </Button>
            </>
          )}
        </div>
      )}

      {payload.error && !payload.details.text && (
        // 加个前缀，否则单独一句 `exit status 1` 看着像程序出错，而不是「没装所以读不到」。
        <p className="break-words text-[10.5px] text-faint">
          {t("`claude plugin details` 的返回：", "`claude plugin details` returned: ")}
          {payload.error}
        </p>
      )}
    </div>
  );
}
