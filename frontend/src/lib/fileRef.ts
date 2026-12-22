// 正文里的「文件引用」：从行内代码 / 相对链接认出工作区文件，并在点击时交给右侧栏预览。
//
// 对齐 DSH 的两条过滤：
//   1. **行内代码只认本轮产出 / 交付的文件**（Write/Edit 成功的改动 + `present_files`
//      交付），按精确路径匹配；只写文件名时按**唯一 basename** 匹配，同名多个则保持
//      普通文本（不猜，免得点开错文件）。正文里顺口提到的其他路径不会变成链接。
//   2. **代码文件不参与自动识别**：回答里动辄罗列一堆 `.ts/.go/.json`，全变成可点会
//      非常吵；只把文档 / 图片 / 音视频 / 归档等交付型文件当文件引用。显式的
//      Markdown 链接 `[x](path)` 是明确意图，不套第 2 条（但仍需工作区内真实文件）。
// 识别分两步：`parseFileRef` 做纯字符串归一（相对 cwd、去掉 `:行号` 后缀、拒绝工作区
// 外路径）；`workspaceFileExists` 走一次 `/api/fs/stat` 确认它是真实存在的普通文件。
// stat 只问元数据、不读内容，并且只缓存「确认是文件」的结果（文件可能稍后才被创建，
// 负结果不能永久记住）。
import { absolutePath, relativeToWorkspace, withinWorkspace } from "./filePath";
import { apiFetch } from "./runtime";
import { resolveMedia } from "./markdownMedia";

export interface FileRef {
  /** 工作区相对路径（右侧栏文件标签与 `/api/fs/file` 要的写法）。 */
  rel: string;
  /** 路径末尾 `:12` / `:12:3` / `#L12` 里的起始行号（仅保留信息，不参与打开）。 */
  line?: number;
}

/**
 * 常见文件扩展名。只用来筛选「像路径」的行内代码，减少无意义的 stat 请求；
 * 真正的判定仍是后面的 stat。`env` 故意不在里面：`.env` 走点文件分支，
 * 而 `process.env` 这种代码片段不该被当成路径去问。
 */
const KNOWN_EXT = new Set([
  "txt", "md", "markdown", "mdx", "json", "jsonl", "jsonc", "yaml", "yml", "toml", "ini", "conf", "cfg", "log",
  "go", "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "css", "scss", "sass", "less", "html", "htm",
  "xml", "svg", "py", "pyi", "rb", "rs", "java", "kt", "kts", "c", "h", "cc", "cpp", "cxx", "hpp", "cs",
  "php", "swift", "m", "mm", "scala", "sc", "dart", "ex", "exs", "erl", "hrl", "clj", "cljs", "hs", "lua",
  "pl", "pm", "r", "jl", "zig", "nim", "vue", "svelte", "astro", "sh", "bash", "zsh", "fish", "ps1", "bat",
  "cmd", "sql", "graphql", "gql", "proto", "thrift", "cmake", "mk", "gradle", "groovy", "tf", "tfvars", "hcl",
  "nix", "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "tif", "tiff", "pdf", "docx", "xlsx",
  "pptx", "doc", "xls", "ppt", "odt", "ods", "odp", "rtf", "epub", "csv", "tsv", "lock", "sum", "mod",
  "ipynb", "tex", "bib", "wasm", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
]);

/** 没有扩展名、但在项目里最常见的根文件名（大小写不敏感）。 */
const KNOWN_NAMES = new Set([
  "makefile", "dockerfile", "license", "licence", "readme", "changelog", "agents", "procfile",
  "gemfile", "rakefile", "justfile", "vagrantfile", "jenkinsfile",
]);

/**
 * 允许自动识别的「交付型」扩展名：文档 / 表格 / 图片 / 音视频 / 归档。
 *
 * 源码、配置、脚本、样式、标记（`.ts` `.json` `.yaml` `.sh` `.css` `.html` …）都不在
 * 里面——它们才是对话里的噪音来源；想看源码走工具卡片或显式 Markdown 链接。
 */
