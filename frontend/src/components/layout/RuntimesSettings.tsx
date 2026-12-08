// 「设置 → 运行时」：托管 Node.js 与 Python 的下载、版本与状态。
//
// 为什么单独一页而不是塞进「部署」：部署页管的是 **claude 自己**（二进制从 npm
// 平台包按版本下）。这里管的是**本应用的依赖**——内置浏览器（playwright）、
// Office 引擎（npm 装的 libreoffice-kit）、以及模型生成文档用的 Python 库。
// 两者的版本、镜像、升级节奏都不一样，混在一页会让人以为「装 claude 顺带把这些
// 也装了」。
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

/** 字节数 → 人读的量级。 */
function humanSize(bytes: number): string {
  if (bytes <= 0) return "—";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** 一行「名字 / 版本 / 状态 / 路径」的小卡。 */
function RuntimeRow({
  title,
  version,
  installed,
  detail,
  size,
  note,
}: {
  title: string;
  version: string;
  installed: boolean;
  detail: string;
  size: number;
  note?: string;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
      <span className="text-[12px] font-medium text-ink">{title}</span>
      <span className="font-mono text-[11px] text-muted">{version}</span>
      <span className="ml-auto flex items-center gap-1 text-[11px]">
        {installed ? (
          <>
            <IconCheck size={12} className="text-brand" />
            <span className="text-muted">{t("已安装", "Installed")}</span>
          </>
        ) : (
          <span className="text-faint">{t("未安装", "Not installed")}</span>
        )}
      </span>
      <div className="w-full break-words font-mono text-[10px] text-faint">
        {detail}
        {installed && size > 0 ? ` · ${humanSize(size)}` : ""}
        {note ? ` · ${note}` : ""}
      </div>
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

  const running = status?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void load(), 1500);
    return () => window.clearInterval(timer);
  }, [running, load]);

  const node = status?.node;
  const py = status?.python;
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

  return (
    <SettingsPage
      title={t("运行时", "Runtimes")}
      desc={t(
        "本应用自带的 Node.js 与 Python。内置浏览器、Office 引擎、以及模型生成 Office 文档都靠它们。",
        "Node.js and Python shipped with this app. The built-in browser, the Office engine, and document authoring all rely on them.",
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
            detail={node?.path ?? ""}
            size={node?.size_bytes ?? 0}
            note={node?.version_actual && node.version_actual !== `v${node.version}` ? t(`实测 ${node.version_actual}`, `actual ${node.version_actual}`) : undefined}
          />
          <RuntimeRow
            title="Python"
            version={py ? `${py.py_version}（uv ${py.uv_version}）` : ""}
            installed={Boolean(py?.installed)}
            detail={py?.path ?? ""}
            size={py?.size_bytes ?? 0}
          />
          <RuntimeRow
            title={t("Python 库（dotx/xlsx/pptx）", "Python libs (docx/xlsx/pptx)")}
            version="python-docx · openpyxl · python-pptx"
            installed={Boolean(py?.venv_installed)}
            detail={py?.venv ?? ""}
            size={0}
            note={py?.venv_installed ? undefined : t("模型生成文档需要它", "needed to author documents")}
          />
        </div>

        {running && (
          <div className="mt-2">
            <div className="h-1 w-full overflow-hidden rounded-full bg-panel-strong">
              <div className="h-full animate-pulse rounded-full bg-brand" style={{ width: "35%" }} />
            </div>
            <div className="mt-1 text-[10.5px] text-muted">{status?.note}</div>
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
      </Section>

      <Section
        title={t("安装与更新", "Install & update")}
        actions={
          !running ? (
            <Button
              size="sm"
              variant={allReady ? "ghost" : "primary"}
              disabled={busy || !status?.supported}
              onClick={() => void install()}
              icon={<IconDownload size={13} />}
            >
              {allReady ? t("重新安装", "Reinstall") : t("安装运行时", "Install runtimes")}
            </Button>
          ) : undefined
        }
      >
        <SettingRows>
          {allReady && (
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
          )}
        </SettingRows>
      </Section>    </SettingsPage>
  );
}
