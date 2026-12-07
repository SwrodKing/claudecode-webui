// 设置页的骨架与控件。通用 / CLI / 目录 / 加速 / 部署 / 访问 / 关于共用同一份，
// 别再各写一遍页头与「保存中 / 已保存」。
//
// 分三类：
//   - `SettingsPage`：一页的骨架（标题 + 一句说明 + 右上状态 + 内容列）；
//   - `Section` / `SettingRow` / `SettingRows`：页内的分区与行；
//   - `Segmented` / `Stepper` / `SaveStatus`：行右侧那几种重复出现的控件。
//
// 尺寸口径（对齐 DSH 的 settings）：页头标题 15px 半粗、说明 11.5px；行标题 13px 中等、
// 说明 11.5px；控件高 32px（h-8）、圆角 10px。**新增控件先看这里有没有现成的**：
// 以前字号 / 常驻会话数 / 空闲回收三处各写了一份步进器，圆角、边框与禁用态各不相同。

import type { ReactNode } from "react";
import { useT } from "../../../lib/i18n";
import { IconCheck } from "../../common/Icons";

/**
 * 一页设置的骨架：左边标题 + 一句说明，右边可选状态（保存中 / 已保存、页级动作）。
 *
 * `desc` 只放**这一页在管什么**，不重复行说明里的细节——dsh 的每个设置页都有一句
 * 这样的开场，缺了它读者得先扫完所有行才知道自己在哪一页。
 */
export function SettingsPage({
  title,
  desc,
  status,
  children,
}: {
  title: string;
  desc?: ReactNode;
  /** 页头右端：保存状态或页级动作（目录页的「刷新 / 添加目录」）。 */
  status?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto w-full max-w-2xl">
      <header className="mb-5 flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{title}</h3>
          {desc && <p className="mt-1 text-[11.5px] leading-relaxed text-muted">{desc}</p>}
        </div>
        {status && <div className="flex shrink-0 items-center gap-2 pt-0.5">{status}</div>}
      </header>
      <div className="space-y-6">{children}</div>
    </div>
  );
}

/**
 * 设置页里的分区标题 + 说明 + 内容；通用 / 代理 / 部署共用同一份，别再各写一遍。
 *
 * `actions` 是这一块自己的动作（目前只有「安装与更新」的「检查更新」）：摆在标题行
 * 右端，与它管的那几行挨在一起。**不要把它升级成页头动作**——页头是整页的，而这类
 * 动作只作用于某一块。
 */
