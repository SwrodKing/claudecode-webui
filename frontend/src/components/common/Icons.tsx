// 自绘线性图标：不引图标库，保持内嵌体积与视觉一致。
import type { SVGProps } from "react";
import claudeCodeMark from "../../assets/claude-code.svg";

type Props = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 16, children, ...rest }: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

export function IconPanel(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M9 4v16" />
    </Svg>
  );
}

export function IconPlus(props: Props) {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

/** 信息圆点：设置页「关于」用。 */
export function IconInfo(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5.5M12 7.6v.1" />
    </Svg>
  );
}

/** GitHub 标记（外链图标，指向仓库）。 */
export function IconGitHub({ size = 18, ...rest }: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <path d="M12 .5C5.73.5.5 5.73.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.12 3.05.74.81 1.18 1.84 1.18 3.1 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5Z" />
    </svg>
  );
}

/** 三条滑杆：视图/筛选菜单的触发器（对齐 DSH 的 sliders 图标）。 */
export function IconSliders(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4 8h6M14 8h6M4 16h10M18 16h2" />
      <circle cx="12" cy="8" r="2" />
      <circle cx="16" cy="16" r="2" />
    </Svg>
  );
}

/** 上移：菜单里的「上移」用。 */
export function IconChevronUp(props: Props) {
  return (
    <Svg {...props}>
      <path d="m6 14.5 6-6 6 6" />
    </Svg>
  );
}

export function IconSearch(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="m16.5 16.5 4 4" />
    </Svg>
  );
}

export function IconFolder(props: Props) {
  return (
    <Svg {...props}>
      <path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h3l1.6 2H18a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5z" />
    </Svg>
  );
}

/** 展开状态的工作区：文件夹掀开着（与折叠态的 IconFolder 是两张不同的图）。 */
export function IconFolderOpen(props: Props) {
  return (
    <Svg {...props}>
      <path d="M3.5 17V7.5A2.5 2.5 0 0 1 6 5h3l1.6 2H18a2.5 2.5 0 0 1 2.5 2.5V11" />
      <path d="M3.6 16.6 5.8 11.8a2 2 0 0 1 1.83-1.2h13.1a1.3 1.3 0 0 1 1.22 1.76l-1.9 5.1a2 2 0 0 1-1.88 1.34H6.2a2.7 2.7 0 0 1-2.6-2.2z" />
    </Svg>
  );
}

export function IconFolderPlus(props: Props) {
  return (
    <Svg {...props}>
      <path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h3l1.6 2H18a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5z" />
      <path d="M12 10.5v5M9.5 13h5" />
    </Svg>
  );
}

export function IconSettings(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 14.4a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.88 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.56-1.11 1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.88.34H9a1.7 1.7 0 0 0 1-1.56V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.88V9a1.7 1.7 0 0 0 1.56 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1.4z" />
    </Svg>
  );
}

export function IconSend(props: Props) {
  return (
    <Svg {...props}>
      <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" />
    </Svg>
  );
}

