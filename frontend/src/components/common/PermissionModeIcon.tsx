// 权限档位在菜单里各自一枚图标（对齐 DSH 的权限菜单）。
//
// 为什么要图标：这几档的名字单看分不清差别（「仅查看」与「工作区内修改」的区别
// 只在越界怎么处置上），描述文字留在设置页那套里；输入框工具条的空间只够一个词，
// 图标是那一行里唯一还能承载差别的形状。
//
// 配色不在这里定：`Select` 的菜单项对危险档位统一上红色（`danger`），
// 图标跟随 `currentColor`，所以「完全权限 / 跳过权限」的三角与文字同色。
//
// **一档两名的两个入口共用一枚图标**（`bypassPermissions`：沙箱生效时叫「完全权限」，
// 没生效时叫「跳过权限」，见 lib/labels.permissionLabel）——它们说的其实是同一档，
// 换名字只是因为那句「跳出沙箱」在这个配置下不成立。

import type { ReactNode } from "react";
import { IconAlert, IconEye, IconFileText, IconLock, IconPencil, IconShield } from "./Icons";

/**
 * 档位 → 图标。
 *
 * 认不出的值回落到盾牌：菜单里少一颗图标会让人以为那一行与别的不属于同一类，
 * 而「认不出」并不该在界面上体现成「不一样」。
 */
export function permissionModeIcon(mode: string | undefined, size = 14): ReactNode {
  switch (mode || "default") {
    case "readOnly":
      return <IconEye size={size} className="mt-px shrink-0" />;
    case "workspaceEdit":
    case "acceptEdits":
      return <IconPencil size={size} className="mt-px shrink-0" />;
    case "plan":
      return <IconFileText size={size} className="mt-px shrink-0" />;
    case "dontAsk":
      return <IconLock size={size} className="mt-px shrink-0" />;
    case "auto":
      return <IconShield size={size} className="mt-px shrink-0" />;
    case "bypassPermissions":
      return <IconAlert size={size} className="mt-px shrink-0" />;
    default:
      return <IconShield size={size} className="mt-px shrink-0" />;
  }
}
