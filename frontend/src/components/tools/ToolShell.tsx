import { useState, type ReactNode } from "react";
import { IconChevronRight } from "../common/Icons";
import type { ToolItem } from "../../lib/model";
import { useT } from "../../lib/i18n";

export interface ToolStatus {
  label: string;
  /** 详细模式（胶囊）的 class。 */
  className: string;
  tone: "run" | "ok" | "fail" | "warn";
}

/** 运行中 / 失败 / 完成：三张卡片与兜底卡片共用同一套措辞。 */
export function toolStatus(item: ToolItem, t: (zh: string, en?: string) => string): ToolStatus {
  /**
   * 子代理不看 `item.result`。
   *
   * 后台子代理（`run_in_background`）的 `tool_result` **只是一条启动回执**
   * （`Async agent launched successfully.` + `agentId:`，没有 `<usage>`），所以
   * `result !== undefined` 在这里只说明「它已经起来了」，完全不代表跑完了。按
   * `result` 判就会在卡片刚出现的那一刻写上「完成」，而它其实正在跑（截图复现过）。
   *
   * 子代理的结论有且只有两条来源：实时的 `system/task_*` 折进 `subagent.status`，
   * 回放靠 `<task-notification>` 与 `settleSubagents`（见 `lib/normalize`）。
   * 所以这里只认 `subagent.status`，没有就往「运行中」算——「还不知道」不能写成
   * 「完成了」（这与 `lib/subagents.settleSubagents` 只把 running 收成 stopped 是
   * 同一条口径：拿不到结论时宁可留着进行中，也不给一个骗人的绿点）。
   */
  if (item.subagent) {
    const status = item.subagent.status;
    if (status === "running") {
      return {
        label:
          typeof item.progress === "number"
            ? t(`运行中 ${item.progress}s`, `Running ${item.progress}s`)
            : t("运行中…", "Running…"),
        className: "bg-brand-soft text-brand",
        tone: "run",
      };
    }
    if (status === "failed") {
      return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
    }
    if (status === "stopped") {
      return { label: t("已停止", "Stopped"), className: "bg-amber-50 text-warn dark:bg-amber-950/30", tone: "warn" };
    }
    return { label: t("完成", "Done"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  if (item.result === undefined) {
    return {
      label:
        typeof item.progress === "number"
          ? t(`运行中 ${item.progress}s`, `Running ${item.progress}s`)
          : t("运行中…", "Running…"),
      className: "bg-brand-soft text-brand",
      tone: "run",
    };
  }
  if (item.isError) {
    return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  return { label: t("完成", "Done"), className: "bg-panel-strong text-muted", tone: "ok" };
}


const denseTone: Record<ToolStatus["tone"], string> = {
  run: "text-brand",
  fail: "text-danger",
  warn: "text-warn",
  ok: "text-faint",
};

interface Props {
  item: ToolItem;
  icon: ReactNode;
  title: string;
  /**
   * 标题旁的常显补充：详细模式是描述/diff 摘要，紧凑模式是这一行的一行摘要。
   *
   * 允许传节点：文件类工具的路径需要自己是可点的按钮（体积、增删行数也在里面），
   * 压成字符串就没法点了。字符串照旧按「一行省略」渲染。
   */
  subtitle?: ReactNode;
  /**
   * 标题的悬停提示。
   *
   * 给「标题被缩短过」的工具用：MCP 调用只显示 `web_fetch`（`mcp__ccweb-web__web_fetch`
   * 的前缀会吃掉整行宽度），完整名字得有个地方查得到——不写的话用户分不清调的是
   * 哪个服务的同名工具。
   */
  titleHint?: string;
  /** 覆盖默认状态（子代理有自己的 stopped）。 */
  status?: ToolStatus;
  /** 紧凑模式：整张卡片压成一行，点开才看正文。 */
  dense?: boolean;
  children: ReactNode;
}

/**
 * 工具卡片外壳：详细模式与紧凑模式共用。
 *
 * 卡片的具体内容（命令 / diff / 结果）由各自的 Body 提供，外壳只管标题行与状态；
 * 这样紧凑行展开时不会出现「行里一个标题、卡片里又一个标题」。
 */
export function ToolShell({ item, icon, title, subtitle, titleHint, status, dense = false, children }: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const badge = status ?? toolStatus(item, t);
  /** 路径行这类节点补充信息：它自己就是可点区域，必须摆在折叠按钮之外。 */
  const subtitleNode = subtitle !== undefined && typeof subtitle !== "string";
  /**
   * 标题右边是否真的还有东西要显示（决定用`textSubtitle` 还是节点副标题那一档）。
   *
   * 标题的宽度上限（45% / 50%）是给**摘要**留位置用的，不是标题本身的规定：
   * 摘要为空时还按 45% 卡，标题明明能占满整行却先被截成
   * 「调用工具 browser_screensh…」——截掉的正是这一步调的是哪个工具 / 派了什么活
   * （截图复现过，而那时右边是一片空白）。
   *
   * MCP 调用（`ToolCardHost` 把摘要清空）、子代理行（摘要就是标题后半截）、
   * 浏览器卡片（地址 / 路径 / ref 在副标题上）都会落到这里。三种情形的宽度类
   * 见下面 `titleWidth`。
   */
  const textSubtitle =
    !subtitleNode && typeof subtitle === "string" && subtitle !== "" ? subtitle : undefined;
  /**
   * 标题自身的宽度类。
   *
   * 三种情形不能共用同一个值，差别就在「百分比的上限是相对谁算的」：
   *
   *   - **节点副标题**（路径行）：那个按钮是**内容宽度**（`shrink`，不是 `flex-1`——见
   *     下面盒子里的注释），而百分比 `max-width` 是相对**包含块**算的，包含块宽度又由
   *     内容决定——循环了。Chromium 在这种循环里把百分比当 `auto` 处理，于是
   *     `max-w-[45%]` 实际把标题压到极窄：`打开网页` 被截成 `打开…`、右边一片空白
   *     （截图复现过；`读取` / `编辑` 这类两个字的内置工具恰好没暴露）。所以这一档
   *     **不给百分比上限**，标题按内容占宽，挤不下的那一格由路径行自己 `truncate`。
   *   - **字符串摘要**：摘要就在这个按钮里面，百分比是相对按钮（此时被 `flex-1` 撑满
   *     整行）算的，有确定值，照旧成立。
   *   - 两者都没有：标题吃掉剩余宽度。
   *
   * `cap` 是字符串摘要那一档的上限：紧凑行 45%、详细模式 50%（详细模式整张卡片更宽，
   * 摘要能多分一点）。**不要合并成一个常量**——那等于把详细模式悄悄收紧成 45%。
   */
  const titleWidth = (cap: string): string =>
    subtitleNode ? "min-w-0 shrink" : textSubtitle !== undefined ? `${cap} shrink-0` : "min-w-0 flex-1";

  if (dense) {
    return (
      <div className={`overflow-hidden rounded-lg ${item.isError ? "bg-rose-50/50 dark:bg-rose-950/20" : ""}`}>
        {/* 折叠按钮与「路径链接」是**两个**可点区域：路径放在按钮**外面**（右侧兄弟），
            否则点一下路径会先冒泡到按钮、把卡片展开了（嵌套 button 本身也是非法 HTML）。
            **按钮不能 `flex-1`**：它一撑满，路径就被挤到最右边，读起来像「右对齐的一列
            路径」，而链路是「读了什么 → 哪个文件」，路径必须紧跟在操作名后面（对齐 DSH 的
            read / file-mutation row）。撑开的交给路径那一格（`flex-1` + 左对齐）。
            字符串摘要相反：它**本来就是**说明这一步在做什么，留在按钮里，点它照旧能展开。 */}
        <div className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 hover:bg-panel-strong/60">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className={`flex min-w-0 items-center gap-1.5 text-left ${subtitleNode ? "shrink-0" : "flex-1"}`}
          >
            <IconChevronRight
              size={12}
              className={`shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`}
            />
            <span className={`shrink-0 ${item.isError ? "text-danger" : "text-muted"}`}>{icon}</span>
            <span
              title={titleHint}
              // 有摘要 / 路径行 → 让位；都没有 → 占满剩余宽度，别提前截断。
              // 节点副标题那一档不带上限，理由见上面 `titleWidth`。
              className={`${titleWidth("max-w-[45%]")} truncate chat-secondary font-medium ${
                item.isError ? "text-danger" : "text-ink-2"
              }`}
            >
              {title}
            </span>
            {textSubtitle !== undefined && (
              <span className="min-w-0 flex-1 truncate font-mono chat-tertiary text-muted">{textSubtitle}</span>
            )}
          </button>
          {/* 节点形式的补充信息（文件路径 + 体积 + 增删行）：占住剩余宽度、**左对齐**紧跟
              在操作名之后；它内部的各段自己 `truncate`。 */}
          {subtitleNode && <span className="flex min-w-0 flex-1 justify-start">{subtitle}</span>}
          {item.progressNote && item.result === undefined && (
            <span className="shrink-0 chat-caption text-warn">{item.progressNote}</span>
          )}
          {/* 紧凑行**不写「完成」**：这一行是过程的游标，一屏里十几行、每行尾部都挂一个
              同样的灰字，读起来是一列噪音，而「完成了」本来就是这个列表的常态——异常
              （运行中 / 失败 / 已停止）才需要被看见，安静的那一档不该占位置。
              详细模式的卡片照旧带状态胶囊：那是单张卡片的读数，不是列表里的重复。 */}
          {badge.tone !== "ok" && (
            <span className={`ml-auto shrink-0 chat-caption ${denseTone[badge.tone]}`}>{badge.label}</span>
          )}
        </div>
        {open && <div className="border-t border-line/70 pt-1.5 pb-1">{children}</div>}
      </div>
    );
  }

  return (
    <div
      className={`overflow-hidden rounded-xl border bg-canvas ${
        item.isError ? "border-rose-300 dark:border-rose-900" : "border-line"
      }`}
    >
      <div className="flex items-center gap-2 border-b border-line bg-panel/60 px-3 py-2 chat-reading">
        <span className="shrink-0 text-muted">{icon}</span>
        {/* 同紧凑行：只有真的还有摘要要显示时，标题才让出那 50%；节点副标题那一档
            不带百分比上限（循环百分比，理由同 `titleWidth`）。 */}
        <span
          className={`min-w-0 truncate font-medium text-ink ${titleWidth("max-w-[50%]")}`}
          title={titleHint}
        >
          {title}
        </span>
        {subtitleNode ? (
          <span className="flex min-w-0 flex-1 justify-start">{subtitle}</span>
        ) : (
          textSubtitle !== undefined && (
            <span className="min-w-0 flex-1 truncate font-mono chat-tertiary text-muted">{textSubtitle}</span>
          )
        )}
        {item.progressNote && item.result === undefined && (
          <span className="min-w-0 shrink-0 truncate chat-caption text-warn">{item.progressNote}</span>
        )}
        <span className={`ml-auto shrink-0 rounded-full px-2 py-0.5 text-[10px] ${badge.className}`}>
          {badge.label}
        </span>
      </div>
      {children}
    </div>
  );
}
