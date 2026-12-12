// 「设置 → MCP → 内置 Office」：运行时（libreoffice-kit + 预编译引擎）的下载与状态。
//
// 它与上下那些 MCP server 都不是一回事：这里管的是本应用自带的 `ccweb mcp-office`
// 子命令要用的 Office 引擎。工具本身**装好之后才随启动注册**（ccweb-office），
// 这一页回答三件事：装没装、装的是哪一版、引擎能不能起来。
//
// 为什么由我们托管下载：项目只部署一个 ccweb 二进制，用户机器上没有稳定的 npm 环境，
// 也没有「一版能用的系统 LibreOffice」；而「跑的是哪个引擎」必须能在这里说出来
// （排版与用户用 Word 看到的不一样时，第一个要问的就是它）。
//
// **下载源固定为阿里**，界面上不提供选择（见后端 runtimebin 的说明）。
import { useEffect } from "react";
import { useT } from "../../lib/i18n";
import { useOfficeStore } from "../../store/useOfficeStore";
import { useRuntimesStore } from "../../store/useRuntimesStore";
import { askConfirm } from "../common/SystemDialogs";
import { Button } from "../common/Button";
import { Collapsible } from "../common/Collapsible";
import { IconAlert, IconCheck, IconDownload, IconFileText, IconTrash } from "../common/Icons";

/** 安装阶段的文案（后端给字符串，前端映射；认不出的原样显示）。 */
function phaseLabel(phase: string, t: (zh: string, en: string) => string): string {
  switch (phase) {
    case "downloading":
      return t("正在下载", "Downloading");
    case "installing":
      return t("正在安装", "Installing");
    case "error":
      return t("安装失败", "Failed");
    case "cancelled":
      return t("已取消", "Cancelled");
    case "done":
      return t("已就绪", "Ready");
    default:
      return "";
  }
}

/** 引擎后端 → 一句话。空串表示还没测过，不谎称好坏。 */
function backendLabel(backend: string, t: (zh: string, en: string) => string): string {
  switch (backend) {
    case "native":
      return t("原生引擎", "Native engine");
    case "wasm":
      return t("WASM 引擎", "WASM engine");
    case "unavailable":
      return t("引擎起不来", "Engine unavailable");
    default:
      return "";
  }
}

