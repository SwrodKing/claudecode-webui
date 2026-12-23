// 工具卡片的「一行摘要」与分组统计。
//
// 「紧凑」模式下每个工具调用只占一行（图标 + 工具名 + 摘要 + 状态），
// 摘要必须从工具入参里挑出最有信息量的那个字段：命令、文件路径、URL、搜索词。
// 工具集会随 CLI 版本漂移，所以这里必须对未知工具兜底，不能返回空行——
// 空行等于用户看不出这一步做了什么。
import type { ToolItem } from "./model";

/** 摘要的长度上限：真正截断由 CSS 做，这里只防止把整段文件内容塞进 DOM。 */
const SUMMARY_MAX = 160;

/**
 * 工具名的人话标题：紧凑行与卡片标题共用这一份。
 *
 * 中文给「在做什么」——一行 `Bash` 对着中文界面什么也说明不了；英文**原样回工具名**
 * （`Bash` / `Read` 就是最短的说明，翻成 "Run command" 反而和官方文档对不上）。
 * 未收录的工具（CLI 版本漂移带来的新工具、MCP 的 `mcp__server__tool`）只剩一个名字，
 * 读者看不出这一行是「模型调了一个工具」还是别的东西，所以加「调用工具」前缀
 * （`toolCallTitle`）；绝不返回空串：标题空了整行看起来就只剩一个摘要，分不出这步
 * 在干什么。名字表只收「工具语义稳定」的那些，别把 MCP 工具名往里塞。
 *
 * **读写类只有两个字**（读取 / 编辑 / 写入 / 删除）：这些工具后面紧跟着文件路径，
 * 而 `读取文件 backend/…` 里的「文件」是重复的（路径自己就说清了），多出来的两个字
 * 直接从路径的可显示宽度里扣。组头（`lib/process` 的「已读取文件」）与
 * 思考行（`ThinkingBlock` 的「思考」）同理——那是同一件事的另一种说法。
 */
const TOOL_LABELS: Record<string, string> = {
  Read: "读取",
  NotebookRead: "读取",
  Write: "写入",
  Edit: "编辑",
  MultiEdit: "编辑",
  NotebookEdit: "编辑",
  LS: "列出目录",
  Glob: "查找文件",
  Grep: "搜索内容",
  Bash: "运行命令",
  BashOutput: "读取命令输出",
  KillShell: "结束命令",
  KillBash: "结束命令",
  WebSearch: "搜索网页",
  WebFetch: "访问网页",
  // 工具的延迟加载机制（2.1.325 起，MCP 工具默认藏在它后面，见坑库
  // search-browser-oauth）。它本身是内置工具、语义稳定，实测本机转录里有 32 次调用；
  // 不收录时标题是「调用工具 ToolSearch」——那一行看起来像「调了个叫 ToolSearch 的
  // 外部工具」，而这其实是模型在**找工具**。摘要留空，见 `rawToolSummary` 的同名分支。
  ToolSearch: "查找工具",
  Skill: "调用技能",
  TodoWrite: "更新计划",
  TaskCreate: "新建任务",
  TaskUpdate: "更新任务",
  TaskList: "列出任务",
  TaskGet: "查看任务",
  // 多会话：列出本机的子代理与对等会话（`SendMessage` 那套「名字 + 6 位 ref」的来源）。
  // 不收录时标题是「调用工具 ListAgents」——读起来像在调一个叫 ListAgents 的外部工具。
  ListAgents: "列出子代理",
  // 后台任务：`task_id` 由启动那次调用给出（后台命令 / 后台子代理都算）。
  // `KillShell` / `KillBash` 是它的旧名（CLI 自己的别名表把它映射到 TaskStop）。
  TaskStop: "结束任务",
  // 多会话的另一半：给某个子代理 / 对等会话发消息（名字来自 `ListAgents`）。
  SendMessage: "发送消息",
  // 计划模式的前半截。`ExitPlanMode` 有自己的卡片（标题「计划」），进入这一步没有，
  // 不收录时那一行是「调用工具 EnterPlanMode」——像在调一个外部的同名工具。
  EnterPlanMode: "进入计划模式",
  // 工作树（本仓库约定 18 禁止开分支建 worktree，但别的项目 / 用户明说时会用到）。
  EnterWorktree: "进入工作树",
  ExitWorktree: "退出工作树",
  // **CLI 自己的定时任务**，与本项目的 `schedule_*` MCP 服务（`MCP_TOOL_LABELS` 那三个）
  // 不是一回事：那三个在设置页有界面、落 `schedules.json`，这三个只活在 CLI 会话里。
  // 所以这边写「定时任务」，与那边的「自动化任务」区分开。
  CronCreate: "新建定时任务",
  CronDelete: "删除定时任务",
  CronList: "列出定时任务",
  // `/loop` 的动态唤醒：给「下一次自己」定个闹钟，不是定时任务。
  ScheduleWakeup: "安排下次唤醒",
  // 工作流：脚本编排一批子代理，后台跑完再发 `task-notification`。
  Workflow: "运行工作流",
  // 代码审查结果上报（`findings` 数组交给宿主 UI 渲染，正文里不再重复一遍）。
  ReportFindings: "报告审查结果",
  // 后台监视器：脚本每输出一行算一个事件（`tail -f` 那类长跑命令）。
  Monitor: "监视后台输出",
  // 桌面 / 手机推送：模型主动「戳一下」用户。
  PushNotification: "发送提醒",
  // CLI 内置的 MCP 资源读取（与上面本项目那三组 MCP **服务**无关，这里读的是 MCP
  // 服务器暴露的资源）。语义由名字直接给出，不存在猜错的风险。
  WaitForMcpServers: "等待 MCP 服务",
  ListMcpResourcesTool: "列出 MCP 资源",
  ReadMcpResourceTool: "读取 MCP 资源",
  ReadMcpResourceDirTool: "读取 MCP 资源目录",
  // Windows 上的 shell 工具（NAS 上不会出现；从别处同步来的转录里可能有）。
  PowerShell: "运行命令",
  // claude.ai 的 design-system 项目（读 / 改）。它出现在本机 `ToolSearch` 的
  // `tool_reference` 清单里，所以是这一版真的会下发的工具；不过要有 claude.ai 登录
  // 才真能用，多数会话里它一直躺在延迟工具名单里。
  DesignSync: "同步设计系统",
};

