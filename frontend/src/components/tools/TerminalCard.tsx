// 持久终端（`mcp__ccweb-terminal__*`）的卡片。
//
// 结果文本本来就带 `[wait: ...]` / `[lines: ...]` 等固定后缀，直接按原文包框展示；
// 发送命令 / 输入的文本放在上面（与 BashCard 同一顺序：先做了什么，再回了什么）。
import type { ToolItem } from "../../lib/model";
import { useT } from "../../lib/i18n";
import { toolLabel } from "../../lib/tools";
import { terminalOptions, terminalSendText, terminalSummary } from "../../lib/terminalTools";
import { IconTerminal } from "../common/Icons";
import { ToolOptionRow, ToolResultBlock, ToolSourceBlock } from "./McpBody";
import { ToolShell } from "./ToolShell";

export function TerminalBody({ item }: { item: ToolItem }) {
  const t = useT();
  const inputText = terminalSendText(item);
  const options = terminalOptions(item);
  const result = item.result ?? "";
  return (
    <div className="space-y-2 px-3 py-2.5">
      {inputText !== "" && (
        <ToolSourceBlock label={t("发送内容", "Input")} code={inputText} />
      )}
      <ToolOptionRow options={options} />
      <ToolResultBlock item={item} text={result} />
    </div>
  );
}

export function terminalTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  return toolLabel(item.name, t);
}

export function TerminalCard({ item }: { item: ToolItem }) {
  const t = useT();
  const summary = terminalSummary(item);
  return (
    <ToolShell
      item={item}
      icon={<IconTerminal size={14} />}
      title={terminalTitle(item, t)}
      subtitle={
        summary === "" ? undefined : (
          <span className="min-w-0 truncate font-mono chat-tertiary" title={summary}>
            {summary}
          </span>
        )
      }
    >
      <TerminalBody item={item} />
    </ToolShell>
  );
}
