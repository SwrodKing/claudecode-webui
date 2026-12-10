// 「设置式」几何：设置抽屉用 `SettingsSurface` 的外壳，功能区整页视图（模型 / 插件 /
// MCP / 技能中心）复用同一套内边距，改一处两边一起变——不要再各写一份
// `Dialog ... panelClassName="h-[100dvh] ..."` 或一列手写的 `px-4 pt-4 md:px-8`。

import type { ReactNode } from "react";
import { Dialog } from "../../common/Dialog";

/** 可整页滚动的页内容（通用 / 目录 / 代理 / 部署 / 访问 / 关于 / 功能区里的插件页）。 */
export const SETTINGS_PANE_SCROLL =
  "dsh-scroll h-full overflow-y-auto px-4 pb-[calc(env(safe-area-inset-bottom,0px)+20px)] pt-4 md:px-8 md:pb-8 md:pt-6";

/** 自己管滚动的页内容（功能区里的模型 / 技能 / MCP 页：页内有固定头部或分栏）。
 *
 * **右内边距不在这里给**。这三页的滚动容器是页面自己那一层，它在这个 div 里面：
 * 这里写 `px-4 md:px-8` 的话，滚动容器左右各被让进 16/32px，滚动条就停在离面板
 * 右沿还有一段空白的位置（左 16px、右 16px + 滚动条，看得出不对称）。右侧的内边距
 * 归滚动容器自己（`pr-4 md:pr-6`），滚动条于是压在最右沿、留白全在它左边。
 * 桌面为什么是 `pr-6`：`::-webkit-scrollbar` 宽 8px 且**占位**，24 + 8 = 32 =
 * `md:pl-8`，正文左右才真的对齐；移动端是 overlay 滚动条（压在内容上），16px 直接
 * 对应 `pl-4`。 */
export const SETTINGS_PANE_FLEX = "flex h-full min-h-0 flex-col pl-4 pt-4 md:pl-8 md:pt-6";

/** 桌面端与灯箱一致的尺寸（82vh / 900px），移动端铺满视口。 */
const SETTINGS_PANEL = "h-[100dvh] max-h-[100dvh] rounded-none md:h-[82vh] md:max-h-[84vh] md:rounded-2xl md:max-w-[900px]";

export function SettingsSurface({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={title}
      title={title}
      size="xl"
      bare
      fullScreen
      panelClassName={SETTINGS_PANEL}
    >
      {children}
    </Dialog>
  );
}

/** 一页内容：没打开过的页不挂载；切走只 hidden，滚动位置与表单状态都留着。
 *
 * **不再包 `Suspense`**：设置抽屉的七页现在是静态 import（见 `SettingsDrawer`），
 * 没有要等的东西；留着一层 `fallback={null}` 只会在某些边界上把内容区整块抹掉一帧。
 * 功能区那几页（模型 / 插件 / MCP / 技能）自己有 `Suspense`，与这里无关。 */
export function SettingsPane({
  active,
  mount,
  flex = false,
  children,
}: {
  active: boolean;
  mount: boolean;
  flex?: boolean;
  children: ReactNode;
}) {
  if (!mount) return null;
  return <div className={active ? (flex ? SETTINGS_PANE_FLEX : SETTINGS_PANE_SCROLL) : "hidden"}>{children}</div>;
}
