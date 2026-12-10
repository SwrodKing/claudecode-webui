// 过程分组：决定「思考过程 / 工具调用」在对话里怎么排。
//
// 口径对齐 DSH：
//   - 同一轮内相邻的过程内容（思考 + 工具）合成一个「过程组」；
//   - 一条 Assistant 回复结束前面的组（回复本身不进组，始终可见）；
//   - 组头用**人话摘要**（已读取文件并运行了命令），不是工具名计数；
//   - 组是否还在跑由「组尾是不是整条列表的末尾」判断——回答一出现，组就结束。
//
// 两条轴，互不影响：
//   - **展示档位**决定「展开后每一步怎么画」：简洁按组折成一行摘要、标准不分组一步一行、
//     详细直接铺开完整卡片；
//   - **收起**是轮级的（`collapseTiming`）：把整轮的过程收进轮首一行，只剩正文输出；
//     点开那一行才按上面的档位把思维链与工具调用还原回原来的位置。
//
// 分组只影响渲染：Item 本身、seq、id、转录回放都不动。
import { tr, type Locale } from "./i18n";
import { isTurnHead } from "./model";
import type { AssistantItem, Item, ThinkingItem, ToolItem } from "./model";
import { mcpShortName, toolSummary } from "./tools";

/** 工具按「用户在做什么」归类，组头文案与图标都用它。 */
export type ToolCategory =
  | "read"
  | "search"
  | "write"
  | "edit"
  | "commands"
  | "webSearch"
  | "webFetch"
  | "subagents"
  | "plan"
  | "ask"
  | "tools"
  | "analysis"
  /**
   * 上下文注入（`InjectItem`）。对齐 DSH 的 `ProcessActivity` 里的 `context`：
   * **一组成员全是注入时才计这一类**，混在工具调用里则是透明的（见 `groupCategories`）。
   *
   * 理由是「组头要说人话」：一轮里「读了 3 个文件 + 注入环境说明」时，组头写
   * 「已读取文件」就够了，把「已注入上下文」并列进去只会稀释它；而只有注入的那一组
   * （一次请求发出前的 10 项配置）必须有个名字，否则组头会退回「已完成分析」——那
   * 是假话，模型这会儿什么都没分析。
   */
  | "context";

const CATEGORY_BY_TOOL: Record<string, ToolCategory> = {
  Read: "read",
  NotebookRead: "read",
  Grep: "search",
  Glob: "search",
  LS: "search",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Bash: "commands",
  BashOutput: "commands",
  KillShell: "commands",
  KillBash: "commands",
  WebSearch: "webSearch",
  WebFetch: "webFetch",
  Agent: "subagents",
  Task: "subagents",
  TodoWrite: "plan",
  TaskCreate: "plan",
  TaskUpdate: "plan",
  TaskList: "plan",
  TaskGet: "plan",
  ExitPlanMode: "plan",
  // 模型中途的提问也算「用户在做的事」：和人话组头「执行了命令并向你提出了问题」
  // 对齐 DSH，不要落进「调用工具」那一类。
  AskUserQuestion: "ask",
};

/** 未收录的工具归到「调用工具」，不要因此不显示组头。 */
export function toolCategory(name: string): ToolCategory {
  // **必须用 `hasOwnProperty` 查**：两张表都是普通对象字面量，直接索引会让 `toString` /
  // `constructor` / `__proto__` 这类工具名命中 `Object.prototype`，拿回一个函数——它是
  // truthy，于是这个函数被当成 category 一路传下去，`ICONS[category]` 变 undefined，
  // 组头渲染当场崩。工具名来自 CLI 与第三方 MCP 服务，不是我们能假定的安全输入。
  if (Object.prototype.hasOwnProperty.call(CATEGORY_BY_TOOL, name)) return CATEGORY_BY_TOOL[name];
  // MCP 工具（`mcp__ccweb-web__web_search`）只按**短名**再查一次：整串前缀永远查不到，
  // 于是「搜索网页 / 访问网页」这些明明看得懂的步骤全落进兜底的「调用工具」——截图里
  // 两步 `web_search` 的组头就是「已调用工具」，等于什么都没说。短名表只收「语义与内置
  // 工具一致」的那几个（见 `MCP_CATEGORY`），查不到照旧兜底：猜错比不说更糟。
  if (name.startsWith("mcp__")) {
    const short = mcpShortName(name);
    if (Object.prototype.hasOwnProperty.call(MCP_CATEGORY, short)) return MCP_CATEGORY[short];
  }
  return "tools";
}

/**
 * MCP 工具短名 → 类别。**只收录语义与内置工具一一对应的那些**（内置的
 * `WebSearch` / `WebFetch` 就是这里的 `web_search` / `web_fetch`）。
 * 别把整个 MCP 生态往里塞：名字像不代表行为像，猜错会让组头写一句假话。
 */
const MCP_CATEGORY: Record<string, ToolCategory> = {
  web_search: "webSearch",
  web_fetch: "webFetch",
  read: "read",
  write: "write",
  edit: "edit",
  grep: "search",
  glob: "search",
  ls: "search",
  bash: "commands",
};

