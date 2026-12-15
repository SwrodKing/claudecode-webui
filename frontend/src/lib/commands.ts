// `/` 指令补全的匹配与排序（纯函数）。
//
// 与 `@` 文件引用分开：`/` 只在一**整条**正文都是 `/名字` 时成立（敲出空格就是
// 「我要发这条指令了」，菜单必须让位），而 `@` 是光标处的一个 token，后面还能接正文。
//
// 排序是这里唯一的判断：CLI 给的顺序带着它自己的相关性，但它不知道用户正在敲什么。
// 前缀命中一定要排在全量列表前面——`/co` 想找的是 `compact`，而 `cost-report` 这种
// 子串命中排在它前面时，用户只能一路往下翻。

import type { CommandInfo } from "../transport/types";

/**
 * 本部署**固定展示**的内置指令：不查 CLI、不随版本漂移。
 *
 * 为什么有个白名单：CLI 的 `initialize` 回包会给出几十条内置命令（2.1.337 实测 52 条），
 * 其中绝大多数对这个部署没意义（cloud 会话、design 项目、plugin 作者工具、
 * workflow 脚本…），而且**清单本身随版本漂移**。而这个界面已经自带专门入口的东西
 * 不该在这里重复出现：模型与推理档位有胶囊、改名有自动标题、MCP / 配置 / 插件
 * 有设置页。两处入口必然漂移（同 `commandKind` 那条注释的道理）。
 *
 * 入选的都是**日常会用、且界面上没有等价入口**的内置指令。前三条还额外满足
 * 「CLI 本地处理」（实测不发模型请求、不写磁盘、不换会话 id、不改 manager 的 meta）：
 *   - `compact`：压缩上下文。长对话必需；自动压缩只在阈值触发，手动这一档不可替代。
 *   - `context`：上下文占用**归因**（系统提示 / 工具 / MCP / 技能 / 记忆文件各多少）。
 *     底栏那个用量只给总数，回答不了「技能在偷我多少上下文」「AGENTS.md 到底加载了没」。
 *   - `usage`：会话花费与时长，CLI 是唯一可靠来源。
 *   - `goal`：**这一条不是本地处理**——它是会话级 Stop hook，每轮结束由另一个小模型
 *     判定条件满足没有（会真的发请求、花 token）。收它的理由只有一条：**界面上没有
 *     等价入口**，而它是「让 Claude 一直干到做完」的唯一开关（自动化的连续执行全靠它）。
 *     它的状态在 `attachment/goal_status` 里，前端已接（`GoalItem` / `GoalRow`）——
 *     **没有那份渲染时不要把它加回来**：那会变成「按下去之后状态永远看不见」。
 *     判据放宽这一条的代价是它比其他三条贵——知道这一点就够了，界面上不再加提示词
 *     （菜单那一行只有中文短名与一句说明，多写一句就挤了）。
 *
 * **明确排除的**（每条都有具体理由，别顺手加回来）：
 *   - `clear`：CLI 会换会话 id，要走 `session.replaced` → `conversation.Rekey` 那条
 *     长链路（见坑库 frontend-streaming）。把它做成高频入口，风险不对等。
 *   - `init`：生成 `CLAUDE.md`。CLI 在**项目没有 CLAUDE.md 时**才把 `AGENTS.md`
 *     当项目指令加载——本仓库正是这种布局，一敲 `/init` 就会让那 21KB 约定失效。
 *   - `model` / `effort`：胶囊已经覆盖；且 `/model` 只改 CLI 进程，manager 的
 *     `metas[id].Model` 不会跟着变（只有 WS 的 `model` 控制请求会调 `NoteModelSwitch`），
 *     `refreshSessions` 之后界面会退回旧值。
 *   - `rename`：自动标题已经接管；`config` / `mcp` / `doctor` / `plugins`：有专门设置页。
 */
export const PINNED_COMMANDS: CommandInfo[] = [
  {
    name: "compact",
    builtin: true,
    description: "Free up context by summarizing the conversation so far",
  },
  {
    name: "context",
    builtin: true,
    description: "Show current context usage",
  },
  {
    name: "usage",
    builtin: true,
    description: "Show session cost, plan usage, and what's contributing to your limits",
  },
  {
    // 与 CLI 的 `goalNonInteractive` 定义对齐。注意它在 CLI 里是
    // `get isHidden(){ return !isInteractive() }`——非交互宿主上才可见，而我们的
    // initialize 回包里它**不一定出现**，所以必须走白名单而不是等 CLI 报上来
    // （见上面那段注释）。
    //
    // **不带 `argumentHint`**：CLI 那边写的是 `[<condition> | clear]`，但菜单里
    // 那一列是给「还有别的参数要填」的命令用的，`/goal` 多这一截只是噪音——用户点它
    // 之后自然会在输入框里写条件。条件怎么写、怎么清掉，走 `description` 说清就够了。
    name: "goal",
    builtin: true,
    description: "Set a goal — keep working until the condition is met",
  },
];

