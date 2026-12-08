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
};

/**
 * 工具显示名；`t` 就是 `useT()` 给的那个（中文 / 英文双串）。
 *
 * **MCP 工具只留最后一段**（`mcp__ccweb-web__web_fetch` → `web_fetch`）：整串前缀
 * `mcp__<服务>__` 占掉标题几乎全部宽度，而「哪一步在做什么」看的是工具名本身。
 * 完整名字留在卡片的 `title` 悬停里（见 `ToolCardHost`），需要时仍查得到归属。
 * 与 `lib/subagents.subagentLastAction` 同一套口径——两处各写一份必然对不上。
 */
export function toolLabel(name: string, t: (zh: string, en?: string) => string): string {
  if (name.startsWith("mcp__")) return mcpShortName(name);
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
 *   - 收录过 → 原样（`toolLabel`）；
 *   - MCP / 未收录 → `调用工具 web_fetch`。
 * 英文同理（`Call tool web_fetch`）——`Bash` / `Read` 在英文界面上本来就是最短说明。
 */
export function toolCallTitle(name: string, t: (zh: string, en?: string) => string): string {
  const known = !name.startsWith("mcp__") && TOOL_LABELS[name] !== undefined;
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
    case "TodoWrite": {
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
