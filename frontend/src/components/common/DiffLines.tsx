// 行级补丁的统一渲染：展开的工具卡片正文（Edit / Write / MultiEdit）与右侧栏
// 「编辑改动」面板共用这一份。两处各画一遍必然出现「卡片上能看到行、右栏只剩计数」
// 或者配色 / 行号列漂移；所有颜色都走主题 token，深色模式不用另配。
import type { DiffLine } from "../../lib/diff";

const tone: Record<DiffLine["type"], string> = {
  add: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300",
  del: "bg-rose-50 text-rose-800 dark:bg-rose-950/30 dark:text-rose-300",
  ctx: "text-ink-2",
  hunk: "bg-panel-strong text-muted",
};

export function DiffLines({
  lines,
  className,
}: {
  lines: DiffLine[];
  /** 外层布局类（卡片正文限高滚动 / 右侧栏整页滚动）；默认只给字体与行高。 */
  className?: string;
}) {
  return (
    <div className={className ?? "font-mono chat-secondary leading-[1.6]"}>
      {lines.map((line, i) => (
        <div key={i} className={`flex ${tone[line.type]}`}>
          <span className="w-6 shrink-0 select-none text-center opacity-60">
            {line.type === "add" ? "+" : line.type === "del" ? "−" : line.type === "hunk" ? "" : " "}
          </span>
          <span className="whitespace-pre-wrap [overflow-wrap:anywhere] pr-3">{line.text || " "}</span>
        </div>
      ))}
    </div>
  );
}
