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
//     `/api/fs/host-file`，见下面 `loadOutsideImage`——宿主打不开 `/tmp` 里的文件，
//     端口访问时页面甚至根本不在宿主里）；工作区外的非图片 → 飞牛宿主里的文件管理器
//     （宿主外就明说打不开，不假装打开了）；
//   - 虚线底边（`border-b border-dashed`）是「这里可以点」的视觉语言，与正文里的
//     链接一致；**只画在路径这几个字下面**，不能画到整行上——整行里还有展开/收起，
//     底边一横到那边就会让人以为点哪里都是开文件。
//
// 体积走 `/api/fs/stat`（只 stat，不读内容）：文件卡片在长对话里一次能出几十张，
// 为了一个「1 KB」去 `/api/fs/file` 读整份文件是本末倒置。拿不到就**不显示**，
// 不拿 0 或「—」占位——那些看起来像「文件是空的」。
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, rawFileUrl } from "../../lib/runtime";
import { absolutePath, baseName, relativeToWorkspace, withinWorkspace } from "../../lib/filePath";
import { countText, type DiffResult } from "../../lib/diff";
import { extensionOf, formatBytes } from "../../lib/workspace";
import { useT } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";
import { ImageLightbox } from "../chat/ImageLightbox";
import { fnosHostAvailable, openFnosFile } from "../../lib/fnos";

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
 * 「在右侧栏打开这个文件」的落点。
 *
 * 默认只往 `useSidebarStore` 里登记一条请求；**主对话区要换成 ChatPane 给的那一版**：
 * 侧栏收着的时候光登记请求是看不见的（侧栏没挂载，没人消费那条请求），
 * 用户点了一个看起来能点的路径却什么都没发生。ChatPane 那版会顺手把侧栏打开。
 */
export const ToolOpenFileContext = createContext<((path: string) => void) | null>(null);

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

/**
 * 图片扩展名（只用来判断「点开要不要就地放图」）。
 * 真正能不能显示仍由后端按字节复核，判断错了最多是弹窗里报一次错。
 */
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"]);

/** 路径是不是图片。 */
export function isImagePath(path: string): boolean {
  return IMAGE_EXT.has(extensionOf(baseName(path)));
}

/**
 * 能经 `/api/fs/host-file` 取回字节的图片扩展名。
 *
 * 后端 `hostFileTypes` 只放行 png/jpg/jpeg/gif/webp（bmp/ico 在 `IMAGE_EXT` 里是因为
 * `/api/fs/raw` 认它们）。工作区外的 bmp/ico 因此退回宿主那条路——摆一个点了必然
 * 报「文件内容不是图片」的预览入口，比走宿主更糟。
 */
const HOST_IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/** 路径是不是「能经 host-file 取字节」的图片。 */
export function isHostImagePath(path: string): boolean {
  return HOST_IMAGE_EXT.has(extensionOf(baseName(path)));
}

/**
 * 工具入参里的文件路径。
 *
 * 三种键都要认：`file_path`（Read / Edit / Write 的常规写法）、`path`（部分工具与
 * MCP 的写法）、`notebook_path`（NotebookRead / NotebookEdit）。只认第一个的话，
 * 笔记本类工具会显示成一行没有路径的「读取笔记本」。
 */
