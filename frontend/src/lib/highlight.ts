// 语法高亮：shiki（JS 正则引擎，不加载 oniguruma WASM）＋ CSS 变量主题。
//
// 参照 dsh 的做法（`@deepseek-ai/dsh-client-ui-primitives` 的 `markdown/highlight`）：
//
// 1. **颜色不用写死的内联值**，而是 `--shiki-token-*` 自定义属性。主题切换只改
//    `styles.css` 里那一组变量，渲染层完全不知道当前是浅色还是深色——这正是把
//    「代码块永远是黑底白字」改成「跟随主题」的关键：以前 `Markdown` 的代码块写死
//    `bg-[#0f1115] text-[#e5e7eb]`，浅色主题下是一块突兀的黑板。
// 2. **整个 shiki（引擎 + 语法）是懒加载的一个 chunk**：引擎（vscode-textmate 那套
//    分词器）加上入口三套语法约 400KB，全塞进首屏等于让「新对话页」「设置页」这些
//    根本没有代码的地方也付这份钱。模块加载完、第一次分词跑通之前一律返回
//    `undefined`（调用方渲染纯文本），加载完成由 `subscribeGrammarLoaded` 通知
//    订阅者重渲染。入口在 `main.tsx` 里就 `warmUpHighlighting()`，用户打开一条对话
//    时通常已经就绪。
// 3. **入口只预载最常用的三套语法**（TS / shell / JSON），其余按语法 id 动态 import
//    （`LAZY_GRAMMARS`）：TypeScript 一份就 190KB，全量三百多份语法不必。
// 4. **语言别名用 Map 而不是对象字面量**：围栏的语言标记是模型写的，
//    `constructor` / `__proto__` 这种名字会命中原型链上的成员，直接让渲染崩掉。
// 5. **认不出的语言、超长的代码块一律退回纯文本**——仍然等宽、仍然用同一套前景色，
//    不报错。高亮是锦上添花，不能成为「这段代码显示不出来」的原因。
// 注意：下面这些是 **type-only** import，打包时会被完全擦除，不会把 shiki 拉进首屏。
// 真正的运行期依赖只在 `loadHighlighter()` 里通过 `import()` 加载。
import type { HighlighterCore, LanguageRegistration } from "shiki/core";

/**
 * 一段同色的文本（一行的若干个 run 顺序拼接就是这一行的原文）。
 *
 * `color` 是 `var(--shiki-token-*)` 这样的 CSS 变量引用，不是具体颜色值。
 */
export interface HighlightRun {
  text: string;
  color: string;
}

/** 一行高亮结果；空行是空数组。 */
export type HighlightLine = HighlightRun[];

/**
 * 高亮预算。
 *
 * shiki 的代价随行数线性增长（本机实测：热身后约 0.2ms/行，80 行 21ms、300 行 60ms、
 * 3000 行 600ms 量级），而代码块在对话里可能是一整份文件——几百行的块要在移动端
 * 连续渲染几次就是肉眼可见的卡顿。超限退回纯文本，界面上只是没有颜色，内容一个字
 * 都不少。
 *
 * 静态 300 行 / 40k 字符；流式（`streaming`）压到 60 行 / 8k：流式每来一小段增量
 * 就要整块重算，长块在手机上会拖成幻灯片，等这一轮写完再一次性着色。
 *
 * **不要拿它去高亮整份文件**（右侧栏的文件预览、几 MB 的日志）：那是主线程上一次
 * 几百毫秒的同步阻塞，而那个面板的全部意义就是「点开就能看」。文件预览因此仍然是
 * 行号 + 纯文本。
 */
const STATIC_MAX_LINES = 300;
const STATIC_MAX_CHARS = 40_000;
const STREAMING_MAX_LINES = 60;
const STREAMING_MAX_CHARS = 8_000;

/** 入口预载的三套语法的 id（`LanguageRegistration.name`）。 */
const BOOT_LANG_IDS = ["typescript", "shellscript", "json"];

