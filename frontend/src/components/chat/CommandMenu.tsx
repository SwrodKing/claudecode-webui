// 输入框的 `/` 指令补全菜单。
//
// 纯展示：候选、高亮、说明都由 Composer 给，键盘也由它在 textarea 上仲裁
// （焦点始终留在 textarea，Tab/Enter/↑↓ 才拦得住）。这里只负责画出来并把点击转回去。
//
// 列表**不截断**：它就是「这个会话里有哪些指令」的答案，与 `+ → 指令` 看到的是同一份。
// 因此必须有滚动跟随——`max-h-56` 装不下几十条指令，不跟随的话键盘能选到看不见的行。
//
// 候选按「技能 / 内置指令」**分两段**（`lib/commands.commandKind`）：用户自己装的那几条
// 是他想找的，而 CLI 自带的三十多条内置命令混在一起时前者会被淹没。分组只影响渲染
// 顺序，不改变「有没有这一条」——`↑↓` 走的是渲染顺序，所以高亮仍然连续。

import { useEffect, useRef } from "react";
import { useT } from "../../lib/i18n";

export interface CommandRow {
  name: string;
  desc: string;
  argumentHint?: string;
  /** 技能（用户装的）还是 CLI 内置指令；只用于分段，不影响能不能选。 */
  kind: "skill" | "builtin";
}

interface Props {
  rows: CommandRow[];
  /** 高亮行的名字；空串 / 不在列表里时都是不亮。 */
  highlight: string;
  onHover: (name: string) => void;
  onPick: (name: string) => void;
}

/** 点行时不抢焦点：焦点一旦离开 textarea，键盘仲裁就断了。 */
const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();

/** 把候选按 kind 切成连续的几段（候选本身已经是「技能在前」排好的）。 */
function sectionsOf(rows: CommandRow[]): { kind: CommandRow["kind"]; rows: CommandRow[] }[] {
  const out: { kind: CommandRow["kind"]; rows: CommandRow[] }[] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    if (last && last.kind === row.kind) last.rows.push(row);
    else out.push({ kind: row.kind, rows: [row] });
  }
  return out;
}

export function CommandMenu({ rows, highlight, onHover, onPick }: Props) {
  const t = useT();
  const activeRef = useRef<HTMLButtonElement | null>(null);
  // 与 `@` 菜单同一条规矩：高亮走到可视区外面就把它滚进来（已经在视野里则不动）。
  useEffect(() => {
    const el = activeRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ block: "nearest" });
  }, [highlight, rows]);

  const sections = sectionsOf(rows);
  // 只有一档时不画标题：单独一行「指令」压在唯一一段候选上面，只是多占一行高度。
  const titled = sections.length > 1;
  const label = (kind: CommandRow["kind"]) =>
    kind === "skill" ? t("技能", "Skills") : t("指令", "Commands");
  return (
    // `role="listbox"`：与 `MentionMenu` 同一条理由——它既是候选列表的语义，
    // 也是应用级快捷键判定「有没有浮层挡着」的依据（见 `lib/shortcuts`）。
    <div role="listbox" className="mb-2 overflow-hidden rounded-xl border border-line bg-canvas shadow-soft">
      {/* `overflow-x-hidden` 不是多余的：只写 `overflow-y-auto` 时，按 CSS 规则另一轴会被
          算成 auto，于是长 argumentHint 一超宽整块列表就横着滚。这里只许纵向滚。 */}
      <div
        className="max-h-56 overflow-y-auto overflow-x-hidden p-1"
        aria-label={t("指令候选", "Command candidates")}
        // `group`（不是 `listbox`）：外层那一圈才是列表，这里是可滚动的内层；
        // 快捷键判据只认 `listbox`，内层用同一个 role 会让判据与语义都含糊。
        role="group"
      >
        {sections.map((section) => (
          <div key={section.kind}>
            {titled && (
              <div className="px-2.5 pb-0.5 pt-1.5 text-[10px] text-faint">{label(section.kind)}</div>
            )}
            {/* 标题是视觉元素，读屏拿不到它：把同一句话给到 `ul` 自己。
                不给的话分段只剩一串没有归属的名字，「哪几个是我装的」听不出来。 */}
            <ul aria-label={titled ? label(section.kind) : undefined}>
              {section.rows.map((row) => {
                // 高亮按名字记（`↑↓` 也用 `findIndex` 按名字找第一条）。这里可以放心
                // 只比名字：CLI 的 `initialize` 回包**不会**给出同名的两行——自装一个
                // 与内置同名的技能时它只回一行（描述换成技能自己的、带
                // `hostLineRunsOwn` 而不带 `builtin`，2.1.333 实测），所以「第一行」
                // 就是唯一那一行。CLI 的 schema 里 "Rows can share a name" 讲的是
                // schema 的通用能力，不是这个回包的实际形态，别照着它做去重。
                const active = row.name === highlight;
                return (
                  <li key={row.name}>
                    <button
                      type="button"
                      onClick={() => onPick(row.name)}
                      onMouseDown={keepFocus}
                      onMouseEnter={() => onHover(row.name)}
                      ref={active ? activeRef : undefined}
                      aria-current={active ? "true" : undefined}
                      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] ${
                        active ? "bg-panel-strong" : ""
                      }`}
                    >
                      {/* 指令名是主信息，永远完整；参数提示与说明吃剩余宽度，装不下就截断。 */}
                      <span className="shrink-0 font-mono font-medium text-ink">/{row.name}</span>
                      {row.argumentHint && (
                        <span className="min-w-0 shrink truncate text-faint">{row.argumentHint}</span>
                      )}
                      {row.desc && (
                        <span className="ml-auto min-w-0 flex-1 truncate text-right text-[11px] text-muted">
                          {row.desc}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2 border-t border-line px-2 py-1 text-[10px] text-faint">
        <span className="min-w-0 truncate">
          {t("↑↓ 选择 · Enter 填入 · Esc 关闭", "↑↓ select · Enter inserts · Esc closes")}
        </span>
      </div>
    </div>
  );
}
