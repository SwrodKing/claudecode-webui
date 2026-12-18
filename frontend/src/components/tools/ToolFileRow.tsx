// 工具卡片标题行里的「文件路径」：一行里同时给出相对路径、文件体积与增删行数，
// 并且**整条路径可以点开**（对齐 DSH 的 file-mutation / read row）。
//
// 为什么值得单独一个组件：Read / Edit / Write / MultiEdit / NotebookEdit 五个工具的
// 标题行长得一模一样，而「显示成什么、能不能点、点了去哪」这套判断有分支
// （工作区内 / 工作区外 / 图片 / 文件已不存在），分散在五张卡片里必然漂移。
//
// 口径（与 `lib/filePath` 配套）：
//   - **显示**一律折成工作区相对路径，工作区外原样显示绝对路径（那是「它不在这里」
//     的唯一提示）；
//   - **点开**分三条：工作区内的普通文件 → 右侧栏文件标签的预览；图片 → 就地弹窗
//     放大（与用户气泡里的图片同一条路，工作区外的图也一样：字节走
//     `/api/fs/host-file`）；工作区外的非图片 → **同样在右侧栏预览**（host 文件标签，
//     走 `/api/fs/host-*`）。三条落点本身在 `useFileOpener` 里
//     ——轮末的交付卡用的是同一份；
//     为什么不交给飞牛宿主：它只认存储卷、打不开系统盘上的路径（思维链里的 `/tmp`
//     产物在 NAS 上等于「点了没反应」）；
//   - **最新一轮已结束且后端基线可用时**，改文件工具（Edit / Write / MultiEdit /
//     NotebookEdit）的路径走 `ToolReviewContext` → 右侧栏「本轮改动」的轮初 ↔
//     轮末 diff；**进行中的轮 / 历史轮 / 后端没有基线时**走 `ToolEditDiffContext`
//     → 右侧栏「编辑改动」标签（就是展开卡片里那次调用自己的补丁，按 toolUseId
//     从 store 取，随实时结果更新）。再兜底才打开当前文件。外层的单次补丁展开
//     （`EditBody` 等）原样保留——整轮净 diff 与单次补丁粒度不同，不互相顶替；
//   - 虚线底边（`border-b border-dashed`）是「这里可以点」的视觉语言，与正文里的
//     链接一致；**只画在路径这几个字下面**，不能画到整行上——整行里还有展开/收起，
//     底边一横到那边就会让人以为点哪里都是开文件。
//
// 体积走 `/api/fs/stat`（只 stat，不读内容）：文件卡片在长对话里一次能出几十张，
// 为了一个「1 KB」去 `/api/fs/file` 读整份文件是本末倒置。拿不到就**不显示**，
// 不拿 0 或「—」占位——那些看起来像「文件是空的」。
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { apiFetch } from "../../lib/runtime";
import { relativeToWorkspace, withinWorkspace } from "../../lib/filePath";
import { countText, type DiffResult } from "../../lib/diff";
import { formatBytes } from "../../lib/workspace";
import { useT } from "../../lib/i18n";
import { useFileOpener } from "./useFileOpener";

/**
 * 当前消息流的会话工作区根目录。
 *
 * 由 `MessageList` 提供（它本来就按 activeId 读 store），卡片从 context 取：工具卡片
 * 是深层组件，逐层传 cwd 会把 `MessageRow` 的 memo 化搅成「每条消息都多一个 prop」。
 */
export const ToolCwdContext = createContext<string>("");

/** 读当前工作区；没有 provider 时是空串（此时路径只显示、不给点击）。 */
export function useToolCwd(): string {
  return useContext(ToolCwdContext);
}

/**
 * 当前消息流属于哪条对话。
 *
 * 工具卡片里的图片有两种形态：实时流里是内联 base64，转录回放时后端把字节外置、
 * 只留一个 sha256 引用（见 backend `history/images.go`），那时拼地址要会话 id。
 *
 * 走 context 而不是逐层传 prop：`ToolCardHost` 的卡片是 memo 化的，多一个会变的
 * prop 会让整批卡片跟着重渲染。默认空串——外置图片在这种情况下不渲染（宁可少画
 * 一张，也不要拼出一个必然 404 的地址）。
 */
