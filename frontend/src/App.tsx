import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "./store/useAppStore";
import { getToken } from "./lib/runtime";
import { applyPreferences, clampFont, watchSystemTheme } from "./lib/theme";
import { installAutofillGuard } from "./lib/autofill";
import { I18nProvider, useLocale, useT } from "./lib/i18n";
import { detectPlatform, resolveShortcut, shortcutDomContext } from "./lib/shortcuts";
import { warmUpHighlighting } from "./lib/highlight";
import { checkAttachmentUsage } from "./lib/attachmentUsage";
import { Sidebar } from "./components/layout/Sidebar";
import { ChatPane } from "./components/chat/ChatPane";
import { ClaudeInstallPrompt } from "./components/layout/ClaudeInstallPrompt";
import { ShortcutsDialog } from "./components/layout/ShortcutsDialog";
import { TokenGate } from "./components/layout/TokenGate";
import { SystemDialogs } from "./components/common/SystemDialogs";
import { Toast } from "./components/common/Toast";
import { BrandMark, IconClose, IconRetry } from "./components/common/Icons";
import { LoadingDots } from "./components/common/LoadingDots";
// 右侧栏（文件 / Git / 子代理）**静态 import，进入口包**：它是对话区旁边的常驻
// 停靠区，用户开着侧栏工作时每次冷启动都要用，chunk 那趟往返换不来首屏收益
// （实测 95 KB / gzip 28 KB）。终端仍按需——`TerminalView` 在 RightSidebar 里
// 自己 `lazy()`，xterm 那 339 KB 只有真的开终端才下。
// 挂载本身仍由 `RightSidebarDock` 门住（首次打开才渲染子树）：模块常加载，
// 但文件树 / Git 的请求不该在侧栏没打开时就发出去。
import { DOCK_MIN, RightSidebarDock } from "./components/right/RightSidebar";
// 设置抽屉同理：点「设置」是打开应用后最先做的事之一，懒加载的代价（两趟 chunk、
// 切页签闪白）比它省下的 19 KB 显眼得多。理由写在下面那段注释里。
import { SettingsDrawer } from "./components/layout/SettingsDrawer";
import type { FeatureKey } from "./lib/sidebarFeatures";

// 设置抽屉**静态 import，进入口包**：它和右侧栏同理——点「设置」是打开应用后最先
// 做的事之一，而 `lazy()` 让这一次点击要串行等两趟 chunk（先抽屉壳、再页面），
// 中间那段时间界面上什么都不发生。实测把抽屉与 7 个页面一起收进入口包多 19 KB
// （gzip），换来的是「点开即出、切页签不闪白」。
// 挂载仍由 `settingsMounted` 门住（首次打开才渲染子树）：模块常加载，
// 但各页 `useEffect` 里的请求不该在抽屉没打开时就发出去。
// 仍然 `lazy()` 的是**真正重且低频**的两处：工作区对话框与功能区整页视图
// （模型 / 插件 / MCP / 技能四页加起来 150 KB+，打开对话一次都不需要）。
const WorkspaceDialog = lazy(() =>
  import("./components/layout/WorkspaceDialog").then((m) => ({ default: m.WorkspaceDialog })),
);
// 侧栏功能区打开的整页视图（插件 / MCP / 技能中心 / 自动化任务 / 历史记录）：
// 与对话区二选一渲染，同样按需拉取。
const FeaturePage = lazy(() =>
  import("./components/layout/FeaturePage").then((m) => ({ default: m.FeaturePage })),
);

/** 首次打开后才挂载，之后保持挂载：关闭再打开不会丢表单状态、也不会重跑各页的拉取。 */
function useLazyMount(flag: boolean): boolean {
  const [mounted, setMounted] = useState(flag);
  useEffect(() => {
    if (flag) setMounted(true);
  }, [flag]);
  return mounted || flag;
}

const COLLAPSE_KEY = "ccweb-sidebar-collapsed";
const RIGHT_OPEN_KEY = "ccweb-right-open";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * 重进前端时右侧栏要不要按上次的记忆恢复打开。
 *
 * 只在停靠态（视口 ≥ `DOCK_MIN`）恢复——那才是与对话区并排、不挡内容的常驻栏。
 * 浮层态（手机全屏抽屉、平板与窄窗口的浮层）重进前端自动弹开会把对话区盖住，
 * 与移动端左侧栏抽屉、设置页一样，重进时关着。判据用 `DOCK_MIN` 而不是 `md`：
 * 手机横屏也有 800 多像素，那时仍是浮层。
 */
export function restoreRightOpen(viewport: number, stored: string | null): boolean {
  return viewport >= DOCK_MIN && stored === "1";
}