/** 字节数 → 人读的量级。 */
function humanSize(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

export function OfficeSettings() {
  const t = useT();
  const status = useOfficeStore((s) => s.status);
  const error = useOfficeStore((s) => s.error);
  const busy = useOfficeStore((s) => s.busy);
  const load = useOfficeStore((s) => s.load);
  const install = useOfficeStore((s) => s.install);
  const cancel = useOfficeStore((s) => s.cancel);
  const remove = useOfficeStore((s) => s.remove);
  const prune = useOfficeStore((s) => s.prune);


  const runtimes = useRuntimesStore((s) => s.status);
  const loadRuntimes = useRuntimesStore((s) => s.load);
  const pyReady = runtimes?.python?.venv_installed ?? false;

  useEffect(() => {
    void load();
    void loadRuntimes();
  }, [load, loadRuntimes]);

  // 安装是后台任务：进行中才轮询，装完自然停下（对齐 claude 版本下载那一页）。
  const running = status?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void load(), 1500);
    return () => window.clearInterval(timer);
  }, [running, load]);

  const installed = status?.installed ?? false;
  // 字体状态可能缺席（没接字体管理器）：缺席时按「已装」处理，不显示那一栏，
  // 免得给一个永远装不上的提示。
  const fontsInstalled = status?.fonts ? status.fonts.installed : true;
  const stale = status?.stale_versions ?? [];
  const backend = status?.backend ?? "";
  // Python 库现在归「运行时」页管（托管 CPython + venv），引擎归这一页。
  // 两边各答各的问题，所以这里读的是 runtimes 的状态而不是 office 的。

  // 摘要要能区分四种「没装」：从来没装过、这平台没有引擎、升级后需要重装、
  // 以及真的缺 node/npm。四者在界面上长得一模一样的话，用户只能一个个猜。
  const summary = !status
    ? ""
    : running
      ? phaseLabel(status.phase, t)
      : installed && pyReady
        ? backend === "unavailable"
          ? t("引擎起不来", "Engine unavailable")
          : t("已就绪", "Ready")
        : installed
          ? t("能看不能生成", "Read-only: libs missing")
        : !status.engine_package
          ? t("本平台不支持", "Unsupported platform")
          : !status.node_path
            ? t("缺少 node", "node missing")
            : !status.npm_path
              ? t("缺少 npm", "npm missing")
              : stale.length > 0
                ? t("需要重新下载", "Reinstall needed")
                : t("未安装", "Not installed");

  const confirmRemove = async () => {
    const ok = await askConfirm({
      title: t("删除 Office 运行时？", "Remove the Office runtime?"),
      message: t(
        `会删掉已下载的 LibreOffice 引擎（约 ${humanSize(status?.size_bytes ?? 0)}）。\n\n` +
          "内置的渲染 / 转格式 / 重算公式会从 MCP 列表里消失；已经开着的对话要重开才会跟上。",
        `This deletes the LibreOffice engine (~${humanSize(status?.size_bytes ?? 0)}).\n\n` +
          "The render / convert / recalculate tools will disappear from the MCP list; open conversations need a restart.",
      ),
      confirmText: t("删除", "Remove"),
      danger: true,
    });
    if (ok) await remove();
  };

  return (
    <div className="mb-5">
      {/* 标题行没有动作：动作全部在卡片内部，与各自的对象放在一起
          （「取消」跟着进度条，「下载 / 删除」跟着运行时目录）。 */}
      <Collapsible
        title={t("内置 Office（LibreOffice）", "Built-in Office (LibreOffice)")}
        icon={<IconFileText size={13} />}
        summary={summary}
        tone="muted"
      >
        <p className="mb-2 text-[11px] leading-relaxed text-muted">
          {t(
            "让模型生成 docx / xlsx / pptx，并把它们渲染成图片自己看效果、导出 PDF、重算工作表公式。",
            "Lets the model create docx / xlsx / pptx documents, render them to images to check the layout, export PDF, and recalculate worksheet formulas.",
          )}
        </p>

        {error && (
          <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {/* 这平台没有预编译引擎：先把话说清楚，不要让人点一次下载再失败。 */}
        {status && !status.engine_package && (
          <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-warn dark:border-amber-900/60 dark:bg-amber-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {t(
                "当前平台没有预编译的 LibreOffice 引擎（目前只提供 Linux x64 / arm64 的 glibc 构建）。",
                "No prebuilt LibreOffice engine for this platform (only Linux x64 / arm64 glibc builds exist).",
              )}
            </span>
          </div>
        )}

        {/* 缺 node / npm 是「装不了」，与「没装」是两件事：先说清缺什么。 */}
        {status && status.engine_package && (!status.node_path || !status.npm_path) && (
          <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-warn dark:border-amber-900/60 dark:bg-amber-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {status.node_path
                ? t(
                    "找不到 npm：Office 引擎是一棵依赖树，只能经 npm 安装（本应用依赖的 nodejs_v24 自带 npm，装回后刷这一页）。",
                    "npm not found: the engine is a dependency tree and can only be installed via npm (nodejs_v24 ships one; install it and reload this page).",
                  )
                : t(
                    "找不到 node：内置 Office 需要 node 运行时（本应用安装时依赖 nodejs_v24）。装回 node 之后刷这一页。",
                    "node not found: the built-in Office needs a node runtime (this app depends on nodejs_v24). Install it and reload this page.",
                  )}
            </span>
          </div>
        )}

        {/* 升级 ccweb 之后运行时目录按新版本重建，旧的那份还在磁盘上。
            这句话必须说清：否则界面写着「未安装」，用户会以为点「下载」能升级。 */}
        {status && stale.length > 0 && !running && (
          <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-warn dark:border-amber-900/60 dark:bg-amber-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {installed
                ? t(
                    `旧版本 ${stale.join("、")} 的运行时仍占着磁盘，可以清掉（下面「清理旧版本」）。`,
                    `The runtime for ${stale.join(", ")} is still on disk and can be removed below.`,
                  )
                : t(
                    `已升级到引擎 ${status.kit_version}：旧版本 ${stale.join("、")} 的运行时仍然占着磁盘，按新版本下载一次即可（装好后可以清掉旧版本）。`,
                    `Upgraded to engine ${status.kit_version}: the runtime for ${stale.join(", ")} is still on disk. Download once for the new version; the old one can then be removed.`,
                  )}
            </span>
          </div>
        )}

        {/* 引擎跑不起来的实情：文件在、但启动失败（缺系统库 / 平台不匹配）。 */}
        {installed && backend === "unavailable" && (
          <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {t(
                "运行时文件都在，但引擎启动失败——这台机器缺它依赖的系统库，或者 CPU/glibc 不匹配。",
                "The runtime files are all there, but the engine fails to start — this machine is missing a library it links against, or the CPU/glibc does not match.",
              )}
            </span>
          </div>
        )}

        {/* 运行时的两条事实：版本与后端。 */}
        {installed && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
              <span className="text-[12px] font-medium text-ink">
                {t("LibreOffice 引擎", "LibreOffice engine")}
              </span>
              <span className="font-mono text-[11px] text-muted">kit {status?.kit_version}</span>
              <span className="font-mono text-[10px] text-faint">engine {status?.engine_version}</span>
              <span className="ml-auto flex items-center gap-1 text-[11px]">
                {backend === "unavailable" ? (
                  <>
                    <IconAlert size={12} className="text-danger" />
                    <span className="text-danger">{backendLabel(backend, t)}</span>
                  </>
                ) : backend ? (
                  <>
                    <IconCheck size={12} className="text-brand" />
                    <span className="text-muted">{backendLabel(backend, t)}</span>
                  </>
                ) : (
                  // 还没测过：说「还没测」而不是沉默，否则这一格看起来像「正常」。
                  <span className="text-faint">{t("还没检测", "Not checked")}</span>
                )}
              </span>
              <div className="w-full break-words font-mono text-[10px] text-faint">
                {status?.engine_package} · {humanSize(status?.size_bytes ?? 0)}
              </div>
            </div>

            {/* Python 库：生成文档靠它。它归「运行时」页管（托管 CPython + venv），
                所以这里只说状态并指路——不重复安装入口，否则用户会以为要装两遍。 */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
              <span className="text-[12px] font-medium text-ink">
                {t("Python 库（生成文档）", "Python libs (authoring)")}
              </span>
              <span className="font-mono text-[10px] text-faint">docx / xlsx / pptx</span>
              <span className="ml-auto flex items-center gap-1 text-[11px]">
                {pyReady ? (
                  <>
                    <IconCheck size={12} className="text-brand" />
                    <span className="text-muted">{t("可用", "Available")}</span>
                  </>
                ) : (
                  <>
                    <IconAlert size={12} className="text-warn" />
                    <span className="text-warn">{t("未安装", "Not installed")}</span>
                  </>
                )}
              </span>
              <div className="w-full break-words font-mono text-[10px] text-faint">
                {/* 不写 venv 的绝对路径：那是部署细节，界面上没人用得上，
                    长路径还会把手机上的这一行折成两行。 */}
                {pyReady
                  ? `Python ${runtimes?.python.py_version ?? ""}`
                  : t("在「设置 → 运行时」里安装（托管 CPython + 那几个库）", "Install under Settings → Runtimes (hosted CPython + libs)")}
              </div>
            </div>
          </div>
        )}

        {/* 中文字体：引擎装好但字体没装时，中文文档整页是豆腐块（□）。
            这一栏与引擎分开写，因为两者可以各自成功/失败。 */}
        {installed && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
            <span className="text-[12px] font-medium text-ink">
              {t("中文字体（Noto Serif / Sans CJK SC）", "Chinese fonts (Noto Serif / Sans CJK SC)")}
            </span>
            <span className="ml-auto flex items-center gap-1 text-[11px]">
              {fontsInstalled ? (
                <>
                  <IconCheck size={12} className="text-brand" />
                  <span className="text-muted">{t("已安装", "Installed")}</span>
                </>
              ) : (
                <>
                  <IconAlert size={12} className="text-warn" />
                  <span className="text-warn">{t("未安装", "Not installed")}</span>
                </>
              )}
            </span>
            <div className="w-full break-words font-mono text-[10px] text-faint">
              {fontsInstalled
                ? `${status?.fonts?.version ?? ""} · ${humanSize(status?.fonts?.size_bytes ?? 0)}`
                : t("宋体 / 楷体 / 微软雅黑这类中文字体不在系统里，中文会显示成方块。", "No Chinese typefaces on this machine — Chinese text renders as tofu blocks.")}
            </div>
          </div>
        )}

        {/* 字体没装：**必须说清后果与补救**。装引擎时是一起装的，所以走到这里
            通常意味着那次字体下载失败（网络/镜像），或者引擎是旧版本装的。 */}
        {installed && !fontsInstalled && (
          <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-warn dark:border-amber-900/60 dark:bg-amber-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {status?.fonts?.error
                ? t(`字体安装失败：${status.fonts.error}。重新点「下载并启用」会重试。`, `Font install failed: ${status.fonts.error}. Clicking "Download and enable" retries it.`)
                : t(
                    "字体没装：中文文档会整页显示成方块（□）。重新点「下载并启用」会补装一次。",
                    "Fonts are missing: Chinese documents render as tofu blocks (□). Clicking \"Download and enable\" installs them.",
                  )}
            </span>
          </div>
        )}

        {/* 引擎成功、Python 库没装：说清「现在能做什么、不能做什么」，别让人重下 260MB。 */}
        {installed && !pyReady && (
          <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-warn dark:border-amber-900/60 dark:bg-amber-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {t(
                "引擎已就绪，但 Python 库还没装：现在能看 / 转已有文档，还生成不了新文档。去「设置 → 运行时」装一次即可。",
                "The engine is ready but the Python libs are missing — you can view/convert existing documents, but not author new ones. Install them once under Settings → Runtimes.",
              )}
            </span>
          </div>
        )}

        {running && (
          <div className="mt-2">
            {/* 这里没有真实百分比：npm 不报总字节。用一根不定长进度条，
                别假装知道进度（一条 90% 停住的条比一条一直在动的更让人焦虑）。 */}
            <div className="h-1 w-full overflow-hidden rounded-full bg-panel-strong">
              <div className="h-full animate-pulse rounded-full bg-brand" style={{ width: "35%" }} />
            </div>
            <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] text-muted">
              <span className="min-w-0 truncate" title={status?.note}>
                {status?.note || phaseLabel(status?.phase ?? "", t)}
              </span>
            </div>
            <div className="mt-2">
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void cancel()}>
                {t("取消", "Cancel")}
              </Button>
            </div>
          </div>
        )}

        {!running && status?.phase === "error" && status.error && (
          <div className="mt-2 text-[11px] leading-relaxed text-danger">{status.error}</div>
        )}

        {/* 安装 / 重新安装与「删除运行时」同一排：它们动的是同一份运行时目录。 */}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {!running && (
            <Button
              size="sm"
              variant={installed ? "ghost" : "primary"}
              disabled={busy || !status?.node_path || !status?.npm_path || !status?.engine_package}
              onClick={() => void install()}
              icon={<IconDownload size={12} />}
            >
              {installed
                ? t("重新安装", "Reinstall all")
                : t("下载并启用", "Download & enable")}
            </Button>
          )}
          {installed && !running && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void confirmRemove()} icon={<IconTrash size={12} />}>
              {t("删除运行时", "Remove runtime")}
            </Button>
          )}
          {/* 旧版本只在**当前版本装好之后**才提供清理：先装新的再清旧的，
              否则一点就是「旧的删了、新的还没下」，中间这段时间工具完全不可用。 */}
          {installed && !running && stale.length > 0 && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void prune()} icon={<IconTrash size={12} />}>
              {t(`清理旧版本（${stale.join("、")}）`, `Remove old version(s) (${stale.join(", ")})`)}
            </Button>
          )}
        </div>

        {status && (
          <div className="mt-2 space-y-0.5 font-mono text-[10px] text-faint">
            <div className="truncate">
              libreoffice-kit {status.kit_version}
              {status.node_version ? ` · node ${status.node_version}` : ""}
            </div>
          </div>
        )}
      </Collapsible>
    </div>
  );
}
