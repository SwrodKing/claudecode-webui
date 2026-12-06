// `/` 补全与 `+ → 指令` 共用的行首图标。
//
// 只给本部署固定展示的那几条内置指令配专属图标，其余（含全部技能）落到档位默认图标：
// 技能名来自磁盘、用户随时装删，**不可能为每个名字维护一张图标表**——真去猜语义反而
// 会让「vue-best-practices 是一本书」这种对应关系变成谎言。一行里有图标就够它和纯文字
// 行区分开、扫描时有落点，这是图标在这里的全部职责。
//
// 两个入口共用这一份：同一条命令在 `/` 菜单与 `+` 菜单里长得不一样，用户会以为
// 是两条不同的东西（同 `lib/commands.visibleCommands` 那条注释的道理）。

import type { ReactNode } from "react";
import { IconCollapse, IconDatabase, IconGauge, IconSpark, IconTarget, IconWrench } from "../common/Icons";

/** 一档命令的种类：与 `lib/commands.commandKind` 的返回值同构（不引 CommandInfo，
 *  菜单行本来就是这两样的切片）。 */
export type CommandKind = "skill" | "builtin";

const PINNED_ICONS: Record<string, ReactNode> = {
  // 压缩 = 把上下文收拢（不是「下载」，见 IconCollapse 的注释）。
  compact: <IconCollapse size={13} />,
  context: <IconDatabase size={13} />,
  usage: <IconGauge size={13} />,
  goal: <IconTarget size={13} />,
};

/** 一条命令的行首图标：白名单那几条各有一枚，技能是一颗星，其余内置是扳手。 */
export function commandIcon(name: string, kind: CommandKind): ReactNode {
  return PINNED_ICONS[name] ?? (kind === "skill" ? <IconSpark size={13} /> : <IconWrench size={13} />);
}
