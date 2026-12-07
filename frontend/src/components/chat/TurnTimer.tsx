// 回合进行中的计时行（对齐 DSH 底部那句「少女祈祷中 + 已进行时间」）。
//
// 只在 busy 时出现，位置在输入框正上方：用户盯着「到底跑了多久」的时候，
// 眼睛本来就在输入区附近。计时文字不做呼吸/闪烁（前端规范只允许循环动画表达
// 「正在干活」，不要装饰性动画），只按整秒跳动。
//
// 左边那颗标记是**翻书**（`common/BookLoader`），不是进度环：这一行旁边就是
// 「少女祈祷中」——等待被比作读一本书，翻页比转圈更贴这句话。翻一页之后静止
// 三秒，不做持续摆动（见 BookLoader 的注释）。
//
// 沉默提示：超过 SILENT_WARN_MS 没收到任何 CLI 帧（正文/思考/工具/结果/审批都没有），
// 在计时后面补一句「上游 32s 没有响应」。CLI 在一个字节都不回的那段时间里什么都不发，
// 没有这句话时「模型在长考」与「上游已经不回了」在界面上一模一样，用户只能干等到
// 后端注入的 60 秒字节流空闲阈值判死（见 lib/silence 与 settings.Env）。
//
// **但「没帧」不等于「上游没声」**：压缩与 hook 是 CLI 自己在本地跑活，压根不等上游。
// 手动 `/compact` 实测 25.3 秒只发一条 `status: compacting` 就没了声音，而 CLI 自己的
// 压缩心跳是 30 秒一次——15 秒阈值必然在中间误报「上游 18s 没有响应」（截图复现过）。
// 所以那两档要换成「正在压缩上下文」「hook X 正在跑」，判据见 lib/localWork。
import { useEffect, useState } from "react";
import { BookLoader } from "../common/BookLoader";
import { formatElapsed } from "../../lib/elapsed";
import { hasLocalWork } from "../../lib/localWork";
import { isSilentLongEnough, silentFor, silentSeconds } from "../../lib/silence";
import { formatTokens } from "../../lib/usage";
import { useWaitLabel } from "../../lib/waitLabel";
import { lastSound, localWork } from "../../store/liveState";
import { useT } from "../../lib/i18n";

interface Props {
  /** 本回合开始时间（毫秒时间戳）；0 表示不知道起点，不渲染。 */
  startedAt: number;
  /** 当前会话 id：用它读「最近一次有声」的时间。 */
  sessionId?: string | null;
  /**
   * 此刻是否在等上游（没有工具在跑）。
   *
   * 本地命令、子代理、MCP 调用都在自己这边耗时间，CLI 那时本来就不会产生上游帧——
   * 只看「最后一条帧」的话，一个跑满 3 分钟的 bash 会被误报成「上游 180s 没有响应」。
   */
  watchSilence?: boolean;
  className?: string;
}

export function TurnTimer({ startedAt, sessionId = null, watchSilence = true, className = "" }: Props) {
  const t = useT();
  // 文案可以在「设置 → 通用」最底部换成自己的（`lib/waitLabel`）：空串 = 内置那句。
  const custom = useWaitLabel();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    // 空闲时（startedAt=0）组件不渲染，也不该留一个每秒 setNow 的定时器：
    // 那会让打开着的对话页在什么都没发生时每秒重渲染一次。
    if (!startedAt) return;
    // 先对齐一次再开定时器：从「暂停在别的对话」切回来时不会先显示旧秒数。
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  if (!startedAt) return null;
  // 沉默时长从「本回合起点」与「最后一次有声」里取更晚的那个：刚发出 prompt 时
  // 还没有帧，沉默就该从发出那一刻开始算，而不是沿用上一轮的旧时间。
  const silent = silentFor(now, lastSound(sessionId), startedAt);
  // CLI 自己在跑活（压缩 / hook）时，那段时间本来就不该有上游字节：
  // 说「正在压缩上下文」是事实，说「上游 Ns 没有响应」是误报。
  const work = localWork(sessionId);
  const localBusy = hasLocalWork(work);
  const warn = watchSilence && !localBusy && isSilentLongEnough(silent);
  const note = localBusy
    ? work.compacting
      ? // `compact_output_chars` 在涨就说明摘要真的在写（CLI 的原话）；它只用来让
        // 这句话带上一个会动的数字，不涨时什么都不说明，所以没有数字就不写。
        work.compactChars > 0
        ? t(
            `正在压缩上下文 · 已写 ${formatTokens(work.compactChars)} 字`,
            `Compacting · ${formatTokens(work.compactChars)} chars written`,
          )
        : t("正在压缩上下文", "Compacting the conversation")
      : // 显示的是 hook 的名字（`PostToolUse:Read`），不是它那次运行的 UUID——
        // 一串 `19d74da8-…` 对用户没有任何意义。
        t(`hook ${work.hooks[0].name} 正在跑`, `hook ${work.hooks[0].name} is running`)
    : warn
      ? t(`上游 ${silentSeconds(silent)}s 没有响应`, `no response from upstream for ${silentSeconds(silent)}s`)
      : "";
  return (
    // 这一行整条用主题色（文案 / 秒数 / 状态提示一起）：它表达的是「这一轮还在跑」，
    // 灰细字在深色底上几乎看不见，读起来像一条排版残渣。别把秒数和提示再退回
    // `text-muted` / `text-faint`——同一行里三种灰度只会让人以为是三块不同的信息。
    <div className={`flex items-center gap-1.5 chat-tertiary text-brand ${className}`}>
      <BookLoader size={16} />
      <span className="min-w-0 truncate">{custom || t("少女祈祷中", "Waiting on Claude")}</span>
      <span className="font-mono tabular-nums">{formatElapsed(now - startedAt)}</span>
      {note && <span className="shrink-0 truncate">· {note}</span>}
    </div>
  );
}