const LINKABLE_EXT = new Set([
  "md", "markdown", "mdx", "txt", "rst", "adoc", "pdf", "docx", "doc", "xlsx", "xls", "pptx", "ppt",
  "odt", "ods", "odp", "rtf", "epub", "csv", "tsv",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "tif", "tiff",
  "mp4", "mov", "webm", "mp3", "wav", "flac", "m4a", "ogg",
  "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
]);

const LINKABLE_NAMES = /^(?:readme|license|licence|changelog)(?:[._-].*)?$/i;

/** 这个路径是不是允许自动变成可点引用的文件（非代码、交付型）。 */
export function isLinkableFile(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (!base) return false;
  if (LINKABLE_NAMES.test(base)) return true;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return false;
  return LINKABLE_EXT.has(base.slice(dot + 1));
}

/** 行尾的行号写法：`:12`、`:12:3`、`:12-20`、`#L12`、`#L12-L20`。 */
const LINE_SUFFIX = /^(.*?)(?::(\d+)(?:[:\-](\d+))?|#L(\d+)(?:-L?(\d+))?)$/;

/** 路径部分允许的字符：字母数字（含中文等 Unicode）、点、下划线、@、加号、连字符、斜杠。 */
const PATH_CHARS = /^[\p{L}\p{N}._@+\-/]+$/u;

function looksLikePath(part: string): boolean {
  if (part.startsWith("-")) return false;
  if (part.includes("/")) return true;
  const base = part.slice(part.lastIndexOf("/") + 1);
  if (base === "" || base === "." || base === "..") return false;
  // 点文件（`.env`、`.gitignore`）：只认「只有一个前导点」的写法；`process.env` 不算。
  if (base.startsWith(".") && base.length > 1 && !base.slice(1).includes(".")) return true;
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    return KNOWN_EXT.has(base.slice(dot + 1).toLowerCase());
  }
  return KNOWN_NAMES.has(base.toLowerCase());
}

interface ParsedRef extends FileRef {
  /** 原 token 只是单个文件名（没有 `/`），允许按唯一 basename 回查本轮产物。 */
  bare: boolean;
}

function parseParts(raw: string, cwd: string): ParsedRef | undefined {
  if (!cwd) return undefined;
  // 行内代码里的路径不应带空白（`go test`、`src/a.ts ` 都不是文件引用）；
  // 链接 href 在正则里已经排除了空白。这里不 trim，避免把带空白的片段误认成路径。
  if (!raw || raw.length > 4096 || /\s/.test(raw)) return undefined;
  const token = raw;
  if (token.endsWith("/")) return undefined;

  let part = token;
  let line: number | undefined;
  const m = LINE_SUFFIX.exec(token);
  if (m?.[1]) {
    part = m[1];
    const n = Number(m[2] ?? m[4]);
    if (Number.isFinite(n) && n > 0) line = n;
  }
  if (!part || part.endsWith("/")) return undefined;
  if (!PATH_CHARS.test(part)) return undefined;
  if (part.startsWith("~/") || !looksLikePath(part)) return undefined;

  const target = resolveMedia(part, cwd);
  if (target.kind !== "workspace") return undefined;
  const rel = target.rel;
  if (!rel || rel === "." || rel.startsWith("../") || rel.endsWith("/")) return undefined;
  const bare = !part.includes("/");
  return line === undefined ? { rel, bare } : { rel, line, bare };
}

function publicRef(ref: ParsedRef, rel = ref.rel): FileRef {
  return ref.line === undefined ? { rel } : { rel, line: ref.line };
}

/**
 * 把一个 token（行内代码内容或 Markdown 链接的 href）解析成工作区文件引用。
 *
 * @returns 归一化后的相对路径（附可选行号）；不是工作区内文件路径时返回 undefined。
 * 不检查文件是否真的存在——那一步由 `workspaceFileExists` 异步完成。
 */