const CATEGORY_TEXT: Record<ToolCategory, { running: [string, string]; done: [string, string] }> = {
  read: { running: ["正在读取文件", "Reading files"], done: ["已读取文件", "Read files"] },
  search: { running: ["正在搜索代码", "Searching code"], done: ["已搜索代码", "Searched code"] },
  write: { running: ["正在写入文件", "Writing files"], done: ["已写入文件", "Wrote files"] },
  edit: { running: ["正在编辑文件", "Editing files"], done: ["修改了文件", "Edited files"] },
  commands: { running: ["正在运行命令", "Running commands"], done: ["执行了命令", "Ran commands"] },
  webSearch: { running: ["正在搜索网页", "Searching the web"], done: ["已搜索网页", "Searched the web"] },
  webFetch: { running: ["正在访问网页", "Fetching pages"], done: ["已访问网页", "Fetched pages"] },
  subagents: { running: ["正在协调子代理", "Coordinating subagents"], done: ["已协调子代理", "Coordinated subagents"] },
  plan: { running: ["正在更新计划", "Updating the plan"], done: ["更新了计划", "Updated the plan"] },
  ask: { running: ["正在向你提问", "Asking you"], done: ["向你提出了问题", "Asked you"] },
  tools: { running: ["正在调用工具", "Calling tools"], done: ["已调用工具", "Called tools"] },
  analysis: { running: ["正在分析请求", "Analyzing the request"], done: ["已完成分析", "Finished analyzing"] },
  // **只有「已完成」那一档会被读到**：注入是 CLI 在请求发出前就拼进 prompt 的，
  // 没有「正在进行中」这种状态（DSH 的
  // `RunningProcessActivity = Exclude<ProcessActivity, 'context'>` 是同一条）。
  // `running` 那份永远走不到，写成同值只是为了让这张表类型完整。
  context: { running: ["已注入上下文", "Injected context"], done: ["已注入上下文", "Injected context"] },
};

export type ProcessEntry =
  | { type: "item"; key: string; start: number; item: Item }
  /** 连续的多条 thinking：CLI 一次思考常被拆成好几块，界面上不该各占一行。 */
  | { type: "thinking"; key: string; start: number; items: ThinkingItem[] }
  /**
   * 连续的过程条目（≥2 条才成组；单独一步直接按行显示，省一次点击）。
   *
   * 只给「简洁」档用：组头 + 点开看每一步。**它不带开合状态**——整轮什么时候收起是
   * `TurnSpan` 的事，组级只负责「组内细节折不折」，两件事别混在一起。
   */
  | { type: "process"; key: string; start: number; items: Item[] };

/** 一轮：从一条用户消息到下一个用户消息之前。收起就作用在这个粒度上。 */
export interface TurnSpan {
  /** 起点下标（用户消息；列表开头没有用户消息时是 0）。 */
  start: number;
  /** 终点下标（不含）。 */
  end: number;
  /** 这一轮的过程条目（思考 + 工具）：收起时整批隐藏，展开时按档位还原回原位。 */
  process: Item[];
  /**
   * 这一轮结束没有：`result` 之后**本段里再没有过程**，或者这条会话此刻根本不在跑
   * （转录回放）。
   *
   * 不能只看「本段里有 result」：插话有时赶不上当前回合，CLI 会先把这一轮收尾
   * （发 `result`）、再开一轮把插话跑完。那两条 result 之间还夹着正在产生的思考与
   * 工具，按「有 result 就算结束」会把它们一起收进「已完成」那一行——用户看到的
   * 就是「插了一句，后面的思考突然折起来了」。
   */
  finished: boolean;
  /**
   * 这一轮是怎么结束的（只在 `finished` 时成立）。
   *
   * **「结束」不等于「做完了」**：用户按停止、上游报错、进程被结束都会让这一轮收尾，
   * 但它们不该被同一句话说成「已完成」。中断/失败时收起行写「已停止 / 本轮失败」，
   * 也不报用时——那个数在两种情况下都只描述「跑了多久然后被打断」，读起来像完成耗时。
   * 文案对齐 DSH 的 `message.stopped` / `message.turnProcess.failed`。
   */
  outcome: TurnOutcome;
  /**
   * 本轮耗时：本段各条 `result.duration_ms` 之和（一段里可能有多条：插话把一轮
   * 拆成了多个子回合）。
   *
   * 转录回放没有 result 行，这时按本段首尾两条活动条目的时间戳推出来——否则重进
   * 前端之后「已完成右边的用时」全丢（只有实时那一轮有数字）。还在跑、或者连时间戳
   * 都不可用时为空。
   */
  durationMs?: number;
}

/** 一轮的结局：正常收尾 / 被中断 / 出错。见 `TurnSpan.outcome`。 */
export type TurnOutcome = "ok" | "stopped" | "failed";

/**
 * 这条 `result` 是不是「本轮被中断」（用户按停止、进程被结束、子代理被中断）。
 *
 * `normalize.applyResult` 已经把中断的诊断 result 改写成 `subtype: "interrupt"` 且
 * `isError: false`（见那里的注释），所以这里只认 subtype，**不要**再按 isError 猜：
 * 上游真报错的 result 也带 isError，两者必须分开。
 */
