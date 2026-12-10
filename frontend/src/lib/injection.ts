// 上下文注入的渲染分组：只有三类单独成行，其余**完全不渲染**。
//
// 为什么不是「每条注入一行」：一次请求前会连着写十项注入（环境 / 模型 / 工具清单 /
// 子代理清单 / MCP 说明 / 技能清单 / AGENTS.md / 仓库状态 / 日期 / 提交署名），
// 逐条摊开就是十行旁注，其中六项只有一句「注入了 200 字节」——读者看不出区别。
//
// 为什么只留三类：只有它们**带结构化实体名单**，名字本身就是信息——装了哪几个技能、
// 连了哪几个 MCP 服务、载入了哪几份 AGENTS.md。其余类型（`environment` / `date` /
// `task_reminder` / `hook_additional_context` …）除了「有东西被塞进去了」说不出别的，
// 折成一行「其余 N 项」仍然是一行噪音，干脆不画。
//
// 为什么子代理清单不在这三类里：它列的是「能用哪几种子代理」，而那 5 个类型
// （`claude` / `Explore` / `general-purpose` / `Plan` / `statusline-setup`）是 CLI
// 内置的、每条会话都一样，说它等于什么都没说。技能与 MCP 才随用户装了什么而变。
//
// 折叠判定（重复注入不重复计）在**后端**算（见 `history.injectionScanner`），
// 这里只负责分组——两份判定必然漂移。

import type { InjectItem } from "./model";

/**
 * 单独成行的三类。**顺序就是渲染顺序**。
 *
 * 判据是「attachment 自带结构化名单」（见后端 `history.Injection.Names`）：
 * `mcp_instructions_delta` 有 `addedNames`、`skill_listing` 有 `names`、
 * `instructions` 有 `files[].path`。
 */
export const INJECT_STANDALONE = [
  "mcp_instructions_delta",
  "skill_listing",
  "instructions",
] as const;

export type InjectStandaloneType = (typeof INJECT_STANDALONE)[number];

/** 这一条是否单独成行（其余的一律不渲染）。 */
export function isStandaloneInjection(item: InjectItem): boolean {
  return (INJECT_STANDALONE as readonly string[]).includes(item.injectType);
}

/** 一组注入折成的渲染单元。**只有 `standalone` 一种**——其余类型不上界面。 */
export interface InjectRowGroup {
  /** 三类之一。 */
  type: InjectStandaloneType;
  /** 这个类型下的实际条目（展开时要按行号取正文）。 */
  items: InjectItem[];
  /** 合并后的实体名单（同一类型可能来了不止一条）。 */
  names: string[];
}

/**
 * 剥掉注入正文外层的 `<system-reminder>` 包裹，只留里面的 Markdown。
 *
 * CLI 把每一段注入都塞进这对标签里（实测三类 76 条全都是「首行开、末行闭」各一次）。
 * 标签是给模型看的边界标记，不是内容：展开时把它当正文摆出来，读者先看到一坨尖括号，
 * 而正文按 Markdown 渲染之后它还会被当成一行普通文字夹在标题前面。
 *
 * **只剥首尾那一对**：正文内部偶尔也会出现 `<system-reminder>`（AGENTS.md 里就有
 * 讲这套机制的文字），全局替换会把正文吃掉。
 */
export function stripSystemReminder(text: string): string {
  return text.replace(/^\s*<system-reminder>\s*/, "").replace(/\s*<\/system-reminder>\s*$/, "").trim();
}

/**
 * 把一组注入条目折成**至多三行**。
 *
 * 不在 `INJECT_STANDALONE` 里的类型直接丢弃：它们没有可读的实体名，
 * 画成「其余 N 项」只是把噪音换了个说法。
 *
 * 空的类型不出现：一轮里可能只重写了工作目录那一条（后续轮常见），
 * 那时一行都不画——正是「后续轮没变化不渲染」要的效果。
 */
export function injectRowGroups(items: readonly InjectItem[]): InjectRowGroup[] {
  const standalone = new Map<InjectStandaloneType, InjectItem[]>();
  for (const item of items) {
    if (!isStandaloneInjection(item)) continue;
    const type = item.injectType as InjectStandaloneType;
    const list = standalone.get(type);
    if (list) list.push(item);
    else standalone.set(type, [item]);
  }
  const groups: InjectRowGroup[] = [];
  // 按 `INJECT_STANDALONE` 的顺序输出，**不按出现顺序**：同一轮里 MCP 说明与技能清单
  // 谁先落盘是 CLI 的实现细节，界面上每次打开顺序都不一样会让人以为是不同东西。
  for (const type of INJECT_STANDALONE) {
    const list = standalone.get(type);
    if (!list || list.length === 0) continue;
    const names: string[] = [];
    for (const item of list) {
      for (const name of item.names ?? []) {
        if (!names.includes(name)) names.push(name);
      }
    }
    groups.push({ type, items: list, names });
  }
  return groups;
}
