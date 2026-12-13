import type { ComponentType } from "react";
import type { ToolItem } from "../../lib/model";
import type { ToolStatus } from "./ToolShell";

/** 图标组件的最小契约（Icons.tsx 里的图标都满足）。 */
export interface ToolIconProps {
  size?: number;
  className?: string;
}

/**
 * 工具渲染注册项。
 *
 * `Card` 是「详细」模式的完整卡片，`Body` 是它展开后的正文（外壳由 ToolShell 提供）。
 * 两者共用同一份正文实现，避免紧凑行展开后出现第二个标题。
 */
export interface ToolRegistration {
  icon: ComponentType<ToolIconProps>;
  /**
   * 覆盖外壳默认的「运行中 / 完成 / 失败」措辞（紧凑模式用，详细模式的卡片自己传）。
   * 例：ExitPlanMode 的「等待批准 / 已通过 / 未通过」——它不是跑命令，没有「完成」这回事。
   */
  status?: (item: ToolItem, t: (zh: string, en?: string) => string) => ToolStatus;
  /** 显示名；Agent 取任务描述，所以带 item。 */
  title: (item: ToolItem, t: (zh: string, en?: string) => string) => string;
  /**
   * 紧凑行标题右边那串摘要。
   *
   * 默认走 `lib/tools.toolSummary`（按内置工具名挑字段）。**但 MCP 调用在
   * `ToolCardHost` 里被硬写成空串**（整串 `{"query":"…"}` 把行占满还读不出结论）。
   * 这条允许注册过的 MCP 工具自己给一句会说话的摘要——内置浏览器就是这种：
   * 「点击元素 e3」比只写「点击元素」有用得多，而它的入参形状是本项目自己定的、
   * 不存在第三方服务「同名不同义」的风险。没有登记的 MCP 工具照旧留空。
   */
  summary?: (item: ToolItem) => string;
  /**
   * 紧凑行里该折成「可点的路径行」的那个文件（`ToolFileRow`：相对路径 + 体积 + 点开）。
   *
   * 内置工具原本靠 `ToolCardHost` 里那张 `FILE_ROW_TOOLS` 名单（Read / Edit / Write…），
   * 而 MCP 工具不在名单里也**不该进那份名单**——那是「CLI 哪个工具读写文件」的清单。
   * 也有工具的目标是文件却不是文件工具：`browser_screenshot` 存的那张图、
   * `browser_open` 打开的工作区本地文件。它们需要的正是同一件事（把路径摆在行上、
   * 能点开），所以由注册项自己交出来，交不出就返回空串。
   */
  filePath?: (item: ToolItem) => string;
  Card: ComponentType<{ item: ToolItem }>;
  Body: ComponentType<{ item: ToolItem }>;
}