export function isStopResult(result: Item): boolean {
  if (result.kind !== "result") return false;
  const sub = (result.subtype ?? "").toLowerCase();
  return sub.includes("interrupt") || sub.includes("abort") || sub.includes("cancel");
}

/**
 * 思考与工具调用都是「过程」，正文回答与用户消息不是。
 *
 * 已作答的模型提问**两层都要**：步骤留在过程里（「提问 · 已回答」，点开是完整的选项
 * 卡片——那是「模型问过什么」的记录），同时在正文流里再挂一枚问答气泡
 * （`AskReplyBubble`，那是「我答了什么」）。所以这条判断对提问照常返回 true，
 * 气泡由 `MessageList` 另外从同一个 Item 派生，**别为了气泡把它从过程里摘出去**。
 */
export function isProcessItem(item: Item): boolean {
  // 注入也算过程：它和思考 / 工具一样是「模型为这一轮做了哪些准备」的一部分，
  // 收起时该跟着一起收（对齐 DSH：`context` 就是 `ProcessActivity` 的一个分类）。
  // 不认的话，一轮收起之后界面上仍会留着那几行注入提示，看起来像没收干净。
  return item.kind === "tool" || item.kind === "thinking" || item.kind === "inject";
}

/**
 * 把**一轮之内**的切片折成「行」。
 *
 * 调用方（`MessageList`）已经按轮切好了，这里只管轮内怎么排：连续的过程要不要折成组。
 * `group` 决定这一点——**只有简洁档传 true**（折成一行组头，点开看每一步），标准档与
 * 详细档都传 false：标准一步一行、详细一张卡片一步，都不需要组头。
 */
export function buildProcessRows(items: Item[], group = true): ProcessEntry[] {
  const rows: ProcessEntry[] = [];
  let i = 0;

  while (i < items.length) {
    const item = items[i];

    if (isProcessItem(item)) {
      let end = i;
      while (end + 1 < items.length && isProcessItem(items[end + 1])) end += 1;
      const run = items.slice(i, end + 1);
      // 纯思考的连续块合并成一行就够了（见下面的 thinking 分支），成组只给「有工具」的过程：
      // 一整组只有「已完成分析」四个字，不如直接显示思考行 + 首行预览。
      //
      // **纯注入的一组永远成组**（不看档位）：一次请求前会连着写十项注入（环境 / 技能 /
      // AGENTS.md 全文 / 沙箱规则…），逐条摊开就是十行，而它们说的是同一件事——
      // 「这一轮准备了什么」。DSH 也是这个口径：`processActivity` 里一整组全是 context
      // 时只出一个 `context` 计数，组头一句「已注入上下文」，点开才看逐项。
      //
      // 与工具组不同，这里**不传 `group` 门**：`group` 是「简洁档才折组」的开关，而
      // 标准档把十行注入平铺出来不是「更多信息」，是十行几乎一样的旁注。工具卡片平铺
      // 有意义（每一步的命令、路径各不相同、要单独看），注入平铺没有。
      //
      // `思考 + 注入` 那种混合不成组：组头拼不出人话——注入不计入类别计数，组头会
      // 退回「已完成分析」。
      const allInject = run.every((it) => it.kind === "inject");
      const hasTool = run.some((it) => it.kind === "tool");
      if (run.length >= 2 && (allInject || (group && hasTool))) {
        rows.push({ type: "process", key: `process-${item.id}`, start: i, items: run });
        i = end + 1;
        continue;
      }
    }

    if (item.kind === "thinking") {
      let end = i;
      while (end + 1 < items.length && items[end + 1].kind === "thinking") end += 1;
      if (end > i) {
        rows.push({
          type: "thinking",
          key: `thinking-${item.id}`,
          start: i,
          items: items.slice(i, end + 1) as ThinkingItem[],
        });
        i = end + 1;
        continue;
      }
    }

    rows.push({ type: "item", key: item.id, start: i, item });
    i += 1;
  }

  return rows;
}

