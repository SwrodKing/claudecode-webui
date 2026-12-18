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

/** Edit 正文：有结构化补丁就渲染行级 diff，否则退回 old/new 对比。 */
export function EditBody({ item }: { item: ToolItem }) {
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

/**
 * 编辑的路径：`backend/internal/gateway/files_api.go 1 KB +14 −3`。
 *
 * 点开时：最新一轮且后端有本轮基线 → 右侧栏「本轮改动」的轮初 ↔ 轮末 diff
 * （`ToolReviewContext`）；其余轮次（进行中 / 历史轮 / 后端无基线）→ 右侧栏「编辑改动」
 * 标签（`ToolEditDiffContext`，展示这次调用自己的补丁）；再兜底才是打开当前文件。
 * 展开卡片仍是这次调用自己的补丁。
 */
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
      subtitle={
        path ? (
          <ToolFileRow
            path={path}
            diff={diff}
            diffRef={{ toolUseId: item.toolUseId, itemId: item.id }}
            reviewable={diff !== null && !item.isError}
            settled={item.doneAt !== undefined}
          />
        ) : undefined
      }
    >
      <EditBody item={item} />
    </ToolShell>
  );
}
