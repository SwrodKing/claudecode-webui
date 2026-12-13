// 24 小时制的「日期 + 时间」输入。
//
// **为什么不用原生 `<input type="datetime-local">`**：它的显示格式完全由浏览器
// locale 决定，`lang` / `hour12:false` 都改不了——中文界面在英文 locale 的浏览器里
// 会显示成 `12/10/2026, 12:00 AM`，用户得先认出这是 12 小时制才知道「12:00 AM 是
// 零点还是中午」。而这一页要的是「2026-11-16 00:00」这种一眼能对账的写法。
// 原生控件没有第二个开关能改它（`hourCycle` 也只是给 `<time>` 类允许的写法，
// `datetime-local` 的实现不走那套）。
//
// 所以这里自绘：触发器显示**定长 `YYYY-MM-DD HH:mm`**（永远 24 小时制、永远同宽），
// 点开是一块面板（日历网格 + 时/分两列），与 `Select` 用同一套弹层设施
// （`useAnchoredPanel` / `useDismiss` / `POPUP_PANEL`），所以在 Dialog 里也不会
// 因为事件冒泡把整个弹窗关掉。
//
// 值一律是**本地墙上时间字符串** `YYYY-MM-DDTHH:mm`——与原生控件同一个契约，
// 调用方既有的 `parseLocalInput` / `toLocalInput` 不用改。

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { POPUP_PANEL, PORTAL_ATTR, useAnchoredPanel, useDismiss } from "./Menu";
import { IconChevronDown, IconChevronLeft, IconChevronRight } from "./Icons";
import { useLocale, useT } from "../../lib/i18n";

/** 面板里每一格的宽高（日历 7 列 + 时间列）。 */
const CELL = 28;
/**
 * 时 / 分两列的宽度。
 *
 * **必须比按钮本身宽出滚动条那一档**（`.dsh-scroll` 的 `::-webkit-scrollbar` 是
 * 8px）：列宽写 30 时滚动条压在按钮右半边，数字被切掉、点击区域也伸到滑块底下
 * （实测截图里「00」右边少一截）。这里给 30 + 8，按钮仍然 30 宽居中。
 */
export const TIME_COL_W = 38;
/**
 * 时 / 分列可见几行。
 *
 * 9 行（252px）是「一屏看到整个上午」与「面板别太长」之间的取舍：再高一档
 * 整块面板就回到 330~360，而用户已经嫌它长了。选中项打开时会自动滚进视野，
 * 要跳到 23 点也只是多滚一格。
 */
const TIME_COL_ROWS = 9;
/**
 * 面板底部那一行（「现在 / 完成」）连同它上下间隙的总高度。
 *
 * **它必须从「面板高度」里扣掉**：页脚是面板的最后一个 flex 子项，而时/分两列
 * 写在它上面。不扣的话面板高度 = 日历 + 页脚 + 时间列，最下面几行会被页脚压住
 * （实测「08」「09」被「现在 / 完成」盖掉）。
 *
 * 46 = 按钮 20（11px 字 + `py-1`）+ `pt-1.5` 6 + `mt-1.5` 6 + 边框 1 + 余量 13。
 * 余量给得偏大是刻意的：少算的后果是**内容被遮住**（看不出来、只能靠截图发现），
 * 多算的后果只是面板底部多几个像素空白。
 */
const FOOTER_H = 46;
const PANEL_WIDTH = CELL * 7 + TIME_COL_W * 2 + 20;

const WEEKDAYS_ZH = ["一", "二", "三", "四", "五", "六", "日"];
const WEEKDAYS_EN = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `YYYY-MM-DDTHH:mm` → 各字段；解析不出来返回 undefined。 */
export function splitLocalValue(value: string): {
  y: number;
  m: number; // 1-12
  d: number;
  hh: number;
  mm: number;
} | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return undefined;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const hh = Number(match[4]);
  const mm = Number(match[5]);
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) return undefined;
  return { y, m, d, hh, mm };
}

