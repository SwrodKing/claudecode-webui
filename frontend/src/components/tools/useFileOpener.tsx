// 「点开这个文件」的落点 + 工作区外图片的就地弹窗。
//
// 为什么抽成 hook：**同一个动作有两个入口**——工具卡片标题行里的路径（`ToolFileRow`）
// 与轮末交付卡的按钮（`DeliveredFilesCard`）。分支（工作区内 → 右侧栏预览 /
// 工作区外的图片 → 取字节就地弹窗 / 工作区外的其它 → 右侧栏的 host 文件标签）
// 各写一遍必然漂移，而漂移的后果是「同一份文件在工具卡片里点得开、在交付卡里点了
// 没反应」。
//
// 两个动作要分开：`activate` 按类型分流（图片先弹灯箱），`openInSidebar` 强制落成
// 右侧栏文件标签。交付卡上那颗按钮写着「在右侧栏预览」，就不能点出一张灯箱。
//
// 口径与 `lib/filePath` 配套：
//   - **工作区内**走右侧栏文件标签的预览。`/api/fs/file` 的围栏只认工作区内**相对**
//     路径（后端 `cleanRel` 拒绝绝对路径），所以交出去的一定是折好的相对写法。
//     主对话区给的那一版 `openFile` 会顺手打开侧栏；子代理面板等场景退回只登记请求
//     （侧栏收着的时候光登记是看不见的）。
//   - **工作区外的图片**：字节走 `/api/fs/host-file`（全项目唯一一条不受工作区围栏
//     约束的图片/PDF 读取接口），就地弹窗。不交给飞牛宿主——思维链里那些
//     `/tmp/…/1.png` 本来就是临时路径，宿主那边要么看不到、要么打开是另一台设备上的
//     应用；而端口访问时页面根本不在宿主里。
//   - **工作区外的其它文件**：**也在右侧栏预览**（`host` 文件标签，走 `/api/fs/host-*`）。
//     以前是交给飞牛宿主（`openFnosFile`）按扩展名挑应用，但飞牛文件管理器只认存储卷、
//     打不开系统盘上的路径——思维链里那些 `/tmp/…` 的产物在 NAS 上等于「点了没反应」。
import { useContext, useRef, useState, type ReactNode } from "react";
import { absolutePath, relativeToWorkspace, withinWorkspace } from "../../lib/filePath";
import { rawFileUrl } from "../../lib/runtime";
import { extensionOf } from "../../lib/workspace";
import { useT } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";
import { ImageLightbox } from "../chat/ImageLightbox";
import { ToolOpenFileContext } from "./ToolFileRow";

/** 图片扩展名（只用来判断「点开要不要就地放图」）。 */
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"]);

/**
 * 能经 `/api/fs/host-file` 取回字节的图片扩展名。
 *
 * 后端 host-file **已不再按类型拒收**（对齐 dsh：任意文件都能读成附件）；这里仍只
 * 认图片扩展名，是因为**灯箱预览只有图片有意义**——文本/压缩包交给宿主按扩展名打开。
 */
