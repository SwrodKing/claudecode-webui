// 未注册专属卡片的工具该用哪枚图标。
//
// 兜底卡片（`GenericCard`）与紧凑行（`ToolCardHost` 的 dense 分支）都用它：MCP 工具
// 不注册完整卡片（兜底卡片已经够用），但它们**不是「未知的工具」**——本项目自己的
// 那几个服务（联网 / 内置浏览器 / 自动化任务）语义明确，全给扳手图标的话，一屏里
// 「调用工具 web_search」「调用工具 browser_click」「调用工具 schedule_create」长得
// 一模一样，靠读文字才能分清。
//
// **只按短名收「语义明确」的那三组**，与 `lib/tools.MCP_TOOL_LABELS` 同一份名单
// （那边管中文标题，这边管图标）。第三方 MCP 服务的 `web_search` 也一视同仁：名字与
// 行为对得上。**不收的一律回扳手**——不知道是什么就画个通用图标，比画错强。
import type { ReactNode } from "react";
import { IconChecklist, IconClock, IconGlobe, IconHistory, IconImage, IconMonitor, IconSearch, IconTerminal, IconTimeline } from "../common/Icons";
import { mcpShortName } from "../../lib/tools";
import type { ToolIconProps } from "./types";

/** 图标组件的形状（`Icons.tsx` 里的图标都满足 `ToolIconProps`）。 */
type Icon = (props: ToolIconProps) => ReactNode;

/**
 * 短名 → 图标。
 *
 * - 联网（`ccweb-web`）：地球。与过程组 `webSearch` / `webFetch` 那一格同一枚。
 * - 内置浏览器（`ccweb-browser`）：显示器。它是真的开了一个浏览器在跑页面。
 * - 自动化任务（`ccweb` 的 `schedule_*`）：时钟。定时任务的核心是「什么时候跑」。
 */
const MCP_TOOL_ICONS: Record<string, Icon> = {
  web_search: IconGlobe,
  web_fetch: IconGlobe,
  browser_open: IconMonitor,
  browser_close: IconMonitor,
  browser_click: IconMonitor,
  browser_type: IconMonitor,
  browser_press: IconMonitor,
  browser_screenshot: IconMonitor,
  browser_snapshot: IconMonitor,
  browser_text: IconMonitor,
  browser_eval: IconMonitor,
  browser_status: IconMonitor,
  schedule_list: IconClock,
  schedule_create: IconClock,
  schedule_edit: IconClock,
  session_search: IconSearch,
  session_read: IconHistory,
  todo_write: IconChecklist,
  generate_image: IconImage,
  edit_image: IconImage,
  timeline_tree: IconTimeline,
  timeline_tasks: IconTimeline,
  timeline_pull: IconTimeline,
  timeline_read: IconTimeline,
  timeline_reply: IconTimeline,
  terminal_open: IconTerminal,
  terminal_send: IconTerminal,
  terminal_read: IconTerminal,
  terminal_list: IconTerminal,
  terminal_close: IconTerminal,
};

/** 这个工具该用的图标；没有专属的一枚时返回 `undefined`（调用方回落扳手）。 */
export function mcpToolIcon(name: string): Icon | undefined {
  if (!name.startsWith("mcp__")) return undefined;
  return MCP_TOOL_ICONS[mcpShortName(name)];
}
