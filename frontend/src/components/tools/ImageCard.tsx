// 内置生图（`mcp__ccweb-image__generate_image` / `edit_image`）的卡片。
//
// 为什么要有专属卡片：兜底卡片会把 `prompt` 标成「任务说明」（那是审批卡的通用叫法）、
// 把 `size` 直接写成 `size 1024x1024`，结果里还夹着 `[图片 image/jpeg]` / `[Image: source: …]`
// 这类机械占位。这里用生图自己的中文说法：标题「生成图片 / 编辑图片」、正文
// 「提示词 / 原图 / 蒙版 / 尺寸 / 保存到」。
import type { ToolItem } from "../../lib/model";
import { useT } from "../../lib/i18n";
import { toolLabel } from "../../lib/tools";
import {
  IMAGE_TOOLS,
  imageInputPathOf,
  imageMaskPathOf,
  imagePromptOf,
  imageSizeOf,
  imageSummary,
  imageUnknownOf,
  parseImageResult,
} from "../../lib/imageTools";
import { IconImage } from "../common/Icons";
import { ToolFileRow } from "./ToolFileRow";
import { ToolImages } from "./ToolImages";
import { PANEL_BOX, ToolResultBlock, ToolUnknownBlock } from "./McpBody";
import { ToolShell, type ToolStatus } from "./ToolShell";

export function imageTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  return toolLabel(item.name, t);
}

export function imageStatus(item: ToolItem, t: (zh: string, en?: string) => string): ToolStatus {
  if (item.result === undefined) {
    return {
      label: item.name === IMAGE_TOOLS.edit ? t("正在编辑图片…", "Editing image…") : t("正在生成图片…", "Generating image…"),
      className: "bg-brand-soft text-brand",
      tone: "run",
    };
  }
  if (item.isError) {
    return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  return { label: t("完成", "Done"), className: "bg-panel-strong text-muted", tone: "ok" };
}

/** 正文：提示词 → 原图/蒙版/尺寸 → 生成的图 → 保存位置 → 其它参数兜底。 */
export function ImageBody({ item }: { item: ToolItem }) {
  const t = useT();
  const prompt = imagePromptOf(item);
  const size = imageSizeOf(item);
  const inputPath = imageInputPathOf(item);
  const maskPath = imageMaskPathOf(item);
  const parsed = parseImageResult(item.result);
  const images = item.images ?? [];

  return (
    <div className="space-y-2 px-3 py-2.5">
      {prompt !== "" && (
        <div className="space-y-1">
          <div className="chat-caption text-faint">{t("提示词", "Prompt")}</div>
          <div className={`${PANEL_BOX} whitespace-pre-wrap px-3 py-2 chat-reading leading-relaxed text-ink-2`}>
            {prompt}
          </div>
        </div>
      )}

      {(inputPath !== "" || maskPath !== "" || size !== "") && (
        <div className={`${PANEL_BOX} space-y-1.5 px-3 py-2`}>
          {inputPath !== "" && (
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 chat-caption text-faint">{t("原图", "Source")}</span>
              <ToolFileRow path={inputPath} settled={item.doneAt !== undefined} />
            </div>
          )}
          {maskPath !== "" && (
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 chat-caption text-faint">{t("蒙版", "Mask")}</span>
              <ToolFileRow path={maskPath} settled={item.doneAt !== undefined} />
            </div>
          )}
          {size !== "" && (
            <div className="chat-caption text-faint">
              {t("尺寸", "Size")} <span className="font-mono text-muted">{size}</span>
            </div>
          )}
        </div>
      )}

      {item.result === undefined && <ToolResultBlock item={item} text="" />}

      {images.length > 0 && (
        <div className={`${PANEL_BOX} px-3 py-2`}>
          <ToolImages item={item} />
        </div>
      )}

      {parsed ? (
        <div className={`${PANEL_BOX} flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2`}>
          <span className="shrink-0 chat-caption text-faint">{t("保存到", "Saved to")}</span>
          <ToolFileRow path={parsed.path} settled={item.doneAt !== undefined} />
          {(parsed.model !== "" || parsed.size !== "") && (
            <span className="chat-caption text-faint">
              {[
                parsed.model !== "" ? `${t("模型", "Model")} ${parsed.model}` : "",
                parsed.size !== "" ? `${t("尺寸", "Size")} ${parsed.size}` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
        </div>
      ) : (
        item.result !== undefined && <ToolResultBlock item={item} text={item.result} />
      )}

      <ToolUnknownBlock json={imageUnknownOf(item)} />
    </div>
  );
}

export function ImageCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconImage size={14} />}
      title={imageTitle(item, t)}
      subtitle={imageSummary(item)}
      status={imageStatus(item, t)}
      titleHint={item.name}
    >
      <ImageBody item={item} />
    </ToolShell>
  );
}
