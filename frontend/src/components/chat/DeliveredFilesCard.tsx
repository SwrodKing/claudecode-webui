// 本轮交付卡片：模型声明的成品文件（Office / 图片 / PDF / 导出包）。
//
// 参照 DSH 的交付卡（`dsh-client-ui-deliverables` 的 `PresentedFileCard`）：每份文件
// 一个**方卡**——图标 + 文件名 + 一句话说明。宽容器里两列并排；**移动端（窄容器）
// 一行一个**（容器查询驱动，不是视口断点）。
//
// **整卡不可点，右侧摆两颗纯图标按钮**：预览（`IconEye`）与下载（`IconDownload`），
// 与文件名同一行、不折到下面。
// 只给图标不给文字：窄屏一行一个卡片时文件信息要留出宽度，带文字的按钮会把它挤没
// （曾经摆过「在右侧栏预览 / 下载」两行文字按钮，手机上只能竖排、把卡片撑高一倍）；
// 图标语义靠 `aria-label` 与 `title` 说清楚。预览一律落成右侧栏文件标签（`useFileOpener`
// 的 `openInSidebar`，与工具卡片里的路径同一份实现：工作区内 → 相对路径；工作区外 →
// 绝对路径 + `host`），下载的工作区内外分流在 `lib/download` 的 `downloadUrlFor`，
// 飞牛 App 里走 APP 的「下载到本地」（见 `downloadFromUrl` 的注释）。
//
// 与「已编辑 N 个文件」的分工（这是这张卡存在的理由）：
//   - 源码改动有增删行，进 `ChangedFilesCard`（`+N −N` + 逐行路径）；
//   - Office / 图片 / PDF **没有行数可报**，`+388` 那种数字对它们毫无意义。硬塞进
//     同一张卡会让「已编辑 6 个文件」里混着一半没有数字的行，所以拆成两张 ——
//     与 DSH 在 turn tail 上并列两个组件是同一个布局。
//
// 数据来自 `lib/deliveries`（纯函数）：卡片只管画，不做统计。
import { useState, type ReactNode } from "react";
import { IconChevronDown, IconChevronUp, IconDownload, IconEye } from "../common/Icons";
import { FileIcon } from "../common/FileIcon";
import { baseName } from "../../lib/filePath";
import { downloadFromUrl, downloadUrlFor } from "../../lib/download";
import type { DeliveredFile, TurnDeliveries } from "../../lib/deliveries";
import { previewKind } from "../../lib/workspace";
import { useT } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import { useFileOpener } from "../tools/useFileOpener";

/** 折叠前显示几个（DSH 同值：超过四个就不再是「这次交付了什么」而是一份清单）。 */
const COLLAPSED_FILES = 4;

/**
 * 说明缺失时的那行小字：给**大写扩展名**（XLSX / PNG / PDF）。
 *
 * 不写「图片」「文档」这类分类词：同一次交付里常常有好几个同类文件，分类词读起来
 * 一模一样，扩展名才是用户区分它们的依据（也是他拿去用的依据）。没有扩展名时才退回
 * `previewKind` 的分类——那时确实没有更多信息可给。
 */
function kindLabel(file: DeliveredFile): string {
  const name = baseName(file.path);
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return ext !== "" ? ext.toUpperCase() : previewKind(name);
}

/**
 * 一颗纯图标按钮（预览 / 下载）。
 *
 * 只给图标：一格卡片在手机上一百多像素宽，带文字的两颗按钮放不下（曾经摆过
 * 「在右侧栏预览 / 下载」，手机上只能竖排两行、把卡片撑高一倍）。语义交给
 * `aria-label` 与 `title`；触屏上命中区跟着放大到 44px（`pointer-coarse:size-11`，
 * 与全站其余图标按钮同一条规则）。
 */
function IconAction({
  label,
  icon,
  onClick,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted transition hover:bg-panel-strong hover:text-ink pointer-coarse:size-11"
    >
      {icon}
    </button>
  );
}

/**
 * 一张方卡。
 *
 * 单独一个组件而不是在 `map` 里内联：`useFileOpener` 是 hook，调用次数必须与渲染
 * 次数稳定对应。它同时把「预览去哪」交给与工具卡片**同一份**实现，所以工作区外的
 * 交付物也预览得了（host 文件标签，走 `/api/fs/host-*`），而不是一个点了没反应的方块。
 *
 * **卡片本身不是按钮**：动作只有两颗图标按钮（预览 / 下载），各自有确定的落点与字面含义。
 */
