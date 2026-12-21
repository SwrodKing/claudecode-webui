// 展示层的小型纯函数：会话标题、相对时间、模式名。
import type { Item } from "./model";
import type { ConversationStatus } from "./conversations";
import { tr } from "./i18n";
import type { Locale } from "./i18n";

export function baseName(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

function truncate(s: string, n: number): string {
  const r = Array.from(s.replace(/\s+/g, " ").trim());
  return r.length > n ? `${r.slice(0, n).join("")}…` : r.join("");
}

/** 会话标题：优先用第一条用户消息，没有就用工作区目录名。 */
export function sessionTitle(cwd: string, items: Item[] | undefined, locale: Locale = "zh"): string {
  const first = items?.find((i) => i.kind === "user" && i.text.trim());
  if (first && first.kind === "user") return truncate(first.text, 48);
  return baseName(cwd) || tr(locale, "新会话", "New session");
}

/**
 * 对话标题：自定义标题 > 首条用户消息 >（有内容但没文字）“未命名” > “新对话”。
 *
 * `firstUser` 是**首条用户消息的正文**（不是 items 数组）：侧栏不该为了算一个标题
 * 去订阅整份 `items`——那样任何会话的任何一帧流式增量都会把整个侧栏重渲染一遍
 * （实测 60 条对话时每帧 6.6ms）。取首条正文这一步在 `lib/titles.ts` 里做一次，
 * 结果是字符串，订阅层按字符串比较，流式期间一次都不变。
 *
 * 传 items 的重载保留给「手里本来就有整份消息流」的调用方（对话区、导出）。
 *
 * **`messages` 是「未命名」与「新对话」的分界**（对齐 DSH）：只发了图片 / PDF 的
 * 对话没有任何可命名的正文，侧栏要显示「未命名」——按「新对话」显示的话，用户会
 * 以为这条没发出去（它明明有内容），而且它和真正的空对话是两回事：后者可以复用、
 * 可以删掉，前者只是一条还没起上名的真实对话。
 * 一条消息都没有的才是「新对话」。`messages` 省略时按「没有内容」处理：这样老调用方
 * 与单测保持原来的行为，只有真正知道消息数的地方才会看到「未命名」。
 */
export function conversationTitle(
  title: string | undefined,
  items: Item[] | string | undefined,
  locale: Locale = "zh",
  messages = 0,
): string {
  const custom = title?.trim();
  if (custom) return custom;
  const first = typeof items === "string" ? items : firstUserText(items);
  if (first) return truncate(first, 48);
  if (messages > 0) return tr(locale, "未命名", "Untitled");
  return tr(locale, "新对话", "New chat");
}

/** 首条有正文的用户消息（插话、唤醒条不算标题来源，与 `isTurnHead` 同一口径）。 */
export function firstUserText(items: Item[] | undefined): string {
  const first = items?.find((i) => i.kind === "user" && i.text.trim());
  return first && first.kind === "user" ? first.text : "";
}

/** 相对时间；传 now 便于测试。 */
export function relativeTime(iso: string | undefined, now = Date.now(), locale: Locale = "zh"): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const diff = Math.max(0, now - t);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return tr(locale, "刚刚", "just now");
  if (min < 60) return tr(locale, `${min} 分钟前`, `${min} min ago`);
  const hours = Math.floor(min / 60);
  if (hours < 24) return tr(locale, `${hours} 小时前`, `${hours} h ago`);
  const days = Math.floor(hours / 24);
  if (days < 7) return tr(locale, `${days} 天前`, `${days} d ago`);
  return new Date(t).toLocaleDateString(locale === "en" ? "en-US" : "zh-CN", { month: "numeric", day: "numeric" });
}

/**
 * 时刻 → 「HH:mm」，**固定 24 小时制**，时区跟随浏览器；**不是当天时带上月日**。
 *
 * 四条都是刻意的，别改：
 * - **`hour12: false` 不能省**：`en-US` 默认是 12 小时制，英文界面上会得到
 *   「02:23 PM」——同一条消息在中文下是 14:23、英文下换个写法，同一个界面上
 *   两种时间语言并存。中文 locale 本来就是 24 小时，所以这个参数只影响英文，
 *   但正因为「只在一种语言下坏」，漏了它很难被发现（踩过）。
 * - **不要写 `hourCycle: "h24"`**：它把午夜渲染成 `24:05`，而 `hour12: false`
 *   是 `00:05`（实测 Chromium）。24:05 不是合法时刻。
 * - **不要传 `timeZone`**：不传就是浏览器所在时区，用户换到别的时区打开
 *   （出差、跨时区服务器）看到的是自己本地的时间。后端给的是带偏移的 RFC3339
 *   （`2026-01-02T14:23:45+08:00`），`Date.parse` 还原成绝对时刻，偏移在这一步
 *   就被正确消化了，这里不需要也不该再关心它。
 * - **只要时分是不够的**：历史对话里隔夜甚至隔年的消息只写「14:23」，读起来像
 *   今天发的。所以**当天之外一律补月日**（中文「1月2日」、英文缩写「Jan 2」），
 *   **不是当年再补年份**。当天（浏览器本地日）不补——一眼就是刚发的，多一段日期
 *   只是噪音。
 *
 * `now` 只为测试可注入，正常调用不要传。
 */
