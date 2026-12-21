// 右侧栏的「一个文件一个标签」面板。
//
// 为什么单独一颗文件标签（对齐 DSH 的 `file:` viewer）：以前从对话里点文件路径 /
// 图片灯箱的「在右侧栏打开」，落点是**文件树的预览态**——树被临时换成一张预览，
// 点第二个文件就把第一个顶掉，翻不回去；而且打开之前得先有「文件」标签。
// 现在路径点开直接开一个文件标签：标题是文件名、图标按扩展名给，
// 两次点开两个文件就并排留在标签条上。
//
// 与文件树里那份预览共用 `FilePreview`（图片缩放、PDF、Office、Markdown 渲染、
// 源码行号、二进制占位都在里面），这里只负责「按路径把内容读回来」。
//
// **两种路径**（`host` 标志）：
//   - 工作区内 → 相对路径，走 `/api/fs/file`、`/api/fs/blob`、`/api/fs/raw`、`/api/fs/office`；
//   - 工作区外 → **绝对路径**，走 `/api/fs/host-*` 那一组（不做工作区围栏，边界靠
//     `s.authed`）。为什么不再交给飞牛宿主：思维链里读写的常常是 `/tmp` 下的临时
//     产物，而飞牛文件管理器只认存储卷、打不开系统盘上的路径——在 NAS 上那条路
//     等于「点了没反应」。
import { useCallback, useState } from "react";
import { useT } from "../../lib/i18n";
import { FilePreview } from "./FilePreview";
import { useFileSource } from "./preview/useFileSource";

export function FileTabPanel({
  cwd,
  path,
  host = false,
  active,
}: {
  /** 工作区根目录（绝对路径）。 */
  cwd: string;
  /**
   * 工作区内是相对路径（`/api/fs/file` 的 `cleanRel` 只认相对写法）；
   * `host` 为真时是**工作区外的绝对路径**。
   */
  path: string;
  /** 这条标签指向的是工作区外的文件（绝对路径，走 host-* 那一组接口）。 */
  host?: boolean | undefined;
  /** 这一栏此刻是否真的看得见（不可见时不必重读）。 */
  active: boolean;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const onEditingChange = useCallback((next: boolean) => setEditing(next), []);
  const source = useFileSource({ cwd, path, active, paused: editing, host });

  if (!path) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("没有可预览的文件", "Nothing to preview")}</p>;
  }

  return (
    // 安全区留白挂在**这一层**，与 FilesPanel / GitPanel 的根节点同一条规则：
    // 面板底边就是屏幕底边时，PDF / Office 的 iframe 与源码最后一行会被 iPhone 的
    // Home Indicator 压住。`FilePreview` 内部不垫（它还挂在 FilesPanel 里，那边已经垫过）。
    // 值走 `--ccweb-safe-bottom`：平板以上由 `RightSidebar` 清零，别在这里读 `env()`。
    // 用 block + padding 而不是 flex：`FilePreview` 自己就是一条 `h-full` 的列，
    // 只有它一个子项时 flex 的 shrink 只会在高度算错时把整数内容压掉，
    // 而 block 容器的 `h-full` 子项直接等于「父高 − padding」，没有这层风险。
    <div className="h-full min-h-0 pb-[calc(var(--ccweb-safe-bottom)+8px)]">
      <FilePreview
        // 换文件时重置缩放等本地状态。
        key={`${host ? "host" : "ws"}:${path}`}
        cwd={cwd}
        path={path}
        host={host}
        file={source.file}
        loading={source.loading}
        error={source.error}
        stale={source.stale}
        onReload={source.reload}
        onSaved={source.commit}
        onEditingChange={onEditingChange}
        // 文件标签没有文件树可返回：不传 onBack，那颗箭头就不出现。
      />
    </div>
  );
}