/** 组里各类工具各出现几次：按次数降序、同次数按首次出现的先后。 */
export function groupCategories(items: Item[]): Array<{ category: ToolCategory; count: number }> {
  const counts = new Map<ToolCategory, { count: number; first: number }>();
  items.forEach((item, index) => {
    if (item.kind !== "tool") return;
    const category = toolCategory(item.name);
    const current = counts.get(category);
    if (current) current.count += 1;
    else counts.set(category, { count: 1, first: index });
  });
  // 注入只在**整组都是注入**时算一类（对齐 DSH 的
  // `nodes.every(node => node.kind === 'context')`）。混着工具时它是一个透明的
  // 旁注：工具组头说的是「读了什么、跑了什么」，把「已注入上下文」并列进去只会
  // 稀释它。而纯注入的那一组必须有个名字，否则组头退回「已完成分析」——模型这会
  // 儿什么都没分析。
  if (items.length > 0 && items.every((item) => item.kind === "inject")) {
    counts.set("context", { count: items.length, first: 0 });
  }
  return [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
    .map(([category, value]) => ({ category, count: value.count }));
}

/** 组头图标用：最重要的一类；纯思考的组算作「分析」。 */
export function dominantCategory(items: Item[]): ToolCategory {
  return groupCategories(items)[0]?.category ?? "analysis";
}

/** 组里正在跑的工具（组头在「标准」模式要显示它的摘要）。 */
export function runningTool(items: Item[]): ToolItem | undefined {
  // **只看本回合**（最后一条 result 之后）：一轮被中断时，它的工具永远等不到
  // tool_result，`result` 就一直是 undefined。不划边界的话，从那一刻起每一轮都会
  // 被判成「有工具在跑」——组头一直显示一个早就不会返回的命令，而 ChatPane 用
  // 这个判定来决定要不要提示「上游多久没出声」，于是沉默提示也永久失效（实测
  // 中断过一个 Bash 之后，后面所有会话的沉默提示都不再出现）。
  //
  // 中断前那些工具卡片本身照旧显示（它们确实没返回，那是事实），这里只回答
  // 「现在还有东西在跑吗」。
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "result") return undefined;
    if (item.kind === "tool" && item.result === undefined) return item;
  }
  return undefined;
}

/** 最近一段思考的首行：组头（标准/详细）与思考行的预览都用它。 */
export function reasoningPreview(items: Item[]): string {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind !== "thinking") continue;
    const line = item.text.split("\n").find((l) => l.trim()) ?? "";
    if (line.trim()) return line.trim();
  }
  return "";
}

/**
 * 组头：一行「牌面 + 此刻那一步的摘要」。
 *
 * 两条口径（都对齐 DSH 的标准档）：
 *   - **进行中**取正在跑的那件事（没有就跑「正在分析请求」）——比「次数最多的类别」
 *     更能说明此刻在干什么；后面再挂 ` · ` + 这一步的摘要（命令 / 搜索词 / 路径 / URL），
 *     否则简洁档把每一步都折起来了，界面上只剩「正在调用工具」这种固定词，什么都看不出；
 *   - **已结束**按类别次数拼一句人话（`已读取文件并运行了命令`），**不带摘要**。
 *     收尾之后这组已经是过去时，读者要的是「做过什么」，而单步摘要跟着最新那一步走，
 *     与总括并列反而像同一句话说了两遍（DSH 的 `liveProcessDetail` 也只在未收尾时生效）。
 */
export function groupTitle(items: Item[], phase: "running" | "done", locale: Locale | string): string {
  if (phase === "running") {
    const running = runningTool(items);
    const category = running ? toolCategory(running.name) : "analysis";
    const label = runningLabel(category, locale);
    const detail = running ? summaryLine(running) : reasoningPreview(items);
    return detail ? `${label}${tr(locale, " · ", " · ")}${detail}` : label;
  }

  const categories = groupCategories(items).map((entry) => entry.category);
  if (categories.length === 0) return label("analysis", "done", locale);

  const shown = categories.slice(0, 3);
  const parts = shown.map((category) => label(category, "done", locale));
  const title = joinDone(parts, locale);
  return categories.length > 3 ? (locale === "en" ? `${title}, etc.` : `${title}等`) : title;
}

/**
 * 进行中那一档的标题：`plan` / `ask` 是**准备**阶段（模型还在写参，工具还没跑起来），
 * 与 DSH 的 `message.stepProcess.prepare.*` 同一口径；其余沿用「正在…」。
 */
function runningLabel(category: ToolCategory, locale: Locale | string): string {
  switch (category) {
    case "plan":
      return tr(locale, "准备更新计划", "Preparing to update the plan");
    case "ask":
      return tr(locale, "准备提问", "Preparing to ask");
    case "subagents":
      return tr(locale, "准备协调子代理", "Preparing to coordinate subagents");
    default:
      return label(category, "running", locale);
  }
}

/**
 * 一步工具调用的摘要，压成一行。
 *
 * `toolSummary` 已经按工具挑好了字段、也截到 160 字符，这里只管**换行**：已知工具那几条
 * 都走 `firstLine`，只有未知工具的兜底（紧凑 JSON）里可能带换行。组头是一行
 * `truncate` 的文本，换行进去会被 CSS 折掉或者撑出两行高度。没有换行时原样返回，
 * 不为一次渲染白跑一遍正则。
 */
function summaryLine(item: ToolItem): string {
  const summary = toolSummary(item);
  return summary.includes("\n") ? summary.replace(/\s+/g, " ").trim() : summary;
}

function label(category: ToolCategory, phase: "running" | "done", locale: Locale | string): string {
  const [zh, en] = CATEGORY_TEXT[category][phase];
  return tr(locale, zh, en);
}

function joinDone(parts: string[], locale: Locale | string): string {
  if (parts.length === 1) return parts[0];
  if (locale === "en") {
    const [first, ...rest] = parts;
    const lowered = rest.map((part) => part.charAt(0).toLowerCase() + part.slice(1));
    if (lowered.length === 1) return `${first} and ${lowered[0]}`;
    return `${first}, ${lowered.slice(0, -1).join(", ")} and ${lowered[lowered.length - 1]}`;
  }
  if (parts.length === 2) {
    const second = parts[1].startsWith("已") ? parts[1].slice(1) : parts[1];
    return `${parts[0]}并${second}`;
  }
  return parts.join("，");
}