export function clockTime(ts: number, locale: Locale = "zh", now = Date.now()): string {
  if (!Number.isFinite(ts)) return "";
  const at = new Date(ts);
  const tag = locale === "en" ? "en-US" : "zh-CN";
  const time = at.toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit", hour12: false });
  const ref = new Date(now);
  const sameDay =
    Number.isFinite(now) &&
    at.getFullYear() === ref.getFullYear() &&
    at.getMonth() === ref.getMonth() &&
    at.getDate() === ref.getDate();
  if (sameDay) return time;
  const sameYear = Number.isFinite(now) && at.getFullYear() === ref.getFullYear();
  const day = at.toLocaleDateString(
    tag,
    sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" },
  );
  return `${day} ${time}`;
}

const MODE_LABELS: Record<string, string> = {
  default: "默认模式",
  acceptEdits: "接受编辑",
  auto: "自动审查",
  plan: "计划模式",
  dontAsk: "不询问",
  bypassPermissions: "完全权限",
  // 本项目新增的两档（见 lib/permissionModes.ts）：靠命令沙箱实现。
  readOnly: "仅查看",
  workspaceEdit: "工作区内修改",
};

/**
 * 权限档位的显示名。
 *
 * `bypassPermissions` 有**两个名字**，取决于这台会话有没有沙箱：
 *   - 沙箱生效时叫「完全权限」：它跳过所有检查，也是唯一**跳出沙箱**的档，
 *     名字说的正是那件事（工作区外照写不误）；
 *   - 沙箱没生效时叫「跳过权限」：这时压根没有沙箱可跳，叫「完全权限」会让人
 *     以为它还多给了什么——它实际给的只是「不再过审批」。
 *
 * `sandboxEnabled` 由调用方按 `sandboxModesUsable` 传（开关开 **且** 依赖真的装上）。
 * 不传按「有沙箱」处理：绝大多数机器上是这一档，而漏传时显示的也是既有的那个名字。
 */
export function permissionLabel(mode: string | undefined, locale: Locale = "zh", sandboxEnabled = true): string {
  // 空值表示「没显式指定」，CLI 的行为就是 default：菜单里不再单列一项，
  // 显示上也统一成「默认模式」，免得出现「标准模式 / 默认模式」两个同义词。
  const key = mode || "default";
  if (locale === "en") {
    const en: Record<string, string> = {
      default: "Default",
      acceptEdits: "Accept edits",
      auto: "Auto review",
      plan: "Plan",
      dontAsk: "Don't ask",
      bypassPermissions: sandboxEnabled ? "Full access" : "Bypass permissions",
      readOnly: "Read only",
      workspaceEdit: "Edit workspace",
    };
    return en[key] ?? key;
  }
  if (key === "bypassPermissions" && !sandboxEnabled) return "跳过权限";
  return MODE_LABELS[key] ?? key;
}

/**
 * 侧栏一行 / 悬浮卡上的会话状态文案（与 `conversationStatus` 的五种状态一一对应）。
 *
 * 注意它说的不是进程状态：`active` 是「进程活着但当前空闲」，`off` 是「没有常驻进程」。
 */
export function conversationStatusLabel(status: ConversationStatus, locale: Locale = "zh"): string {
  switch (status) {
    case "approval":
      return tr(locale, "待审批", "Waiting for approval");
    case "ongoing":
      return tr(locale, "运行中", "Running");
    case "done":
      return tr(locale, "已完成", "Done");
    case "active":
      return tr(locale, "空闲", "Idle");
    default:
      return tr(locale, "未运行", "Not running");
  }
}

export function stateLabel(state: string | undefined, locale: Locale = "zh"): string {
  switch (state) {
    case "busy":
      return tr(locale, "运行中", "Running");
    case "starting":
      return tr(locale, "启动中", "Starting");
    case "ready":
      return tr(locale, "空闲", "Idle");
    case "closed":
      return tr(locale, "已关闭", "Closed");
    default:
      return tr(locale, "未连接", "Disconnected");
  }
}

