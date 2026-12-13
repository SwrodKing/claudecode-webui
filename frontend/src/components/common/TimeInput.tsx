// 24 小时制的「时:分」选择器（自绘，不用原生 `<input type="time">`）。
//
// 与 `DateTimeInput` 同一套弹层设施与同一套列渲染（`TimeColumn` 从那边共用）：
// 原生 `<time>` 的显示格式由浏览器 locale 决定，`lang` / `hour12` 都改不了——
// 中文界面在英文 locale 的浏览器里会显示成 `09:00 AM`，而自动化任务的规则摘要
// 写的是 `每天 09:00`，两处对不上时用户会以为时间没存上。
//
// 值一律是**本地墙上时间** `HH:mm`（与 `<input type="time">` 同一个契约），
// 调用方既有的 `defaultRule` / `ruleSummary` 不用改。

import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { POPUP_PANEL, PORTAL_ATTR, useAnchoredPanel, useDismiss } from "./Menu";
import { IconChevronDown } from "./Icons";
import { useT } from "../../lib/i18n";
import { TimeColumn, TIME_COL_W } from "./DateTimeInput";

/**
 * 这一档面板可见几行。
 *
 * 比日期时间选择器的 9 行矮一档（7 行 = 196px）：那边的高度由日历决定，这里只有
 * 两列数字，9 行会让一块「选个时间」的面板比触发它的表单还高。
 */
const ROWS = 7;
const PANEL_WIDTH = TIME_COL_W * 2 + 16 + 12;
const PANEL_HEIGHT = 8 + 20 + ROWS * 28 + 46;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `HH:mm` → 时 / 分；解析不出来返回 undefined。 */
export function splitTimeValue(value: string): { hh: number; mm: number } | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return undefined;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh > 23 || mm > 59) return undefined;
  return { hh, mm };
}

export interface TimeInputProps {
  /** 本地墙上时间 `HH:mm`（空串表示没值）。 */
  value: string;
  onChange: (next: string) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}

export function TimeInput({ value, onChange, ariaLabel, disabled = false, className = "" }: TimeInputProps) {
  const t = useT();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const open = anchor !== null;
  useDismiss(open, panelRef, anchor, () => setAnchor(null));
  const pos = useAnchoredPanel(anchor, open, PANEL_WIDTH, PANEL_HEIGHT, "start");

  const parsed = splitTimeValue(value);
  const hh = parsed?.hh ?? 0;
  const mm = parsed?.mm ?? 0;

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
        <span className={parsed ? "" : "text-faint"}>{parsed ? `${pad(hh)}:${pad(mm)}` : t("选择时间", "Pick time")}</span>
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
            // 面板会落在 `position: fixed` 的默认位置（视口左上角附近），看起来
            // 像「点了没反应」——触发器在页面下方时尤其明显（截图报过）。
            style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: PANEL_WIDTH, maxHeight: pos.maxHeight }}
          >
            <div className="flex min-h-0 flex-1 gap-1">
              <TimeColumn
                label={t("时", "Hr")}
                count={24}
                rows={ROWS}
                selected={hh}
                onPick={(v) => onChange(`${pad(v)}:${pad(mm)}`)}
                format={(v) => pad(v)}
              />
              <TimeColumn
                label={t("分", "Min")}
                count={60}
                rows={ROWS}
                selected={mm}
                onPick={(v) => onChange(`${pad(hh)}:${pad(v)}`)}
                format={(v) => pad(v)}
              />
            </div>
            <div className="mt-1.5 flex shrink-0 items-center justify-between border-t border-line pt-1.5">
              <button
                type="button"
                onClick={() => {
                  const n = new Date();
                  onChange(`${pad(n.getHours())}:${pad(n.getMinutes())}`);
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
