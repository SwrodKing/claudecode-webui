import { StateDot } from "../common/StateDot";
import type { ConversationStatus } from "../../lib/conversations";
import { conversationTime } from "../../lib/conversations";
import { conversationOrigins } from "../../lib/conversationOrigin";
import { useLocale, useT } from "../../lib/i18n";
import { conversationStatusLabel, relativeTime } from "../../lib/labels";
import type { ConversationInfo } from "../../transport/types";
import { HoverPreview } from "./HoverPreview";

/**
 * 侧栏会话的悬浮概览：标题 + 完整路径 + 时间/条数 + 状态。
 *
 * 参照 DSH：只回答「这是哪条对话、在哪、什么状态」，**不再显示最近一问一答**——
 * 正文摘要在列表上滑一下就能看出个大概，塞进卡片反而让概览变重、还多打一次接口。
 *
 * 状态（空闲 / 运行中 / 待审批 / 已完成 / 未运行）直接写进卡片里，行上因此不再挂
 * 原生 `title`——否则浏览器提示会和卡片各报一份，两张浮层叠在一起。
 */
export function ConversationPreview({
  anchor,
  conv,
  title,
  path,
  status,
  forkedFrom,
}: {
  anchor: HTMLElement;
  conv: ConversationInfo;
  title: string;
  /** 会话 cwd（完整路径）。 */
  path: string;
  status: ConversationStatus;
  /** 「分叉自」的原对话标题；不是分叉、或原对话已不在列表里时不传。 */
  forkedFrom?: string;
}) {
  const t = useT();
  const locale = useLocale();
  // 来源标记（机器人对话 / 自动化任务的对话）：与侧栏那一行同一份判定，
  // 但这里说全名（行上只有两枚 11px 图标）。
  const origins = conversationOrigins(conv, t);
  const dot = status === "approval" || status === "ongoing" || status === "done" ? status : "off";
  const meta = [relativeTime(conversationTime(conv), Date.now(), locale), t(`${conv.messages} 条消息`, `${conv.messages} messages`)]
    .filter(Boolean)
    .join(" · ");

  return (
    <HoverPreview anchor={anchor}>
      <p className="truncate text-[12.5px] font-medium text-ink">{title}</p>
      <p className="mt-0.5 truncate text-[10.5px] text-faint" title={path}>
        {path}
      </p>
      <p className="mt-0.5 truncate text-[10.5px] text-faint">{meta}</p>
      {/* 「分叉自」放在状态之前：它是「这条是哪来的」，比当前状态更接近标题的身份信息。
          标题本身只带一个编号后缀（列表里够短、不被截），完整来源在这里说清楚。 */}
      {forkedFrom && (
        <p className="mt-0.5 truncate text-[10.5px] text-faint" title={forkedFrom}>
          {t(`分叉自：${forkedFrom}`, `Forked from ${forkedFrom}`)}
        </p>
      )}
      {/* 来源（机器人 / 自动化任务）也放在状态之前，与「分叉自」同一段：
          行上只有 11px 的图标，完整说明在这里；两者可以同时有，各占一行。 */}
      {origins.map((o) => (
        <p key={o.kind} className="mt-0.5 truncate text-[10.5px] text-faint" title={o.name}>
          {o.label}
        </p>
      ))}
      <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted">
        <StateDot state={dot} size={9} />
        <span>{conversationStatusLabel(status, locale)}</span>
      </p>
    </HoverPreview>
  );
}
