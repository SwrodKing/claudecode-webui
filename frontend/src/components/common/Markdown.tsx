import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { canFrameUrl } from "../../lib/browserUrl";
import { useT } from "../../lib/i18n";
import { isPreviewableImage, resolveMedia } from "../../lib/markdownMedia";
import { parseFileRef, resolveProducedFileRef, workspaceFileExists } from "../../lib/fileRef";
import { rawFileUrl } from "../../lib/runtime";
import { parseFindingsValue, type FindingInfo } from "../../lib/cliTools";
import { FindingsList } from "../tools/FindingsList";
import { CodeBlock } from "./CodeBlock";
import { IconChevronDown, IconChevronRight, IconImage } from "./Icons";
import { FileIcon } from "./FileIcon";
import { LinkIcon } from "./LinkIcon";

interface Segment {
  type: "text" | "code";
  lang?: string;
  content: string;
}

/**
 * 正文里的图片要能落到工作区文件上，需要两样东西：解析基准（会话 cwd）和
 * 「点开看大图」的回调。用 context 而不是逐层传参：MessageList 是 memo 化的，
 * 多一个对象 prop 会让每条例消息都跟着重渲染。
 *
 * 没有 provider 时（FilesPanel 的 md 预览、单测）图片语法退回「! 加死链」的旧行为。
 */
export interface MarkdownMedia {
  /** 会话工作目录的绝对路径；相对地址按它解析。 */
  cwd: string;
  /**
   * 打开大图。
   * `src` 是已经可以直接给 <img> 的地址；`rel` 只在来源是工作区文件时存在，
   * 有它才能在右侧栏按路径打开预览（data URI 没有对应文件）。
   */
  open: (image: { src: string; alt: string; rel?: string | undefined }) => void;
  /**
   * 在右侧栏预览工作区文件（相对路径）。
   *
   * 只在助手最终回答里开启（`Markdown` 的 `fileLinks`）：行内代码里的本轮产物 /
   * 相对 Markdown 链接，经 `/api/fs/stat` 确认是普通文件后变成可点入口。
   * 没有提供时（md 预览、单测）正文里的路径保持纯文本。
   */
  openFile?: ((path: string) => void) | undefined;
}

export const MarkdownMediaContext = createContext<MarkdownMedia | null>(null);

/**
 * 正文里 `<a>` 的去处。
 *
 * 默认（没有 provider）是 `target=_blank`：浏览器开一个新标签页。对话区提供它之后，
 * 点链接改成**在右侧栏的浏览器标签里打开**——这才是「应用内浏览器」的意义，
 * 不然手机从 WebView 里被丢去系统浏览器，回来还得重新找回这条对话。
 *
 * 只拦**能交给浏览器标签的地址**（`canFrameUrl`：http/https 且不是本应用自身）。
 * 相对路径、`mailto:`、以及指向本应用自己的地址一律不动，仍按 `<a>` 原本的语义走
 * ——后者不能进 iframe 的原因见 `lib/browserUrl` 的 `isSameOriginAsApp`。
 */
export const MarkdownLinkContext = createContext<((url: string) => boolean) | null>(null);

/**
 * 这一轮「可以自动变链接」的文件集合（工作区相对路径）。
 *
 * 对齐 DSH：回答正文里的行内代码只把**本轮产出 / 交付**的文件当引用，不是正文里
 * 每提到一个现成路径都能点。`MessageList` 按轮提供（来源：`turnChanges` +
 * `turnDeliveries`，已过滤代码文件与工作区外路径）；没有 provider 时（md 预览、
 * 工具正文、单测）行内代码保持普通文本。显式 Markdown 文件链接不受这个集合限制。
 */
export const MarkdownFileScopeContext = createContext<ReadonlySet<string> | null>(null);