export function IconStop(props: Props) {
  return (
    <Svg {...props}>
      <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/**
 * 启动：给「启动进程」这类**没有东西可停、只有东西可起**的位置用。
 *
 * 与 `IconStop` 一对（实心方块 ↔ 实心三角），同样配文字标签出现，不单摆。
 */
export function IconPlay(props: Props) {
  return (
    <Svg {...props}>
      {/* 填充 + 同色描边：描边把三个尖角磨圆，形状才和 IconStop 那颗方块同族。 */}
      <path d="M9.4 6.6 18 12l-8.6 5.4z" fill="currentColor" strokeWidth="1.6" />
    </Svg>
  );
}

/**
 * 描边「中止」：给**只有图标**的位置用（菜单行尾那颗）。
 *
 * 实心的 IconStop 是配文字标签的（「停止」「结束进程」），单摆一颗 12px 实心方块
 * 在白色菜单里就是一块灰底——看着像常驻高亮背景，认不出是个按钮。
 */
export function IconStopOutline(props: Props) {
  return (
    <Svg {...props}>
      <rect x="6" y="6" width="12" height="12" rx="2.5" />
    </Svg>
  );
}

export function IconChevronRight(props: Props) {
  return (
    <Svg {...props}>
      <path d="m9.5 6 6 6-6 6" />
    </Svg>
  );
}

export function IconChevronDown(props: Props) {
  return (
    <Svg {...props}>
      <path d="m6 9.5 6 6 6-6" />
    </Svg>
  );
}

export function IconClose(props: Props) {
  return (
    <Svg {...props}>
      <path d="m6 6 12 12M18 6 6 18" />
    </Svg>
  );
}

export function IconClock(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Svg>
  );
}

/** 数据库/账本：token 消耗的入口图标（对齐 DSH 那颗 pill 的语义，图形自绘）。 */
export function IconDatabase(props: Props) {
  return (
    <Svg {...props}>
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v6c0 1.66 3.13 3 7 3s7-1.34 7-3V6" />
      <path d="M5 12v6c0 1.66 3.13 3 7 3s7-1.34 7-3v-6" />
    </Svg>
  );
}

export function IconTrash(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4.5 7h15M9.5 7V5.5A1.5 1.5 0 0 1 11 4h2a1.5 1.5 0 0 1 1.5 1.5V7M7 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h5.4a1.5 1.5 0 0 0 1.5-1.4L17 7" />
    </Svg>
  );
}

export function IconRetry(props: Props) {
  return (
    <Svg {...props}>
      <path d="M20 11a8 8 0 1 0-2.4 5.7" />
      <path d="M20 4v7h-7" />
    </Svg>
  );
}

export function IconCopy(props: Props) {
  return (
    <Svg {...props}>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
    </Svg>
  );
}

/**
 * 清屏：方框 + 叉（与参考项目 `terminal` 的顶栏「清屏」同一个语汇）。
 *
 * 不用「屏幕 + 斜杠」：在 11px 上那道斜杠读起来像「禁止 / 不可用」，与「把画面清掉」
 * 无关；方框里一个叉是全站已经出现过（关闭 / 清空）的语义。
 */
export function IconClear(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
      <path d="M9.5 9.5 14.5 14.5M14.5 9.5 9.5 14.5" />
    </Svg>
  );
}

/** 粘贴：剪贴板（板身 + 顶部夹子），与「复制」（IconCopy，两张纸）区分开。 */
export function IconPaste(props: Props) {
  return (
    <Svg {...props}>
      <path d="M15 4.5h2a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2h2" />
      <rect x="9" y="2.5" width="6" height="4" rx="1.2" />
    </Svg>
  );
}

export function IconChat(props: Props) {
  return (
    <Svg {...props}>
      <path d="M20 12a7.5 7.5 0 0 1-11 6.6L4 20l1.4-4.4A7.5 7.5 0 1 1 20 12z" />
      <path d="M8.5 11h7M8.5 14h4.5" />
    </Svg>
  );
}

export function IconMore(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** 更多：2×2 四宫格（侧栏功能区的「更多」入口），与三点的 IconMore 区分开。 */
export function IconGrid(props: Props) {
  return (
    <Svg {...props}>
      <rect x="4" y="4" width="6.4" height="6.4" rx="1.6" />
      <rect x="13.6" y="4" width="6.4" height="6.4" rx="1.6" />
      <rect x="4" y="13.6" width="6.4" height="6.4" rx="1.6" />
      <rect x="13.6" y="13.6" width="6.4" height="6.4" rx="1.6" />
    </Svg>
  );
}

export function IconAlert(props: Props) {
  return (
    <Svg {...props}>
      <path d="M10.3 4.5 2.8 18a2 2 0 0 0 1.8 3h14.8a2 2 0 0 0 1.8-3L13.7 4.5a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </Svg>
  );
}

export function IconWrench(props: Props) {
  return (
    <Svg {...props}>
      <path d="M14.7 6.3a4.5 4.5 0 0 0-5.9 5.8L3 17.9V21h3.1l5.8-5.8a4.5 4.5 0 0 0 5.8-5.9l-2.8 2.8-2.8-2.8z" />
    </Svg>
  );
}

export function IconTerminal(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="m7 9 3 3-3 3M13 15h4" />
    </Svg>
  );
}

