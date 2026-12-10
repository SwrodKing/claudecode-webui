// 右侧栏的「浏览器」标签：地址栏 + 后退/前进/刷新 + 一个 iframe。
//
// 为什么是 iframe 而不是别的：
//   - 不引内核、不起进程。NAS 上无头浏览器一个就是几百 MB，而这里要的只是
//     「点开对话里那条链接、看眼文章」；
//   - 没有第三种监听端口、没有反向代理。反向代理要把目标站点的 X-Frame-Options /
//     CSP 剥掉再重写绝对路径 / cookie 域，既脆弱，又把「服务端替任何人取任意 URL」
//     做成一个必须自己防 SSRF 的入口。
//
// **代价写在这里，别当成 bug**：不少站点拒绝被嵌进 iframe（`X-Frame-Options:
// DENY/SAMEORIGIN`、`frame-ancestors 'self'`）——实测 GitHub、知乎、微博、
// 百度都不行，新闻站（腾讯 / 网易 / 掘金）可以。被拒时浏览器只给一张空白页，
// 页面里什么都读不到（跨域），所以**没法自动判定**「是拒绝嵌入还是加载慢」：
// 实测被拒的站点**也会派发一次 `load`**（Chromium 159：GitHub 在 524ms 时给 load，
// 渲染的是一张空错误页），`contentDocument` / resource timing 对「被拒」与
// 「正常加载」也一律不可读。
// 所以界面上**不在工具栏下面摆常驻横幅**，只在网页区域里盖一条小提示（措辞
// 「如果这里是空白」），每次导航摆一次、由用户点掉；出口永远是工具栏最右那颗
// 「在系统浏览器打开」。
// **网页区域的底色跟主题**：容器与 iframe 都走 `bg-canvas`，且 iframe 显式
// `color-scheme: normal` —— 内核的错误页在 `dark` 下是白底那张图，`light`/`normal`
// 下才是透明画布（空白处因此露出本应用的画布色）。站点正文自己的配色改不了。
//
// **绝不要把地址直接交给 iframe**：地址来自对话里的模型输出，`javascript:` /
// `data:` / `file:` 都会在应用同源里跑脚本。入口统一过 `normalizeBrowserUrl`。

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { canFrameUrl, normalizeBrowserUrl } from "../../lib/browserUrl";
import { IconChevronLeft, IconChevronRight, IconExternal, IconInfo, IconRefresh } from "../common/Icons";

/**
 * 等 iframe 出第一帧 `load` 的最长时间。
 *
 * **不是**为了覆盖「被拒绝嵌入」——实测（2026-12，Chromium 159）那种情况**也会**
 * 派发一次 `load`（内核给的是一张空的错误页）。它兜的是另一件事：真的挂住的请求
 * （对端不回、连接卡在半路）永远不来 `load`，不收掉就成了一条永远转的圈
 * ——「那个状态会不会永远不出现」正是坑库里点名的那类 bug。
 */
export const BROWSER_LOAD_TIMEOUT_MS = 12000;

/**
 * 页面 `load` 之后，那条「如果这里是空白」的提示**多久缩成一枚小胶囊**。
 *
 * 为什么要缩：被拒绝嵌入的站点也会 load 完，跨域下又判定不了它跟正常页面，所以
 * 这段说明不能按「加载完了」就撤（那正好撤在唯一需要它的场合）。但正常页面上它
 * 压住正文底部的几行也不能忍受。缩成左下角一枚小胶囊两头都成立：正常页面几乎
 * 看不见它，空白页面上它就是那一屏里唯一的解释，点一下还能展开。
 */
export const BROWSER_HINT_COLLAPSE_MS = 2500;

/** 一栏浏览器的历史记录（前进 / 后退栈）。 */
export interface BrowserHistory {
  /** 地址栈，`index` 指向当前页。 */
  entries: string[];
  index: number;
}

export const EMPTY_HISTORY: BrowserHistory = { entries: [], index: -1 };

