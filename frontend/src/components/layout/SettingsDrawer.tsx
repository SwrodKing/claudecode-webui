import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useT } from "../../lib/i18n";
import { Section, SettingsPage } from "./settings/Section";
import { SettingsPane, SettingsSurface } from "./settings/SettingsSurface";
import { SettingsPaneActive, SettingsToastProvider, SettingsToastViewport } from "./settings/SettingsToast";
import { AccelerateSettings } from "./settings/AccelerateSettings";
import { AccessSettings } from "./settings/AccessSettings";
import { AttachmentsSettings } from "./settings/AttachmentsSettings";
import { CliSettings } from "./settings/CliSettings";
import { DirsSettings } from "./settings/DirsSettings";
import { GeneralSettings } from "./settings/GeneralSettings";
import { DeploySettings } from "./DeploySettings";
import { RuntimesSettings } from "./RuntimesSettings";
import {
  BrandMark,
  IconCode,
  IconDownload,
  IconFolder,
  IconGauge,
  IconGitHub,
  IconInfo,
  IconLock,
  IconPaperclip,
  IconSettings,
  IconTerminal,
} from "../common/Icons";

// 技能 / 模型 / 插件 / MCP 四页的入口都已移到左侧栏功能区（整页视图，见 FeaturePage），
// 这里只留应用自身的设置。加页签照旧：类型、nav、Pane 各一行。
//
// **这七页不再 `lazy()`**：懒加载在这里只省下 19 KB（gzip），代价是每切一次页签都要
// 等一趟 chunk，而 `SettingsPane` 的 `Suspense` fallback 是 null——中间那一下是整块
// 内容区凭空消失再出现，比多下载 19 KB 显眼得多。**仍然门住的是「挂载」**（下面的
// `visited`）：各页 `useEffect` 一挂载就发请求（目录列表、claude 状态、沙箱状态），
// 全部常驻会让「打开设置」变成一次并发拉取。
type Tab = "general" | "cli" | "dirs" | "attachments" | "proxy" | "deploy" | "runtimes" | "access" | "about";

/**
 * 某一页这一帧要不要渲染。
 *
 * **不能只写 `visited.has(tab)`**：`setTab` 与 `setVisited` 是两次状态更新，
 * 首次点进某一页时，第一帧里 `tab` 已经变了、`visited` 还没跟上，内容区于是整块空一下
 * （实测第一帧 `content.children` 是空数组）。把当前页签也算进去，挂载与切换落在
 * 同一次渲染里。**已经访问过的页签之后只 hidden 不卸载**，滚动位置与表单状态都留着。
 */
export function paneMounted(current: Tab, tab: Tab, visited: ReadonlySet<Tab>): boolean {
  return current === tab || visited.has(tab);
}

