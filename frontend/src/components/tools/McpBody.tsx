// 本项目那几组 MCP 卡片共用的正文零件：脚本块、`key=value` 调参行、结果块、其它参数兜底。
//
// 为什么抽出来：联网搜索 / 网页抓取 / Office / 自动化任务 / 内置浏览器这五类卡片的正文
// 结构是**同一个模子**——「先要它做什么（脚本 / 目标），再它回了什么」，
// 每一块各自带框（圆角 + 边框 + 画布底色，与 `Collapsible` / `CodeBlock` 的 `frame`
// 同一组 token）。手工卡片那次先写成裸贴，用户按截图指出「内容不包裹」之后才补上框；
// 后面几张卡再各自抄一遍，必然有一张抄漏。
//
// 口径：
//   - **短结果也包框**（`ToolResultBlock`）：一句话的返回值不值得再让人点一次，但它同样
//     得和对话正文分得开；
//   - **长结果进折叠块**（框由 `Collapsible` 自带，不再套一层）；
//   - 判据是**行数**不是工具名：`browser_text` 也可能只回一行。
import type { ReactNode } from "react";
import { Collapsible } from "../common/Collapsible";
import { CodeBlock } from "../common/CodeBlock";
import { useT } from "../../lib/i18n";
import type { ToolItem } from "../../lib/model";
import type { ToolOption } from "../../lib/toolArgs";

/** 正文里那一块统一的框（`Collapsible` / `CodeBlock` 的 `frame` 用的是同一组 token）。 */
export const PANEL_BOX = "rounded-xl border border-line bg-canvas";

/** 一段要摆出来看的原文（`browser_eval` 的脚本、自动化任务的 prompt）。 */
export function ToolSourceBlock({ label, code, lang }: { label: string; code: string; lang?: string }) {
  return (
    <div className="space-y-1">
      <div className="chat-caption text-faint">{label}</div>
      <CodeBlock
        code={code}
        lang={lang}
        banner={false}
        // 自带框：与下面的结果块各自成一个方块（裸贴会让几段内容连成一串散字）。
        preClassName="max-h-60 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] font-mono chat-secondary"
      />
    </div>
  );
}

/** 一行 `key=value` 小字（调参字段）。没有内容时什么都不渲染。 */
export function ToolOptionRow({ options }: { options: ToolOption[] }) {
  if (options.length === 0) return null;
  return (
    <div className={`${PANEL_BOX} flex flex-wrap gap-x-3 gap-y-1 px-3 py-2 font-mono chat-caption text-faint`}>
      {options.map((o) => (
        <span key={o.key} className="min-w-0 truncate" title={`${o.key}=${o.value}`}>
          {o.key}=<span className="text-muted">{o.value}</span>
        </span>
      ))}
    </div>
  );
}

/**
 * 结果块。
 *
 * @param text - 结果原文；空串表示还没回来。
 * @param content - 已经有结构化渲染时（搜索列表、抓取的正文、自动化任务清单）给这一份，
 *   本组件只负责外壳（框 / 折叠 / 标题），不碰文本排版。
 * @param foldOver - 超过多少行转折叠块（默认 6 行）。
 */
export function ToolResultBlock({
  item,
  text,
  content,
  foldOver = 6,
}: {
  item: ToolItem;
  text: string;
  content?: ReactNode;
  foldOver?: number;
}) {
  const t = useT();
  if (text === "") {
    return <p className="chat-secondary text-faint">{t("（等待结果）", "(waiting for result)")}</p>;
  }
  const lines = text.split("\n").length;
  const body =
    content ?? (
      <pre
        className={`-mr-3 max-h-80 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary leading-relaxed ${
          item.isError ? "text-danger" : "text-ink-2"
        }`}
      >
        {text}
      </pre>
    );
  if (lines > foldOver) {
    return (
      <Collapsible title={item.isError ? t("失败原因", "Error") : t("结果", "Result")} summary={t(`${lines} 行`, `${lines} lines`)}>
        {body}
      </Collapsible>
    );
  }
  return <div className={`${PANEL_BOX} px-3 py-2`}>{body}</div>;
}

/**
 * schema 之外的入参（后端加了字段、`lib/*Tools` 还没跟上时的兜底）。
 *
 * 正常路径上它一直是空的；有内容就说明两侧的字段清单该同步了，所以不丢掉、
 * 也不假装没有——折成一小块 JSON 摆在最后。
 */
export function ToolUnknownBlock({ json }: { json: string }) {
  const t = useT();
  if (json === "") return null;
  return (
    <Collapsible title={t("其它参数", "Other input")} summary="{}">
      <CodeBlock
        code={json}
        lang="json"
        banner={false}
        frame={false}
        preClassName="-mr-3 max-h-60 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary"
      />
    </Collapsible>
  );
}
