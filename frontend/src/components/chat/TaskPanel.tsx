// 对话里的任务面板（对齐 DSH 的 `TodoPanel`）：图标 + 「任务」+ 一行数量，默认收起，
// 展开才是带状态的清单，贴在输入框上方。
//
// 数据全部来自消息流（`lib/tasks.ts`），组件不存任务状态：面板因此天然跟着对话走、
// 回放转录时也是同一份结果，不需要额外接口。
//
// 三件事都与 DSH 对齐，但**结论各有一处不同**，别照抄它的组件：
//   - 状态标记用 `StateDot`：进行中是**转圈**（`ongoing`），不再是静态色点。这是全应用
//     「在跑」的唯一视觉语言（侧栏对话行、子代理、顶栏都用它），任务面板没理由另讲一套。
//   - 每一行**另带一句状态文字**（已完成 / 进行中 / 待完成）。DSH 只把状态放在
//     `aria-label` 里，界面上靠颜色和形状区分——这边的圆点是 10px 的，浅色下
//     「进行中」与「待完成」两档的直径一样、只差颜色，靠颜色认状态不行。
//   - 完成项不划线（DSH 也不划）：灰字 + 对勾已经区分得开，划线会让一屏已完成的任务
//     看着像被作废。
import { useMemo, useState } from "react";
import type { Item } from "../../lib/model";
import { taskCounts, taskDisplayEntries, type TaskStatus } from "../../lib/tasks";
import { useT } from "../../lib/i18n";
import { IconChecklist, IconChevronRight } from "../common/Icons";
import { StateDot, type StateDotState } from "../common/StateDot";

interface Props {
  items: Item[];
}

/** 任务状态 → 状态标记（与 `TopBar` 的子代理标记同一套语义）。 */
const TASK_DOT: Record<TaskStatus, StateDotState> = {
  in_progress: "ongoing",
  completed: "done",
  pending: "off",
};

export function TaskPanel({ items }: Props) {
  const t = useT();
  // 展示用列表：`taskEntries` 是忠实投影（模型说过什么），`taskDisplayEntries` 再把
  // 「跨轮没再被认领的 in_progress」降级成待完成——否则没收尾的任务会一直转圈。
  const entries = useMemo(() => taskDisplayEntries(items), [items]);
  const counts = useMemo(() => taskCounts(entries), [entries]);
  // 默认收起（对齐 DSH）：面板常驻在输入框上方，一行数量足够回答「还剩多少」，
  // 想看细节再点开——展开着会一直挤占输入区。
  const [open, setOpen] = useState(false);

  if (entries.length === 0) return null;

  // 顺序与 DSH 一致：已完成 → 进行中 → 待完成；数量为 0 的那档不出现。
  const parts: string[] = [];
  if (counts.completed > 0) parts.push(t(`${counts.completed} 已完成`, `${counts.completed} done`));
  if (counts.inProgress > 0) parts.push(t(`${counts.inProgress} 进行中`, `${counts.inProgress} in progress`));
  if (counts.pending > 0) parts.push(t(`${counts.pending} 待完成`, `${counts.pending} to do`));
  const summary = parts.join(" · ");

  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-line bg-panel/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11.5px] text-muted hover:bg-panel-strong/60 hover:text-ink"
        aria-expanded={open}
      >
        <IconChecklist size={13} className="shrink-0 text-faint" />
        <span className="shrink-0 font-medium">{t("任务", "Tasks")}</span>
        <span className="min-w-0 flex-1 truncate text-[10.5px] text-faint">{summary}</span>
        <IconChevronRight size={13} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <ul className="dsh-scroll max-h-60 space-y-1 overflow-y-auto border-t border-line px-3 py-2">
          {entries.map((e) => {
            const done = e.status === "completed";
            // 进行中优先显示 `activeForm`（「正在写后端 fsapi」比「写后端 fsapi」更像
            // 此刻发生的事），其余显示标题本身。
            const label = e.status === "in_progress" && e.activeForm ? e.activeForm : e.subject;
            const status = t(
              { completed: "已完成", in_progress: "进行中", pending: "待完成" }[e.status],
              { completed: "done", in_progress: "in progress", pending: "to do" }[e.status],
            );
            return (
              <li key={e.id} className="flex items-start gap-2 text-[11.5px] leading-snug">
                {/* 状态点是装饰：它表达的意思由下面那句状态文字说出来，
                    屏幕阅读器读两遍没有意义。 */}
                <span className="mt-[3px] flex shrink-0" aria-hidden="true">
                  <StateDot state={TASK_DOT[e.status]} size={e.status === "in_progress" ? 12 : 10} />
                </span>
                <span
                  className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${
                    done ? "text-faint" : e.status === "in_progress" ? "text-ink" : "text-muted"
                  }`}
                >
                  {label}
                </span>
                {e.blockedBy.length > 0 && !done && (
                  <span className="shrink-0 text-[10.5px] text-faint">
                    {t(`等待 #${e.blockedBy.join(", #")}`, `waiting on #${e.blockedBy.join(", #")}`)}
                  </span>
                )}
                <span
                  className={`shrink-0 text-[10.5px] ${
                    e.status === "in_progress" ? "text-brand" : "text-faint"
                  }`}
                >
                  {status}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