/**
 * 走一步历史（纯函数，单测覆盖）。
 *
 * 两条口径：
 *   - **同一条地址不重复入栈**：点刷新、或者点当前页里指向自己的链接，不该在
 *     历史里留下两个一模一样的格子（用户按两次后退才回到上一条）；
 *   - **截断右边的「将来」**：从历史中间导航到新地址，浏览器也是这么做的。
 */
export function pushHistory(history: BrowserHistory, url: string): BrowserHistory {
  if (!url) return history;
  if (history.entries[history.index] === url) return history;
  const entries = [...history.entries.slice(0, history.index + 1), url];
  return { entries, index: entries.length - 1 };
}

/** 后退 / 前进；到头了返回 `null`（按钮据此置灰）。 */
export function stepHistory(history: BrowserHistory, delta: -1 | 1): BrowserHistory | null {
  const index = history.index + delta;
  if (index < 0 || index >= history.entries.length) return null;
  return { entries: history.entries, index };
}

/** 当前页地址（历史为空时是空串）。 */
export function currentEntry(history: BrowserHistory): string {
  return history.entries[history.index] ?? "";
}

/**
 * 地址栏里显示什么：**保留协议**，只去掉末尾的 `/`。
 *
 * 以前这里把 `https://` 剥掉了（理由是「窄栏里省地方」），但协议在这条功能里不是
 * 装饰——`http://192.168.1.5:8080` 与 `https://192.168.1.5:8080` 是两个结果完全
 * 不同的地址（局域网设备多半只有前者），而地址栏是用户唯一能看到「现在到底是哪个」
 * 的地方。剥掉之后「打不开」这件事在界面上就没有任何线索。
 *
 * 末尾斜杠仍然去掉：`https://example.com/` 的 `/` 不携带信息，却占掉窄栏一截。
 */
export function displayUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

interface Props {
  /** 打开时 / 标签记着的地址；空串 = 还没导航过（地址栏只显示占位文字）。 */
  url: string;
  /** 面板自己导航了新地址（提交地址栏、点页面里的链接、后退前进）。 */
  onNavigate: (url: string) => void;
}

