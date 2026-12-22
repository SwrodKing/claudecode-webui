import {
  memo,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { isTurnHead, type InjectItem } from "../../lib/model";
import type { Item, ToolItem } from "../../lib/model";
import { AssistantBubble } from "./AssistantBubble";
import { TurnActions } from "./TurnActions";
import { ApiErrorCard } from "./ApiErrorCard";
import { ResultBar } from "./ResultBar";
import { ThinkingBlock } from "./ThinkingBlock";
import { UserBubble } from "./UserBubble";
import { ToolCardHost } from "../tools/ToolCardHost";
import {
  ToolCwdContext,
  ToolReviewContext,
  ToolSessionIdContext,
  useToolCwd,
  useToolSessionId,
  type ToolReviewRouter,
} from "../tools/ToolFileRow";
import { AskReplyBubble } from "../tools/AskReplyBubble";
import { isAnsweredAsk } from "../../lib/askQuestion";
import { IconAlert, IconChevronDown, IconSpark } from "../common/Icons";
import { useLocale, useT } from "../../lib/i18n";
import { activeTurnIndex, nextOlderLimit, turnsOf, windowStart, type Turn } from "../../lib/turns";
import { findChangedFile, turnChanges, type TurnChanges } from "../../lib/turnChanges";
import { mergeTurnChanges } from "../../lib/gitTurnChanges";
import { useGitTurnChanges } from "../../lib/useGitTurnChanges";
import { useTurnChangesPresent } from "../../lib/useTurnChangesPresent";
import { turnDeliveries, type TurnDeliveries } from "../../lib/deliveries";
import { fileRefScope } from "../../lib/fileRef";
import { MarkdownFileScopeContext } from "../common/Markdown";
import {
  buildProcessRows,
  collapsedTurns,
  hiddenReplyIds,
  isProcessItem,
  replyCopy,
  replyDividerIds,
  runningTool,
  turnSpans,
  turnUsageOf,
  type ProcessEntry,
  type TurnSpan,
} from "../../lib/process";
import { useCollapseTiming, useFoldedReplies, useProcessView, type CollapseTiming } from "../../lib/viewMode";
import { ScrollFollow, useFollowGrowth, withMomentumStopped } from "../../lib/scrollFollow";
import { useAppStore } from "../../store/useAppStore";
import { ProcessGroup } from "./ProcessGroup";
import { forkPointOf } from "./ForkButton";
import { conversationTitle } from "../../lib/labels";
import { sessionRunning } from "../../lib/conversations";
import { forkTitle } from "../../lib/forkTitle";
import { TurnCollapse } from "./TurnCollapse";
import { WakeRow } from "./WakeRow";
import { GoalRow } from "./GoalRow";
import { InjectGroup } from "./InjectRow";
import { ChangedFilesCard } from "./ChangedFilesCard";
import { DeliveredFilesCard } from "./DeliveredFilesCard";
import { OpenReviewContext } from "./openReview";

/**
 * 这一行是不是「过程」（收起时要藏掉的东西）。
 *
 * 过程组与合并后的思考块都是过程；单条的思考 / 工具也是。正文（assistant）、用户消息、
 * result / interrupt / error 都不算——收起只收过程，正文本就是收起来之后要留下的东西。
 */
function entryTouchesProcess(entry: ProcessEntry): boolean {
  if (entry.type === "process" || entry.type === "thinking") return true;
  return isProcessItem(entry.item);
}

/**
 * 长对话只渲染最近这一批，往上翻时再按批展开。
 *
 * 为什么不是虚拟列表：消息高度差异极大（一行文字 vs 几百行 diff），
 * 自己算高度容易抖；「限制渲染条数 + 离屏跳过布局绘制」足够压住 DOM 规模，
 * 也不会破坏浏览器自带的查找、锚点与无障碍树。
 */
const VISIBLE_STEP = 80;
/**
 * 「算贴底」的容差（px）。
 *
 * 以前是 2px：滚到距底 3px 停下就再也恢复不了跟随，而用户明明觉得已经到底了——
 * 触屏惯性、亚像素误差、以及一圈圆角都会留下几个像素。24px 小于一行正文，
 * 不会把「停在倒数第二行读」误判成贴底（与 DSH 的 FOLLOW_THRESHOLD 同一量级）。
 */
const BOTTOM_SLOP = 24;
/**
 * 浏览器支不支持原生 `scrollend`，**每次现问**（不缓存成模块级常量）。
 *
 * 有它就用它收尾（惯性滚动真停下时才发），没有才退回 150ms 定时器。
 *
 * 支持情况（2026-11 实测 caniuse）：Chrome / Edge 114+、Firefox 109+、
 * **Android System WebView 114+**（由 Play 独立更新，实际设备都远超这条线）。
 * 真正缺的是 **Safari / iOS**：`scrollend` 到 26.2 才支持，而 iOS 的 WKWebView 版本
 * 锁死在系统版本上，用户不升系统就拿不到——所以退化路径**必须留着**。
 *
 * 为什么不缓存：**jsdom 声称支持**（`'onscrollend' in window` 为 true）却从不派发
 * 事件，测试要在加载之后把它抹掉；缓存成模块级常量的话，import 那一刻就定死了，
 * 测试改不动（踩过一次：一个「收起后保位」的用例因为收尾永远不发生而挂）。
 * 运行期读一次属性可以忽略不计。
 */
function supportsScrollEnd(): boolean {
  if (typeof window === "undefined") return false;
  if ((globalThis as { __ccwebNoScrollEnd?: boolean }).__ccwebNoScrollEnd) return false;
  return "onscrollend" in window;
}
/**
 * 键盘上「读者在翻这段对话」的键。
 *
 * 与 DSH 的 `SCROLL_KEYS` 同一份名单：方向键、翻页、首尾、空格。别的键（打字、
 * 快捷键）不算阅读手势——尤其是焦点还在输入框里的时候。
 */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
/**
 * 离屏跳过布局/绘制**只给密集的单行过程行**：它们的高度稳定在一行（~28px），32px 的
 * 占位与真实值几乎一致，滚动过程中不会来回回缩。
 *
 * **正文气泡与卡片不要加**（原来那份 `contain-intrinsic-size: auto 120px` 已删）。一条
 * 回答可能是 60px，也可能是一张 2000px 的代码块或表格，估算必然差很远；估算被真实高度
 * 替换时滚动高度会变、滚动位置跟着跳，而且新进入视口的那一行得在**滚动帧里**现算布局
 * ——表现就是「滚起来上下的消息慢半拍」。条数窗口（`VISIBLE_STEP`）已经把 DOM 压住了，
 * 气泡这边交给浏览器自己的离屏绘制跳过。
 */
const OFFSCREEN_ROW = { contentVisibility: "auto", containIntrinsicSize: "auto 32px" } as const;

/**
 * 一条过程行 / 一组过程里包含的「已作答提问」。
 *
 * 提问要**两层都画**（对齐 DSH 的 `QuestionToolRow` + `question-reply`）：过程里留一步
 * 「提问 · 已回答」（点开是完整选项卡片），正文流里再挂一枚问答气泡。气泡不算过程，
 * 所以它挂在**过程块之外**——整轮收起、或者简洁档把组折起来时，步骤跟着藏，
 * 气泡照样看得见（那是用户说的话，不是过程）。
 */
function repliedAsks(entry: ProcessEntry): ToolItem[] {
  if (entry.type === "process") return entry.items.filter(isAnsweredAsk);
  if (entry.type === "item" && entry.item.kind === "tool" && isAnsweredAsk(entry.item)) {
    return [entry.item];
  }
  return [];
}

/** 单条消息。memo 化：流式追加时只有最后一个气泡需要重渲染。 */
const MessageRow = memo(function MessageRow({
  item,
  dense = false,
  offscreen = true,
  copyText,
  onFork,
  actionsInTail = false,
  turnHidden = false,
}: {
  item: Item;
  /** 紧凑模式：思考与工具压成一行，正文/用户消息不受影响。 */
  dense?: boolean;
  /**
   * 这一条回答该复制的整轮正文（`lib/process.replyCopy`）；`undefined` 表示不给复制入口。
   *
   * 只有本轮最终回答会拿到值：过渡正文各挂一个复制按钮是噪音，而且复制出来只是半句话。
   */
  copyText?: string;
  /**
   * 「从这条回复分叉」：只有主对话区传，且只有本轮最终回答与复制按钮同时出现。
   *
   * 子代理面板不传——分叉一个子代理的对话没有意义（它没有自己的转录文件）。
   */
  onFork?: () => void;
  /**
   * 动作行（复制 / 分叉 / 用量）**移出气泡**，由调用方画在轮末（见 `TurnActions`）。
   *
   * 被中断 / 出错的轮用得上：整轮没有最终回答，动作行留在最后那段正文下面读起来就是
   * 「这段半截话是结论」。对齐 DSH——它的助手正文没有动作行，一切都在 turn-tail 上。
   */
  actionsInTail?: boolean;
  /**
   * 是否允许「离屏跳过渲染」。过程组内部一律关掉：那一整块是用户主动展开的，
   * 里面的行又便宜，跳过只会让展开瞬间的高度估算反复回缩。
   */
  offscreen?: boolean;
  /**
   * 藏掉这条回答身上的轮末用量（时间 · 本轮 tok）。
   *
   * 两种情形都要藏：
   *   - **这一轮还没收尾**：`stampTurnUsage` 是在 `result` 到达那一刻贴的，而 CLI 会在
   *     同一轮里多次收尾（插话落在工具之间、模型提问答完之后接着跑），那时贴上去的只是
   *     「到此刻为止」的累计，挂在一条过渡正文下面读起来就是「轮末用量」，而这一整轮
   *     明明还在跑（用户截图报过）；
   *   - **被中断 / 出错**：这一轮没有结论，最后一段正文是「按停止时写到哪」，徽标挂在
   *     它下面等于指着半截话说是答案。那两种情况改画在**轮末**（见 `TurnRows` 的
   *     turn-tail），数据仍在 `item.turn` 上。
   * 数据本身留着（轨迹面板按轮求和要用），与 `lib/process.turnSpans` 的 `finished` 同一口径。
   */
  turnHidden?: boolean;
}) {
  const t = useT();
  /**
   * 这条消息流属于哪条对话——只有「注入行展开时按行号回源拉正文」用得上。
   *
   * 从 store 现取而不是逐层传 prop：`MessageRow` 是 memo 化的，多一个会变的 prop
   * 会让每一条消息跟着重渲染（与 `storeCwd` / `forkId` 同一个理由与该口径）。
   */
  const storeSessionId = useAppStore((s) => s.activeId ?? "");
  /**
   * 图片地址要用的会话 id（**口径与 `storeSessionId` 不同**）。
   *
   * 上面那个是「注入行按行号回源」用的，口径是 `activeId`；外置图片的字节落在
   * **这份消息流所属会话**的旁路目录下，口径必须是 `resetKey ?? activeId`
   * （见 `MessageList` 里 Provider 的取值）。用错 id 的表现是图片 404。
   */
  const imagesSessionId = useToolSessionId();
  /**
   * 只有紧凑过程行才挂 `content-visibility: auto`，而且它们**不挂入场动画**。
   *
   * 正文气泡 / 完整卡片的高度是**不可估**的（一行字 vs 一张两千像素的代码块），
   * 加离屏跳过等于让浏览器在「这一行进入视口的那一帧」现算布局与绘制——正好落在
   * 滚动帧上，用户看到的就是「滚一下，内容慢半拍才跟上来」。
   *
   * 紧凑行高度稳定（一行 ~28px），可以留离屏跳过；但**不能同时挂 `animate-rise`**：
   * 被跳过的内容不做样式与布局，入场动画实际是等这一行「变得相关」时才从头播的
   * （`rise-in` 从 `opacity: 0` 起），于是每滚过一屏过程行就重放一遍淡入。
   * 这是「上下消息慢半拍」最直观的来源，去掉后滚动立刻顺畅（实测）。
   * 入场动画只留给挂载时就在的那批（历史回放、新消息追加），滚动经过时不该再演一次。
   */
  const box = (dense: boolean) => ({
    className: offscreen === false || !dense ? "animate-rise" : undefined,
    style: offscreen === false || !dense ? undefined : OFFSCREEN_ROW,
  });
  switch (item.kind) {
    case "user":
      return (
        <div {...box(false)}>
          <UserBubble text={item.text} ts={item.ts} images={item.images} sessionId={imagesSessionId} />
        </div>
      );
    case "assistant":
      // CLI 包装的 API 错误（`isApiErrorMessage`，normalize 标了 `apiError`）不是模型
      // 说的话：按错误卡片渲染（与 ResultBar 的失败原因共用 `ApiErrorCard`），不进正文
      // 气泡——气泡意味着「模型的回答」，还会让人把网关返回的 JSON 当正文读。
      // 引用 / 复制 / 分叉天然不会出现：`data-quote-source` 只在 AssistantBubble 上，
      // `replyCopy` 与 copies 的过滤口径都跳过 `apiError`。
      if (item.apiError) {
        return (
          <div {...box(false)}>
            <ApiErrorCard text={item.text} />
          </div>
        );
      }
      return (
        <div {...box(false)}>
          <AssistantBubble
            text={item.text}
            streaming={item.streaming}
            ts={item.ts}
            turn={turnHidden ? undefined : item.turn}
            showCopy={copyText !== undefined}
            copyText={copyText}
            onFork={onFork}
            // 动作行移去轮末（见 `TurnActions`）：这一轮没有最终回答，留在气泡下面
            // 就是「这段半截话是结论」，而且分叉得置灰（它不是可续的起点）。
            actionsInTail={actionsInTail}
            forkUnavailable={actionsInTail}
          />
        </div>
      );
    case "thinking":
      return (
        <div {...box(dense)}>
          <ThinkingBlock text={item.text} dense={dense} streaming={item.streaming} />
        </div>
      );
    case "tool":
      return (
        <div {...box(dense)}>
          <ToolCardHost item={item} dense={dense} />
        </div>
      );
    case "result":
      return <ResultBar item={item} />;
    case "interrupt": {
      // CLI 的「本轮被中断」标记：一句中性提示，不占用户气泡（见 lib/normalize）。
      // 三种原因说三句话：把「进程被结束」说成「已中断」，用户会以为是自己停的。
      const label =
        item.reason === "session"
          ? t("会话已结束，本轮未完成", "Session ended before this turn finished")
          : item.reason === "agent"
            ? t("子代理被中断", "Subagent interrupted")
            : t("已中断", "Interrupted");
      return (
        <div className="flex justify-center py-0.5">
          <span className="rounded-full border border-line bg-panel px-2 py-0.5 chat-caption text-muted">
            {label}
          </span>
        </div>
      );
    }
    case "wake":
      // 后台任务唤醒了这一轮。它**不占用户气泡**（渲染成气泡就是一坨 XML），也不是
      // 过程（收起时不能藏——它是轮首的锚点），所以是独立的一条横条。
      return <WakeRow item={item} />;
    case "goal":
      // `/goal` 的目标状态（CLI 每轮结束的判定）。同一条路由:**不进用户气泡**（用户那句
      // `/goal …` 已经是气泡了），也不进过程收起（它是「这条对话现在挂着一个什么目标」
      // 的常驻状态，折起来就看不见了）。
      return <GoalRow item={item} />;
    case "inject":
      // 上下文注入（环境说明 / 技能清单 / AGENTS.md 全文…）。它是**过程**的一部分
      // （`isProcessItem` 认它）：一轮收起时跟着收，整组只有注入时组头说「已注入上下文」
      // ——对齐 DSH 的 `ProcessActivity` 里的 `context`。
      //
      // 单条注入落到这里说明它没被折进组（只有一条时才会这样）：用同样的
      // `InjectGroup` 渲染，保证「一条」与「一组里的一条」长得一样。
      return <InjectGroup items={[item]} sessionId={storeSessionId} />;
    case "system":
      return (
        <pre
          // 原始载荷（`title`）只给悬停看：像 Stop hook 的 zod 报错那种几十行 JSON，
          // 摊在正文里读不懂、还把对话撑满，但排查时又确实要看。
          title={item.title}
          className="thin-scroll overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl border border-line bg-panel px-3 py-2 font-mono chat-tertiary leading-relaxed text-muted"
        >
          {item.text}
        </pre>
      );
    case "error":
      return (
        <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 chat-reading text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
          <IconAlert size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</span>
        </div>
      );
    default:
      return null;
  }
});

/** 空文件 scope：没有 cwd / 没有本轮产物时复用同一个引用，避免无谓重渲染。 */
const EMPTY_FILE_SCOPE: ReadonlySet<string> = new Set();

/**
 * 缓存「某一轮可自动引用的文件」：按这一轮最后一个 Item 的对象身份缓存。
 *
 * Item 是不可变的（normalize 只替换变化的那条），所以历史轮的末条对象不变时，
 * 这一轮的产出文件集合也不变——流式输出时不必每帧把几百轮历史重扫一遍。
 * 尾轮带后端合并结果（`override`）时每次都现算（`latestChanges` 可能异步更新）。
 */
const turnScopeCache = new WeakMap<Item, { cwd: string; scope: ReadonlySet<string> }>();
function turnFileScope(
  slice: Item[],
  cwd: string,
  override?: { changes: TurnChanges | null; deliveries: TurnDeliveries | null },
): ReadonlySet<string> {
  if (!cwd || slice.length === 0) return EMPTY_FILE_SCOPE;
  const last = slice[slice.length - 1]!;
  if (!override) {
    const hit = turnScopeCache.get(last);
    if (hit && hit.cwd === cwd) return hit.scope;
  }
  const changes = override ? override.changes : turnChanges(slice, cwd);
  const deliveries = override ? override.deliveries : turnDeliveries(slice, cwd);
  const paths = [
    ...(changes?.files.map((f) => f.path) ?? []),
    ...(deliveries?.files.map((f) => f.path) ?? []),
  ];
  const scope = fileRefScope(paths, cwd);
  if (!override) turnScopeCache.set(last, { cwd, scope });
  return scope;
}

/**
 * 一整屏消息行。
 *
 * **单独 memo 出来是为了让滚动帧不碰它**：`onScroll` 里 `setAtBottom` / `setActiveTurn`
 * 每次都会让 `MessageList` 重渲染，而重渲染就会把 `spans.map` 里几百个 React 元素从头
 * 建一遍（`MessageRow` 自己 memo 只能省掉子组件，省不掉外层这些 div 与 props 对象）。
 * 一次滚动几十帧、每帧重建几百个元素，就是「滚起来上下的消息慢半拍」。
 *
 * 这里的 props 在滚动时**全是稳定的引用**（都是 useMemo / useState 出来的）：
 * 行内容只在消息变化、窗口展开、折叠状态变化时才重算。
 */
const TurnRows = memo(function TurnRows({
  spans,
  shown,
  rows,
  copies,
  hiddenReplies,
  dividers,
  collapsed,
  dense,
  latestChanges,
  latestDeliveries,
  turnReviewAvailable,
  onToggleTurn,
  onFork,
}: {
  spans: TurnSpan[];
  shown: Item[];
  rows: ProcessEntry[][];
  copies: Map<string, string>;
  hiddenReplies: Set<string> | null;
  /** 每轮里「前面要加一条分隔线」的正文 item id（见 `replyDividerIds`）。 */
  dividers: Set<string>[];
  /**
   * 每轮此刻是不是收起态（`lib/process.collapsedTurns`）。
   *
   * **由上层算好传进来，不在这里现判**：同一个判定还被「仅最终回答」用来决定藏不藏
   * 过渡正文（见那里的 `hiddenReplyIds`）。两处各算一遍的话，用户点开一轮之后就会
   * 出现「过程回来了、过渡正文还是不在」这种半展开状态。
   */
  collapsed: boolean[];
  dense: boolean;
  /**
   * **最新一轮**的文件改动汇总（工具推导 + 后端 git 基线 / 捕获兜底）；`null` 表示没改文件。
   *
   * 只画尾轮、不画历史轮，理由见 `MessageList` 里那条 `latestChanges` 的注释：
   * 后端每会话只保留最近一轮的基线与内容源（`turn-changes/<id>.json`），历史轮
   * 没有自己的 diff 可看。历史轮的过程里照旧有 `Edit` 卡片可查当时的补丁。
   */
  latestChanges: TurnChanges | null;
  /**
   * **最新一轮**的交付文件汇总（`lib/deliveries`，来自模型声明的 `present_files`）。
   *
   * 与 `latestChanges` 同一套「只画尾轮」的理由（见上），但它是**另一张卡**：
   * Office / 图片 / PDF 没有增删行可报，混进「已编辑 N 个文件」里会让一半的行没有数字。
   * 两张卡上下排（DSH 在 turn tail 上并列两个组件是同一个布局）。
   */
  latestDeliveries: TurnDeliveries | null;
  /**
   * 尾轮的本轮改动 diff 能不能打开（`gitTurn.available === true`，后端已算出结果）。
   *
   * 只有它为真时尾轮改文件工具的路径才走 `ToolReviewContext`；后端没有基线
   * （老对话 / 非仓库且无捕获 / 请求失败）时保持打开当前文件，不能让用户进一个
   * 空面板。
   */
  turnReviewAvailable: boolean;
  onToggleTurn: (key: string, collapsed: boolean) => void;
  /** 「从这条回复分叉」；不传就不渲染那颗按钮（子代理面板不传）。 */
  onFork?: (row: number) => void;
}) {
  /**
   * 注入行展开时要按行号回源拉正文，得知道这条消息流属于哪条对话。
   *
   * 与 `MessageRow` 里那个 `storeSessionId` 同一个口径（从 store 现取而不是逐层传
   * prop：这块是 memo 的，多一个会变的 prop 会让整屏跟着重建）。
   */
  const storeSessionId = useAppStore((s) => s.activeId ?? "");
  const toolSessionId = useToolSessionId();
  const toolCwd = useToolCwd();
  const openReview = useContext(OpenReviewContext);
  /**
   * 尾轮改文件工具路径 → 右侧栏「本轮改动」的路由器。
   *
   * 只在**尾轮已结束 + 本轮改动摘要已合并出文件 + 后端基线可用**时提供；历史轮与
   * 进行中的轮没有 `reviewRouter`（渲染时只挂尾轮那一个 span），路径照旧打开当前
   * 文件。`findChangedFile` 与 `ReviewPanel` 选文件同一份匹配（相对 / 绝对写法）。
   */
  const reviewRouter = useMemo<ToolReviewRouter | null>(() => {
    if (!openReview || !turnReviewAvailable || !latestChanges || toolSessionId === "") return null;
    const sessionId = toolSessionId;
    return (path: string) => {
      const hit = findChangedFile(latestChanges, path, toolCwd);
      return hit ? () => openReview(sessionId, hit.path) : null;
    };
  }, [openReview, turnReviewAvailable, latestChanges, toolSessionId, toolCwd]);
  /**
   * 每轮可自动引用的文件（DSH 口径：本轮产出 / 交付，且非代码文件）。
   * 只给正文里的行内代码自动识别用；显式 Markdown 链接不受此限制。
   */
  const fileScopes = useMemo(
    () =>
      spans.map((span, index) => {
        const slice = shown.slice(span.start, span.end);
        const isTail = index === spans.length - 1;
        if (isTail && (latestChanges !== null || latestDeliveries !== null)) {
          return turnFileScope(slice, toolCwd, {
            changes: latestChanges,
            deliveries: latestDeliveries,
          });
        }
        return turnFileScope(slice, toolCwd);
      }),
    [spans, shown, latestChanges, latestDeliveries, toolCwd],
  );

  return (
    <div className={dense ? "" : "space-y-5"}>
      {spans.map((span, index) => {
        const isCollapsed = collapsed[index];
        const turnRows = rows[index];
        const isTail = index === spans.length - 1;
        /**
         * 收起/展开那一行（DSH 的「已完成，用时 …」）。
         *
         * **位置在用户消息下方、这一轮第一条答复上方**：放到轮首会跑到用户气泡
         * 上方，一进来只看见一行「已完成」还以为自己刚发的话被折没了。
         * 有过程才出现——纯问答不该多一行。
         */
        const collapseRow = span.process.length > 0 && span.finished && (
          <TurnCollapse
            durationMs={span.durationMs}
            outcome={span.outcome}
            // 没做完的轮收不起来（见 `lib/process.collapsedTurns` 的第③条）：这一行
            // 只剩「已停止 / 本轮失败」这句结论，不给箭头、不可点。
            collapsible={span.outcome === "ok"}
            open={!isCollapsed}
            onToggle={() => onToggleTurn(shown[span.start].id, isCollapsed)}
          />
        );
        // 只有窗口截断把用户消息切掉时，第一行才不是用户消息：那种情况放在最前面。
        // 唤醒轮的轮头是那条通知横条，同样算「轮首已有的东西」——收起行要排在它
        // 后面（放到前面就跑到「子代理已返回」上方，读起来像上一轮的总括）。
        const head = turnRows[0];
        const headIsUser = head?.type === "item" && isTurnHead(head.item);
        const reviewTarget = isTail && span.finished ? reviewRouter : null;
        return (
          <MarkdownFileScopeContext.Provider
            key={shown[span.start].id}
            value={fileScopes[index] ?? EMPTY_FILE_SCOPE}
          >
          <ToolReviewContext.Provider value={reviewTarget}>
            <Fragment>
            {!headIsUser && collapseRow}
            {turnRows.map((entry, rowIndex) => {
              // 已经答完的提问：气泡挂在过程块之外，收起 / 折组都不影响它。
              const asks = repliedAsks(entry);
              const askBubbles = asks.length > 0 && (
                <div className="space-y-2 pt-2">
                  {asks.map((item) => (
                    <div key={`ask-${item.id}`} className="animate-rise">
                      <AskReplyBubble item={item} />
                    </div>
                  ))}
                </div>
              );
              // 过程收起来了：整批跳过，只留正文。正文与用户消息是「结果」，
              // 收起要藏的只有过程（思考与工具调用）——但问答气泡不是过程，留下。
              if (isCollapsed && entryTouchesProcess(entry)) {
                return askBubbles ? <Fragment key={entry.key}>{askBubbles}</Fragment> : null;
              }
              // 「仅最终回答」：过渡正文与过程一起收起，展开时一起回来（见 `hiddenReplyIds`）。
              if (entry.type === "item" && hiddenReplies?.has(entry.item.id)) return null;
              let row: ReactNode = null;
              if (entry.type === "process") {
                // 纯注入的一组**不套 ProcessGroup**：它要的是「至多三行」（MCP 说明 /
                // 技能清单 / 项目说明文件各一行），而不是「一行组头 + 点开看十项」。
                // 两层的交互不一样，塞进同一个组件会把「组头」和「行标题」混成一件事。
                //
                // `buildProcessRows` 只给「整组都是注入」的连续段造 process 条目
                // （见那里 `allInject` 的门），所以这里 `every` 与 `some` 等价——
                // 用 `every` 是为了与那边的判据逐字对应，将来那边放宽也不会在这里
                // 把工具行误塞进 InjectGroup。
                const allInject = entry.items.every((it) => it.kind === "inject");
                row = (
                  <div
                    key={entry.key}
                    className={dense ? "mt-1" : undefined}
                    // 组根也带一份 id 清单：组收起时子行根本没有 DOM，轨迹里点那一步
                    // 至少要落在这个组头上（「这一步在这里面」），而不是退到轮头——
                    // 那看起来像点错了。展开时子行各自的 `data-item-id` 会先命中。
                    data-item-ids={entry.items.map((item) => item.id).join(" ")}
                  >
                    {allInject ? (
                      <InjectGroup items={entry.items as InjectItem[]} sessionId={storeSessionId} />
                    ) : (
                    <ProcessGroup
                      items={entry.items}
                      // 组头写「正在…」还是「已…」：本组里有工具还没拿到结果，**且**这一轮还没收尾。
                      // 后半个条件管的是转录回放：那里没有 `result` 行，最后一轮按会话状态判结束，
                      // 而某个工具可能永远配不上 tool_result——只按前者判，历史轮次的组头会一直是
                      // 「正在运行命令」。见 `lib/process.runningTool` 与 `turnSpans`。
                      running={!span.finished && runningTool(entry.items) !== undefined}
                    >
                      {entry.items.map((item) => (
                        <div key={item.id} data-item-id={item.id}>
                          <MessageRow item={item} dense={dense} offscreen={false} />
                        </div>
                      ))}
                    </ProcessGroup>
                    )}
                  </div>
                );
              } else if (entry.type === "thinking") {
                // 连续的思考块合成一行：**只要其中任意一块还在流，整行就算在流**
                // （CLI 一次思考常被拆成好几块，流式期间最后一块在长）。
                row = (
                  <div key={entry.key} className={dense ? "mt-1" : undefined} data-item-ids={entry.items.map((it) => it.id).join(" ")}>
                    <ThinkingBlock
                      text={entry.items.map((it) => it.text).join("\n\n")}
                      dense={dense}
                      streaming={entry.items.some((it) => it.streaming === true)}
                    />
                  </div>
                );
              } else {
                // 分隔线：过渡正文 → 过程 → 最终回答之间的一道视觉边界。
                // 只在这一段正文确实跨过了过程时才加（见 `replyDividerIds`），
                // 否则相邻两段正文中间会凭空多一道线，像另起了一轮。
                // **用主题色**：它和上面「已完成」下面那条是同一类边界（过程 /
                // 结论的分界），灰色细线在正文里几乎看不见，读起来像排版失误。
                const divider =
                  entry.item.kind === "assistant" && dividers[index]?.has(entry.item.id);
                row = (
                  <div
                    key={entry.key}
                    data-item-id={entry.item.id}
                    className={[
                      dense ? (isProcessItem(entry.item) ? "mt-1" : "mt-5") : "",
                      divider ? "border-t border-brand/60 pt-3" : "",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined}
                  >
                    <MessageRow
                      item={entry.item}
                      dense={dense}
                      // 轮末用量只在**正常收尾**的轮挂在回答下面：
                      //   - 没结束：数字只是「到此刻为止」的累计（见 `turnHidden`）；
                      //   - 被中断 / 出错：这一轮没有结论，整行动作改画在轮末（见下面那段）。
                      turnHidden={!span.finished || span.outcome !== "ok"}
                      // 同样的口径：这两种轮的动作行（复制 / 分叉 / 用量）在轮末。
                      actionsInTail={span.finished && span.outcome !== "ok"}
                      copyText={entry.item.kind === "assistant" ? copies.get(entry.item.id) : undefined}
                      // 有分叉按钮的条目必须**和复制按钮同一条**：两者都只给本轮最终回答。
                      // `forkPointOf` 再挡一层「这条是从转录回放出来的、有行号」。
                      onFork={(() => {
                        if (!onFork || entry.item.kind !== "assistant") return undefined;
                        if (!copies.has(entry.item.id)) return undefined;
                        const row = forkPointOf(entry.item, true);
                        return row === undefined ? undefined : () => onFork(row);
                      })()}
                    />
                  </div>
                );
              }
              // 气泡挂在过程块**之后**：步骤在上（「提问 · 已回答」），我的回答在下。
              // 不挂进 `ProcessGroup` 的展开体里——组一折起来气泡就跟着没了。
              const content = askBubbles ? (
                <>
                  {row}
                  {askBubbles}
                </>
              ) : (
                row
              );
              if (rowIndex === 0 && headIsUser) {
                return (
                  <Fragment key={entry.key}>
                    {content}
                    {collapseRow}
                  </Fragment>
                );
              }
              return <Fragment key={entry.key}>{content}</Fragment>;
            })}
            {/* 本轮结算的两张卡：代码改动（带增删行）+ 交付文件（Office/图片/PDF，
                没有行数）。挂在**最新一轮的最后**（DSH 的 turn-tail 位置），与过程收没
                收无关——它们是这一轮的结果，不是过程。两条不画的条件：
                ① 不是尾轮（历史轮，见 `latestChanges` 的注释）；
                ② 这一轮没结束——那一刻计数还在变，结算卡会随着每一步工具调用跳数字。 */}
            {isTail && span.finished && (latestChanges !== null || latestDeliveries !== null) && (
              <div className={(dense ? "mt-3 " : "") + "flex flex-col gap-2"}>
                {latestChanges !== null && <ChangedFilesCard changes={latestChanges} sessionId={storeSessionId} />}
                {latestDeliveries !== null && <DeliveredFilesCard deliveries={latestDeliveries} />}
              </div>
            )}
            {/* 轮末动作行（复制 / 分叉 / 时间 · 本轮 tok）。**只有没有正常结论的轮
                才画在这里**（被中断 / 出错）：那时最后一段正文是「按停止时写到哪」，
                动作行留在气泡下面等于说「这段半截话是结论」。正常收尾的轮挂在最后一条
                回答下面（`AssistantBubble`），不在这里重复。
                对齐 DSH：它的助手正文没有动作行，复制 / 分叉 / 时间 / 用量都在
                `turn-tail` 上；中断轮照样有，只是**分叉置灰**（`atSeq` 指向被打断的
                那半句，分叉出来是一段本来就截断的对话）。
                这一轮没结束（`!span.finished`）不画：数字只是「到此刻为止」的累计。
                复制内容取**整轮的正文输出**（`replyCopy` 同一口径），不是最后那半句。 */}
            {span.finished && span.outcome !== "ok" && (() => {
              const slice = shown.slice(span.start, span.end);
              const usage = turnUsageOf(slice);
              // 复制挂在**最后一条有正文的回答**上（`replyCopy` 只认这一条），位置在轮末。
              let copyTarget = "";
              for (let i = slice.length - 1; i >= 0; i -= 1) {
                const it = slice[i];
                if (it.kind !== "assistant" || it.apiError || !it.text.trim()) continue;
                copyTarget = it.id;
                break;
              }
              const copyText = copyTarget === "" ? undefined : replyCopy(slice, copyTarget, true);
              // 分叉点：同一份「最后一条有正文的回答」上的行号。
              //
              // **拿不到行号（实时刚打断、还没落盘）时照样画，只是点不动**：这一轮
              // 无论如何都不该分叉，而「有没有 row」取决于落没落盘、不是取决于这一轮的
              // 性质。按它决定画不画，同一轮在实时与刷新后会有两种长相。
              const forkItem = copyTarget === "" ? undefined : slice.find((it) => it.id === copyTarget);
              const forkRow = forkItem === undefined ? undefined : forkPointOf(forkItem, true);
              const onForkHere = onFork && forkRow !== undefined ? () => onFork(forkRow) : undefined;
              // 主对话区开了分叉能力就画那颗按钮（置灰）；子代理面板（不传 `onFork`）不画。
              const showFork = onFork !== undefined && copyTarget !== "";
              if (copyText === undefined && !showFork && usage === undefined) return null;
              return (
                <div className={dense ? "mt-3" : "mt-2"}>
                  <TurnActions
                    copyText={copyText}
                    onFork={onForkHere}
                    showFork={showFork}
                    // 这一轮没结论：**置灰**，按钮照画（对齐 DSH 的 `branchUnavailable`
                    // ——藏掉的话用户以为「这条回答没有分叉入口」）。
                    forkUnavailable
                    turn={usage?.turn}
                    ts={usage?.ts}
                  />
                </div>
              );
            })()}
            </Fragment>
          </ToolReviewContext.Provider>
          </MarkdownFileScopeContext.Provider>
        );
      })}
    </div>
  );
});

export function MessageList({
  items,
  empty,
  resetKey,
  running: runningProp,
  cwd: cwdProp,
  forkable = true,
  changedFiles = true,
}: {
  items: Item[];
  empty?: string;
  /** 切换对话时用它把「已展开的批次」复位。 */
  resetKey?: string;
  /**
   * 「这份消息流此刻在不在跑」——决定**最后一条内容之后没有 result**的轮算不算已结束。
   *
   * 不传就按主会话（`activeId` 的 state）算，那是聊天区的口径。**子代理面板必须自己传**：
   * 它渲染的是子代理的历史，而主会话这时往往已经 `ready`（主任务交出去了在等子代理），
   * 拿主会话的状态去判，子代理那一整轮会被当成「已结束」收起来——思考过程看不见，
   * 收起行写着「已完成」，而它其实正在干活（截图复现过）。
   */
  running?: boolean;
  /**
   * 会话工作区根目录，给工具卡片里的文件路径用（折相对路径、判断能不能在右栏打开）。
   *
   * 不传就按 `resetKey ?? activeId` 去 store 里找：主对话区与子代理面板都走这条默认。
   * 显式传的场景是「这份消息流不是当前对话的」（例如将来某个只看某段历史的视图）。
   */
  cwd?: string;
  /**
   * 是否给「从这条回复分叉」的入口。默认给（主对话区）。
   *
   * **子代理面板必须传 false**：那份消息流是子代理的历史，没有自己的转录文件可以
   * 截断分叉——按钮点了只会分叉主对话，语义完全不对。
   */
  forkable?: boolean;
  /**
   * 是否在**最新一轮**末尾画「本轮文件变动」卡片（`ChangedFilesCard`）。默认画（主对话区）。
   *
   * 历史轮不画：后端每会话只保留最近一轮的基线 / 内容源，历史轮没有可打开的本轮 diff
   * （详见 `latestChanges` 的注释）。
   *
   * **子代理面板必须传 `false`**：子代理的 Write / Edit 同时也在主轮的工具流里，
   * 主轮的汇总已经算过它们；在子代理面板再画一张，同一批文件会被报两遍，而且
   * 「本轮」在子代理面板里指的是子代理自己那份转录。参照 DSH：改动卡只挂在
   * 主对话的 turn tail 上。
   */
  changedFiles?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const scroller = useRef<HTMLDivElement>(null);
  /** 滚动内容的外层：它的高度变化（展开折叠块、图片加载）触发贴底跟随。 */
  const content = useRef<HTMLDivElement>(null);
  /**
   * 贴底跟随的意图与归因（见 `lib/scrollFollow`）：往上翻就停、回到底部恢复。
   *
   * 不用「上一次 scroll 的位置」判方向：内容变短（收起过程）、输入框聚焦、
   * 浏览器自己的 scroll anchoring 都会产生朝上的位移，但它们不是读者在往上滚。
   */
  const [follow] = useState(() => new ScrollFollow(true, BOTTOM_SLOP));
  const [limit, setLimit] = useState(VISIBLE_STEP);
  const [atBottom, setAtBottom] = useState(true);
  /** 不贴底时来了新内容：按钮上点一个提示点。 */
  const [unseen, setUnseen] = useState(false);
  /**
   * 触屏按下「回到底部」之后，这颗按钮**先别卸载**，原地透明地留到这次点击结束。
   *
   * 它在 `pointerdown` 就跳到底（见渲染处那段注释），`atBottom` 随即变 true，原来的
   * 写法是当场卸载。可手指还在屏幕上：抬起时浏览器要派发 `click`，而按钮已经不在了
   * ——它按指尖位置重新做命中判定，落到**此刻**在那个坐标上的行。往上翻着读历史时
   * 那一格往往正好是一条过程行（「已完成」收起行、一条思考），于是 `TurnCollapse` /
   * `Collapsible` 的 `onClick` 被触发：用户点的是「回到底部」，思维链却自己展开了
   * （手机上必现）。渲染处原先写着「按下时目标被移除后浏览器不派发 click」，那只是
   * 部分引擎的行为，WebView 不保证。
   *
   * 保留的是**同一个元素**（不是另插一层挡板）：触摸时指针隐式捕获在按下那一刻的
   * 目标上，`click` 派发回同一个元素，于是这次点击既不会穿透到下面的正文，也不必
   * 依赖「挡板有没有来得及在 pointerup 之前渲染出来」。它只是变透明、退出无障碍树、
   * 从 Tab 序列里摘掉；`click` 到达之后才真的卸载。
   *
   * **兜底不能在按下就起算**：手指按住不放超过兜底时间时按钮会先卸载，抬起那一刻的
   * `click` 又落回下面那一行——同一个 bug 换个触发路径又回来了。所以兜底排在**松手
   * 之后**（`click` 一定紧跟 `pointerup` 派发，见下面那个 effect）；松手信号真的不来
   * （WebView 吞事件）才由 10 秒的硬保险收掉。
   */
  const [fabHeld, setFabHeld] = useState(false);
  const fabTimer = useRef<number | null>(null);
  const clearFabTimer = () => {
    if (fabTimer.current !== null) {
      window.clearTimeout(fabTimer.current);
      fabTimer.current = null;
    }
  };
  const releaseFab = () => {
    clearFabTimer();
    setFabHeld(false);
  };
  const holdFab = () => {
    setFabHeld(true);
    clearFabTimer();
    fabTimer.current = window.setTimeout(releaseFab, 10_000);
  };
  const prevCount = useRef(items.length);

  /**
   * 上一次见到的最后一条用户消息 id：变了就说明「用户刚发了一条」。
   *
   * 只在切换对话时重置（`resetKey`），**不在用户往上翻时重置**——这个 ref 记的是
   * 「最后一条用户消息是谁」，与滚动位置无关。
   */
  const lastUserSent = useRef<string | null>(null);
  /**
   * 读者视线钉住的那一行（`data-item-id` + 它相对滚动区顶部的偏移）。
   *
   * 为什么不是「距底部多远」：加载更早、收起一轮的过程都会改变内容高度，而距底距离
   * 把「视口上方长了多少」与「下方短了多少」混成一个数；历史里有图片、代码块延迟
   * 撑高时它会漂。按一行真实元素钉，位置由那一行自己给出（与 DSH 的
   * `capturePosition` 同一思路）。
   */
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  /** 上一次 commit 的内容高度：用来发现「内容变短了」（收起过程 / 折叠卡片）。 */
  const lastHeight = useRef(0);
  /** 上一次的窗口大小：变大 = 刚点了「加载更早」，要按锚点还原。 */
  const prevLimit = useRef(VISIBLE_STEP);
  /** 上一次 commit 的结构签名：只有结构变了才值得重算锚点（流式纯内容增长不算）。 */
  const prevStruct = useRef<{
    count: number;
    manual: Record<string, boolean>;
    timing: CollapseTiming;
    running: boolean;
    dense: boolean;
    hidden: number;
  } | null>(null);
  /**
   * 手指/鼠标按住滚动区的状态。
   *
   * 手机上长按选文本、按住屏幕读一段话时内容还在流式增长；跟随会在手指底下继续把
   * 内容往上推，选中直接跑掉。按住期间**暂停所有贴底写入**（三条守卫全读它，
   * 见 `follow.pin` 的三处调用），松手时再按落点结算。
   *
   * **它必须活到 `touchend`，不能被 `pointercancel` 收掉**：触摸滚动一开始（以及
   * 长按选择手势）浏览器就发 `pointercancel`，此后不再有 `pointerup`。把它当松手的话
   * `press` 立刻变成 null，于是整个滚动过程中 `pin` 每帧都在跑——手指每滑几像素就被
   * 写回底部，`onScroll` 的归因又因为「已经在容差内」把 `following` 判回 true，
   * 越滚越回底，只有一帧滑过 24px 才滚得动（截图复现过）。滚轮没有这个问题，
   * 它一滚就是几十像素且直接 `release()`。
   *
   * `touch` 记「这次是按在触屏上」：只有触屏才需要等 `touchend`，鼠标/笔继续按
   * `pointerup` 结算（否则鼠标拖选文本也要等一个永远不会来的 `touchend`）。
   */
  const press = useRef<{
    following: boolean;
    moved: boolean;
    y: number;
    top: number;
    /** 触屏手势：松手信号是 `touchend`/`touchcancel`，不是 pointer 事件。 */
    touch: boolean;
  } | null>(null);
  /** 触摸手势的兜底超时：`touchend` 万一没来（WebView 吞事件），别让跟随永久暂停。 */
  const pressTimer = useRef<number | null>(null);
  /** 轮次刻度：每条用户消息一个刻度，点一下跳到那一轮。 */
  const turns = useMemo(() => turnsOf(items), [items]);
  const [activeTurn, setActiveTurn] = useState(0);
  const rafPending = useRef<number | null>(null);
  /** 滚动停止计时器：停止后重量一次几何，兜住「上方内容高度变化」的情况。 */
  const scrollSettle = useRef<number | null>(null);
  /**
   * 待执行的跳转：目标可能被「最近 N 条」窗口截掉、或被收起的轮挡住。
   *
   * `fallback` 是这一轮的轮头（用户消息）：目标被「仅最终回答」藏掉时至少落在同一轮里，
   * 不至于点了毫无反应。`tries` 防止每次流式追加都重试一次滚动。
   */
  const pendingJump = useRef<{ id: string; fallback?: string; tries: number } | null>(null);

  /**
   * 记下此刻视口顶部那一行，供「内容变短 / 展开更早」之后把视线钉回去。
   *
   * 行按文档顺序排列、底边单调递增，所以二分找第一个越过视口顶部的行：每帧 commit
   * 都可能调一次，不能线性扫一遍再逐个读几何。
   */
  const captureAnchor = () => {
    const sc = scroller.current;
    if (!sc) return;
    const top = sc.getBoundingClientRect().top;
    const rows = sc.querySelectorAll<HTMLElement>("[data-item-id]");
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (rows.item(mid).getBoundingClientRect().bottom > top + 1) high = mid;
      else low = mid + 1;
    }
    const row = rows.item(low);
    const id = row?.dataset.itemId;
    anchor.current = row && id ? { id, offset: row.getBoundingClientRect().top - top } : null;
  };

  /** 把锚点那一行放回原来的屏幕位置；行已经不在了（被收起）就什么都不做。 */
  const restoreAnchor = () => {
    const sc = scroller.current;
    const a = anchor.current;
    if (!sc || !a) return;
    const row =
      sc.querySelector<HTMLElement>(`[data-item-id="${a.id}"]`) ??
      sc.querySelector<HTMLElement>(`[data-item-ids~="${a.id}"]`);
    if (!row) return;
    const rel = row.getBoundingClientRect().top - sc.getBoundingClientRect().top;
    sc.scrollTop += rel - a.offset;
    // 这次写入是我们做的：登记成新基准，别让它在下一次 scroll 事件里被算成读者移动。
    follow.reset(sc.scrollTop);
  };

  const scrollToItem = (id: string): boolean => {
    const sc = scroller.current;
    // `data-item-id` 是单条；`data-item-ids` 是「几块合成一行」的容器（连续的思考块合并
    // 成一块渲染），轨迹里点某一步时两处都要找得到。
    const el =
      sc?.querySelector<HTMLElement>(`[data-item-id="${id}"]`) ??
      sc?.querySelector<HTMLElement>(`[data-item-ids~="${id}"]`);
    if (!sc || !el) return false;
    const top = el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 8;
    /**
     * 跳转的语义就是「我要看这一条」，所以从这一刻起不再贴底跟随。
     *
     * 不解除的话，下一帧流式内容长高（或一次尺寸变化）会立刻把视口拽回底部——用户
     * 在右侧栏轨迹里点某一步，看到的是「跳过去闪一下又弹回最新」。目标本身就在底部
     * 附近时不解除（那是「回到最新」的同义操作）。
     */
    const floor = Math.max(0, sc.scrollHeight - sc.clientHeight);
    if (Math.abs(floor - top) > BOTTOM_SLOP) follow.release();
    /**
     * 惯性期间连 `scrollTo` 也会被合成器忽略（同一个原因，见 `withMomentumStopped`）。
     * 这一档要的是平滑动画，所以**只刹住惯性、不把发起滚动塞进 hidden 期间**：
     * 滚动性在那一瞬被摘掉，动画还没起步就被取消，表现是「点了刻度条没反应」。
     */
    withMomentumStopped(sc);
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
    if (!reduce && typeof sc.scrollTo === "function") sc.scrollTo({ top, behavior: "smooth" });
    else follow.jump(sc, top);
    return true;
  };

  const jumpToTurn = (turn: Turn) => {
    const need = items.length - turn.index;
    if (need > limit) {
      pendingJump.current = { id: turn.id, tries: 0 };
      setLimit(need);
      return;
    }
    scrollToItem(turn.id);
  };

  const hidden = useMemo(() => windowStart(items, limit), [items, limit]);
  const shown = useMemo(() => (hidden > 0 ? items.slice(hidden) : items), [items, hidden]);
  /**
   * 过程展示偏好决定「展开之后每一步怎么画」：detailed 完整卡片、standard 一步一行、
   * concise 把连续的过程折成一行摘要。**收起是另一条轴、且是轮级的**（见下面的 `spans`）。
   */
  const view = useProcessView();
  const dense = view !== "detailed";
  const grouping = view === "concise";
  /**
   * 收起时机：整轮过程什么时候收进轮首那一行。
   *
   *   - `onComplete`（默认）：这一轮一结束（有 `result`，或会话已经空闲的回放）就收；
   *   - `onNextSend`：最新一轮结束后仍保持展开，等用户发出下一条消息才收——那时它不再是
   *     最新一轮，于是自动落进上一条。
   *
   * **跑到一半的轮永远不收**：把正在执行的步骤藏起来等于让人不知道它在干什么。
   * 用户手动点过的那一轮记在 `manual` 里，自动逻辑不再改它（点开历史轮就该一直开着）。
   */
  const timing = useCollapseTiming();
  /**
   * 「仅最终回答」：**被收起的轮次**只留最后一条回答，过渡正文随过程一起收起；
   * 过程还展开着（还在跑 / 「下次发送时收起」的保留期 / 用户点开过）时回复全部保留。
   *
   * 「最新一轮结束了没有」认会话状态而不是「有没有 result」：转录回放里没有 result 行，
   * 按它判断的话重开一个旧对话会让最新一轮永远保持展开。
   */
  const folded = useFoldedReplies();
  /**
   * 「这份消息流此刻在不在跑」。
   *
   * **不能只读 `states[sid]`**：它是会话通道给的实时刻值，进入一条正在跑的对话时要等
   * WS 握手 + `session.snapshot` 才有。在那之前 `states` 是空的，而转录已经回放完毕、
   * 界面已经在画——`turnSpans(items, false)` 会把尾轮判成「会话空闲 ⇒ 历史轮 ⇒ 已结束」
   * （回放出来的转录没有 result 行，那是它唯一的判据），于是收起行闪一下「已完成」、
   * 轮末改动卡闪一下，等快照到达再推翻。
   *
   * 回落顺序与 `ChatPane` / `App` 一致：`states` 优先，`sessions` 列表快照兜底
   * （`/api/sessions` 在首屏就拿到了，覆盖「别的设备正在跑、本机刚打开」）。
   * `starting` 也算在跑——那一轮只是还没开跑，界面不能先把它判成已结束。
   */
  const storeRunning = useAppStore((s) => {
    const id = s.activeId ?? "";
    return sessionRunning(s.states[id], s.sessions.find((row) => row.id === id)?.state);
  });
  const running = runningProp ?? storeRunning;
  /**
   * 工具卡片里的文件路径要用的工作区根目录。
   *
   * 从 store 现取（而不是逐层传 prop）：`MessageRow` 是 memo 化的，多一个会变的 prop
   * 会让每一条消息跟着重渲染。`resetKey` 优先——子代理面板传的是主会话 id，
   * 那时 `activeId` 也是它，两者一致；显式 `cwd` 只给「这份消息流不是当前对话」的场景。
   */
  const storeCwd = useAppStore((s) => {
    const id = resetKey ?? s.activeId ?? "";
    if (!id) return s.currentWorkspace;
    return (
      s.sessions.find((it) => it.id === id)?.cwd ??
      s.conversations.find((it) => it.id === id)?.cwd ??
      s.currentWorkspace
    );
  });
  const cwd = cwdProp ?? storeCwd ?? "";
  /**
   * 「从这条回复分叉」要用的当前对话 id；子代理面板传 `forkable=false` 时是空串。
   *
   * 与 `cwd` 同一口径取 `resetKey ?? activeId`：这份消息流属于哪条对话，分叉就分哪条。
   */
  const forkId = useAppStore((s) => (forkable ? resetKey ?? s.activeId ?? "" : ""));
  /**
   * 消息流里图片要用的会话 id（外置图片的地址靠它拼）。
   *
   * **与 `forkId` 分开取**：`forkId` 在子代理面板是空串（那边不能分叉），但子代理
   * 的消息流里同样有外置图片，拼地址需要的是主会话 id（`resetKey` 传的正是它）。
   */
  const sessionIdForImages = useAppStore((s) => resetKey ?? s.activeId ?? "");
  /**
   * 历史分页状态（游标 / 有没有更早的一页 / 整份轮清单）。
   *
   * `pageId` 与 `sessionIdForImages` 同一口径：这份消息流属于哪条对话，就翻哪条
   * 的历史。订阅整格而不是整份 Record：别的对话翻页时不该让这一页重渲染。
   */
  const pageId = sessionIdForImages;
  const page = useAppStore((s) => (pageId ? s.historyPages[pageId] : undefined));
  const loadOlderPage = useAppStore((s) => s.loadOlderPage);
  /**
   * 用户手动开合过的轮：键是轮头（用户消息 / 唤醒条）的 id，值是「要不要展开」。
   * 记下来之后自动逻辑不再改它——点开历史轮就该一直开着。
   */
  const [manual, setManual] = useState<Record<string, boolean>>({});
  const spans = useMemo(() => turnSpans(shown, running), [shown, running]);
  /**
   * 每轮此刻是不是收起态。**渲染与「仅最终回答」共用这一份**（`lib/process.collapsedTurns`）：
   * 过渡正文藏不藏必须跟过程收没收严格同步，否则点开一轮会得到「过程回来了、过渡正文
   * 还是不在」的半展开状态。
   */
  const collapsed = useMemo(
    () => collapsedTurns(spans, shown, { manual, deferTail: timing === "onNextSend" }),
    [spans, shown, manual, timing],
  );
  /**
   * 过渡正文的隐藏集合：只对**收起的那几轮**生效。展开的轮一条都不藏，所以点开收起行时
   * 过渡正文跟着过程一起回来（对齐 DSH：过渡正文本来就是过程的一部分）。
   */
  const hiddenReplies = useMemo(
    () => (folded === "final" ? hiddenReplyIds(shown, collapsed) : null),
    [folded, shown, collapsed],
  );
  /**
   * 每轮里哪些正文段前面要加分隔线（过渡正文 → 过程 → 最终回答）。
   *
   * 与 `hiddenReplies` 一起算：被「仅最终回答」藏掉的那些回复不占渲染位置，
   * 不该参与分段，否则会给真正的那一段多挂一条看不见前文的线。
   *
   * **没有最终回答的轮不画**（`span.finished && span.outcome === "ok"`）：
   *   - 跑到一半：最后一段正文只是「说到哪」，模型还会接着说。按它画线，线就先挂在
   *     过渡正文上、之后又跳到结论前面——思考过程上方那道横线就是这么来的；
   *   - 被打断 / 出错：这一轮根本没有结论，最后那段正文是「按停止时写到哪」。给它画线
   *     等于指着被打断的半句话说是答案。
   * 最终回答只在一轮正常收尾之后才成立。
   *
   * 要在 `spans` 之后定义（按轮切片）。
   */
  const dividers = useMemo(
    () =>
      spans.map((span) =>
        replyDividerIds(
          shown.slice(span.start, span.end),
          hiddenReplies ?? undefined,
          span.finished && span.outcome === "ok",
        ),
      ),
    [spans, shown, hiddenReplies],
  );
  /**
   * 右侧栏轨迹面板点某一步 → 滚到对话里的那一条。
   *
   * 除了「滚过去」还要做两件事，否则点击看起来毫无反应：
   *   ① 目标所在的轮如果是收起的，先把它展开——收起的那一整段过程根本没有 DOM 节点；
   *   ② 目标被「最近 N 条」窗口截掉时把窗口扩到够。
   * 真正的滚动交给下面 `pendingJump` 那条 layout effect（要等这批 state 落到 DOM 上）。
   */
  const scrollRequest = useAppStore((s) => s.scrollRequest);
  const handledScroll = useRef(0);
  /** 只为「让 layout effect 再跑一次」：目标本来就在窗口里时没有别的 state 会变。 */
  const [jumpTick, setJumpTick] = useState(0);
  useEffect(() => {
    const req = scrollRequest;
    if (!req || req.seq <= handledScroll.current) return;
    handledScroll.current = req.seq;
    const index = items.findIndex((it) => it.id === req.itemId);
    if (index < 0) return;
    // 这一轮的轮头（用户消息）：没有它就没法展开被收起的轮。
    const head = [...turns].reverse().find((tn) => tn.index <= index);
    if (head) setManual((prev) => (prev[head.id] ? prev : { ...prev, [head.id]: true }));
    pendingJump.current = { id: req.itemId, fallback: head?.id, tries: 0 };
    const need = items.length - index;
    if (need > limit) setLimit(need);
    setJumpTick((n) => n + 1);
    // 只认 seq：items / limit / turns 的每一次变化都要重跑的话，流式输出期间会反复跳。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollRequest]);

  /**
   * 手动开合某一轮的过程。
   *
   * **必须 useCallback**：它要作为 `TurnRows` 的 prop，每次渲染新建一个函数会让那个
   * memo 失效，滚动帧照样重建整棵树。
   */
  const toggleTurn = useCallback((key: string, collapsed: boolean) => {
    // `manual` 记的是「用户要它展开吗」：点一下就是取反当前的收起态。
    setManual((prev) => ({ ...prev, [key]: collapsed }));
  }, []);
  /**
   * 「从这条回答处分叉」：把对话复制到这个转录行为止，然后打开新对话。
   *
   * **必须 useCallback，且依赖只有会话 id**：它作为 `TurnRows` 的 prop，每次渲染
   * 新建一个函数会让那个 memo 失效——滚动帧就会重建整棵树（同 `toggleTurn`）。
   * 标题要按列表现算，所以从 `useAppStore.getState()` 取，不进依赖（那会让它
   * 每次列表刷新都换引用）。
   *
   * `atSeq` 是转录行号：+1 是因为后端用「复制前 N 行」，而行号是 0 基。
   */
  const forkFromReply = useMemo(() => {
    if (forkId === "") return undefined;
    return (row: number) => {
      const st = useAppStore.getState();
      const all = st.conversations.map((c) => conversationTitle(c.title, undefined, locale, c.messages));
      const self = st.conversations.find((c) => c.id === forkId);
      const source = conversationTitle(self?.title, undefined, locale, self?.messages ?? 0);
      void st.forkConversation(forkId, forkTitle(source, all, locale), row + 1);
    };
  }, [forkId, locale]);
  /**
   * 每轮各自成行：分组只在轮内发生，跨轮的分组没有意义。
   *
   * 不再把 `row.start` 平移成「在整份 `shown` 里的下标」——那个字段没有任何消费方
   * （轮级收起重构之后，定位一律走 `data-item-id` 与 `span.start`）。每行多复制一个
   * 对象、每轮多一次 `slice` 平移，在流式输出时是白付的。
   */
  const rows = useMemo(
    () => spans.map((span) => buildProcessRows(shown.slice(span.start, span.end), grouping)),
    [spans, shown, grouping],
  );
  /**
   * **最新一轮**的文件改动汇总（`lib/turnChanges`）；历史轮不画，也不扫。
   *
   * 为什么只要尾轮：
   *   - 后端每会话只保留**最近一轮**的 git 基线与内容源（新一轮开始时覆盖），历史轮
   *     没有可打开的本轮 diff；历史轮真正的那份补丁仍在它的 `Edit` 卡片里（点开过程
   *     就能看）。尾轮点开看的是本轮轮初 ↔ 轮末对比（`ReviewPanel`），不是当前磁盘文件。
   *   - 顺带省掉整段历史的逐帧重扫：流式输出时只需要盯最后一轮。
   *
   * 代价：用户发出下一条消息后，上一轮的卡片消失（它不再是「本轮」）。这正是这个卡片
   * 的语义，消失的时机也正好落在「发消息、滚到底」那一刻。
   *
   * `changedFiles === false`（子代理面板）时**不扫**：卡片本来就不画。
   */
  const latestChangesRaw = useMemo<TurnChanges | null>(() => {
    if (!changedFiles) return null;
    const tail = spans[spans.length - 1];
    return tail ? turnChanges(shown.slice(tail.start, tail.end), cwd) : null;
  }, [changedFiles, spans, shown, cwd]);
  /**
   * 轮末改动卡的 git 侧数据（`lib/gitTurnChanges` + `useGitTurnChanges`）。
   *
   * 工具调用推导（`latestChangesRaw`）只看得见 Write / Edit，Bash / 格式化器 /
   * 子代理 / MCP 改的文件全会漏掉——所以后端在每轮 prompt 前拍了仓库快照，轮末
   * 按 `sessionId` 来问「相对基线改了什么」。**必须无条件挂这个 hook**（enabled
   * 在内部判），尾轮的 head id 作为这一轮的标识：同一轮重渲染不重复发请求，
   * 新一轮换了 id 自然重问。
   */
  const tail = spans[spans.length - 1];
  const tailKey = tail ? (shown[tail.start]?.id ?? "") : "";
  const tailFinished = tail?.finished === true;
  const gitTurn = useGitTurnChanges(sessionIdForImages, tailKey, changedFiles && tailFinished);
  /** git 可用时仓库内以它为准；不可用（非仓库 / 进程重启 / 历史对话）退回工具推导。 */
  const latestChangesMerged = useMemo(
    () => mergeTurnChanges(gitTurn, latestChangesRaw, cwd),
    [gitTurn, latestChangesRaw, cwd],
  );
  /**
   * 轮末剔除「写过、但结束时已经不存在」的文件（探针 / 过渡脚本）。
   *
   * 数据来自工具入参，所以「写了又 rm」的路径照样在汇总里；卡片又只在尾轮且
   * `span.finished` 之后画——那一刻磁盘状态就是轮末状态，一次 stat 就能确认。
   * **只在轮结束时问**：流式进行中 `latestChangesRaw` 每帧都是新对象，逐帧发请求
   * 没有意义（那时卡片本来也不画，见 `isTail && span.finished`）。
   * 口径见 `lib/turnChangesPresence`：只有 404 才算已删除，其余一律保留。
   */
  const latestChanges = useTurnChangesPresent(latestChangesMerged, changedFiles && tailFinished);
  /**
   * **最新一轮**的交付文件汇总（`lib/deliveries`）；历史轮不画，也不扫。
   *
   * 与 `latestChanges` 同一套理由（只扫尾轮、`changedFiles === false` 时不扫）。
   * 数据源不同：它只认模型调用的 `present_files`（见 `lib/deliveries` 顶上那段），
   * 不按扩展名从 Write/Edit 里猜——猜出来的「交付」会把调试截图、中间产物一起算进去。
   */
  const latestDeliveries = useMemo<TurnDeliveries | null>(() => {
    if (!changedFiles) return null;
    const tail = spans[spans.length - 1];
    return tail ? turnDeliveries(shown.slice(tail.start, tail.end), cwd) : null;
  }, [changedFiles, spans, shown, cwd]);
  /**
   * 每条回答该复制的整轮正文（`lib/process.replyCopy`）：只有本轮最终回答拿得到值，
   * 过渡正文拿不到——它们也就不用渲染复制按钮。
   *
   * **这一轮没结束就一个都不给**：跑到一半时「最后一条正文」只是半句话，挂个复制按钮
   * 既没意义，又会在过程里冒出来（用户看到的就是「思考过程下面多了一个复制按钮」）。
   *
   * **每轮只问一条**：`replyCopy` 只会给「本轮最后一条有正文的回答」返回值，所以从后
   * 往前找到第一条够格的再问就行。以前是对轮内每条 assistant 都调一次（每次都把整轮
   * 扫一遍），流式输出时每个 token 都要重算一遍整份 `shown`，一轮两百条就是四万次比较
   * ——那是「边输出边滚动最卡」的来源之一。
   */
  const copies = useMemo(() => {
    const map = new Map<string, string>();
    for (const span of spans) {
      if (!span.finished) continue;
      const slice = shown.slice(span.start, span.end);
      // 从后往前跳过「不算正文」的条目，与 `replyCopy` 自己的过滤口径一致。
      for (let i = slice.length - 1; i >= 0; i -= 1) {
        const item = slice[i];
        if (item.kind !== "assistant" || item.apiError || !item.text.trim()) continue;
        const text = replyCopy(slice, item.id, true);
        if (text !== undefined) map.set(item.id, text);
        break;
      }
    }
    return map;
  }, [spans, shown]);

  /**
   * 每一轮用户消息相对「滚动内容顶部」的距离，缓存给滚动帧用。
   *
   * 以前 onScroll 每帧对每一轮做 querySelector + getBoundingClientRect：读几何会
   * 触发强制同步布局，几百轮的会话滚一下就几百次查询 + 一次重排。现在几何只在
   * 「内容 / 窗口 / 尺寸」变化时量一次（且只量真正渲染出来的那批），滚动帧只做
   * 一次数组比较。
   */
  const turnTops = useRef<number[]>([]);
  /**
   * 上一次量几何时的「轮次签名 + 窗口起点」：相同就不必再量。
   *
   * 以前是一个拼出来的字符串（`turns.map(id).join("|")`）。流式输出时 `turns` 每帧
   * 都是新数组（它是 `items` 的派生），于是每帧都要拼一次几百段字符串再比一次——
   * 分配几百个临时字符串，只为了得出「和上次一样」。现在存的是**上次那份 id 数组的
   * 副本**，比较时逐项早退：零分配，几百次字符串比较在任何设备上都量不出来。
   */
  const turnSig = useRef<{ ids: string[]; hidden: number }>({ ids: [], hidden: -1 });

  const measureTurns = useCallback(
    (force = false) => {
      const sc = scroller.current;
      if (!sc || turns.length === 0) {
        turnTops.current = [];
        turnSig.current = { ids: [], hidden: -1 };
        return;
      }
      // 流式追加只会往最后一轮里加内容，不会移动任何轮的锚点位置：签名没变就不量。
      // 这样长对话流式输出时一次布局读取都不会发生（真正需要重量的是新的一轮、
      // 展开更早的消息、以及容器尺寸变化）。
      const prev = turnSig.current;
      const same =
        !force &&
        prev.hidden === hidden &&
        prev.ids.length === turns.length &&
        turns.every((tn, i) => tn.id === prev.ids[i]);
      if (same) return;
      // 记一份 id 的副本：`turns` 本身每帧都会重建，存引用等于永远比不等。
      turnSig.current = { ids: turns.map((tn) => tn.id), hidden };
      // 被「最近 N 条」窗口截掉的轮次没有 DOM 节点，但它们一定在视口上方：
      // 用 -Infinity 参与比较，不必去查一个不存在的元素。
      // **一次查询建表**：以前每一轮调一次 `querySelector`（每轮都在整棵子树上扫一遍），
      // 几百轮的会话每次滚动停止都要扫几百遍。只要每轮的锚点（用户消息），先收成一个
      // Set，扫一遍 DOM 就够。
      const wanted = new Set(turns.map((turn) => turn.id));
      const found = new Map<string, HTMLElement>();
      for (const el of sc.querySelectorAll<HTMLElement>("[data-item-id]")) {
        const id = el.dataset.itemId;
        if (id !== undefined && wanted.has(id)) found.set(id, el);
      }
      const origin = sc.getBoundingClientRect().top - sc.scrollTop;
      turnTops.current = turns.map((turn) => {
        if (turn.index < hidden) return Number.NEGATIVE_INFINITY;
        const el = found.get(turn.id);
        return el ? el.getBoundingClientRect().top - origin : Number.NEGATIVE_INFINITY;
      });
    },
    [turns, hidden],
  );

  /**
   * 视口顶部落在哪一轮：只读缓存，不碰 DOM。
   *
   * 贴底时直接算最后一轮（`atBottom`）：贴底那一刻视口顶部通常还停在上一轮的正文里，
   * 按位置算会一直亮着上一轮——「滚到底了刻度却没走到最后一个」。
   */
  const syncActiveTurn = useCallback(() => {
    const sc = scroller.current;
    if (!sc || turnTops.current.length === 0) return;
    setActiveTurn(activeTurnIndex(turnTops.current, sc.scrollTop, undefined, follow.following));
    // `follow` 是 useState 出来的稳定实例，不必进依赖。
  }, [follow]);

  /**
   * 首次挂载与切换对话：**在绘制前**就贴到底。
   *
   * 以前这一步排在一个 rAF 里（`useEffect` 之后），长对话的表现是「先画出中间一段，
   * 下一帧再跳到底部」——闪一下。layout 阶段写 `scrollTop` 虽然会触发一次同步布局，
   * 但那次布局本来就要为这批新节点做。
   *
   * 必须先于下面的「内容变化」effect 声明：切对话要把跟随复位成 true，再让它去贴底。
   */
  useLayoutEffect(() => {
    setLimit(VISIBLE_STEP);
    follow.resume();
    setAtBottom(true);
    setUnseen(false);
    // 换对话时那颗按钮的「留到点击结束」也要复位：新对话本来就是贴底的，留着
    // `fabHeld` 只会让按钮在新会话上白白多挂一瞬。
    clearFabTimer();
    setFabHeld(false);
    prevCount.current = items.length;
    prevLimit.current = VISIBLE_STEP;
    // 换对话：新会话的第一条 user 不是「刚发的」，别在挂载时额外触发一次强制贴底。
    lastUserSent.current = items[items.length - 1]?.kind === "user" ? items[items.length - 1].id : null;
    const el = scroller.current;
    if (el) {
      follow.pin(el);
      lastHeight.current = el.scrollHeight;
      anchor.current = null;
    }
    // 只认 resetKey：首次挂载与切对话各跑一次，items 变化不该重跑（那会反复贴底）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  // 内容、窗口或容器尺寸变化后重新量一次，并按当前滚动位置校准刻度。
  useLayoutEffect(() => {
    measureTurns();
    // 容器还没布局出来（隐藏的标签页、测试环境）时几何全是 0，校准只会把刻度
    // 算到最后一轮；等真的滚起来再算。
    if ((scroller.current?.scrollHeight ?? 0) > 0) syncActiveTurn();
  }, [measureTurns, syncActiveTurn]);

  useEffect(() => {
    const sc = scroller.current;
    if (!sc || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    // 视口宽度/高度变化会改变换行与行高，缓存随之失效；合并到一帧里重量。
    //
    // **还要重新贴底**：这个滚动区的高度不是固定的——输入区上方的审批卡片、任务清单、
    // 「少女祈祷中」计时行出现/消失都会挤占它的高度。高度一变，`scrollTop` 停在原处就
    // 不再是最底部（内容没动、视口变矮了），于是「回到底部」按钮自己冒出来、还带个
    // 「有新内容」的圆点，看起来像用户自己翻上去了。贴底时高度变化必须跟到底。
    const ro = new ResizeObserver(() => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        if (follow.following && press.current === null) {
          // 几何变了不是「读者移动」，不要拿它去改跟随意图（那是 `ScrollFollow`
          // 在 scroll 事件里按归因结算的事）。这里**不做**「已经在底部就跳过」的
          // 优化：这次回调的触发原因就是几何变了，此刻的 scrollHeight/scrollTop
          // 恰好在旧值上自洽（视口变矮时差值是正的、变高时也可能是 0），按它们判断
          // 会跳过写入，滚动位置就此停在离底部更远的地方。
          follow.pin(sc);
          setAtBottom(true);
          setUnseen(false);
        }
        measureTurns(true); // 尺寸变了行高就变了，必须重量
        syncActiveTurn();
      });
    });
    ro.observe(sc);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [measureTurns, syncActiveTurn]);

  /**
   * 每次 commit 后决定「视口该在哪」。这是滚动策略的全部分支，三件事按顺序判：
   *
   *   1. **读者自己发了一条** → 无条件回到底部并恢复跟随（他在往上翻着读历史时发消息，
   *      刚发的气泡和后面的回复全在视口外，看起来像「发了没反应」）。`echoed` 的除外：
   *      那是别的设备/标签发的，不能把正在读历史的人拽回底部。
   *   2. **跟随中** → 钉到底部。内容变高（流式追加、图片加载、展开折叠块）也好，
   *      视口变矮（审批卡片、计时行）也好，都在这里跟上。
   *   3. **不跟随** → 内容**变短**（一轮结束收起过程、折叠卡片）或**刚展开更早的消息**时，
   *      按锚点把读者视线钉回原位；否则只刷新锚点。
   *
   * 写在 layout 阶段而不是 `useEffect` + `rAF`：长对话首次打开要先画出中段再跳到底，
   * 那一下就闪在用户眼前；流式输出也会慢一帧。
   */
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const grew = items.length > prevCount.current;
    prevCount.current = items.length;

    const tail = items[items.length - 1];
    const sentNow = tail?.kind === "user" && !tail.echoed && tail.id !== lastUserSent.current;
    if (tail?.kind === "user") lastUserSent.current = tail.id;
    if (sentNow) {
      follow.resume();
      follow.pin(el);
      setAtBottom(true);
      setUnseen(false);
      lastHeight.current = el.scrollHeight;
      anchor.current = null;
      return;
    }

    const height = el.scrollHeight;
    const shrunk = lastHeight.current - height;
    // 窗口只会在「加载更早」时变大；切对话会把它复位成 `VISIBLE_STEP`（变小），
    // 那不是展开，别按锚点还原（那时锚点本来就是空的）。
    const openedEarlier = limit > prevLimit.current;
    prevLimit.current = limit;
    lastHeight.current = height;

    /**
     * **刚展开了更早的消息**：读者点的是「加载更早」，意思是「我要往上读」，所以
     * 既不能把视口钉到底部（刚展开的内容全在视口上方，钉底就什么也看不到），也不能
     * 继续跟随（接下来的新内容不该把他拽回来）。按展开前记下的那一行保持位置。
     */
    if (openedEarlier) {
      follow.release();
      setAtBottom(false);
      restoreAnchor();
      captureAnchor();
      return;
    }

    if (follow.following) {
      // 按住屏幕期间不要推内容（见 `press`）：跟随意图还在，只是先不动。
      if (press.current !== null) return;
      follow.pin(el);
      setAtBottom(true);
      setUnseen(false);
      anchor.current = null;
      return;
    }

    if (grew) setUnseen(true);
    // 纯内容增长（流式追加同一个气泡）不改结构，锚点也不会变：只有结构变了、
    // 或者内容真的变短了才值得读一遍几何。否则用户在读历史时，流式输出的每一帧
    // 都要做一次全树查询 + 二分读 rect。
    const ps = prevStruct.current;
    const structural =
      ps === null ||
      ps.count !== items.length ||
      ps.manual !== manual ||
      ps.timing !== timing ||
      ps.running !== running ||
      ps.dense !== dense ||
      ps.hidden !== hidden;
    prevStruct.current = { count: items.length, manual, timing, running, dense, hidden };
    if (structural || shrunk > 0) {
      if (openedEarlier || shrunk > 0) restoreAnchor();
      captureAnchor();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, hidden, limit, manual, timing, running, dense]);

  // 内容变高（展开思考过程 / 工具卡片、图片加载完、流式追加一段）也跟随贴底。
  //
  // 上面那个 effect 只认条数变化：展开一个折叠块不改 items，新露出来的正文就留在
  // 视口外，点开像没反应。这里按内容容器的高度变化补上，规则与滚动本身一致——
  // 用户往上滚过（不贴底）就不跟，滚回底部自然恢复，不额外给状态。
  useFollowGrowth(
    scroller,
    content,
    () => follow.following && press.current === null,
    true,
    // 落点要登记成归因基准，否则下一次 scroll 事件会拿旧基准去比。
    (el) => follow.pin(el),
  );

  // 展开更早的消息后把视口钉在原来那条消息上，别让它「跳一下」。
  // 顺手把挂起的跳转走完：目标可能在窗口外（limit 变了）、也可能在刚被展开的轮里
  // （manual 变了）——两个依赖缺一不可，否则「点轨迹里那一步」会停在没滚动的状态。
  useLayoutEffect(() => {
    const jump = pendingJump.current;
    if (!jump) return;
    jump.tries += 1;
    if (scrollToItem(jump.id)) {
      pendingJump.current = null;
      return;
    }
    // 第一次没找到通常是因为同一批 state（展开这一轮 / 扩大窗口）还没落到 DOM 上，
    // 给一次重试；再找不到就退到轮头，别一直重试到流式输出的每一帧。
    if (jump.tries >= 2 && jump.fallback && jump.fallback !== jump.id && scrollToItem(jump.fallback)) {
      pendingJump.current = null;
      return;
    }
    if (jump.tries >= 3) pendingJump.current = null;
  }, [limit, manual, items, spans, jumpTick]);

  // 滚动停止后重量一次：折叠/展开卡片、图片加载完成都会让上面的高度变化，
  // 而轮次签名没变、缓存不会自动失效。趁用户没在滚（也没有布局竞争）时补一次。
  useEffect(() => {
    return () => {
      if (scrollSettle.current !== null) window.clearTimeout(scrollSettle.current);
      // 卸载时把触摸兜底计时器一起收掉，别让它在已卸载的组件上 setState。
      if (pressTimer.current !== null) {
        window.clearTimeout(pressTimer.current);
        pressTimer.current = null;
      }
      // 「回到底部」按钮那层隐形的垫子同理：组件没了就别再 setState。
      if (fabTimer.current !== null) {
        window.clearTimeout(fabTimer.current);
        fabTimer.current = null;
      }
    };
  }, []);

  /**
   * 滚动停下来之后要做的收尾：重量几何、同步轮次刻度、刷新锚点。
   *
   * 它由 `scrollend` 触发；浏览器没有 `scrollend` 时退回 150ms 定时器（见 `onScroll`）。
   */
  const settleScroll = useCallback(() => {
    if (scrollSettle.current !== null) {
      window.clearTimeout(scrollSettle.current);
      scrollSettle.current = null;
    }
    measureTurns(true);
    syncActiveTurn();
    // 停手后刷新锚点：下一次「收起过程」要靠它把视线钉住。
    if (!follow.following) captureAnchor();
  }, [measureTurns, syncActiveTurn, follow]);

  /**
   * 一次 scroll 事件 = 一次位置变化，按它结算跟随意图。
   *
   * 归因在 `ScrollFollow.read` 里：只有「相对上一次确认的位置真的动了」才算是读者
   * 移动。内容变短被浏览器 clamp、输入框聚焦挪动、原生 scroll anchoring 补偿……
   * 这些朝上的位移都不会把跟随关掉（详见 `lib/scrollFollow`）。
   */
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const { metrics, movedByReader } = follow.read(el);
    // 有 `scrollend` 就交给它收尾（它比定时器准：惯性滚动期间 150ms 可能不够，
    // 中途"补"一次会把还没停的滚动当成停手）。没有才退回定时器。
    if (!supportsScrollEnd()) {
      if (scrollSettle.current !== null) window.clearTimeout(scrollSettle.current);
      scrollSettle.current = window.setTimeout(settleScroll, 150);
    }
    // 按住屏幕期间不结算：手指没动，跟随也不该在这里被改写（见 `press`）。
    if (press.current === null) follow.sample(metrics, movedByReader);
    // 这两个 setState 在值没变时会被 React 自己挡掉（`Object.is` 相同即跳过重渲染），
    // 不必再手写一层比较。真正会变的是 `syncActiveTurn` 里的 `activeTurn`——它一变
    // `MessageList` 就重渲染，所以行树才要单独 memo 成 `TurnRows`（见那里的注释）。
    setAtBottom(follow.following);
    if (follow.following) setUnseen(false);
    if (rafPending.current === null) {
      rafPending.current = window.requestAnimationFrame(() => {
        rafPending.current = null;
        syncActiveTurn();
      });
    }
  };

  /** 按下：只记住「按下前在不在跟随」与按下时的位置，真正改意图要等松手。 */
  const onPointerDown = (e: ReactPointerEvent) => {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    press.current = {
      following: follow.following,
      moved: false,
      y: e.clientY,
      top: e.currentTarget.scrollTop,
      touch: e.pointerType === "touch",
    };
    // 触屏手势的兜底：`touchend` 万一没来（WebView 吞事件 / 手势被系统接管），
    // `press` 挂着就等于跟随永久暂停。
    //
    // **到点只能「放弃跟随」，不能走 endPress 的恢复分支**：endPress 在「没动过 +
    // 按之前是跟随」时会 resume + pin，而 10 秒时手指多半还按在屏幕上（长按选文本、
    // 按住读一段）。把它 pin 回底部正是这次要根除的「每帧被拽回」，只是延后到 10 秒。
    // 真正的松手仍由 touchend 结算。
    if (press.current.touch) {
      pressTimer.current = window.setTimeout(() => {
        pressTimer.current = null;
        if (!press.current) return;
        press.current = null;
        follow.release();
        setAtBottom(false);
      }, 10_000);
    }
  };

  /** 手指/鼠标移动超过 6px 才算「读者在滚」，否则视为一次点击。 */
  const onPointerMove = (e: ReactPointerEvent) => {
    const p = press.current;
    if (!p || p.moved) return;
    if (Math.abs(e.clientY - p.y) > 6) p.moved = true;
  };

  /**
   * 松手：没动过就恢复原来的跟随（并贴回底部），动过就按落点重新判断。
   *
   * 「按住但没滚」恢复跟随是有意的：轻点一下消息（选中、点链接）不该让会话从此不再
   * 跟随最新内容；而按住读的那几秒里内容长高了，松手后回到底部也符合「我在看最新」。
   *
   * 「动过」的判据只有位移（`movedPos`）：触摸滚动全程没有 `pointermove`，
   * `p.moved` 永远是 false，所以滚动了的位置变化必须认。
   *
   * 落点**只有真到底（≤2px）才恢复贴底**，不套 24px 的 `BOTTOM_SLOP`：那个容差是给
   * 「程序化写入后被 clamp」留的余地，用在松手结算上会变成「轻滑十几像素松手就被拽
   * 回底部」，正是这次要根除的手感。不恢复时 `following=false`，右下角出现
   * 「回到底部」；读者自己滚回底部后由 `onScroll` 的归因恢复。
   */
  const endPress = useCallback(() => {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    const p = press.current;
    press.current = null;
    const el = scroller.current;
    if (!p || !el) return;
    const { metrics } = follow.read(el);
    const movedPos = Math.abs(metrics.top - p.top) > 2;
    if (!p.moved && !movedPos && p.following) {
      follow.resume();
      follow.pin(el);
      setAtBottom(true);
      setUnseen(false);
      return;
    }
    /**
     * 读者滚过：按落点结算，**只有真的到底才继续跟随**。
     *
     * 这里不调 `follow.sample`：它按 `nearBottom`（24px 容差）判，轻滑十几像素松手
     * 也会被拽回底部——正是这次要根除的手感。那个容差是给「程序化写入被 clamp」
     * 留的余地，不该用在松手结算上。
     */
    if (Math.abs(metrics.floor - metrics.top) <= 2) {
      follow.resume();
      follow.pin(el);
      setAtBottom(true);
      setUnseen(false);
      return;
    }
    follow.release();
    // 把落点登记成新基准：下一次 scroll 事件从这里往上比，才不会把这次结算前的
    // 位移再算一遍读者移动。
    follow.reset(metrics.top);
    setAtBottom(false);
  }, [follow]);

  /**
   * 松手可能发生在滚动区之外（拖出去再松开），也可能根本收不到 `pointerup`。
   * **必须挂到 window 上兜底**：漏一次，`press` 就永远不为 null，跟随再也回不来。
   *
   * **触屏手势认 `touchend`/`touchcancel`，不认 `pointercancel`**：触摸滚动一开始、
   * 以及长按选择手势，浏览器都会发 `pointercancel` 并且**不再补 `pointerup`**，而
   * `touchend` 才是手指真的离开屏幕的时刻。把 `pointercancel` 当松手的话，手指还在
   * 滑的过程中 `press` 就被清掉，三条贴底守卫同时失效——内容每帧被 `pin` 回底部，
   * 手指滚不动（详见 `press` 的注释）。`touchcancel` 是系统收走手势（来电、边缘手势），
   * 那时也要结算，否则 `press` 挂到超时为止。
   *
   * 鼠标/笔仍按 `pointerup` 结算；`blur` 一律结算（窗口被打断，等不到松手了）。
   */
  useEffect(() => {
    const settle = () => {
      if (press.current !== null) endPress();
    };
    /** 触屏手指离开。`pointerup` 也可能随后再来一条，那时 `press` 已被清空，无害。 */
    const touchEnd = () => {
      if (press.current?.touch) endPress();
    };
    window.addEventListener("pointerup", settle);
    window.addEventListener("touchend", touchEnd);
    window.addEventListener("touchcancel", touchEnd);
    window.addEventListener("blur", settle);
    return () => {
      window.removeEventListener("pointerup", settle);
      window.removeEventListener("touchend", touchEnd);
      window.removeEventListener("touchcancel", touchEnd);
      window.removeEventListener("blur", settle);
    };
  }, [endPress]);

  /**
   * 松手之后把「回到底部」那层隐形的垫子收掉。
   *
   * `click` 在 `pointerup`/`touchend` 之后才派发（顺序固定），所以这里排一个 0ms 的
   * 计时器：同一次事件循环里 `click` 先到（它的 `onClick` 里已经 `releaseFab`），
   * 真到不了时（拖动取消、WebView 吞掉 click）才由这条兜底收掉——**不能让垫子一直
   * 挡着那一格**，否则之后落在那一角的点按全被它吃掉。
   *
   * 放在松手之后而不是按下时起算，是因为按住不放的那几秒里按钮必须一直在：中途卸载
   * 的话抬起时那次 `click` 又落到下面那一行上。
   */
  useEffect(() => {
    const release = () => {
      if (!fabHeld) return;
      if (fabTimer.current !== null) window.clearTimeout(fabTimer.current);
      fabTimer.current = window.setTimeout(releaseFab, 0);
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("touchend", release);
    window.addEventListener("touchcancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("touchend", release);
      window.removeEventListener("touchcancel", release);
    };
  }, [fabHeld]);

  /**
   * **读者开始操作**就放弃跟随，不等 scroll 事件、也不等位移。
   *
   * 与 DSH 的 `READING_INTENTS` 同一思路（`use-chat-viewport.ts` 的 `onIntent`）：
   * 一次滚轮的位移可能小到落在容差里，那时内容仍会被下一帧的跟随推走；键盘翻页
   * 更是压根没有 pointer 事件。判据必须是「手势本身」，不是它的结果。
   *
   * 这里补的是我们原先缺的两种来源（`wheel` 与 `pointerdown` 早就有各自的处理）：
   *
   *   - **`keydown`**：方向键 / PageUp / PageDown / Home / End / 空格。焦点在输入框里
   *     时不算（那是打字，不是阅读），非滚动键也不算。
   *   - **`beforematch`**：浏览器 Ctrl+F 页内查找命中并滚过去。它会改视口却没有任何
   *     用户手势，不接的话跟随会跟它抢位置。
   *
   * **`keydown` 必须挂 `window`、不能挂滚动区**：滚动区是页面里的一个 div、没有
   * `tabIndex`，焦点很少在它上面——挂在它上面的监听基本不会触发（DSH 能挂在容器上，
   * 是因为它的列表在 `[data-conversation-scroll]` 且整页滚动）。挂 `window` 时用
   * 「焦点在输入框里就跳过」把打字场景排除掉，判据与 DSH 的
   * `target.closest('[data-composer-seat]')` 等价。
   *
   * **`touchstart` 没有单独接**：触屏按下一定先有 `pointerdown`，重复注册只会多一条
   * 无用的路径（DSH 那五路里它对我们也是冗余的）。
   */
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const intent = () => {
      follow.release();
      setAtBottom(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(e.key)) return;
      // 焦点在输入框 / 可编辑区里时不干预：那里按方向键是在移动光标。
      const t = e.target as Element | null;
      if (t && t.closest("input, textarea, [contenteditable='true']")) return;
      intent();
    };
    // `beforematch` 只对滚动区自己派发（查找命中会滚那个容器），就近挂。
    window.addEventListener("keydown", onKey);
    el.addEventListener("beforematch", intent);
    return () => {
      window.removeEventListener("keydown", onKey);
      el.removeEventListener("beforematch", intent);
    };
  }, [follow]);

  /**
   * 原生 `scrollend`：滚动**真的**停下来时收尾（含惯性）。
   *
   * 比 150ms 定时器准：长惯性滚动超过 150ms 时，定时器会在滚动还没停时"补"一次，
   * 把还在动的时刻当成停手去刷锚点与轮次刻度。没有这个事件时 `onScroll` 里仍走定时器
   * （见 `supportsScrollEnd`）。
   */
  useEffect(() => {
    if (!supportsScrollEnd()) return;
    const el = scroller.current;
    if (!el) return;
    el.addEventListener("scrollend", settleScroll);
    return () => el.removeEventListener("scrollend", settleScroll);
  }, [settleScroll]);

  /**
   * 滚轮往上滚 = 读者要看历史。立刻解除跟随，不等 scroll 事件（一次滚轮的位移
   * 可能小到落在容差里，那样内容仍会被下一帧的跟随推走）。
   *
   * **判据是「这个元素纵向真的能滚」**，不是「它是不是 `pre` / 代码块」。
   * 代码块与命令块的纵轴是**放行**的（见 `components/common/CodeBlock` 与
   * `styles.css` 的 `.code-scroll`：只关横向、纵轴交还浏览器滚动链），滚轮落在
   * 它们上面时滚动的是**会话本身**——按类名一律当嵌套区跳过的话，跟随意图不会解除，
   * 流式内容立刻把人拽回底部（这正是用户报的「鼠标停在代码块上就滚不动」的另一半）。
   * 反过来，真的能纵向滚的嵌套区（限高的输出块、侧栏滚动区）滚的才是它自己。
   */
  const onWheel = (e: ReactWheelEvent) => {
    const sc = scroller.current;
    const target = e.target as HTMLElement | null;
    if (sc && target && target !== sc) {
      // 最近的、**纵向真能往这个方向滚**的祖先才算嵌套滚动区。
      for (let el: HTMLElement | null = target; el && el !== sc; el = el.parentElement) {
        const room = el.scrollHeight - el.clientHeight;
        if (room <= 1) continue; // 纵向滚不动，滚轮会链到会话，不算嵌套
        const atTop = el.scrollTop <= 0;
        const atBottom = el.scrollTop >= room - 1;
        if (e.deltaY < 0 ? !atTop : !atBottom) return;
        // 这个方向已经到头：继续往上找，真正吃滚轮的可能是更外层。
      }
    }
    if (e.deltaY >= 0) return;
    follow.release();
    setAtBottom(false);
  };

  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    follow.resume();
    setAtBottom(true);
    setUnseen(false);
    /**
     * **不写 smooth**：这条路径要跨过的可能是整段历史（几百条消息），平滑动画要跑好几秒；
     * 而流式输出每帧都在长高，跟随（即时定位）会在动画途中直接改写 `scrollTop`，把动画
     * 打断成一次瞬移——用户看到的是「点了回到底部，滚到一半卡住」。这颗按钮的语义是
     * 「立刻回到最新」，即时定位才是它该有的手感。跳转某一条（`scrollToItem`）仍用 smooth。
     *
     * **先掐掉惯性再写**（`withMomentumStopped`）：触屏上甩一下之后惯性跑在合成器
     * 线程上，这期间写的 `scrollTop` 会被丢弃或被随后几帧覆盖——表现就是「点了没
     * 反应」，或者跳到底又被惯性拖回去、按钮重新冒出来（详见 `lib/scrollFollow`）。
     * 鼠标滚轮没有惯性，这一步对它只是两次样式读写。
     */
    withMomentumStopped(el, () => follow.pin(el));
  };

  const loadEarlier = () => {
    // 展开更早的消息会把视口上方整段变高：先把视线所在的那一行记下来，
    // 展开后由「内容变化」那个 layout effect 按它还原。
    captureAnchor();
    /**
     * 两级「更早」，按顺序都要照顾：
     *
     *  ① **本地还有没显示的行**（`hidden > 0`）：先把窗口放大，这一步不联网。
     *     一份转录的尾部几轮就可能超过 `VISIBLE_STEP`，那时「加载更早」只是
     *     「把已经下载好的多显示几条」。
     *  ② **本地已经到底了，但后端还有更早的页**（`page.more`）：回后端要一页。
     *     分页引入前这里就是死路——按钮消失或点了没反应。
     *
     * 顺序不能反：先要一页再放大窗口的话，新页会被 `VISIBLE_STEP` 的窗口挡在
     * 外面，用户看到的是「点了、转了一下、什么都没出现」。
     */
    if (hidden > 0) {
      // 按轮推进（不是固定 +80）：`windowStart` 只切在轮首，固定步长在长轮里会
      // 算出同一个起点，点击空转。见 `lib/turns.nextOlderLimit`。
      setLimit((n) => nextOlderLimit(items, n, VISIBLE_STEP));
      return;
    }
    if (!page?.more || page.loading) return;
    void loadOlderPage(pageId).then((loaded) => {
      if (loaded <= 0) return;
      // 装进来的整页都要可见：不能只加 `loaded`——如果加载前 `hidden === 0` 是
      // 靠「整页都落在第一轮/最后一轮里」取整出来的，原始切点其实仍大于 0，
      // 换上新页后它可能又落在某一轮中间，把刚拉回来的一截挡在窗口外。
      const total = useAppStore.getState().items[pageId]?.length ?? 0;
      setLimit((n) => Math.max(n + loaded, total));
    });
  };

  if (items.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-soft text-brand">
          <IconSpark size={23} />
        </span>
        <p className="chat-text font-medium text-ink">{empty ?? t("开始新的对话", "Start a new conversation")}</p>
        <p className="max-w-sm chat-secondary leading-relaxed text-muted">
          {t("在下方输入消息。Claude 会在当前工作区里读取文件、执行命令，并把每一步结构化展示出来。", "Type below. Claude reads files, runs commands and renders each step structurally.")}
        </p>
      </div>
    );
  }

  return (
    <ToolCwdContext.Provider value={cwd}>
    <ToolSessionIdContext.Provider value={sessionIdForImages}>
    <div className="relative h-full">
      <div
        ref={scroller}
        data-testid="message-scroller"
        // `overflow-x-hidden` **不能省**：只写 `overflow-y-auto` 时，按 CSS 规则另一轴的
        // `visible` 会被算成 `auto`——消息区其实一直是横向滚动容器。一条不含断点的长
        // 文件名 / 长路径（工具的 file_path、用户贴的路径）就能把它推出去，手机上表现为
        // 「整屏内容左右滑动、两边都被裁掉」（截图复现过）。
        // 内容本身仍然要能显示：正文走 `[overflow-wrap:anywhere]` 折行，代码块与表格
        // 各自是内部横向滚动容器（见 `common/Markdown`），所以这里裁掉的是真正的
        // 溢出，不是内容。
        // `dsh-chat-scroll` 关掉浏览器的 scroll anchoring：它会在内容变化时偷偷改
        // `scrollTop`，和我们的贴底跟随抢同一个值（见 `styles.css` 那条注释）。
        className={`dsh-scroll dsh-chat-scroll h-full overflow-x-hidden overflow-y-auto ${turns.length >= 2 ? "dsh-scroll-none-md" : ""}`}
        onScroll={onScroll}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
      >
        <div
          ref={content}
          // 上下内边距分开写：下方贴着输入区，`py-8` 的 32px 加上末尾的 spacer
          // 会叠出一大片空白（底部跟随之后那片空白更显眼）。
          // `min-w-0`：父级是块级，本来不会撑宽，但这里显式拦住「子元素按 min-content
          // 撑开」这条路，与上面那条 overflow-x-hidden 一起构成围栏。
          className={`mx-auto w-full min-w-0 max-w-[820px] px-4 pb-2 pt-6 md:px-6 md:pb-3 md:pt-8 ${turns.length >= 2 ? "md:pr-10" : ""}`}
        >
          {/*
            「加载更早」按钮与消息行之间那 20px 间距原来由**同一个** `space-y-5` 容器提供
            （容器里放的是按钮和每一轮的 Fragment）。行树抽成 `TurnRows` 之后它自己是一个
            兄弟节点，所以这一层容器要留着：`space-y-5` 只作用于直接子元素，套在按钮自己
            身上是无效的（它只有一个子元素）。`TurnRows` 内部还有一层，负责轮与轮之间的
            间距——两层各管一段，缺一层就会有一处贴在一起。
          */}
          <div className={dense ? "" : "space-y-5"}>
            {/* 「加载更多」有两个来源，按 `loadEarlier` 里的顺序判：
                  ① 本地窗口还没放满（`hidden > 0`）——不联网，只是多显示几条；
                  ② 本地到底了但后端还有更早的页（`page.more`）——回后端要一页。
                两者都没有时整块不渲染（不再摆一个点了没反应的按钮）。 */}
            {(hidden > 0 || page?.more) && (
              <div className={`flex justify-center ${dense ? "mt-3" : ""}`}>
                <button
                  type="button"
                  onClick={loadEarlier}
                  disabled={page?.loading === true}
                  className="rounded-full border border-line-strong bg-canvas px-3 py-1 chat-secondary text-muted transition hover:bg-panel-strong hover:text-ink disabled:opacity-60"
                >
                  {page?.loading
                    ? t("加载中", "Loading")
                    : /* 不写条数：这一页到底翻开多少条，用户点了才知道——本地窗口这一边
                         是「再来一批」（`VISIBLE_STEP`），后端那一边是「再来一页」，
                         而转录是按轮切页的，一轮可能是 3 行也可能是 300 行。写死一个
                         数字（原来写 80）在第二级永远是错的。 */
                      t("加载更多", "Load more")}
                </button>
              </div>
            )}
            <TurnRows
              spans={spans}
              shown={shown}
              rows={rows}
              copies={copies}
              hiddenReplies={hiddenReplies}
              dividers={dividers}
              collapsed={collapsed}
              dense={dense}
              latestChanges={latestChanges}
              latestDeliveries={latestDeliveries}
              turnReviewAvailable={changedFiles && tailFinished && gitTurn?.available === true}
              onToggleTurn={toggleTurn}
              onFork={forkFromReply}
            />
          </div>
          {/* 末尾留一小段呼吸：最后一条回答的用量行贴着输入区会很挤，但不必再给 24px。 */}
          <div className="h-1" />
        </div>
      </div>

      {/* 刻度栏只在 md 以上出现：手机上那 20px 是从正文里硬挤出来的，3px 高的
          刻度也不好点，横向滑动还容易误触。手机上保留原生滚动条作为「还能滚」的提示。

          **只画已加载的轮**：刻度条靠 DOM 测量（`turnTops`）画当前位置、靠点击跳转，
          而窗口外的轮在页面上没有元素——画出来会是一批点了没反应的刻度。
          更早的轮通过「加载更早」一页页翻上来，翻上来之后自然会多出对应的刻度。 */}
      {turns.length >= 2 && (
        <div
          data-testid="turn-rail"
          className="pointer-events-none absolute bottom-16 right-1 top-6 hidden w-5 items-center justify-center md:flex"
        >
          <div className="dsh-scroll-none pointer-events-auto flex max-h-full flex-col items-end gap-[3px] overflow-y-auto py-1 pr-0.5">
            {/* 顶部那一小格是「还有更早的内容没加载」的提示：它不可点（点了也没
                东西可跳），只把余量说出来，免得用户以为这段对话只有现在这些。

                **按轮数算，但不冒充精确值**：`page.turns` 是整份轮清单、
                `turns` 是已加载的轮；两者相减就是还没加载的轮数。但「还有更早的」
                也可能只是同一轮的尾巴被窗口挡着（这时差值是 0），所以差值为 0 时
                说「还有更早的内容」而不是「还有 0 轮」——一个 0 会让提示显得荒诞。 */}
            {page?.more && (
              <span
                data-testid="turn-rail-more"
                title={(() => {
                  const notLoaded = (page.turns?.length ?? 0) - turns.length;
                  return notLoaded > 0
                    ? t(`还有 ${notLoaded} 轮没加载`, `${notLoaded} earlier turns not loaded`)
                    : t("还有更早的内容没加载", "Earlier content not loaded");
                })()}
                className="mb-1 h-[3px] w-2.5 shrink-0 rounded-full bg-line-strong"
              />
            )}
            {turns.map((turn, index) => (
              <button
                key={turn.id}
                type="button"
                onClick={() => jumpToTurn(turn)}
                aria-label={t(`跳到第 ${index + 1} 轮：${turn.label}`, `Jump to turn ${index + 1}: ${turn.label}`)}
                aria-current={index === activeTurn ? "true" : undefined}
                title={turn.label}
                className={`h-[3px] shrink-0 rounded-full transition-all ${
                  index === activeTurn ? "w-[18px] bg-brand" : "w-2.5 bg-faint hover:w-4 hover:bg-muted"
                }`}
              />
            ))}
          </div>
        </div>
      )}

      {(!atBottom || fabHeld) && (
        <button
          type="button"
          /**
           * **触屏在 `pointerdown` 就跳，不等 `click`**：惯性滚动过程中浏览器把第一次
           * 点按当成「刹车」先吃掉（先停下惯性，这一次不派发 `click`），只挂 `onClick`
           * 时用户看到的是「点一下没反应、得再点一下」。而这一颗按钮的语义就是「立刻
           * 回到最新」——手指落下的那一刻就该生效。
           *
           * 鼠标/笔与键盘（Enter / 空格激活出来的 `click`）仍走 `onClick`：鼠标没有这个
           * 问题，而且按下即跳会让「按住拖走取消」这种操作失去意义。
           *
           * 触屏这一路**不会**和 `onClick` 重复执行，但**按钮不能在按下当场卸载**：
           * 手指还在屏幕上，抬起时那次 `click` 会按指尖位置重新做命中判定，落到按钮
           * 下面那一条（往上翻着读历史时那一格常是过程行）——`TurnCollapse` /
           * `Collapsible` 的 `onClick` 就此被触发，「点了回到底部，思维链却自己展开了」
           * （手机上必现）。原先这里写着「按下时目标被移除后浏览器不派发 click」，
           * 那只是部分引擎的行为，WebView 不保证。
           *
           * 所以按过之后按钮**原样留到这次点击结束**（`fabHeld`）：只把它变透明、
           * 出无障碍树与 Tab 序列，**但仍然可命中**——`pointer-events-none` 会让那次
           * `click` 直接落到下面那一条上，正是要修的东西，不能加。`click` 一到就收回；
           * 按住期间它一直在，松手之后才由那个 0ms 兜底收掉（见 `holdFab` 的注释）。
           */
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
            // 与 `toBottom` 的 `setAtBottom(true)` 落在同一批更新里：一个说「到底了」，
            // 一个说「先别卸载」。
            holdFab();
            toBottom();
          }}
          onClick={() => {
            toBottom();
            releaseFab();
          }}
          aria-label={unseen ? t("有新内容，回到底部", "New messages — jump to bottom") : t("回到底部", "Scroll to bottom")}
          title={t("回到底部", "Scroll to bottom")}
          // 只在「本来就是它该消失的那一态」里隐形：留着它的唯一理由就是接住这次
          // 点击。万一这段时间里读者又翻上去了（`atBottom` 重新变 false），按钮
          // 就该照常露出来——按住不放时它透明着不动，看起来像点了没反应。
          aria-hidden={(fabHeld && atBottom) || undefined}
          tabIndex={fabHeld && atBottom ? -1 : undefined}
          // 不用 `backdrop-blur`：它下面的内容正在滚，模糊得每帧重算一遍，而且覆盖的
          // 是一整块滚动区域——这是滚动手感变钝的典型来源。底色本来就接近不透明，
          // 视觉上没有可感知的差别。
          className={`absolute bottom-4 right-4 flex h-9 w-9 items-center justify-center rounded-full border border-line-strong bg-canvas/95 text-ink shadow-soft transition hover:bg-panel-strong ${
            fabHeld && atBottom ? "opacity-0" : ""
          }`}
        >
          <IconChevronDown size={16} />
          {unseen && <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-brand" />}
        </button>
      )}
    </div>
    </ToolSessionIdContext.Provider>
    </ToolCwdContext.Provider>
  );
}