export function IconSpark(props: Props) {
  return (
    <Svg {...props}>
      <path d="M12 3.5c.5 4.2 2.3 6 6.5 6.5-4.2.5-6 2.3-6.5 6.5-.5-4.2-2.3-6-6.5-6.5 4.2-.5 6-2.3 6.5-6.5z" />
      <path d="M18.5 16.5c.2 1.5.8 2.1 2.3 2.3-1.5.2-2.1.8-2.3 2.3-.2-1.5-.8-2.1-2.3-2.3 1.5-.2 2.1-.8 2.3-2.3z" />
    </Svg>
  );
}

/**
 * 上下文注入：一叠「往里面放东西」的层，右边开口表示注入进来的方向。
 *
 * 与 `IconSpark`（思考）刻意区分开：过程组头里「已注入上下文」和「已完成分析」
 * 会出现在同一列，两枚都用星形就分不出来了。三层横线 + 右侧一道推进的箭头，
 * 语义是「把准备好的东西放进上下文」，11px 下仍读得出是「堆叠」而不是「列表」。
 */
export function IconInject(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4 7.5h16M4 12h11M4 16.5h8" />
      <path d="M18 11.5l2.5 2.5-2.5 2.5" />
    </Svg>
  );
}

/**
 * 子代理：两个人，右边那个更小（对齐 DSH 过程行里的「创建子智能体」图标）。
 *
 * 语义直接：左边是主 agent，右边那个更小的人是被它派出去的子代理。用两个人而不是
 * 抽象符号，是因为这一行要和「思考」「运行命令」并排出现在同一列里——那两条都是
 * 可名状的具体东西，一个方块/齿轮放在一起会显得是另一个类别。
 *
 * **形状是实测挑出来的**：这一枚最小要用到 11px（`PermissionPanel` 的归属胶囊），
 * 而「两个人叠在一起 + 一条派生弧线」那版在 11–13px 下糊成一个点（截图对比过）。
 * 现在只有**两个头 + 两段左开右收的肩弧**，一大一小：小尺寸下仍读得出是两个人，
 * 大尺寸下也不至于像「两个同事」——右肩更短、整体更靠上，是「跟在后面」的姿势。
 * **不要再加第三笔装饰**（弧线、箭头、星标）：11px 里它占的那点像素只会把两个头糊掉。
 */
export function IconSubagent(props: Props) {
  return (
    <Svg {...props}>
      {/* 主体：头 + 肩 */}
      <circle cx="9" cy="8" r="3.4" />
      <path d="M3 19.6c.5-3.3 2.9-5.4 6-5.4 1.5 0 2.9.5 3.9 1.5" />
      {/* 跟班：更小的头 + 更短的肩 */}
      <circle cx="18.2" cy="8.4" r="2" />
      <path d="M14.8 18.2c.2-2.2 1.5-3.6 3.4-3.6 1.3 0 2.4.6 3.1 1.7" />
    </Svg>
  );
}

/** 机器人（BOT 页、侧栏机器人对话那一行）：一个方头 + 一根天线 + 两只眼睛。 */
export function IconBot(props: Props) {
  return (
    <Svg {...props}>
      <rect x="4" y="7.5" width="16" height="11.5" rx="3" />
      <path d="M12 7.5V4.5" />
      <circle cx="12" cy="3.5" r="1" />
      <circle cx="9" cy="13" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="15" cy="13" r="1.1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconShield(props: Props) {
  return (
    <Svg {...props}>
      <path d="M12 3.5 19 6v5.4c0 4.3-3 7.2-7 9.1-4-1.9-7-4.8-7-9.1V6z" />
      <path d="m9 12 2 2 4-4" />
    </Svg>
  );
}

export function IconSun(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4" />
    </Svg>
  );
}