export function BrowserPanel({ url, onNavigate }: Props) {
  const t = useT();
  /**
   * 这一栏的历史。
   *
   * **不从 `url` 现算**：`url` 是标签上记的那一格（用于刷新后的恢复），而历史要
   * 的是这一栏里点过的每一步。两者的共同真源是 `apply`——所有导航都经它进历史，
   * 再把当前页交给 `onNavigate` 落回标签。
   */
  const [history, setHistory] = useState<BrowserHistory>(EMPTY_HISTORY);
  /** 地址栏里正在敲的内容（提交前与历史无关）。 */
  const [draft, setDraft] = useState("");
  /** 地点栏是否有焦点：有焦点时不跟着导航覆盖用户正在敲的字。 */
  const [editing, setEditing] = useState(false);
  /** 已经收到过 `load` 的这一帧；用来撤掉「正在打开」。 */
  const [loaded, setLoaded] = useState(false);
  /**
   * 刷新计数：只用来让 iframe 的 `key` 变一次。
   *
   * 同一个地址再赋一次 `src` 浏览器会短路（不重新请求），而「刷新」在用户看来
   * 必须是「重新去拿一次」。改 `key` 等于重挂整个 iframe，是唯一可靠的做法。
   */
  const [reload, setReload] = useState(0);
  /**
   * 这一页的「空白提示」状态：展开 / 缩成工具栏里的一枚图标。
   *
   * **不能靠 `loaded` 收**：实测（Chromium 159）被拒绝嵌入的站点**也会派发 `load`**
   * （内核给的是一张空的错误页，GitHub 在 524ms、知乎 870ms 就 load 完），所以
   * 「加载完了」不代表「看到内容了」。而跨域下 `contentDocument` 对「被拒」与
   * 「正常加载」一律不可读——纯前端**判定不了**这件事。
   *
   * 因此口径是：每次导航先展开，`load` 之后过 `BROWSER_HINT_COLLAPSE_MS` 缩成工具栏
   * 里的那枚图标（正常页面上几乎不占地方），点图标再展开。被拒的站点上它始终在场
   * ——那正是要它解释的场景。
   */
  const [hint, setHint] = useState<"open" | "compact">("open");
  /** 导航代号：连续换地址时，前一次的超时定时器不许把新页的转圈收掉。 */
  const gen = useRef(0);

  /**
   * 导航到一条**新**地址：入历史 → 交给标签 → 重置「正在打开」。
   *
   * **`onNavigate` 只在这里与 `travel` 里调**：直接改 `url` 的话历史与标签会分叉
   * （后退按钮指向一格标签上不存在的地址），刷新后又从标签那一格恢复，用户看到的
   * 是「翻了两页，刷新回来还是第一页」。
   */
  const apply = useCallback(
    (next: string) => {
      setHistory((prev) => pushHistory(prev, next));
      setLoaded(false);
      setHint("open");
      onNavigate(next);
    },
    [onNavigate],
  );

  /**
   * 后退 / 前进：**只挪指针，不产生新的一格**。
   *
   * 这条与 `apply` 必须分开：走 `pushHistory` 的话「后退」会被当成一次新导航，
   * 右边的将来被截断——按一次后退，前进按钮立刻灰掉，而且历史里留下 `a → b → a`
   * 三个格子，得按两次后退才真的退回去（浏览器不是这么走的）。
   */
  const travel = (delta: -1 | 1) => {
    const next = stepHistory(history, delta);
    if (!next) return;
    setEditing(false);
    setHistory(next);
    setLoaded(false);
    setHint("open");
    onNavigate(currentEntry(next));
  };

  // 标签上记着的地址变了（对话里点了另一条链接、刷新后恢复、分栏里另一份面板）：
  // 把它接进这一栏的历史。**已经在当前页时不重入**，否则每点一次同一个链接都会
  // 重新加载一次页面。
  useEffect(() => {
    if (!url) return;
    setHistory((prev) => {
      if (currentEntry(prev) === url) return prev;
      return pushHistory(prev, url);
    });
    setLoaded(false);
    setHint("open");
  }, [url]);

  const shown = currentEntry(history);
  const back = stepHistory(history, -1);
  const forward = stepHistory(history, 1);

  // 地址栏内容跟随当前页；用户正在敲字时不覆盖。
  useEffect(() => {
    if (editing) return;
    setDraft(displayUrl(shown));
  }, [shown, editing]);

  /**
   * 等第一帧 `load` 的兜底超时。
   *
   * 每换一次地址重排一次，并且**带代号**：连续换两个地址时，前一次那个定时器醒来
   * 不许把新页的「正在打开」收掉（否则新页刚开就显示成已经加载完）。
   */
  useEffect(() => {
    if (!shown || loaded) return;
    const mine = ++gen.current;
    const timer = window.setTimeout(() => {
      if (gen.current === mine) setLoaded(true);
    }, BROWSER_LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [shown, loaded]);

  /**
   * `load` 之后把那张展开的说明缩成一枚小胶囊。
   *
   * 只从 `open` 收；用户已经点开（`open` 是重新点出来的）或已经点掉的不动——
   * 否则「点开看说明」两秒后自己又缩回去，像按钮坏了。
   */
  useEffect(() => {
    if (!loaded) return;
    const timer = window.setTimeout(() => {
      setHint((cur) => (cur === "open" ? "compact" : cur));
    }, BROWSER_HINT_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [loaded]);

  const go = (next: string | null) => {
    if (!next) return;
    // 输入框失焦，让地址栏切回「跟随当前页」的写法（用户敲的是 `example.com/x`，
    // 显示成归一化之后的样子才说明「到底去了哪」）。
    setEditing(false);
    apply(next);
  };

  const submit = () => {
    // 认不出的地址（`javascript:`、相对路径）与本应用自身的地址都**什么都不发生**，
    // 地址栏保持用户敲的内容——比清空或跳到一个被拒绝的地址好。
    // 后者（同源）见 `canFrameUrl` 的说明：iframe 带着 `allow-same-origin`，
    // 同源页面能摘掉自己的 sandbox 去读本应用的访问令牌。
    if (!canFrameUrl(draft)) return;
    const next = normalizeBrowserUrl(draft);
    if (!next) return;
    // 交还键盘：回车的意思就是「去吧」，光标还留在地址栏里的话，接着敲的字会继续
    // 盖在地址上（而用户想按的是页面里的链接）。
    setEditing(false);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    go(next);
  };
  const openExternal = () => {
    if (!shown) return;
    // 用 <a> 而不是 window.open：移动端 WebView 里 window.open 常被拦，而带
    // `target=_blank` 的链接走系统浏览器/新标签页，是宿主认的那条路。
    const a = document.createElement("a");
    a.href = shown;
    a.target = "_blank";
    a.rel = "noreferrer noopener";
    a.click();
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-browser-panel>
      {/* 工具条不跟随面板滚动：面板里滚的是 iframe 自己的文档，这一条永远压在顶上。 */}
      <div className="flex h-[42px] shrink-0 items-center gap-1 border-b border-line px-1.5 pointer-coarse:h-[48px]">
        <button
          type="button"
          onClick={() => travel(-1)}
          disabled={!back}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent pointer-coarse:p-2"
          aria-label={t("后退", "Back")}
          title={t("后退", "Back")}
        >
          <IconChevronLeft size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
        </button>
        <button
          type="button"
          onClick={() => travel(1)}
          disabled={!forward}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent pointer-coarse:p-2"
          aria-label={t("前进", "Forward")}
          title={t("前进", "Forward")}
        >
          <IconChevronRight size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
        </button>
        <button
          type="button"
          onClick={() => {
            if (!shown) return;
            setLoaded(false);
            setReload((n) => n + 1);
          }}
          disabled={!shown}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent pointer-coarse:p-2"
          aria-label={t("刷新", "Reload")}
          title={t("刷新", "Reload")}
        >
          <IconRefresh size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
        </button>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={() => setEditing(true)}
          onBlur={() => setEditing(false)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            } else if (event.key === "Escape") {
              // Esc = 放弃这次编辑，回到当前页的写法（输入框里挂着半截字时最常见）。
              setEditing(false);
              setDraft(displayUrl(shown));
              (event.target as HTMLInputElement).blur();
            }
          }}
          // `type=url` 会去做浏览器原生的格式校验（窄栏里那颗红框很显眼），
          // 而地址的合法性本来就由这里统一判定（`normalizeBrowserUrl`）。
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={t("输入网址，回车打开", "Type a URL, press Enter")}
          aria-label={t("地址栏", "Address bar")}
          className="min-w-0 flex-1 rounded-lg border border-line bg-panel px-2 py-1 font-mono text-[11.5px] text-ink outline-none placeholder:text-faint focus:border-brand/50 pointer-coarse:px-2.5 pointer-coarse:py-1.5 pointer-coarse:text-[13px]"
        />
        <button
          type="button"
          onClick={openExternal}
          disabled={!shown}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent pointer-coarse:p-2"
          aria-label={t("在系统浏览器打开", "Open in system browser")}
          title={t("在系统浏览器打开", "Open in system browser")}
        >
          <IconExternal size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
        </button>
        {hint === "compact" && (
          // 缩起来之后**进工具栏**，不再盖在网页上：一个「？」压在正文左下角是纯噪音
          // （实测它正好压住新闻站的正文首行），而工具栏那头本来就放着「在系统浏览器
          // 打开」，两者是同一件事的两半。
          <button
            type="button"
            onClick={() => setHint("open")}
            className="rounded-md p-1.5 text-faint hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
            aria-label={t("空白页说明", "About the blank page")}
            title={t("如果这里是空白，多半是该站点禁止被嵌入", "If this stays blank, the site probably blocks framing")}
            data-browser-blank-hint-compact
          >
            <IconInfo size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
          </button>
        )}
      </div>

      <div className="relative min-h-0 flex-1 bg-canvas">
        {shown ? (
          <>
            <iframe
              // key 里带刷新计数：同一地址点刷新也要真的重新请求（浏览器对相同
              // `src` 会短路），改 key 等于重挂，是唯一可靠的做法。
              key={`${shown}#${reload}`}
              src={shown}
              title={t("内置浏览器", "Built-in browser")}
              // `sandbox` 要放行脚本、表单与弹窗。**`allow-same-origin` 不能省**：
              // 没有它时文档处于不透明源（`origin=null`），`localStorage` 与
              // `document.cookie` 一访问就抛 `SecurityError`（实测 Chromium 159），
              // 而 Next.js 这类应用启动时就读 localStorage —— 整页崩成
              // 「Application error: a client-side exception has occurred」。
              //
              // 代价与防线：同源 + `allow-scripts` 是 sandbox 的已知逃逸口（页面里的
              // 脚本能摘掉自己那个 iframe 的 sandbox，进而读到本应用 localStorage 里的
              // 访问令牌）。所以**本应用自己的地址一律不许进这里**——入口统一过
              // `canFrameUrl`（`lib/browserUrl`），那条判定是这套安全边界的全部依据。
              sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-same-origin"
              referrerPolicy="no-referrer"
              onLoad={() => setLoaded(true)}
              // 底色走主题令牌（`bg-canvas`），并**显式把 color-scheme 钉成 `normal`**。
              // 两条都是实测结论（Chromium 159）：
              //   - 不设时 iframe 继承 `<html data-theme="dark">` 的 `color-scheme: dark`，
              //     而内核画的「拒绝嵌入」错误页在 dark 下是**白底**那张图 —— 深色主题
              //     的侧栏里就突兀地白一块；
              //   - `light` / `normal` 下那张错误页是**透明画布**，露出元素自己的背景，
              //     于是空白处正好是本应用的画布色。
              // 网页正文自己的配色由站点决定（改不了，也不该改）。
              style={{ colorScheme: "normal" }}
              className="h-full w-full border-0 bg-canvas"
            />
            {!loaded && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-canvas/80 text-[12px] text-muted pointer-coarse:text-[13px]">
                {t("正在打开…", "Loading…")}
              </div>
            )}
            {/* 空白提示：**展开时盖在网页区域里**（工具栏下面不再有常驻横幅），
                缩起来之后回到工具栏那枚 `?`（见工具条）。
                它不与 `loaded` 绑定：被拒绝嵌入的站点**也会** load 完（内核给的是空
                错误页），所以「加载完了」不等于「看到内容了」；而跨域下判定不了两者的
                区别，所以措辞是条件句「如果这里是空白」。
                两档（`hint`）：展开 → 缩成工具栏的 `?`；换一页重新展开。 */}
            {hint === "open" && (
              <button
                type="button"
                onClick={() => setHint("compact")}
                className="absolute inset-x-2 bottom-2 rounded-xl border border-line bg-canvas/95 px-3 py-2 text-left text-[10.5px] leading-relaxed text-muted shadow-sm hover:text-ink pointer-coarse:px-3.5 pointer-coarse:py-2.5 pointer-coarse:text-[11.5px]"
                data-browser-blank-hint
              >
                {t(
                  "如果这里是空白，多半是该站点禁止被嵌入（GitHub、知乎等），点右上角图标用系统浏览器打开。",
                  "If this stays blank, the site probably blocks framing (GitHub, Zhihu, …). Use the icon at the top right to open it in your browser.",
                )}
              </button>
            )}
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
            <p className="text-[12.5px] font-medium text-ink pointer-coarse:text-[13.5px]">{t("在地址栏输入网址", "Enter a URL above")}</p>
            <p className="text-[11px] leading-relaxed text-muted pointer-coarse:text-[12px]">
              {t("也可以直接点对话正文里的链接，它会在这一栏打开。", "Links in the chat open here too.")}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
