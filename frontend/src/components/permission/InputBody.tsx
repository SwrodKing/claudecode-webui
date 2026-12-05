// 审批卡正文的渲染层：把 `lib/toolInput.describeToolInput` 给出的纯数据画出来。
//
// 分家理由：**描述**（哪些字段该按命令 / 文件 / diff / 文本渲染）是纯函数、好单测；
// **渲染**要碰主题令牌、可点路径、语法高亮，只能留在组件里。放一个文件里也能写，
// 但那份纯函数会被 JSX 搅成没法测的一团。
//
// 视觉口径与对话里的工具卡片一致（`CommandSource` 的命令区、`ToolFileRow` 的路径行、
// diff 的增删行配色）：同一份内容在「放行前」和「放行后」看到的是同一种长相。
import { useMemo } from "react";
import type { DiffResult } from "../../lib/diff";
import type { InputPart, InputPill } from "../../lib/toolInput";
import { useT } from "../../lib/i18n";
import { Markdown } from "../common/Markdown";
import { CodeBlock } from "../common/CodeBlock";
import { CommandSource } from "../common/CommandSource";
import { IconSpark } from "../common/Icons";
import { ToolFileRow } from "../tools/ToolFileRow";

/** 审批卡正文：`parts` 由调用方算好（纯数据，见 `lib/toolInput`）。 */
export function InputBody({ parts }: { parts: InputPart[] }) {
  return (
    <div className="space-y-2 px-3.5 pt-2">
      {parts.map((part) => (
        <PartView key={part.key} part={part} />
      ))}
    </div>
  );
}

function PartView({ part }: { part: InputPart }) {
  switch (part.kind) {
    case "plan":
      // 计划常常几十上百行：限高 + 内部滚动（外层卡片也限高，两层都写才不会撑破）。
      return (
        <div className="dsh-scroll max-h-60 overflow-y-auto rounded-xl border border-amber-200/60 bg-white p-3 dark:border-amber-900/40 dark:bg-black/40">
          <Markdown text={part.markdown} />
        </div>
      );

    case "skill":
      return <SkillView name={part.name} args={part.args} />;

    case "command":
      // 与 `BashCard` 的命令区同一套：`bg-cmd` 底色 + shellscript 着色 + `$` 提示符。
      // **命令不折行**（换行是语义：heredoc、`&&` 链），长命令横向滚。
      return (
        <div className="overflow-hidden rounded-xl border border-amber-200/60 bg-cmd dark:border-amber-900/40">
          <pre className="cmd-scroll max-h-60 overflow-auto px-3 pt-2 pb-3 text-[11.5px] leading-relaxed text-cmd-ink">
            <code>
              <CommandSource command={part.command} />
            </code>
          </pre>
          {part.pills.length > 0 && (
            <div className="border-t border-amber-200/60 px-3 py-1.5 dark:border-amber-900/40">
              <PillRow pills={part.pills} />
            </div>
          )}
        </div>
      );

    case "path":
      return (
        // `settled` 恒为 true：审批还没放行，磁盘上那份就是「此刻的内容」，
        // 问不到体积就是真的没有（详见 `ToolFileRow` 里对 `settled` 的说明）。
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <ToolFileRow path={part.path} diff={part.diff} />
        </div>
      );

    case "diff":
      return <DiffView label={part.label} diff={part.diff} />;

    case "code":
      return (
        <div>
          <PartLabel text={part.label} />
          <CodeBlock
            code={part.code}
            lang={part.lang}
            banner={false}
            frame={false}
            preClassName="mt-1 max-h-60 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl border border-amber-200/60 bg-white p-2.5 text-[11px] leading-relaxed text-ink-2 dark:border-amber-900/40 dark:bg-black/40"
          />
        </div>
      );

    case "text":
      return (
        <div className="flex flex-wrap items-baseline gap-x-1.5">
          <PartLabel text={part.label} />
          <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-[11.5px] leading-relaxed text-amber-900 dark:text-amber-200">
            {part.text}
          </span>
        </div>
      );

    case "pills":
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          <PartLabel text={part.label} />
          <PillRow pills={part.pills} />
        </div>
      );

    case "json":
      return (
        <div>
          <PartLabel text={part.label} />
          <pre className="mt-1 max-h-40 overflow-auto rounded-xl border border-amber-200/60 bg-white p-2.5 font-mono text-[11px] leading-relaxed text-ink-2 dark:border-amber-900/40 dark:bg-black/40">
            {part.json}
          </pre>
        </div>
      );
  }
}

