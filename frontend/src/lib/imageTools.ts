// 内置生图（`mcp__ccweb-image__*`）卡片的数据解析。
//
// 入参是我们自己定的 schema（prompt / size / output_path / image_path / mask_path），
// 结果文案由 `backend/cmd/ccweb/mcpimage.go` 写死：
//
//	已生成图片并保存到：<路径>（模型：<模型>，尺寸 <尺寸>）。
//	已编辑图片并保存到：<路径>（模型：<模型>）。
//
// 解析只为了把路径变成可点的 `ToolFileRow`、把提示词/尺寸摆成中文标签；认不出时
// 卡片退回显示结果原文，不猜。
import type { ToolItem } from "./model";
import { clipText, toolFields, toolText, unknownInputJson } from "./toolArgs";

/** 内置生图 MCP 服务前缀（后端 `gateway.ImageMCPServer` = `ccweb-image`）。 */
export const IMAGE_TOOL_PREFIX = "mcp__ccweb-image__";

/** 两个工具的全名（与后端 `mcpimage.go` 的常量一一对应）。 */
export const IMAGE_TOOLS = {
  generate: "mcp__ccweb-image__generate_image",
  edit: "mcp__ccweb-image__edit_image",
} as const;

export const IMAGE_INPUT_KEYS: Record<string, readonly string[]> = {
  [IMAGE_TOOLS.generate]: ["prompt", "size", "output_path"],
  [IMAGE_TOOLS.edit]: ["prompt", "image_path", "mask_path", "size", "output_path"],
};

export function imagePromptOf(item: ToolItem): string {
  return toolText(toolFields(item).prompt);
}

export function imageSizeOf(item: ToolItem): string {
  return toolText(toolFields(item).size);
}

/** 改图的原图路径（`edit_image` 的 `image_path`）。 */
export function imageInputPathOf(item: ToolItem): string {
  return toolText(toolFields(item).image_path);
}

/** 改图的蒙版路径（`edit_image` 的 `mask_path`）。 */
export function imageMaskPathOf(item: ToolItem): string {
  return toolText(toolFields(item).mask_path);
}

/** 步骤行上的一行摘要：提示词首行，截短一点免得把标题行占满。 */
export function imageSummary(item: ToolItem): string {
  const p = imagePromptOf(item);
  if (p === "") return "";
  const line = p.split("\n")[0] ?? "";
  return clipText(line.trim(), 40);
}

export function imageUnknownOf(item: ToolItem): string {
  return unknownInputJson(item, IMAGE_INPUT_KEYS[item.name] ?? []);
}

export interface ImageResultInfo {
  path: string;
  model: string;
  size: string;
}

/** 从结果文本里读出保存路径 / 模型 / 尺寸；认不出返回 null。 */
export function parseImageResult(result: string | undefined): ImageResultInfo | null {
  if (!result) return null;
  const m = /已(?:生成|编辑)图片并保存到：(.+?)（模型：([^，）]+)(?:，尺寸 ([^）]+))?）/.exec(result);
  if (!m) return null;
  return { path: (m[1] ?? "").trim(), model: (m[2] ?? "").trim(), size: (m[3] ?? "").trim() };
}
