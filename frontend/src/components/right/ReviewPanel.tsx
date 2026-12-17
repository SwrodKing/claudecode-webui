// 右侧栏「本轮改动」审阅面板：文件选择 + 轮初 ↔ 轮末的 unified diff。
//
// 对齐 DSH 的 `ReviewTab`（简化版：不做左右分栏视图与悬停浮层）：
//   - 头部：当前文件名、增删行（或「二进制」/「过大」）、多文件时的上一个 / 下一个；
//   - 正文：按 hunk 画统一 diff（与 EditCard 同一套配色），`coarse` 时提示已按整份替换；
//   - 右侧保留「打开当前文件」按钮——diff 是轮末快照，想改文件本身仍然点它。
//
// 数据源是 `useTurnReviewSummary`（本轮摘要）与 `useTurnReviewDiff`（单文件对比），
// 都走后端落盘的内容源，重启 / 重开历史对话后同样可看。
import type { ReactNode } from "react";
import {
  IconChevronLeft,
  IconChevronRight,
  IconFileText,
  IconRefresh,
} from "../common/Icons";
import { useT } from "../../lib/i18n";
import { absolutePath, baseName, openTargetOf } from "../../lib/filePath";
import type { ChangedFile } from "../../lib/turnChanges";
import type { TurnDiffHunk } from "../../lib/turnDiff";
import { useTurnReviewDiff, useTurnReviewSummary } from "../../lib/useTurnReview";
import { useSidebarStore } from "../../store/useSidebarStore";

interface Props {
  sessionId: string;
  /**
   * 选中的文件路径（来自卡片点击 / 面板内切换）；空串时落在第一个文件。
   *
   * 按路径而不是下标定位：前端列表经过合并（仓库外工具推导文件）与过滤（已删除
   * 文件）后，下标与后端 `entry.result.Files` 不再对应。
   */
  path: string;
  /** 每次从改动卡重新打开递增：同一会话的新一轮要重拉摘要与 diff。 */
  reloadKey?: number;
  active: boolean;
  /** 面板内切换文件时回写标签（落盘 / 再次打开时保持选择）。 */
  onPathChange: (path: string) => void;
}

function FileCounts({ file }: { file: ChangedFile }) {
  const t = useT();
  if (file.binary === true) {
    return <span className="shrink-0 chat-caption text-muted">{t("二进制", "Binary")}</span>;
  }
  if (file.oversized === true) {
    return <span className="shrink-0 chat-caption text-muted">{t("过大", "Too large")}</span>;
  }
  if (file.added === 0 && file.removed === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 font-mono chat-caption leading-4">
      {file.added > 0 && <span className="text-ok">+{file.added}</span>}
      {file.removed > 0 && <span className="text-danger">−{file.removed}</span>}
    </span>
  );
}

function HunkView({ hunk }: { hunk: TurnDiffHunk }) {
  return (
    <div className="border-b border-line/60 font-mono chat-secondary leading-[1.6] last:border-b-0">
      <div className="bg-panel-strong px-2 py-0.5 text-[11px] text-muted">
        @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
      </div>
      {hunk.lines.map((line, i) => {
        const mark = line[0];
        const text = line.slice(1);
        const tone =
          mark === "+"
            ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300"
            : mark === "-"
              ? "bg-rose-50 text-rose-800 dark:bg-rose-950/30 dark:text-rose-300"
              : "text-ink-2";
        return (
          <div key={i} className={`flex px-2 ${tone}`}>
            <span className="w-4 shrink-0 select-none text-center opacity-60">
              {mark === " " ? "" : mark}
            </span>
            <span className="whitespace-pre-wrap [overflow-wrap:anywhere] pr-2">{text || " "}</span>
          </div>
        );
      })}
    </div>
  );
}

function StatusLine({ text, retry }: { text: string; retry?: () => void }) {
  const t = useT();
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-8 text-center chat-secondary text-muted">
      <span>{text}</span>
      {retry && (
        <button
          type="button"
          onClick={retry}
          className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 chat-caption text-ink-2 transition hover:bg-panel-strong/60"
        >
          <IconRefresh size={12} />
          {t("重试", "Retry")}
        </button>
      )}
    </div>
  );
}