export function SettingsDrawer({
  open,
  onClose,
  initialTab,
}: {
  open: boolean;
  onClose: () => void;
  /** 从侧栏「有更新」等入口直接落到某一页。 */
  initialTab?: Tab;
}) {
  const t = useT();
  const [tab, setTab] = useState<Tab>(initialTab ?? "general");
  // 打开过的页才挂载：各页的 useEffect 一挂载就发请求（目录列表、claude 状态、
  // 沙箱状态），全部常驻会让「打开设置」变成一次并发拉取。代码已经常加载了
  // （静态 import），这里挡的只是**请求**。
  //
  // 它只负责「切走之后还留着」，不负责「当前这一页要不要渲染」——当前页签在下面
  // 的 `mount` 里另有判断，两者是 `或` 的关系（见那段注释）。
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set([initialTab ?? "general"]));

  // 每次打开都按入口指定的页签重置：否则上次停在「模型」，
  // 点「有更新」进来还是模型页。
  useEffect(() => {
    if (open) setTab(initialTab ?? "general");
  }, [open, initialTab]);

  useEffect(() => {
    setVisited((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  }, [tab]);

  /**
   * 移动端导航是一条横向滚动条（桌面是竖列）：七项在 360px 宽里放不下，
   * `初始页签` 落在「部署 / 访问 / 关于」时，选中项可能整颗在屏幕外——用户
   * 看不到「现在在哪一页」。切页签后把当前项滚进视野（对齐 DSH 的 navCell）。
   *
   * 只在打开时与切换时做；`block: "nearest"` 保证桌面竖列里不会带着整页跳。
   */
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const active = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    // jsdom / 老 WebView 没有 scrollIntoView：判一下，别为它报错。
    active?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [open, tab]);

  if (!open) return null;

  return (
    <SettingsSurface open={open} onClose={onClose} title={t("设置", "Settings")}>
      {/* toast 宿主放在这里（面板内容区之内、导航之外）：保存回执落在**内容区顶部**，
          既不随页面滚动跑掉，也不再像以前页头那颗一样被挤到边角上。
          它比面板自身低一层，所以不会浮到导航或标题栏上面。 */}
      <SettingsToastProvider>
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* 桌面端导航宽 136px（w-34）：192px 时那列文字只占一半、留白过大，
              分隔线离内容太远；标签最长只有两个字（MCP 三个），收窄后仍然一行放得下。
              左列底色用 `bg-panel/50` 而不是纯白：整块面板与内容区同色时，导航看起来
              只是「一列靠左的文字」，分组感全靠那条竖线撑；铺一层极淡的底之后，
              「左导航 / 右内容」才是一眼能分出的两个面（对齐 dsh 的 panel + nav 两段）。 */}
          <nav
            ref={navRef}
            className="thin-scroll flex shrink-0 gap-1 overflow-x-auto overscroll-x-contain border-b border-line bg-panel/50 px-2 py-2 md:w-34 md:flex-col md:border-b-0 md:border-r md:px-2.5 md:py-3"
          >
            <NavItem active={tab === "general"} icon={<IconSettings size={16} />} onClick={() => setTab("general")}>
              {t("通用", "General")}
            </NavItem>
            <NavItem active={tab === "cli"} icon={<IconTerminal size={16} />} onClick={() => setTab("cli")}>
              {t("CLI", "CLI")}
            </NavItem>
            <NavItem active={tab === "dirs"} icon={<IconFolder size={16} />} onClick={() => setTab("dirs")}>
              {t("目录", "Folders")}
            </NavItem>
            <NavItem active={tab === "attachments"} icon={<IconPaperclip size={16} />} onClick={() => setTab("attachments")}>
              {t("附件", "Attachments")}
            </NavItem>
            <NavItem active={tab === "proxy"} icon={<IconGauge size={16} />} onClick={() => setTab("proxy")}>
              {t("加速", "Speed")}
            </NavItem>
            <NavItem active={tab === "deploy"} icon={<IconDownload size={16} />} onClick={() => setTab("deploy")}>
              {t("部署", "Deployment")}
            </NavItem>
            <NavItem active={tab === "runtimes"} icon={<IconCode size={16} />} onClick={() => setTab("runtimes")}>
              {t("运行时", "Runtimes")}
            </NavItem>
            <NavItem active={tab === "access"} icon={<IconLock size={16} />} onClick={() => setTab("access")}>
              {t("访问", "Access")}
            </NavItem>
            <NavItem active={tab === "about"} icon={<IconInfo size={16} />} onClick={() => setTab("about")}>
              {t("关于", "About")}
            </NavItem>
          </nav>

          {/* 内容区这一层就是 toast 的定位块（`relative`）：回执落在它的顶部，
              不会跟着页面一起滚走。 */}
          <div className="relative min-h-0 flex-1">
            <SettingsToastViewport />
            {/* 挂载条件走 `paneMounted`（当前页签 **或** 访问过）：写成 `visited.has(x)` 时，
                首次点进某一页的那一帧内容区是空的，有回归用例钉住。 */}
            <SettingsPane active={tab === "general"} mount={paneMounted(tab, "general", visited)}>
              <SettingsPaneActive active={tab === "general"}>
                <GeneralSettings />
              </SettingsPaneActive>
            </SettingsPane>
            <SettingsPane active={tab === "cli"} mount={paneMounted(tab, "cli", visited)}>
              <SettingsPaneActive active={tab === "cli"}>
                <CliSettings />
              </SettingsPaneActive>
            </SettingsPane>
            <SettingsPane active={tab === "dirs"} mount={paneMounted(tab, "dirs", visited)}>
              <SettingsPaneActive active={tab === "dirs"}>
                <DirsSettings />
              </SettingsPaneActive>
            </SettingsPane>
            <SettingsPane active={tab === "attachments"} mount={paneMounted(tab, "attachments", visited)}>
              <SettingsPaneActive active={tab === "attachments"}>
                <AttachmentsSettings />
              </SettingsPaneActive>
            </SettingsPane>
            <SettingsPane active={tab === "proxy"} mount={paneMounted(tab, "proxy", visited)}>
              <SettingsPaneActive active={tab === "proxy"}>
                <AccelerateSettings />
              </SettingsPaneActive>
            </SettingsPane>
            <SettingsPane active={tab === "deploy"} mount={paneMounted(tab, "deploy", visited)}>
              <SettingsPaneActive active={tab === "deploy"}>
                <DeploySettings />
              </SettingsPaneActive>
            </SettingsPane>
            <SettingsPane active={tab === "runtimes"} mount={paneMounted(tab, "runtimes", visited)}>
              <SettingsPaneActive active={tab === "runtimes"}>
                <RuntimesSettings />
              </SettingsPaneActive>
            </SettingsPane>
            <SettingsPane active={tab === "access"} mount={paneMounted(tab, "access", visited)}>
              <SettingsPaneActive active={tab === "access"}>
                <AccessSettings />
              </SettingsPaneActive>
            </SettingsPane>
            <SettingsPane active={tab === "about"} mount={paneMounted(tab, "about", visited)}>
              <SettingsPaneActive active={tab === "about"}>
                <AboutSettings />
              </SettingsPaneActive>
            </SettingsPane>
          </div>
        </div>
      </SettingsToastProvider>
    </SettingsSurface>
  );
}

