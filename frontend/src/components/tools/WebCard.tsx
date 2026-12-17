// 联网搜索 / 网页抓取（`mcp__ccweb-web__*`）的卡片。
//
// **为什么要有**：这两条服务的结果是后端拼好的一段文本（见 `lib/webTools` 的文件头），
// 兜底卡片把它整个塞进 `<pre>`——标题与链接用等宽字体连成一片、链接点不开、引擎与
// 降级原因埋在段落里。而这两个工具在过程里的意义恰恰是「搜了什么、搜到哪几条」和
// 「抓的哪个页面、正文从哪来」。
//
// 解析全在 `lib/webTools` 的纯函数里（带「认不出就退回原文」的兜底）——后端改文案不会
// 让卡片变成空白，只会退化成一段可读的文本。
import type { ToolItem } from "../../lib/model";
import { useT } from "../../lib/i18n";
import { canFrameUrl, normalizeBrowserUrl } from "../../lib/browserUrl";
import { toolLabel } from "../../lib/tools";
import {
  fetchUrlOf,
  parseFetchResult,
  parseSearchResult,
  searchQueryOf,
  webOptionsOf,
  webUnknownOf,
} from "../../lib/webTools";
import { IconGlobe } from "../common/Icons";
import { Markdown, MarkdownLinkContext } from "../common/Markdown";
import { useContext } from "react";
import { PANEL_BOX, ToolOptionRow, ToolResultBlock, ToolUnknownBlock } from "./McpBody";
import { ToolShell } from "./ToolShell";

/**
 * 一条 http(s) 链接，点开走对话里那条路（右侧栏浏览器标签）。
 *
 * 与 `BrowserCard` 的地址是**同一份实现**（同一个 context、同一条「先问有没有人接再
 * preventDefault」的顺序）。抽成组件是因为搜索结果里一条一个，写两遍迟早漂移成
 * 「卡片里的地址开侧栏、列表里的开新标签页」。
 */
function WebLink({ url, className = "" }: { url: string; className?: string }) {
  const openLink = useContext(MarkdownLinkContext);
  const href = normalizeBrowserUrl(url);
  if (!href) return <span className={`min-w-0 truncate font-mono chat-tertiary ${className}`}>{url}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      title={url}
      className={`min-w-0 truncate font-mono chat-tertiary text-brand underline decoration-brand/40 underline-offset-2 hover:decoration-brand ${className}`}
      onClick={(event) => {
        if (!openLink || !canFrameUrl(href)) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (openLink(href)) event.preventDefault();
      }}
    >
      {url}
    </a>
  );
}

/** 标题行上「这一步作用在什么上」：搜索是查询串，抓取是可点的地址。 */
function WebSubtitle({ item }: { item: ToolItem }) {
  const isFetch = item.name.endsWith("__web_fetch");
  const text = isFetch ? fetchUrlOf(item) : searchQueryOf(item);
  if (text === "") return null;
  if (isFetch && normalizeBrowserUrl(text) !== null) return <WebLink url={text} />;
  // 查询串不是链接：纯文本，长查询靠 `path-start-ellipsis` 保住末尾几个关键词。
  return (
    <span className="path-start-ellipsis min-w-0 shrink font-mono chat-tertiary text-muted" title={text}>
      <span>{text}</span>
    </span>
  );
}