const HOST_IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/** 文件名（含扩展名）；没有斜杠时原样返回。 */
function nameOf(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** 路径是不是图片。 */
export function isImagePath(path: string): boolean {
  return IMAGE_EXT.has(extensionOf(nameOf(path)));
}

/** 路径是不是「能经 host-file 取字节」的图片。 */
export function isHostImagePath(path: string): boolean {
  return HOST_IMAGE_EXT.has(extensionOf(nameOf(path)));
}

/** 工作区外图片的字节 → data URL。 */
async function loadOutsideImage(
  path: string,
  read: (path: string) => Promise<{ media_type: string; data: string }>,
): Promise<string> {
  const file = await read(path);
  return `data:${file.media_type};base64,${file.data}`;
}

export interface FileOpener {
  /** 有没有可用的落点。没有工作区基准（`base === ""`）或路径为空时什么都打不开。 */
  clickable: boolean;
  /** 执行「点开」：按上面三条落点分流。 */
  activate: () => void;
  /**
   * 就地弹窗的灯箱（只有工作区外的图片会用到）。调用方把它渲染在自己的子树里即可，
   * 不需要时是 `null`。
   */
  lightbox: ReactNode;
  /**
   * 强制落成右侧栏文件标签（工作区内 → 相对路径；工作区外 → 绝对路径 + `host`）。
   *
   * `activate` 会按类型分流（图片先弹灯箱），而交付卡上那颗按钮的字面意思就是
   * 「在右侧栏预览」——文案与落点必须一致。解析不出目标时是 `null`（按钮不摆）。
   */
  openInSidebar: (() => void) | null;
}

/**
 * @param path - 要打开的文件路径（模型通常给绝对路径）。
 * @param base - 工作区根目录；空串表示不知道，此时 `clickable` 为 false。
 * @param imageSrc - 工具结果里带出来的图片字节（data URL）。有它时点开就弹这张图，
 *   而不是去右侧栏读磁盘——Read 读进来的是字节，磁盘上那份随时可能已经变了。
 */
export function useFileOpener(path: string, base: string, imageSrc?: string | undefined): FileOpener {
  const t = useT();
  const openFile = useContext(ToolOpenFileContext);
  const requestOpenFile = useSidebarStore((s) => s.requestOpenFile);
  const readHostFile = useAppStore((s) => s.readHostFile);
  const showToast = useAppStore((s) => s.showToast);
  const [preview, setPreview] = useState(false);
  // 工作区外的图片按需取字节：拿到的 data URL 连路径一起缓存住，关掉灯箱再点一次
  // 不必重下一遍；路径变了那一份就作废（卡片可能被复用）。
  const [fetched, setFetched] = useState<{ path: string; src: string } | null>(null);
  const fetching = useRef(false);

  const inside = withinWorkspace(path, base);
  const outsideImage = !inside && imageSrc === undefined && isHostImagePath(path);
  // 点开时能直接给 <img> 的地址：工具结果里的字节优先，其次磁盘上那份（工作区内走
  // /api/fs/raw），工作区外只有点了才去取（`fetched`）。
  let imageUrl: string | null = imageSrc ?? null;
  if (imageUrl === null && inside && isImagePath(path)) {
    imageUrl = rawFileUrl(base, relativeToWorkspace(path, base));
  }
  if (imageUrl === null && outsideImage && fetched?.path === path) {
    imageUrl = fetched.src;
  }

  /**
   * 落成右侧栏的文件标签（**不弹灯箱**）。
   *
   * `activate` 里那两条非图片分支就是它：工作区内交相对写法（`/api/fs/file` 的
   * 围栏只认相对路径），工作区外交绝对路径 + `host`（走 `/api/fs/host-*`，
   * 不做工作区围栏）。解析不出目标时返回 `null`。
   *
   * 单独拆出来是因为交付卡上另有一颗「在右侧栏预览」按钮：它的字面承诺就是落到
   * 右侧栏，而 `activate` 对图片会先弹灯箱。两处若各写一份落点代码，迟早会出现
   * 「按钮说预览、打开的却是别的东西」。
   */
  const openInSidebar = ((): (() => void) | null => {
    if (inside) {
      const rel = relativeToWorkspace(path, base);
      if (rel === "" || rel === "." || rel.startsWith("/")) return null;
      return () => {
        if (openFile) openFile(rel);
        else requestOpenFile(rel);
      };
    }
    const abs = absolutePath(path, base);
    if (!abs) return null;
    return () => {
      if (openFile) openFile(abs, { host: true });
      else requestOpenFile(abs, { host: true });
    };
  })();

  const activate = () => {
    if (imageUrl !== null) {
      setPreview(true);
      return;
    }
    if (inside || !outsideImage) {
      // 工作区内的普通文件与工作区外的非图片：都落成右侧栏的文件标签
      // （工作区外那档以前交给飞牛宿主，但飞牛文件管理器只认存储卷、打不开
      // 系统盘上的路径——思维链里那些 `/tmp/…` 的产物在 NAS 上等于「点了没反应」；
      // 后端那组接口的白名单 / 沙箱 / 截断与工作区内那组完全同一份，差别只有
      // 「收绝对路径、不做工作区围栏」，边界靠 `s.authed`）。
      openInSidebar?.();
      return;
    }
    // 工作区外的图片：按需取字节就地弹窗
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
  };

  const lightbox =
    preview && imageUrl !== null ? (
      <ImageLightbox
        src={imageUrl}
        alt={path}
        {...(inside && imageSrc === undefined
          ? {
              rel: relativeToWorkspace(path, base),
              onOpenSidebar: () => {
                openInSidebar?.();
                setPreview(false);
              },
            }
          : !inside
            ? {
                // 工作区外的图也能落成 host 文件标签（以前只有弹窗这一条路）。
                onOpenSidebar: () => {
                  openInSidebar?.();
                  setPreview(false);
                },
              }
            : {})}
        onClose={() => setPreview(false)}
      />
    ) : null;

  // 没有工作区基准时：工作区内的相对路径无从解析，但**绝对路径**仍然能开
  // （host 那组接口不依赖 cwd）。所以这里不因为 `base` 为空就整条不可点。
  return {
    clickable: path !== "" && (base !== "" || path.trim().startsWith("/")),
    activate,
    lightbox,
    openInSidebar,
  };
}