/**
 * 其余语法按需动态加载；键是语法 id。
 *
 * **这些 import 在模块加载之后才会真正发起**（`loadEngine` 里那一批是同一条
 * 懒加载 chunk 的一部分），不会让首屏多下一个字节。
 */
const LAZY_GRAMMARS = new Map<string, () => Promise<{ default: LanguageRegistration[] }>>([
  ["python", () => import("@shikijs/langs/python")],
  ["ruby", () => import("@shikijs/langs/ruby")],
  ["go", () => import("@shikijs/langs/go")],
  ["rust", () => import("@shikijs/langs/rust")],
  ["java", () => import("@shikijs/langs/java")],
  ["c", () => import("@shikijs/langs/c")],
  ["cpp", () => import("@shikijs/langs/cpp")],
  ["csharp", () => import("@shikijs/langs/csharp")],
  ["kotlin", () => import("@shikijs/langs/kotlin")],
  ["swift", () => import("@shikijs/langs/swift")],
  ["php", () => import("@shikijs/langs/php")],
  ["yaml", () => import("@shikijs/langs/yaml")],
  ["toml", () => import("@shikijs/langs/toml")],
  ["ini", () => import("@shikijs/langs/ini")],
  ["markdown", () => import("@shikijs/langs/markdown")],
  ["mdx", () => import("@shikijs/langs/mdx")],
  ["html", () => import("@shikijs/langs/html")],
  ["css", () => import("@shikijs/langs/css")],
  ["scss", () => import("@shikijs/langs/scss")],
  ["less", () => import("@shikijs/langs/less")],
  ["sql", () => import("@shikijs/langs/sql")],
  ["xml", () => import("@shikijs/langs/xml")],
  ["lua", () => import("@shikijs/langs/lua")],
  ["diff", () => import("@shikijs/langs/diff")],
  ["dockerfile", () => import("@shikijs/langs/dockerfile")],
]);

/**
 * 围栏标记 / 文件后缀 → 语法 id。
 *
 * 值不在 {@link LAZY_GRAMMARS} 里、也不在 {@link BOOT_LANG_IDS} 里的（例如 `text`、
 * `log`）走纯文本分支。Map 是刻意的选择（见文件头第 4 条）。
 */
