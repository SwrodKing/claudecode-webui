// 快捷键速查面板（A 档：只读，不可改键）。
//
// 分组照抄 DSH 的速查窗（应用操作 / 消息输入 / 菜单与弹层），因为分组回答的
// 是「这些键在什么时候生效」——一个平铺列表既说不出「应用操作要没有浮层才响」，
// 也说不出「Enter 那几颗归输入框自己管」。
//
// **后两组的行是写死的**：它们对应散在各组件里的局部仲裁（`Composer` 的 Enter
// 分支、`Dialog` / `Menu` 的 Esc、`useMention` 的 Tab/Enter）。没有一张注册表能
// 列出它们，硬造一张就是多一份会漂移的真相；它们本来也不属于应用级键位表
// （那几个键的归属是组件，不是本节这张表）。
// 「繁忙时 Enter 走哪一档」的描述跟着设置走（`lib/busyEnter`）——写死文案会让
// 同一句话在两个地方说反。
import { useMemo, type ReactNode } from "react";
import { useLocale, useT } from "../../lib/i18n";
import {
  SHORTCUTS,
  shortcutKeys,
  shortcutLabel,
  type ShortcutDef,
  type ShortcutPlatform,
} from "../../lib/shortcuts";
import { useBusyEnter } from "../../lib/busyEnter";
import { Dialog } from "../common/Dialog";

export interface ShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
  platform: ShortcutPlatform;
  /** 这一轮在不在跑：「中断本轮」那一行不带前提说明，靠灰掉与否表达。 */
  busy: boolean;
}

/** 一组键帽。 */
function KeyCaps({ keys }: { keys: readonly string[] }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {keys.map((key, index) => (
        <kbd
          key={`${key}-${index}`}
          className="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-[6px] border border-line-strong bg-panel px-1.5 font-mono text-[11px] text-muted"
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}

/** 一行：左边命令名，右边键帽。`dim` 用于「此刻按了不会响」的那一种。 */
function Row({ label, keys, hint, dim = false }: { label: string; keys: readonly string[]; hint?: string; dim?: boolean }) {
  return (
    <li className="flex h-[38px] items-center gap-3 px-1" title={hint}>
      <span className={`min-w-0 flex-1 truncate text-[12.5px] ${dim ? "text-faint" : "text-ink"}`}>{label}</span>
      <span className={`min-w-0 shrink-0 ${dim ? "opacity-50" : ""}`}>
        <KeyCaps keys={keys} />
      </span>
    </li>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-3 first:mt-0">
      <h3 className="mb-1 px-1 text-[10.5px] font-medium text-faint">{title}</h3>
      <ul className="flex flex-col">{children}</ul>
    </section>
  );
}

/**
 * 速查面板。
 *
 * 用 `Dialog` 而不是自绘浮层：遮罩、Esc、安全区、`createPortal` 到 body 那几件事
 * 它都已经做对（模态被 `contain: paint` 关进某条消息的老 bug 就在那里修的），
 * 再造一层只会多一份会漂移的实现。
 */
export function ShortcutsDialog({ open, onClose, platform, busy }: ShortcutsDialogProps) {
  const t = useT();
  const locale = useLocale();
  const busyEnter = useBusyEnter();

  const enterHint =
    busyEnter === "steer"
      ? t("立刻并入本轮，在下一个工具边界接住", "Merged into this turn at the next tool boundary")
      : t("排进待发送，本轮结束后发出", "Queued and sent when this turn ends");
  const chordHint = busyEnter === "steer" ? t("改为排队", "Queues instead") : t("改为立刻插话", "Interjects instead");

  /** 应用操作：`needsBusy` 的那条在空闲时灰掉（键按了不响，就该看得出来）。 */
  const appRows = useMemo(
    () =>
      SHORTCUTS.map((def: ShortcutDef) => ({
        id: def.id,
        label: shortcutLabel(def, locale),
        keys: shortcutKeys(def, platform),
        dim: def.needsBusy === true && !busy,
      })),
    [platform, busy, locale],
  );

  const inputRows = [
    { label: t("发送（回合进行中按设置里那一档）", "Send (while busy: follows the setting)"), keys: ["Enter"], hint: enterHint },
    { label: t("另一档发送行为", "The other send behavior"), keys: platform === "macos" ? ["⌘", "Enter"] : ["Ctrl", "Enter"], hint: chordHint },
    { label: t("换行", "New line"), keys: ["Shift", "Enter"], hint: undefined },
    { label: t("文件引用 / 指令补全", "File reference / command completion"), keys: ["@", "/"], hint: undefined },
  ];
  const menuRows = [
    { label: t("选择候选 / 菜单项", "Pick a candidate or menu item"), keys: ["↑", "↓"], hint: undefined },
    { label: t("进入目录（文件引用）", "Enter a directory (file reference)"), keys: ["Tab"], hint: undefined },
    { label: t("确认 / 引用", "Confirm / reference"), keys: ["Enter"], hint: undefined },
    { label: t("关闭候选、菜单或最上层弹窗", "Close candidates, a menu, or the top dialog"), keys: ["Esc"], hint: undefined },
  ];

  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={t("快捷键", "Keyboard shortcuts")}
      title={t("快捷键", "Keyboard shortcuts")}
      description={t("这些键位固定，不可自定义。", "These bindings are fixed and cannot be customized.")}
      size="md"
      panelClassName="md:h-[560px] max-h-[85dvh]"
      bodyClassName="px-3 pb-2"
    >
      {/* **没有搜索框**：全部行（含固定输入操作）不到二十条，一屏半就能读完；
          而搜索框会把「看一眼有哪些键」变成「先想一个词」，还占掉一行高度。
          `bodyScroll` 保持默认：内层自己再套一层滚动区的话，`flex-1` 会盖住
          `Dialog` body 的底部内边距，最后一行被面板圆角切一半（截图复现过）。
          **右侧要给滚动条留位置**：`.dsh-scroll` 的滚动条是覆盖式的（宽 8px），
          而键帽贴在行尾，不留槽位时滚动条正好压在 `Alt` 那枚键上
          （用户截图里 `Alt` 被切掉一条）。 */}
      <div className="pr-2">
        <Group title={t("应用操作", "Application")}>
          {appRows.map((row) => (
            <Row key={row.id} label={row.label} keys={row.keys} dim={row.dim} />
          ))}
        </Group>
        <Group title={t("消息输入", "Message input")}>
          {inputRows.map((row) => (
            <Row key={row.label} label={row.label} keys={row.keys} hint={row.hint} />
          ))}
        </Group>
        <Group title={t("菜单与弹层", "Menus and dialogs")}>
          {menuRows.map((row) => (
            <Row key={row.label} label={row.label} keys={row.keys} hint={row.hint} />
          ))}
        </Group>
        {/* 终端里一律不接管：这是唯一一条「用户按了没反应」的合法解释，
            不写出来会被当成 bug。 */}
        <p className="px-1 pb-1 pt-3 text-[10.5px] leading-relaxed text-faint">
          {t(
            "焦点在终端里时这些键交给 shell；输入法组合与 AltGr 期间也不触发。",
            "When the terminal has focus these keys go to the shell; they also stay off during IME composition and AltGr.",
          )}
        </p>
      </div>
    </Dialog>
  );
}