export const ToolSessionIdContext = createContext<string>("");

/** 读当前对话 id；没有 provider 时是空串。 */
export function useToolSessionId(): string {
  return useContext(ToolSessionIdContext);
}

/**
 * 「点改文件工具的路径 → 打开右侧栏本轮改动 diff」的路由器。
 *
 * 只有**尾轮已结束且后端基线可用**时，`MessageList` 才在尾轮的过程子树里提供它；
 * 图的是「本轮改动」面板数据只覆盖最近一轮（后端每会话只保留最近一轮的基线 /
 * 内容源），历史轮与进行中的轮没有可安全打开的整轮 diff。
 *
 * 返回 `null` 表示这个路径不在本轮改动摘要里（或此刻还没算出来），调用方退回
 * `ToolEditDiffContext`（本次调用补丁），再兜底才是打开当前文件。只给 `reviewable`
 * 的改文件工具用；Read / 图片等不参与。
 */
export type ToolReviewRouter = (path: string) => (() => void) | null;

export const ToolReviewContext = createContext<ToolReviewRouter | null>(null);

/** 右侧栏「编辑改动」标签要定位的那次调用（`toolUseId` 跨刷新稳定，`itemId` 兜底）。 */
export interface ToolEditDiffTarget {
  toolUseId: string;
  itemId: string;
  path: string;
}

/**
 * 打开某次改文件调用的单次补丁（右侧栏「编辑改动」标签）。
 *
 * 与 `ToolReviewContext` 的分工：本轮改动 review 只有尾轮结束后才有后端数据；
 * 单次补丁在**任意轮次**（进行中 / 历史轮）都能看，数据就是展开卡片里的那份
 * `toolDiffSections`。由 `ChatPane` 提供「先登记请求、再打开侧栏」的版本。
 */
export type ToolEditDiffOpener = (sessionId: string, target: ToolEditDiffTarget) => void;

export const ToolEditDiffContext = createContext<ToolEditDiffOpener | null>(null);

/**
 * 「在右侧栏打开这个文件」的落点。
 *
 * 默认只往 `useSidebarStore` 里登记一条请求；**主对话区要换成 ChatPane 给的那一版**：
 * 侧栏收着的时候光登记请求是看不见的（侧栏没挂载，没人消费那条请求），
 * 用户点了一个看起来能点的路径却什么都没发生。ChatPane 那版会顺手把侧栏打开。
 *
 * 第二个参数 `host` 为真表示这是**工作区外的绝对路径**（走 `/api/fs/host-*`）：
 * 飞牛文件管理器只认存储卷、打不开系统盘上的路径，所以工作区外的文件也在右侧栏
 * 预览，只是接口换一组。
 */
export const ToolOpenFileContext = createContext<((path: string, opts?: { host?: boolean }) => void) | null>(null);

/** `/api/fs/stat` 的响应（只这份组件用，不进 transport/types）。 */
interface FsStat {
  path: string;
  dir: boolean;
  size: number;
  mtime: number;
}

/**
 * 已经问到的体积：按 `cwd + path` 记。
 *
 * 卡片在滚动、展开、流式重渲染时会反复挂载，同一个文件的体积不该反复问后端；
 * 值是 `null` 表示「问过了，没有」（文件不存在 / 越界 / 网络失败），同样要缓存，
 * 否则一次失败会随着每次滚动重试一遍。
 */
const statCache = new Map<string, number | null>();
const statPending = new Map<string, Promise<number | null>>();

function statKey(cwd: string, path: string): string {
  return `${cwd}\u0000${path}`;
}

/**
 * 问一次体积；同一个键并发只发一个请求。
 *
 * `settled` 决定「没问到」要不要落进缓存（见 `statCache` 的注释）：工具还没跑完时
 * 文件可能还没被创建（`Write` 尤其如此），那条 404 只是「此刻还没有」。
 */
function fetchSize(cwd: string, path: string, settled: boolean): Promise<number | null> {
  const key = statKey(cwd, path);
  const hit = statCache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const running = statPending.get(key);
  if (running) return running;
  const query = new URLSearchParams({ cwd, path });
  const task = apiFetch<FsStat>(`/api/fs/stat?${query.toString()}`)
    .then((body) => (typeof body.size === "number" && body.size >= 0 ? body.size : null))
    .catch(() => null)
    .then((size) => {
      // 只有「确实拿到了」才落缓存；没拿到且工具还没跑完，留待下次重问。
      if (size !== null || settled) statCache.set(key, size);
      statPending.delete(key);
      return size;
    });
  statPending.set(key, task);
  return task;
}

