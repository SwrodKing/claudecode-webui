// 本轮文件变动卡片：一轮结束时把这一轮改过的文件汇总成一张卡。
//
// 参照 DSH 的改动文件卡片（`dsh-client-ui-deliverables` 的 `ChangedFiles`）：
//   - 标题行：「已编辑 N 个文件」+ 总增删行；只有一个文件时写成「已编辑 <文件名>」；
//   - 下面是逐文件的一行（相对路径 + 增删行），超过 4 行先折起来；
//   - 底部一行「全部 N 个文件 ⌄」展开，展开后变成「收起 ⌃」。
//
// 与 DSH 的两处差别，都是我们这边没有对应的基础设施：
//   1. **点一行不是打开「本轮改动的 review tab」**（我们没有按轮保存的 diff），而是
//      打开右侧栏的文件预览——与工具卡片里那条可点的路径同一个落点
//      （`ToolOpenFileContext` / `requestOpenFile`）。多文件时标题行**不可点**
//      （点开它只能打开第一个文件，容易让人以为能看整轮对比）；单文件时标题就是入口。
//   2. 没有悬停 500ms 的 diff 浮层：那需要按轮保存的快照，而我们手上只有工具入参里的
//      补丁（见 `lib/turnChanges` 的注释）。
//
// 数据来源是 `lib/turnChanges`（纯函数）：卡片只管画，不做统计。
import { useContext, useState } from "react";
import { IconChevronDown, IconChevronUp, IconFile, IconFileText } from "../common/Icons";
import { baseName, absolutePath, relativeToWorkspace, withinWorkspace } from "../../lib/filePath";
import type { ChangedFile, TurnChanges } from "../../lib/turnChanges";
import { useT } from "../../lib/i18n";
import { useSidebarStore } from "../../store/useSidebarStore";
import { ToolOpenFileContext } from "../tools/ToolFileRow";

/** 折叠前显示几行（与 DSH 的 `COLLAPSED_ROWS` 一致：整卡高度在一屏里说得清）。 */
const COLLAPSED_ROWS = 4;
/**
 * 增删行：与工具卡片里的口径一致（`+N` 绿、`−N` 红）。
 *
 * **为 0 的一侧不显示**（与 `lib/diff.countText` / `lib/workspace.lineCountParts`
 * 同一条口径）：`+67 −0` 里的那个 `−0` 没有任何信息，只让「这个文件只加了行」
 * 这件事看起来像「删了 0 行」——而删 0 行不是一种改动。新建文件尤其全是这种形态。
 * 两侧都是 0 时整块不出现（调用方据此不占位）。
 */
function Counts({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 font-mono chat-caption leading-4">
      {added > 0 && <span className="text-ok">+{added}</span>}
      {removed > 0 && <span className="text-danger">−{removed}</span>}
    </span>
  );
}

/** 「新建」标记：写它之前这个文件不存在（判据见 `lib/turnChanges.isCreatedResult`）。 */
function CreatedBadge() {
  const t = useT();
  return (
    <span className="shrink-0 rounded bg-brand/10 px-1 py-px text-[10px] leading-[15px] text-brand">
      {t("新建", "New")}
    </span>
  );
}

/**
 * @param changes - `lib/turnChanges` 的汇总结果；调用方保证非空（没有改动就整张卡不渲染）。
 */
