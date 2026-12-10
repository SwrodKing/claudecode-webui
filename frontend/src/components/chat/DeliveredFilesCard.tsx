// 本轮交付卡片：模型声明的成品文件（Office / 图片 / PDF / 导出包）。
//
// 参照 DSH 的交付卡（`dsh-client-ui-deliverables` 的 `PresentedFileCard`）：每份文件
// 一个**方卡**——图标 + 文件名 + 一句话说明，整卡可点。点开的落点与工具卡片里的路径
// **完全同一份**（`useFileOpener`）：工作区内 → 右侧栏预览；工作区外的图片 → 就地弹窗；
// 工作区外的其它 → 飞牛宿主。两三份时并排，窄屏一列。
//
// 与「已编辑 N 个文件」的分工（这是这张卡存在的理由）：
//   - 源码改动有增删行，进 `ChangedFilesCard`（`+N −N` + 逐行路径）；
//   - Office / 图片 / PDF **没有行数可报**，`+388` 那种数字对它们毫无意义。硬塞进
//     同一张卡会让「已编辑 6 个文件」里混着一半没有数字的行，所以拆成两张 ——
//     与 DSH 在 turn tail 上并列两个组件是同一个布局。
//
// 数据来自 `lib/deliveries`（纯函数）：卡片只管画，不做统计。
import { useState } from "react";
import { IconChevronDown, IconChevronUp } from "../common/Icons";
import { FileIcon } from "../common/FileIcon";
import { baseName } from "../../lib/filePath";
import type { DeliveredFile, TurnDeliveries } from "../../lib/deliveries";
import { previewKind } from "../../lib/workspace";
import { useT } from "../../lib/i18n";
import { useFileOpener } from "../tools/useFileOpener";

/** 折叠前显示几个（DSH 同值：超过四个就不再是「这次交付了什么」而是一份清单）。 */
const COLLAPSED_FILES = 4;

/** 一行里最多并排几个：面板默认宽度下两列最稳（DSH 用容器查询做同一件事）。 */
const COLUMNS = 2;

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
 * 一张方卡。
 *
 * 单独一个组件而不是在 `map` 里内联：`useFileOpener` 是 hook，调用次数必须与渲染
 * 次数稳定对应。它同时把「点开去哪」交给与工具卡片**同一份**实现，所以工作区外的
 * 交付物也点得开（图片就地弹窗、其余交飞牛宿主），而不是一个点了没反应的方块。
 */
function DeliveredFileCard({ file, cwd }: { file: DeliveredFile; cwd: string }) {
  const t = useT();
  const { clickable, activate, lightbox } = useFileOpener(file.path, cwd);
  const name = baseName(file.path);
  // 说明优先，没有就退成文件类型：DSH 的 `cardDescription` 同一个口径——
  // 空一行小字会让卡片看起来像少了一块。
  const sub = file.description !== "" ? file.description : kindLabel(file);
  const body = (
    <>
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
    </>
  );
  return (
    <li className="min-w-0">
      {clickable ? (
        <button
          type="button"
          onClick={activate}
          className="flex h-14 w-full items-center gap-2.5 rounded-lg border border-line bg-panel/50 px-2.5 text-left transition hover:bg-panel-strong/60"
          aria-label={t(`打开 ${file.display}`, `Open ${file.display}`)}
          title={file.path}
        >
          {body}
        </button>
      ) : (
        <div
          className="flex h-14 w-full items-center gap-2.5 rounded-lg border border-line bg-panel/50 px-2.5 text-left"
          title={file.path}
        >
          {body}
        </div>
      )}
      {lightbox}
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
    <div className="overflow-hidden rounded-xl border border-line bg-canvas" data-delivered-files>
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="chat-sub leading-5 font-medium text-ink">
          {t(`交付 ${deliveries.total} 个文件`, `${deliveries.total} files delivered`)}
        </span>
      </div>
      <ul
        className="grid gap-2 border-t border-line p-2.5"
        // 宽屏两列、窄屏一列。用内联 style 而不是 Tailwind 的 `sm:` 断点：断点看的是
        // **视口**宽度，而这张卡的可用宽度跟着右侧栏的拖动与对话区一起变（侧栏拉宽
        // 之后对话区可能只剩 420px，视口却还很宽）。
        style={{ gridTemplateColumns: `repeat(${Math.min(COLUMNS, rows.length)}, minmax(0, 1fr))` }}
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