const LANG_ALIASES = new Map<string, string>([
  ["typescript", "typescript"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["javascript", "typescript"],
  ["js", "typescript"],
  ["jsx", "typescript"],
  ["mjs", "typescript"],
  ["cjs", "typescript"],
  ["shellscript", "shellscript"],
  ["bash", "shellscript"],
  ["sh", "shellscript"],
  ["shell", "shellscript"],
  ["zsh", "shellscript"],
  ["json", "json"],
  ["jsonc", "json"],
  ["json5", "json"],
  ["py", "python"],
  ["python", "python"],
  ["rb", "ruby"],
  ["ruby", "ruby"],
  ["go", "go"],
  ["rs", "rust"],
  ["rust", "rust"],
  ["java", "java"],
  ["c", "c"],
  ["h", "c"],
  ["cpp", "cpp"],
  ["c++", "cpp"],
  ["hpp", "cpp"],
  ["cs", "csharp"],
  ["csharp", "csharp"],
  ["kotlin", "kotlin"],
  ["kt", "kotlin"],
  ["swift", "swift"],
  ["php", "php"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["toml", "toml"],
  ["ini", "ini"],
  ["conf", "ini"],
  ["md", "markdown"],
  ["markdown", "markdown"],
  ["mdx", "mdx"],
  ["html", "html"],
  ["htm", "html"],
  ["vue", "html"],
  ["css", "css"],
  ["scss", "scss"],
  ["less", "less"],
  ["sql", "sql"],
  ["xml", "xml"],
  ["svg", "xml"],
  ["lua", "lua"],
  ["diff", "diff"],
  ["patch", "diff"],
  ["dockerfile", "dockerfile"],
  ["docker", "dockerfile"],
]);

/** shiki 的懒加载 chunk 装回来之后保存的那一份。 */
interface Engine {
  highlighter: HighlighterCore;
}

let engine: Engine | undefined;
let loading: Promise<void> | undefined;

/** 已经发起过（加载中或已加载）的懒加载语法，保证每份只请求一次。 */
const requested = new Set<string>();
const listeners = new Set<() => void>();
let loadCount = 0;

/** 通知所有订阅者重渲染（语法或引擎到位）。 */
function notify(): void {
  loadCount += 1;
  for (const listener of listeners) listener();
}

/**
 * 加载 shiki 引擎与入口语法（幂等）。
 *
 * 这里是**唯一**的 `import("shiki")` 调用点：把它放在函数里，打包器才会把整个
 * shiki 拆成独立 chunk，而不是并进首屏那一份。
 */
export function loadHighlighter(): Promise<void> {
  loading ??= (async () => {
    const [{ createHighlighterCoreSync, createCssVariablesTheme }, { createJavaScriptRegexEngine }, ts, sh, json] =
      await Promise.all([
        import("shiki/core"),
        import("shiki/engine/javascript"),
        import("@shikijs/langs/typescript"),
        import("@shikijs/langs/shellscript"),
        import("@shikijs/langs/json"),
      ]);
    // 调色板主题只发 `--shiki-*` 自定义属性，具体颜色在 `styles.css` 里按主题给。
    // `fontStyle: false`：注释/弃用标记的斜体在中文与移动端上可读性差，且这一层
    // 只该表达「这是什么」（颜色），不该顺手改字形。
    const theme = createCssVariablesTheme({
      name: "css-variables",
      variablePrefix: "--shiki-",
      fontStyle: false,
    });
    engine = {
      highlighter: createHighlighterCoreSync({
        themes: [theme],
        langs: [ts.default, sh.default, json.default],
        // `forgiving` 让个别不合法的模式退化成字面匹配，而不是整块抛错。
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      }),
    };
    // 编译发生在第一次分词时（本机约 0.3s）。在这里先跑一遍，把成本挪到「刚加载完
    // 引擎」这一刻，而不是落在「正文里第一块代码要渲染」的那一帧，否则表现为正文
    // 先出一段、再刷成有色。
    warmUp(engine.highlighter);
  })().then(notify, () => {
    // 加载失败（chunk 404 / 离线）就一直按纯文本渲染：高亮不该让页面报错。
  });
  return loading;
}

/** 把三套入口语法的分词器编译一遍。失败没有后果——真正的分词还会再试。 */
function warmUp(highlighter: HighlighterCore): void {
  for (const [lang, sample] of [
    ["typescript", "const answer: number = 42"],
    ["shellscript", 'printf "%s\\n" "$HOME"'],
    ["json", '{"ready":true}'],
  ] as const) {
    try {
      highlighter.codeToTokens(sample, { lang, theme: "css-variables" });
    } catch {
      // 忽略：这一次预热不成功不影响后续调用。
    }
  }
}

/**
 * 订阅「引擎 / 语法到位」事件（`useSyncExternalStore` 的 subscribe 形态）。
 *
 * 首次渲染时引擎还在加载、或某种语法还没到，只能先出纯文本；到位后命中这个回调，
 * 组件重渲染一次就变成高亮结果。
 */
export function subscribeGrammarLoaded(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 加载计数：每次引擎/语法到位自增，作为 `useSyncExternalStore` 的 snapshot。 */
export function grammarLoadCount(): number {
  return loadCount;
}

/** 语法是否已经可用；懒加载的会在这里发起一次 import 并返回 false。 */
function ensureGrammar(resolved: string): boolean {
  const current = engine;
  if (current === undefined) return false;
  if (BOOT_LANG_IDS.includes(resolved)) return true;
  const load = LAZY_GRAMMARS.get(resolved);
  if (load === undefined) return false;
  if (current.highlighter.getLoadedLanguages().includes(resolved)) return true;
  if (!requested.has(resolved)) {
    requested.add(resolved);
    void load()
      .then((mod) => {
        try {
          current.highlighter.loadLanguageSync(mod.default);
        } catch {
          return;
        }
        notify();
      })
      .catch(() => undefined);
  }
  return false;
}

/** 把围栏标记解析成语法 id；认不出返回 undefined（调用方走纯文本）。 */
export function resolveLanguage(lang: string | undefined): string | undefined {
  if (lang === undefined) return undefined;
  const key = lang.trim().toLowerCase();
  if (key === "") return undefined;
  return LANG_ALIASES.get(key);
}

/**
 * 按文件名（或路径）推断语法 id。
 *
 * 取最后一段路径、最后一个点之后的后缀（`.env` 这种点开头的也算——前缀为空，
 * 后缀是 `env`）；没有后缀、后缀不在表里都返回 undefined，调用方渲染纯文本。
 * 只认后缀，**不做内容嗅探**：文件名是模型/用户给的，而猜测内容等于给一个
 * 「读起来像代码」的文本着色，那比不着色更误导。
 */
export function languageForPath(path: string): string | undefined {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  const dot = name.lastIndexOf(".");
  if (dot < 0) return undefined;
  return LANG_ALIASES.get(name.slice(dot + 1).toLowerCase());
}

/**
 * 高亮结果的缓存。
 *
 * 同一段代码会被反复分词：展开/收起过程、滚出视口再滚回来、切档位（简洁/标准/详细
 * 会重建卡片）、以及同一段命令在正文与工具卡片里各出现一次。热身后约 0.2ms/行，
 * 一段 200 行的代码就是 40ms —— 每次 `useMemo` miss 都要付一遍。
 *
 * 键是 `语言 + 换行 + 原文`：语言不同分词结果不同，必须一起进键。
 *
 * 上限按**条数**而不是字节数：单块受 `STATIC_MAX_CHARS`（40k 字符）约束，所以
 * 120 条的理论上限是 4.8M 字符的原文，加上分词结果是几十 MB 量级——那只是上限，
 * 实际对话里的代码块远小于 40k，而且滚动淘汰会把它压在几百 KB 到几 MB。
 * 若将来发现 NAS 上内存吃紧，先调小 `CACHE_MAX`，不要改成按字节计（每次 put 都要
 * 算一遍长度，而 `STATIC_MAX_CHARS` 已经把单条封顶了）。
 * **不缓存 `streaming` 的块**：它们每帧都在变，缓存只会把真正有价值的条目挤出去。
 */
const CACHE_MAX = 120;
/** 导出给测试用（淘汰策略要按它构造数据）。 */
export const HIGHLIGHT_CACHE_MAX = CACHE_MAX;
const cache = new Map<string, HighlightLine[]>();

/** 命中就把它挪到 Map 末尾（Map 保持插入序，末尾即「最近用过」）。 */
function cacheGet(key: string): HighlightLine[] | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cachePut(key: string, value: HighlightLine[]): void {
  cache.set(key, value);
  if (cache.size <= CACHE_MAX) return;
  // 从最旧的一端淘汰。Map 的迭代顺序就是插入顺序，而命中时已经把条目挪到末尾，
  // 所以第一个就是最久没用的那条。
  for (const oldest of cache.keys()) {
    cache.delete(oldest);
    if (cache.size <= CACHE_MAX) break;
  }
}

/** 仅用于测试：清空缓存（不同用例之间的代码片段可能同名同内容）。 */
export function __resetHighlightCache(): void {
  cache.clear();
}

/**
 * 把代码分词成「每行若干个同色 run」。
 *
 * 返回 `undefined` 的情况一律由调用方渲染纯文本：没有语言标记、语言不认识、
 * 引擎或语法还在加载、或者这块代码超出了高亮预算（`streaming` 时预算更小）。
 */
export function highlightLines(code: string, lang: string | undefined, streaming = false): HighlightLine[] | undefined {
  // 测试环境默认关闭高亮（`test-setup.ts` 的 `__ccwebNoHighlight`）：shiki 是懒加载的，
  // 到位后会把纯文本换成一堆 token span，纯文本断言就会随 chunk 何时回来而偶发失败。
  // 需要测高亮的用例自己把这个开关关掉并 `await loadHighlighter()`。
  if ((globalThis as { __ccwebNoHighlight?: boolean }).__ccwebNoHighlight === true) return undefined;
  const resolved = resolveLanguage(lang);
  if (resolved === undefined) return undefined;
  const trimmed = code.replace(/\n$/, "");
  if (trimmed === "") return undefined;
  const lines = trimmed.split("\n");
  const maxLines = streaming ? STREAMING_MAX_LINES : STATIC_MAX_LINES;
  const maxChars = streaming ? STREAMING_MAX_CHARS : STATIC_MAX_CHARS;
  if (lines.length > maxLines || trimmed.length > maxChars) return undefined;
  // 引擎还没到（入口的 `warmUpHighlighting` 还没跑完、或这个模块被单独用起来）：
  // 顺手踢一次加载，到位后由订阅者重渲染。**不阻塞**这次渲染——这一帧先出纯文本。
  if (engine === undefined) {
    void loadHighlighter();
    return undefined;
  }
  if (!ensureGrammar(resolved)) return undefined;
  // 流式块不进缓存：它每帧都在长，键跟着变，缓存里全是不会再命中的半截代码。
  if (!streaming) {
    const key = `${resolved}\n${trimmed}`;
    const hit = cacheGet(key);
    if (hit !== undefined) return hit;
    const computed = tokenize(trimmed, resolved);
    if (computed !== undefined) cachePut(key, computed);
    return computed;
  }
  return tokenize(trimmed, resolved);
}

/** 真正的分词。抽出来是为了让缓存分支只在一处决定「要不要写回」。 */
function tokenize(trimmed: string, resolved: string): HighlightLine[] | undefined {
  const current = engine;
  if (current === undefined) return undefined;
  try {
    const { tokens } = current.highlighter.codeToTokens(trimmed, { lang: resolved, theme: "css-variables" });
    // shiki 会在末尾补一行空的（原文以换行结尾时），丢掉它，行数才与调用方一致。
    const last = tokens[tokens.length - 1];
    const kept = tokens.length > 1 && last !== undefined && last.length === 0 ? tokens.slice(0, -1) : tokens;
    return kept.map((line) => line.map((token) => ({ text: token.content, color: token.color ?? "inherit" })));
  } catch {
    // 语法本身有 bug、或某一行触发引擎上限：退回纯文本，不影响这段代码显示。
    return undefined;
  }
}

/**
 * 预热：入口就调一次，把 shiki 那个 chunk 与三套语法的编译提前到空闲时。
 *
 * **不要等到第一块代码出现时才加载**：那样展开一条满是代码的历史对话，会先看到
 * 满头灰字、几百毫秒后整屏刷成彩色。
 *
 * 时机是 `requestIdleCallback`（3 秒兜底）：chunk 有 400KB（引擎 + 三套语法），
 * 比入口包的一半还大，`setTimeout(0)` 等于在首屏刚画完那一帧就跟它抢带宽——
 * NAS 上首屏本来就慢，这一下会明显拖后对话区上屏。idle 之后下载不影响任何
 * 已经可见的内容；用户真在这几秒里就打开了一段代码，那一帧按纯文本渲染，
 * 语法到位后由 `subscribeGrammarLoaded` 重渲染（与「语言没加载完」同一条路径）。
 */
export function warmUpHighlighting(): void {
  const run = () => {
    void loadHighlighter();
  };
  // 让出当前这一帧：入口要先把壳层画出来，chunk 下载与编译不该和首屏抢主线程。
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(run, { timeout: 3000 });
    return;
  }
  // Safari / 老 WebView 没有 requestIdleCallback：退回「首屏之后一小段」。
  setTimeout(run, 1200);
}
