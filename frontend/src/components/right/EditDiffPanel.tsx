// 右侧栏「编辑改动」面板：思考链里某一次改文件工具调用（Edit / Write / MultiEdit /
// NotebookEdit）自己的补丁。
//
// 与「本轮改动」(`ReviewPanel`) 的区别：那边看的是轮初 ↔ 轮末的净 diff，只有尾轮
// 结束后后端有基线时才有；这里看的是**单次调用**的补丁，数据来自 `useAppStore.items`
// 里的那个工具条目（与展开卡片正文同一个 `toolDiffSections`），所以进行中的轮、
// 历史轮都能看，实时结果回来时也会跟着更新。
//
// 面板只存 `toolUseId` / `itemId` 与路径（见 `RightTab` / `openEditDiffRequest`），
// 不把补丁正文写进 store 或 localStorage：转录可能很长，而且这里本来就是现算的。
import { useMemo } from "react";
import { useT } from "../../lib/i18n";
import { toolDiffSections } from "../../lib/diff";
import { baseName, openTargetOf, relativeToWorkspace, toolPathOf } from "../../lib/filePath";
import type { Item, ToolItem } from "../../lib/model";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";
import { IconWrench } from "../common/Icons";
import { DiffLines } from "../common/DiffLines";

interface Props {
  /** 这条工具调用所属的会话 id（标签里存的是打开时的会话，隐藏的面也能找到条目）。 */
  sessionId: string;
  toolUseId: string;
  itemId: string;
  /** 工具入参里的路径（标签命名 / 找不到条目时的兜底）。 */
  path: string;
  /** 右侧栏所属工作区：折相对路径与「打开当前文件」用。 */
  cwd: string;
}

function findToolItem(list: Item[] | undefined, toolUseId: string, itemId: string): ToolItem | undefined {
  if (!list) return undefined;
  return list.find(
    (it): it is ToolItem =>
      it.kind === "tool" &&
      ((toolUseId !== "" && it.toolUseId === toolUseId) || (itemId !== "" && it.id === itemId)),
  );
}

function Notice({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-8 text-center chat-secondary text-muted">
      <span>{text}</span>
    </div>
  );
}

export function EditDiffPanel({ sessionId, toolUseId, itemId, path, cwd }: Props) {
  const t = useT();
  // 选择器只返回那个工具条目本身：流式期间其他条目变化不会让面板重渲染；该条目
  // 回填结果时引用变了，diff 跟着刷新。
  const item = useAppStore((s) => (sessionId ? findToolItem(s.items[sessionId], toolUseId, itemId) : undefined));
  const requestOpenFile = useSidebarStore((s) => s.requestOpenFile);

  const shownPath = path.trim() || (item ? toolPathOf(item.input) : "");
  const display = relativeToWorkspace(shownPath, cwd) || baseName(shownPath);
  const sections = useMemo(() => (item ? toolDiffSections(item) : null), [item]);
  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const sec of sections ?? []) {
      added += sec.added;
      removed += sec.removed;
    }
    return { added, removed };
  }, [sections]);

  const openCurrentFile = (() => {
    if (!shownPath || !cwd) return null;
    const target = openTargetOf(shownPath, cwd);
    if (!target) return null;
    return () => requestOpenFile(target.path, target.host === true ? { host: true } : undefined);
  })();

  let body;
  if (!item) {
    body = (
      <Notice
        text={t(
          "找不到这次编辑的补丁（对话可能还没加载完，或该调用已不在当前记录里）",
          "The patch for this edit is not available (the conversation may not be loaded yet, or the call is no longer in the transcript).",
        )}
      />
    );
  } else if (sections && sections.length > 0) {
    body = (
      <div className="py-1">
        {sections.map((section, index) => (
          <div key={index} className={index > 0 ? "border-t border-line/70 pt-1" : undefined}>
            <DiffLines lines={section.lines} className="px-1 font-mono chat-secondary leading-[1.6]" />
          </div>
        ))}
      </div>
    );
  } else if (item.result) {
    // 入参认不出可渲染补丁（极少见）：把工具结果原样摆出来，别让面板空白。
    body = (
      <div className="px-3 py-3">
        <pre className="thin-scroll overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] font-mono chat-secondary text-ink-2">
          {item.result}
        </pre>
      </div>
    );
  } else {
    body = <Notice text={t("这次调用还没有可显示的补丁", "No patch to show for this call yet")} />;
  }

  return (
    // 根节点必须撑满高度并 `min-h-0`：挂载盒是普通块级 `absolute inset-0`（见 ReviewPanel
    // 同一处注释），底部留安全区给移动端抽屉的 Home Indicator。
    <div
      className="flex h-full min-h-0 flex-col pb-[calc(var(--ccweb-safe-bottom)+8px)]"
      data-edit-diff
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5 pointer-coarse:py-2">
        <div className="min-w-0 flex-1">
          <p
            className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] font-medium text-ink pointer-coarse:text-[12.5px]"
            title={shownPath}
          >
            <IconWrench size={13} className="shrink-0" />
            <span className="truncate">{display || t("编辑改动", "Edit changes")}</span>
          </p>
          <p className="mt-0.5 flex items-center gap-1.5 text-[9.5px] text-faint pointer-coarse:text-[11px]">
            <span>{t("本次调用", "This call")}</span>
            {totals.added > 0 && <span className="font-mono text-ok">+{totals.added}</span>}
            {totals.removed > 0 && <span className="font-mono text-danger">−{totals.removed}</span>}
          </p>
        </div>
        {openCurrentFile && (
          <button
            type="button"
            onClick={openCurrentFile}
            aria-label={t(`打开当前文件 ${display}`, `Open current file ${display}`)}
            title={t("打开当前文件", "Open current file")}
            className="shrink-0 rounded-md border border-line px-1.5 py-1 chat-caption text-ink-2 transition hover:bg-panel-strong/60"
          >
            {t("打开", "Open")}
          </button>
        )}
      </div>
      <div className="dsh-scroll min-h-0 flex-1 overflow-auto bg-canvas">{body}</div>
    </div>
  );
}
