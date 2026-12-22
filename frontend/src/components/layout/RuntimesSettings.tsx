// 「设置 → 运行时」：托管 Node.js 与 Python 的下载、版本与状态。
//
// 为什么单独一页而不是塞进「部署」：部署页管的是 **claude 自己**（二进制从 npm
// 平台包按版本下）。这里管的是**本应用的依赖**——内置浏览器（playwright）、
// Office 引擎（npm 装的 libreoffice-kit）、以及模型生成文档用的 Python 库。
// 两者的版本、镜像、升级节奏都不一样，混在一页会让人以为「装 claude 顺带把这些
// 也装了」。
//
// **三行各自装、各自报错**：Node.js、Python、Python 库是三件独立的事，下载物
// （node tarball / CPython 归档 / PyPI wheel）与失败原因都不同。以前是一个按钮
// 全装，库装失败会把已经装好的 node 一起清掉、三行全退回「未安装」。
//
// 这两个运行时**不回退系统 PATH**（与 claude 二进制同一条约定）：飞牛上它们来自
// 应用商店的 nodejs_v24 与 Debian 的 python3.11，卸载/升级之后功能会莫名其妙地坏，
// 而「跑的是哪个版本」根本说不出来。
import { useEffect } from "react";
import { useT } from "../../lib/i18n";
import { useRuntimesStore } from "../../store/useRuntimesStore";
import { askConfirm } from "../common/SystemDialogs";
import { Button } from "../common/Button";
import { IconAlert, IconCheck, IconDownload, IconTrash } from "../common/Icons";
import { Section, SettingRow, SettingRows, SettingsPage } from "./settings/Section";
import type { RuntimeJobStatus, RuntimeTarget } from "../../transport/types";

