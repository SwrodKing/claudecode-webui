// 审查结论卡片列表：`ReportFindings` 工具卡片与「裸 JSON findings」共用同一份。
//
// 数据来自 `lib/cliTools.findingsOf` / `parseFindingsValue`（纯函数）；这里只管画：
// 严重度徽标、可点开的文件行 + 行号、摘要与折叠的触发场景。对齐 DSH 的 findings
// 卡片；code-review 技能把整份 JSON 数组直接吐在回答里时也走这一份，而不是把
// 几十行 JSON 摊成代码块让手机横向滚。
import type { FindingInfo } from "../../lib/cliTools";
import { useT } from "../../lib/i18n";
import { Collapsible } from "../common/Collapsible";
import { ToolFileRow } from "./ToolFileRow";
import { PANEL_BOX } from "./McpBody";

type T = (zh: string, en?: string) => string;

/** 状态词 → 人话（`important` / `pre_existing` / `nit` 三档，与 CLI 的文案一致）。 */
function severityLabel(s: FindingInfo["severity"], t: T): { text: string; className: string } {
  switch (s) {
    case "important":
      return { text: t("重要", "Important"), className: "bg-rose-50 text-danger dark:bg-rose-950/30" };
    case "pre_existing":
      return { text: t("既有问题", "Pre-existing"), className: "bg-amber-50 text-warn dark:bg-amber-950/30" };
    case "nit":
      return { text: t("小问题", "Nit"), className: "bg-panel-strong text-muted" };
    default:
      return { text: "", className: "" };
  }
}

function verdictText(v: FindingInfo["verdict"], t: T): string {
  switch (v) {
    case "CONFIRMED":
      return t("已确认", "Confirmed");
    case "PLAUSIBLE":
      return t("疑似", "Plausible");
    default:
      return "";
  }
}

function outcomeText(o: FindingInfo["outcome"], t: T): string {
  switch (o) {
    case "fixed":
      return t("已修", "Fixed");
    case "skipped":
      return t("跳过", "Skipped");
    case "no_change_needed":
      return t("无需改动", "No change needed");
    default:
      return "";
  }
}

export function FindingRow({ finding }: { finding: FindingInfo }) {
  const t = useT();
  const sev = severityLabel(finding.severity, t);
  const verdict = verdictText(finding.verdict, t);
  const outcome = outcomeText(finding.outcome, t);
  return (
    <li className={`${PANEL_BOX} px-3 py-2`}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        {sev.text !== "" && <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] ${sev.className}`}>{sev.text}</span>}
        {finding.category !== "" && (
          <span className="shrink-0 font-mono chat-caption text-faint">{finding.category}</span>
        )}
        {verdict !== "" && <span className="shrink-0 chat-caption text-faint">{verdict}</span>}
        {outcome !== "" && <span className="ml-auto shrink-0 chat-caption text-ok">{outcome}</span>}
      </div>
      {finding.file !== "" && (
        <div className="mt-1.5 flex min-w-0 items-center gap-2">
          <ToolFileRow path={finding.file} settled />
          {finding.line !== undefined && <span className="shrink-0 font-mono chat-caption text-faint">:{finding.line}</span>}
        </div>
      )}
      {finding.shortSummary !== "" && (
        <div className="mt-1 min-w-0 [overflow-wrap:anywhere] chat-reading font-medium text-ink">{finding.shortSummary}</div>
      )}
      {finding.summary !== "" && (
        <p className="mt-1 chat-secondary leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{finding.summary}</p>
      )}
      {finding.failureScenario !== "" && (
        <Collapsible title={t("触发场景", "Failure scenario")} summary={finding.failureScenario.split("\n")[0] ?? ""}>
          <pre className="-mr-3 max-h-60 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary leading-relaxed text-ink-2">
            {finding.failureScenario}
          </pre>
        </Collapsible>
      )}
    </li>
  );
}

export function FindingsList({ findings }: { findings: FindingInfo[] }) {
  return (
    <ul className="space-y-1.5">
      {findings.map((f, i) => (
        <FindingRow key={`${f.file}-${f.line ?? 0}-${i}`} finding={f} />
      ))}
    </ul>
  );
}