export function ChangedFilesCard({ changes }: { changes: TurnChanges }) {
  const t = useT();
  const openFile = useContext(ToolOpenFileContext);
  const requestOpenFile = useSidebarStore((s) => s.requestOpenFile);
  const [expanded, setExpanded] = useState(false);

  /**
   * 这个文件能不能在右侧栏打开。
   *
   * 工作区内交相对写法（`/api/fs/file` 的围栏只认工作区内相对路径）；工作区外
   * 交**绝对路径 + `host`**（走 `/api/fs/host-*`，不做工作区围栏）。以前工作区外
   * 那档整行退化成纯文本——理由是「后端围栏拒绝读它」，而现在后端有了那组接口
   * （飞牛文件管理器只认存储卷、打不开系统盘上的路径，交宿主等于打不开）。
   */
  const opener = (file: ChangedFile): (() => void) | null => {
    const cwd = changes.cwd;
    if (!cwd) return null;
    if (withinWorkspace(file.path, cwd)) {
      const rel = relativeToWorkspace(file.path, cwd);
      if (rel === "" || rel.startsWith("/") || rel === ".") return null;
      return () => {
        // 主对话区给的那一版会顺手打开右侧栏；子代理面板等场景退回只登记请求。
        if (openFile) openFile(rel);
        else requestOpenFile(rel);
      };
    }
    const abs = absolutePath(file.path, cwd);
    if (!abs) return null;
    return () => {
      if (openFile) openFile(abs, { host: true });
      else requestOpenFile(abs, { host: true });
    };
  };

  const single = changes.total === 1 ? changes.files[0] : undefined;
  const foldable = changes.files.length > COLLAPSED_ROWS;
  const rows = foldable && !expanded ? changes.files.slice(0, COLLAPSED_ROWS) : changes.files;
  /**
   * 标题行只在**单文件**时是按钮（点开就是这个文件）。
   *
   * 多文件时 DSH 的标题点是「在右栏打开本轮 review」，而 ccweb 没有按轮保存的 diff
   * （见文件头的注释）——点标题去打开第一个文件会让人以为能看整轮对比。宁可不可点，
   * 逐行的入口在下面。
   */
  const headerOpen = single === undefined ? null : opener(single);
  const title = single
    ? t(`已编辑 ${baseName(single.path)}`, `Edited ${baseName(single.path)}`)
    : t(`已编辑 ${changes.total} 个文件`, `Edited ${changes.total} files`);

  const headerBody = (
    <>
      <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-panel text-muted">
        {single ? <IconFile size={16} /> : <IconFileText size={16} />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="chat-sub truncate leading-5 font-medium text-ink">{title}</span>
          {/* 单文件时行上没有「新建」标记的位置（这张卡只有一个文件，标题就是它），
              所以标记落在标题旁；多文件时逐行标，标题只报个数。 */}
          {single?.created === true && <CreatedBadge />}
          {single === undefined && changes.created > 0 && (
            <span className="shrink-0 chat-caption text-faint">{t(`含 ${changes.created} 个新建`, `${changes.created} new`)}</span>
          )}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5">
          <Counts added={changes.added} removed={changes.removed} />
        </span>
      </span>
    </>
  );

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-canvas" data-changed-files>
      {single !== undefined && headerOpen !== null ? (
        <button
          type="button"
          onClick={headerOpen}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left transition hover:bg-panel-strong/60"
          aria-label={t(`在右侧栏打开 ${single.display}`, `Open ${single.display} in the sidebar`)}
        >
          {headerBody}
        </button>
      ) : (
        <div className="flex w-full items-center gap-2.5 px-3 py-2 text-left">{headerBody}</div>
      )}
      {single === undefined && (
        <ul className="border-t border-line">
          {rows.map((file) => {
            const open = opener(file);
            const counts = <Counts added={file.added} removed={file.removed} />;
            const path = (
              // 路径从开头省略、优先保留文件名（`.path-start-ellipsis`）：同一轮里
              // 一条条文件常常只差最后一段，截尾会变成一整列分不清的目录名。
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="path-start-ellipsis min-w-0 chat-secondary leading-4 text-ink-2" title={file.path}>
                  <span>{file.display}</span>
                </span>
                {file.created === true && <CreatedBadge />}
              </span>
            );
            return (
              <li key={file.path}>
                {open ? (
                  <button
                    type="button"
                    onClick={open}
                    className="flex min-h-11 w-full items-center justify-between gap-3 px-3.5 py-1.5 text-left transition hover:bg-panel-strong/60 md:min-h-0"
                    aria-label={t(`在右侧栏打开 ${file.display}`, `Open ${file.display} in the sidebar`)}
                  >
                    {path}
                    {counts}
                  </button>
                ) : (
                  <div className="flex min-h-11 w-full items-center justify-between gap-3 px-3.5 py-1.5 md:min-h-0">
                    {path}
                    {counts}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {foldable && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-h-11 w-full items-center gap-1 border-t border-line px-3.5 py-2 text-left chat-secondary text-muted transition hover:bg-panel-strong/60 md:min-h-0"
        >
          <span>{expanded ? t("收起", "Collapse") : t(`全部 ${changes.files.length} 个文件`, `All ${changes.files.length} files`)}</span>
          {expanded ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
        </button>
      )}
    </div>
  );
}