export function parseFileRef(raw: string, cwd: string): FileRef | undefined {
  const parsed = parseParts(raw, cwd);
  return parsed ? publicRef(parsed) : undefined;
}

/**
 * 行内代码自动引用的解析（DSH 口径）：在 `parseFileRef` 的结构归一之后，还必须在
 * 本轮产出 / 交付的 `allowed` 集合里：
 *   - 写了完整路径（`docs/a.md` / 绝对路径）→ 精确匹配；
 *   - 只写了文件名（`a.md`）→ 找本轮产物里**唯一**同名文件；同名两个以上不猜。
 */
export function resolveProducedFileRef(
  raw: string,
  cwd: string,
  allowed: ReadonlySet<string>,
): FileRef | undefined {
  const parsed = parseParts(raw, cwd);
  if (!parsed) return undefined;
  if (allowed.has(parsed.rel) && isLinkableFile(parsed.rel)) return publicRef(parsed);
  if (!parsed.bare) return undefined;
  const matches = [...allowed].filter((rel) => {
    if (!isLinkableFile(rel)) return false;
    const slash = rel.lastIndexOf("/");
    return (slash < 0 ? rel : rel.slice(slash + 1)) === parsed.rel;
  });
  return matches.length === 1 ? publicRef(parsed, matches[0]!) : undefined;
}

/**
 * 一轮「可自动引用的文件」集合（工作区相对路径）。
 *
 * 输入是本轮成功改动 + 交付声明的原始路径（相对 / 绝对都可能），这里统一归一成
 * 工作区相对路径，并过滤掉代码类文件（见 `isLinkableFile`）。工作区外的路径不收
 * （右侧栏的相对路径预览只覆盖 cwd 内文件）。
 */
export function fileRefScope(paths: Iterable<string>, cwd: string): ReadonlySet<string> {
  const out = new Set<string>();
  if (!cwd) return out;
  for (const path of paths) {
    const abs = absolutePath(path, cwd);
    if (!abs || !withinWorkspace(abs, cwd)) continue;
    const rel = relativeToWorkspace(abs, cwd);
    if (!rel || rel === "." || rel.startsWith("/")) continue;
    if (!isLinkableFile(rel)) continue;
    out.add(rel);
  }
  return out;
}

/** 「确认是普通文件」的正缓存：只缓存 true，负结果留着下次重问（文件可能刚被创建）。 */
const fileCache = new Set<string>();
const pending = new Map<string, Promise<boolean>>();

function cacheKey(cwd: string, rel: string): string {
  return `${cwd}\u0000${rel}`;
}

/**
 * 问一次「这个工作区相对路径是不是真实存在的普通文件」（目录不算）。
 *
 * 失败 / 404 / 403 一律当 false，不抛错；同一路径的并发请求共用一次 stat。
 * 结果只缓存成功的情况——模型刚在正文里提到一个还没写出来的文件时，拿到 404 后
 * 文件创建了、下一处再提到它仍应能变成可点链接。
 */
export function workspaceFileExists(cwd: string, rel: string): Promise<boolean> {
  if (!cwd || !rel) return Promise.resolve(false);
  const key = cacheKey(cwd, rel);
  if (fileCache.has(key)) return Promise.resolve(true);
  const running = pending.get(key);
  if (running) return running;
  const query = new URLSearchParams({ cwd, path: rel });
  const task = apiFetch<{ dir?: boolean }>(`/api/fs/stat?${query.toString()}`)
    .then((body) => {
      const ok = body?.dir === false;
      if (ok) fileCache.add(key);
      return ok;
    })
    .catch(() => false)
    .then((ok) => {
      pending.delete(key);
      return ok;
    });
  pending.set(key, task);
  return task;
}

/** 仅测试用：清掉模块级缓存。 */
export function resetFileRefCache(): void {
  fileCache.clear();
  pending.clear();
}