export function filePathOf(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const obj = input as Record<string, unknown>;
  for (const key of ["file_path", "path", "notebook_path"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

/**
 * 工作区外的图片：问后端要字节，就地弹窗预览。
 *
 * **为什么不交给飞牛宿主**（`openFnosFile`）：思维链里那些 `/tmp/123.png`、
 * `/tmp/claude-xxx/…` 本来就是模型工作时的临时路径，宿主那边要么看不到（沙箱 / 别的
 * 容器）、要么打开是另一台设备上的应用；而端口访问（TCP 通道）时页面根本不在宿主里，
 * 摆一个必然报「当前不在飞牛宿主中」的入口等于把图彻底堵死。图片本来就是「看一眼」
 * 的场景，弹窗是这里唯一说得通的落点——同一张卡片的正文里，缩略图单击也是弹窗。
 *
 * 走 `/api/fs/host-file`：它是全项目唯一一条**不受工作区围栏约束**的图片/PDF 读取
 * 接口（后端按扩展名 + 内容嗅探双重复核、限 8MB），正好是「工作区外的一张图」。
 * **不要为此放宽 `/api/fs/raw` 的围栏**：那条是给工作区文件内嵌预览用的。
 */
async function loadOutsideImage(
  path: string,
  read: (path: string) => Promise<{ media_type: string; data: string }>,
): Promise<string> {
  const file = await read(path);
  return `data:${file.media_type};base64,${file.data}`;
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
export function ToolFileRow({ path, cwd, diff, imageSrc, settled = true }: ToolFileRowProps) {
  const t = useT();
  const contextCwd = useToolCwd();
  const openFile = useContext(ToolOpenFileContext);
  const requestOpenFile = useSidebarStore((s) => s.requestOpenFile);
  const readHostFile = useAppStore((s) => s.readHostFile);
  const showToast = useAppStore((s) => s.showToast);
  const [size, setSize] = useState<number | null>(null);
  const [preview, setPreview] = useState(false);
  // 工作区外的图片按需取字节（见 `loadOutsideImage`）：拿到的 data URL 连路径一起
  // 缓存住，关掉灯箱再点一次不必重下一遍；路径变了那一份就作废（卡片可能被复用）。
  const [fetched, setFetched] = useState<{ path: string; src: string } | null>(null);
  const fetching = useRef(false);

  const base = (cwd ?? contextCwd) || "";
  const shown = useMemo(() => relativeToWorkspace(path, base), [path, base]);
  const inside = withinWorkspace(path, base);
  const clickable = base !== "" && path !== "";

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
  // 点开时能直接给 <img> 的地址：工具结果里的字节优先，其次磁盘上那份（工作区内
  // 走 /api/fs/raw），工作区外只有点了才去取（`fetched`）。
  const outsideImage = !inside && imageSrc === undefined && isHostImagePath(path);
  let imageUrl: string | null = imageSrc ?? null;
  if (imageUrl === null && inside && isImagePath(path)) {
    imageUrl = rawFileUrl(base, relativeToWorkspace(path, base));
  }
  if (imageUrl === null && outsideImage && fetched?.path === path) {
    imageUrl = fetched.src;
  }

  const activate = () => {
    if (imageUrl !== null) {
      setPreview(true);
      return;
    }
    if (!base) return;
    if (inside) {
      // 侧栏的 `/api/fs/file` 只接受**工作区内相对路径**（后端 cleanRel 拒绝绝对路径），
      // 所以这里交出去的一定是折好的相对写法，不是工具入参里那个绝对路径。
      // 主对话区给的那一版会顺手打开侧栏；子代理面板等场景退回只登记请求。
      const rel = relativeToWorkspace(path, base);
      if (openFile) openFile(rel);
      else requestOpenFile(rel);
      return;
    }
    if (outsideImage) {
      // 工作区外的图片：后端取字节，就地弹窗（理由见 `loadOutsideImage`）。
      // 正在取的这一次不再触发第二次请求——连点两下会白下一遍。
      if (fetching.current) return;
      const abs = absolutePath(path, base);
      if (!abs) return;
      fetching.current = true;
      void (async () => {
        try {
          const src = await loadOutsideImage(abs, readHostFile);
          setFetched({ path, src });
          setPreview(true);
        } catch (e) {
          showToast(
            t(
              `图片打不开：${e instanceof Error ? e.message : String(e)}`,
              `Cannot open the image: ${e instanceof Error ? e.message : String(e)}`,
            ),
          );
        } finally {
          fetching.current = false;
        }
      })();
      return;
    }
    // 工作区外的非图片：后端的文件围栏拒绝读它，能做的只有把路径交给飞牛宿主——
    // 与 DSH 的 `openFile`（交宿主按扩展名挑默认应用）是同一条路。
    // `openFnosFile` 自己会在宿主不支持直接打开时退成「在文件夹里显示」，
    // 所以这里不再为 fallback 多弹一次提示。
    void (async () => {
      const abs = absolutePath(path, base);
      if (!abs) return;
      if (!fnosHostAvailable()) {
        showToast(t("该文件在工作区外，当前不在飞牛宿主中，无法打开", "Outside the workspace; open it from fnOS."));
        return;
      }
      const r = await openFnosFile(abs);
      if (!r.ok) {
        showToast(
          r.reason === "bridge"
            ? t("飞牛宿主连接不可用，请稍后重试", "The fnOS host is not responding; retry later")
            : t(`打开失败：${r.reason ?? "未知错误"}`, `Open failed: ${r.reason ?? "unknown error"}`),
        );
      }
    })();
  };

  return (
    <span className="flex min-w-0 items-center gap-1.5" data-tool-file>
      {clickable ? (
        <button
          type="button"
          onClick={(event) => {
            // 标题行本身可能是折叠开关：点路径只开文件，不要顺手把卡片收起来。
            event.stopPropagation();
            activate();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") event.stopPropagation();
          }}
          // 路径**从开头省略、优先保留末尾**（`.path-start-ellipsis`：RTL 容器 +
          // 内层 LTR span，省略号落在开头）。窄屏上 `backend/internal/gateway/` 这样的
          // 前缀是最不重要的部分，真正要看的是文件名；反过来截尾的话一行只剩目录。
          // 它同时是按钮：`truncate` 与 `.path-start-ellipsis` 都写 `overflow: hidden`
          // 与 `text-overflow`，两者条件等价，取后者的方向逻辑。
          className="path-start-ellipsis min-w-0 max-w-[46vw] shrink border-b border-dashed border-line-strong text-left font-mono text-[11px] text-muted transition hover:border-brand hover:text-brand md:max-w-[380px]"
          // `title` 给完整路径：折成相对之后，工作区前缀就看不见了。
          title={t(`${path}\n点击打开`, `${path}\nClick to open`)}
          aria-label={t(`打开 ${shown}`, `Open ${shown}`)}
        >
          <span>{shown}</span>
        </button>
      ) : (
        <span className="path-start-ellipsis min-w-0 shrink font-mono text-[11px] text-muted" title={path}>
          <span>{shown}</span>
        </span>
      )}
      {sizeText && <span className="shrink-0 text-[10.5px] text-faint">{sizeText}</span>}
      {diff && counts && (
        <span className="shrink-0 text-[10.5px]">
          {diff.added > 0 && <span className="text-ok">+{diff.added}</span>}
          {diff.added > 0 && diff.removed > 0 && " "}
          {diff.removed > 0 && <span className="text-danger">−{diff.removed}</span>}
        </span>
      )}
      {preview && imageUrl !== null && (
        <ImageLightbox
          src={imageUrl}
          alt={path}
          {...(inside && imageSrc === undefined
            ? {
                rel: relativeToWorkspace(path, base),
                onOpenSidebar: () => {
                  const rel = relativeToWorkspace(path, base);
                  if (openFile) openFile(rel);
                  else requestOpenFile(rel);
                  setPreview(false);
                },
              }
            : {})}
          onClose={() => setPreview(false)}
        />
      )}
    </span>
  );
}