/** 按 ``` 围栏切分文本；未闭合的围栏按普通文本处理，避免整段丢失。 */
export function splitFences(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /```([\w+-]*)\n?([\s\S]*?)```/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push({ type: "text", content: text.slice(last, m.index) });
    out.push({ type: "code", lang: m[1] || undefined, content: m[2] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", content: text.slice(last) });
  return out.length > 0 ? out : [{ type: "text", content: text }];
}

/** 只放行 http(s)/mailto 与相对地址：Markdown 里的链接来自模型输出，不能当脚本入口。 */
function safeHref(raw: string): string | undefined {
  const u = raw.trim();
  if (!u) return undefined;
  if (/^(?:https?:|mailto:)/i.test(u)) return u;
  // 没有协议头的按相对地址处理（`#anchor`、`./a.md`）。
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  return undefined;
}

// 行内标记：代码 > 图片 > 链接 > 粗体 > 删除线 > 斜体。
// 代码排在最前，里面的 * 和 _ 才不会被当成标记；下划线强调要求词边界，
// 否则 my_file_name.txt 这种文件名会被拆成斜体。
// 图片必须排在链接之前：`![alt](src)` 里的 `[alt](src)` 也是合法链接写法，
// 顺序反了就会渲染成「一个感叹号 + 一条链接」。
const INLINE_RE =
  /(`[^`]+`)|(!\[[^\]\n]*\]\([^)\s]+\))|(\[[^\]\n]+\]\([^)\s]+\))|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(~~[^~\n]+~~)|((?<![\w*])\*[^*\n]+\*(?![\w*]))|((?<![\w_])_[^_\n]+_(?![\w_]))/g;

const IMAGE_RE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;

/**
 * 正文图片：加载失败时退回字面语法。
 *
 * 地址是模型写的，文件可能根本不存在、也可能不在 /api/fs/raw 的白名单里。
 * 破图（浏览器默认的缺省图标）会被当成「界面坏了」，所以失败就退回原文，
 * 让人一眼看出是路径写错了而不是应用出了问题。
 */
function MarkdownImage({ src, alt, raw, onOpen, collapsible = false }: {
  src: string;
  alt: string;
  raw: string;
  onOpen?: (() => void) | undefined;
  /** 默认折叠：折叠态不挂 <img>，点展开才发图片请求（减轻网络压力）。 */
  collapsible?: boolean;
}) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(!collapsible);
  if (failed) return <span className="text-muted">{raw}</span>;
  if (!collapsible) {
    return (
      <img
        src={src}
        alt={alt}
        loading="lazy"
        onError={() => setFailed(true)}
        onClick={onOpen}
        className="my-1 block max-h-80 w-auto max-w-full cursor-zoom-in rounded-lg border border-line"
      />
    );
  }
  // 折叠态必须**不渲染 <img>**：只要带 src 挂进 DOM，浏览器就会发请求，
  // `loading="lazy"` 只是推迟到接近视口、并不保证不加载。收起时同样卸载，
  // 不把已经解码的图片留在页面里。
  if (!expanded) {
    return (
      <span className="my-1 block">
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-expanded={false}
          title={t("点击加载并展开图片", "Load and expand image")}
          className="inline-flex max-w-full items-center gap-2 rounded-lg border border-line bg-panel/60 px-2.5 py-1.5 text-left chat-secondary text-muted hover:bg-panel-strong hover:text-ink"
        >
          <IconChevronRight size={12} className="shrink-0 text-faint" />
          <IconImage size={14} className="shrink-0 text-faint" />
          <span className="min-w-0 truncate">{alt.trim() || t("图片", "Image")}</span>
          <span className="shrink-0 chat-caption text-faint">{t("展开", "Show")}</span>
        </button>
      </span>
    );
  }
  return (
    <span className="my-1 block">
      <img
        src={src}
        alt={alt}
        loading="lazy"
        onError={() => setFailed(true)}
        onClick={onOpen}
        className="block max-h-80 w-auto max-w-full cursor-zoom-in rounded-lg border border-line"
      />
      <button
        type="button"
        onClick={() => setExpanded(false)}
        aria-expanded={true}
        className="mt-1 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 chat-caption text-faint hover:bg-panel-strong hover:text-ink"
      >
        <IconChevronDown size={12} className="shrink-0" />
        {t("收起图片", "Hide image")}
      </button>
    </span>
  );
}

/**
 * 渲染一张正文图片。
 *
 * 只内联两种来源：工作区内的位图（走 /api/fs/raw，后端有围栏与类型白名单）
 * 与位图 data URI。http(s) 不内联——自动加载会向第三方暴露「这条消息被看了」，
 * 交给链接让用户自己决定。
 */
function renderImage(
  alt: string,
  src: string,
  media: MarkdownMedia | null,
  key: string,
  collapsibleImages: boolean,
): ReactNode {
  const target = resolveMedia(src, media?.cwd ?? "");
  const raw = `![${alt}](${src})`;
  if (target.kind === "inline") {
    return (
      <MarkdownImage
        key={key}
        src={target.url}
        alt={alt}
        raw={raw}
        collapsible={collapsibleImages}
        onOpen={() => media?.open({ src: target.url, alt })}
      />
    );
  }
  if (target.kind === "workspace" && isPreviewableImage(target.rel)) {
    const url = rawFileUrl(media?.cwd ?? "", target.rel);
    return (
      <MarkdownImage
        key={key}
        src={url}
        alt={alt || target.rel}
        raw={raw}
        collapsible={collapsibleImages}
        onOpen={() => media?.open({ src: url, alt: alt || target.rel, rel: target.rel })}
      />
    );
  }
  if (target.kind === "remote" || target.kind === "workspace") {
    // 远程图片、非位图文件：给一个普通链接，别假装能内联。
    const href = target.kind === "remote" ? target.url : undefined;
    if (!href) return <span key={key}>{raw}</span>;
    return (
      <InlineLink key={key} href={href}>
        {alt || src}
      </InlineLink>
    );
  }
  // 解析不了就退回字面文本：宁可显示原文，也不要生成一个点开 404 的链接。
  return <span key={key}>{raw}</span>;
}

/** 行内代码的基础排版（普通代码与可点的文件引用共用；底色 / 字色由各自决定）。 */
const INLINE_CODE_BASE =
  "rounded-md px-1 py-0.5 font-mono text-[0.86em] [overflow-wrap:anywhere]";
const INLINE_CODE_CLASS = `${INLINE_CODE_BASE} bg-panel-strong text-ink-2`;
/** 可点的文件引用：品牌色文字 + 暖色底 + 虚线底边，静止态也能和普通行内代码区分。 */
const FILE_REF_CODE_CLASS = `${INLINE_CODE_BASE} inline cursor-pointer border-b border-dashed border-brand/60 bg-brand-soft text-left text-brand transition hover:border-brand hover:bg-brand/10 hover:text-brand-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40`;

/**
 * 行内代码里的工作区文件引用。
 *
 * 先按普通行内代码渲染，同时去 `/api/fs/stat` 确认它真的是工作区内的普通文件；
 * 确认后换成按钮，点击交给右侧栏预览。用按钮而不是 `<a>`：这里没有可以交给浏览器
 * 的地址（相对路径按 `<base>` 解析会变成 SPA 路由），点击只有一个确定动作。
 */
function FileRefCode({
  text,
  rel,
  cwd,
  openFile,
}: {
  text: string;
  rel: string;
  cwd: string;
  openFile: (path: string) => void;
}) {
  const t = useT();
  const [isFile, setIsFile] = useState(false);
  useEffect(() => {
    let alive = true;
    setIsFile(false);
    void workspaceFileExists(cwd, rel).then((ok) => {
      if (alive) setIsFile(ok);
    });
    return () => {
      alive = false;
    };
  }, [cwd, rel]);
  if (!isFile) return <code className={INLINE_CODE_CLASS}>{text}</code>;
  return (
    <button
      type="button"
      onClick={() => openFile(rel)}
      title={t(`在右侧栏预览 ${rel}`, `Preview ${rel} in the sidebar`)}
      aria-label={t(`在右侧栏预览 ${rel}`, `Preview ${rel} in the sidebar`)}
      className={FILE_REF_CODE_CLASS}
    >
      <FileIcon name={rel} size={12} className="mr-1 inline-block align-[-0.12em]" />
      {text}
    </button>
  );
}

/**
 * 指向工作区文件的相对 Markdown 链接。
 *
 * 确认是真实文件前仍按普通相对链接渲染（不破坏原本行为）；确认后点击改为在
 * 右侧栏预览。修饰键点击留给浏览器（新标签 / 复制链接是用户的明确意图）。
 */
function FileRefLink({
  href,
  rel,
  cwd,
  openFile,
  children,
}: {
  href: string;
  rel: string;
  cwd: string;
  openFile: (path: string) => void;
  children: ReactNode;
}) {
  const t = useT();
  const [isFile, setIsFile] = useState(false);
  useEffect(() => {
    let alive = true;
    setIsFile(false);
    void workspaceFileExists(cwd, rel).then((ok) => {
      if (alive) setIsFile(ok);
    });
    return () => {
      alive = false;
    };
  }, [cwd, rel]);
  if (!isFile) return <InlineLink href={href}>{children}</InlineLink>;
  return (
    <a
      href={href}
      className="text-brand underline decoration-brand/60 decoration-dashed underline-offset-2 hover:decoration-brand"
      title={t(`在右侧栏预览 ${rel}`, `Preview ${rel} in the sidebar`)}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openFile(rel);
      }}
    >
      <FileIcon name={rel} size={12} className="mr-1 inline-block align-[-0.12em]" />
      {children}
    </a>
  );
}

/**
 * 正文里的一条链接。
 *
 * 默认行为是浏览器的 `target=_blank`（新标签页）；对话区通过 `MarkdownLinkContext`
 * 装了一个处理函数之后，http(s) 链接改成在右侧栏的浏览器标签里打开。
 *
 * 三条必须守住的细节：
 *   - **只拦 http(s)**：`mailto:`、相对路径、锚点交给浏览器本身，界面里没有对应的
 *     容器可以显示它们；
 *   - **先问「有没有人接」，接了才 `preventDefault`**：顺序反过来就是「点了没反应」
 *     ——处理函数返回 `false`（用户把链接去处设成了浏览器）时，点击已经被拦掉，
 *     又没有任何地方去开它；
 *   - 三种「我自己来开」的意图仍然交给浏览器：新窗口打开（移动端是系统的「长按 /
 *     新标签」）、按住修饰键（Ctrl/⌘ 点击是新标签、Shift 是新窗口）。
 */
function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  const open = useContext(MarkdownLinkContext);
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="text-brand underline decoration-brand/40 underline-offset-2 hover:decoration-brand"
      onClick={(event) => {
        if (!open || !canFrameUrl(href)) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        // `open` 返回 `true` 才算「我接住了」；返回 `false` 时**不拦**，让浏览器
        // 按 `href` + `target=_blank` 照常打开。
        if (open(href)) event.preventDefault();
      }}
    >
      {children}
      {/^(?:https?:|mailto:)/i.test(href) && (
        <LinkIcon
          href={href}
          size={12}
          className="ml-0.5 inline-block align-[-0.12em] opacity-80"
        />
      )}
    </a>
  );
}

/** 行内 `code`、图片、**bold**、*italic*、~~del~~、[链接](url)，不做 HTML 注入。 */
export function renderInline(
  s: string,
  keyPrefix = "i",
  media: MarkdownMedia | null = null,
  collapsibleImages = false,
  fileLinks = false,
  fileScope: ReadonlySet<string> | null = null,
): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let idx = 0;
  // 每次调用都新建正则：链接文字要递归调用 renderInline，共用一个全局正则会把
  // 外层的 lastIndex 改掉，直接死循环。
  const re = new RegExp(INLINE_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) {
      out.push(<span key={`${keyPrefix}-${idx++}`}>{s.slice(last, m.index)}</span>);
    }
    const token = m[0];
    const key = `${keyPrefix}-${idx++}`;
    if (m[1]) {
      const code = token.slice(1, -1);
      const fileRef =
        fileLinks && media?.openFile && fileScope
          ? resolveProducedFileRef(code, media.cwd, fileScope)
          : undefined;
      out.push(
        fileRef && media?.openFile ? (
          <FileRefCode
            key={key}
            text={code}
            rel={fileRef.rel}
            cwd={media.cwd}
            openFile={media.openFile}
          />
        ) : (
          // 行内代码也要能断：模型常把整条路径 / 命令写进行内代码，那一串没有断点，
          // 不折就是横向溢出（`anywhere` 与正文同一个理由）。
          <code key={key} className={INLINE_CODE_CLASS}>
            {code}
          </code>
        ),
      );
    } else if (m[2]) {
      const img = IMAGE_RE.exec(token);
      if (img) out.push(renderImage(img[1], img[2], media, key, collapsibleImages));
      else out.push(<span key={key}>{token}</span>);
    } else if (m[3]) {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      const href = link ? safeHref(link[2]) : undefined;
      if (link && href) {
        const children = renderInline(link[1], key, media, collapsibleImages, fileLinks, fileScope);
        const fileRef =
          fileLinks && media?.openFile && !/^(?:https?:|mailto:)/i.test(href)
            ? parseFileRef(href, media.cwd)
            : undefined;
        if (fileRef && media?.openFile) {
          out.push(
            <FileRefLink
              key={key}
              href={href}
              rel={fileRef.rel}
              cwd={media.cwd}
              openFile={media.openFile}
            >
              {children}
            </FileRefLink>,
          );
        } else {
          out.push(
            <InlineLink key={key} href={href}>
              {children}
            </InlineLink>,
          );
        }
      } else {
        out.push(<span key={key}>{token}</span>);
      }
    } else if (m[4] || m[5]) {
      out.push(
        <strong key={key} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (m[6]) {
      out.push(
        <del key={key} className="text-muted">
          {token.slice(2, -2)}
        </del>,
      );
    } else {
      out.push(<em key={key}>{token.slice(1, -1)}</em>);
    }
    last = m.index + token.length;
  }
  if (last < s.length) out.push(<span key={`${keyPrefix}-tail`}>{s.slice(last)}</span>);
  return out;
}

export type Block =
  | { type: "code"; lang?: string; content: string }
  | { type: "findings"; findings: FindingInfo[] }
  | { type: "heading"; level: number; text: string }
  | { type: "list"; ordered: boolean; items: { text: string; indent: number }[] }
  | { type: "quote"; text: string }
  | { type: "table"; head: string[]; rows: string[][] }
  | { type: "hr" }
  | { type: "para"; text: string };

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;
const QUOTE_RE = /^>\s?(.*)$/;
const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)\d{1,9}[.)]\s+(.*)$/;
const FENCE_RE = /^```([\w+-]*)\s*$/;

/**
 * 没写语言标记的围栏，够不够格挂一条「只有复制」的工具条。
 *
 * 为什么要有这条线：模型常把一整段「贴到别处就能用」的东西单开一个围栏丢出来
 * （提示词、检查清单、待办、配置片段，见截图里那段 `/tmp/ccweb-wake-test` 的
 * 测试指令）。这种块在界面上是一整屏的灰底正文，**唯一的用途就是被复制走**，
 * 却因为没有语言标记而连复制入口都没有——只能长按拖选，手机上几乎没法做。
 *
 * 另一头是噪音：正文里随手写的一行 ` ``` ` 跟着两行示意文字，本来就是正文的
 * 一部分，给它摆一条空带子只是徒增一条横线（坑库 styles 那条规则说的是这个场景）。
 * 两者的区别就是「大块」，所以按行数 / 字符数划一条线：**≥ 3 行或 ≥ 120 字符**
 * 才算。两个条件任一满足即可——长的单行（一整条命令、一长串 flag）同样要能复制。
 */
export function fenceBanner(lang: string | undefined, content: string): boolean {
  if (lang) return true;
  const text = content.replace(/\n$/, "");
  if (text.trim() === "") return false;
  return text.split("\n").length >= 3 || text.length >= 120;
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

/** 表格分隔行：`|---|---|` / `:--|--:`。 */
function isTableSep(line: string): boolean {
  const s = line.trim();
  if (!s.includes("-") || !s.includes("|")) return false;
  return /^\|?[\s:|-]+$/.test(s);
}

/**
 * 把正文切成块。刻意保持极简（不引第三方渲染库），但覆盖模型输出里最常见的
 * 结构：标题、列表、表格、引用、分割线、段落、代码块。
 */
export function parseBlocks(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.split("\n");
  let para: string[] = [];
  let i = 0;

  const flush = () => {
    if (para.length > 0) {
      out.push({ type: "para", text: para.join("\n") });
      para = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      flush();
      i += 1;
      continue;
    }

    // 正文段里仍可能出现围栏（例如 splitFences 未命中的缩进围栏）。
    const fence = FENCE_RE.exec(trimmed);
    if (fence) {
      flush();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push({ type: "code", lang: fence[1] || undefined, content: body.join("\n") });
      continue;
    }

    const heading = HEADING_RE.exec(trimmed);
    if (heading) {
      flush();
      out.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      i += 1;
      continue;
    }

    if (HR_RE.test(trimmed)) {
      flush();
      out.push({ type: "hr" });
      i += 1;
      continue;
    }

    if (QUOTE_RE.test(trimmed)) {
      flush();
      const buf: string[] = [];
      while (i < lines.length) {
        const q = QUOTE_RE.exec(lines[i].trim());
        if (!q) break;
        buf.push(q[1]);
        i += 1;
      }
      out.push({ type: "quote", text: buf.join("\n") });
      continue;
    }

    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flush();
      const head = splitRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      out.push({ type: "table", head, rows });
      continue;
    }

    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul || ol) {
      flush();
      const ordered = Boolean(ol);
      const items: { text: string; indent: number }[] = [];
      while (i < lines.length) {
        const cur = ordered ? OL_RE.exec(lines[i]) : UL_RE.exec(lines[i]);
        if (!cur) break;
        items.push({
          indent: Math.floor(cur[1].replace(/\t/g, "  ").length / 2),
          text: cur[2],
        });
        i += 1;
      }
      out.push({ type: "list", ordered, items });
      continue;
    }

    para.push(line);
    i += 1;
  }
  flush();
  return out;
}

/**
 * 标题阶梯走 CSS 变量（styles.css 的 `.chat-heading-*`），基准是**正文 + 固定偏移**：
 * 字号设置调到 20 时 h1 是 24px 而不是固定在 19px——写死档位时标题会比正文还小。
 * 思考块（`.chat-reading`）重定义那六个变量，把整条阶梯压到正文附近，不用再挂
 * 六条 `[&_h1]:text-[…]` 任意变体。
 */
const HEADING_CLASS = [
  "chat-heading-1",
  "chat-heading-2",
  "chat-heading-3",
  "chat-heading-4",
  "chat-heading-5",
  "chat-heading-6",
];

function renderBlock(
  b: Block,
  key: number,
  media: MarkdownMedia | null,
  trailing?: ReactNode,
  collapsibleImages = false,
  fileLinks = false,
  fileScope: ReadonlySet<string> | null = null,
): ReactNode {
  switch (b.type) {
    case "findings":
      return (
        <div key={key}>
          <FindingsList findings={b.findings} />
          {trailing && <span className="block">{trailing}</span>}
        </div>
      );
    case "code":
      return (
        // 代码块保留自己的横向滚动（缩进与对齐是代码的一部分，硬折会把 `if` 与
        // 它的条件拆到两行）。这是**唯一**允许在消息里横向滚的东西：外层
        // `MessageList` 已经 `overflow-x-hidden`，滚动只发生在这个 `pre` 里。
        // 表格同理，见下面的 `table` 分支。
        //
        // 底色/前景与语法着色都在 `CodeBlock` 里：走主题令牌 + `--shiki-token-*`
        // 变量，不再写死深色（浅色主题下那块黑板是踩过的坑）。
        // 工具条（语言 + 复制）默认只在标了语言时挂：正文里随手写的一行 ` ``` `
        // 后面跟着两行示意文字，摆一条空带子只是噪音。但**大块的无语言围栏**要挂
        // ——那种块就是一段等着被粘贴走的东西（提示词 / 清单），没有复制入口等于
        // 只能长按拖选。判据见 `fenceBanner`。
        <CodeBlock
          key={key}
          code={b.content}
          lang={b.lang}
          trailing={trailing}
          banner={fenceBanner(b.lang, b.content)}
        />
      );
    case "heading": {
      // 标题也要能断：模型常把一长串路径 / 文件名写在标题里，`text-ink` 那几档字号
      // 更大，撑破的宽度也更明显。
      const cls = `font-semibold text-ink [overflow-wrap:anywhere] ${HEADING_CLASS[Math.min(Math.max(b.level, 1), 6) - 1]}`;
      const children = renderInline(b.text, `h${key}`, media, collapsibleImages, fileLinks, fileScope);
      const Tag = (`h${b.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
      return (
        <Tag key={key} className={cls}>
          {children}
          {trailing}
        </Tag>
      );
    }
    case "list": {
      const Tag = b.ordered ? "ol" : "ul";
      return (
        <Tag key={key} className={`${b.ordered ? "list-decimal" : "list-disc"} space-y-1 pl-5`}>
          {b.items.map((it, j) => (
            // 列表项是最常出现「一整条长路径」的地方（模型爱用 `- /very/long/path…`
            // 罗列文件），不折就是一整行横向溢出。
            <li key={j} className="[overflow-wrap:anywhere]" style={it.indent > 0 ? { marginLeft: it.indent * 12 } : undefined}>
              {renderInline(it.text, `l${key}-${j}`, media, collapsibleImages, fileLinks, fileScope)}
              {j === b.items.length - 1 && trailing}
            </li>
          ))}
        </Tag>
      );
    }
    case "quote":
      return (
        <blockquote key={key} className="border-l-2 border-line pl-3 text-muted">
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
            {renderInline(b.text, `q${key}`, media, collapsibleImages, fileLinks, fileScope)}
            {trailing}
          </p>
        </blockquote>
      );
    case "table":
      return (
        // 表格这里是**内层**横向滚动：宽表有列对齐语义，逐格折行会把表读坏。
        // 外层消息区已经 `overflow-x-hidden`，所以滚动只发生在这张表自己的容器里。
        <div key={key}>
          <div className="thin-scroll max-w-full overflow-x-auto">
            <table className="chat-sub min-w-full border-collapse">
              <thead>
                <tr>
                  {b.head.map((cell, j) => (
                    <th
                      key={j}
                      className="border border-line bg-panel px-2 py-1 text-left font-semibold text-ink"
                    >
                      {renderInline(cell, `th${key}-${j}`, media, collapsibleImages, fileLinks, fileScope)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, j) => (
                  <tr key={j}>
                    {row.map((cell, k) => (
                      <td key={k} className="border border-line px-2 py-1 align-top text-ink-2">
                        {renderInline(cell, `td${key}-${j}-${k}`, media, collapsibleImages, fileLinks, fileScope)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* 表格没有「可以贴光标」的文本末尾（最后一行是单元格，插流式光标等于往
              表格里塞一个不是单元格的节点）。放在表下方**同一行**（不换行），流式
              光标因此只是跟在表格下面，不会多占一段 `space-y-3` 的间距。 */}
          {trailing && <span className="block">{trailing}</span>}
        </div>
      );
    case "hr":
      return (
        <div key={key}>
          <hr className="border-line" />
          {trailing && <span className="block">{trailing}</span>}
        </div>
      );
    case "para":
      return (
        // `[overflow-wrap:anywhere]` 而不是 `break-words`：后者只在「单词」层面断，
        // 而中文没有空格、长文件名/长路径/长 hash 也都没有断点——`break-words` 对它们
        // 完全无效，那串东西会直接撑破气泡（截图里的超长文件名就是这样）。`anywhere`
        // 只在**需要**时才断，正常段落不受影响，而且它参与 min-content 计算——这一点
        // 决定了 flex/grid 里的这一列能不能被正确压窄。`break-all` 不给：那会在英文
        // 单词中间随意断开，正文读起来全是碎词。
        <p key={key} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          {renderInline(b.text, `p${key}`, media, collapsibleImages, fileLinks, fileScope)}
          {trailing}
        </p>
      );
    default:
      return null;
  }
}

/**
 * Markdown → 纯文本，给**单行摘要**这类预览用（思考行的折叠摘要就是它）。
 *
 * 正文既然按 Markdown 渲染了，摘要就不能再把 `` ` `` 与 `**` 原样摆出来——同一句话
 * 点开是有格式的、收起是一串标记，读起来像两段不同的文本。只剥标记，不做别的
 * 加工（不截断、不换行归一），调用方按自己的口径处理长度。
 */
export function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    // 只剩半截围栏（流式正好切在开头那一行）也要剥掉，否则摘要开头是一串反引号。
    .replace(/^\s*```[\w+-]*\s*$/gm, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d{1,9}[.)]\s+/gm, "")
    .replace(/!\[([^\]]*)\]\([^)\s]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)([^*_]+)\1/g, "$2")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, "$1")
    .replace(/(?<![\w_])_([^_\n]+)_(?![\w_])/g, "$1");
}

/**
 * 整段就是一个裸 JSON 对象 / 数组时取出来：findings 渲染卡片，其余按代码块。
 *
 * 模型经常无视「用 ```json 包起来」的要求直接吐一整段 JSON（实测 code-review 技能
 * 的审查报告：子代理最终回答是 9.8KB 的 JSON 数组，一个围栏都没有）。没有围栏时
 * 它会被 `parseBlocks` 当成普通段落 + 行内 `code` 摊在屏幕上：没有等宽、没有缩进、
 * 长 JSON 在手机上折成一团。**只在整段内容都能 `JSON.parse` 且是对象/数组时**才
 * 接管，带解释文字或半截流式内容照旧按正文渲染，不猜。
 */
function bareJsonValue(text: string): { value: unknown; source: string } | undefined {
  const trimmed = text.trim();
  if (trimmed.length < 2) return undefined;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return undefined;
    return { value: parsed, source: trimmed };
  } catch {
    return undefined;
  }
}

/** 整段 JSON 是审查结论（findings 数组）时，把每条渲染成卡片而不是代码块。 */
function findingsOfJson(text: string): FindingInfo[] | undefined {
  const json = bareJsonValue(text);
  if (!json) return undefined;
  const info = parseFindingsValue(json.value);
  return info && info.findings.length > 0 ? info.findings : undefined;
}

/**
 * 极简 Markdown：块级结构 + 行内标记，全部走 React 节点，不碰 dangerouslySetInnerHTML。
 *
 * `className` 加在根节点上，用来覆盖默认的正文排版（思考过程是次级阅读档的灰色小字，
 * 与回答正文不是一档）。`chat-text` 的字号写在**根节点自己身上**，所以光在外层套
 * 一个 `text-[…]` 压不住它——必须从这里传进去（Tailwind 的 utilities 层排在
 * components 之后，同元素的字号类才盖得住 `.chat-text`）。
 *
 * `trailing` 挂在**最后一个块的内侧**，不另起一个块：流式光标要贴在正文末尾，
 * 作为兄弟节点挂进来会多占一行（`space-y-3` 的间距加上块级盒子），看起来像文末
 * 空了一行、光标自己浮在下面。
 */
export function Markdown({
  text,
  className = "",
  trailing,
  collapsibleImages = false,
  fileLinks = false,
}: {
  text: string;
  className?: string;
  trailing?: ReactNode;
  /**
   * 正文图片默认折叠，展开时才渲染 `<img>`（见 `MarkdownImage`）。
   *
   * 只给回答正文（`AssistantBubble`）开：它在阅读时最可能内嵌多张大图，默认收起
   * 能把首屏的网络请求省掉；其他调用方（思考、文件预览、工具正文）保持原样。
   */
  collapsibleImages?: boolean;
  /**
   * 把正文里引用的工作区文件变成可点入口（行内代码路径 / 相对 Markdown 链接），
   * 点击交给 `MarkdownMediaContext.openFile` 在右侧栏预览。
   *
   * 只给助手最终回答单开（`AssistantBubble` 在 `!streaming && showCopy` 时传 true）；
   * 思考、过渡正文、注入正文、md 预览与工具正文保持纯文本——否则思维链里的路径会
   * 跟着频繁发 stat 请求。需要 `MarkdownMediaContext` 同时提供 `openFile`，否则不生效。
   */
  fileLinks?: boolean;
}) {
  const media = useContext(MarkdownMediaContext);
  const fileScope = useContext(MarkdownFileScopeContext);
  const blocks = useMemo(() => {
    const out: Block[] = [];
    for (const seg of splitFences(text)) {
      if (seg.type === "code") {
        // 模型把审查结论包进 ```json 时也按卡片渲染（和裸 JSON 一个口径）。
        if (!seg.lang || seg.lang === "json" || seg.lang === "jsonc") {
          const findings = findingsOfJson(seg.content);
          if (findings) {
            out.push({ type: "findings", findings });
            continue;
          }
        }
        out.push({ type: "code", lang: seg.lang, content: seg.content });
        continue;
      }
      const json = bareJsonValue(seg.content);
      if (json !== undefined) {
        const findings = parseFindingsValue(json.value)?.findings;
        // 空数组 / 普通 JSON 仍按代码块：只有真的是 findings 才换成卡片。
        if (findings && findings.length > 0) out.push({ type: "findings", findings });
        else out.push({ type: "code", lang: "json", content: json.source });
      } else {
        out.push(...parseBlocks(seg.content));
      }
    }
    return out;
  }, [text]);

  return (
    <div className={`chat-text space-y-3 ${className}`}>
      {blocks.map((b, i) =>
        renderBlock(
          b,
          i,
          media,
          i === blocks.length - 1 ? trailing : undefined,
          collapsibleImages,
          fileLinks,
          fileScope,
        ),
      )}
    </div>
  );
}