/**
 * MCP 工具的**短名** → 中文显示名（`mcp__ccweb-web__web_search` → `web_search` → 「联网搜索」）。
 *
 * 为什么单列一张表而不是塞进 `TOOL_LABELS`：那张表是「CLI 内置工具」的清单
 * （收录门槛是「确认过那一版真的存在」），MCP 工具是用户装的服务，名字不归我们定义。
 * 与 `lib/process.MCP_CATEGORY` 同一条思路，**只收语义明确的那些**：
 *
 *   - `web_search` / `web_fetch` 是内置 `WebSearch` / `WebFetch` 的替代品（会话里甚至用
 *     `--disallowedTools WebSearch,WebFetch` 把它们换掉，见坑库 search-browser-oauth）；
 *   - `ccweb-browser` 那一组是本项目自己的服务（`backend/cmd/ccweb/mcpbrowser*.go`），
 *     工具名与行为一一对应，不存在「同名不同义」的风险。
 *
 * 不收的照旧显示短名（`调用工具 stat`）：第三方服务里名字像不代表行为像，
 * 猜错会让标题写一句假话。
 */
const MCP_TOOL_LABELS: Record<string, string> = {
  web_search: "联网搜索",
  web_fetch: "网页抓取",
  // 内置浏览器（`MCP_TOOL_LABELS` 的收录理由见上）。动词开头，读起来是「这一步在做什么」。
  browser_open: "打开网页",
  browser_close: "关闭浏览器",
  browser_click: "点击元素",
  browser_type: "填写输入",
  browser_press: "按键",
  browser_screenshot: "网页截图",
  browser_snapshot: "页面快照",
  browser_text: "读取网页正文",
  browser_eval: "执行页面脚本",
  browser_status: "浏览器状态",
  // 自动化任务的三个工具（与 `present_files` 同在 `ccweb` 服务下）。
  schedule_list: "列出自动化任务",
  schedule_create: "新建自动化任务",
  schedule_edit: "修改自动化任务",
  // 历史会话搜索 / 读取（同在 `ccweb` 服务下）。
  session_search: "搜索历史会话",
  session_read: "读取历史会话",
  // 时间线关闭时替代 CLI 内置任务清单的整份快照工具（同在 `ccweb` 服务下）。
  todo_write: "更新任务清单",
  // 内置 Office（`backend/cmd/ccweb/mcpoffice.go` 的常量表，五个一个不多一个不少）。
  // 同样是本项目自己的服务：工具名与行为一一对应，不存在同名不同义的风险。
  // 名字要能把「生成」与「看」分开：模型与用户都会以为 render 能产文件，
  // 而它只把**已有**文件渲染成图片。会产出文件的只有 office_create。
  office_create: "生成 Office 文档",
  office_render: "渲染文档预览",
  office_convert: "转换文档格式",
  office_recalculate: "重算表格公式",
  office_env: "检查 Office 环境",
  // 内置生图（`ccweb-image`）：与上面几组同一档，本项目自己的服务。
  generate_image: "生成图片",
  edit_image: "编辑图片",
  // 时间线（`ccweb-timeline`）：持久任务树与进度。
  timeline_tree: "创建或选择任务树",
  timeline_tasks: "更新任务进度",
  timeline_pull: "检查剩余任务",
  timeline_read: "读取任务树",
  timeline_reply: "回复时间线讨论",
  // 持久终端（ccweb-terminal）：在侧栏可见终端里跑长命令 / 交互式程序。
  terminal_open: "打开持久终端",
  terminal_send: "向终端发送",
  terminal_read: "读取终端输出",
  terminal_list: "列出持久终端",
  terminal_close: "关闭持久终端",
};

