// 入参正文的渲染层：把 `lib/toolInput.describeToolInput` 给出的纯数据画出来。
//
// 分家理由：**描述**（哪些字段该按命令 / 文件 / diff / 文本渲染）是纯函数、好单测；
// **渲染**要碰主题令牌、可点路径、语法高亮，只能留在组件里。放一个文件里也能写，
// 但那份纯函数会被 JSX 搅成没法测的一团。
//
// **两套配色**（`tone`）：
//   - `warn`（默认）：审批卡（`PermissionPanel`），琥珀色底配「待确认」语境；
//   - `neutral`：兜底工具卡片（`GenericCard`）的展开正文，与别的工具卡片同一套
//     主题令牌（`border-line` / `bg-canvas` / `text-faint`）。
// 结构与排版只有一份：两处各写一遍必然有一处漂移成「审批卡看得到、卡片里看不到」。
import { createContext, useContext, useMemo } from "react";
import type { DiffResult } from "../../lib/diff";
import type { InputPart, InputPill } from "../../lib/toolInput";
import { useT } from "../../lib/i18n";
import { Markdown } from "../common/Markdown";
import { CodeBlock } from "../common/CodeBlock";
import { CommandSource } from "../common/CommandSource";
import { IconSpark } from "../common/Icons";
import { ToolFileRow } from "../tools/ToolFileRow";

type Tone = "warn" | "neutral";

/** 一套配色里的全部类名（两档只换 token，不换结构）。 */
interface ToneSkin {
  /** 代码 / 命令 / JSON 那一层框。 */
  box: string;
  /** 字段标签小字。 */
  label: string;
  /** 值文本。 */
  text: string;
  /** 普通胶囊。 */
  pill: string;
  /** 「跳出沙箱」那种警示胶囊。 */
  pillWarn: string;
  /** 技能名那枚芯片。 */
  chip: string;
}

const SKINS: Record<Tone, ToneSkin> = {
  warn: {
    box: "rounded-xl border border-amber-200/60 bg-white dark:border-amber-900/40 dark:bg-black/40",
    label: "text-amber-700 dark:text-amber-400",
    text: "text-amber-900 dark:text-amber-200",
    pill: "bg-black/5 text-amber-800 dark:bg-white/10 dark:text-amber-300",
    pillWarn: "bg-amber-200/70 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200",
    chip: "bg-amber-100/70 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200",
  },
  neutral: {
    box: "rounded-xl border border-line bg-canvas",
    label: "text-faint",
    text: "text-ink-2",
    pill: "bg-panel-strong text-muted",
    pillWarn: "bg-amber-50 text-warn dark:bg-amber-950/30",
    chip: "bg-panel-strong text-ink-2",
  },
};

const ToneContext = createContext<Tone>("warn");

function useSkin(): ToneSkin {
  return SKINS[useContext(ToneContext)];
}

interface Props {
  /** 正文各块（`lib/toolInput.describeToolInput` 的产出）。 */
  parts: InputPart[];
  /** 配色：审批卡用 `warn`（默认），兜底卡片用 `neutral`。 */
  tone?: Tone;
  /** 覆盖外层容器的内边距：卡片正文常常已经自带一层 `px-3 py-2.5`。 */
  className?: string;
}

/** 入参正文。 */
export function InputBody({ parts, tone = "warn", className }: Props) {
  return (
    <ToneContext.Provider value={tone}>
      <div className={className ?? "space-y-2 px-3.5 pt-2"}>
        {parts.map((part) => (
          <PartView key={part.key} part={part} />
        ))}
      </div>
    </ToneContext.Provider>
  );
}

function PartView({ part }: { part: InputPart }) {
  const skin = useSkin();
  switch (part.kind) {
    case "plan":
      // 计划常常几十上百行：限高 + 内部滚动（外层卡片也限高，两层都写才不会撑破）。
      return (
        <div className={`thin-scroll max-h-60 overflow-y-auto p-3 ${skin.box}`}>
          <Markdown text={part.markdown} />
        </div>
      );

    case "skill":
      return <SkillView name={part.name} args={part.args} />;

    case "command":
      // 与 `BashCard` 的命令区同一套：`bg-cmd` 底色 + shellscript 着色 + `$` 提示符。
      // **命令不折行**（换行是语义：heredoc、`&&` 链），长命令横向滚。
      return (
        <div className={`overflow-hidden ${skin.box} bg-cmd`}>
          <pre className="cmd-scroll max-h-60 overflow-auto px-3 pt-2 pb-3 text-[11.5px] leading-relaxed text-cmd-ink">
            <code>
              <CommandSource command={part.command} />
            </code>
          </pre>
          {part.pills.length > 0 && (
            <div className="border-t border-line/70 px-3 py-1.5">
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
            preClassName={`mt-1 max-h-60 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] p-2.5 text-[11px] leading-relaxed ${skin.box} text-ink-2`}
          />
        </div>
      );

    case "text":
      return (
        <div className="flex flex-wrap items-baseline gap-x-1.5">
          <PartLabel text={part.label} />
          <span className={`min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-[11.5px] leading-relaxed ${skin.text}`}>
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
          <pre className={`mt-1 max-h-40 thin-scroll overflow-auto p-2.5 font-mono text-[11px] leading-relaxed text-ink-2 ${skin.box}`}>
            {part.json}
          </pre>
        </div>
      );
  }
}

/** 字段标签：一行小字。**不隐藏**——认不出的字段名本身就是可查的线索。 */
function PartLabel({ text }: { text: string }) {
  const skin = useSkin();
  return <span className={`shrink-0 text-[10.5px] ${skin.label}`}>{text}</span>;
}

function PillRow({ pills }: { pills: InputPill[] }) {
  const skin = useSkin();
  return (
    <div className="flex flex-wrap gap-1.5">
      {pills.map((p, i) => (
        <span
          key={`${p.label}-${i}`}
          className={`rounded-full px-2 py-0.5 text-[10.5px] ${
            // `warn` 那一档（跳出沙箱）用琥珀色：它是这次调用里唯一绕开常规约束的一环，
            // 混在同样灰度的说明里就等于没提示。
            p.tone === "warn" ? skin.pillWarn : skin.pill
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
  const skin = useSkin();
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
        <div className={`mt-1 max-h-60 thin-scroll overflow-auto py-1 font-mono text-[11px] leading-[1.6] ${skin.box}`}>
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
        <p className={`mt-1 text-[11.5px] ${skin.text}`}>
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
  const skin = useSkin();
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-mono text-[11.5px] ${skin.chip}`}>
          <IconSpark size={11} />
          {name}
        </span>
      </div>
      {args && (
        <div>
          <PartLabel text={t("参数", "Arguments")} />
          <p className={`mt-0.5 whitespace-pre-wrap break-words text-[11.5px] leading-relaxed ${skin.text}`}>{args}</p>
        </div>
      )}
    </div>
  );
}