export function IconMoon(props: Props) {
  return (
    <Svg {...props}>
      <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z" />
    </Svg>
  );
}

export function IconMonitor(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="13" rx="2.5" />
      <path d="M8 21h8M12 17v4" />
    </Svg>
  );
}

export function IconFile(props: Props) {
  return (
    <Svg {...props}>
      <path d="M6 3.5h7l5 5V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 20V5a1.5 1.5 0 0 1 1-1.5z" />
      <path d="M13 3.5V9h5" />
    </Svg>
  );
}

export function IconImage(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="m5 17 5-5 4 4 2-2 3 3" />
    </Svg>
  );
}

export function IconGlobe(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.2 2.4 3.3 5.2 3.3 8.5S14.2 18.1 12 20.5C9.8 18.1 8.7 15.3 8.7 12S9.8 5.9 12 3.5z" />
    </Svg>
  );
}

export function IconType(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4 6h16M12 6v13M8 19h8" />
    </Svg>
  );
}

export function IconGauge(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4.5 17a8.5 8.5 0 1 1 15 0" />
      <path d="m12 13 3.5-4" />
      <circle cx="12" cy="13" r="1.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/**
 * 清单：两个方框 + 两条横线（任务面板的标题图标，对齐 DSH 的 `checklist-outline`）。
 *
 * 用方框而不是 DSH 那种圆点：这个面板的每一行**本身就是**圆点/对勾，
 * 标题再用圆形标记会和行内的状态标记糊成一片。
 */
export function IconChecklist(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="5.5" height="5.5" rx="1.4" />
      <rect x="3" y="14.5" width="5.5" height="5.5" rx="1.4" />
      <path d="M12 6.75h9M12 17.25h9" />
    </Svg>
  );
}

/**
 * 靶心：`/goal` 的目标状态条用它。
 *
 * 语义要的是「有一个明确的目标」，不是「完成了一件事」——所以是靶子，不是对勾
 * （`IconCheck` 表示已完成，达成与进行中都用它会让两种状态长得一样）。
 */
export function IconTarget(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="4.6" />
      <circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function IconCheck(props: Props) {
  return (
    <Svg {...props}>
      <path d="m5 12.5 4.5 4.5L19 7" />
    </Svg>
  );
}

export function IconHistory(props: Props) {
  return (
    <Svg {...props}>
      <path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5" />
      <path d="M3.5 4v4.5H8" />
      <path d="M12 8v4.5l3 2" />
    </Svg>
  );
}

/**
 * 轨迹：一条带拐点的折线 + 时间轴刻度。
 *
 * 不用「历史」那颗表盘：右侧栏的「历史记录」是另一件事（功能区整页视图），
 * 两颗图标长得一样会让人分不清哪个才是当前对话的执行轨迹。
 */
export function IconTrace(props: Props) {
  return (
    <Svg {...props}>
      <path d="M3 17.5h4.5l3-9 3 5.5 2.5-3H21" />
      <path d="M3 21h18" />
    </Svg>
  );
}

/**
 * 品牌标记的像素宽度：图标是 256×161，`BrandMark` 只接收高度。
 *
 * 单独导出是给「要在图标旁边留一块等宽空位」的布局用（新对话页口号：标题本身要
 * 落在页面中轴上，靠对称留白抵消左侧图标），别在调用点抄一遍 256/161 这个比例。
 */
export function brandMarkWidth(size: number) {
  return (size * 256) / 161;
}

/** 品牌标记：使用项目提供的 Claude Code 像素图标（256×161）。 */
export function BrandMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <img
      src={claudeCodeMark}
      alt=""
      aria-hidden="true"
      className={className}
      style={{ height: size, width: brandMarkWidth(size) }}
    />
  );
}

/** 打开/收起右侧栏：与左侧 IconPanel 镜像。 */
export function IconSidebarRight(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M15 4v16" />
    </Svg>
  );
}

