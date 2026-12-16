// 上游 / 网关的 API 报错卡片。
//
// 为什么单独一个组件：同一条报错会从两条路进来——CLI 包装的 `isApiErrorMessage`
// assistant 消息（`MessageList`）与 `result` 的失败原因（`ResultBar`）。两处都得按同一
// 样式渲染，否则「同一个错在界面上的样子取决于它是从哪条帧来的」。
//
// 解析与分类在 `lib/apiError`（纯函数、有单测）：这里只负责把字段摆出来。**不把整段
// JSON 当正文**——`msg` 才是给人看的那句话，`requestId` 是报障时要给的，`resetAt` 决定
// 什么时候能重试。
//
// 三处借鉴自 DSH（见 docs/pitfalls/frontend-streaming.md）：
//   ① 按类别给一句「该怎么办」，而不是只把上游原话摆出来；
//   ② 限流的等待时间用**相对量**（「约 42 分钟后」），不用服务端给的绝对时刻——
//      跨设备时钟不可信，DSH 的倒计时也锚在浏览器渲染时刻；
//   ③ 认证类错误不显示上游原文（防凭据回显），由 `lib/apiError` 清空。

import { useEffect, useState } from "react";
import { IconAlert, IconChevronRight } from "../common/Icons";
import { CopyButton } from "./CopyButton";
import { useLocale, useT } from "../../lib/i18n";
import { parseApiError, type ApiErrorKind } from "../../lib/apiError";
import type { ReactNode } from "react";
import type { Locale } from "../../lib/i18n";

/**
 * 每一类错误「该怎么办」。
 *
 * 这是分类的全部意义：同一句「Request rejected」对认证失败、限流、上下文超限的处置
 * 完全不同。文案只写**用户此刻能做的那一件事**，不解释原理。
 */
function adviceOf(kind: ApiErrorKind, t: (zh: string, en?: string) => string): string | undefined {
  switch (kind) {
    case "auth":
      return t("检查 API 密钥 / 账号权限后重试", "Check the API key or account permissions, then retry");
    case "quota":
      return t("配额已用尽：换个模型或补充额度后重试", "Quota exhausted: switch models or top up, then retry");
    case "rate_limit":
      return t("请求太频繁：等一会儿再发，或换用其他模型", "Too many requests: wait a moment or switch models");
    case "context":
      return t("上下文超长：先压缩对话或开一条新对话", "Context too long: compact the conversation or start a new one");
    case "server":
      return t("上游服务异常：稍后重试", "Upstream service error: retry later");
    case "network":
      return t("网络 / 代理不通：检查网络与代理设置", "Network or proxy unreachable: check your network and proxy settings");
    default:
      return undefined;
  }
}

/** 剩余时长的说法：`约 42 分钟` / `约 3 小时` / `约 2 天`。 */
function remainingLabel(ms: number, locale: Locale): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (locale === "en") {
    if (min < 60) return `about ${min} min`;
    const hours = Math.round(min / 60);
    if (hours < 48) return `about ${hours} h`;
    return `about ${Math.round(hours / 24)} days`;
  }
  if (min < 60) return `约 ${min} 分钟`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `约 ${hours} 小时`;
  return `约 ${Math.round(hours / 24)} 天`;
}

/**
 * 距离 `resetAt` 还有多久（毫秒）。
 *
 * 用 `useState` + 定时器而不是每次渲染现算 `Date.now()`：**渲染必须是纯的**，
 * 而且倒计时得自己走。30 秒一跳足够——这里报的是分钟级的量，秒级刷新只是白耗渲染。
 * `resetAt` 已过或没有时返回 `undefined`（不显示这一行，而不是显示「0 分钟」）。
 */
function useRemaining(resetAt: number | undefined): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (resetAt === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [resetAt]);
  if (resetAt === undefined) return undefined;
  const left = resetAt - now;
  return left > 0 ? left : undefined;
}

/** 一个字段一行：左边标签、右边值。值可能很长（requestId），要能折行。 */
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-1.5">
      <span className="shrink-0 text-faint">{label}</span>
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

/**
 * 上游 / 网关报错卡片。
 *
 * **默认折叠，整张卡只留一行**：`▸ ⚠ 上游报错 · HTTP 429 · 6004 · Request rejected (429)`。
 * 网关报错的正文动辄四五行（几行英文 + 几行中文 + 请求 id），摊在对话里会把上下文挤掉；
 * 而把它读了几遍的用户看一眼状态码 / 业务码就知道该怎么办（429 = 等一会儿、401 = 换密钥）。
 * 所以要读原话、建议、重试等待、请求 id、原始响应，点一下展开。
 *
 * 折叠状态是组件内部的 `useState`、**不进 store**：它是「这一次看」的偏好，跨设备、
 * 跨回放同步一份展开状态只会让刷新之后某张卡莫名其妙是开的。
 */
