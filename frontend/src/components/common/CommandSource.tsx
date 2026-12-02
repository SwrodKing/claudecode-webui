// 命令行正文：终端绿底 + shellscript 语法着色。
//
// 为什么单独一个组件：命令区有两处布局（`BashCard` 的 flex 行「可滚的 pre +
// 独立的复制按钮」、`TopBar` 后台命令预览的限高 pre），两处都要的是同一份
// 「$ 提示符 + 着色后的命令」，塞进 `CodeBlock` 的 div 会打乱 flex 兄弟关系。
//
// **`curl` / `git` / `npx` 这些命令名是语法自己分出来的**：shiki 的 shellscript
// 语法把行首的词识别成 `entity.name.function`（→ `--shiki-token-function`），
// 选项与字符串各落到 `string` / `string-expression`。dsh 那边也是这样——它的
// `TerminalBlock` 命令行其实只是一段纯文本（`CommandText`，唯一的样式是
// `color: label-primary`），真正给 `curl` 上色的是同一个包的 `markdown/highlight`
// （shiki + CSS 变量主题）。所以这里不写任何「命令名」正则：手写一张命令名单，
// 认不出的工具就整行同色，而语法认得所有 shell。
//
// 基础色是**绿字**（`--c-cmd-ink`，白底深绿 / 黑底亮绿），靠 `.cmd-scroll` 里
// 把 `--shiki-foreground` 指过去实现：普通正文因此是绿的，而命令名、选项、字符串
// 各自保留调色板里的色相——这就是「整行绿 + `curl` 单独高亮」的由来。
import type { ReactNode } from "react";
import { HighlightedBody, useHighlighted } from "./CodeBlock";

interface Props {
  /** 命令原文（多行会原样保留换行与缩进）。 */
  command: string;
  /** 是否画 `$` 提示符（后台命令预览那种一行摘要不画）。 */
  prompt?: boolean;
  /** 流式 / 追加中的内容不做高亮（命令文本都是一次给全的，这里只留接口）。 */
  plain?: boolean;
}

/** 命令正文（不含 `<pre>`、不含滚动条样式）：调用方自己决定外框与滚动。 */
export function CommandSource({ command, prompt = true, plain = false }: Props): ReactNode {
  // 语言固定是 shellscript：这两处渲染的都是 shell 命令本身，没有「围栏标记」可读。
  // `plain` 时传 undefined 让它走纯文本分支（钩子必须无条件调用，所以是传参不是分支）。
  const lines = useHighlighted(command, plain ? undefined : "bash");
  return (
    <>
      {prompt && (
        // `$` 用同色相淡一档的绿：它是「这是命令」的记号，不该与命令正文抢读，
        // 也不该用主题色（陶土色和绿字并排是两个互不相干的强调色）。
        <span className="mr-1.5 select-none text-cmd-dim">$</span>
      )}
      {lines ? <HighlightedBody lines={lines} /> : command}
    </>
  );
}
