import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { useT } from "../../lib/i18n";
import { getToken } from "../../lib/runtime";
import { attachTerminalIme, installCompositionKeyGuard } from "../../lib/terminalIme";
import { applyOneShotModifiers, NO_MODIFIERS, type KeyModifier, type KeyModifiers } from "../../lib/terminalKeypad";
import { attachTerminalTouchScroll } from "../../lib/terminalTouch";
import { useTouchLayout } from "../../lib/touchLayout";
import { useAppStore } from "../../store/useAppStore";
import { deleteTerminal, handBackTerminal, TerminalConnection, updateTerminalConversation, type TerminalPhase } from "../../transport/terminal";
import { askConfirm } from "../common/SystemDialogs";
import { IconClear, IconPaste, IconRetry } from "../common/Icons";
import TerminalKeybar from "./TerminalKeybar";

interface Props {
  cwd: string;
  /** 标签是否可见。隐藏时只停 fit，不结束 shell。 */
  active: boolean;
  /** 服务端终端 id；刷新恢复标签时按它附着，缺省则新建。 */
  terminalId?: string;
  /** 标签上的显示名；新建终端时作为服务端 Title（关闭标签后的菜单据此识别同一终端）。 */
  title?: string;
  /** 终端所属对话 id（新对话页草稿态为空）。 */
  conversationId?: string;
  /** 新终端创建成功后回调，供右侧栏把 id 写回标签存档。 */
  onTerminalId?: (id: string) => void;
}

const FONT_SIZE = 12.5;

/** 人的输入与终端协议应答共用 xterm 的 onData：只有真实手势后短窗口内的数据算 typed。 */
const TYPED_INPUT_WINDOW_MS = 250;
const INPUT_GESTURES = ["keydown", "beforeinput", "paste", "compositionend", "drop", "mousedown", "touchstart"] as const;
const FOCUS_REPORTS = new Set(["\x1b[I", "\x1b[O"]);
/**
 * 字体栈：拉丁等宽在前，**中文/CJK 兜底在后**。
 *
 * 不列 CJK 家族就只剩浏览器的通用兜底：终端里 `cat` 一个中文文件时，字形可能落到
 * 某个比例字体上（宽度还算 2 格，字形却挤在 1 格里），也可能在缺字体的 WebView 上
 * 直接出豆腐块。这几个名字覆盖 iOS / Android / Windows / 常见 Linux 发行版。
 */
const FONT_FAMILY =
  'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", monospace';
/** xterm 配色：从当前主题令牌读取，切主题时由 MutationObserver 重新应用。 */
function currentTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const background = read("--c-canvas", "#ffffff");
  const foreground = read("--c-ink", "#1a1a1a");
  const muted = read("--c-muted", "#6b7280");
  const brand = read("--c-brand", "#d97757");
  // 滚动条滑块与全站 `.dsh-scroll` 同一组灰（`--c-scroll*`）。不设的话 xterm 用
  // 「前景色 20% 透明」兜底，浅色下是一条几乎看不见的灰、深色下偏白，
  // 与旁边面板的滚动条对不上（宽度已在 styles.css 收成 8px 并靠右）。
  const scroll = read("--c-scroll", "#d6d6da");
  const scrollHover = read("--c-scroll-hover", "#b9b9bf");
  return {
    background,
    foreground,
    cursor: brand,
    cursorAccent: background,
    selectionBackground: "rgba(217, 119, 87, 0.28)",
    scrollbarSliderBackground: scroll,
    scrollbarSliderHoverBackground: scrollHover,
    scrollbarSliderActiveBackground: scrollHover,
    black: foreground,
    red: "#e5484d",
    green: "#30a46c",
    yellow: "#d97706",
    blue: "#3b82f6",
    magenta: "#a855f7",
    cyan: "#0891b2",
    white: foreground,
    brightBlack: muted,
    brightRed: "#f87171",
    brightGreen: "#34d399",
    brightYellow: "#fbbf24",
    brightBlue: "#60a5fa",
    brightMagenta: "#c084fc",
    brightCyan: "#22d3ee",
    brightWhite: foreground,
  };
}

/**
 * 单个终端视图：一条 WS 附着到一个服务端持有的终端。
 *
 * 多开由右侧栏的标签负责——每个终端就是顶部一个独立标签，切标签、关闭标签都只隐藏、
 * 不结束进程；组件卸载只断开附着（按 terminalId 可重连），要结束进程在开始页的
 * 「终端会话」菜单里显式结束服务端终端。
 */