export function AboutSettings() {
  const t = useT();
  const info = useAppStore((s) => s.info);
  const version = info?.version ? `v${info.version}` : "";
  return (
    <SettingsPage
      title={t("关于", "About")}
      desc={t(
        "把本地 claude CLI 包成可视化 Web 界面，消息、思考、工具卡片、diff 与审批全部结构化渲染。",
        "Wraps the local claude CLI in a visual web UI — messages, thinking, tool cards, diffs and approvals all rendered structurally.",
      )}
    >
      <div className="flex items-start gap-3">
        <BrandMark size={40} className="shrink-0 text-ink" />
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h3 className="text-[15px] font-semibold text-ink">Claude Code WebUI</h3>
            <a
              href="https://github.com/shuangji66/claudecode-webui"
              target="_blank"
              rel="noreferrer noopener"
              aria-label={t("GitHub 仓库", "GitHub repository")}
              title="github.com/shuangji66/claudecode-webui"
              className="-my-0.5 rounded-md p-1 text-muted transition hover:bg-panel-strong hover:text-ink"
            >
              <IconGitHub size={15} />
            </a>
          </div>
          {version && <p className="text-[11.5px] text-muted">{version}</p>}
        </div>
      </div>

      <Section
        title={t("致谢", "Credits")}
        desc={t("这个项目的交互与协议细节大量参考了下面几项工作。", "The interaction and protocol details here borrow heavily from the work below.")}
      >
        <ul className="space-y-2 text-[12px] leading-relaxed text-ink-2">
          <li>
            <span className="font-medium text-ink">DeepSeek</span>
            {t(" — 模型与技术支持", " — models and technical support")}
          </li>
          <li>
            <span className="font-medium text-ink">DeepSeek Harness</span>
            {t(" — 界面交互、消息模型与子代理设计的参考", " — reference for the UI, message model and subagent design")}
          </li>
          <li>
            <span className="font-medium text-ink">omdsh-dev/DSH-better-sidebar</span>
            {t(" — 右侧栏 Git 面板的交互与命令安全思路", " — the Git panel's interaction and command-safety rules")}
          </li>
          <li>
            <span className="font-medium text-ink">DDDMUC/dsh-free-search</span>
            {t(
              " — 免费搜索引擎与网页抓取的实现参考",
              " — reference for the free search engines and the web-fetch rules",
            )}
          </li>
          <li>
            <span className="font-medium text-ink">xmanrui/dsh-im</span>
            {t(
              " — IM 机器人连接器与状态表情等交互的参考",
              " — reference for the IM bot connectors and status-reaction interactions",
            )}
          </li>
        </ul>
      </Section>
    </SettingsPage>
  );
}


function NavItem({ active, icon, onClick, children }: { active: boolean; icon: ReactNode; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={`flex shrink-0 items-center gap-2 rounded-[10px] px-3 py-2 text-[12.5px] transition ${
        active
          ? "bg-canvas font-medium text-ink shadow-sm dark:bg-line-strong"
          : "text-muted hover:bg-black/[0.04] hover:text-ink dark:hover:bg-white/[0.06]"
      }`}
    >
      <span className={active ? "text-brand" : ""}>{icon}</span>
      {children}
    </button>
  );
}