/**
 * 工具显示名；`t` 就是 `useT()` 给的那个（中文 / 英文双串）。
 *
 * **MCP 工具默认只留最后一段**（`mcp__ccweb-web__web_fetch` → `web_fetch`）：整串前缀
 * `mcp__<服务>__` 占掉标题几乎全部宽度，而「哪一步在做什么」看的是工具名本身。
 * 完整名字留在卡片的 `title` 悬停里（见 `ToolCardHost`），需要时仍查得到归属。
 * 语义明确的那些（`MCP_TOOL_LABELS`）给中文名：`联网搜索` / `网页抓取` / `点击元素` /
 * `新建自动化任务`——叫 `web_search` / `browser_click` 只让人多猜一层。
 *
 * 子代理列表那一行（`lib/subagents.subagentLastAction` / `subagentProgressLine`）
 * 也走这一份：组件把 `(name) => toolLabel(name, t)` 传进去，所以「此刻在做什么」
 * 里的工具名和主流程一致（`运行命令 · …` / `网页抓取 · …`）。纯函数单测不传
 * `labelTool` 时仍回退短名。
 */
export function toolLabel(name: string, t: (zh: string, en?: string) => string): string {
  if (name.startsWith("mcp__")) {
    const short = mcpShortName(name);
    const zh = MCP_TOOL_LABELS[short];
    // 英文界面回短名（`web_search` 就是最短说明，与内置 `Bash` / `Read` 同一条口径）。
    return zh ? t(zh, short) : short;
  }
  const zh = TOOL_LABELS[name];
  return zh ? t(zh, name) : name;
}

/**
 * 紧凑行 / 卡片标题上真正渲染的那一份：**只给「光秃秃一个名字」的工具补前缀**。
 *
 * 收录过的工具（`TOOL_LABELS`）自己就是一句人话（`运行命令` / `读取` / `编辑`），
 * 再加「调用工具」只是同义重复，还从后面的摘要里扣掉四个字的宽度。而 MCP 工具
 * 与 CLI 版本漂移带来的新工具只剩下一个裸名字（`web_fetch` / `SomeFutureTool`），
 * 读者看不出这一行是「模型调用了某个工具」。所以规则是：
 *   - 内置收录过 → 原样（`toolLabel`）；
 *   - MCP 收录过短名 → 也原样（`联网搜索` 同样是「在做什么」，不是术语）；
 *   - 其余 MCP / 未收录 → `调用工具 web_fetch`。
 * 英文同理（`Call tool web_fetch`）——`Bash` / `Read` 在英文界面上本来就是最短说明。
 */
export function toolCallTitle(name: string, t: (zh: string, en?: string) => string): string {
  const known = name.startsWith("mcp__")
    ? MCP_TOOL_LABELS[mcpShortName(name)] !== undefined
    : TOOL_LABELS[name] !== undefined;
  const label = toolLabel(name, t);
  return known ? label : `${t("调用工具", "Call tool")} ${label}`;
}

/** `mcp__<服务>__<工具>` 的最后一段；不是这个形状时原样返回。 */
export function mcpShortName(name: string): string {
  const parts = name.split("__");
  return parts.length >= 3 ? (parts[parts.length - 1] || name) : name;
}

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function firstLine(s: string): string {
  const i = s.indexOf("\n");
  return (i >= 0 ? s.slice(0, i) : s).trim();
}