function DeliveredFileCard({ file, cwd }: { file: DeliveredFile; cwd: string }) {
  const t = useT();
  const showToast = useAppStore((s) => s.showToast);
  const { openInSidebar } = useFileOpener(file.path, cwd);
  const name = baseName(file.path);
  const downloadUrl = downloadUrlFor(file.path, cwd);
  // 说明优先，没有就退成文件类型：DSH 的 `cardDescription` 同一个口径——
  // 空一行小字会让卡片看起来像少了一块。
  const sub = file.description !== "" ? file.description : kindLabel(file);

  const download = () => {
    void downloadFromUrl(downloadUrl, name).catch((reason: unknown) => {
      showToast(
        t(
          `下载失败：${reason instanceof Error ? reason.message : String(reason)}`,
          `Download failed: ${reason instanceof Error ? reason.message : String(reason)}`,
        ),
      );
    });
  };

  return (
    <li className="min-w-0">
      {/* 两颗图标按钮**始终在卡片右侧**（与文件名同一行），不折到下一行：窄容器里
          一行一个卡片，整行都是这一份文件，横向空间足够放下「图标 + 名字 + 两颗按钮」。
          `h-full`：两列里同一行可能只有一格有说明，边框要跟着最高的那格对齐，否则
          同一行高低不一、下一条分隔线像是断的。 */}
      <div className="flex h-full items-center gap-2 rounded-lg border border-line bg-panel/50 px-2.5 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5" title={file.path}>
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-panel">
            <FileIcon name={name} size={16} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate chat-secondary leading-4 font-medium text-ink" title={file.path}>
              {name}
            </span>
            <span className="truncate chat-caption leading-4 text-faint" title={file.description || file.display}>
              {sub}
            </span>
          </span>
        </div>
        {(openInSidebar !== null || downloadUrl !== "") && (
          <div className="flex shrink-0 items-center gap-0.5">
            {openInSidebar !== null && (
              <IconAction
                label={t(`在右侧栏预览 ${file.display}`, `Preview ${file.display} in the sidebar`)}
                icon={<IconEye size={15} className="pointer-coarse:h-4 pointer-coarse:w-4" />}
                onClick={openInSidebar}
              />
            )}
            {downloadUrl !== "" && (
              <IconAction
                label={t(`下载 ${file.display}`, `Download ${file.display}`)}
                icon={<IconDownload size={15} className="pointer-coarse:h-4 pointer-coarse:w-4" />}
                onClick={download}
              />
            )}
          </div>
        )}
      </div>
    </li>
  );
}

/**
 * @param deliveries - `lib/deliveries` 的汇总结果；调用方保证非空。
 */
export function DeliveredFilesCard({ deliveries }: { deliveries: TurnDeliveries }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);

  const foldable = deliveries.files.length > COLLAPSED_FILES;
  const rows = foldable && !expanded ? deliveries.files.slice(0, COLLAPSED_FILES) : deliveries.files;

  return (
    <div className="@container overflow-hidden rounded-xl border border-line bg-canvas" data-delivered-files>
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="chat-sub leading-5 font-medium text-ink">
          {t(`交付 ${deliveries.total} 个文件`, `${deliveries.total} files delivered`)}
        </span>
      </div>
      <ul
        // 宽容器两列、**移动端（窄容器）一行一个**。用容器查询而不是 `sm:`/`md:` 断点：
        // 卡片宽度跟着右侧栏的拖动与对话区一起变（侧栏拉宽之后对话区可能只剩 420px，
        // 视口却还很宽）。只有一份文件时不分列——它自己占满整行。
        className={`grid grid-cols-1 gap-2 border-t border-line p-2.5 ${rows.length > 1 ? "@min-[30rem]:grid-cols-2" : ""}`}
      >
        {rows.map((file) => (
          <DeliveredFileCard key={file.path} file={file} cwd={deliveries.cwd} />
        ))}
      </ul>
      {foldable && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-h-11 w-full items-center gap-1 border-t border-line px-3.5 py-2 text-left chat-secondary text-muted transition hover:bg-panel-strong/60 md:min-h-0"
        >
          <span>
            {expanded ? t("收起", "Collapse") : t(`全部 ${deliveries.total} 个文件`, `All ${deliveries.total} files`)}
          </span>
          {expanded ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
        </button>
      )}
    </div>
  );
}