/**
 * 把固定白名单与「这个会话实际有的东西」合成一份给界面用的清单。
 *
 * 三个来源各管一段，**不能互相顶替**：
 *   - 内置：只认 `PINNED_COMMANDS`，不再信 CLI 报的那 52 条（它们随版本漂移、
 *     且大部分对本部署无意义）；
 *   - 技能：来自 CLI 回包的**非 builtin** 项（用户/项目/插件装的技能，2.1.337 实测
 *     8 条）。它们来自磁盘、会随用户操作变，必须现读，不能静态化；
 *   - 极简模式（`--bare`）：CLI 一条命令都不给，技能也不加载（实测 initialize 的
 *     `commands` 是空的）。这里**无条件**返回空，不依赖调用方传对：
 *     极简下这些指令按下去要么没有对象（压缩、上下文占用），要么 CLI 根本不认识。
 *   - 聊天模式（也是 `--bare` 起）：同样一条技能都不加载，菜单回空。
 *     它的 `minimal` 标志由调用方按「极简或聊天」传进来（`ChatPane` 的 `bareMode`）。
 *
 * 顺序是**内置在前、技能在后**（`sortCommands` 也是这个方向）：内置只有几条，是
 * 打开菜单就要看见的那几个；技能是磁盘上装出来的一大批，排在后面。反过来时第一屏
 * 全是技能名，`/compact` 反而要往下翻——而技能通常带名字前缀（`vue-` / `vercel-`），
 * 一旦超过一屏就把指令整个挤出去了。
 *
 * `cliCommands` 传 `undefined` 表示**这个会话还没有 initialize 回包**（新对话页、
 * 刚打开的历史对话都还没有进程），这时技能一栏用磁盘读到的 `diskSkills` 兜底；
 * 传数组则**一律以 CLI 为准**，磁盘那份不再参与——CLI 才知道插件技能、MCP 提示词，
 * 也才知道哪些被 `skillOverrides` 关掉了，拿磁盘去补它反而会补出点不动的行。
 *
 * 为什么要有磁盘兜底：技能就在 `<claude home>/.claude/skills` 与
 * `<cwd>/.claude/skills`，后端 `internal/skills` 本来就是读它的（设置 → 技能那页）。
 * 没有进程时菜单只剩白名单那几条内置，用户会以为技能没了（实测截图就是这么报的）。
 */
export function visibleCommands(
  cliCommands: CommandInfo[] | undefined,
  minimal: boolean,
  diskSkills: CommandInfo[] = [],
): CommandInfo[] {
  if (minimal) return [];
  const skills = cliCommands === undefined ? diskSkills : cliCommands.filter((c) => commandKind(c) === "skill");
  const taken = new Set(skills.map((c) => c.name));
  return [...PINNED_COMMANDS.filter((c) => !taken.has(c.name)), ...skills];
}

/**
 * 把 `/api/skills` 的条目折成菜单能用的 `CommandInfo`（磁盘兜底那一份）。
 *
 * 只给 `name` 与 `description`，**不带 `builtin`**：技能就是「不是 CLI 自带的」，
 * 而 `commandKind` 正是按缺这个字段判的（见它的注释）。
 *
 * 跳过 `invalid` 的条目：SKILL.md 读不出来（权限/编码/软链）时 claude 自己也不会加载它，
 * 列进菜单就是一条按下去没反应的指令。它们在「设置 → 技能」里照常显示，那里要的是
 * 「为什么坏了」。
 *
 * 同名去重（后出现的覆盖先出现的）：个人根、`synced/`、项目 `.claude/skills` 三处
 * 可能撞名。这里是**展示顺序无关的保险**，不是权限判定——真正生效的是 claude 自己
 * 的加载顺序，一旦它给了 `initialize` 回包，我们就不再走这条路径了。
 */
export function diskSkillCommands(skills: readonly { name: string; description?: string; invalid?: string }[]): CommandInfo[] {
  const byName = new Map<string, CommandInfo>();
  for (const skill of skills) {
    if (!skill.name || skill.invalid) continue;
    byName.set(skill.name, { name: skill.name, description: skill.description || undefined });
  }
  return [...byName.values()];
}