/** 字段标签：一行小字。**不隐藏**——认不出的字段名本身就是可查的线索。 */
function PartLabel({ text }: { text: string }) {
  return <span className="shrink-0 text-[10.5px] text-amber-700 dark:text-amber-400">{text}</span>;
}

function PillRow({ pills }: { pills: InputPill[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {pills.map((p, i) => (
        <span
          key={`${p.label}-${i}`}
          className={`rounded-full px-2 py-0.5 text-[10.5px] ${
            // `warn` 那一档（跳出沙箱）用琥珀色：它是这次调用里唯一绕开常规约束的一环，
            // 混在同样灰度的说明里就等于没提示。
            p.tone === "warn"
              ? "bg-amber-200/70 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200"
              : "bg-black/5 text-amber-800 dark:bg-white/10 dark:text-amber-300"
          }`}
        >
          {p.label}
        </span>
      ))}
    </div>
  );
}

/** 行级 diff：增行绿、删行红、hunk 头灰底（与 `EditCard` 同一套配色）。 */
function DiffView({ label, diff }: { label: string; diff: DiffResult }) {
  const t = useT();
  const counts = useMemo(() => {
    const out: string[] = [];
    if (diff.added > 0) out.push(`+${diff.added}`);
    if (diff.removed > 0) out.push(`−${diff.removed}`);
    return out.join(" ");
  }, [diff]);
  const tone: Record<string, string> = {
    add: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300",
    del: "bg-rose-50 text-rose-800 dark:bg-rose-950/30 dark:text-rose-300",
    ctx: "text-ink-2",
    hunk: "bg-panel-strong text-muted",
  };
  return (
    <div>
      <div className="flex items-baseline gap-1.5">
        <PartLabel text={label} />
        {counts && <span className="text-[10.5px] text-faint">{counts}</span>}
      </div>
      {diff.lines.length > 0 ? (
        <div className="mt-1 max-h-60 overflow-auto rounded-xl border border-amber-200/60 bg-white py-1 font-mono text-[11px] leading-[1.6] dark:border-amber-900/40 dark:bg-black/40">
          {diff.lines.map((l, i) => (
            <div key={i} className={`flex ${tone[l.type]}`}>
              <span className="w-6 shrink-0 select-none text-center opacity-60">
                {l.type === "add" ? "+" : l.type === "del" ? "−" : l.type === "hunk" ? "" : " "}
              </span>
              <span className="whitespace-pre-wrap [overflow-wrap:anywhere] pr-3">{l.text || " "}</span>
            </div>
          ))}
        </div>
      ) : (
        // 只有计数、没有正文（`edits[]` / `NotebookEdit` 那种）：说清「改了多少行」
        // 就够，凭空画一片空白反而像渲染坏了。
        <p className="mt-1 text-[11.5px] text-amber-800 dark:text-amber-300">
          {t(`共改动 ${diff.added + diff.removed} 行`, `${diff.added + diff.removed} lines changed`)}
        </p>
      )}
    </div>
  );
}

/**
 * 技能审批的正文：只有技能名与参数。
 *
 * `description` 是**技能清单里那段说明**（实测 `claude-api` 那条 1000+ 字符），
 * 是「这个技能能干什么」的介绍，不是这次调用要执行什么；放行与否看的是**技能名**。
 * 铺开它会把卡片撑到浮层之外、把底部按钮挤掉（手机上就是「按钮被挤到了」）。
 * 它在 `describeToolInput` 里已经被整体吃掉，这里不会再收到。
 */
function SkillView({ name, args }: { name: string; args: string }) {
  const t = useT();
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 rounded-lg bg-amber-100/70 px-2 py-1 font-mono text-[11.5px] text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
          <IconSpark size={11} />
          {name}
        </span>
      </div>
      {args && (
        <div>
          <PartLabel text={t("参数", "Arguments")} />
          <p className="mt-0.5 whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-amber-900 dark:text-amber-200">
            {args}
          </p>
        </div>
      )}
    </div>
  );
}
