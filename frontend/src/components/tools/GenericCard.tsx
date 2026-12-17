// 兜底工具卡片：任何没有专属卡片的工具都落到这里，保证版本升级后不会渲染成空白。
//
// 以前正文是「参数 / 结果」两个折叠块，参数整份 `JSON.stringify` 进 `<CodeBlock>`。
// 那对一眼看得出形状的东西（`{file_path}` / `{command}`）等于把可点的路径与命令区
// 又塞回花括号里——正是审批卡改动前的那套毛病（`lib/toolInput` 文件头）。
// 现在正文直接走审批卡那套**按入参形状**的渲染（`describeToolInput` + `InputBody`）：
//   - `file_path` / `path` → 可点的文件行（带体积与增删行）；
//   - `command` → 命令区（shell 着色 + 复制按钮）；
//   - `old_string`/`new_string`/`content` → 行级 diff；
//   - 其余按值形状摊：布尔/数字/短串 → 一行、长文本 → 代码块、标量数组 → 胶囊、
//     嵌套结构 → JSON（**唯一还摊 JSON 的一档**，且一定是为了不丢信息）；
//   - 认不出的字段一个都不丢（CLI 漂移的新参数照样列出来）。
//
// **`keepDescription` 为 true**：审批卡里 `description` 在标题下已经显示过、正文再写
// 就是重复（`Skill` 那更是整段技能说明）；兜底卡片没有那个副标题，`description` 是
// 入参的一部分（MCP 工具、CLI 新工具常把它当一句话说明带回来），吞掉就是丢字段。
//
// 结果仍是一块：短结果包框、长结果进折叠块（`ToolResultBlock`，与 MCP 卡片共用）。
import { useMemo } from "react";
import { IconWrench } from "../common/Icons";
import type { ToolItem } from "../../lib/model";
import { useLocale, useT } from "../../lib/i18n";
import { findingsFromResultText } from "../../lib/cliTools";
import { describeToolInput } from "../../lib/toolInput";
import { toolCallTitle } from "../../lib/tools";
import { Collapsible } from "../common/Collapsible";
import { InputBody } from "../permission/InputBody";
import { mcpToolIcon } from "./toolIcon";
import { ToolImages } from "./ToolImages";
import { ToolResultBlock } from "./McpBody";
import { ToolShell } from "./ToolShell";
import { AgentActivity } from "./AgentCard";
import { FindingsList } from "./FindingsList";

/** 兜底卡片的正文：入参按形状摊 + 结果块 + 图片。 */
export function GenericBody({ item }: { item: ToolItem }) {
  const t = useT();
  const locale = useLocale();
  const parts = useMemo(
    () => describeToolInput(item.input, t, locale, { keepDescription: true }),
    [item.input, t, locale],
  );
  // 审查类技能（context: fork）的结果是 JSON findings 数组：摊成代码块等于让手机
  // 横向滚几十行 JSON；认出这一形状就按卡片渲染（与子代理面板里的 final report 同款）。
  const findings = useMemo(
    () => (item.name === "Skill" ? findingsFromResultText(item.result) : undefined),
    [item.name, item.result],
  );
  return (
    <div className="space-y-2 px-3 py-2.5">
      {parts.length > 0 && <InputBody parts={parts} tone="neutral" className="space-y-2" />}
      {findings && findings.findings.length > 0 ? (
        <Collapsible
          title={item.isError ? t("失败原因", "Error") : t("结果", "Result")}
          summary={t(`${findings.findings.length} 条发现`, `${findings.findings.length} findings`)}
        >
          {/* 展开后 10 条卡片能把整页撑得很长：限高 + 内部滚动（滚动槽用
              `-mr-3 pr-3` 贴到 Collapsible 的右边框，见 styles.md 的长输出规则）。 */}
          <div className="-mr-3 thin-scroll max-h-80 overflow-y-auto overflow-x-hidden pr-3">
            <FindingsList findings={findings.findings} />
          </div>
        </Collapsible>
      ) : (
        item.result !== undefined && <ToolResultBlock item={item} text={item.result} />
      )}
      <ToolImages item={item} />
    </div>
  );
}

/**
 * 兜底卡片。
 *
 * 标题走 `toolCallTitle`：有中文名的工具（`Read` / `Grep` / `LS` …）就算没有自己的卡片，
 * 也不该在中文界面上露出英文原名；未收录的工具回落原名，并加上「调用工具」前缀——
 * 一张只有 `SomeFutureTool` 的卡片看不出这是模型在调工具。
 *
 * 图标走 `mcpToolIcon`：本项目自己的那三组 MCP 服务（联网 / 浏览器 / 自动化）各有
 * 一枚专属图标，没收录的才回扳手（见那个文件头）。
 */
export function GenericCard({ item }: { item: ToolItem }) {
  const t = useT();
  const Icon = mcpToolIcon(item.name) ?? IconWrench;
  return (
    <ToolShell
      item={item}
      icon={<Icon size={14} />}
      title={toolCallTitle(item.name, t)}
      // MCP 调用只显示工具名（`web_fetch`），完整名字留在这里悬停可查。
      titleHint={item.name.startsWith("mcp__") ? item.name : undefined}
    >
      {/* 挂着子代理的兜底卡（典型是 context: fork 的 Skill 调用）：也要有用量、
          「查看对话」与停止入口，不能只在 `AgentCard` 里才有。 */}
      {item.subagent && <AgentActivity item={item} />}
      <GenericBody item={item} />
    </ToolShell>
  );
}
