// 内置浏览器（`mcp__ccweb-browser__*`）的卡片。
//
// **为什么要有**：这十个工具原本全落兜底卡片（`GenericCard`），于是「打开网页」的
// 标题行右边一片空白、地址埋在参数 JSON 里；「网页截图」存到哪个文件、点击时用的是哪个
// ref、要填的是什么内容，全要展开花括号才看得到。而这一步在过程里的意义恰恰是那句
// 「打开了哪个页面 / 截了哪个文件 / 点了哪个元素」——它该摆在行上，不是 JSON 里。
//
// 入参解析（字段名、哪些进标题行、哪些是 `key=value` 收尾）全在 `lib/browserTools`
// 的纯函数里，组件只负责画：字段名是后端 schema 的契约，写进组件里就既测不了也对不齐。
//
// **正文与紧凑行是同一份实现**（`BrowserBody`），`ToolShell` 只提供外壳——紧凑行展开
// 之后不能再出现第二个标题（见 frontend/docs/pitfalls/styles.md）。
import { useContext } from "react";
import type { ToolItem } from "../../lib/model";
import { canFrameUrl, normalizeBrowserUrl } from "../../lib/browserUrl";
import { browserOptionsOf, browserScriptOf, browserTargetOf, browserUnknownOf } from "../../lib/browserTools";
import { imageSrcOf } from "../../lib/imageRef";
import { useT } from "../../lib/i18n";
import { toolLabel } from "../../lib/tools";
import { IconMonitor } from "../common/Icons";
import { MarkdownLinkContext } from "../common/Markdown";
import { ToolFileRow, useToolSessionId } from "./ToolFileRow";
import { ToolOptionRow, ToolResultBlock, ToolSourceBlock, ToolUnknownBlock } from "./McpBody";
import { ToolImages } from "./ToolImages";
import { ToolShell } from "./ToolShell";

/**
 * 标题行上「这一步作用在什么上」那一格。
 *
 * 三种形态各有各的理由：
 *   - 网页地址 → 可点的链接，走 `MarkdownLinkContext`（与正文里的链接同一条路：用户选了
 *     「在右侧栏浏览器打开」就开侧栏，否则让浏览器按 `target=_blank` 开）。**不能直接
 *     `window.open` 或塞 iframe**：地址是模型给的，那两条都绕过了 `canFrameUrl` 的同源
 *     判定（见 `lib/browserUrl`）。
 *   - 绝对文件路径 → `ToolFileRow`（相对路径 + 体积 + 点开），与 `Read` / `Write` 一致。
 *   - 其余（ref / selector / 相对路径 / `about:blank`）→ 纯文本，只显示。
 */
function BrowserTarget({ item, imageSrc }: { item: ToolItem; imageSrc?: string | undefined }) {
  const openLink = useContext(MarkdownLinkContext);
  const target = browserTargetOf(item);
  if (target === null) return null;

  if (target.kind === "link") {
    const href = normalizeBrowserUrl(target.url);
    if (!href) return <span className="min-w-0 truncate font-mono chat-tertiary">{target.url}</span>;
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        title={target.url}
        // 宽度上限与 `ToolFileRow` 的路径行同一档（`46vw` / `380px`）：地址不限宽时
        // 它会把整行占满、把左边的「打开网页」挤成「打开…」——而这一行要同时说清
        // 「做了什么」和「对谁做的」。
        className="min-w-0 max-w-[46vw] shrink truncate font-mono chat-tertiary text-brand underline decoration-brand/40 underline-offset-2 hover:decoration-brand md:max-w-[380px]"
        onClick={(event) => {
          // 同 `Markdown` 的 `InlineLink`：先问「有没有人接」，接了才 `preventDefault`
          // ——顺序反过来就是「点了没反应」。修饰键点击是「我自己要在新标签页开」，不拦。
          if (!openLink || !canFrameUrl(href)) return;
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          if (openLink(href)) event.preventDefault();
        }}
      >
        {target.url}
      </a>
    );
  }

  if (target.kind === "file") {
    return <ToolFileRow path={target.path} imageSrc={imageSrc} settled={item.doneAt !== undefined} />;
  }

  // 长路径（截图保存位置动辄大半个工作区前缀）同样**从开头省略、优先保留末尾**：
  // 与 `ToolFileRow` 的路径行同一套语汇（`.path-start-ellipsis`），否则一行只剩
  // `/vol1/@appshare/…` 而真正要看的文件名被截掉。
  const shown = target.kind === "path" ? target.path : target.text;
  return (
    <span className="path-start-ellipsis min-w-0 shrink font-mono chat-tertiary text-muted" title={shown}>
      <span>{shown}</span>
    </span>
  );
}

