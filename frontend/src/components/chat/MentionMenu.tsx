// 输入框的 `@` 补全菜单：工作区文件/目录 + 「从飞牛选择」。
//
// 纯展示：候选、高亮、面包屑都由 `useMention` 给，键盘也由它仲裁（焦点始终留在
// textarea 里，这样 Enter/Tab 才能被统一拦截）。这里只负责画出来并把点击转回去。
// 行的形状对齐 DSH 的 `@` 菜单：图标 + 名字 +（不在当前层时）父目录，目录行右侧给
// 一个**右向箭头**——箭头是「点它进去」的动作，不是键位提示。以前那里写的是 `Tab`
// 键帽，与底栏「Tab 进入目录」重复，而且看起来像快捷键标签而不是按钮（用户误以为
// 那一列在说明按键）。键位只在底栏说一次。

import { useEffect, useRef } from "react";
import { FolderIcon, FileIcon } from "../common/FileIcon";
import { IconChevronRight, IconFolder } from "../common/Icons";
import { useT } from "../../lib/i18n";
import type { MentionCrumb } from "../../lib/mention";
import type { MentionRow } from "./useMention";

interface Props {
  rows: MentionRow[];
  crumbs: MentionCrumb[];
  highlight: number;
  loading: boolean;
  error: string | null;
  onHover: (index: number) => void;
  onPick: (index: number) => void;
  onDrill: (index: number) => void;
  onCrumb: (query: string) => void;
}

/**
 * 点行/点箭头时不抢焦点：焦点一旦离开编辑器，键盘仲裁与 `@` token 判定就断了。
 *
 * **`pointerdown` 与 `mousedown` 都要拦**（与 `common/Menu.useDismiss` 同一条规则）：
 * - 只拦 `mousedown` 的话，触屏与部分 WebView 不派发它，按下时浏览器照样把焦点从
 *   输入框移走——用户报的「点目录的进入按钮，选择器就关了」就是这么来的：
 *   焦点一走，Lexical 的选区就不再指向编辑器，`mentionAt(text, caret)` 拿不到 token，
 *   菜单随之收起（正文其实已经换成 `@docs/`，看起来像「点了没用」）；
 * - 只拦 `pointerdown` 也不行：老 WebKit 没有 PointerEvent。
 *
 * `preventDefault` 是这里的全部手段：按钮自己的 `click` 不受影响。
 */
const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();