/** 各字段 → `YYYY-MM-DDTHH:mm`。 */
export function joinLocalValue(p: { y: number; m: number; d: number; hh: number; mm: number }): string {
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.hh)}:${pad(p.mm)}`;
}

/** 某月有多少天（按日历算，含闰年）。 */
export function daysInMonth(y: number, m: number): number {
  return new Date(y, m, 0).getDate();
}

/**
 * 某月 1 号是周几（**0 = 周一**，与界面上的「一 二 三…」顺序对齐）。
 *
 * JS 的 `getDay()` 是 0 = 周日，直接拿去当列下标会把整月错开一格。
 */
export function firstWeekday(y: number, m: number): number {
  return (new Date(y, m - 1, 1).getDay() + 6) % 7;
}

/**
 * 某月的日历网格：1 号前的空位 + 当月各天，长度已经补齐到整周。
 *
 * 行数**按实际周数**算（4~6 行），不固定 6 行：固定 6 行时一个 5 行排得完的月份
 * 底下会空出一整周，面板白高一截。抽成纯函数是为了能直接断言这件事。
 */
export function monthGrid(y: number, m: number): (number | null)[] {
  const lead = firstWeekday(y, m);
  const total = daysInMonth(y, m);
  const cells: (number | null)[] = [];
  for (let i = 0; i < lead; i++) cells.push(null);
  for (let d = 1; d <= total; d++) cells.push(d);
  const rows = Math.ceil(cells.length / 7);
  while (cells.length < rows * 7) cells.push(null);
  return cells;
}

/** 星期几算周末（用来标红）。0 = 周一 … 5 = 周六、6 = 周日。 */
function isWeekend(col: number): boolean {
  return col >= 5;
}

export interface DateTimeInputProps {
  /** 本地墙上时间 `YYYY-MM-DDTHH:mm`（空串表示没值）。 */
  value: string;
  onChange: (next: string) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}

export function DateTimeInput({ value, onChange, ariaLabel, disabled = false, className = "" }: DateTimeInputProps) {
  const t = useT();
  const locale = useLocale();
  const weekdays = locale === "en" ? WEEKDAYS_EN : WEEKDAYS_ZH;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // 面板展示的是「当前值所在月」；值是空的就摆今天。
  const parsed = splitLocalValue(value);
  const now = new Date();
  const [view, setView] = useState<{ y: number; m: number }>(() => ({
    y: parsed?.y ?? now.getFullYear(),
    m: parsed?.m ?? now.getMonth() + 1,
  }));

  const open = anchor !== null;
  useDismiss(open, panelRef, anchor, () => setAnchor(null));
  // 面板高度 = 顶部内边距 + 「表头 + 星期行 + 日历行」与「时/分两列」里更高的那个
  // + 页脚。日历与时间列取 `max`：翻到 4 行的月份时也不会让时间列被裁。
  //
  // 不写死一个魔数（曾经是 420，用户反馈「面板太长了」；改成 304 之后又发现页脚
  // 压在时间列上）：高度由三块内容自己算出来，改行数/行高时自动跟上。
  const calH = 24 + 22 + monthGrid(view.y, view.m).length / 7 * CELL;
  const colH = 20 + TIME_COL_ROWS * 28;
  const panelH = Math.round(8 + Math.max(calH, colH) + FOOTER_H);
  const pos = useAnchoredPanel(anchor, open, PANEL_WIDTH, panelH, "start");

  // 每次打开都把视图对到当前值：用户可能先点了别的区间再回来，
  // 面板停在几个月前会让人以为选错了。
  useEffect(() => {
    if (!open) return;
    const p = splitLocalValue(value);
    if (p) setView({ y: p.y, m: p.m });
    // 只在打开那一刻对一次（value 变化时不该把用户正在翻的月份拽回去）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const hh = parsed?.hh ?? 0;
  const mm = parsed?.mm ?? 0;

  /** 选日期：保留时分。值原本为空时补 00:00。 */
  const pickDay = (d: number) => {
    onChange(joinLocalValue({ y: view.y, m: view.m, d, hh, mm }));
  };

  /** 改时分：保留日期。值原本为空时就以今天为日期。 */
  const pickTime = (nextHH: number, nextMM: number) => {
    const base = parsed ?? {
      y: now.getFullYear(),
      m: now.getMonth() + 1,
      d: now.getDate(),
      hh: 0,
      mm: 0,
    };
    onChange(joinLocalValue({ ...base, hh: nextHH, mm: nextMM }));
  };

  const stepMonth = (delta: number) => {
    const next = view.m + delta;
    if (next < 1) setView({ y: view.y - 1, m: 12 });
    else if (next > 12) setView({ y: view.y + 1, m: 1 });
    else setView({ y: view.y, m: next });
  };

  // 行数按实际周数裁（见 monthGrid）：5 行排得完的月份不空一整周。
  const cells = monthGrid(view.y, view.m);
  const lead = firstWeekday(view.y, view.m);

  const display = parsed ? `${value.slice(0, 10)} ${value.slice(11, 16)}` : "";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => setAnchor((cur) => (cur ? null : triggerRef.current))}
        className={`flex items-center gap-1.5 rounded-lg border border-line-strong bg-canvas px-2 py-1 text-[12px] tabular-nums text-ink outline-none transition hover:bg-panel-strong focus-visible:border-brand/60 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
      >
        <span className={display ? "" : "text-faint"}>{display || t("选择时间", "Pick time")}</span>
        <IconChevronDown size={12} className="shrink-0 text-faint" />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            {...{ [PORTAL_ATTR]: "" }}
            className={`${POPUP_PANEL} flex flex-col p-2`}
            // **`top` 与 `bottom` 都要传**：`useAnchoredPanel` 向上展开时给的是
            // `bottom`（贴住触发器的上沿），`top` 是 undefined。只传 top 的话
            // 面板会落到 `position: fixed` 的默认位置，触发器在页面下方时
            // 看起来像「点了没反应」（见 TimeInput 的同一条注释）。
            style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: PANEL_WIDTH, maxHeight: pos.maxHeight }}
          >
            <div className="flex min-h-0 flex-1 gap-2">
              {/* 左：日历 */}
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <button
                    type="button"
                    aria-label={t("上个月", "Previous month")}
                    onClick={() => stepMonth(-1)}
                    className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
                  >
                    <IconChevronLeft size={14} />
                  </button>
                  <div className="text-[12px] font-medium tabular-nums text-ink">
                    {view.y} / {pad(view.m)}
                  </div>
                  <button
                    type="button"
                    aria-label={t("下个月", "Next month")}
                    onClick={() => stepMonth(1)}
                    className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
                  >
                    <IconChevronRight size={14} />
                  </button>
                </div>
                <div className="grid grid-cols-7">
                  {weekdays.map((w, i) => (
                    <div
                      key={w}
                      className={`flex h-6 items-center justify-center text-[10.5px] ${
                        isWeekend(i) ? "text-danger/70" : "text-faint"
                      }`}
                    >
                      {w}
                    </div>
                  ))}
                  {cells.map((d, i) => {
                    if (d === null) return <div key={`x${i}`} style={{ width: CELL, height: CELL }} />;
                    const selected = parsed && parsed.y === view.y && parsed.m === view.m && parsed.d === d;
                    return (
                      <button
                        key={d}
                        type="button"
                        onClick={() => pickDay(d)}
                        className={`flex items-center justify-center rounded-md text-[12px] tabular-nums transition ${
                          selected
                            ? "bg-brand font-medium text-white"
                            : isWeekend((i - lead + 7) % 7)
                              ? "text-danger/80 hover:bg-panel-strong"
                              : "text-ink hover:bg-panel-strong"
                        }`}
                        style={{ width: CELL, height: CELL }}
                      >
                        {d}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 右：时 / 分。24 小时制，00–23，等比一条滚动列。 */}
              <div className="flex min-h-0 gap-1 border-l border-line pl-2">
                <TimeColumn
                  label={t("时", "Hr")}
                  count={24}
                  selected={hh}
                  onPick={(v) => pickTime(v, mm)}
                  format={(v) => pad(v)}
                />
                <TimeColumn
                  label={t("分", "Min")}
                  count={60}
                  selected={mm}
                  onPick={(v) => pickTime(hh, v)}
                  format={(v) => pad(v)}
                />
              </div>
            </div>
            <div className="mt-1.5 flex shrink-0 items-center justify-between border-t border-line pt-1.5">
              <button
                type="button"
                onClick={() => {
                  const n = new Date();
                  onChange(joinLocalValue({ y: n.getFullYear(), m: n.getMonth() + 1, d: n.getDate(), hh: n.getHours(), mm: n.getMinutes() }));
                  setView({ y: n.getFullYear(), m: n.getMonth() + 1 });
                }}
                className="rounded-md px-1.5 py-1 text-[11px] text-muted hover:bg-panel-strong hover:text-ink"
              >
                {t("现在", "Now")}
              </button>
              <button
                type="button"
                onClick={() => setAnchor(null)}
                className="rounded-md px-1.5 py-1 text-[11px] text-muted hover:bg-panel-strong hover:text-ink"
              >
                {t("完成", "Done")}
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * 时 / 分那一列：整列滚动，当前值滚进视野。
 *
 * 导出给 `TimeInput` 共用：两处都是「一列数字，选一个」，分别写一份的话圆角、
 * 选中色、滚动条宽度会各走一套（`TIME_COL_W` 那条滚动条留白的坑也得踩两遍）。
 */
export function TimeColumn({
  label,
  count,
  selected,
  onPick,
  format,
  rows = TIME_COL_ROWS,
}: {
  label: string;
  count: number;
  selected: number;
  onPick: (v: number) => void;
  format: (v: number) => string;
  /** 可见行数；缺省用日期时间选择器那一档（9 行）。 */
  rows?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // 打开时把选中项滚到中间：60 行的分钟列不滚的话用户得自己找。
  useEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    el?.scrollIntoView?.({ block: "center" });
  }, [selected]);
  return (
    <div className="flex min-h-0 flex-col">
      <div className="mb-1 shrink-0 text-center text-[10.5px] text-faint">{label}</div>
      {/* 高度写死成「N 行」：这一列与日历**并排**，面板总高由日历决定
          （`useAnchoredPanel` 给的是整个面板的上限，不是这一列的上限）。
          用 `flex-1` 时它会跟着日历剩下的空隙走，日历行数一变（4~6 行）、
          可见行数就跟着跳——从 12 行掉到 8 行就是这么来的。固定 N 行之后
          查看体验是稳定的，超出的部分滚动。 */}
      <div
        ref={ref}
        className="dsh-scroll min-h-0 shrink-0 overflow-y-auto"
        style={{ width: TIME_COL_W, height: rows * 28 }}
      >
        {Array.from({ length: count }, (_, v) => (
          <button
            key={v}
            type="button"
            aria-selected={v === selected}
            onClick={() => onPick(v)}
            className={`mx-auto flex h-7 items-center justify-center rounded-md text-[11.5px] tabular-nums transition ${
              v === selected ? "bg-brand font-medium text-white" : "text-ink-2 hover:bg-panel-strong"
            }`}
            style={{ width: CELL }}
          >
            {format(v)}
          </button>
        ))}
      </div>
    </div>
  );
}
