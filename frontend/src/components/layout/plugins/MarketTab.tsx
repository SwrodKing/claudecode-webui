// 「插件 → 市场」：从已注册的 marketplace 里挑插件装上。
//
// 目录可能有几千条（官方市场实测 3743 条 / 全量 JSON 1.27 MB），所以过滤与分页都在
// 服务端，这里只拿一页（见 store/usePluginStore 的 avail）。搜索有 250ms 防抖。
//
// 市场来源（marketplace）本身也归这一页：它是「插件从哪来」，与「装了什么」不是
// 一件事。入口是搜索框右侧那颗按钮，展开后在原位给「添加市场 + 逐个刷新/移除」。
//
// **工具条上只有两个控件**：搜索框与市场来源。
//   - 没有「装到」：作用域是安装动作的参数，不是筛选条件，点「安装」时在弹窗里选
//     （见 InstallDialog）。摆在列表上方时它读起来像「只看用户级插件」。
//   - 没有「只看未安装」：官方源里几千条本来就都没装，勾上和不勾几乎一样；而它的
//     代价是让人以为「列表少了东西」。
//   - 没有「N 个 · 目录已缓存」：条数是内部指标，用户真正关心的是搜索能不能找到。
//
// **市场行点不进详情**：市场条目的清单大多读不到（缓存里没有对应目录、也没装过），
// 点开只有一个「读不到清单」的空页与四个 0，还白等一次 `claude plugin details`。
// 装之前要看清单，装完到「已安装」里点进去看真的那份。

import { useState } from "react";
import { useT } from "../../../lib/i18n";
import { NO_AUTOFILL } from "../../../lib/autofill";
import { Button } from "../../common/Button";
import { Select } from "../../common/Select";
import { askConfirm } from "../../common/SystemDialogs";
import { IconAlert, IconChevronDown, IconPlus, IconRefresh, IconSearch, IconTrash } from "../../common/Icons";
import type { PluginAvailable, PluginEntry, PluginMarketplace } from "../../../transport/types";
import { PluginRow, PluginTag } from "./PluginRow";