/** 右侧栏全屏：四角向外的角标。 */
export function IconFullscreen(props: Props) {
  return (
    <Svg {...props}>
      <path d="M9 4H4v5" />
      <path d="M15 4h5v5" />
      <path d="M15 20h5v-5" />
      <path d="M9 20H4v-5" />
    </Svg>
  );
}

/** 从全屏恢复：四角向内收。 */
export function IconExitFullscreen(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4 9h5V4" />
      <path d="M20 9h-5V4" />
      <path d="M20 15h-5v5" />
      <path d="M4 15h5v5" />
    </Svg>
  );
}

/** 右侧栏分栏：一块面板从中间分开，箭头指向新的一栏。 */
export function IconSplit(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M11 4v16" />
      <path d="M14.5 9.5 17 12l-2.5 2.5" />
    </Svg>
  );
}

/** 关掉分栏：两栏并回一栏（箭头指向左栏）。 */
export function IconUnsplit(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M13 4v16" />
      <path d="M18.5 9.5 16 12l2.5 2.5" />
    </Svg>
  );
}

export function IconChevronLeft(props: Props) {
  return (
    <Svg {...props}>
      <path d="m14.5 5-7 7 7 7" />
    </Svg>
  );
}

export function IconGitBranch(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="5" r="2.2" />
      <circle cx="6" cy="19" r="2.2" />
      <circle cx="18" cy="7" r="2.2" />
      <path d="M6 7.2v9.6M18 9.2c0 3.2-3 4.3-6 4.8" />
    </Svg>
  );
}

export function IconGitCommit(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3.5" />
      <path d="M3 12h5.5M15.5 12H21" />
    </Svg>
  );
}

/**
 * 拉取：把远端的提交取到本地——向下的箭头落进一只托盘。
 *
 * **别做成两个循环箭头的「同步」形状**（原来那一枚 `IconSync` 已随这次改动删掉）：那个
 * 形状读作「同步/循环」，而它右边就是刷新（`IconRetry`，也是一个圆弧箭头），两颗按钮
 * 并排时一眼分不出谁是谁，14px 下更像两团乱线。
 *
 * **也别直接拿 `IconDownload` 顶替**：那一枚是「导出/下载」（对话导出、有更新可安装），
 * 少了两侧的托盘角；同一个界面里两个不同的动作用同一个字形，等于把识别成本推给用户。
 */
export function IconGitPull(props: Props) {
  return (
    <Svg {...props}>
      <path d="M12 3.5v9" />
      <path d="m8.5 9 3.5 3.5L15.5 9" />
      <path d="M5.5 16v3h13v-3" />
    </Svg>
  );
}

/** 取消暂存：与 IconPlus 配对的横线。 */
export function IconMinus(props: Props) {
  return (
    <Svg {...props}>
      <path d="M5 12h14" />
    </Svg>
  );
}

export function IconExternal(props: Props) {
  return (
    <Svg {...props}>
      <path d="M14 4h6v6M20 4l-9 9" />
      <path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4" />
    </Svg>
  );
}

export function IconFileText(props: Props) {
  return (
    <Svg {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </Svg>
  );
}

export function IconCode(props: Props) {
  return (
    <Svg {...props}>
      <path d="m9 8-4.5 4L9 16M15 8l4.5 4L15 16" />
    </Svg>
  );
}

/** 自动换行：一行写满后折回下一行（箭头表示回折）。 */
export function IconWrap(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4 6h16" />
      <path d="M4 12h12a3 3 0 0 1 0 6h-3" />
      <path d="m15 15.5-2 2.5 2 2.5" />
      <path d="M4 18h4" />
    </Svg>
  );
}

export function IconEye(props: Props) {
  return (
    <Svg {...props}>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.6" />
    </Svg>
  );
}