/**
 * 一轮之内，**最终回答**前面要不要加一条分隔线。
 *
 * 场景：模型说完一段过渡正文（「我先看一下这个文件」），接着又是思考与工具调用，
 * 最后给出真正的回答。两者之间没有任何视觉边界，读起来像同一段话被截成两截，
 * 也看不出后半截才是结论。
 *
 * **只给最后一段画，而且只画一条**。过程收起之后，一轮里的过渡正文会全部连在一起
 * （思考与工具被折成了上面那一行「已完成」），逐段加线就是满屏横线——那是噪音，
 * 不是分界。真正需要分开的只有「过程之前说的话」和「过程之后得出的结论」。
 *
 * 规则（只看轮内**可见的正文段**）：
 *   - 只有一段正文 → 不画（纯问答不需要边界）；
 *   - 最后一段前面**没有跨过过程** → 不画（上游把一条回复拆成多个 text 块很常见，
 *     凭空多一道线会显得像另起了一轮）；
 *   - 否则给**最后一段**画一条。
 *
 * `hidden` 是「仅最终回答」档下被藏掉的回复 id：它们不占渲染位置，也不该参与
 * 判断——否则会算出一段看不见的「前文」，给真正的那一段多挂一条线。
 *
 * `settled` 是「这一轮已经结束了」（见 `TurnSpan.finished`）。**没结束就一条都不画**：
 * 跑到一半时，最后一段正文只是「此刻说到哪」，模型随时会接着说下去。按当前最后一段
 * 画线，线就会挂在过渡正文上（截图复现过：思考过程上方那条横线），等真正的结论来了
 * 又跳下去——看起来像凭空多了一轮，比没有线更乱。最终回答只在一轮收尾之后才成立。
 *
 * 返回需要加线的正文 item id 集合（至多一个元素）。
 */
export function replyDividerIds(done: Item[], hidden?: Set<string>, settled = true): Set<string> {
  // 这一轮还在跑：没有「最终回答」可言，不画。
  if (!settled) return new Set();
  // 先挑出这一轮可见的正文段：只留非空 assistant，且跳过被「仅最终回答」藏掉的。
  const replies: string[] = [];
  // 每一段正文之前「有没有出现过过程」——与 replies 一一对应。
  const hadProcessBefore: boolean[] = [];
  let crossed = false;
  for (const item of done) {
    if (isProcessItem(item)) {
      crossed = true;
      continue;
    }
    // `apiError` 不是模型说的话（见 `lib/model` 的字段说明）：它不占「正文段」的位置。
    // 算进来的话，一轮末尾挂一条上游报错就会让真正的回答变成「过渡正文」——
    // 收起态下被藏掉，界面上只剩一张错误卡片。
    if (item.kind !== "assistant" || item.apiError || !item.text.trim()) continue;
    if (hidden?.has(item.id)) continue;
    replies.push(item.id);
    hadProcessBefore.push(crossed);
    crossed = false;
  }
  const out = new Set<string>();
  const last = replies[replies.length - 1];
  // 至少两段才有「过渡正文 / 最终回答」之分；最后一段之前跨过过程才画那一条。
  if (replies.length >= 2 && last && hadProcessBefore[hadProcessBefore.length - 1]) {
    out.add(last);
  }
  return out;
}

/**
 * 每一轮此刻是不是「收起态」——过程（思考 + 工具）收进轮首那一行。
 *
 * 这是渲染与「仅最终回答」共用的**唯一**判据：收起行画不画、过渡正文藏不藏，
 * 都从这一份结果推导。两边各算一遍的话，用户点开一轮之后会出现「过程回来了、
 * 过渡正文还是不在」，或者反过来。
 *
 * 三条规则，顺序不能换：
 *   ① 没有过程的轮永远不算收起（纯问答没有那一行可点，收起它等于把正文吞掉）；
 *   ② 还在跑的轮永远不算收起（把正在执行的步骤藏起来等于让人不知道它在干什么）；
 *   ③ 用户手动点过的那一轮以 `manual` 为准（点开历史轮就该一直开着，自动逻辑不再改它）；
 *      没点过时按收起时机：`deferTail`（「下次发送时收起」）下最新一轮保持展开。
 *
 * 返回的数组与 `spans` 一一对应（`turnSpans` 的轮锚点与这里相同）。
 */
export function collapsedTurns(
  spans: TurnSpan[],
  items: Item[],
  options: { manual?: Record<string, boolean>; deferTail?: boolean } = {},
): boolean[] {
  const { manual, deferTail = false } = options;
  return spans.map((span, index) => {
    if (span.process.length === 0) return false;
    if (!span.finished) return false;
    const touched = manual?.[items[span.start]?.id ?? ""];
    if (touched !== undefined) return !touched;
    return !(deferTail && index === spans.length - 1);
  });
}