export function MarketTab({
  installed,
  marketplaces,
  supported,
  busy,
  refreshing,
  avail,
  onSetQuery,
  onSetMarket,
  onInstall,
  onShowMore,
  onAddMarketplace,
  onUpdateMarketplace,
  onRemoveMarketplace,
  availableNote,
}: {
  installed: PluginEntry[];
  marketplaces: PluginMarketplace[];
  supported: boolean;
  busy: boolean;
  refreshing: boolean;
  avail: {
    items: PluginAvailable[];
    matched: number;
    total: number;
    loading: boolean;
    query: string;
    market: string;
  };
  onSetQuery: (q: string) => void;
  onSetMarket: (m: string) => void;
  /** 点「安装」：由页面弹安装确认框（作用域在那里选）。 */
  onInstall: (item: PluginAvailable) => void;
  onShowMore: () => void;
  onAddMarketplace: (source: string) => Promise<void>;
  onUpdateMarketplace: (name: string) => void;
  onRemoveMarketplace: (m: PluginMarketplace) => void;
  availableNote?: string;
}) {
  const t = useT();
  const [source, setSource] = useState("");
  const [showSources, setShowSources] = useState(false);

  const installedIds = new Set(installed.map((p) => p.id));

  const removeMarketplace = async (m: PluginMarketplace) => {
    const ok = await askConfirm({
      title: t(`移除市场「${m.name}」？`, `Remove marketplace "${m.name}"?`),
      message: t(
        "只删掉这个市场目录与它的注册信息，已安装的插件不受影响（但之后无法从这里更新）。",
        "Only the marketplace checkout and its registration are removed; installed plugins stay, but can no longer be updated from it.",
      ),
      danger: true,
      confirmText: t("移除", "Remove"),
    });
    if (ok) onRemoveMarketplace(m);
  };

  return (
    <div className="space-y-3">
      {/* 工具条：搜索框吃满剩余宽度，市场来源贴在它右侧。 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="relative min-w-[11rem] flex-1">
          <IconSearch size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
          <input
            {...NO_AUTOFILL}
            type="search"
            value={avail.query}
            onChange={(e) => onSetQuery(e.target.value)}
            placeholder={t("搜索插件名或说明", "Search plugins")}
            aria-label={t("搜索插件名或说明", "Search plugins")}
            className="w-full rounded-[10px] border border-line-strong bg-canvas py-1.5 pl-8 pr-2.5 text-[12px] text-ink outline-none transition placeholder:text-faint focus:border-brand/60"
          />
        </label>
        {marketplaces.length > 1 && (
          <Select
            ariaLabel={t("按市场筛选", "Filter by marketplace")}
            value={avail.market}
            onChange={onSetMarket}
            variant="pill"
            options={[
              { value: "", label: t("全部市场", "All marketplaces") },
              ...marketplaces.map((m) => ({ value: m.name, label: m.name })),
            ]}
          />
        )}
        {/* 市场来源必须长得像按钮：它以前是行尾一截灰字，谁都不知道那里能点。
            箭头跟着展开态翻转。 */}
        <Button
          size="sm"
          variant="secondary"
          onClick={() => setShowSources((v) => !v)}
          aria-expanded={showSources}
          icon={<IconChevronDown size={12} className={`transition-transform ${showSources ? "rotate-180" : ""}`} />}
        >
          {t(`市场来源（${marketplaces.length}）`, `Marketplace sources (${marketplaces.length})`)}
        </Button>
      </div>

      {/* 市场来源：默认收起。它是「装一次就不动」的配置，不该占着列表上方的主位。 */}
      {showSources && (
        <div className="rounded-xl border border-line bg-panel/40 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              {...NO_AUTOFILL}
              className="min-w-[12rem] flex-1 rounded-[10px] border border-line-strong bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none transition placeholder:text-faint focus:border-brand/60"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="anthropics/claude-code"
              aria-label={t("市场地址", "Marketplace source")}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !supported || !source.trim()}
              onClick={() => void onAddMarketplace(source.trim()).then(() => setSource(""))}
              icon={<IconPlus size={12} />}
            >
              {t("添加市场", "Add")}
            </Button>
          </div>
          <p className="mt-1 text-[10.5px] leading-relaxed text-faint">
            {t(
              "可以填 owner/repo（自动补成 https）或 https 地址。",
              "Use owner/repo (auto-expanded to https) or an https URL.",
            )}
          </p>
          {marketplaces.length > 0 && (
            <ul className="mt-2 divide-y divide-line">
              {marketplaces.map((m) => (
                <li key={m.name} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <div className="min-w-0">
                    <span className="font-mono text-[12px] text-ink">{m.name}</span>
                    <span className="ml-1.5 text-[10.5px] text-muted">{m.source}</span>
                    {m.install_location && (
                      <div className="truncate font-mono text-[10px] text-faint">{m.install_location}</div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => onUpdateMarketplace(m.name)}>
                      {t("刷新", "Refresh")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void removeMarketplace(m)}
                      icon={<IconTrash size={12} />}
                      aria-label={t(`移除市场「${m.name}」`, `Remove marketplace "${m.name}"`)}
                    >
                      {""}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {availableNote && (
        <p className="flex items-start gap-1.5 rounded-lg bg-warn/10 px-2.5 py-2 text-[11px] leading-relaxed text-warn">
          <IconAlert size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{availableNote}</span>
        </p>
      )}

      {avail.total === 0 ? (
        <div className="py-14 text-center">
          <p className="text-[13px] font-medium text-ink">
            {refreshing ? t("正在读取插件目录…", "Loading the plugin catalog…") : t("还没读到插件目录", "No catalog yet")}
          </p>
          <p className="mx-auto mt-1 max-w-sm text-[11.5px] leading-relaxed text-muted">
            {t(
              "点右上「刷新目录」读一次，之后会缓存在本地，重进不必再等。首次要联网抓一次，可能要几十秒。",
              "Use “Refresh catalog” once; the catalog is cached locally afterwards. The first fetch needs network and may take a while.",
            )}
          </p>
          {/* 「挂不挂代理都是空的」通常不是 bug，是出不去：官方目录（api.anthropic.com）
              与 marketplace 的 git clone 在墙内都直连不通，而且 CLI 抓不到时**不报错**，
              只回一个空 available[]——界面必须自己把这句话说出来，否则用户唯一的线索
              只有「刷新完了，还是什么都没有」。设置路径写全，别让他去猜在哪个页面。 */}
          <p className="mx-auto mt-2 max-w-sm text-[11.5px] leading-relaxed text-muted">
            {t(
              "国内网络通常拉不到：官方插件目录与 GitHub 上的市场仓库都需要代理。请先在「设置 → 加速」里填好 HTTP 代理（例如 http://127.0.0.1:7890），保存后再点「刷新目录」。",
              "This usually fails on restricted networks: the official catalog and the GitHub marketplaces both need a proxy. Set an HTTP proxy under Settings → Acceleration (e.g. http://127.0.0.1:7890), save, then refresh again.",
            )}
          </p>
        </div>
      ) : avail.items.length === 0 ? (
        <p className="py-10 text-center text-[12px] text-muted">
          {avail.loading
            ? t("读取中…", "Loading…")
            : avail.query.trim()
              ? t(`没有匹配「${avail.query.trim()}」的插件。`, `No plugins match “${avail.query.trim()}”.`)
              : t("这个条件下没有插件。", "No plugins under this filter.")}
        </p>
      ) : (
        <ul>
          {avail.items.map((item) => {
            const already = installedIds.has(item.plugin_id);
            return (
              <PluginRow
                key={`${item.marketplace}:${item.plugin_id}`}
                title={item.name}
                titleTitle={item.plugin_id}
                tags={
                  <>
                    {item.marketplace && <PluginTag>@{item.marketplace}</PluginTag>}
                    {already && <PluginTag tone="brand">{t("已安装", "installed")}</PluginTag>}
                  </>
                }
                description={item.description}
                trailing={
                  <Button size="sm" variant={already ? "ghost" : "secondary"} disabled={busy} onClick={() => onInstall(item)}>
                    {already ? t("重装", "Reinstall") : t("安装", "Install")}
                  </Button>
                }
              />
            );
          })}
        </ul>
      )}

      {avail.items.length > 0 && avail.items.length < avail.matched && (
        <div className="pt-1 text-center">
          <Button size="sm" variant="ghost" disabled={avail.loading} onClick={onShowMore} icon={<IconRefresh size={12} />}>
            {avail.loading
              ? t("读取中…", "Loading…")
              : t(`显示更多（还剩 ${avail.matched - avail.items.length} 个）`, `Show more (${avail.matched - avail.items.length} left)`)}
          </Button>
        </div>
      )}
    </div>
  );
}