export function ReviewPanel({ sessionId, path, reloadKey = 0, active, onPathChange }: Props) {
  const t = useT();
  const summary = useTurnReviewSummary(sessionId, active, reloadKey);
  const files = summary.changes?.files ?? [];
  const cwd = summary.changes?.cwd ?? "";
  const wanted = path.trim();
  const selected = (() => {
    if (files.length === 0) return -1;
    if (wanted === "") return 0;
    const target = cwd ? absolutePath(wanted, cwd) || wanted : wanted;
    return files.findIndex((f) => {
      if (f.path === wanted || f.display === wanted) return true;
      if (!cwd) return false;
      return (absolutePath(f.path, cwd) || f.path) === target;
    });
  })();
  const file = selected >= 0 ? files[selected] : undefined;
  const diffState = useTurnReviewDiff(sessionId, file?.path ?? "", active && file !== undefined, reloadKey);
  const requestOpenFile = useSidebarStore((s) => s.requestOpenFile);

  const openCurrentFile = (() => {
    const targetPath = file?.path ?? wanted;
    if (!targetPath || !cwd) return null;
    const target = openTargetOf(targetPath, cwd);
    if (!target) return null;
    return () => requestOpenFile(target.path, target.host === true ? { host: true } : undefined);
  })();

  const step = (delta: number) => {
    if (files.length <= 1 || selected < 0) return;
    const next = files[(selected + delta + files.length) % files.length];
    if (next) onPathChange(next.path);
  };

  const diff = diffState.diff;
  let body: ReactNode;
  if (summary.status === "loading" || summary.status === "idle") {
    body = <StatusLine text={t("正在载入本轮改动…", "Loading this turn's changes…")} />;
  } else if (summary.status === "error") {
    body = <StatusLine text={t("读取本轮改动失败", "Failed to load this turn's changes")} retry={summary.retry} />;
  } else if (files.length === 0) {
    body = <StatusLine text={t("本轮没有可查看的文件改动", "No file changes to review in this turn")} />;
  } else if (selected < 0) {
    // 卡片传进来的是一个后端摘要里没有的路径（例如只剩前端工具推导的文件）：
    // 如实说没有对比内容，不能退回成别的文件的 diff。
    body = <StatusLine text={t("没有保存这个文件的对比内容", "No comparison saved for this file")} />;
  } else if (diffState.status === "loading" || diffState.status === "idle") {
    body = <StatusLine text={t("正在读取差异…", "Loading diff…")} />;
  } else if (diffState.status === "error") {
    body = <StatusLine text={t("读取差异失败", "Failed to load the diff")} retry={diffState.retry} />;
  } else if (!diff) {
    body = <StatusLine text={t("没有保存这个文件的对比内容", "No comparison saved for this file")} />;
  } else if (diff.kind !== "text") {
    const message =
      diff.kind === "binary"
        ? t("二进制文件，无法显示文本差异", "Binary file — no text diff")
        : diff.kind === "oversized"
          ? t("文件过大，未保存对比内容", "File too large — no comparison saved")
          : t("没有保存这个文件的对比内容", "No comparison saved for this file");
    body = <StatusLine text={message} />;
  } else if (diff.hunks.length === 0) {
    body = <StatusLine text={t("没有文本差异", "No textual differences")} />;
  } else {
    body = (
      <>
        {diff.coarse && (
          <p className="border-b border-line bg-panel-strong/60 px-3 py-1 chat-caption text-muted">
            {t("差异过大，已按整份替换显示", "Diff too large — showing a full replacement")}
          </p>
        )}
        <div className="py-1">
          {diff.hunks.map((hunk, i) => (
            <HunkView key={i} hunk={hunk} />
          ))}
        </div>
      </>
    );
  }

  return (
    // `h-full` 不能省：这一层挂在 `RightSidebar` 的 `absolute inset-0` 定位盒里，
    // 那个盒子是普通块级容器而不是 flex 父级——只写 `flex-1` 不生效，根节点高度
    // 会跟着内容长，下面 `overflow-auto` 的差异区就没有可滚的高度，移动端整块
    // 滚不动（用户报过）。`min-h-0` 配合 flex 子项收缩，滚动才落在差异区自己身上。
    // 底部安全区：右侧栏在手机上是全屏抽屉、面板底边就是屏幕底边，不留白会被
    // iPhone 的 Home Indicator 压住；值走 `--ccweb-safe-bottom`（平板以上由
    // `RightSidebar` 清零，别在这里直接读 `env()`），与 FilesPanel / GitPanel 同口径。
    <div
      className="flex h-full min-h-0 flex-col pb-[calc(var(--ccweb-safe-bottom)+8px)]"
      data-turn-review
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5 pointer-coarse:py-2">
        <div className="min-w-0 flex-1">
          {file || wanted !== "" ? (
            <>
              <p
                className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] font-medium text-ink pointer-coarse:text-[12.5px]"
                title={file?.path ?? wanted}
              >
                <IconFileText size={13} className="shrink-0" />
                <span className="truncate">{file ? file.display || baseName(file.path) : baseName(wanted)}</span>
              </p>
              {file && (
                <p className="mt-0.5 flex items-center gap-1.5 text-[9.5px] text-faint pointer-coarse:text-[11px]">
                  <FileCounts file={file} />
                  {files.length > 1 && selected >= 0 && (
                    <span className="shrink-0 font-mono">
                      {selected + 1}/{files.length}
                    </span>
                  )}
                </p>
              )}
            </>
          ) : (
            <p className="truncate text-[11.5px] font-medium text-ink pointer-coarse:text-[12.5px]">
              {t("本轮改动", "Turn changes")}
            </p>
          )}
        </div>
        {files.length > 1 && selected >= 0 && (
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => step(-1)}
              aria-label={t("上一个文件", "Previous file")}
              title={t("上一个文件", "Previous file")}
              className="rounded-md p-1 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5"
            >
              <IconChevronLeft size={14} />
            </button>
            <button
              type="button"
              onClick={() => step(1)}
              aria-label={t("下一个文件", "Next file")}
              title={t("下一个文件", "Next file")}
              className="rounded-md p-1 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5"
            >
              <IconChevronRight size={14} />
            </button>
          </div>
        )}
        {openCurrentFile && (
          <button
            type="button"
            onClick={openCurrentFile}
            aria-label={t(
              `打开当前文件 ${file?.display || baseName(file?.path ?? wanted)}`,
              `Open current file ${file?.display || baseName(file?.path ?? wanted)}`,
            )}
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