/**
 * 内置斜杠命令（含 Claude Code 自带的 skill）的简短中文说明。
 *
 * CLI 自带的 description 是英文长句（有些还带参数说明），塞进菜单里只能看到
 * 「Use this skill wheneve…」。这里给一句中文短说明，**没收录的回落到 CLI 原文**
 * （用户自己写的 skill / 插件 / MCP 命令本来就没有中文，英文环境下也该用原文）。
 *
 * 名字清单随 claude 版本漂移（会新增、也会下线），所以这张表只是「尽力覆盖」，
 * 不要为了补全去猜某个命令的语义——不确定就留空，让它回落原文。
 */
const COMMAND_LABELS: Record<string, string> = {
  // 会话与上下文
  clear: "清空当前会话",
  new: "清空当前会话",
  reset: "清空当前会话",
  compact: "压缩对话上下文",
  autocompact: "配置自动压缩上下文",
  context: "查看上下文占用",
  rename: "重命名当前会话",
  branch: "从当前对话分出新分支",
  fork: "复制到后台新会话继续",
  btw: "旁路提问，不进主对话",
  recap: "一句话回顾当前会话",
  resume: "恢复历史对话",
  continue: "恢复历史对话",
  rewind: "回退到之前的状态",
  undo: "回退到之前的状态",
  export: "导出对话",
  copy: "复制上一条回复",
  exit: "退出会话",
  help: "查看帮助",
  status: "查看会话状态",
  usage: "查看用量",
  cost: "查看用量与花费",
  stats: "查看用量统计",
  "release-notes": "查看更新日志",
  bug: "反馈问题",
  feedback: "发送产品反馈",
  insights: "生成使用报告",
  "team-onboarding": "生成团队上手指南",

  // 模型与渲染
  model: "切换本会话模型",
  effort: "设置推理强度",
  fast: "切换快速模式",
  plan: "切换计划模式",
  "output-style": "切换输出风格",
  statusline: "配置状态栏",
  keybindings: "配置快捷键",
  vim: "切换 vim 编辑模式",

  // 配置与扩展
  config: "打开配置",
  settings: "打开设置",
  init: "生成项目说明文件",
  memory: "编辑记忆文件",
  permissions: "管理权限规则",
  hooks: "管理钩子",
  mcp: "管理 MCP 服务",
  plugin: "管理插件",
  skills: "管理技能",
  "reload-plugins": "重新加载插件",
  "reload-skills": "重新加载技能",
  "add-dir": "添加可访问目录",
  cd: "切换会话工作目录",
  sandbox: "配置沙箱",
  import: "导入其他工具的配置",
  "privacy-settings": "隐私设置",
  upgrade: "升级 Claude Code",
  "setup-bedrock": "配置 Bedrock 接入",
  "setup-vertex": "配置 Vertex 接入",
  "update-config": "修改设置：钩子、权限、环境变量",

  // 账号、宿主与设备
  login: "登录账号",
  logout: "退出登录",
  ide: "管理 IDE 集成",
  chrome: "配置浏览器集成",
  "claude-in-chrome": "在浏览器里执行任务",
  desktop: "在桌面端继续会话",
  mobile: "在手机端继续会话",
  "install-github-app": "安装 GitHub App",
  "install-slack-app": "安装 Slack App",
  "remote-control": "从手机或网页控制本会话",
  session: "显示云会话地址与二维码",
  teleport: "在这里接着跑云会话",
  "remote-env": "选择云代理默认环境",
  "cloud-plugins": "决定云会话是否沿用本机插件",
  "web-setup": "用 GitHub 账号启用云会话",
  ultraplan: "云会话起草计划供你审批",
  ultrareview: "云会话查找并验证分支里的 bug",
  "workflow-launch-exec": "执行服务端下发的工作流",
  workflows: "查看工作流运行记录",

  // 终端与界面
  theme: "切换主题",
  color: "设置本会话提示栏颜色",
  tui: "选择终端界面渲染方式",
  focus: "切换专注视图，只看问答",
  brief: "切换只给简短回答",
  "scroll-speed": "调整滚轮滚动速度",
  "terminal-setup": "配置终端按键",
  background: "把会话转到后台，释放终端",
  stop: "停止这个后台会话，转录与工作树保留",
  restart: "重启并切到新版本",
  version: "查看本会话跑的是哪个版本",

  // 账号额度与用量
  "rate-limit-options": "管理用量上限与升级选项",
  "usage-credits": "配置用量额度或向管理员申请",
  "extra-usage": "已改名为 /usage-credits",
  passes: "分享一周免费试用来换额度",
  "pro-trial-expired": "Pro 试用结束后的可选方案",
  "use-case": "选择适用的使用场景",
  project: "设置本会话的 claude.ai Project",
  "explain-usage": "分析本会话的 token 花在哪",

  // 杂项
  artifacts: "浏览已发布的成果页",
  advisor: "关键时刻让 Claude 咨询更强的模型",
  "auto-mode-setup": "让自动模式了解你的环境",
  "autofix-pr": "盯着当前 PR 并自动修问题",
  daemon: "管理后台服务与例程",
  install: "安装 Claude Code 原生版本",
  heapdump: "导出 JS 堆快照便于排查内存",
  powerup: "用短课了解 Claude Code 功能",
  radio: "收听 Claude FM 电台",
  stickers: "查看 Claude Code 贴纸",
  voice: "切换语音模式",
  wellbeing: "配置休息提醒",
  "pause-memory": "暂停本会话的记忆",
  "design-consent": "授权访问 Design 项目",
  "design-revoke": "撤销 Design 项目访问权",
  "setup-claude": "引导式初始配置",

  // 子代理与后台
  agents: "管理子代理",
  "list-agents": "列出子代理",
  subtask: "派一个子任务给子代理",
  tasks: "查看后台任务",
  goal: "设置持续目标",
  doctor: "环境自检",
  checkup: "环境自检",

  // 代码改动
  review: "审查改动",
  "code-review": "审查改动，找真 bug",
  "security-review": "审查改动的安全问题",
  simplify: "精简改动过的代码",
  verify: "跑起来确认改动生效",
  run: "启动项目实际跑一遍",
  "run-skill-generator": "生成项目启动/验证技能",
  diff: "查看工作区改动",
  // 2.1.91 已下线，老版本还会列出来
  "pr-comments": "拉取 PR 评论",
  batch: "拆成多份并行改造",
  loop: "按间隔重复跑同一指令",
  proactive: "按间隔重复跑同一指令",
  "fewer-permission-prompts": "生成权限白名单，少弹审批",
  debug: "打开调试日志排查问题",
  "skill-doctor": "查看技能上下文开销",
  todos: "查看待办",

  // 自带 skill 与工作流
  "deep-research": "多路检索并出带引用的报告",
  dataviz: "图表与看板设计指导",
  design: "出界面草图和流程图",
  "design-login": "授权设计系统访问",
  "design-sync": "把设计系统同步给 Claude Design",
  slides: "生成演示文稿",
  commit: "提交当前改动",
  pr: "创建 pull request",
  "claude-code-docs": "回答 Claude Code 自身的问题",
  "claude-api": "Claude API 参考资料",
  "plugin-authoring": "插件开发参考",
  "workflow-authoring": "动态工作流编写参考",
  "artifact-capabilities": "成果页可用能力参考",
  "artifact-diagramming": "成果页画图指导",
};

