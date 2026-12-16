// Git 面板顶部的错误条：一句人话 + 可执行的命令 + 可展开的原文。
//
// 为什么不是「原样显示 stderr」：git 的报错是给在终端里跑它的人写的——英文、带完整
// 路径、常常还有一句「去执行某条命令」。原样摆进面板时读中文界面的人要先翻译一遍，
// 而 `dubious ownership` 这种恰好是可操作的，关键那句却埋在中间（用户截图里的那条）。
//
// 三层信息，按「越往下越少人需要」排：
// ① 一句人话（`lib/gitIssue`）——多数人看完这句就知道该怎么办；
// ② 该执行的命令 + 复制（只有 `dubious` 有）——说了「怎么办」就得让用户能直接做；
// ③ 原文（折叠）——认不出种类时它是唯一线索，认得出时它用来搜更多资料。
import { useState } from "react";
import { useT } from "../../lib/i18n";
import { copyText } from "../../lib/clipboard";
import { gitIssueCommand, gitIssueText, type GitIssue } from "../../lib/gitIssue";
import { IconChevronDown, IconChevronRight, IconCopy } from "../common/Icons";

interface Props {
  /** 原始错误（`ApiError` 的 message，或本地拼的说明）。 */
  message: string;
  /** 后端分类过的故障；认不出时 null，此时只显示原文。 */
  issue: GitIssue | null;
  /** 可关掉时给一个回调（`gitError` 是接口状态，关不掉，所以它不传）。 */
  onDismiss?: (() => void) | undefined;
}

export function GitErrorBar({ message, issue, onDismiss }: Props) {
  const t = useT();
  const [detailOpen, setDetailOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const hint = issue ? gitIssueText(issue) : null;
  const command = issue ? gitIssueCommand(issue) : null;

  const copy = async () => {
    if (!command) return;
    if (await copyText(command)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div className="border-b border-line bg-danger/[0.05] px-2 py-1.5 text-[10.5px] leading-relaxed text-danger">
      <div className="flex items-start gap-2">
        {/* 有人话就说人话，原文退到「详情」里；认不出种类时只能说原文。 */}
        <span className="min-w-0 flex-1 break-words">{hint ?? message}</span>
        {onDismiss && (
          <button type="button" onClick={onDismiss} className="shrink-0 font-medium hover:underline">
            {t("知道了", "Dismiss")}
          </button>
        )}
      </div>

      {command && (
        <div className="mt-1 flex items-start gap-1.5">
          {/* 命令单独一行等宽显示：用户要把它整条复制走，夹在句子里抄错一个字就白试。 */}
          <code className="min-w-0 flex-1 select-all break-all rounded bg-danger/[0.08] px-1.5 py-1 font-mono text-[10px] text-ink-2">
            {command}
          </code>
          <button
            type="button"
            onClick={() => void copy()}
            className="shrink-0 rounded p-1 hover:bg-black/5"
            aria-label={t("复制命令", "Copy command")}
            title={t("复制命令", "Copy command")}
          >
            <IconCopy size={12} />
          </button>
        </div>
      )}
      {copied && <p className="mt-1 text-[10px] text-ok">{t("已复制", "Copied")}</p>}

      {/* 原文只在「有人话」时折叠：没人话时它已经在上面显示着，再折一次等于藏起来。 */}
      {hint && (
        <>
          <button
            type="button"
            onClick={() => setDetailOpen((open) => !open)}
            aria-expanded={detailOpen}
            className="mt-1 flex items-center gap-0.5 text-[10px] text-danger/75 hover:underline"
          >
            {detailOpen ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
            {t("Git 原始输出", "Raw Git output")}
          </button>
          {detailOpen && (
            <pre className="thin-scroll mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-danger/[0.06] px-1.5 py-1 font-mono text-[10px] text-danger/85 [overflow-wrap:anywhere]">
              {message}
            </pre>
          )}
        </>
      )}
    </div>
  );
}