/** 仅测试用：清掉体积缓存（模块级缓存会跨用例串）。 */
export function resetFileStatCache(): void {
  statCache.clear();
  statPending.clear();
}

export interface ToolFileRowProps {
  /** 工具入参里的路径（模型通常给绝对路径）。 */
  path: string;
  /** 覆盖 context 里的工作区（子代理面板等自行指定基准时用）。 */
  cwd?: string | undefined;
  /** 标题行右侧的增删行数（Edit / Write 有，Read 没有）。 */
  diff?: DiffResult | null | undefined;
  /**
   * 工具结果里带出来的图片地址（data URL）。
   *
   * 有它时点路径就地弹窗看这张图，而不是去右侧栏读磁盘——Read 读进来的是**字节**，
   * 磁盘上那份随时可能已经变了。
   */
  imageSrc?: string | undefined;
  /**
   * 这是改文件的工具调用，产物可能在本轮改动摘要里（Edit / Write / MultiEdit /
   * NotebookEdit 传 true；Read / 截图 / 审批入参保持 false）。
   *
   * 还要 `diff` 非空才算「这次调用确实有可读补丁」：入参认不出的工具不猜。
   */
  reviewable?: boolean | undefined;
  /**
   * 右侧栏「编辑改动」要定位的那次调用（`item.toolUseId` / `item.id`）。
   *
   * 只在 `reviewable` 为真时用：本轮 review 不可用时点路径会打开这个调用自己的
   * 补丁（与展开卡片同一份 `toolDiffSections`），所以进行中与历史轮也能看。
   */
  diffRef?: { toolUseId: string; itemId: string } | undefined;
  /**
   * 工具**已经跑完**（`doneAt` 回填）。
   *
   * 决定「没问到体积」要不要当成结论缓存下来。工具的卡片是在 `tool_use` 到达时就
   * 挂载的，那时 `Write` 要建的文件还不存在——请求打回去是 404。把这条 404 当
   * 「这个文件没有体积」永久缓存，文件写完之后卡片上永远不会出现体积（一张写卡
   * 却报不出它写了多大，比不显示更让人以为哪坏了）。
   *
   * 所以：**还没跑完时「没有」只是暂时的，不缓存**；跑完之后仍然没有，才是真的没有
   * （被删了 / 越界 / 从来没存在过）。
   */
  settled?: boolean | undefined;
}

/**
 * 标题行的路径。**没有 cwd 时退回纯文本**：拿不到工作区基准，既折不出相对路径，
 * 也不知道该往哪个工作区打开——摆一个点了没反应的链接比不摆更糟。
 */
