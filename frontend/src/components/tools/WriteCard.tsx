import { useMemo } from "react";
import { Collapsible } from "../common/Collapsible";
import { IconWrench } from "../common/Icons";
import { fileToolDiff, toolDiffSections } from "../../lib/diff";
import { toolPathOf } from "../../lib/filePath";
import type { ToolItem } from "../../lib/model";
import { toolLabel } from "../../lib/tools";
import { useT } from "../../lib/i18n";
import { ToolFileRow } from "./ToolFileRow";
import { ToolImages } from "./ToolImages";
import { ToolShell } from "./ToolShell";
import { DiffLines } from "../common/DiffLines";

/** Write 正文：新建/覆盖文件时的全部内容（没有 old_string，走不了 Edit 的 diff）。 */
export function WriteBody({ item }: { item: ToolItem }) {
  const t = useT();
  const sections = useMemo(() => toolDiffSections(item), [item]);

  return (
    <>
      {sections && sections.length > 0 ? (
        <div className="max-h-80 thin-scroll overflow-auto py-1">
          {sections.map((section, index) => (
            <DiffLines
              key={index}
              lines={section.lines}
              className="font-mono chat-secondary leading-[1.6]"
            />
          ))}
        </div>
      ) : (
        <div className="px-3 py-2.5">
          <Collapsible title={t("变更内容", "Changes")} summary={t("没有读到写入内容", "No content")}>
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

/** 写入的路径与 Edit 同一套：相对路径 + 体积 + 增删行（新建文件全是新增行）。 */
export function WriteCard({ item }: { item: ToolItem }) {
  const t = useT();
  const diff = useMemo(() => fileToolDiff(item), [item]);
  const path = toolPathOf(item.input);

  return (
    <ToolShell
      item={item}
      icon={<IconWrench size={14} />}
      title={toolLabel(item.name, t)}
      subtitle={
        path ? (
          <ToolFileRow
            path={path}
            diff={diff}
            diffRef={{ toolUseId: item.toolUseId, itemId: item.id }}
            reviewable={diff !== null && !item.isError}
            settled={item.doneAt !== undefined}
          />
        ) : (
          t("新建文件", "New file")
        )
      }
    >
      <WriteBody item={item} />
    </ToolShell>
  );
}
