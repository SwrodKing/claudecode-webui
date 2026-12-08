// 本轮「交付了哪些文件」：从 `present_files` 工具调用里取。
//
// 为什么单独一份数据，而不是按扩展名从 Write/Edit 里挑：交付物的共同点是**没有增删行**
// （Office 文档、图片、PDF、导出包），而它们常常根本不是由文件工具产生的——用
// python-docx、pandoc、截图脚本做出来的东西在 Write/Edit 里一个都看不到。按扩展名
// 猜出来的「交付」还会把调试截图、中间产物一起算进去。
//
// 所以数据只有一条来源：模型自己声明的 **`mcp__ccweb__present_files`**（后端
// `ccweb mcp-ccweb` 子命令，见 `backend/cmd/ccweb/mcpccweb.go`）。
// 入参就是 `{files: [{path, description?}]}`，回放历史对话时同样读得到——不需要后端
// 另存一份「本轮交付」，也就不会出现「转录里有、卡片数据里没有」的第二真源。
//
// 口径与 `lib/turnChanges` 一致：只算**已返回且没报错**的调用（失败的那种什么都没交付）。
// 与 DSH 的 `present` 同一个思路（模型显式声明 + 服务端校验文件确实存在），差别是我们
// 把它挂在已有的 `ccweb` MCP 服务里、而不是单独一条服务；工作区外的路径也放行（交付物
// 落在 /tmp 或 Downloads 很正常），点开时按「在工作区内 → 右侧栏预览；否则 → 工具卡片
// 那一套（图片就地弹窗 / 其余交宿主文件管理器）」分流。
import { absolutePath, relativeToWorkspace } from "./filePath";
import type { Item, ToolItem } from "./model";

/**
 * 声明交付文件的工具名。
 *
 * 服务名固定是 `ccweb`（`internal/gateway/schedules_api.go` 的 `mcpCcwebServer`），
 * 工具名是 `present_files`。这条常量在两个地方被引用（这里与工具卡片注册表），
 * 改名时两边都要动。
 */
export const PRESENT_FILES_TOOL = "mcp__ccweb__present_files";

/** 本轮交付的一个文件。 */
export interface DeliveredFile {
  /** 工具入参给的原始路径（可能是相对路径）。 */
  path: string;
  /** 卡片上显示的写法：工作区内折成相对路径，工作区外保持绝对路径。 */
  display: string;
  /** 模型给的一句话说明（没有就是空串）。 */
  description: string;
}

/** 一张「本轮交付」卡片要的全部数据。 */
export interface TurnDeliveries {
  files: DeliveredFile[];
  total: number;
  /** 汇总时用的工作区根目录（卡片据此判断能不能在右侧栏打开）。 */
  cwd: string;
}

/** 一条调用里声明的文件（入参形状不对时返回空数组，不抛）。 */
export function presentedFilesOf(item: ToolItem): Array<{ path: string; description: string }> {
  const input = item.input;
  if (!input || typeof input !== "object") return [];
  const files = (input as Record<string, unknown>).files;
  if (!Array.isArray(files)) return [];
  const out: Array<{ path: string; description: string }> = [];
  for (const entry of files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const path = typeof rec.path === "string" ? rec.path.trim() : "";
    if (path === "") continue;
    const description = typeof rec.description === "string" ? rec.description.trim() : "";
    out.push({ path, description });
  }
  return out;
}

/** 这条条目是不是一次交付声明（按工具名判——入参形状由那条工具独占）。 */
export function isPresentFilesTool(item: Item): item is ToolItem {
  return item.kind === "tool" && item.name === PRESENT_FILES_TOOL;
}

/**
 * 汇总一轮里的交付声明。
 *
 * @param items - **一轮**的条目切片（`MessageList` 按轮切好再传）。
 * @param cwd - 会话工作区根目录：折相对路径、判断能不能在右栏打开都用它。
 * @returns 没有交付声明时返回 null（调用方据此整张卡不渲染）。
 */
export function turnDeliveries(items: Item[], cwd: string): TurnDeliveries | null {
  const byPath = new Map<string, DeliveredFile>();
  for (const item of items) {
    if (!isPresentFilesTool(item)) continue;
    // 还没返回或失败：这次声明没落地（后端会拒掉不存在的路径），不算交付。
    if (item.result === undefined || item.isError === true) continue;
    for (const file of presentedFilesOf(item)) {
      // 归并键用绝对路径：同一轮里声明两次同一份文件（或一次绝对、一次相对）只留一行。
      const key = absolutePath(file.path, cwd) || file.path;
      const prev = byPath.get(key);
      if (prev) {
        // 说明取最后一条非空的：模型后来补的描述更完整。
        if (file.description !== "") prev.description = file.description;
        continue;
      }
      byPath.set(key, {
        path: file.path,
        display: relativeToWorkspace(file.path, cwd),
        description: file.description,
      });
    }
  }
  if (byPath.size === 0) return null;
  return { files: [...byPath.values()], total: byPath.size, cwd };
}
