import { useMemo } from "react";
import { Collapsible } from "../common/Collapsible";
import { IconWrench } from "../common/Icons";
import { buildDiff, fileToolDiff } from "../../lib/diff";
import { toolPathOf } from "../../lib/filePath";
import type { ToolItem } from "../../lib/model";
import { toolLabel } from "../../lib/tools";
import { useT } from "../../lib/i18n";
import { ToolFileRow } from "./ToolFileRow";
import { ToolImages } from "./ToolImages";
import { ToolShell } from "./ToolShell";

const tone: Record<string, string> = {
  add: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300",
  del: "bg-rose-50 text-rose-800 dark:bg-rose-950/30 dark:text-rose-300",
  ctx: "text-ink-2",
  hunk: "bg-panel-strong text-muted",
};

/** Edit 正文：有结构化补丁就渲染行级 diff，否则退回 old/new 对比。 */
export function EditBody({ item }: { item: ToolItem }) {
  const t = useT();
  const diff = useMemo(() => buildDiff(item.input, item.structured), [item.input, item.structured]);

  return (
    <>
      {diff ? (
        <div className="max-h-80 thin-scroll overflow-auto py-1 font-mono chat-secondary leading-[1.6]">
          {diff.lines.map((l, i) => (
            <div key={i} className={`flex ${tone[l.type]}`}>
              <span className="w-6 shrink-0 select-none text-center opacity-60">
                {l.type === "add" ? "+" : l.type === "del" ? "−" : l.type === "hunk" ? "" : " "}
              </span>
              <span className="whitespace-pre-wrap [overflow-wrap:anywhere] pr-3">{l.text || " "}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="px-3 py-2.5">
          <Collapsible title={t("变更内容", "Changes")} summary={t("无结构化补丁", "No structured patch")}>
            <pre className="-mr-3 thin-scroll overflow-x-auto pr-3 chat-secondary">{item.result ?? t("（等待结果）", "(waiting for result)")}</pre>
          </Collapsible>
        </div>
      )}
      {item.images && item.images.length > 0 && (
        <div className="border-t border-line px-3 py-2">
          <ToolImages item={item} />
        </div>
      )}
    </>
  );
}

/** 编辑的路径：`backend/internal/gateway/files_api.go 1 KB +14 −3`，点开进右侧栏。 */
export function EditCard({ item }: { item: ToolItem }) {
  const t = useT();
  // 与紧凑行共用 `fileToolDiff`：两处各算一次必然漂移（收起后增删行会消失）。
  const diff = useMemo(() => fileToolDiff(item), [item]);
  const path = toolPathOf(item.input);
  return (
    <ToolShell
      item={item}
      icon={<IconWrench size={14} />}
      title={toolLabel(item.name, t)}
      subtitle={path ? <ToolFileRow path={path} diff={diff} settled={item.doneAt !== undefined} /> : undefined}
    >
      <EditBody item={item} />
    </ToolShell>
  );
}
