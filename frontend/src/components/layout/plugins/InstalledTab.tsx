// 「插件 → 已安装」：本机装了哪些插件，以及每一条的启停、更新、卸载。
//
// 与市场分开之后，这一页只回答「我现在有什么」。安装入口不在这里——那属于市场页，
// 两件事混在一页正是之前那种「装了没装分不清」的来源。
//
// 内置插件（`@builtin`）没有版本也没有来源：update 必然回 not_found、uninstall 必然
// 回 not_installed，所以它们的行尾只有开关与详情。

import { useState } from "react";
import { useT } from "../../../lib/i18n";
import { splitPluginID } from "../../../lib/plugins";
import { Button } from "../../common/Button";
import { Menu, type MenuItem } from "../../common/Menu";
import { Switch } from "../../common/Switch";
import { IconMore, IconTrash } from "../../common/Icons";
import type { PluginEntry } from "../../../transport/types";
import { PluginRow, PluginTag } from "./PluginRow";

/** 作用域分组：按 claude 自己的三档，顺序从「影响面最大」到「最小」。 */
const SCOPE_ORDER = ["user", "project", "local"] as const;

function scopeLabel(scope: string, t: (zh: string, en: string) => string): string {
  if (scope === "project") return t("项目级", "Project");
  if (scope === "local") return t("本地", "Local");
  return t("用户级", "User");
}

/**
 * 按作用域分组。
 *
 * 认不出的作用域（claude 版本变了、多出一个新档）归到最后一组而不是丢掉：
 * 悄悄少一行比多一行更难查——界面上「我明明装了」和「列表里没有」对不上。
 */
function groupByScope(installed: PluginEntry[]): { scope: string; rows: PluginEntry[] }[] {
  const order: string[] = [...SCOPE_ORDER];
  for (const p of installed) if (!order.includes(p.scope)) order.push(p.scope);
  return order
    .map((scope) => ({ scope, rows: installed.filter((p) => p.scope === scope) }))
    .filter((g) => g.rows.length > 0);
}

/** 行尾的「更多」：详情 / 更新 / 卸载。 */
function RowMenu({
  entry,
  busy,
  onDetails,
  onUpdate,
  onUninstall,
}: {
  entry: PluginEntry;
  busy: boolean;
  onDetails: () => void;
  onUpdate: () => void;
  onUninstall: () => void;
}) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const items: MenuItem[] = [
    { id: "details", label: t("详情", "Details"), onSelect: onDetails },
    // 内置插件不在任何市场里：这两个动作必然失败，不给入口。
    ...(entry.builtin
      ? []
      : [
          { id: "update", label: t("更新", "Update"), disabled: busy, onSelect: onUpdate },
          {
            id: "uninstall",
            label: t("卸载", "Uninstall"),
            danger: true,
            disabled: busy,
            icon: <IconTrash size={12} />,
            onSelect: onUninstall,
          },
        ]),
  ];
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        aria-label={t("更多操作", "More actions")}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        disabled={busy}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        icon={<IconMore size={14} />}
      >
        {""}
      </Button>
      <Menu open={anchor !== null} anchor={anchor} items={items} onClose={() => setAnchor(null)} />
    </>
  );
}

export function InstalledTab({
  installed,
  loaded,
  busy,
  onDetails,
  onToggle,
  onUpdate,
  onUninstall,
}: {
  installed: PluginEntry[];
  loaded: boolean;
  busy: boolean;
  onDetails: (id: string) => void;
  onToggle: (entry: PluginEntry) => void;
  onUpdate: (entry: PluginEntry) => void;
  onUninstall: (entry: PluginEntry) => void;
}) {
  const t = useT();

  // 「读取插件状态…」由页面统一给一次（两个页签共用），这里不再重复一句。
  if (!loaded) return null;
  if (installed.length === 0) {
    return (
      <div className="py-14 text-center">
        <p className="text-[13px] font-medium text-ink">{t("还没有安装任何插件", "No plugins installed yet")}</p>
        <p className="mx-auto mt-1 max-w-sm text-[11.5px] leading-relaxed text-muted">
          {t(
            "到「插件市场」里挑一个装上。插件能执行命令或起进程，装之前先看详情里的组件清单。",
            "Install one from the market. Plugins can run commands or spawn processes, so check the inventory first.",
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {groupByScope(installed).map((group) => (
        <section key={group.scope}>
          <h4 className="mb-1 flex items-center gap-1.5 text-[12px] font-medium text-ink">
            {scopeLabel(group.scope, t)}
            <span className="font-normal text-faint">{group.rows.length}</span>
          </h4>
          <ul>
            {group.rows.map((p) => {
              const parts = splitPluginID(p.id);
              return (
                <PluginRow
                  key={`${p.scope}:${p.id}`}
                  title={parts.name}
                  titleTitle={p.id}
                  openLabel={t(`查看「${p.id}」详情`, `Open details for "${p.id}"`)}
                  onOpen={() => onDetails(p.id)}
                  tags={
                    <>
                      <PluginTag>{p.builtin ? t("内置", "built-in") : p.version || "?"}</PluginTag>
                      {/* 内置插件的市场名恒为 `builtin`，与上一颗「内置」是同一件事：
                          两个标签并排只会让人以为它们是两回事。 */}
                      {!p.builtin && parts.marketplace && <PluginTag>@{parts.marketplace}</PluginTag>}
                      {!p.enabled && <PluginTag tone="warn">{t("已停用", "disabled")}</PluginTag>}
                      {p.has_mcp_servers && (
                        <PluginTag
                          tone="warn"
                          title={t("自带 MCP server：会在会话里起进程", "Bundles MCP servers: spawns processes")}
                        >
                          MCP
                        </PluginTag>
                      )}
                    </>
                  }
                  description={p.project_path ? <span className="font-mono text-[11px]">{p.project_path}</span> : undefined}
                  trailing={
                    <>
                      <Switch
                        checked={p.enabled}
                        disabled={busy}
                        label={t(
                          `${p.enabled ? "停用" : "启用"}「${p.id}」`,
                          `${p.enabled ? "Disable" : "Enable"} "${p.id}"`,
                        )}
                        onChange={() => onToggle(p)}
                      />
                      <RowMenu
                        entry={p}
                        busy={busy}
                        onDetails={() => onDetails(p.id)}
                        onUpdate={() => onUpdate(p)}
                        onUninstall={() => onUninstall(p)}
                      />
                    </>
                  }
                />
              );
            })}
          </ul>
        </section>
      ))}
      <p className="border-t border-line pt-3 text-[11px] leading-relaxed text-faint">
        {t(
          "插件在会话启动时加载：装、停用、更新之后要重开会话才生效。",
          "Plugins load when a conversation starts: reopen the conversation after installing, disabling or updating.",
        )}
      </p>
    </div>
  );
}
