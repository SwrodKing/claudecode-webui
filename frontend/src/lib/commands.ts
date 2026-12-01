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
 * `/` 菜单截到前 8 条就是这个现象）。分组只是**排序**（技能在前、内置在后），
 * 不改变「有没有这一条」。
 */
export function matchCommands(commands: CommandInfo[], text: string): CommandInfo[] {
  const query = commandQuery(text);
  if (query === undefined) return [];
  const visible = userCommands(commands);
  const q = query.toLowerCase();
  if (q === "") return sortSkillsFirst(visible);
  const prefix: CommandInfo[] = [];
  const substring: CommandInfo[] = [];
  for (const command of visible) {
    const name = command.name.toLowerCase();
    if (name.startsWith(q)) prefix.push(command);
    else if (name.includes(q)) substring.push(command);
  }
  return [...sortSkillsFirst(prefix), ...sortSkillsFirst(substring)];
}

/**
 * 技能在前、内置在后，各自保持 CLI 给的顺序（`sort` 是稳定排序，但这里手写更直白）。
 *
 * 分组的意义只在「一口气列出几十条」时才成立：用户自己装的那几条是他想找的，
 * 而 CLI 自带的三十多条内置命令每天用到的就那么几个，混在一起时前者会被淹没。
 * **不改变匹配结果**，只改顺序——列表本身就是「这个会话有哪些指令」的答案。
 */
export function sortSkillsFirst(commands: CommandInfo[]): CommandInfo[] {
  const skills: CommandInfo[] = [];
  const builtin: CommandInfo[] = [];
  for (const command of commands) {
    (commandKind(command) === "skill" ? skills : builtin).push(command);
  }
  return [...skills, ...builtin];
}
