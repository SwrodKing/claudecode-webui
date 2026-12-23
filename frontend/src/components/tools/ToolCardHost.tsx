import type { ToolItem } from "../../lib/model";
import { IconAlert, IconChat, IconChecklist, IconClock, IconFile, IconFileText, IconGitBranch, IconGlobe, IconHistory, IconImage, IconMonitor, IconSearch, IconSend, IconStop, IconSubagent, IconTarget, IconTerminal, IconTimeline, IconWrench } from "../common/Icons";
import { useT } from "../../lib/i18n";
import { BROWSER_TOOL_PREFIX, BROWSER_TOOLS } from "../../lib/browserTools";
import { TERMINAL_TOOL_PREFIX, TERMINAL_TOOLS, terminalSummary } from "../../lib/terminalTools";
import { WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from "../../lib/webTools";
import { OFFICE_TOOLS, SCHEDULE_TOOLS } from "../../lib/officeTools";
import { IMAGE_TOOLS } from "../../lib/imageTools";
import { TIMELINE_TOOLS } from "../../lib/timeline";
import {
  TimelinePullBody,
  TimelinePullCard,
  TimelineReadBody,
  TimelineReadCard,
  TimelineReplyBody,
  TimelineReplyCard,
  TimelineTaskBody,
  TimelineTaskCard,
  TimelineTreeBody,
  TimelineTreeCard,
  timelinePullStatus,
  timelinePullTitle,
  timelineReadStatus,
  timelineReadTitle,
  timelineReplyStatus,
  timelineReplyTitle,
  timelineTaskStatus,
  timelineTaskTitle,
  timelineTreeStatus,
  timelineTreeTitle,
} from "./TimelineCard";
import { SESSION_TOOLS } from "../../lib/sessionTools";
import {
  SessionReadBody,
  SessionReadCard,
  SessionSearchBody,
  SessionSearchCard,
  sessionReadStatus,
  sessionReadSummary,
  sessionReadTitle,
  sessionSearchStatus,
  sessionSearchSummary,
  sessionSearchTitle,
} from "./SessionCard";
import { imageSummary } from "../../lib/imageTools";
import { toolCallTitle, toolSummary } from "../../lib/tools";
import { fileToolDiff } from "../../lib/diff";
import { toolPathOf } from "../../lib/filePath";
import { PRESENT_FILES_TOOL } from "../../lib/deliveries";
import { AgentBody, AgentCard, agentTitle } from "./AgentCard";
import { AskQuestionBody, AskQuestionCard, askStatus } from "./AskQuestionCard";
import { BashBody, BashCard } from "./BashCard";
import { BrowserBody, BrowserCard, browserFilePath, browserSummary, browserTitle } from "./BrowserCard";
import { TerminalBody, TerminalCard, terminalTitle } from "./TerminalCard";
import { WebBody, WebFetchCard, WebSearchCard, webSummary, webTitle } from "./WebCard";
import { officePathOf } from "../../lib/officeTools";
import {
  OfficeBody,
  OfficeCard,
  OfficeEnvCard,
  ScheduleBody,
  ScheduleCard,
  officeStatus,
  officeTitle,
  scheduleSummary,
  scheduleTitle,
} from "./OfficeCard";
import { EditBody, EditCard } from "./EditCard";
import { GenericBody, GenericCard } from "./GenericCard";
import { ImageBody, ImageCard, imageStatus, imageTitle } from "./ImageCard";
import { PlanBody, PlanCard, planStatus } from "./PlanCard";
import { PresentFilesBody, PresentFilesCard, presentStatusOf, presentTitle } from "./PresentFilesCard";
import { ReadBody, ReadCard, MultiEditBody, MultiEditCard } from "./ReadCard";
import { WriteBody, WriteCard } from "./WriteCard";
import { ListAgentsBodyLive, ListAgentsCard, listAgentsStatus, listAgentsTitle } from "./ListAgentsCard";
import {
  CronBody,
  CronCard,
  MonitorBody,
  MonitorCard,
  SendMessageBody,
  SendMessageCard,
  TaskStopBody,
  TaskStopCard,
  WakeBody,
  WakeCard,
  WorkflowBody,
  WorkflowCard,
  WorktreeBody,
  WorktreeCard,
  cronStatus,
  cronSummary,
  cronTitle,
  monitorStatus,
  monitorSummary,
  monitorTitle,
  reportFindingsStatus,
  reportFindingsTitle,
  ReportFindingsBody,
  ReportFindingsCard,
  sendMessageStatus,
  sendMessageSummary,
  sendMessageTitle,
  taskStopStatus,
  taskStopSummary,
  taskStopTitle,
  wakeStatus,
  wakeSummary,
  wakeTitle,
  workflowStatus,
  workflowSummary,
  workflowTitle,
  worktreeStatus,
  worktreeSummary,
  worktreeTitle,
} from "./CliCards";
import {
  TaskCreateBody,
  TaskCreateCard,
  TaskGetBody,
  TaskGetCard,
  TaskListBody,
  TaskListCard,
  TaskUpdateBody,
  TaskUpdateCard,
  TodoWriteBody,
  TodoWriteCard,
  taskCreateStatus,
  taskCreateTitle,
  taskGetStatus,
  taskGetTitle,
  taskListStatus,
  taskListTitle,
  taskUpdateStatus,
  taskUpdateTitle,
  todoWriteStatus,
  todoWriteTitle,
} from "./TaskCards";
import { ToolFileRow } from "./ToolFileRow";
import { mcpToolIcon } from "./toolIcon";
import { ToolSearchBody, ToolSearchCard, toolSearchStatus, toolSearchTitle } from "./ToolSearchCard";
import { ToolShell } from "./ToolShell";
import type { ToolRegistration } from "./types";

/**
 * 紧凑行里把摘要换成可点的路径行的工具（其余工具仍是纯文本摘要）。
 *
 * **只收真实存在的工具名**：这里是「CLI 的哪个工具读写文件」的清单，不是推测。
 * 曾经顺手加过一个 `Delete`（以为「偶尔会出现」），而 CLI 2.1.3xx 的工具集里
 * 根本没有它——凭空多一个名字只会在真出现某个同名 MCP 工具时把人误导成
 * 「这是内置的文件工具」。工具集会随版本漂移，真出现新的文件类工具时
 * `GenericCard` 会兜底（展开能看到参数），要加的是**确认过**的那一个。
 */
const FILE_ROW_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * 工具渲染注册表。
 *
 * 必须保留兜底：claude 的工具集会随版本变化（2.1.325 实测 API 侧只下发 12 个工具，
 * 且有 ToolSearch / DeferredToolPlaceholder 这类动态工具），硬编码工具清单会让新工具
 * 渲染成空白。新增工具只需在这里加一行（Card = 详细模式，Body = 展开后的正文，
 * icon/title 只给紧凑模式的一行用，取值与 Card 的标题行保持一致）。
 */
const registry: Record<string, ToolRegistration> = {
  // 模型侧的工具名是 Agent（init 里显示为 Task），两个都注册。
  Agent: { icon: IconSubagent, title: agentTitle, Card: AgentCard, Body: AgentBody },
  Task: { icon: IconSubagent, title: agentTitle, Card: AgentCard, Body: AgentBody },
  Bash: { icon: IconTerminal, title: (item, t) => toolCallTitle(item.name, t), Card: BashCard, Body: BashBody },
  // Read 单独一张卡片：兜底卡片那一行只有「读取文件」，读的是哪个文件要展开参数里的
  // JSON 才看得到。专属卡片把路径 + 体积摆在行上（点开进右侧栏）。
  Read: { icon: IconFile, title: (item, t) => toolCallTitle(item.name, t), Card: ReadCard, Body: ReadBody },
  Edit: { icon: IconWrench, title: (item, t) => toolCallTitle(item.name, t), Card: EditCard, Body: EditBody },
  // Write 的输入是 file_path/content，没有 old_string/new_string：走 EditCard 会
  // diff 构造失败、只显示一行 "File created successfully"，写入内容看不到。
  Write: { icon: IconWrench, title: (item, t) => toolCallTitle(item.name, t), Card: WriteCard, Body: WriteBody },
  // 批量编辑：入参是 edits 数组，走 Edit 的 diff 构造会拿不到行级补丁。
  MultiEdit: { icon: IconWrench, title: (item, t) => toolCallTitle(item.name, t), Card: MultiEditCard, Body: MultiEditBody },
  // 笔记本：“编辑文件”这一行与 Edit 同一套（路径 + 增删行），正文复用多段 diff。
  NotebookEdit: { icon: IconWrench, title: (item, t) => toolCallTitle(item.name, t), Card: MultiEditCard, Body: MultiEditBody },
  // 交付文件声明（后端 `ccweb mcp-ccweb` 的 present_files）：入参是文件清单，
  // 兜底卡片会把它摊成一块 JSON。轮末那张汇总卡是另一个组件（DeliveredFilesCard）。
  [PRESENT_FILES_TOOL]: { icon: IconFile, title: presentTitle, status: presentStatusOf, Card: PresentFilesCard, Body: PresentFilesBody },
  // 工具的延迟加载：入参是 `{query, max_results}`，结果是 `tool_reference` 块数组。
  // 兜底卡片会把它摊成一块 JSON，而这一行要回答的只是「查到了哪些工具」。
  ToolSearch: { icon: IconSearch, title: toolSearchTitle, status: toolSearchStatus, Card: ToolSearchCard, Body: ToolSearchBody },
  // 多会话：列出本机的子代理与对等会话（`tool_use_result.sections` 是结构化的）。
  // 兜底卡片会把 CLI 那段排版文本整段塞进来，开头一句自我说明就没有信息量。
  ListAgents: { icon: IconSubagent, title: listAgentsTitle, status: listAgentsStatus, Card: ListAgentsCard, Body: ListAgentsBodyLive },
  // 计划模式的最后一步：入参是一整份 Markdown 计划，按兜底卡片渲染等于让人读 JSON。
  ExitPlanMode: { icon: IconFileText, title: (_item, t) => t("计划", "Plan"), status: planStatus, Card: PlanCard, Body: PlanBody },
  // 模型中途的提问：实时作答在审批位置的 AskUserQuestionPanel，这张卡片只做回放
  // （问题、选项、用户的选择）。状态不复用「完成」——提问没有「运行」这回事。
  AskUserQuestion: { icon: IconChat, title: (_item, t) => t("提问", "Question"), status: askStatus, Card: AskQuestionCard, Body: AskQuestionBody },
  // Tasks API 四条：入参是任务字段、结果是「#id [status] 标题」的排版 / JSON 结构。
  // 兜底卡片把 `status: in_progress` 原样摆出来，读起来像一串日志。
  // 不另给 `summary`：标题已经把「#id + 标题」说全了。TaskCreate 的回退摘要
  // （`toolSummary` 给的 subject）会被 `ToolCardHost` 的「摘要与标题重复」判据吞掉；
  // 另外两条回退摘要只给 `#id` 或 `#id · status`，与标题里的中文状态撞不上、会挂成
  // 一串多余的 `#1 · in_progress` —— 留空。
  TaskCreate: {
    icon: IconChecklist,
    title: taskCreateTitle,
    status: taskCreateStatus,
    Card: TaskCreateCard,
    Body: TaskCreateBody,
  },
  TaskUpdate: {
    icon: IconChecklist,
    title: taskUpdateTitle,
    summary: () => "",
    status: taskUpdateStatus,
    Card: TaskUpdateCard,
    Body: TaskUpdateBody,
  },
  TaskGet: {
    icon: IconChecklist,
    title: taskGetTitle,
    summary: () => "",
    status: taskGetStatus,
    Card: TaskGetCard,
    Body: TaskGetBody,
  },
  TaskList: {
    icon: IconChecklist,
    title: taskListTitle,
    status: taskListStatus,
    Card: TaskListCard,
    Body: TaskListBody,
  },
  // 整份快照任务清单：CLI 自带 TodoWrite 与 ccweb MCP 的替代工具 todo_write。
  // 入参是一整份 todos 数组，兜底卡片会把它当成 JSON 代码块铺开；这里按任务行渲染，
  // 标题与摘要都不再重复显示 `[N]`（标题已带项数）。
  TodoWrite: {
    icon: IconChecklist,
    title: todoWriteTitle,
    summary: () => "",
    status: todoWriteStatus,
    Card: TodoWriteCard,
    Body: TodoWriteBody,
  },
  "mcp__ccweb__todo_write": {
    icon: IconChecklist,
    title: todoWriteTitle,
    summary: () => "",
    status: todoWriteStatus,
    Card: TodoWriteCard,
    Body: TodoWriteBody,
  },
  // 唤醒：`{delaySeconds, reason, prompt, noop}` + `{scheduledFor, clampedDelaySeconds}`。
  // 兜底卡片会把它摊成花括号 JSON，而这一步的意义只有「多久后唤醒、为什么」。
  ScheduleWakeup: {
    icon: IconClock,
    title: wakeTitle,
    summary: wakeSummary,
    status: wakeStatus,
    Card: WakeCard,
    Body: WakeBody,
  },
  // 会话内定时任务（CLI 自己的，不是本项目的 `schedule_*` 服务）。
  CronCreate: { icon: IconClock, title: cronTitle, summary: cronSummary, status: cronStatus, Card: CronCard, Body: CronBody },
  CronList: { icon: IconClock, title: cronTitle, status: cronStatus, Card: CronCard, Body: CronBody },
  CronDelete: { icon: IconClock, title: cronTitle, status: cronStatus, Card: CronCard, Body: CronBody },
  // 后台任务的监视与停止。
  Monitor: {
    icon: IconMonitor,
    title: monitorTitle,
    summary: monitorSummary,
    status: monitorStatus,
    Card: MonitorCard,
    Body: MonitorBody,
  },
  TaskStop: {
    icon: IconStop,
    title: taskStopTitle,
    summary: taskStopSummary,
    status: taskStopStatus,
    Card: TaskStopCard,
    Body: TaskStopBody,
  },
  // 工作流脚本：整份 JS 在 `script` 里，名字与 meta 说明才是「这一步在干什么」。
  Workflow: {
    icon: IconTarget,
    title: workflowTitle,
    summary: workflowSummary,
    status: workflowStatus,
    Card: WorkflowCard,
    Body: WorkflowBody,
  },
  // 给子代理 / 对等会话发消息：结果是 `{"success":true,"pin":{…}}` 一整块 JSON，
  // 读者要的是收件人 + 结果（恢复 / 排队 / 失败原因）。
  SendMessage: {
    icon: IconSend,
    title: sendMessageTitle,
    summary: sendMessageSummary,
    status: sendMessageStatus,
    Card: SendMessageCard,
    Body: SendMessageBody,
  },
  // 审查结论上报：`findings` 是带 file/line/severity/verdict 的结构化列表，兜底卡片
  // 会把它摊成一坨 JSON、结果只剩 `1 finding reported.`。
  ReportFindings: {
    icon: IconAlert,
    title: reportFindingsTitle,
    status: reportFindingsStatus,
    Card: ReportFindingsCard,
    Body: ReportFindingsBody,
  },
  // 工作树进出（本仓库约定 18 禁止开分支 / 建 worktree，但别的项目 / 用户明说时会用）。
  EnterWorktree: {
    icon: IconGitBranch,
    title: worktreeTitle,
    summary: worktreeSummary,
    status: worktreeStatus,
    Card: WorktreeCard,
    Body: WorktreeBody,
  },
  ExitWorktree: {
    icon: IconGitBranch,
    title: worktreeTitle,
    summary: worktreeSummary,
    status: worktreeStatus,
    Card: WorktreeCard,
    Body: WorktreeBody,
  },
};

/**
 * 本项目另外三组 MCP 服务：联网（搜索 / 抓取）、Office（五个）、自动化任务（三个）。
 *
 * 与内置浏览器同一套理由（全名登记、不按前缀猜服务名）：别的 MCP 服务也有
 * `web_search` / `office_render` 这类同名工具，参数形状不同。
 *
 * 这三组的结果是**后端拼好的文本**（CLI 不转发 MCP 的结构化载荷，实测 1430 条里
 * 0 条带 `structuredContent`），所以卡片要靠 `lib/webTools` / `lib/officeTools`
 * 解析那几段固定文案，**认不出就退回原文**——别让后端改一句措辞就把卡片变空白。
 */
registry[WEB_SEARCH_TOOL] = {
  icon: IconGlobe,
  title: webTitle,
  // 查询串 / 地址摆上步骤行：MCP 的摘要默认清空，而这里那串恰恰是唯一有信息量的字段。
  summary: webSummary,
  Card: WebSearchCard,
  Body: WebBody,
};
registry[WEB_FETCH_TOOL] = {
  icon: IconGlobe,
  title: webTitle,
  summary: webSummary,
  Card: WebFetchCard,
  Body: WebBody,
};

for (const name of Object.values(OFFICE_TOOLS)) {
  const env = name === OFFICE_TOOLS.env;
  registry[name] = {
    icon: env ? IconFile : IconWrench,
    title: officeTitle,
    status: officeStatus,
    // 入参里的 `path` 就是磁盘上那个文件：与 `Read` / `Write` 同一条「路径可点」需求。
    filePath: officePathOf,
    Card: env ? OfficeEnvCard : OfficeCard,
    Body: OfficeBody,
  };
}

for (const name of Object.values(SCHEDULE_TOOLS)) {
  registry[name] = {
    icon: IconClock,
    title: scheduleTitle,
    summary: scheduleSummary,
    Card: ScheduleCard,
    Body: ScheduleBody,
  };
}

/**
 * 内置生图两个工具（`ccweb-image` 的 generate_image / edit_image）：全名登记，
 * 与内置浏览器同一理由——别的 MCP 服务也可能有同名工具。
 */
for (const name of Object.values(IMAGE_TOOLS)) {
  registry[name] = {
    icon: IconImage,
    title: imageTitle,
    summary: imageSummary,
    status: imageStatus,
    Card: ImageCard,
    Body: ImageBody,
  };
}

// 时间线：五个工具各走自己的卡片——tree / read / pull 按结构化结果渲染，
// timeline_tasks 用进度回执卡（进度前后变化 + 本次更新任务）。认不出的结果都退回原文。
registry[TIMELINE_TOOLS.tree] = {
  icon: IconTimeline,
  title: timelineTreeTitle,
  status: timelineTreeStatus,
  Card: TimelineTreeCard,
  Body: TimelineTreeBody,
};
registry[TIMELINE_TOOLS.read] = {
  icon: IconTimeline,
  title: timelineReadTitle,
  status: timelineReadStatus,
  Card: TimelineReadCard,
  Body: TimelineReadBody,
};
registry[TIMELINE_TOOLS.pull] = {
  icon: IconTimeline,
  title: timelinePullTitle,
  status: timelinePullStatus,
  Card: TimelinePullCard,
  Body: TimelinePullBody,
};
registry[TIMELINE_TOOLS.tasks] = {
  icon: IconTimeline,
  title: timelineTaskTitle,
  status: timelineTaskStatus,
  Card: TimelineTaskCard,
  Body: TimelineTaskBody,
};
registry[TIMELINE_TOOLS.reply] = {
  icon: IconTimeline,
  title: timelineReplyTitle,
  status: timelineReplyStatus,
  Card: TimelineReplyCard,
  Body: TimelineReplyBody,
};

// 历史会话搜索 / 读取（`ccweb` 的 session_search / session_read）：全名登记，
// 结果按固定文案解析成会话 / 消息列表，认不出退回原文。
registry[SESSION_TOOLS.search] = {
  icon: IconSearch,
  title: sessionSearchTitle,
  summary: sessionSearchSummary,
  status: sessionSearchStatus,
  Card: SessionSearchCard,
  Body: SessionSearchBody,
};
registry[SESSION_TOOLS.read] = {
  icon: IconHistory,
  title: sessionReadTitle,
  summary: sessionReadSummary,
  status: sessionReadStatus,
  Card: SessionReadCard,
  Body: SessionReadBody,
};

/**
 * 内置浏览器的十个工具：全名登记，共用同一张卡片。
 *
 * 全名写死在这里（而不是拆 `mcp__ccweb-browser__` 前缀动态判断）有两个原因：
 * 注册表的键本来就是全名（`PRESENT_FILES_TOOL` 也是这么登记的）；而**别的 MCP 服务
 * 也有同名工具**——Playwright 插件的 `browser_click` 参数形状完全不同，按前缀匹配会
 * 把它也认成自家的，卡片就会渲染出一堆空字段。
 *
 * 短名清单在 `lib/browserTools.BROWSER_TOOLS`，与后端 `browser_schema.go` 一一对应。
 */
for (const tool of BROWSER_TOOLS) {
  registry[`${BROWSER_TOOL_PREFIX}${tool}`] = {
    icon: IconMonitor,
    title: browserTitle,
    // 摘要只给「说得清的那几个字段」（`点击元素 e3` / `打开网页 example.com`）：
    // 其余 MCP 调用仍是空串（`ToolCardHost` 下面那行的默认口径）。
    summary: browserSummary,
    // 截图写的是磁盘上一个文件、`browser_open` 也可能打开工作区里的本地文件：
    // 交给 `ToolFileRow`（体积 + 点开），而不是把路径当普通摘要摆着。
    filePath: browserFilePath,
    Card: BrowserCard,
    Body: BrowserBody,
  };
}

for (const tool of TERMINAL_TOOLS) {
  registry[`${TERMINAL_TOOL_PREFIX}${tool}`] = {
    icon: IconTerminal,
    title: terminalTitle,
    summary: terminalSummary,
    Card: TerminalCard,
    Body: TerminalBody,
  };
}

/**
 * 工具卡片入口。
 *
 * `dense` 只影响外壳：一行标题 + 点开正文。正文与详细模式是同一份实现，
 * 所以紧凑行展开后不会出现第二个标题、也不会丢任何信息。
 */
export function ToolCardHost({ item, dense = false }: { item: ToolItem; dense?: boolean }) {
  const t = useT();
  const reg = registry[item.name];

  if (!dense) return reg ? <reg.Card item={item} /> : <GenericCard item={item} />;

  // 未注册的工具同样走 `toolCallTitle`：`Read` / `Grep` 这些有中文名的工具不该
  // 因为「没自己的卡片」就在紧凑行里露出英文原名，而只认得出名字的那些要有
  // 「调用工具」前缀（见 `lib/tools.toolCallTitle`）。
  const title = reg ? reg.title(item, t) : toolCallTitle(item.name, t);
  // 图标：注册过的用自己的；没注册的 MCP 工具看 `mcpToolIcon`（联网 / 浏览器 / 自动化
  // 各有专属一枚），都没有才回扳手。
  const Icon = reg?.icon ?? mcpToolIcon(item.name) ?? IconWrench;
  // 文件类工具的摘要就是路径：放进可点的 `ToolFileRow`（带体积与增删行），
  // 否则紧凑模式下这一行只显示一串点了没反应的绝对路径。注册项也可以自己交出
  // 一个路径（`browser_screenshot` 存的那张图），两路合并到同一个判断里。
  const filePath = FILE_ROW_TOOLS.has(item.name) ? toolPathOf(item.input) : (reg?.filePath?.(item) ?? "");
  // MCP 调用只报工具名、不报参数：`mcp__ccweb-web__web_fetch` 后面再挂一串
  // `· {"query":"…"}` 既读不出什么，还把这一行剩下的宽度全占了。工具名本身
  // 已经说明这一步在调用谁（`toolLabel` 去掉 `mcp__<服务>__` 前缀）。
  // 注册项显式给了 `summary` 的例外（内置浏览器：`点击元素 ref e3` 说得清这一步）。
  const summary = reg?.summary?.(item) ?? (item.name.startsWith("mcp__") ? "" : toolSummary(item));
  const fileDiff = filePath !== "" ? fileToolDiff(item) : null;
  const reviewable = fileDiff !== null && !item.isError;
  const diffRef = reviewable ? { toolUseId: item.toolUseId, itemId: item.id } : undefined;
  return (
    <ToolShell
      item={item}
      dense
      icon={<Icon size={13} />}
      title={title}
      subtitle={
        filePath !== ""
          ? (
              <ToolFileRow
                path={filePath}
                diff={fileDiff}
                diffRef={diffRef}
                reviewable={reviewable}
                settled={item.doneAt !== undefined}
              />
            )
          : // 摘要与标题说的是同一件事时不再重复一遍。两条都认：完全相等（老口径），
            // 以及「标题 = 角色前缀 + 摘要」（`调用工具 web_fetch` / `创建子智能体 审查后端`
            // ——摘要就是后面那半截）。前缀与摘要之间**必须有一个空格**，否则
            // `运行命令` 会把摘要 `命令` 也当成重复吞掉。
            summary === "" || summary === title || title.endsWith(` ${summary}`)
            ? ""
            : summary
      }
      status={reg?.status?.(item, t)}
      titleHint={item.name.startsWith("mcp__") ? item.name : undefined}
    >
      {reg ? <reg.Body item={item} /> : <GenericBody item={item} />}
    </ToolShell>
  );
}