export default function TerminalView({ cwd, active, terminalId, title, conversationId, onTerminalId }: Props) {
  return (
    <TerminalSession
      cwd={cwd}
      active={active}
      terminalId={terminalId}
      title={title}
      conversationId={conversationId}
      onTerminalId={onTerminalId}
    />
  );
}

function TerminalSession({
  cwd,
  active,
  terminalId,
  title,
  conversationId,
  onTerminalId,
}: {
  cwd: string;
  active: boolean;
  terminalId?: string;
  title?: string;
  conversationId?: string;
  onTerminalId?: (id: string) => void;
}) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const [run, setRun] = useState(0);
  const [phase, setPhase] = useState<TerminalPhase>("connecting");
  const [message, setMessage] = useState("");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [shell, setShell] = useState("");
  const [writable, setWritable] = useState(false);
  const [terminalMeta, setTerminalMeta] = useState<{
    origin?: string;
    control?: string;
    sandboxMode?: string;
    agentReleased?: boolean;
  }>({});
  const gestureAtRef = useRef(Number.NEGATIVE_INFINITY);
  // 触屏辅助键栏（见 TerminalKeybar 顶部）。用 ref 镜像状态：`term.onData` 的回调
  // 建在下面那条 effect 里，闭包拿不到最新的 state。
  const touch = useTouchLayout();
  const [modifiers, setModifiers] = useState<KeyModifiers>(NO_MODIFIERS);
  const modifiersRef = useRef<KeyModifiers>(NO_MODIFIERS);
  const termRef = useRef<Terminal | null>(null);
  const connectionRef = useRef<TerminalConnection | null>(null);
  // 终端 id 在组件内维护：新建成功后写回父级标签存档，重启时先清空再重建。
  const terminalIdRef = useRef<string | undefined>(terminalId);
  const onTerminalIdRef = useRef(onTerminalId);
  onTerminalIdRef.current = onTerminalId;
  const latestConversation = conversationId ?? "";
  const convRef = useRef(latestConversation);
  convRef.current = latestConversation;
  const reportedConversationRef = useRef(latestConversation);
  const showToast = useAppStore((state) => state.showToast);

  /** 切修饰键：Ctrl / Alt 一次性、Shift 锁定（口径在 lib/terminalKeypad）。 */
  const toggleModifier = useCallback((modifier: KeyModifier) => {
    const next = { ...modifiersRef.current, [modifier]: !modifiersRef.current[modifier] };
    modifiersRef.current = next;
    setModifiers(next);
    // 焦点还给终端：软键盘留在终端上，不然点完修饰键就得再点一次终端才能打字。
    termRef.current?.focus();
  }, []);

  /**
   * 辅助键栏发出的一拍字节。
   *
   * 走 `term.input` 而不是直接拿 connection：与终端自己的输入同一条路
   * （`onData` → `connection.sendInput`），一次性修饰键也在那里统一消费——
   * 键栏按键与软键盘输入的处理只有一份。
   */
  const sendKey = useCallback((sequence: string) => {
    const term = termRef.current;
    if (!term) return;
    // 辅助键栏在终端容器之外：这里显式记一下手势，让 onData 把按键标成人的输入。
    gestureAtRef.current = performance.now();
    term.input(sequence);
    term.focus();
  }, []);

  /**
   * 清屏：只清 xterm 自己的画面与 scrollback，**不发任何字节给 shell**。
   *
   * 与「往 PTY 发 `Ctrl+L`」是两件事：后者要求前台进程认这个键（`vim` / `tmux` 里
   * 只是重画一遍），而且会把字节写进当前行。这里要的是「把已经滚过去的输出抹掉」，
   * 只有终端自己能做。参考项目 `terminal` 的顶栏「清屏」也是 `term.clear()`。
   */
  const clearScreen = () => {
    const term = termRef.current;
    if (!term) return;
    term.clear();
    term.focus();
  };

  /** 把输入权从其他页面抢回当前连接。 */
  const takeover = useCallback(() => {
    connectionRef.current?.takeover();
  }, []);

  /** 把已接管的 agent 终端交还给 Agent；前台不是 shell 时先确认。 */
  const handBack = useCallback(async () => {
    const id = connectionRef.current?.getTerminalId?.();
    if (!id) return;
    try {
      let outcome = await handBackTerminal(id, false);
      if (outcome === "needs-confirmation") {
        const ok = await askConfirm({
          title: t("把终端交还给 Agent？", "Hand this terminal back to the agent?"),
          message: t(
            "终端里可能有程序正在运行。交还后，Agent 的输入会直接发给它。",
            "A program may be running in this terminal. After you hand it back, the agent's input goes straight to that program.",
          ),
        });
        if (!ok) return;
        outcome = await handBackTerminal(id, true);
      }
      if (outcome === "unavailable") {
        showToast(t("这个终端当前无法交还", "This terminal cannot be handed back right now"));
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast, t]);

  /**
   * 粘贴：读系统剪贴板 → `term.paste()`。
   *
   * **不要自己拼字符串再 `sendInput`**：`term.paste()` 会把换行归一成 `\r`、按前台
   * 程序的 bracketed paste 模式加 `ESC[200~` / `ESC[201~` 边界，与桌面端
   * Cmd/Ctrl+V（xterm 自己的 `handlePasteEvent`）走的是同一个函数，最后仍经
   * `onData` 发出去。自己拼的话多行粘贴会被糊成一行、或者被 shell 逐行执行。
   */
  const pasteClipboard = async () => {
    const term = termRef.current;
    if (!term) return;
    let text: string | null = null;
    try {
      // http 部署（非安全上下文，本项目的典型访问方式）里 `navigator.clipboard`
      // 整个缺席；被拒（未授权 / 用户拒绝）时 `readText()` 直接 reject。
      text = (await navigator.clipboard?.readText?.()) ?? null;
    } catch {
      text = null;
    }
    if (text) {
      gestureAtRef.current = performance.now();
      term.paste(text);
    }
    else if (text === null) {
      // 读不到就得说出口，并把焦点还给终端——系统键盘的「粘贴」只在终端有焦点时可用。
      // 剪贴板确实是空的（`""`）不弹提示，那不是失败。
      showToast(t("读不到剪贴板内容，请用系统键盘的「粘贴」", "Couldn't read the clipboard — paste from the keyboard instead"));
    }
    term.focus();
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: false,
      cursorStyle: "block",
      fontSize: FONT_SIZE,
      fontFamily: FONT_FAMILY,
      lineHeight: 1.25,
      letterSpacing: 0,
      scrollback: 5000,
      convertEol: false,
      allowTransparency: false,
      // Unicode 11 的 `term.unicode` 是 proposed API：不开这个开关，`loadAddon` 会直接抛
      // `You must set the allowProposedApi option to true`（实测）。
      allowProposedApi: true,
      theme: currentTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    try {
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = "11";
    } catch {
      // 拿不到就退回默认的 Unicode 6 宽度表，终端照常可用。
    }
    term.open(host);
    termRef.current = term;

    // 触摸滚动：xterm 6 的 viewport 不是原生滚动容器，库里也没有任何东西把手势
    // 接到 `scrollLines()` 上（见 lib/terminalTouch 顶部）。桌面端拿不到 touch 事件，
    // 挂上去是空转，所以不做 `(pointer: coarse)` 判定——触摸屏笔记本也能用。
    const detachTouchScroll = attachTerminalTouchScroll(host, term);

    let disposed = false;
    let resizeTimer = 0;
    const applyFit = () => {
      if (disposed) return;
      try {
        fit.fit();
      } catch {
        // 容器隐藏时尺寸为 0，忽略即可；重新可见会再触发。
      }
    };
    const raf = requestAnimationFrame(() => {
      applyFit();
      term.focus();
    });

    const createdConversation = convRef.current;
    const connection = new TerminalConnection(
      cwd,
      term.cols || 80,
      term.rows || 24,
      getToken(),
      {
        // 卸载/重连后 WebSocket 仍可能派发已在队列里的帧（含 onclose 里刷出的
        // decoder 尾巴），而 term 已经 dispose 过了。往已释放的实例写是未定义行为。
        onOutput: (data) => {
          if (disposed) return;
          term.write(data);
        },
        onReset: () => {
          if (disposed) return;
          term.reset();
        },
        onStatus: (detail) => {
          if (disposed) return;
          setPhase(detail.phase);
          setMessage(detail.message ?? "");
          if (detail.code !== undefined) setExitCode(detail.code);
          if (typeof detail.exitCode === "number") setExitCode(detail.exitCode);
          if (detail.shell) setShell(detail.shell);
          if (detail.writable !== undefined) setWritable(detail.writable);
          if (detail.origin !== undefined) {
            setTerminalMeta({
              origin: detail.origin,
              control: detail.control,
              sandboxMode: detail.sandboxMode,
              agentReleased: detail.agentReleased,
            });
          }
          if (detail.phase === "open") {
            // 附着/重连成功后按当前容器重新 fit（尺寸变化会经 term.onResize 上报）。
            applyFit();
          }
        },
      },
      {
        terminalId: terminalIdRef.current,
        title,
        conversationId: createdConversation,
        onTerminalId: (id) => {
          terminalIdRef.current = id;
          onTerminalIdRef.current?.(id);
          // 创建在途期间对话归属可能已经变了（新对话页落地 / `/clear`），补一次更新。
          if (convRef.current && convRef.current !== createdConversation) {
            void updateTerminalConversation(id, convRef.current).catch(() => {});
          }
        },
      },
    );
    connectionRef.current = connection;
    connection.connect();

    // 输入法补发的判重窗口：记下「已经发给 PTY 的内容」，`lib/terminalIme` 用它判断
    // xterm 到底有没有把候选字发出去（判据必须按拼接比对，理由见那个文件的头部）。
    const sentRing: string[] = [];
    let sentTotal = 0;
    const recordSent = (data: string) => {
      sentRing.push(data);
      sentTotal += 1;
      if (sentRing.length > 64) sentRing.shift();
    };
    const sentSince = (mark: number) => {
      const base = sentTotal - sentRing.length;
      return sentRing.slice(Math.max(0, mark - base)).join("");
    };

    const markGesture = (): void => {
      gestureAtRef.current = performance.now();
    };
    for (const type of INPUT_GESTURES) host.addEventListener(type, markGesture, { capture: true, passive: true });
    // 触摸滚动发出的方向键（备用屏）是程序合成的，不是人的键入；手指一旦拖动就撤销手势标记。
    const clearGesture = (): void => {
      gestureAtRef.current = Number.NEGATIVE_INFINITY;
    };
    host.addEventListener("touchmove", clearGesture, { capture: true, passive: true });

    const inputSub = term.onData((data) => {
      const sealed = applyOneShotModifiers(data, modifiersRef.current);
      if (sealed.consumed) {
        // 一次性修饰键：发出一个字符就复位。**Shift 不在这里复位**——它是键栏的
        // 「上档锁定」，要一直有效到再点一次 Shift（软键盘自己的 Shift 不经过这里）。
        const next = { ...modifiersRef.current, ctrl: false, alt: false };
        modifiersRef.current = next;
        setModifiers(next);
      }
      recordSent(sealed.data);
      const typed =
        performance.now() - gestureAtRef.current < TYPED_INPUT_WINDOW_MS && !FOCUS_REPORTS.has(sealed.data);
      if (typed) connection.sendInput(sealed.data, true);
      else connection.sendInput(sealed.data);
    });
    const resizeSub = term.onResize(({ cols, rows }) => connection.resize(cols, rows));

    // 中文输入：xterm 的组合提交在部分输入法上是空串（见 `lib/terminalIme` 顶部），
    // 这里补发它漏掉的候选字；组合期间再让 xterm 忽略物理键盘（第三方键盘会拿替代码
    // 发 `keydown`，把「、」打成 `\`）。
    const textarea = host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
    const detachIme = textarea
      ? attachTerminalIme(textarea, {
          send: (text) => connection.sendInput(text, true),
          mark: () => sentTotal,
          sentSince,
        })
      : () => {};
    const detachImeGuard = textarea ? installCompositionKeyGuard(term, textarea) : () => {};

    const observer = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(applyFit, 120);
    });
    observer.observe(host);

    // 主题切换后 xterm 不会自动重读 CSS 变量。
    const themeObserver = new MutationObserver(() => {
      term.options.theme = currentTheme();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    fitRef.current = applyFit;

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(resizeTimer);
      observer.disconnect();
      themeObserver.disconnect();
      detachTouchScroll();
      for (const type of INPUT_GESTURES) host.removeEventListener(type, markGesture, { capture: true });
      host.removeEventListener("touchmove", clearGesture, { capture: true });
      detachIme();
      detachImeGuard();
      inputSub.dispose();
      resizeSub.dispose();
      fitRef.current = null;
      termRef.current = null;
      connectionRef.current = null;
      connection.close();
      term.dispose();
    };
  }, [cwd, run]);

  // 只读连接禁用 xterm 的输入；可写时恢复。服务端也会拒绝非可写连接的写操作。
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.disableStdin = !(phase === "open" && writable);
  }, [phase, writable]);

  // 新对话页落地 / `/clear` 换对话 id 时，把终端的对话归属同步给服务端。
  useEffect(() => {
    if (latestConversation === reportedConversationRef.current) return;
    reportedConversationRef.current = latestConversation;
    const id = connectionRef.current?.getTerminalId?.();
    if (id && latestConversation) {
      void updateTerminalConversation(id, latestConversation).catch(() => {});
    }
  }, [latestConversation]);

  // 从别的标签 / 别的面板切回来、或接管输入权时容器尺寸可能变了；补一次 fit。
  useEffect(() => {
    if (!active || !writable) return;
    const raf = requestAnimationFrame(() => {
      fitRef.current?.();
    });
    return () => cancelAnimationFrame(raf);
  }, [active, writable]);

  const restart = () => {
    // 当前标签显式关闭旧终端（退出码/已不存在时它也已用完），再在同一标签里新建。
    const old = terminalIdRef.current;
    terminalIdRef.current = undefined;
    if (old) void deleteTerminal(old).catch(() => {});
    setPhase("connecting");
    setMessage("");
    setExitCode(null);
    setWritable(false);
    setTerminalMeta({});
    // 重开的是一个新 shell：挂着的修饰键不能带过去（上档锁定也一样）。
    modifiersRef.current = NO_MODIFIERS;
    setModifiers(NO_MODIFIERS);
    setRun((n) => n + 1);
  };

  const dead = phase === "exited" || phase === "closed" || phase === "error" || phase === "missing" || phase === "unsupported";
  const statusText =
    phase === "open"
      ? t("已连接", "Connected")
      : phase === "connecting"
        ? t("连接中…", "Connecting…")
        : phase === "reconnecting"
          ? t("正在重连…", "Reconnecting…")
          : phase === "exited"
            ? t(`进程已退出${exitCode !== null ? `（${exitCode}）` : ""}`, `Exited${exitCode !== null ? ` (${exitCode})` : ""}`)
            : phase === "missing"
              ? t("终端已不存在", "Terminal no longer exists")
              : phase === "closed"
                ? t("连接已断开", "Disconnected")
                : phase === "unsupported"
                  ? t("当前平台不支持终端", "Terminal unsupported")
                  : t("终端错误", "Terminal error");
  const restartLabel = phase === "missing" ? t("新建终端", "New terminal") : t("重启该终端", "Restart this terminal");
  const handbackable =
    phase === "open" &&
    terminalMeta.origin === "agent" &&
    terminalMeta.control === "user" &&
    terminalMeta.agentReleased !== true;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1 bg-canvas">
        <div ref={hostRef} className="ccweb-term absolute inset-0 overflow-hidden" />
        {phase === "open" && !writable && (
          <div className="absolute inset-x-0 top-0 z-10 flex items-center justify-center gap-2 bg-canvas/90 px-3 py-1.5 text-[11px] text-muted backdrop-blur-[1px] pointer-coarse:text-[12px]">
            <span>{t("此终端正由其他页面控制", "Another view is controlling this terminal")}</span>
            <button
              type="button"
              onClick={takeover}
              className="rounded-full bg-ink px-2.5 py-1 text-[11px] font-medium text-canvas hover:opacity-90 pointer-coarse:px-3 pointer-coarse:py-1.5 pointer-coarse:text-[12px]"
            >
              {t("接管输入", "Take control")}
            </button>
          </div>
        )}
        {handbackable && (
          <button
            type="button"
            onClick={() => void handBack()}
            className="absolute right-2 top-2 z-10 rounded-full border border-line bg-canvas/95 px-2.5 py-1 text-[11px] font-medium text-ink shadow-soft hover:bg-black/5 pointer-coarse:px-3 pointer-coarse:py-1.5 pointer-coarse:text-[12px]"
          >
            {t("交还给 Agent", "Hand back to agent")}
          </button>
        )}
        {dead && (
          <div className="absolute inset-0 flex items-center justify-center bg-canvas/80 px-5 backdrop-blur-[1px]">
            <div className="w-full max-w-[300px] rounded-xl border border-line bg-canvas p-3 text-center shadow-soft">
              <p className="text-[12px] font-medium text-ink pointer-coarse:text-[13px]">{statusText}</p>
              {message && <p className="mt-1 break-words text-[10.5px] leading-relaxed text-muted pointer-coarse:text-[11.5px]">{message}</p>}
              <button
                type="button"
                onClick={restart}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-ink px-3 py-1.5 text-[11.5px] font-medium text-canvas hover:opacity-90 pointer-coarse:px-3.5 pointer-coarse:py-2 pointer-coarse:text-[12.5px]"
              >
                <IconRetry size={13} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
                {restartLabel}
              </button>
            </div>
          </div>
        )}
      </div>
      {/* 底栏在移动端是屏幕最下面那一行：不留安全区的话 Home Indicator 会压在
          「已连接 / shell / 目录」这行字上（iPhone 上直接看不见一半）。桌面端
          `env()` 为 0，`md:pb-1` 只是把 4px 的内边距写回去，与原来一致。
          **触屏上它不是最下面那一行**——辅助键栏在它下面（那是拇指够得着的位置），
          安全区随之交给键栏，这里退回普通内边距，否则两条安全区叠成一条白缝。 */}
      <div
        className={`shrink-0 border-t border-line px-2 pt-1 text-[9.5px] text-faint pointer-coarse:text-[11px] ${
          touch ? "pb-1" : "pb-[calc(var(--ccweb-safe-bottom)+4px)] md:pb-1"
        }`}
      >
        <div className="flex items-center gap-1.5">
          <span className="shrink-0">{statusText}</span>
          {shell && <span className="min-w-0 truncate font-mono" title={shell}>{shell.split("/").pop()}</span>}
          {terminalMeta.origin === "agent" && terminalMeta.control === "agent" && (
            <span className="shrink-0 rounded-full bg-ink/5 px-1.5 py-0.5 text-[9.5px] font-medium text-ink pointer-coarse:text-[10.5px]">
              {t("Agent", "Agent")}
            </span>
          )}
          {terminalMeta.sandboxMode && (
            <span
              title={
                terminalMeta.sandboxMode === "read-only"
                  ? t("命令在 Agent 的只读沙箱里运行，包括你在这里输入的命令。", "Commands run in the agent's read-only sandbox, including commands you type here.")
                  : t("命令在 Agent 的工作区沙箱里运行，包括你在这里输入的命令。", "Commands run in the agent's workspace sandbox, including commands you type here.")
              }
              className="shrink-0 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-700 pointer-coarse:text-[10.5px]"
            >
              {t("沙箱", "Sandbox")}
            </span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={clearScreen}
              className="shrink-0 rounded p-1 hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5"
              aria-label={t("清屏", "Clear")}
              title={t("清屏（只清这一屏，不结束 shell）", "Clear the screen (the shell keeps running)")}
            >
              <IconClear size={11} className="pointer-coarse:h-[14px] pointer-coarse:w-[14px]" />
            </button>
            <button
              type="button"
              onClick={() => void pasteClipboard()}
              className="shrink-0 rounded p-1 hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5"
              aria-label={t("粘贴", "Paste")}
              title={t("粘贴到终端", "Paste into the terminal")}
            >
              <IconPaste size={11} className="pointer-coarse:h-[14px] pointer-coarse:w-[14px]" />
            </button>
            <button
              type="button"
              onClick={restart}
              className="shrink-0 rounded p-1 hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5"
              aria-label={t("重启终端", "Restart terminal")}
              title={t("重启终端", "Restart terminal")}
            >
              <IconRetry size={11} className="pointer-coarse:h-[14px] pointer-coarse:w-[14px]" />
            </button>
          </div>
        </div>
      </div>
      {/* 触屏辅助键栏：ESC / Tab / 修饰键 / 方向键 / 符号（见 TerminalKeybar 顶部）。
          只在触屏布局下渲染，判据是「有没有触屏」而不是「窗口有多宽」——iPad 的
          宽度 ≥ md 断点，按宽度收起来等于大屏触屏上什么都不给。 */}
      {touch && <TerminalKeybar modifiers={modifiers} onKey={sendKey} onToggle={toggleModifier} />}
    </div>
  );
}