function readRightOpen(): boolean {
  try {
    if (typeof window === "undefined") return false;
    return restoreRightOpen(window.innerWidth, localStorage.getItem(RIGHT_OPEN_KEY));
  } catch {
    return false;
  }
}

export default function App() {
  const settings = useAppStore((s) => s.settings);
  const locale = settings?.locale === "en" ? "en" : "zh";

  useEffect(() => {
    applyPreferences(settings);
    return watchSystemTheme(() => applyPreferences(settings));
  }, [settings]);

  // 地址/密钥输入框不该被浏览器当成登录表单；只装一次，动态节点由 observer 处理。
  useEffect(() => installAutofillGuard(), []);

  return (
    <I18nProvider locale={locale}>
      <AppShell />
    </I18nProvider>
  );
}

function AppShell() {
  const t = useT();
  // 附件占用提醒的文案要跟当前语言走（它不在 JSX 里，拿不到 `t` 的即时值也无所谓——
  // 语言切换会让这个 effect 重跑一次，正好按新语言重弹）。
  const locale = useLocale();
  const info = useAppStore((s) => s.info);
  const loading = useAppStore((s) => s.loading);
  const error = useAppStore((s) => s.error);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const clearError = useAppStore((s) => s.clearError);
  // 附件占用提醒用（见下面那条 effect）。取 store 里的方法而不是 hooks 里的包装：
  // 这个 effect 不该因为任何一次渲染换身份而重跑。
  const showToast = useAppStore((s) => s.showToast);
  const activeId = useAppStore((s) => s.activeId);
  const sessions = useAppStore((s) => s.sessions);
  const conversations = useAppStore((s) => s.conversations);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  // 「中断本轮」与速查面板里灰掉那一行都要知道这一轮在不在跑。取法与 `ChatPane`
  // 同一条（`states` 是会话级真源，`sessions` 那份是列表里的快照）；两边都缺时按
  // 空闲算——宁可让那颗键静默无效，也不能让它中断一个不存在的回合。
  //
  // **这里只认 `busy`，不认 `starting`**：`starting` 是「进程在起、这一轮还没开始」，
  // 手里没有任何可以中断的东西。`MessageList` 那边要的是另一个问法（那一轮算不算
  // 已结束，`starting` 也算没结束），所以走 `lib/conversations.sessionRunning`——
  // 两者**不是同一个问题**，别为了「统一口径」把这里的判据也放宽。
  const activeState = useAppStore((s) =>
    s.activeId ? (s.states[s.activeId] ?? s.sessions.find((row) => row.id === s.activeId)?.state ?? "idle") : "idle",
  );
  const busy = activeState === "busy";

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"general" | "proxy" | "deploy" | "access" | undefined>(undefined);
  const [installPromptDismissed, setInstallPromptDismissed] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  /** 侧栏功能区当前打开的整页视图；null = 回到对话区。 */
  const [view, setView] = useState<FeatureKey | null>(null);
  const [tokenEpoch, setTokenEpoch] = useState(0);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [rightOpen, setRightOpen] = useState(readRightOpen);
  const subagentView = useAppStore((s) => s.subagentView);
  const shortcutsOpen = useAppStore((s) => s.shortcutsOpen);
  const setShortcutsOpen = useAppStore((s) => s.setShortcutsOpen);

  // 三个模态首次打开才挂载；之后保持挂载，行为和以前一致。
  const settingsMounted = useLazyMount(settingsOpen);
  const workspaceMounted = useLazyMount(workspaceOpen);
  const viewMounted = useLazyMount(view !== null);
  /**
   * 右侧栏的代码是常加载的（静态 import，见文件头），但**子树仍门在「首次打开」**：
   * `FilesPanel` 一挂载就拉根目录、`GitPanel` 一挂载就起仓库状态与 3 秒轮询。
   * 侧栏没打开就把这些请求发出去，等于每次冷启动白拉一趟文件树。
   */
  const rightMounted = useLazyMount(rightOpen);

  // 聊天里点「查看对话」：右侧栏可能还没开，这里替用户打开。
  useEffect(() => {
    if (subagentView) setRightOpen(true);
  }, [subagentView]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap, tokenEpoch]);

  /**
   * 附件占用提醒：**进前端就查一次**，不等用户打开「设置 → 附件」。
   *
   * 为什么放在这里而不是设置页里：附件不再自动清理（见 `lib/attachmentUsage` 的
   * 文件头），而历史对话永久引用着它们。用户在设置页里才看到「共 N 份，合计 X」
   * 等于永远不知道——他要先想到去翻那一页。
   *
   * 三个边界：
   *  - **`info` 到位之后才查**：`bootstrap` 还没拿到令牌时 `apiFetch` 会 401，
   *    那等于每次冷启动白跑一次必然失败的请求；
   *  - **静默失败**（`checkAttachmentUsage` 内部 catch）：附件接口 503 / 断线 /
   *    老后端没有这个路由时，不该在首屏弹一个错；
   *  - **不做「已经提醒过」的记账**：占用还在阈值以上就每次刷新都弹。这条提醒是
   *    **状态**而不是**事件**——「你的附件目录占了 1.2 GB」在清理之前一直为真，
   *    每次打开应用看到它都不算噪音，反而是一次持续的提醒。
   *
   * 只跑一次（依赖里只有 `info` 与 `showToast`，都是稳定引用）：用户在这一页停留
   * 期间占用量不会自己涨，定时轮询只是白耗 I/O。
   */
  useEffect(() => {
    if (!info) return;
    let cancelled = false;
    void checkAttachmentUsage(locale).then((text) => {
      if (cancelled || !text) return;
      // `aboveModal`：首屏可能正开着「claude 未安装」之类的弹窗，而默认 toast 压在
      // 模态之下（`z-46` < `z-50`），那样这条提醒用户根本看不见。
      showToast(text, { aboveModal: true });
    });
    return () => {
      cancelled = true;
    };
  }, [info, locale, showToast]);

  /**
   * 语法高亮的首次编译（约 0.3s）放到空闲时做：否则它会落在「正文里第一块代码要
   * 渲染」的那一帧上，表现是正文先出一段白、再刷成有色。
   *
   * **只在真的有对话要显示时预热**。入口无条件预热的话，新对话页也会下这份引擎
   * 与三套语法（实测 396 KB 原始 / 77 KB gzip），而那张页面上一条消息都没有——
   * 冷启动首屏白付 27% 的 JS 传输。发第一条消息时 `activeId` 才出现，那时预热不迟；
   * 代码块本身也仍然会按需触发（`highlightLines` 在引擎缺席时自己发起加载）。
   */
  useEffect(() => {
    if (activeId) warmUpHighlighting();
  }, [activeId]);

  useEffect(() => {
    try {
      localStorage.setItem(RIGHT_OPEN_KEY, rightOpen ? "1" : "0");
    } catch {
      /* 隐私模式 */
    }
  }, [rightOpen]);

  const toggleCollapse = useCallback(() => {
    setCollapsed((v) => {
      const next = !v;
      try {
        localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
      } catch {
        /* 忽略隐私模式 */
      }
      return next;
    });
  }, []);

  /**
   * 应用级快捷键（A 档：固定键位，见 `lib/shortcuts`）。
   *
   * 挂在 `window` 的**冒泡阶段**，而且在 `defaultPrevented` 之后判——输入框的
   * `@` / `/` 补全、`Dialog` / `Menu` 的 Esc、终端里的所有键都已经在各自的
   * handler 里处理过，这里只是最后一道。
   *
   * 全部状态用 ref 读最新值：这个 effect 只在挂载时跑一次（`toggleCollapse` 已
   * 经是 `useCallback` 的空依赖函数，稳定的）。把 `busy` / `shortcutsOpen` 放进
   * 依赖里，每次那一轮状态一变就要摘一次监听再挂一次——键盘事件随时可能落在那个
   * 窗口里。
   */
  const latest = useRef({ busy });
  latest.current = { busy };
  // 平台在一次页面生命周期里不会变（换设备就是换个页面），算一次就够。
  const platform = useMemo(() => detectPlatform(), []);

  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const state = latest.current;
      const dom = shortcutDomContext(e.target as Element | null);
      const store = useAppStore.getState();
      const id = resolveShortcut(
        e,
        // `helpOpen` 现读 store：速查面板打开之后这个 effect 不会重跑，
        // 塞进 `latest` 又得为它多维护一个字段——而它本来就是 store 里的值。
        { ...dom, helpOpen: store.shortcutsOpen, busy: state.busy },
        platform,
      );
      if (!id) return;
      // 认领之后必须 preventDefault：否则 `Mod+Alt+N` 还会继续往浏览器/宿主走
      // （Firefox 的 `Alt` 菜单、某些宿主的自定义手势）。
      e.preventDefault();
      switch (id) {
        case "help":
          store.setShortcutsOpen(!store.shortcutsOpen);
          break;
        case "newChat":
          // 从功能区整页视图回来：不回来的话新对话建好了，屏幕上还是插件页。
          setView(null);
          void store.createSession();
          break;
        case "toggleSidebar":
          toggleCollapse();
          break;
        case "toggleRight":
          setRightOpen((open) => !open);
          break;
        case "focusComposer":
          setView(null);
          store.requestFocusComposer();
          break;
        case "settings":
          setSidebarOpen(false);
          setSettingsTab(undefined);
          setSettingsOpen(true);
          break;
        case "interrupt":
          store.interrupt();
          break;
        case "fontUp":
        case "fontDown": {
          // 与设置页那两颗按钮同一口径：夹在 12–20（`clampFont`），字号是后端设置，
          // 所以这里走同一条 `saveSettings`——两处各算一份只会让边界漂移。
          const current = clampFont(store.settings?.font_size ?? 15);
          const next = clampFont(current + (id === "fontUp" ? 1 : -1));
          if (next !== current) void store.saveSettings({ font_size: next });
          break;
        }
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [toggleCollapse, platform]);

  // 任何 API 回 unauthorized（没凭据 / 密码被改 / 从 unix 入口换到 TCP 端口）
  // 都必须进入鉴权页，而不是停在「无法连接服务」或让界面继续显示错误条。
  // 本地即使存着旧凭据也要让用户重新输入。
  const unauthorized = (error ?? "").toLowerCase().includes("unauthorized");
  if (!loading && unauthorized) {
    return <TokenGate onSaved={() => setTokenEpoch((n) => n + 1)} stale={Boolean(getToken())} />;
  }

  if (!info) {
    return (
      <div className="flex h-[100dvh] flex-col items-center justify-center gap-4 bg-canvas px-6 text-center">
        <BrandMark size={40} className="text-ink" />
        <div>
          <p className="text-[15px] font-medium text-ink">
            {/* 末尾三颗点会依次亮起（`common/LoadingDots`）：这句提示在慢网络下能挂
                好几秒，静止的「…」读起来就是卡住了。点由组件给出，所以这里的文案
                自己**不带**省略号——两者叠在一起会变成四个点。 */}
            {loading ? (
              // 三颗点**绝对定位挂在文字右沿之外**，不占文字流的宽度。
              // 它们留在流里的话，居中的是「文字 + 点」这个整体，文字本身会偏左
              // 12px 左右——加载页上看得出的歪。现在居中的只有文字。
              <span className="relative inline-block">
                {t("正在连接服务", "Connecting")}
                <LoadingDots className="absolute inset-y-0 left-full" />
              </span>
            ) : (
              t("无法连接服务", "Cannot connect")
            )}
          </p>
          {/* 首屏只在**真的失败**时补一行原因。加载中不写「正在加载配置与会话列表」：
              上面那句「正在连接服务」加三颗跳动的点已经说了同一件事，而它转瞬即逝，
              多一行只是闪一下的字。 */}
          {error && <p className="mt-1 max-w-md break-words text-[12px] leading-relaxed text-muted">{error}</p>}
        </div>
        {!loading && (
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => void bootstrap()}
              className="flex items-center gap-1.5 rounded-full border border-line-strong px-4 py-2 text-[12px] font-medium text-ink hover:bg-panel-strong"
            >
              <IconRetry size={14} />
              {t("重试", "Retry")}
            </button>
          </div>
        )}
      </div>
    );
  }

  // 后端要求鉴权但本地没有令牌：先拦一道。
  if (info.auth_required && !getToken()) {
    return <TokenGate onSaved={() => setTokenEpoch((n) => n + 1)} />;
  }

  const openSettings = () => {
    setSidebarOpen(false);
    setSettingsTab(undefined);
    setSettingsOpen(true);
  };
  const openDeploy = () => {
    setSidebarOpen(false);
    setSettingsTab("deploy");
    setSettingsOpen(true);
  };
  const openWorkspace = () => {
    setSidebarOpen(false);
    setWorkspaceOpen(true);
  };
  /**
   * 功能区入口：打开对应的整页视图（再点一次回到对话）。移动端先收起抽屉，
   * 整页视图就铺满屏幕；桌面端左侧栏保留、入口在原地高亮。
   */
  const openFeature = (key: FeatureKey) => {
    setSidebarOpen(false);
    setView((prev) => (prev === key ? null : key));
  };

  const rightCwd =
    conversations.find((c) => c.id === activeId)?.cwd ??
    sessions.find((s) => s.id === activeId)?.cwd ??
    currentWorkspace;
  const toggleRight = () => setRightOpen((v) => !v);

  return (
    <div className="flex h-[100dvh] overflow-hidden bg-canvas">
      <div className="hidden md:flex">
        <Sidebar
          collapsed={collapsed}
          onToggleCollapse={toggleCollapse}
          onOpenSettings={openSettings}
          onOpenDeploy={openDeploy}
          onAddWorkspace={openWorkspace}
          onOpenFeature={openFeature}
          activeFeature={view}
          onOpenChat={() => setView(null)}
        />
      </div>

      {sidebarOpen && (
        <div className="fixed inset-0 z-40 md:hidden">
          {/* 遮罩必须自己铺满视口：不要依赖 flex-1，否则侧栏宽度变化时会留出未遮罩的条带。 */}
          <button
            type="button"
            aria-label={t("关闭侧栏", "Close sidebar")}
            className="absolute inset-0 h-full w-full bg-black/35"
            onClick={() => setSidebarOpen(false)}
          />
          <div className="relative z-10 h-full w-[86vw] max-w-[330px] shadow-2xl">
            <Sidebar
              onClose={() => setSidebarOpen(false)}
              onOpenSettings={openSettings}
              onOpenDeploy={openDeploy}
              onAddWorkspace={openWorkspace}
              onOpenFeature={openFeature}
              activeFeature={view}
              onOpenChat={() => setView(null)}
            />
          </div>
        </div>
      )}

      <main className="min-w-0 flex-1">
        {/* 对话区始终挂载（切走只 hidden）：输入框草稿、滚动位置、WS 连接都留着，
            回到对话时不会重连、也不会被「回放转录」冲掉正在写的内容。 */}
        <div className={view ? "hidden" : "h-full"}>
          <ChatPane
            onToggleSidebar={() => setSidebarOpen(true)}
            onAddWorkspace={openWorkspace}
            rightOpen={rightOpen}
            onToggleRight={toggleRight}
          />
        </div>
        {view && (
          <div className="h-full">
            <Suspense fallback={null}>
              {viewMounted && (
                <FeaturePage view={view} cwd={rightCwd} onClose={() => setView(null)} onOpenSidebar={() => setSidebarOpen(true)} />
              )}
            </Suspense>
          </div>
        )}
      </main>

      {/* 标签页由右侧栏自己管：文件 / Git / 每个终端各一个标签，切走不卸载。
          收起侧栏、或者功能区整页视图盖住它时**都只隐藏**（`display: none`）：
          卸载等于 SIGHUP 掉里面的终端 shell，标签与当前选中项也一并丢失。
          这里不再包 `Suspense`：右侧栏是静态 import（只有里面的 `TerminalView`
          仍按需，它自带一层）。 */}
      {rightMounted && (
        <RightSidebarDock open={rightOpen} covered={view !== null} cwd={rightCwd} onClose={() => setRightOpen(false)} />
      )}

      {/* 设置抽屉不再包 `Suspense`：它是静态 import，没有要等的东西。
          `settingsMounted` 仍门住子树（首次打开才渲染），各页的请求因此不会
          在抽屉没打开时就发出去。工作区对话框仍是 lazy，单独给它一层。 */}
      {settingsMounted && (
        <SettingsDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} initialTab={settingsTab} />
      )}
      <Suspense fallback={null}>
        {workspaceMounted && <WorkspaceDialog open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} />}
      </Suspense>
      {/* 一个版本都没装：后端能起来，但开不了会话，首屏直接把人送到部署页 */}
      <ClaudeInstallPrompt
        open={Boolean(info && info.claude_installed === false) && !installPromptDismissed}
        onClose={() => setInstallPromptDismissed(true)}
        onGoDeploy={() => {
          setInstallPromptDismissed(true);
          openDeploy();
        }}
      />
      {/* 快捷键速查（`Mod+/` 或设置 → 通用那一行）。挂在这里而不是设置抽屉里：
          抽屉关着的时候它也要能打开。 */}
      <ShortcutsDialog
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        platform={platform}
        busy={busy}
      />
      {/* 全局确认 / 输入框（替代 window.confirm / prompt），由这里挂一次 */}
      <SystemDialogs />
      <Toast />

      {/* 提示条放顶部：底部会压住输入卡和它的提示行，而错误恰恰需要用户一边看一边改。 */}
      {error && (
        <div className="fixed inset-x-3 top-[calc(env(safe-area-inset-top,0px)+68px)] z-[45] md:left-1/2 md:right-auto md:w-auto md:-translate-x-1/2">
          <div className="flex items-start gap-2 rounded-xl bg-ink px-3.5 py-2.5 text-[12px] text-canvas shadow-xl">
            <span className="min-w-0 flex-1 break-words">{error}</span>
            <button type="button" onClick={clearError} className="shrink-0 rounded p-0.5 opacity-70 hover:opacity-100" aria-label={t("关闭提示", "Dismiss")}>
              <IconClose size={14} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