export function ApiErrorCard({
  text,
  status,
  defaultOpen = false,
  dense,
}: {
  text: string;
  /** 调用方已知的 HTTP 状态码（设置页的探测回包里有，正文里没有信封）。 */
  status?: number;
  /**
   * 默认展开。
   *
   * 只有设置页的「验证模型」用它：那里点验证就是为了看这条失败的细节，还要再点一次
   * 才算看到结果。对话里一律折叠（默认 false）。
   */
  defaultOpen?: boolean;
  /**
   * 紧凑档：设置页的提供商卡片里用。
   *
   * 那里一行只有 10–11px 的字、宽度也只有对话区的一半，对话版的内边距与字级
   * （`chat-secondary` 跟着对话字号设置走）放进去会显得又大又空。
   * **只调尺寸，不调配色与结构**：两处看同一张卡片才能"同一类错长得一样"。
   */
  dense?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const info = parseApiError(text, { status });
  const remaining = useRemaining(info.resetAt);
  const [open, setOpen] = useState(defaultOpen);
  // 人话优先取载荷里的 `msg` / `message`；没有就退回冒号后面那句。认证类错误两者都被
  // `parseApiError` 清空了（防凭据回显），这里由建议文案顶上。
  const advice = adviceOf(info.kind, t);
  const body = info.message ?? info.headline;
  /**
   * 要不要再折一份原始 JSON。
   *
   * 只有**解析出了载荷、却认不出人话**时才给：那种半认识的形状（新网关换了字段名）
   * 除了原文没有别的线索。反过来，字段都摆出来了还给一份原文只是噪音。认证类错误
   * 一律不给——`payload` 已被清空。
   */
  const showRaw = info.payload !== undefined && info.message === undefined;

  return (
    <div
      className={
        dense
          ? "flex flex-col gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1.5 text-[10.5px] leading-relaxed text-danger dark:border-rose-900/60 dark:bg-rose-950/30"
          : "flex flex-col gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 chat-secondary text-danger dark:border-rose-900/60 dark:bg-rose-950/30"
      }
    >
      {/* 标题行就是开关：整行都能点（触屏上小箭头太难命中）。标题行里的内容全部是
          「不展开也该看到」的那部分，所以放在按钮里；展开区里才是长文本与可选动作。 */}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start gap-1.5 text-left"
      >
        {/* 收起＝朝右（「这里还有东西」），展开＝朝下。与 `Collapsible` 的紧凑档同一套。 */}
        <IconChevronRight
          size={dense ? 11 : 13}
          className={`mt-0.5 shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`}
        />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <IconAlert size={dense ? 12 : 15} className="shrink-0" />
          <span className="font-medium">{t("上游报错", "Upstream error")}</span>
          {info.status !== undefined && (
            <span
              className={`rounded-full bg-rose-100 px-1.5 py-0.5 font-mono tabular-nums dark:bg-rose-900/50 ${dense ? "text-[9.5px]" : "chat-tertiary"}`}
            >
              HTTP {info.status}
            </span>
          )}
          {info.code !== undefined && (
            <span className={`rounded-full bg-rose-100 px-1.5 py-0.5 font-mono dark:bg-rose-900/50 ${dense ? "text-[9.5px]" : "chat-tertiary"}`}>
              {info.code}
            </span>
          )}
          {/* 冒号后面那半句（`Request rejected (429)`）。展开时它若与正文是同一句就不挂，
              避免同一句话显示两遍；**收起时正文不渲染，它就是这一行里唯一的原因**，
              所以照挂——`API Error: Unable to connect …` 这类没有载荷的报错只剩它。 */}
          {info.headline && (info.headline !== body || !open) && (
            <span className="min-w-0 text-muted [overflow-wrap:anywhere]">{info.headline}</span>
          )}
        </span>
      </button>

      {open && (
        <div className={`flex flex-col gap-1.5 ${dense ? "" : "pl-[19px]"}`}>
          {body && <p className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-danger">{body}</p>}

          {advice && <p className={`min-w-0 text-muted ${dense ? "text-[10px]" : "chat-tertiary"}`}>{advice}</p>}

          {(remaining !== undefined || info.requestId !== undefined) && (
            <div className={`flex flex-col gap-0.5 text-muted ${dense ? "text-[10px]" : "chat-tertiary"}`}>
              {remaining !== undefined && (
                // 报**相对量**：服务端给的 `resetAt` 是绝对时刻，两台设备时钟差几分钟就会
                // 显示成两个不同的「几点重置」，而「还要等多久」对两边都成立。
                <Field label={t("可重试", "Retry in")}>
                  <span className="tabular-nums">{remainingLabel(remaining, locale)}</span>
                </Field>
              )}
              {info.requestId !== undefined && (
                <Field label={t("请求 ID", "Request ID")}>
                  <span className="inline-flex max-w-full items-center gap-0.5">
                    <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{info.requestId}</span>
                    <CopyButton text={info.requestId} label={t("复制请求 ID", "Copy request ID")} />
                  </span>
                </Field>
              )}
            </div>
          )}

          {/* 见 `showRaw` 的说明：只有「认出了载荷、认不出人话」才给这个入口。 */}
          {showRaw && (
            <details className="min-w-0">
              <summary className={`cursor-pointer text-faint ${dense ? "text-[10px]" : "chat-tertiary"}`}>
                {t("原始响应", "Raw response")}
              </summary>
              <pre
                className={`mt-1 max-h-48 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-lg bg-rose-100/60 px-2 py-1.5 font-mono leading-relaxed text-muted dark:bg-rose-900/30 ${dense ? "text-[10px]" : "chat-tertiary"}`}
              >
                {info.raw}
              </pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
