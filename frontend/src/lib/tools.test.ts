import { describe, expect, it } from "vitest";
import type { ToolItem } from "./model";
import { toolCallTitle, toolLabel, toolSummary } from "./tools";

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "Bash",
    input: {},
    ...over,
  };
}

describe("toolSummary", () => {
  it("Bash 优先用模型写的 description，没有才退回命令首行", () => {
    // 命令常是 `cd … && grep …` 这种看不出目的的长链；description 才是这一步的意图。
    expect(toolSummary(tool({ input: { command: "ls -la /tmp\necho done", description: "看看临时目录" } }))).toBe(
      "看看临时目录",
    );
    // 没有 description（老版本 / 部分中转）时退回命令首行：多行脚本只显示第一行。
    expect(toolSummary(tool({ input: { command: "ls -la /tmp\necho done" } }))).toBe("ls -la /tmp");
    // 空串按「没给」处理，不能渲染成一行空白。
    expect(toolSummary(tool({ input: { command: "make test", description: "   " } }))).toBe("make test");
  });

  it("文件类工具显示路径", () => {
    expect(toolSummary(tool({ name: "Read", input: { file_path: "/w/a.md" } }))).toBe("/w/a.md");
    expect(toolSummary(tool({ name: "Write", input: { file_path: "/w/b.md", content: "很长很长的正文" } }))).toBe("/w/b.md");
    expect(toolSummary(tool({ name: "Edit", input: { file_path: "/w/c.ts" } }))).toBe("/w/c.ts");
  });

  // 提问的行摘要要能看出「问了什么」：给数组长度没有任何信息量（兜底会返回 [2]）。
  it("AskUserQuestion 取第一道题的正文", () => {
    expect(
      toolSummary(
        tool({
          name: "AskUserQuestion",
          input: { questions: [{ question: "用哪个数据库？" }, { question: "要哪些章节？" }] },
        }),
      ),
    ).toBe("用哪个数据库？");
    expect(toolSummary(tool({ name: "AskUserQuestion", input: { questions: [] } }))).toBe("");
  });

  it("Glob 给「模式 · 路径」", () => {
    expect(toolSummary(tool({ name: "Glob", input: { pattern: "**/*.ts", path: "src" } }))).toBe("**/*.ts · src");
  });

  it("Agent 用任务描述，没有描述才退回 prompt 首行", () => {
    expect(toolSummary(tool({ name: "Agent", input: { description: "查依赖", prompt: "ignored" } }))).toBe("查依赖");
    expect(toolSummary(tool({ name: "Agent", input: { prompt: "第一行\n第二行" } }))).toBe("第一行");
  });

  // 工作流的第一个字符串参数是 `script`：走兜底的话，整份 JS 脚本的头 160 个字符会
  // 贴在步骤行上——那是一段读不出结论的代码。
  it("Workflow 取名字 / 标题 / 说明，绝不吐脚本", () => {
    const script = "export const meta = { name: 'review' };\nconst a = await agent('…');";
    expect(toolSummary(tool({ name: "Workflow", input: { script, name: "代码审查" } }))).toBe("代码审查");
    expect(toolSummary(tool({ name: "Workflow", input: { script, title: "审查后端" } }))).toBe("审查后端");
    expect(toolSummary(tool({ name: "Workflow", input: { script, description: "逐个文件过一遍" } }))).toBe("逐个文件过一遍");
    // 三档都没有时留白，而不是把脚本贴上来。
    expect(toolSummary(tool({ name: "Workflow", input: { script } }))).toBe("");
  });

  // `findings` 是数组：兜底会取到 `level`（`high`），那不是「查到几条」。
  it("ReportFindings 给条数", () => {
    expect(toolSummary(tool({ name: "ReportFindings", input: { level: "high", findings: [{}, {}, {}] } }))).toBe("[3]");
    // 空数组 = 什么都没查出来（审查通过），标题本身就是结论，不挂摘要。
    expect(toolSummary(tool({ name: "ReportFindings", input: { level: "high", findings: [] } }))).toBe("high");
  });

  it("SendMessage 给「收件人 · 摘要」", () => {
    expect(
      toolSummary(tool({ name: "SendMessage", input: { to: "reviewer", summary: "查一下后端", message: "全文" } })),
    ).toBe("reviewer · 查一下后端");
  });

  // 入参第一位是 `cron`（`0 9 * * *`）：兜底会给那个五字段表达式，而真正要说的是
  // 「这条定时任务要干什么」。
  it("CronCreate 给那句 prompt，不是 cron 表达式", () => {
    expect(
      toolSummary(tool({ name: "CronCreate", input: { cron: "0 9 * * *", prompt: "每天跑一遍 smoke test\n第二行", recurring: true } })),
    ).toBe("每天跑一遍 smoke test");
  });

  // 一条 `python -c "…"` 能有几万字符：CSS 的 truncate 只是视觉截断，
  // 文本照样整段进 DOM 与可访问性树，所以出口必须统一截断。
  it("已知工具的长入参同样会截断", () => {
    const long = "python -c " + "x".repeat(5000);
    const summary = toolSummary(tool({ input: { command: long } }));
    expect(summary.length).toBeLessThanOrEqual(161);
    expect(summary.endsWith("…")).toBe(true);
    const plan = toolSummary(tool({ name: "ExitPlanMode", input: { plan: "第一步 " + "y".repeat(5000) } }));
    expect(plan.length).toBeLessThanOrEqual(161);
  });

  it("未知工具回落第一个字符串参数", () => {
    expect(toolSummary(tool({ name: "SomeFutureTool", input: { count: 3, note: "看看这个" } }))).toBe("看看这个");
  });

  it("未知工具只有数组参数时显示长度", () => {
    expect(toolSummary(tool({ name: "SomeFutureTool", input: { todos: [{}, {}] } }))).toBe("[2]");
  });

  it("空入参不返回脏字符", () => {
    expect(toolSummary(tool({ name: "SomeFutureTool", input: {} }))).toBe("");
    expect(toolSummary(tool({ name: "SomeFutureTool", input: null }))).toBe("");
  });

  it("超长内容截断，不把整段文件塞进 DOM", () => {
    const long = "x".repeat(500);
    const out = toolSummary(tool({ name: "SomeFutureTool", input: { blob: long } }));
    expect(out.length).toBeLessThanOrEqual(161);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("toolLabel", () => {
  const zh = (z: string) => z;
  const en = (_z: string, e?: string) => e ?? _z;

  it("中文界面给「在做什么」，不是英文工具名", () => {
    expect(toolLabel("Bash", zh)).toBe("运行命令");
    // 读写类只有两个字：这一行后面紧跟着文件路径，「文件」是重复的，
    // 多出来的宽度直接从路径的可显示空间里扣。
    expect(toolLabel("Read", zh)).toBe("读取");
    expect(toolLabel("Edit", zh)).toBe("编辑");
    expect(toolLabel("Write", zh)).toBe("写入");
    expect(toolLabel("Grep", zh)).toBe("搜索内容");
    // 工具的延迟加载是内置工具（2.1.325 起 MCP 工具默认藏在它后面），语义稳定，
    // 所以收录；不收录时那一行是「调用工具 ToolSearch」，看着像在调一个叫
    // ToolSearch 的外部工具，而它其实是在**找工具**。
    expect(toolLabel("ToolSearch", zh)).toBe("查找工具");
    // **没收录的工具回落原名**（`Delete` 曾经被「以为 CLI 偶尔会有」收进表里，
    // 而 2.1.3xx 的工具集里并没有它）。未知工具走 `GenericCard` 兜底，
    // 要加名字得先确认那一版真的存在这个工具。
    expect(toolLabel("Delete", zh)).toBe("Delete");
  });

  // 2.1.337 的工具集里确认存在、且界面上确实会出现的那些（用户截图报过
  // 「调用工具 TaskStop」）。收录它们是同一件事：一个裸工具名对着中文界面
  // 说明不了「这一步在做什么」。
  it("后台任务 / 多会话 / 计划模式 / 定时任务都有中文说法", () => {
    expect(toolLabel("TaskStop", zh)).toBe("结束任务");
    expect(toolLabel("SendMessage", zh)).toBe("发送消息");
    expect(toolLabel("ListAgents", zh)).toBe("列出子代理");
    expect(toolLabel("EnterPlanMode", zh)).toBe("进入计划模式");
    expect(toolLabel("EnterWorktree", zh)).toBe("进入工作树");
    expect(toolLabel("ExitWorktree", zh)).toBe("退出工作树");
    expect(toolLabel("CronCreate", zh)).toBe("新建定时任务");
    expect(toolLabel("CronDelete", zh)).toBe("删除定时任务");
    expect(toolLabel("CronList", zh)).toBe("列出定时任务");
    expect(toolLabel("ScheduleWakeup", zh)).toBe("安排下次唤醒");
    expect(toolLabel("Workflow", zh)).toBe("运行工作流");
    expect(toolLabel("ReportFindings", zh)).toBe("报告审查结果");
    expect(toolLabel("Monitor", zh)).toBe("监视后台输出");
    expect(toolLabel("PushNotification", zh)).toBe("发送提醒");
    expect(toolLabel("WaitForMcpServers", zh)).toBe("等待 MCP 服务");
    expect(toolLabel("ListMcpResourcesTool", zh)).toBe("列出 MCP 资源");
    expect(toolLabel("ReadMcpResourceTool", zh)).toBe("读取 MCP 资源");
    expect(toolLabel("ReadMcpResourceDirTool", zh)).toBe("读取 MCP 资源目录");
    // Windows 上才有，但转录可能是从别处同步来的。
    expect(toolLabel("PowerShell", zh)).toBe("运行命令");
  });

  // CLI 自己的定时任务与本项目的 `schedule_*` 服务是两件事，措辞不能撞车
  // （那三个叫「自动化任务」，在设置页有界面；这三个只活在 CLI 会话里）。
  it("CLI 的定时任务不叫「自动化任务」", () => {
    for (const name of ["CronCreate", "CronDelete", "CronList"]) {
      expect(toolLabel(name, zh)).not.toContain("自动化");
    }
  });

  // 英文用户看 `Bash` / `Read` 就是最短的说明，翻成 "Run command" 反而和官方文档对不上。
  it("英文界面原样回工具名", () => {
    expect(toolLabel("Bash", en)).toBe("Bash");
    expect(toolLabel("Read", en)).toBe("Read");
  });

  // 未知工具（CLI 版本漂移）绝不能变成空标题：空标题整行只剩一个摘要。
  it("未收录的工具回落原名", () => {
    expect(toolLabel("SomeFutureTool", zh)).toBe("SomeFutureTool");
  });

  // MCP 工具的整串前缀 `mcp__<服务>__` 会吃掉标题几乎全部宽度，而「这一步在做什么」
  // 看的是工具名本身；完整名字留在卡片的 title 悬停里。
  it("MCP 工具只留最后一段名字", () => {
    expect(toolLabel("mcp__fs__stat", zh)).toBe("stat");
    // 不是这个形状时原样返回，不要硬切。
    expect(toolLabel("mcp__malformed", zh)).toBe("mcp__malformed");
  });

  // 语义与内置工具一一对应的那几个给中文名：这条服务本来就是内置 `WebSearch` 的
  // 替代品（会话里 `--disallowedTools WebSearch,WebFetch` 把它们换掉了）。
  it("MCP 的联网工具给中文名", () => {
    expect(toolLabel("mcp__ccweb-web__web_search", zh)).toBe("联网搜索");
    expect(toolLabel("mcp__ccweb-web__web_fetch", zh)).toBe("网页抓取");
    // 别的服务里的同名工具一视同仁：认的是短名。
    expect(toolLabel("mcp__a2a__web_search", zh)).toBe("联网搜索");
  });

  // 内置浏览器那一组是本项目自己的服务，工具名与行为一一对应（见
  // `backend/cmd/ccweb/mcpbrowser.go` 的常量表，10 个一个不多一个不少）。
  it("内置浏览器的操作各有中文说法", () => {
    expect(toolLabel("mcp__ccweb-browser__browser_open", zh)).toBe("打开网页");
    expect(toolLabel("mcp__ccweb-browser__browser_close", zh)).toBe("关闭浏览器");
    expect(toolLabel("mcp__ccweb-browser__browser_click", zh)).toBe("点击元素");
    expect(toolLabel("mcp__ccweb-browser__browser_type", zh)).toBe("填写输入");
    expect(toolLabel("mcp__ccweb-browser__browser_press", zh)).toBe("按键");
    expect(toolLabel("mcp__ccweb-browser__browser_screenshot", zh)).toBe("网页截图");
    expect(toolLabel("mcp__ccweb-browser__browser_snapshot", zh)).toBe("页面快照");
    expect(toolLabel("mcp__ccweb-browser__browser_text", zh)).toBe("读取网页正文");
    expect(toolLabel("mcp__ccweb-browser__browser_eval", zh)).toBe("执行页面脚本");
    expect(toolLabel("mcp__ccweb-browser__browser_status", zh)).toBe("浏览器状态");
  });

  // 收录只认短名：没进表的一律回短名（`调用工具 stat`），不猜。
  it("表里没有的 MCP 工具仍回短名", () => {
    expect(toolLabel("mcp__ccweb-browser__browser_future", zh)).toBe("browser_future");
  });

  // 自动化任务的三个工具（与 `present_files` 同在 `ccweb` 服务下，名字认的是短名）。
  it("自动化任务的三个工具各有中文说法", () => {
    expect(toolLabel("mcp__ccweb__schedule_list", zh)).toBe("列出自动化任务");
    expect(toolLabel("mcp__ccweb__schedule_create", zh)).toBe("新建自动化任务");
    expect(toolLabel("mcp__ccweb__schedule_edit", zh)).toBe("修改自动化任务");
  });

  it("历史会话搜索 / 读取各有中文说法", () => {
    expect(toolLabel("mcp__ccweb__session_search", zh)).toBe("搜索历史会话");
    expect(toolLabel("mcp__ccweb__session_read", zh)).toBe("读取历史会话");
  });

  it("ccweb 的任务清单工具走与 TodoWrite 相同的摘要", () => {
    expect(toolLabel("mcp__ccweb__todo_write", zh)).toBe("更新任务清单");
    expect(toolSummary(tool({ name: "mcp__ccweb__todo_write", input: { todos: [{}, {}] } }))).toBe("[2]");
    expect(toolSummary(tool({ name: "mcp__ccweb__todo_write", input: { todos: [] } }))).toBe("");
  });

  // 内置 Office 的四个工具（与 backend/cmd/ccweb/mcpoffice.go 的常量表一一对应）。
  //
  // 这一步最要紧的是别让「渲染」被读成「生成」：这条服务的工具**都只读不写**
  // （渲染成图片、转格式、重算公式），生成文档是 Python 库在 Bash 里跑的脚本。
  // 所以四个名字里没有「生成」「写入」「创建」这类词。
  it("Office 的五个工具各有中文说法", () => {
    expect(toolLabel("mcp__ccweb-office__office_create", zh)).toBe("生成 Office 文档");
    expect(toolLabel("mcp__ccweb-office__office_render", zh)).toBe("渲染文档预览");
    expect(toolLabel("mcp__ccweb-office__office_convert", zh)).toBe("转换文档格式");
    expect(toolLabel("mcp__ccweb-office__office_recalculate", zh)).toBe("重算表格公式");
    expect(toolLabel("mcp__ccweb-office__office_env", zh)).toBe("检查 Office 环境");
  });

  // 只有 office_create 会产出文件；另外三个是只读的（渲染 / 转格式 / 重算），
  // 它们的名字里出现「生成」会让用户以为调一下就有新文件。
  it("只读工具的名字里不含「生成」", () => {
    for (const name of [
      "mcp__ccweb-office__office_render",
      "mcp__ccweb-office__office_convert",
      "mcp__ccweb-office__office_recalculate",
      "mcp__ccweb-office__office_env",
    ]) {
      const label = toolLabel(name, zh);
      for (const word of ["生成", "创建", "写入", "新建"]) {
        expect(label.includes(word)).toBe(false);
      }
    }
  });

  // 表里没有的 Office 工具（以后加了新的）仍旧回短名，不猜。
  it("Office 表里没有的工具仍回短名", () => {
    expect(toolLabel("mcp__ccweb-office__office_unknown", zh)).toBe("office_unknown");
  });
});

describe("toolCallTitle", () => {
  const zh = (z: string) => z;
  const en = (_z: string, e?: string) => e ?? _z;

  // 收录过的工具自己就是一句人话（「运行命令」「读取」）：再补「调用工具」是同一件事
  // 说两遍，还从后面的摘要里扣掉四个字的宽度。
  it("有中文名的工具不加前缀", () => {
    expect(toolCallTitle("Bash", zh)).toBe("运行命令");
    expect(toolCallTitle("Read", zh)).toBe("读取");
    expect(toolCallTitle("WebSearch", zh)).toBe("搜索网页");
    expect(toolCallTitle("ToolSearch", zh)).toBe("查找工具");
  });

  // MCP 与版本漂移带来的新工具只剩一个裸名字：不加前缀，读者看不出这一行是
  // 「模型调用了一个工具」。
  it("MCP 与未收录的工具补「调用工具」", () => {
    expect(toolCallTitle("mcp__fs__stat", zh)).toBe("调用工具 stat");
    expect(toolCallTitle("SomeFutureTool", zh)).toBe("调用工具 SomeFutureTool");
  });

  // 收录过的 MCP 工具自己就是一句人话，不该再叠一层「调用工具」。
  it("收录过的 MCP 工具不加「调用工具」前缀", () => {
    expect(toolCallTitle("mcp__ccweb-office__office_render", zh)).toBe("渲染文档预览");
    expect(toolCallTitle("mcp__ccweb-office__office_env", zh)).toBe("检查 Office 环境");
    expect(toolCallTitle("mcp__ccweb-browser__browser_open", zh)).toBe("打开网页");
  });

  // 收录过短名的 MCP 工具不补前缀：`联网搜索` 已经是一句「在做什么」。
  it("收录过的 MCP 工具不加前缀", () => {
    expect(toolCallTitle("mcp__ccweb-web__web_search", zh)).toBe("联网搜索");
    expect(toolCallTitle("mcp__ccweb-web__web_fetch", zh)).toBe("网页抓取");
  });

  it("英文界面同样区分两档", () => {
    expect(toolCallTitle("Bash", en)).toBe("Bash");
    expect(toolCallTitle("mcp__fs__stat", en)).toBe("Call tool stat");
    // 收录过的 MCP 短名在英文界面回短名（`web_search` 就是最短说明）。
    expect(toolCallTitle("mcp__ccweb-web__web_search", en)).toBe("web_search");
  });
});
