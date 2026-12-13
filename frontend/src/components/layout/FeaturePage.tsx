// 侧栏功能区打开的整页视图：直接接管「左侧栏以外的剩余区域」（对齐 DSH），
// 不再是居中弹窗——弹窗会盖住对话区、还得先关掉才能接着干活。
//
// 左侧栏始终保留：入口本身在原地高亮（`activeFeature`），再点一次就回到对话。
//
// 懒加载照旧：每份页面各自 `lazy()`，只有真正被打开过的那一份才下发。

import { lazy, Suspense, type ReactNode } from "react";
import { useT } from "../../lib/i18n";
import type { FeatureKey } from "../../lib/sidebarFeatures";
import { IconClose, IconPanel } from "../common/Icons";

const ModelsSettings = lazy(() => import("./settings/ModelsSettings").then((m) => ({ default: m.ModelsSettings })));
const PluginsSettings = lazy(() => import("./PluginsSettings").then((m) => ({ default: m.PluginsSettings })));
const McpSettings = lazy(() => import("./McpSettings").then((m) => ({ default: m.McpSettings })));
const BotPage = lazy(() => import("./BotPage").then((m) => ({ default: m.BotPage })));
const SkillsSettings = lazy(() => import("./SkillsSettings").then((m) => ({ default: m.SkillsSettings })));
const SchedulePage = lazy(() => import("./SchedulePage").then((m) => ({ default: m.SchedulePage })));
const UsagePage = lazy(() => import("./UsagePage").then((m) => ({ default: m.UsagePage })));
const HistoryPage = lazy(() => import("./HistoryPage").then((m) => ({ default: m.HistoryPage })));

/**
 * 整页视图的外壳：与对话区共用表头高度（三栏分隔线才对得齐），
 * 右上角是页面自己的动作，最右侧一颗「回到对话」。
 *
 * **触屏上表头跟着长到 60px**（`pointer-coarse:h-15`）：左侧栏的品牌行、对话区的
 * `TopBar`、右侧栏的标签条都在这同一档上，这里少一档就成了一条横线错开 8px 的页面。
 */
export function PageShell({
  title,
  onClose,
  onOpenSidebar,
  actions,
  children,
  bodyClassName = "dsh-scroll min-h-0 flex-1 overflow-y-auto",
}: {
  title: string;
  /** 回到对话；不传时不渲染右上角的关闭键（页面单独挂载时没有「上一页」）。 */
  onClose?: () => void;
  /** 移动端抽屉入口：整页视图铺满屏幕时，页头是唯一还能打开左侧栏的地方。 */
  onOpenSidebar?: () => void;
  actions?: ReactNode;
  children: ReactNode;
  bodyClassName?: string;
}) {
  const t = useT();
  return (
    // 移动端铺满整个视口（左侧栏这时是抽屉），桌面端只占左侧栏右边的区域。
    <section className="flex h-full min-h-0 flex-col bg-canvas">
      <header className="safe-top shrink-0 border-b border-line bg-canvas md:pt-0">
        <div className="flex h-14 items-center gap-2 px-3 pointer-coarse:h-15 md:px-4">
          {onOpenSidebar && (
            <button
              type="button"
              onClick={onOpenSidebar}
              className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2 md:hidden"
              aria-label={t("打开侧栏", "Open sidebar")}
            >
              <IconPanel size={18} className="pointer-coarse:h-5 pointer-coarse:w-5" />
            </button>
          )}
          <h1 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink pointer-coarse:text-[16px]">{title}</h1>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="shrink-0 rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
              aria-label={t("关闭", "Close")}
              title={t("回到对话", "Back to chat")}
            >
              <IconClose size={18} className="pointer-coarse:h-5 pointer-coarse:w-5" />
            </button>
          )}
        </div>
      </header>
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

/** 插件 / MCP / 技能中心：三个管理页共用设置页的内边距，只是没有设置弹窗的导航。 */
export function FeaturePage({
  view,
  cwd,
  onClose,
  onOpenSidebar,
}: {
  view: FeatureKey;
  /** 当前工作区：技能页与 MCP 页用它读写项目级配置。 */
  cwd: string;
  onClose: () => void;
  /** 移动端抽屉入口（见 PageShell）。 */
  onOpenSidebar?: () => void;
}) {
  if (view === "schedules") {
    return (
      <Suspense fallback={null}>
        <SchedulePage onClose={onClose} onOpenSidebar={onOpenSidebar} />
      </Suspense>
    );
  }
  if (view === "usage") {
    return (
      <Suspense fallback={null}>
        <UsagePage onClose={onClose} onOpenSidebar={onOpenSidebar} />
      </Suspense>
    );
  }
  if (view === "history") {
    return (
      <Suspense fallback={null}>
        <HistoryPage onClose={onClose} onOpenSidebar={onOpenSidebar} />
      </Suspense>
    );
  }
  // 模型 / MCP / 技能 / 插件四页自己渲染 PageShell（页头右侧各有一组整体动作：保存 /
  // 添加 / 刷新·导入·新建 / 刷新），这里不再套一层外壳——套两层会出现两个标题、
  // 两倍内边距，而且页头动作只能挤进正文顶部。
  if (view === "models") {
    return (
      <Suspense fallback={null}>
        <ModelsSettings onClose={onClose} onOpenSidebar={onOpenSidebar} />
      </Suspense>
    );
  }
  if (view === "mcp") {
    return (
      <Suspense fallback={null}>
        <McpSettings cwd={cwd} onClose={onClose} onOpenSidebar={onOpenSidebar} />
      </Suspense>
    );
  }
  if (view === "bots") {
    return (
      <Suspense fallback={null}>
        <BotPage onClose={onClose} onOpenSidebar={onOpenSidebar} />
      </Suspense>
    );
  }
  if (view === "skills") {
    return (
      <Suspense fallback={null}>
        <SkillsSettings cwd={cwd} onClose={onClose} onOpenSidebar={onOpenSidebar} />
      </Suspense>
    );
  }

  // 插件页也自己渲染 `PageShell`（页头右侧是「刷新」，正文里是「已安装 / 插件市场」
  // 两个页签）。以前这里替它套一层外壳，页头动作只好挤在正文顶部，而插件页的
  // 两个页签也缺一个固定的落点。
  return (
    <Suspense fallback={null}>
      <PluginsSettings cwd={cwd} onClose={onClose} onOpenSidebar={onOpenSidebar} />
    </Suspense>
  );
}