/**
 * 这份命令清单里哪些是**给用户看的**。
 *
 * CLI 的 `initialize` 回包会带上它自己 `isHidden: true` 的内部命令（2.1.329 实测：
 * `__remote-workflow`，描述写着 "server-launched sessions only"，
 * `workflow-launch-exec` 同属一类）。它们只该由服务端下发的会话调用，用户在这边
 * 敲出来要么被拒、要么做一件与当前会话无关的事。
 *
 * `__` 前缀是 CLI 自己的内部分界（它的命令注册表里带这个前缀的就是隐藏项），
 * 我们照着这条规则过滤，不维护第二份名单——那份清单随版本漂移，硬编码必然过期。
 *
 * **两个入口共用这一份**：`/` 补全与 `+ → 指令` 看到的集合必须一致，否则用户会
 * 以为某条指令只在其中一个地方存在。
 */
export function userCommands(commands: CommandInfo[]): CommandInfo[] {
  return commands.filter((c) => !c.name.startsWith("__"));
}

/** 正文是不是「一条正在输入的 `/ 指令」；是就返回去掉 `/` 的查询串。 */
export function commandQuery(text: string): string | undefined {
  // `\S*` 顺带把空格、换行、Tab 都挡掉：`/compact ` 已经是在发指令了。
  return /^\/(\S*)$/u.test(text) ? text.slice(1) : undefined;
}

/**
 * 一条命令属于哪一档：`skill`（不是 CLI 自带的）还是 `builtin`（CLI 自带）。
 *
 * **判据是 CLI 回包里的 `builtin` 字段**，不是描述后缀、也不是名字形状。CLI 自己的
 * schema 原话：「True when the command is Claude Code's own; absent for a command
 * defined by a user, project, plugin or MCP server」——也就是说 `builtin: true` 是
 * CLI 内部命令的唯一标记，其余一律不带这个键（2.1.333 实测：`initialize` 里内置
 * 52 条都带 `true`，`~/.claude/skills` 与项目 `.claude/skills|commands` 来的 8 条
 * 一条都不带）。
 *
 * **不按描述后缀 `(user)` / `(project)` / `(plugin)` 判**：那些是 CLI 拼给人看的
 * 展示文案（`A3t()` 里拼的），随版本漂移；而 `builtin` 是协议字段。两者指向同一件事，
 * 只有一个该被代码依赖。
 *
 * 非内置这一档里其实是四种来源（用户技能、项目技能、插件命令、MCP 提示词），
 * **不拆得更细**：CLI 只给了 `plugin` 一个额外字段，MCP 与技能仍然混在一起，
 * 拆一半会让「哪几个是我装的」变成「哪几个是哪个来源的」，比现状更难扫。菜单上
 * 统一叫「技能」——对这个界面来说它们都是「不是 CLI 自带的、装出来的命令」。
 *
 * **不按名字里的 `__` 前缀判**：那是 CLI 的内部命令（`userCommands` 已经滤掉），
 * 与这里问的「谁提供的」是两件事。
 */
export function commandKind(command: CommandInfo): "skill" | "builtin" {
  return command.builtin === true ? "builtin" : "skill";
}

/**
 * 过滤候选：前缀命中优先，其次子串命中，两组各自保持 CLI 给的顺序。
 *
 * 空查询返回**全部**（用户可见的）指令：`+` 菜单与 `/` 菜单列的就是这一份，
 * 两个入口看到的集合必须一致，否则用户会以为某条指令只在其中一个地方存在（曾经
 * `/` 菜单截到前 8 条就是这个现象）。分组只是**排序**（内置在前、技能在后），
 * 不改变「有没有这一条」。
 */
export function matchCommands(commands: CommandInfo[], text: string): CommandInfo[] {
  const query = commandQuery(text);
  if (query === undefined) return [];
  const visible = userCommands(commands);
  const q = query.toLowerCase();
  if (q === "") return sortCommands(visible);
  const prefix: CommandInfo[] = [];
  const substring: CommandInfo[] = [];
  for (const command of visible) {
    const name = command.name.toLowerCase();
    if (name.startsWith(q)) prefix.push(command);
    else if (name.includes(q)) substring.push(command);
  }
  return [...sortCommands(prefix), ...sortCommands(substring)];
}

/**
 * 内置在前、技能在后，各自保持传入顺序（手写分组，`sort` 的稳定性在这里不需要）。
 *
 * 方向与 DSH 一致（它第一屏就是 compact / permission / model / export）：内置那几条
 * 是日常高频操作，技能是磁盘上装出来的一大批、名字还常带前缀（`vue-` / `vercel-`），
 * 排在前面时会把指令整体挤到一屏之外。分组只改顺序、不改集合——**前缀命中仍然优先
 * 于子串命中**（见 `matchCommands`）。
 */
export function sortCommands(commands: CommandInfo[]): CommandInfo[] {
  const builtin: CommandInfo[] = [];
  const skills: CommandInfo[] = [];
  for (const command of commands) {
    (commandKind(command) === "skill" ? skills : builtin).push(command);
  }
  return [...builtin, ...skills];
}