/**
 * 「仅最终回答」时该隐藏哪些 Assistant 回复。
 *
 * 按用户消息切轮；**被收起的轮次**只留最后一条有正文的回复，过渡正文随过程一起收起。
 * `collapsed` 是 `collapsedTurns` 的结果（按下标与轮对齐）——所以：
 *   - 用户点开收起行、过程重新铺开时，这一轮的过渡正文也一起回来（对齐 DSH：过渡正文
 *     本来就是过程的一部分，收起时才看不见）；
 *   - 没有过程的轮、以及还在跑 / 保留期里的最新一轮，一条都不藏——过程都没收，
 *     回复先消失会让人以为消息丢了。
 * 返回 Item id 集合，渲染层据此跳过整行（不是把它塞进过程组）。
 */
export function hiddenReplyIds(items: Item[], collapsed: readonly boolean[]): Set<string> {
  const hidden = new Set<string>();
  const starts: number[] = [];
  items.forEach((item, index) => {
    // 轮锚点统一走 `isTurnHead`（插话不切轮；后台任务的唤醒通知**要**切轮，见 WakeItem）。
    if (isTurnHead(item) && index > 0) starts.push(index);
  });
  const bounds = [0, ...starts];

  bounds.forEach((start, turn) => {
    if (collapsed[turn] !== true) return;
    const end = turn + 1 < bounds.length ? bounds[turn + 1] : items.length;
    const replies: Item[] = [];
    for (let i = start; i < end; i += 1) {
      const item = items[i];
      // `apiError` 不算正文段（与 `replyDividerIds` 同一个理由）：它是「这轮没跑成」的
      // 提示，不是模型的输出。算进来的话，末尾挂一条报错就会把真正的回答当成过渡正文
      // 藏起来，收起态下只剩一张错误卡片。
      if (item.kind === "assistant" && !item.apiError && item.text.trim()) replies.push(item);
    }
    for (const reply of replies.slice(0, -1)) hidden.add(reply.id);
  });
  return hidden;
}

/**
 * 一轮里「谁拿复制按钮」以及「复制什么」。
 *
 * 判定只认**本条是不是这一轮最后一条有正文的回答**，并且**这一轮已经结束**：
 * 一轮跑着的时候最后一条正文只是半句话，给它一个复制按钮既没意义，又会跟着正文一起
 * 出现在过程中间（用户看到的就是「思考过程下面冒出一个复制按钮」）。
 *
 * 复制内容则是**整轮的正文输出**：按顺序把这一轮所有 assistant 正文拼起来（过渡正文
 * + 最终回答）。用户要的是「这一轮说了什么」；过渡正文在收起态下多半看不见，不带上
 * 就等于复制不全。**思考过程（thinking）不进复制内容**——那是推理，不是输出；CLI 包的
 * API 错误消息也不算正文。
 *
 * 返回 `undefined` 表示「这条不给复制入口」；否则返回它该复制的文本。
 * 纯函数：`items` 传一整轮的切片（`turnSpans` 的 `[start, end)`）。
 */
export function replyCopy(items: Item[], id: string, finished = true): string | undefined {
  if (!finished) return undefined;
  let lastReply: AssistantItem | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind !== "assistant" || item.apiError || !item.text.trim()) continue;
    lastReply = item;
    break;
  }
  if (!lastReply || lastReply.id !== id) return undefined;
  const text = items
    .filter((item): item is AssistantItem => item.kind === "assistant" && !item.apiError && item.text.trim() !== "")
    .map((item) => item.text.trim())
    .join("\n\n");
  return text === "" ? undefined : text;
}

