import { useMemo } from "react";
import { Collapsible } from "../common/Collapsible";
import { CodeBlock } from "../common/CodeBlock";
import { IconFile, IconWrench } from "../common/Icons";
import type { ToolItem } from "../../lib/model";
import { toolLabel } from "../../lib/tools";
import { languageForPath } from "../../lib/highlight";
import { useT } from "../../lib/i18n";
import { CopyCodeButton } from "./CopyCodeButton";
import { ToolFileRow, useToolSessionId } from "./ToolFileRow";
import { fileToolDiff } from "../../lib/diff";
import { imageSrcOf } from "../../lib/imageRef";
import { toolPathOf } from "../../lib/filePath";
import { ToolImages } from "./ToolImages";
import { ToolShell } from "./ToolShell";

/**
 * MultiEdit：入参是 `edits: [{old_string,new_string}]`，没有 `structuredPatch`。
 *
 * 把每一段拆成自己的 del/add 行，段与段之间加一条分隔（否则前后两段会连成一片，
 * 看起来像一次改了十行）。读不懂的入参退回兜底文案，不猜。
 */
export function MultiEditBody({ item }: { item: ToolItem }) {
  const t = useT();
  const edits = useMemo(() => {
    const raw = (item.input as { edits?: unknown } | null | undefined)?.edits;
    if (!Array.isArray(raw)) return [];
    const out: Array<{ old: string; next: string }> = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const { old_string: oldStr, new_string: newStr } = entry as Record<string, unknown>;
      if (typeof oldStr === "string" && typeof newStr === "string") out.push({ old: oldStr, next: newStr });
    }
    return out;
  }, [item.input]);

  if (edits.length === 0) {
    return (
      <div className="px-3 py-2.5">
        <Collapsible title={t("变更内容", "Changes")} summary={t("没有读到编辑内容", "No edits")}>
          <pre className="-mr-3 thin-scroll overflow-x-auto pr-3 chat-secondary">{item.result ?? t("（等待结果）", "(waiting for result)")}</pre>
        </Collapsible>
      </div>
    );
  }

  return (
    <>
      <div className="max-h-80 thin-scroll overflow-auto py-1 font-mono chat-secondary leading-[1.6]">
        {edits.map((edit, index) => (
          <div key={index} className={index > 0 ? "border-t border-line/70 pt-1" : undefined}>
            {edit.old.split("\n").map((line, i) => (
              <div key={`old-${i}`} className="flex bg-rose-50 text-rose-800 dark:bg-rose-950/30 dark:text-rose-300">
                <span className="w-6 shrink-0 select-none text-center opacity-60">−</span>
                <span className="whitespace-pre-wrap [overflow-wrap:anywhere] pr-3">{line || " "}</span>
              </div>
            ))}
            {edit.next.split("\n").map((line, i) => (
              <div
                key={`new-${i}`}
                className="flex bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300"
              >
                <span className="w-6 shrink-0 select-none text-center opacity-60">+</span>
                <span className="whitespace-pre-wrap [overflow-wrap:anywhere] pr-3">{line || " "}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {item.images && item.images.length > 0 && (
        <div className="border-t border-line px-3 py-2">
          <ToolImages item={item} />
        </div>
      )}
    </>
  );
}

/** 批量编辑的路径行：增删行数按所有段相加（与紧凑行共用 `fileToolDiff`）。 */
export function MultiEditCard({ item }: { item: ToolItem }) {
  const t = useT();
  const diff = useMemo(() => fileToolDiff(item), [item]);
  const path = toolPathOf(item.input);
  return (
    <ToolShell
      item={item}
      icon={<IconWrench size={14} />}
      title={toolLabel(item.name, t)}
      subtitle={path ? <ToolFileRow path={path} diff={diff} settled={item.doneAt !== undefined} /> : undefined}
    >
      <MultiEditBody item={item} />
    </ToolShell>
  );
}

/**
 * Read：标题行给「读了哪个文件」+ 体积，正文给读到的内容。
 *
 * 没有专属卡片时它走 `GenericCard`——那一行只有「读取文件」四个字，读的是哪个文件
 * 要去展开参数里的 JSON 才看得到（DSH 的 read row 直接把 path 摆在行上）。
 * 正文优先用结构化结果里的行号窗口；拿不到就退回文本结果。
 */
export function ReadBody({ item }: { item: ToolItem }) {
  const t = useT();
  const text = item.result ?? "";
  // 语法按**文件路径**推断（`main.go` → Go、`README.md` → Markdown）：Read 的结果
  // 就是一份文件正文，围栏那条「模型自己写了语言标记」的路在这里没有——不推断的话
  // 读什么代码都是灰字一片。
  const lang = languageForPath(toolPathOf(item.input) ?? "");
  return (
    <div className="space-y-2 px-3 py-2.5">
      <Collapsible
        title={t("读取内容", "Contents")}
        summary={text ? t(`${text.split("\n").length} 行`, `${text.split("\n").length} lines`) : t("（等待结果）", "(waiting for result)")}
        actions={text !== "" ? <CopyCodeButton text={text} label={t("复制内容", "Copy contents")} /> : undefined}
      >
        {text === "" ? (
          <pre className="-mr-3 max-h-80 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary leading-relaxed text-ink-2">
            {t("（等待结果）", "(waiting for result)")}
          </pre>
        ) : (
          // 结果是一份完整文件，往往几百行：这里限高 + 允许横向滚（代码的缩进与
          // 对齐是语义的一部分，硬折会把 `if` 与条件拆到两行）。
          <CodeBlock
            code={text}
            lang={lang}
            banner={false}
            frame={false}
            preClassName="-mr-3 max-h-80 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary"
          />
        )}
      </Collapsible>
      {item.images && item.images.length > 0 && <ToolImages item={item} />}
    </div>
  );
}

export function ReadCard({ item }: { item: ToolItem }) {
  const t = useT();
  const sessionId = useToolSessionId();
  const path = toolPathOf(item.input);
  // Read 读图时，卡片的路径点开就该看到那张图（字节在 `item.images` 里，或者
  // 转录回放时已经外置成内容地址——两种都走 `imageSrcOf`）。
  const image = item.images?.[0];
  const imageSrc = image ? imageSrcOf(image, sessionId) : undefined;
  return (
    <ToolShell
      item={item}
      icon={<IconFile size={14} />}
      title={toolLabel(item.name, t)}
      subtitle={path ? <ToolFileRow path={path} imageSrc={imageSrc} settled={item.doneAt !== undefined} /> : undefined}
    >
      <ReadBody item={item} />
    </ToolShell>
  );
}
