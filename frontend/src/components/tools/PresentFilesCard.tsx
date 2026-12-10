// `mcp__ccweb__present_files` 的卡片：这一轮声明了哪些交付文件。
//
// 为什么要有专属卡片：兜底卡片（`GenericCard`）会把 `{files: [{path, description}]}`
// 摊成一块 JSON，而这条工具在过程里出现的唯一意义就是「这里交付了什么」——一串带转义
// 的路径读不出东西。轮末另有一张汇总卡（`DeliveredFilesCard`），两者不重复：这张在
// 过程里、只列这一次调用；那张在轮末、把整轮合并去重。
//
// 状态不复用「完成」：它没有「运行」这回事（只是登记一次声明），文案用「已声明」。
import type { ToolItem } from "../../lib/model";
import { presentedFilesOf } from "../../lib/deliveries";
import { baseName } from "../../lib/filePath";
import { useT } from "../../lib/i18n";
import { FileIcon } from "../common/FileIcon";
import { IconDownload } from "../common/Icons";
import { ToolFileRow } from "./ToolFileRow";
import { ToolShell, type ToolStatus } from "./ToolShell";

export function presentStatusOf(item: ToolItem, t: (zh: string, en?: string) => string): ToolStatus {
  if (item.result === undefined) {
    return { label: t("声明中…", "Declaring…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("声明失败", "Not declared"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  return { label: t("已声明", "Declared"), className: "bg-panel-strong text-muted", tone: "ok" };
}

/** 标题：单文件写文件名（与改动卡同一条口径），多文件写个数。 */
export function presentTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  const files = presentedFilesOf(item);
  if (files.length === 1) return t(`交付 ${baseName(files[0]!.path)}`, `Delivered ${baseName(files[0]!.path)}`);
  if (files.length > 1) return t(`交付 ${files.length} 个文件`, `Delivered ${files.length} files`);
  return t("交付文件", "Delivered files");
}

/** 正文：逐文件一行（路径可点、说明跟在后面）。 */
export function PresentFilesBody({ item }: { item: ToolItem }) {
  const t = useT();
  const files = presentedFilesOf(item);

  if (files.length === 0) {
    return (
      <p className="px-3 py-2.5 chat-secondary text-muted">
        {t("这次调用没有可读的文件清单。", "This call has no readable file list.")}
      </p>
    );
  }
  return (
    <ul className="divide-y divide-line/60">
      {files.map((file) => (
        <li key={file.path} className="flex min-w-0 items-center gap-2 px-3 py-2">
          <FileIcon name={baseName(file.path)} size={14} />
          <ToolFileRow path={file.path} settled={item.doneAt !== undefined} />
          {file.description !== "" && (
            <span className="min-w-0 flex-1 truncate chat-caption text-faint" title={file.description}>
              {file.description}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function PresentFilesCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell item={item} icon={<IconDownload size={14} />} title={presentTitle(item, t)} status={presentStatusOf(item, t)}>
      <PresentFilesBody item={item} />
    </ToolShell>
  );
}