export function MentionMenu({
  rows,
  crumbs,
  highlight,
  loading,
  error,
  onHover,
  onPick,
  onDrill,
  onCrumb,
}: Props) {
  const t = useT();
  const activeRef = useRef<HTMLLIElement | null>(null);
  // ↑↓ 把高亮移到列表外面时，列表要跟着把它滚进视野（block: "nearest" 是「只滚到
  // 刚好可见」，已经在视野里就一动不动）。jsdom 里没有 scrollIntoView，要判一下。
  useEffect(() => {
    const el = activeRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ block: "nearest" });
  }, [highlight, rows]);
  // 一条文件候选都没有（也没有飞牛那一行）时才是「没有匹配」：飞牛行本身算一条内容。
  const noFiles = rows.every((row) => row.kind === "fnos");
  return (
    // `role="listbox"`：两个用途。① 读屏把它念成一个可上下选的候选列表；
    // ② 应用级快捷键（`lib/shortcuts.shortcutDomContext`）按 role 判「有没有浮层
    // 挡着」——候选开着时按 `Mod+Alt+N`，用户要的是关掉候选，不是把对话切走。
    <div role="listbox" className="mb-2 overflow-hidden rounded-xl border border-line bg-canvas shadow-soft">
      {crumbs.length > 0 && (
        <div className="flex flex-wrap items-center gap-0.5 border-b border-line px-2 py-1 text-[10.5px] text-muted">
          <button
            type="button"
            onClick={() => onCrumb("")}
            onPointerDown={keepFocus} onMouseDown={keepFocus}
            className="rounded px-1 py-0.5 hover:bg-panel-strong hover:text-ink"
          >
            {t("工作区", "Workspace")}
          </button>
          {crumbs.map((crumb) => (
            <span key={crumb.query} className="flex items-center gap-0.5">
              <span className="text-faint">/</span>
              <button
                type="button"
                onClick={() => onCrumb(crumb.query)}
                onPointerDown={keepFocus} onMouseDown={keepFocus}
                className="max-w-[10rem] truncate rounded px-1 py-0.5 hover:bg-panel-strong hover:text-ink"
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </div>
      )}

      <ul className="thin-scroll max-h-56 overflow-y-auto p-1" aria-label={t("文件引用候选", "File reference candidates")}>
        {!loading && noFiles && (
          <li className="px-2 py-1.5 text-[11px] text-faint">{t("没有匹配的文件", "No matching files")}</li>
        )}
        {rows.map((row, index) => {
          const active = index === highlight;
          return (
            <li key={row.kind === "fnos" ? "fnos" : row.path} ref={active ? activeRef : undefined}>
              <div
                onMouseEnter={() => onHover(index)}
                className={`flex items-center gap-1 rounded-lg ${active ? "bg-panel-strong" : ""}`}
              >
                <button
                  type="button"
                  onClick={() => onPick(index)}
                  onPointerDown={keepFocus} onMouseDown={keepFocus}
                  aria-current={active ? "true" : undefined}
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] text-ink"
                  title={row.kind === "fnos" ? undefined : row.path}
                >
                  {row.kind === "fnos" ? (
                    <IconFolder size={13} className="shrink-0 text-muted" />
                  ) : row.kind === "dir" ? (
                    <FolderIcon size={13} className="shrink-0" />
                  ) : (
                    <FileIcon name={row.name} size={13} className="shrink-0" />
                  )}
                  <span className="min-w-0 truncate font-mono">
                    {row.kind === "fnos" ? t("从飞牛选择…", "Choose in fnOS…") : row.name}
                    {row.kind === "dir" ? "/" : ""}
                  </span>
                  {row.kind === "fnos" ? (
                    <span className="ml-auto shrink-0 text-[10px] text-faint">
                      {t("飞牛文件选择器", "fnOS file picker")}
                    </span>
                  ) : (
                    row.location !== undefined && (
                      <span className="ml-auto min-w-0 max-w-[45%] truncate text-[10px] text-faint">{row.location}</span>
                    )
                  )}
                </button>
                {row.kind === "dir" && (
                  // 箭头是**动作**不是提示：颜色取 `text-muted`（不是最淡的 `text-faint`），
                  // 否则浅色下淡到看不出可点。固定 18×18 的方形热区（对齐 DSH 的
                  // `.drill`），图标本身 13px——热区太小的话鼠标要瞄准才能点中。
                  // hover 底色用 `line` 而不是 `panel-strong`：高亮行本身就是
                  // `panel-strong` 底，用它做 hover 色在那一行上完全看不出来。
                  <button
                    type="button"
                    onClick={() => onDrill(index)}
                    onPointerDown={keepFocus} onMouseDown={keepFocus}
                    aria-label={t(`进入 ${row.name}`, `Open ${row.name}`)}
                    title={t("进入这个目录", "Open this folder")}
                    className="mr-1 inline-grid h-[18px] w-[18px] shrink-0 place-items-center rounded text-muted hover:bg-line hover:text-ink"
                  >
                    <IconChevronRight size={13} />
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <div className="flex items-center gap-2 border-t border-line px-2 py-1 text-[10px] text-faint">
        {error ? (
          <span className="min-w-0 truncate text-danger">
            {t(`补全失败：${error}`, `Completion failed: ${error}`)}
          </span>
        ) : (
          <span className="min-w-0 truncate">
            {loading
              ? t("加载中…", "Loading…")
              : t("↑↓ 选择 · Tab 进入目录 · Enter 引用 · Esc 关闭", "↑↓ select · Tab opens a folder · Enter references · Esc closes")}
          </span>
        )}
      </div>
    </div>
  );
}
