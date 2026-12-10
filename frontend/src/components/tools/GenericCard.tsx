import { Collapsible } from "../common/Collapsible";
import { CodeBlock } from "../common/CodeBlock";
import { IconWrench } from "../common/Icons";
import type { ToolItem } from "../../lib/model";
import { useT } from "../../lib/i18n";
import { toolCallTitle } from "../../lib/tools";
import { mcpToolIcon } from "./toolIcon";
import { ToolImages } from "./ToolImages";
import { ToolShell } from "./ToolShell";

/** 兜底卡片的正文：参数与结果各一个折叠块。任何未注册的工具都能显示。 */
export function GenericBody({ item }: { item: ToolItem }) {
  const t = useT();
  const inputText = safePretty(item.input);
  return (
    <div className="space-y-2 px-3 py-2.5">
      <Collapsible title={t("参数", "Input")} summary={preview(inputText)}>
        {/* 参数是 JSON（`safePretty` 产出的就是 JSON 文本）：按 JSON 语法着色，
            键与值的颜色分开之后，一眼能看出这个工具被要求做了什么。 */}
        <CodeBlock
          code={inputText}
          lang="json"
          banner={false}
          frame={false}
          preClassName="max-h-60 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] font-mono chat-secondary"
        />
      </Collapsible>
      {item.result !== undefined && (
        <Collapsible title={t("结果", "Result")} summary={preview(item.result)}>
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] font-mono chat-secondary leading-relaxed text-ink-2">
            {item.result}
          </pre>
        </Collapsible>
      )}
      <ToolImages item={item} />
    </div>
  );
}

/**
 * 兜底卡片：保证版本升级后新工具不会渲染成空白。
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
      <GenericBody item={item} />
    </ToolShell>
  );
}

function safePretty(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? "";
  } catch {
    return String(v);
  }
}

function preview(s: string): string {
  const first = s.split("\n").find((l) => l.trim()) ?? "";
  return first.length > 60 ? `${first.slice(0, 60)}…` : first;
}