export function ToolFileRow({
  path,
  cwd,
  diff,
  imageSrc,
  reviewable = false,
  diffRef,
  settled = true,
}: ToolFileRowProps) {
  const t = useT();
  const contextCwd = useToolCwd();
  const sessionId = useToolSessionId();
  const [size, setSize] = useState<number | null>(null);

  const base = (cwd ?? contextCwd) || "";
  const shown = useMemo(() => relativeToWorkspace(path, base), [path, base]);
  const inside = withinWorkspace(path, base);
  // 「点开去哪」的三条落点（工作区内 → 右侧栏 / 工作区外的图片 → 就地弹窗 /
  // 工作区外的其它 → 右侧栏的 host 文件标签）全在 `useFileOpener` 里：交付卡用的是
  // 同一份，两处各写一遍必然漂移成「工具卡片点得开、交付卡点了没反应」。
  const { clickable, activate, lightbox } = useFileOpener(path, base, imageSrc);
  const routeReview = useContext(ToolReviewContext);
  const openEditDiff = useContext(ToolEditDiffContext);
  // 只有「改文件且这次确实带着补丁」才可能命中路由：Read、截图、审批入参的路径
  // 仍打开当前文件。优先级：本轮改动 review（尾轮结束后后端有基线）→ 这次调用自己的
  // 编辑改动（进行中 / 历史轮 / 不在本轮摘要里）→ 打开当前文件。
  const hasDiff = reviewable && diff != null && path !== "";
  const reviewOpen = hasDiff && routeReview !== null ? routeReview(path) : null;
  const editOpen =
    hasDiff && reviewOpen === null && openEditDiff !== null && diffRef !== undefined &&
    (diffRef.toolUseId !== "" || diffRef.itemId !== "") && sessionId !== ""
      ? () => openEditDiff(sessionId, { ...diffRef, path })
      : null;
  const openPath = reviewOpen ?? editOpen ?? activate;
  const canOpen = clickable || reviewOpen !== null || editOpen !== null;

  useEffect(() => {
    if (!base || !path || !inside) return;
    // **必须交相对写法**：`/api/fs/stat` 与其余 /api/fs/* 一样过 `fsapi.cleanRel`，
    // 绝对路径会被判成「超出工作区」（工具入参里给的正是绝对路径）。
    const rel = relativeToWorkspace(path, base);
    if (!rel || rel.startsWith("/") || rel === ".") return;
    const hit = statCache.get(statKey(base, rel));
    if (hit !== undefined) {
      setSize(hit);
      return;
    }
    let alive = true;
    void fetchSize(base, rel, settled).then((n) => {
      if (alive) setSize(n);
    });
    return () => {
      alive = false;
    };
    // `settled` 进依赖：工具跑完（`doneAt` 回填）时重问一次——挂载那一刻文件可能
    // 还没被创建，而那时没有缓存下来的 404（见 `fetchSize`）。
  }, [base, path, inside, settled]);

  const sizeText = formatBytes(size ?? undefined);
  const counts = diff ? countText(diff.added, diff.removed) : "";

  return (
    <span className="flex min-w-0 items-center gap-1.5" data-tool-file>
      {canOpen ? (
        <button
          type="button"
          onClick={(event) => {
            // 标题行本身可能是折叠开关：点路径只开文件 / 本轮改动，不要顺手把卡片收起来。
            event.stopPropagation();
            openPath();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") event.stopPropagation();
          }}
          // 路径**从开头省略、优先保留末尾**（`.path-start-ellipsis`：RTL 容器 +
          // 内层 LTR span，省略号落在开头）。窄屏上 `backend/internal/gateway/` 这样的
          // 前缀是最不重要的部分，真正要看的是文件名；反过来截尾的话一行只剩目录。
          // 它同时是按钮：`truncate` 与 `.path-start-ellipsis` 都写 `overflow: hidden`
          // 与 `text-overflow`，两者条件等价，取后者的方向逻辑。
          className="path-start-ellipsis min-w-0 max-w-[46vw] shrink border-b border-dashed border-line-strong text-left font-mono chat-tertiary text-muted transition hover:border-brand hover:text-brand md:max-w-[380px]"
          // `title` 给完整路径：折成相对之后，工作区前缀就看不见了。
          title={
            reviewOpen
              ? t(`${path}\n查看本轮改动`, `${path}\nView changes in this turn`)
              : editOpen
                ? t(`${path}\n查看本次改动`, `${path}\nView changes from this call`)
                : t(`${path}\n点击打开`, `${path}\nClick to open`)
          }
          aria-label={
            reviewOpen
              ? t(`查看 ${shown} 的本轮改动`, `View changes for ${shown} in this turn`)
              : editOpen
                ? t(`查看 ${shown} 的本次改动`, `View changes for ${shown} from this call`)
                : t(`打开 ${shown}`, `Open ${shown}`)
          }
        >
          <span>{shown}</span>
        </button>
      ) : (
        <span className="path-start-ellipsis min-w-0 shrink font-mono chat-tertiary text-muted" title={path}>
          <span>{shown}</span>
        </span>
      )}
      {sizeText && <span className="shrink-0 chat-caption text-faint">{sizeText}</span>}
      {diff && counts && (
        <span className="shrink-0 chat-caption">
          {diff.added > 0 && <span className="text-ok">+{diff.added}</span>}
          {diff.added > 0 && diff.removed > 0 && " "}
          {diff.removed > 0 && <span className="text-danger">−{diff.removed}</span>}
        </span>
      )}
      {lightbox}
    </span>
  );
}