/** 搜索结果的正文：一条一块（标题可点 → 摘要），空结果与降级原因摆在最上面。 */
function SearchBody({ item }: { item: ToolItem }) {
  const t = useT();
  const parsed = parseSearchResult(item.result);
  if (!parsed.parsed) return <ToolResultBlock item={item} text={item.result ?? ""} />;

  if (parsed.empty !== "") {
    return (
      <div className={`${PANEL_BOX} px-3 py-2`}>
        <pre className="-mr-3 max-h-80 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono chat-secondary leading-relaxed text-ink-2">
          {parsed.empty}
        </pre>
      </div>
    );
  }

  // 头部三件事：谁给的、为什么不是别人（降级）、有没有被截断。
  // 整张列表**包在一个框里、内部滚动**：十条结果的卡片一展开就是一屏多，不框起来
  // 停在对话里会把后面的正文全推走；限高之后「搜了哪几条」在一眼之内、滚轮还在这个
  // 框里。头部三件事摆在滚动区外面（滚下去还能看见用的哪个引擎、截断了几条）。
  const truncated = parsed.hits.length < parsed.total;
  const header = parsed.engine !== "" || parsed.note !== "" || truncated;
  return (
    <div className={`${PANEL_BOX} overflow-hidden`}>
      {header && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2 chat-caption text-faint">
          {parsed.engine !== "" && (
            <span className="rounded-full bg-panel-strong px-2 py-0.5">{parsed.engine}</span>
          )}
          {/* 降级原因必须写出来：它解释了「为什么只有短摘要」「为什么可能不全」。 */}
          {parsed.note !== "" && <span className="text-warn">{parsed.note}</span>}
          {truncated && <span>{t(`显示前 ${parsed.hits.length} 条`, `Showing first ${parsed.hits.length}`)}</span>}
        </div>
      )}
      {/* `thin-scroll` 而不是 `dsh-scroll`：限高块常常很短，`contain` 会把滚轮链截断
          （鼠标停在上面就滚不动对话）；这里只画一条 8px 占位滚动条。 */}
      <ul className="thin-scroll max-h-80 divide-y divide-line/60 overflow-y-auto">
        {parsed.hits.map((hit, i) => (
          <li key={`${hit.url}-${i}`} className="px-3 py-2">
            <div className="chat-reading font-medium leading-snug text-ink">{hit.title}</div>
            {(hit.url !== "" || hit.site !== "") && (
              <div className="mt-0.5 flex min-w-0 items-baseline gap-2">
                {hit.url !== "" ? (
                  <WebLink url={hit.url} className="chat-tertiary" />
                ) : (
                  <span className="font-mono chat-tertiary text-muted">{hit.site}</span>
                )}
                {hit.site !== "" && hit.url !== "" && (
                  <span className="shrink-0 chat-caption text-faint">{hit.site}</span>
                )}
                {hit.date !== "" && <span className="shrink-0 chat-caption text-faint">{hit.date}</span>}
              </div>
            )}
            {hit.snippet !== "" && (
              <p className="mt-1 chat-secondary leading-relaxed text-ink-2">{hit.snippet}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * 抓取的正文：来源与限制一句，然后是可点的地址 + 正文。
 *
 * **正文按来源分流两套排版**（`parsed.markdown`）：
 *   - DeepSeek `/fetch`（解开 JSON 信封后的 Markdown）：渲染成 `Markdown`——标题、
 *     链接（走 `MarkdownLinkContext`，点了开右侧栏浏览器）、围栏代码块都用得上；
 *   - 直连抓取（`internal/fetch` 的 HTML→文本扫描器）：它是**纯文本**（表格压成
 *     `a | b`、代码压成反引号），按 Markdown 渲染会把换行与缩进压成一团，所以仍走
 *     `<pre>`。
 */
function FetchBody({ item }: { item: ToolItem }) {
  const parsed = parseFetchResult(item.result);
  // 认不出那段头（DeepSeek 那一路返回的是纯 Markdown）时也没有损失：整段就是正文。
  if (!parsed.parsed) return <ToolResultBlock item={item} text={item.result ?? ""} />;

  return (
    <div className="space-y-2">
      {(parsed.source !== "" || parsed.note !== "") && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 chat-caption text-faint">
          {parsed.source !== "" && <span>{parsed.source}</span>}
          {parsed.note !== "" && <span className="text-warn">{parsed.note}</span>}
        </div>
      )}
      {(parsed.title !== "" || parsed.url !== "") && (
        <div className={`${PANEL_BOX} px-3 py-2`}>
          {parsed.title !== "" && <div className="chat-reading font-medium text-ink">{parsed.title}</div>}
          {/* 地址**不在这里再写一遍**：标题行已经给了可点的那一份（`WebSubtitle`），
              同一个 URL 上下各一行读起来像两个东西。只有标题行拿不到地址时（入参
              里的 url 与结果里的不一致）才补这一份。 */}
          {parsed.url !== "" && parsed.url !== fetchUrlOf(item) && (
            <WebLink url={parsed.url} className="chat-tertiary" />
          )}
        </div>
      )}
      {parsed.text !== "" && (
        <ToolResultBlock
          item={item}
          text={parsed.text}
          foldOver={8}
          content={
            parsed.markdown ? (
              // DeepSeek `/fetch` 的正文是 Markdown：标题、链接、围栏代码块按聊天正文那套
              // 渲染。限高 + 内部滚动（正文常几千字）。
              <div className="-mr-3 thin-scroll max-h-80 overflow-y-auto pr-3">
                <Markdown text={parsed.text} className="chat-secondary leading-relaxed text-ink-2" />
              </div>
            ) : (
              // 直连抓取的正文是静态 HTML 转出来的纯文本：按 `<pre>` 排能保住原有换行与缩进。
              <pre className="-mr-3 max-h-80 thin-scroll overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 chat-secondary leading-relaxed text-ink-2">
                {parsed.text}
              </pre>
            )
          }
        />
      )}
    </div>
  );
}

export function webTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  return toolLabel(item.name, t);
}

/**
 * 步骤行摘要：搜索写查询串，抓取写地址。
 *
 * 这两条以前是空摘要（MCP 一律清空），于是「联网搜索」那一行看不出搜了什么——
 * 而查询串恰恰是这一步唯一有信息量的东西。
 */
export function webSummary(item: ToolItem): string {
  return item.name.endsWith("__web_fetch") ? fetchUrlOf(item) : searchQueryOf(item);
}

/** 抓取的目标地址要能点开（与正文里的链接同一条路，所以交给 `WebLink` 而不是纯文本）。 */
export function WebBody({ item }: { item: ToolItem }) {
  const isFetch = item.name.endsWith("__web_fetch");
  return (
    <div className="space-y-2 px-3 py-2.5">
      <ToolOptionRow options={webOptionsOf(item)} />
      {isFetch ? <FetchBody item={item} /> : <SearchBody item={item} />}
      <ToolUnknownBlock json={webUnknownOf(item)} />
    </div>
  );
}

function WebCard({ item }: { item: ToolItem }) {
  const t = useT();
  const subtitle = <WebSubtitle item={item} />;
  // 查询串为空（模型没传 / 解析不出）时不传副标题：`ToolShell` 会把节点副标题当成
  // 「右边真有东西」，标题会被挤窄而右边一片空白。
  const hasSubtitle = (item.name.endsWith("__web_fetch") ? fetchUrlOf(item) : searchQueryOf(item)) !== "";
  return (
    <ToolShell
      item={item}
      icon={<IconGlobe size={14} />}
      title={webTitle(item, t)}
      subtitle={hasSubtitle ? subtitle : undefined}
      titleHint={item.name}
    >
      <WebBody item={item} />
    </ToolShell>
  );
}

export const WebSearchCard = WebCard;
export const WebFetchCard = WebCard;