/**
 * 这条 `result` 是不是「插话交棒」留下的那条（不是这一轮真的结束）。
 *
 * **插话没赶上当前回合时，CLI 会把它留到下一轮**：先把被打断的这一段收尾（发 `result`），
 * 紧接着开新一轮跑插话。前端看到的顺序是「插话气泡（本地先落地）→ result → 新一轮的
 * init 与思考」，中间那条 result 就成了「最后一条内容之后有 result」——按它判结束的话，
 * 收起行会先闪一下「已完成」再被推翻（实测约 1 秒）。
 *
 * **两种交棒，判据不同：**
 *
 * ① **插话落在工具调用之间**（本轮被 absorb）：CLI 把命令挪到后台、消息并进当前回合，
 *    这一轮照常跑下去，直到真跑完才发 result。那种 result 是 `success` + 段里紧挨着
 *    一条插话——按下面的「往前找第一条有内容的条目」判。
 *
 * ② **插话落在模型正在写正文/思考时**：CLI 直接中断本轮，发一条**长得跟用户按 Esc
 *    一模一样**的 result，然后几十毫秒后开新一轮。实测 2.1.337 两条 result 逐字相同：
 *
 *        插话打断：{"is_error":true,"subtype":"error_during_execution",
 *                   "terminal_reason":"aborted_streaming","queued_turn_count":1}
 *        用户 Esc：{"is_error":true,"subtype":"error_during_execution",
 *                   "terminal_reason":"aborted_streaming","queued_turn_count":0}
 *
 *    唯一的区分是 `queued_turn_count`（收尾时还压着几条用户消息）。按 `isError` /
 *    subtype 一律当成「真的停了」的话，插话那一刻收起行会挂出来、1 秒后被 init 推翻
 *    ——正是用户截图报的「短暂显示已完成」。所以 `queuedTurns > 0` 要**越过**下面
 *    那条「出错/中断不算交棒」的排除。
 *
 * **但 `queuedTurns > 0` 不等于「紧挨着插话」**：用户在一轮结束时连发两条普通消息，
 * 第一条的 result 也会带 `queued_turn_count:1`。那种情况后面**没有插话**，这一轮确实
 * 跑完了，收起行该出来——所以仍然要求往前找到的那一条是插话。
 *
 * **越过 `assistant` 只在「这条 result 自己就是中断形状」时做**：插话落在模型正在写
 * 正文时，CLI 会把**被打断前已经生成的那段正文**以完整 `assistant` 帧补发下来，而它的
 * 到达顺序在本地插话气泡之后（本地气泡是乐观插入，插话那一刻就落地了；CLI 那条
 * assistant 要等中断生效后才发）。实测 2.1.337 的消息流是：
 *
 *    user(问题) → user(插话, 本地) → assistant(被截断的正文) → result(queued_turn_count:1)
 *
 * 按「撞到 assistant 就 return false」判，交棒认不出来——收起行照样闪一下「已完成」，
 * 用户截图报的就是这个。那条 assistant 属于**被打断的那一段**，不是「这一轮跑完了」，
 * 所以这里要越过它继续往前找轮头的插话。
 *
 * **但只在 result 自己就是中断形状时才越过**：`queuedTurns > 0` 也出现在「插话之后
 * 这一轮跑完了、队列里还压着下一条」的正常收尾上（那种 result 是 `success`），那条
 * assistant 是**真回答**，越过它去认交棒会让收起行永远不出现。判据是
 * `result.isError || looksInterrupted`——插话打断本轮的两种形态（`aborted_streaming` /
 * `aborted_tools`）都是这个形状，而正常跑完的 `success` 不是。
 *
 * 越过 assistant 之后仍然**工具/思考不越过**：那种形态走的是第①分支（本轮被 absorb、
 * 接着跑），越过它们只会把「插话之后真的干了活」也误判成交棒。
 *
 * 纯函数，`resultIndex` 是这条 result 在同一个 `items` 里的下标。
 */
export function handoffResult(items: Item[], resultIndex: number): boolean {
  const result = items[resultIndex];
  if (result?.kind !== "result") return false;
  const sub = (result.subtype ?? "").toLowerCase();
  const looksInterrupted = sub.includes("interrupt") || sub.includes("abort") || sub.includes("cancel");
  // 队列里还压着用户的消息：这一轮只是被打断给下一条让路，不是终点。
  const queued = (result.queuedTurns ?? 0) > 0;
  // 中断/出错形状：没有队列数时这就是真的停手（用户按 Esc）。
  const cutShort = result.isError === true || looksInterrupted;
  if (!queued && cutShort) return false;
  // 被打断后又补发下来的那段正文排在本机气泡之后，要越过它才能找到插话。
  const skipAssistants = queued && cutShort;
  // 从 result 往前找第一条「有内容」的条目：必须是插话。
  // 跨过 result 就是上一轮的事；工具/思考说明这一轮在插话之后真的干过活。
  for (let i = resultIndex - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === "result") return false;
    if (isProcessItem(item)) return false;
    if (item.kind === "assistant") {
      if (!skipAssistants) return false;
      continue;
    }
    if (item.kind === "user") return item.interjected === true;
  }
  return false;
}

/**
 * 把列表切成「轮」，并标出每轮的过程条目。
 *
 * 轮 = 两条用户消息之间的一段（与 `lib/turns.turnsOf` 同一套锚点）。**收起是轮级的**：
 * 一整轮的思考与工具调用一起收进轮首那一行，只剩正文输出；点开再按档位还原。
 * 所以这里要把每轮的过程条目单独捞出来——展开后的还原与「这一轮有没有过程可收」都靠它。
 *
 * **插话（`interjected`）不切轮**：它并进当前回合，不是新的一轮。按它切的话，一句话
 * 就把这一轮的思考与工具调用劈成两半，前半截被当成「已完成」收起来、后半截重新铺开。
 *
 * **插话可能落在 result 之后**：它没赶上当前回合时，CLI 会先把这一轮收尾（发 result）、
 * 再开一轮把它跑完。所以一段里的 result 不是「结束」的充分条件——result 之后还有过程，
 * 就说明这一段又跑起来了（见 `finished`）。
 *
 * `running` 是「这条会话此刻在不在跑」：转录回放里没有 result 行，只靠扫列表会把历史
 * 轮次全判成没结束。
 */