function fields(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

/**
 * 紧凑模式下工具行标题后面那串摘要。未知工具回落到「第一个字符串参数」。
 *
 * 出口统一截断：`Bash` 的整条命令、`ExitPlanMode` 的计划首行、`Grep` 的模式都是
 * 用户/模型给的原文，一条 `python -c "…"` 能有几万字符——CSS 的 truncate 只是视觉
 * 截断，文本照样整段进 DOM 与可访问性树。
 */
export function toolSummary(item: ToolItem): string {
  return clip(rawToolSummary(item));
}

function rawToolSummary(item: ToolItem): string {
  const input = fields(item.input);
  const path = text(input.file_path) || text(input.path) || text(input.notebook_path);

  switch (item.name) {
    case "Bash":
    case "BashOutput":
    case "PowerShell":
      // `description` 是模型自己写的「这条命令在做什么」，比命令首行可读得多：
      // 命令常是 `cd … && grep -rn …` 这种一开始看不出目的的长链，而摘要就是
      // 这一步的意图。没带 description 时才退回命令首行（本机 966 条 Bash 调用里
      // 918 条带它，老版本/部分中转会缺）。命令本体在展开的正文里照旧完整可见。
      return text(input.description) || firstLine(text(input.command));
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return path;
    case "LS":
      return path || ".";
    case "Glob":
    case "Grep":
      return join(text(input.pattern), path);
    case "WebFetch":
      return text(input.url);
    case "WebSearch":
      return text(input.query);
    case "Agent":
    case "Task":
      return text(input.description) || firstLine(text(input.prompt));
    // Tasks API：标题是这里的全部信息（结果里的 id 不占摘要位）。
    case "TaskCreate":
      return text(input.subject) || text(input.description);
    case "TaskUpdate":
      return join(text(input.taskId) ? `#${text(input.taskId)}` : "", text(input.status));
    case "TaskGet":
      return text(input.taskId) ? `#${text(input.taskId)}` : "";
    case "TaskList":
      return "";
    // 工具的延迟加载：**摘要留空**。标题已经写了「查找到 N 个工具」，而 query 是模型
    // 自己拼的检索式（`select:Read,Bash,Edit,…` 常常几十个名字），挂在步骤行上会把
    // 整行占满还读不出结论。以前它靠兜底分支漏出来（入参里只有一个字符串参数），
    // 那是巧合而不是设计。要看原始 query 就展开卡片——卡片上现在只留清单，
    // 真正的排障入口是兜底卡片的参数块。
    case "ToolSearch":
      return "";
    // 计划模式：一行摘要取计划里第一句正文（跳过 Markdown 标题）。
    case "ExitPlanMode": {
      const plan = text(input.plan);
      const line = plan
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l !== "" && !l.startsWith("#"));
      return line ?? firstLine(plan);
    }
    case "TodoWrite":
    case "mcp__ccweb__todo_write": {
      const todos = Array.isArray(input.todos) ? input.todos : [];
      return todos.length > 0 ? `[${todos.length}]` : "";
    }
    case "Skill":
      return text(input.skill) || text(input.command);
    // 提问：摘要取第一道题的正文（一次调用可能问 2–4 道题）。
    case "AskUserQuestion": {
      const first = Array.isArray(input.questions) ? input.questions[0] : undefined;
      return first && typeof first === "object" ? text((first as Record<string, unknown>).question) : "";
    }
    // 工作流：**绝不能走兜底**。它的第一个字符串参数是 `script`，整份 JS 脚本会被
    // 截成 160 个字符的乱码贴在步骤行上。名字 → 标题 → 说明，三档都空时留白。
    case "Workflow": {
      return text(input.name) || text(input.title) || text(input.description);
    }
    // 审查结果：`findings` 是数组，兜底会返回 `level`（`high`）——那不是结论的数量。
    case "ReportFindings": {
      const findings = Array.isArray(input.findings) ? input.findings.length : 0;
      return findings > 0 ? `[${findings}]` : text(input.level);
    }
    // 发消息：兜底会取第一个字符串参数 `to`（收件人），读者却看不出「发了什么」。
    // 收件人 + 一句话摘要，与 `ListAgents` 那一行的 `名字 + 6 位 ref` 对得上。
    case "SendMessage":
      return join(text(input.to), text(input.summary) || firstLine(text(input.message)));
    // 新建定时任务：兜底会取第一个字符串参数 `cron`（`0 9 * * *`）——读者要从五个
    // 字段反推「几点跑什么」，而真正要说的是那条 prompt。与 `TaskCreate` 同一口径。
    case "CronCreate":
      return firstLine(text(input.prompt));
    default:
      return fallback(input);
  }
}

function join(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return `${a} · ${b}`;
}

/**
 * 未知工具的兜底摘要：第一个字符串参数 → 数组参数的长度 → 紧凑 JSON。
 * Write 之类的长内容已经在上面按工具名处理掉了，这里只是最后一道门帘。
 */
function fallback(input: Record<string, unknown>): string {
  const values = Object.values(input);
  for (const value of values) {
    const s = text(value);
    if (s) return clip(firstLine(s));
  }
  for (const value of values) {
    if (Array.isArray(value) && value.length > 0) return `[${value.length}]`;
  }
  if (values.length === 0) return "";
  try {
    return clip(JSON.stringify(input) ?? "");
  } catch {
    return "";
  }
}

function clip(s: string): string {
  return s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX)}…` : s;
}
