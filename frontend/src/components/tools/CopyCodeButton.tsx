// 代码块上的复制按钮（Bash 命令 / 命令输出 / Markdown 代码块）。
//
// 与 `chat/CopyButton` 的差别只在长相与回执：那个给气泡用，浅底、按钮右侧补一句
// 「已复制」；这里的按钮挤在代码块的语言带或折叠块的标题行里，一句话的回执会把
// 摘要挤走，所以回执改成图标换勾（`aria-label` 一起换，读屏也能听见）。
// 点击区域仍是 28px：手机上 14px 的图标没有更大的热区基本点不中。
//
// **只有一种色调**（`plain`）：代码块以前是写死的深色，这里才分 `dark` / `plain`
// 两档；现在代码块跟随主题（浅色浅灰、深色近黑），固定的白色图标在浅色底上等于
// 看不见，而跟着主题走的 `text-faint` 两档都读得出来。
import { useEffect, useRef, useState } from "react";
import { IconCheck, IconCopy } from "../common/Icons";
import { useT } from "../../lib/i18n";
import { copyText } from "../../lib/clipboard";

interface Props {
  text: string;
  /** 未复制时的可访问名（复制代码 / 复制命令 / 复制输出）。 */
  label: string;
}

export function CopyCodeButton({ text, label }: Props) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    if (!(await copyText(text))) return;
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1200);
  };

  const title = copied ? t("已复制", "Copied") : label;

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={title}
      title={title}
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-faint hover:bg-panel-strong hover:text-ink ${
        copied ? "text-brand" : ""
      }`}
    >
      {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
    </button>
  );
}
