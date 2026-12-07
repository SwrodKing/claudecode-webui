// 插件行：已安装列表与插件市场列表共用的一份外壳。
//
// 为什么要有这一份：这一页以前「已安装」是灰色小卡片 + 一排 ghost 文字按钮，
// 「可安装」是纯文字列表 + 一个「安装」按钮，两段长得像两个不同的界面拼在一起。
// 现在两处都是同一行：图标框 + 标题（可点开详情）+ 一行元信息 + 尾端动作。
//
// 整行可点（对齐 DSH 的 cardOpen）：标题按钮的伪元素铺满整行，尾端的开关 / 菜单
// 用 `z-10` 浮在它上面，所以点开关不会顺带打开详情。

import type { ReactNode } from "react";
import { IconPlugin } from "../../common/Icons";

/** 行内的小标签：版本 / 作用域 / 状态这类一句话。 */
const TAG_TONE = {
  neutral: "bg-panel-strong text-muted",
  warn: "bg-warn/10 text-warn",
  brand: "bg-brand-soft text-brand",
} as const;

export function PluginTag({
  children,
  tone = "neutral",
  title,
}: {
  children: ReactNode;
  tone?: keyof typeof TAG_TONE;
  title?: string;
}) {
  return (
    <span title={title} className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] leading-4 ${TAG_TONE[tone]}`}>
      {children}
    </span>
  );
}

/**
 * 一行插件。
 *
 * `title` 给了 `onOpen` 才可点：市场行也能点开详情（装之前先看组件清单是这一页的
 * 主要用途之一），但「安装」按钮自己吃掉点击，不会连带打开。
 */
export function PluginRow({
  title,
  titleTitle,
  tags,
  description,
  trailing,
  onOpen,
  openLabel,
}: {
  title: ReactNode;
  /** 悬停提示（完整 id 这类被截断后仍有用的信息）。 */
  titleTitle?: string;
  tags?: ReactNode;
  description?: ReactNode;
  trailing?: ReactNode;
  onOpen?: () => void;
  openLabel?: string;
}) {
  return (
    <li className="group relative -mx-2 flex items-start gap-3 rounded-xl px-2 py-2.5 transition hover:bg-panel/70">
      <span
        aria-hidden
        className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-line bg-panel/50 text-muted"
      >
        <IconPlugin size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          {onOpen ? (
            <button
              type="button"
              onClick={onOpen}
              aria-label={openLabel}
              title={titleTitle}
              className="max-w-full truncate text-left text-[13px] font-medium text-ink after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-brand/40"
            >
              {title}
            </button>
          ) : (
            <span title={titleTitle} className="max-w-full truncate text-[13px] font-medium text-ink">
              {title}
            </span>
          )}
          {tags}
        </div>
        {description && <div className="mt-0.5 text-[11.5px] leading-relaxed text-muted">{description}</div>}
      </div>
      {trailing && <div className="relative z-10 flex shrink-0 items-center gap-1.5">{trailing}</div>}
    </li>
  );
}