/** 命令在菜单里的一句说明：中文优先，没收录的用 CLI 自带描述（由 UI 截断）。 */
export function commandDescription(name: string, description: string | undefined, locale: Locale = "zh"): string {
  if (locale !== "en") {
    const zh = COMMAND_LABELS[name];
    if (zh) return zh;
  }
  return description ?? "";
}

/**
 * 菜单行首的**中文短名**（对齐 DSH 的「⭕ 压缩 compact」那一行：中文含义 + 实际要敲的名字）。
 *
 * 只收录本部署固定展示的那几条内置指令。理由与 `PINNED_COMMANDS` 相同：菜单里
 * 出现的技能来自磁盘、用户随时装删，**没有**一张能覆盖它们的短名表——现造一个
 * 「vue-best-practices → Vue 最佳实践」的映射只会比英文原名更难认。收录不到就返回
 * 空串，菜单只画 `/名字`，不会出现半截中文。
 *
 * **英文界面返回空**：那一面 `/compact` 本身就是英文，再配一个 `Compact` 是同词重复。
 * 双语的价值只在「名字是英文、读者看中文」这一档成立。
 */
const COMMAND_SHORT: Record<string, string> = {
  compact: "压缩",
  context: "上下文",
  usage: "用量",
  goal: "目标",
};

/** 菜单行首的中文短名；没收录或界面是英文时返回空串，调用方据此不画。 */
export function commandLabel(name: string, locale: Locale = "zh"): string {
  return locale === "en" ? "" : (COMMAND_SHORT[name] ?? "");
}