/** 字节数 → 人读的量级。 */
function humanSize(bytes: number): string {
  if (bytes <= 0) return "—";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** 安装阶段的文案（后端给字符串，前端映射；认不出的原样显示）。 */
function phaseLabel(phase: string, t: (zh: string, en: string) => string): string {
  switch (phase) {
    case "downloading":
      return t("正在下载", "Downloading");
    case "extracting":
      return t("正在解包", "Extracting");
    case "installing":
      return t("正在安装", "Installing");
    case "error":
      return t("安装失败", "Failed");
    case "cancelled":
      return t("已取消", "Cancelled");
    case "done":
      return t("已安装", "Installed");
    default:
      return "";
  }
}

/**
 * 一行「名字 / 版本 / 状态 / 路径」的小卡，**自带安装动作**。
 *
 * 动作放在行内而不是页级：三行是三件独立的事，页级一个「安装运行时」按钮
 * 既说不清装哪个，也会让「只想补装 Python 库」变成整轮重下 30MB 的 node。
 */
function RuntimeRow({
  title,
  version,
  installed,
  outdated,
  size,
  note,
  job,
  onInstall,
  onCancel,
  installLabel,
  disabled,
  cancelDisabled,
}: {
  title: string;
  version: string;
  installed: boolean;
  /** 旧版本号：当前钉死版本没装、磁盘上只剩这个托管版本时显示「需要更新」。 */
  outdated?: string;
  size: number;
  note?: string;
  job?: RuntimeJobStatus;
  onInstall: () => void;
  onCancel: () => void;
  installLabel: string;
  /** 安装按钮的禁用（平台不支持 / 别的请求在途）。 */
  disabled: boolean;
  /** 取消按钮的禁用（已有取消请求在途）。 */
  cancelDisabled: boolean;
}) {
  const t = useT();
  const running = job?.running ?? false;
  const failed = !running && job?.phase === "error" && Boolean(job.error);
  // 只写占用与说明，不写绝对路径：装到哪个目录是部署细节，界面上没人用得上，
  // 长路径还会把手机上的这一行折成两行、盖住状态。
  const facts = [installed && size > 0 ? humanSize(size) : "", note ?? ""].filter(Boolean).join(" · ");
  return (
    <div className="rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[12px] font-medium text-ink">{title}</span>
        <span className="font-mono text-[11px] text-muted">{version}</span>
        <span className="ml-auto flex items-center gap-1 text-[11px]">
          {running ? (
            <span className="text-faint">{phaseLabel(job?.phase ?? "", t)}</span>
          ) : installed ? (
            <>
              <IconCheck size={12} className="text-brand" />
              <span className="text-muted">{t("已安装", "Installed")}</span>
            </>
          ) : outdated ? (
            <>
              <IconAlert size={12} className="text-warn" />
              <span className="text-warn">{t("需要更新", "Update needed")}</span>
            </>
          ) : (
            <span className="text-faint">{t("未安装", "Not installed")}</span>
          )}
        </span>
        <Button
          size="sm"
          variant={installed ? "ghost" : "secondary"}
          disabled={running ? cancelDisabled : disabled}
          onClick={running ? onCancel : onInstall}
          icon={running ? undefined : <IconDownload size={12} />}
        >
          {running ? t("取消", "Cancel") : installLabel}
        </Button>
      </div>
      {facts && <div className="w-full break-words text-[10px] text-faint">{facts}</div>}
      {running && (
        <div className="mt-1.5">
          <div className="h-1 w-full overflow-hidden rounded-full bg-panel-strong">
            <div className="h-full rounded-full bg-brand/60" style={{ width: "35%" }} />
          </div>
          <div className="mt-1 text-[10.5px] text-muted">{job?.note || phaseLabel(job?.phase ?? "", t)}</div>
        </div>
      )}
      {failed && <div className="mt-1 break-words text-[11px] leading-relaxed text-danger">{job?.error}</div>}
    </div>
  );
}

export function RuntimesSettings() {
  const t = useT();
  const status = useRuntimesStore((s) => s.status);
  const error = useRuntimesStore((s) => s.error);
  const busy = useRuntimesStore((s) => s.busy);
  const load = useRuntimesStore((s) => s.load);
  const install = useRuntimesStore((s) => s.install);
  const cancel = useRuntimesStore((s) => s.cancel);
  const remove = useRuntimesStore((s) => s.remove);

  useEffect(() => {
    void load();
  }, [load]);

  const node = status?.node;
  const py = status?.python;
  const installs = status?.install;
  // 「任一步骤在跑」：轮询由 store 自己管（见 useRuntimesStore 的 pollTimer），
  // 这里只用来禁掉「删除」——删到一半的目录会让下一次安装看到半成品。
  const running = status?.running ?? false;
  // 平台不支持时一律禁掉（点了必然失败），而不是让按钮自己报错。
  const supported = status?.supported ?? false;
  const allReady = Boolean(node?.installed && py?.installed && py?.venv_installed);

  const confirmRemove = async () => {
    const ok = await askConfirm({
      title: t("删除托管运行时？", "Remove hosted runtimes?"),
      message: t(
        `会删掉托管的 Node.js 与 Python（约 ${humanSize((node?.size_bytes ?? 0) + (py?.size_bytes ?? 0))}）。\n\n` +
          "内置浏览器与内置 Office 会立刻不可用，模型也不能再生成 Office 文档，直到重新安装。",
        `This deletes the hosted Node.js and Python (~${humanSize((node?.size_bytes ?? 0) + (py?.size_bytes ?? 0))}).\n\n` +
          "The built-in browser and Office will stop working until you install them again.",
      ),
      confirmText: t("删除", "Remove"),
      danger: true,
    });
    if (ok) await remove();
  };

  const nodeOutdated = !node?.installed ? (node?.outdated_version ?? "") : "";
  const pyOutdated = !py?.installed ? (py?.outdated_version ?? "") : "";

  const row = (target: RuntimeTarget, installed: boolean, outdated = "") => ({
    job: installs?.[target],
    onInstall: () => void install(target),
    onCancel: () => void cancel(target),
    installLabel: installed ? t("重新安装", "Reinstall") : outdated ? t("更新", "Update") : t("安装", "Install"),
    // 三步互不影响：别的步骤在跑不该挡住这一行（它们是不同的下载物与目录）。
    disabled: !supported,
    cancelDisabled: busy,
  });

  return (
    <SettingsPage
      title={t("运行时", "Runtimes")}
      desc={t(
        "本应用自带的 Node.js 与 Python。内置浏览器、Office 引擎、以及模型生成 Office 文档都靠它们。三项各自安装、各自报错。",
        "Node.js and Python shipped with this app. The built-in browser, the Office engine, and document authoring all rely on them. Each of the three installs (and fails) on its own.",
      )}
    >
      {error && (
        <div className="mb-3 flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11.5px] text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {status && !status.supported && (
        <div className="mb-3 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11.5px] text-warn dark:border-amber-900/60 dark:bg-amber-950/30">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">
            {t(
              "当前平台没有预编译的运行时（目前只提供 Linux x64 / arm64 的构建）。",
              "No prebuilt runtimes for this platform (only Linux x64 / arm64 builds exist).",
            )}
          </span>
        </div>
      )}

      <Section title={t("已安装的运行时", "Installed runtimes")}>
        <div className="space-y-1.5">
          <RuntimeRow
            title="Node.js"
            version={node?.version ?? ""}
            installed={Boolean(node?.installed)}
            outdated={nodeOutdated}
            size={node?.size_bytes ?? 0}
            note={
              nodeOutdated
                ? t(`旧版本 ${nodeOutdated}`, `old ${nodeOutdated}`)
                : node?.version_actual && node.version_actual !== `v${node.version}`
                  ? t(`实测 ${node.version_actual}`, `actual ${node.version_actual}`)
                  : undefined
            }
            {...row("node", Boolean(node?.installed), nodeOutdated)}
          />
          <RuntimeRow
            title="Python"
            version={py ? `${py.py_version}（uv ${py.uv_version}）` : ""}
            installed={Boolean(py?.installed)}
            outdated={pyOutdated}
            size={py?.size_bytes ?? 0}
            note={pyOutdated ? t(`旧版本 ${pyOutdated}`, `old ${pyOutdated}`) : undefined}
            {...row("python", Boolean(py?.installed), pyOutdated)}
          />
          <RuntimeRow
            title={t("Python 库（dotx/xlsx/pptx）", "Python libs (docx/xlsx/pptx)")}
            version="python-docx · openpyxl · python-pptx"
            installed={Boolean(py?.venv_installed)}
            size={0}
            note={py?.venv_installed ? undefined : t("模型生成文档需要它", "needed to author documents")}
            {...row("libs", Boolean(py?.venv_installed))}
          />
        </div>

        {/* 库依赖解释器：venv 是建在托管 CPython 上的。没装解释器就点「安装」，
            必然在 uv venv 那一步报一句看不懂的错——先说清楚谁该先装。 */}
        {py && !py.installed && (
          <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-warn dark:border-amber-900/60 dark:bg-amber-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {t(
                "先装 Python 解释器，再装库：库装在它的 venv 里。",
                "Install Python first: the libraries live in a venv built on it.",
              )}
            </span>
          </div>
        )}

        {/* 三项都就绪时才给「删除」：缺着的时候这行不出现，也不再单独挂一个
            空的分区标题。 */}
        {allReady && (
          <div className="mt-3">
            <SettingRows>
              <SettingRow
                title={t("删除运行时", "Remove runtimes")}
                desc={t(
                  "删掉之后内置浏览器与内置 Office 都会不可用，需要重新安装。",
                  "Both the built-in browser and Office stop working until you install again.",
                )}
              >
                <Button size="sm" variant="ghost" disabled={busy || running} onClick={() => void confirmRemove()} icon={<IconTrash size={13} />}>
                  {t("删除", "Remove")}
                </Button>
              </SettingRow>
            </SettingRows>
          </div>
        )}
      </Section>
    </SettingsPage>
  );
}