/** 正文：脚本代码块、其余参数、结果、图片。目标已在标题行上，不再重复。 */
export function BrowserBody({ item }: { item: ToolItem }) {
  const t = useT();
  const script = browserScriptOf(item);
  const options = browserOptionsOf(item);
  const unknown = browserUnknownOf(item);
  const result = item.result ?? "";

  // 结构由 `McpBody` 的零件给（本项目那几组 MCP 卡片同一个模子，见那个文件头）：
  // 短结果也包框、长结果进折叠块，判据是行数不是工具名。
  return (
    <div className="space-y-2 px-3 py-2.5">
      {/* 顺序与 `BashCard` 一致：**先「要它做什么」，再「它回了什么」**（Bash 是命令在上、
          输出在下）。反过来的话 `browser_eval` 的卡会先摆一段返回值、再摆产生它的脚本，
          读起来像两件不相干的事。 */}
      {script !== "" && <ToolSourceBlock label={t("脚本", "Script")} code={script} lang="javascript" />}
      <ToolOptionRow options={options} />
      <ToolResultBlock item={item} text={result} />
      <ToolUnknownBlock json={unknown} />
      {item.images && item.images.length > 0 && <ToolImages item={item} />}
    </div>
  );
}

/** 标题：`toolLabel` 给中文动作（「打开网页」「网页截图」），与紧凑行同一份措辞。 */
export function browserTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  return toolLabel(item.name, t);
}

/**
 * 紧凑行的摘要：把「这一步作用在什么上」压成一行。
 *
 * 这是 `ToolRegistration.summary` 的第一个使用者（见 `types.ts` 那条注释）：MCP 调用
 * 默认清空摘要（`· {"query":"…"}` 把整行占满还读不出结论），而这几个工具的入参形状是
 * 本项目自己定的，摘要说得清。
 *
 * **绝对文件路径返回空串**：那一格由 `ToolCardHost` 换成 `ToolFileRow`（带体积、
 * 可点），两边都渲染就是同一段路径出现两次。
 */
export function browserSummary(item: ToolItem): string {
  const target = browserTargetOf(item);
  if (target === null || target.kind === "file") return "";
  if (target.kind === "link") return target.url;
  if (target.kind === "path") return target.path;
  return target.text;
}

/**
 * 紧凑行里折成 `ToolFileRow` 的那个路径。
 *
 * 只有**绝对路径**（`browser_screenshot` 写了绝对路径、`browser_open` 打开工作区里的
 * 本地文件）才交出去：`ToolFileRow` 的「点开」按会话 cwd 解析，而模型给的相对路径
 * （`.scratch/zoom.png`）基准不一定是它，指过去可能是一张不相干的旧图——那时摆一串
 * 点了没反应的路径，不如老实显示原文。
 */
export function browserFilePath(item: ToolItem): string {
  const target = browserTargetOf(item);
  return target?.kind === "file" ? target.path : "";
}

export function BrowserCard({ item }: { item: ToolItem }) {
  const t = useT();
  const sessionId = useToolSessionId();
  // 截图结果里的那张图：标题行的路径点开该看到它（与 `ReadCard` 读图时同一套）。
  const first = item.name.endsWith("__browser_screenshot") ? item.images?.[0] : undefined;
  const shot = first ? imageSrcOf(first, sessionId) || undefined : undefined;
  // **没有目标字段时不能传 `subtitle`**（`browser_status` / `browser_close`，以及
  // `browser_screenshot` 没写 path 之外的空入参）：`ToolShell` 把节点形式的 subtitle
  // 当成「右边真有东西」，标题会被压到 45% 而右边一片空白——那条坑的回归用例在
  // `ToolCardHost.test` 里（「没有摘要时标题占满整行」）。
  const target = browserTargetOf(item);
  return (
    <ToolShell
      item={item}
      icon={<IconMonitor size={14} />}
      title={browserTitle(item, t)}
      subtitle={target === null ? undefined : <BrowserTarget item={item} imageSrc={shot} />}
    >
      <BrowserBody item={item} />
    </ToolShell>
  );
}