export function IconEyeOff(props: Props) {
  return (
    <Svg {...props}>
      <path d="M3 3l18 18" />
      <path d="M10.6 6.2A9.6 9.6 0 0 1 12 6.1c6 0 9.5 5.9 9.5 5.9a17 17 0 0 1-2.7 3.3M6.2 7.7A16.7 16.7 0 0 0 2.5 12S6 18.5 12 18.5c1.2 0 2.3-.2 3.3-.6" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </Svg>
  );
}

export function IconPin(props: Props) {
  return (
    <Svg {...props}>
      <path d="M9 4h6l-1 6 3 3v1H7v-1l3-3-1-6z" />
      <path d="M12 14v6" />
    </Svg>
  );
}

export function IconArchive(props: Props) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="4" rx="1.5" />
      <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4" />
    </Svg>
  );
}

/**
 * 收拢：两条箭头指向中间那条线。
 *
 * `/compact`（压缩上下文）用它。**别拿 `IconDownload` 顶替**：那一枚是「导出/下载」，
 * 在会话菜单里读作「把对话存下来」，而这条指令做的是把上下文收小——两个方向的语义。
 * 也别用 `IconArchive`：那是「归档」（收起来不再看），压缩完之后对话还要接着用。
 */
export function IconCollapse(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4 12h16" />
      <path d="m8 6.5 4 4 4-4" />
      <path d="m8 17.5 4-4 4 4" />
    </Svg>
  );
}

export function IconPencil(props: Props) {
  return (
    <Svg {...props}>
      <path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z" />
      <path d="m13.5 6.5 3 3" />
    </Svg>
  );
}

export function IconDownload(props: Props) {
  return (
    <Svg {...props}>
      <path d="M12 4v10" />
      <path d="m8 10 4 4 4-4" />
      <path d="M5 18h14" />
    </Svg>
  );
}

export function IconRefresh(props: Props) {
  return (
    <Svg {...props}>
      <path d="M20 12a8 8 0 1 1-2.6-5.9" />
      <path d="M20 4v4h-4" />
    </Svg>
  );
}

// 插件：拼图块。中间一个圆点是插头，与「MCP 用的地球」区分开。
export function IconPlugin(props: Props) {
  return (
    <Svg {...props}>
      <path d="M10 4a2 2 0 0 1 4 0v1h2.5A1.5 1.5 0 0 1 18 6.5V9h1a2 2 0 0 1 0 4h-1v3.5A1.5 1.5 0 0 1 16.5 18H14v1a2 2 0 0 1-4 0v-1H7.5A1.5 1.5 0 0 1 6 16.5V14H5a2 2 0 0 1 0-4h1V6.5A1.5 1.5 0 0 1 7.5 5H10z" />
    </Svg>
  );
}

// 访问入口：挂锁。用来区分「设置 → 访问」（端口 + 密码）与代理页的盾牌。
export function IconLock(props: Props) {
  return (
    <Svg {...props}>
      <rect x="4" y="10" width="16" height="10" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </Svg>
  );
}

// 退出登录：门里向外箭头。
export function IconLogout(props: Props) {
  return (
    <Svg {...props}>
      <path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" />
      <path d="M10 17l5-5-5-5M15 12H3" />
    </Svg>
  );
}

// 附件：回形针。与「文件」（IconFile，纸页）区分：这里指的是「随消息附上去的东西」。
export function IconPaperclip(props: Props) {
  return (
    <Svg {...props}>
      <path d="M20 11.5l-8.1 8.1a4.8 4.8 0 0 1-6.8-6.8l8.5-8.5a3.2 3.2 0 1 1 4.5 4.5l-8.5 8.5a1.6 1.6 0 0 1-2.3-2.3l7.9-7.9" />
    </Svg>
  );
}

// 时间线：竖轴上三个节点 + 右侧条，对应任务树进度。用于右侧栏入口与工具卡。
export function IconTimeline(props: Props) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="6" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="6" cy="12" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="6" cy="18" r="1.6" fill="currentColor" stroke="none" />
      <path d="M6 7.6v2.8M6 13.6v2.8" />
      <path d="M11 6h8M11 12h6M11 18h8" />
    </Svg>
  );
}