export function turnSpans(items: Item[], running = true): TurnSpan[] {
  const spans: TurnSpan[] = [];
  let start = 0;
  // 列表开头没有用户消息（历史被窗口截断）时，这一段也算一轮，否则它的过程无处可收。
  const heads: number[] = [];
  items.forEach((item, index) => {
    if (isTurnHead(item) && index > 0) heads.push(index);
  });
  const bounds = [...heads, items.length];
  for (const end of bounds) {
    const process: Item[] = [];
    /** 最后一条「有内容的」条目与最后一条 result 的下标：判断收尾之后有没有再跑起来。 */
    let lastActivity = -1;
    /** 第一条「有内容」的条目：拿不到 result 时长时按它和 lastActivity 的时间戳算耗时。 */
    let firstActivity = -1;
    let lastResult = -1;
    let durationMs: number | undefined;
    /**
     * 本段最后一条 result 给出的结局（正常 / 被中断 / 出错）。
     *
     * 一段里可能有多条 result（插话把它拆成几个子回合），**最后一条**决定这一轮怎么
     * 收场——前面几条只是子回合的收尾，后面还在继续跑。
     */
    let ending: TurnOutcome = "ok";
    for (let i = start; i < end; i += 1) {
      const item = items[i];
      if (isProcessItem(item)) {
        process.push(item);
        lastActivity = i;
      } else if (item.kind === "assistant" && item.text.trim() !== "") {
        lastActivity = i;
      } else if (item.kind === "user") {
        // 段内只剩插话这一种 user（非插话的都已切轮）：它也算「有内容」，
        // 后面紧跟的 result 属于交棒，见 handoffResult。
        lastActivity = i;
      } else if (item.kind === "wake") {
        // 唤醒通知是这一段的起点，也算「有内容」——不然只有通知、还没吐出正文的
        // 那一瞬会被判成「最后一条内容之后没有 result」的空段。
        lastActivity = i;
      } else if (item.kind === "result") {
        lastResult = i;
        ending = isStopResult(item) ? "stopped" : item.isError ? "failed" : "ok";
        // 一段里可能有多条 result（插话把它拆成了几个子回合），整轮耗时按它们累加。
        if (typeof item.durationMs === "number") durationMs = (durationMs ?? 0) + item.durationMs;
      }
      if (lastActivity === i && firstActivity < 0) firstActivity = i;
    }
    // 只有**最后一轮**才可能还在跑：前面的轮次后面已经开了新一轮，必然结束。
    // 转录回放里没有 result 行，按「会话在不在跑」一刀切的话，历史轮次会全被判成
    // 进行中——整段历史的思考与工具都摊在外面，而会话明明正在跑最新那一轮。
    const isTail = end === items.length;
    // 结束的判据是「**最后一条内容之后**有 result」，不是「本段里有 result」：插话
    // 没赶上当前回合时，CLI 先发 result 收尾、再开一轮跑插话，那之后的内容属于仍在
    // 进行的部分。按「有 result 就算结束」的话，插话之后的思考与工具会连同前半截
    // 一起被收进「已完成」那一行（用户看到的是「插了一句，后面的思考突然折起来了」）。
    //
    // 而「插话之后**没有**任何回答就来了一条 result」是交棒，不是收尾：CLI 把插话留到
    // 下一轮了，那条 result 只是给被插话打断的这一段作个了结。按结束处理的话，收起行
    // 会先闪一下「已完成」再被新一轮的内容推翻（实测约 1 秒）。
    const handoff = lastResult > lastActivity && handoffResult(items, lastResult);
    const settledByResult = !handoff && lastResult >= 0 && lastResult > lastActivity;
    // 一条 result 都没有（转录回放）时才看会话状态。
    const settledByState = lastResult < 0 && !running;
    // **交棒只在尾轮才作数**：交棒说的是「这一轮没完，CLI 接着把插话当下一轮跑」，
    // 而后面已经开了新的一轮（`!isTail`）就说明这一段确实收尾了——再判成「还在跑」
    // 会让它永远收起不了，界面上那一段的过程一直摊着。实测：插话交棒之后用户又发了
    // 一句，前面那段的「已完成」就再也不出现。
    const finished = !isTail ? true : handoff ? false : settledByResult || settledByState;
    // **转录回放没有 result 行**（claude 只把 result 写 stdout），`durationMs` 在那里
    // 永远是 undefined——「重进前端，已完成右边的用时全丢了」就是这么来的。回放的条目
    // 带着转录里的时间戳，所以退一步按这一轮的首尾两条活动消息自己算：
    //   - 只给**已结束**的轮：还在跑的那一轮的耗时是「此刻说到哪」，没有意义；
    //   - 差值不足 1 秒不报（同一条消息被拆成多行时时间戳会撞在一起，显示「用时 0 秒」
    //     像 bug）。真·结果里 `result.duration_ms` 是 CLI 的权威口径，有就优先用它。
    if (finished && durationMs === undefined && firstActivity >= 0 && lastActivity > firstActivity) {
      const from = items[firstActivity].ts;
      const to = items[lastActivity].ts;
      if (Number.isFinite(from) && Number.isFinite(to) && to - from >= 1000) durationMs = to - from;
    }
    spans.push({
      start,
      end,
      process,
      finished,
      outcome: finished ? ending : "ok",
      durationMs,
    });
    start = end;
  }
  return spans;
}
