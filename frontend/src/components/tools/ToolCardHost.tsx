import type { ToolItem } from "../../lib/model";
import { IconChat, IconFile, IconFileText, IconSearch, IconSubagent, IconTerminal, IconWrench } from "../common/Icons";
import { useT } from "../../lib/i18n";
import { toolCallTitle, toolSummary } from "../../lib/tools";
import { fileToolDiff } from "../../lib/diff";
import { toolPathOf } from "../../lib/filePath";
import { PRESENT_FILES_TOOL } from "../../lib/deliveries";
import { AgentBody, AgentCard, agentTitle } from "./AgentCard";
import { AskQuestionBody, AskQuestionCard, askStatus } from "./AskQuestionCard";
import { BashBody, BashCard } from "./BashCard";
import { EditBody, EditCard } from "./EditCard";
import { GenericBody, GenericCard } from "./GenericCard";
import { PlanBody, PlanCard, planStatus } from "./PlanCard";
import { PresentFilesBody, PresentFilesCard, presentStatusOf, presentTitle } from "./PresentFilesCard";
import { ReadBody, ReadCard, MultiEditBody, MultiEditCard } from "./ReadCard";
import { WriteBody, WriteCard } from "./WriteCard";
import { ListAgentsBodyLive, ListAgentsCard, listAgentsStatus, listAgentsTitle } from "./ListAgentsCard";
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
};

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
  // 否则紧凑模式下这一行只显示一串点了没反应的绝对路径。
  const filePath = FILE_ROW_TOOLS.has(item.name) ? toolPathOf(item.input) : "";
  // MCP 调用只报工具名、不报参数：`mcp__ccweb-web__web_fetch` 后面再挂一串
  // `· {"query":"…"}` 既读不出什么，还把这一行剩下的宽度全占了。工具名本身
  // 已经说明这一步在调用谁（`toolLabel` 去掉 `mcp__<服务>__` 前缀）。
  const summary = item.name.startsWith("mcp__") ? "" : toolSummary(item);
  return (
    <ToolShell
      item={item}
      dense
      icon={<Icon size={13} />}
      title={title}
      subtitle={
        filePath !== ""
          ? <ToolFileRow path={filePath} diff={fileToolDiff(item)} settled={item.doneAt !== undefined} />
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