export function Section({
  title,
  desc,
  actions,
  children,
}: {
  title: string;
  desc?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h4 className="text-[13px] font-medium tracking-[-0.005em] text-ink">{title}</h4>
          {desc && <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{desc}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center">{actions}</div>}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

/**
 * 一行设置：左边标题 + 说明，右边控件（对齐 DSH 的 Setting-Cell）。
 *
 * 行高由 `py-4` 与两行文字决定（约 73px），比「标题 / 说明 / 控件」竖着摞三层的
 * `Section` 紧一倍；`desc` 可以是节点（字号行把预览塞在说明下面，不再单独占一块）。
 * 分隔线画在行自己身上，`last:border-b-0` 让列表末尾不留一条悬空的线。
 */
export function SettingRow({
  title,
  desc,
  stacked = false,
  children,
}: {
  title: string;
  desc?: ReactNode;
  /** 控件另起一行、占满整行宽度（输入框 + 按钮这种横向吃宽度的控件）。 */
  stacked?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`flex gap-4 border-b border-line py-4 last:border-b-0 ${stacked ? "flex-col" : "items-center"}`}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-ink">{title}</div>
        {desc && <div className="mt-0.5 text-[11.5px] leading-relaxed text-muted">{desc}</div>}
      </div>
      <div className={stacked ? "min-w-0" : "flex shrink-0 items-center"}>{children}</div>
    </div>
  );
}

/** `SettingRow` 的容器：只在最上面画一条分隔线，行之间由行自己的下边框负责。 */
export function SettingRows({ children }: { children: ReactNode }) {
  return <div className="mt-1 border-t border-line">{children}</div>;
}

/**
 * 设置页里的文本输入框：**只有这一份类名**。
 *
 * 以前每一页各写一串 `rounded-lg border border-line-strong bg-canvas …`，
 * 圆角 8/10、纵向内边距 1.5/2、聚焦色 `brand/60` 与 `brand` 混着来——同一页里
 * 「代理地址」与「并发子代理」摆在一起就能看出不是一套控件。
 *
 * 只给类名、不包组件：这些输入框各自带着 `aria-label`、受控值与失焦提交逻辑，
 * 包一层反而要把 props 再透传一遍。宽度由调用方定（`w-28` / `w-full` / `w-20`）。
 */
export const SETTINGS_INPUT =
  "rounded-[10px] border border-line-strong bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none transition placeholder:text-faint focus:border-brand/60";

/** 出错态覆盖：与 `SETTINGS_INPUT` 一起用，边框换成警示色。 */
export const SETTINGS_INPUT_INVALID = "border-warn/70 focus:border-warn";

/**
 * 保存状态：页头右端那一小颗。**只在真的发生过保存时出现**（`saved`），
 * 常驻一颗「已保存」等于在页面上永远摆一句没有信息量的话。
 *
 * 用 `role="status"` 而不是纯文字：保存失败时这一块会被错误提示取代，
 * 读屏用户需要知道状态变过。
 *
 * `savedLabel` 给「保存顺带做了别的事」的页用（加速页保存会重开会话，
 * 只说「已保存」会漏掉那件事）。
 */
export function SaveStatus({
  saving,
  saved,
  savedLabel,
  savingLabel,
}: {
  saving: boolean;
  saved: boolean;
  savedLabel?: string;
  savingLabel?: string;
}) {
  const t = useT();
  if (!saving && !saved) return null;
  return (
    <span
      role="status"
      className="inline-flex items-center gap-1 rounded-full bg-panel px-2 py-0.5 text-[10.5px] text-muted dark:bg-panel-strong"
    >
      {saving ? (
        <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-brand" />
      ) : (
        <IconCheck size={11} className="text-ok" />
      )}
      {saving ? (savingLabel ?? t("保存中…", "Saving…")) : (savedLabel ?? t("已保存", "Saved"))}
    </span>
  );
}

/**
 * 分段控件（外观 / 语言）：两三项用不到下拉，直接并排更少一次点击。
 *
 * 视觉上是「灰底轨道 + 抬起的白块」（对齐 DSH 的 SegmentedControl）：选中项靠
 * **底色抬升 + 一点点阴影**表达，而不是换文字颜色——只换字色时选中与未选中在
 * 深色主题下几乎分不开。
 */
export function Segmented<T extends string>({
  value,
  items,
  ariaLabel,
  onChange,
}: {
  value: T;
  items: readonly { value: T; label: string }[];
  ariaLabel: string;
  onChange: (next: T) => void;
}) {
  return (
    <div role="group" aria-label={ariaLabel} className="inline-flex rounded-[10px] bg-panel p-0.5 dark:bg-panel-strong">
      {items.map((item) => {
        const active = value === item.value;
        return (
          <button
            key={item.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(item.value)}
            className={`whitespace-nowrap rounded-lg px-2.5 py-1 text-[12px] transition ${
              active
                ? "bg-canvas font-medium text-ink shadow-sm dark:bg-line-strong"
                : "text-muted hover:text-ink"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * 数字步进器（字号 / 常驻会话数 / 空闲回收）：`−  值  +`。
 *
 * `step` 是档位步长，**在档位上算**而不是 `value ± step`：配置文件被手改成
 * 7（档位是 5 的倍数）时，加一次要落到 10 而不是 12。字号那档 step=1，行为与
 * 逐次加减完全一致。
 *
 * 值只渲染数字，单位（px / 个 / 分钟）由调用方摆在控件**外面**——单位属于那一行，
 * 不属于控件；塞进来会让「控件宽度」跟着单位文字漂。唯一的例外是单位与数值必须
 * 连读的那一档（登录有效期的「24 小时」）：那种情况传 `format`，让值和单位成为一个
 * 文本节点，读屏与检索都不会把它们拆成两段。
 */
export function Stepper({
  value,
  min,
  max,
  step = 1,
  onChange,
  decreaseLabel,
  increaseLabel,
  format,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (next: number) => void;
  decreaseLabel: string;
  increaseLabel: string;
  /** 中间那个值的显示文本，默认就是数字本身。 */
  format?: (value: number) => string;
}) {
  const bump = (delta: number) => {
    const next = Math.min(max, Math.max(min, Math.round(value / step) * step + delta * step));
    if (next !== value) onChange(next);
  };
  const btn =
    "h-8 w-8 text-[13px] text-muted transition hover:bg-panel hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent dark:hover:bg-line";
  return (
    <div className="inline-flex items-center rounded-[10px] border border-line-strong bg-canvas dark:border-line dark:bg-panel-strong">
      <button
        type="button"
        onClick={() => bump(-1)}
        disabled={value <= min}
        className={`${btn} rounded-l-[10px]`}
        aria-label={decreaseLabel}
      >
        −
      </button>
      <span className="min-w-8 px-1 text-center font-mono text-[12.5px] text-ink tabular-nums">
        {format ? format(value) : value}
      </span>
      <button
        type="button"
        onClick={() => bump(1)}
        disabled={value >= max}
        className={`${btn} rounded-r-[10px]`}
        aria-label={increaseLabel}
      >
        +
      </button>
    </div>
  );
}
