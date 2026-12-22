// 审批卡的正文：把工具的入参翻成「可读的几块」，而不是一整块 JSON。
//
// 为什么是「按入参形状」而不是「按工具名」：审批卡原先是一串
// `tool_name === "Bash" ? 命令区 : tool_name === "Skill" ? 技能区 : …`，
// 于是每出现一个需要审批的新工具（`Read`、`Edit`、MCP 的写操作……）就得补一个分支，
// 漏掉的那个在卡片上只剩一块
//   { "file_path": "/vol1/.../EmptyHero.tsx" }
// ——路径被包在引号里、长到折行，人和放行与否的判断之间隔着一层 JSON 语法
// （截图复现过）。工具名是 CLI 的私有约定、会随版本漂移；而入参的**形状**是稳定的：
// 只要它有一个叫 `file_path` 的字符串，它就是「要动这个文件」，与工具叫什么无关。
//
// 所以这里只认形状：
//   - `plan` 长文本        → Markdown；
//   - `skill` + `args`     → 技能名与参数；
//   - `command`            → 命令区（shell 着色）；
//   - `*_path` / `path`    → 文件行（可点开、带体积与增删行）；
//   - `old_string`/`new_string`/`edits`/`content`/`new_source` → 行级 diff；
//   - 其余字段按值的形状摊：布尔 → 胶囊、数字 → 带单位的一句话、短字符串 → 一行
//     文本、长/多行字符串 → 代码块、标量数组 → 一组胶囊、嵌套结构 → 折叠的 JSON。
//
// **认不出的字段不能丢**（CLI 版本漂移会带来新参数）：兜底永远会把它渲染成
// `键: 值`，只是不再把整份入参糊成一块 JSON。
//
// 这份描述是纯数据（`InputPart[]`），渲染在 `components/permission/InputBody`：
// 纯函数好单测，也保证「审批卡」与将来的别的入口（比如工具卡片）能用同一套口径。
import { bashParams } from "./bashParams";
import { fileToolDiff, type DiffResult } from "./diff";
import { formatDurationWords } from "./elapsed";
import { languageForPath } from "./highlight";
import type { Locale } from "./i18n";
import type { BashParam } from "./bashParams";

/** 一枚胶囊：`超时 5 分`、`后台运行`、`跳出沙箱`。 */
export type InputPill = BashParam;

/**
 * 入参摊开之后的一块。
 *
 * `key` 保留原始字段名：既要给 React 当 key，也是「这一块对应入参的哪一项」的可查
 * 线索（悬停 / 排障时对得上协议里的字段）。
 */
export type InputPart =
  | { kind: "plan"; key: string; markdown: string }
  | { kind: "skill"; key: string; name: string; args: string }
  | { kind: "command"; key: string; command: string; pills: InputPill[] }
  | { kind: "path"; key: string; path: string; diff: DiffResult | null }
  | { kind: "diff"; key: string; label: string; diff: DiffResult }
  | { kind: "code"; key: string; label: string; code: string; lang?: string }
  | { kind: "text"; key: string; label: string; text: string }
  | { kind: "pills"; key: string; label: string; pills: InputPill[] }
  | { kind: "json"; key: string; label: string; json: string };

/**
 * 字段名的人话标签。
 *
 * 只收「看名字猜不出含义」的那些；**不在表里的字段照样渲染**（标签就是字段名本身，
 * 等宽显示）——这张表是锦上添花，不是白名单。
 */
const KEY_LABELS: Record<string, string> = {
  file_path: "文件",
  path: "路径",
  notebook_path: "笔记本",
  content: "内容",
  old_string: "原内容",
  new_string: "新内容",
  old_source: "原内容",
  new_source: "新内容",
  edits: "变更",
  command: "命令",
  description: "说明",
  skill: "技能",
  args: "参数",
  timeout: "超时",
  run_in_background: "后台运行",
  dangerouslyDisableSandbox: "跳出沙箱",
  offset: "起始行",
  limit: "行数",
  pattern: "匹配",
  glob: "文件",
  url: "地址",
  query: "查询",
  prompt: "任务说明",
  todos: "清单",
  replace_all: "全部替换",
  max_results: "结果数",
  questions: "问题",
  answers: "回答",
  plan: "计划",
  edit_mode: "编辑方式",
  cell_type: "单元格类型",
  subagent_type: "子代理类型",
  model: "模型",
  include: "包含",
  exclude: "排除",
  size: "尺寸",
  output_path: "保存路径",
  image_path: "原图",
  mask_path: "蒙版",
};

/** 路径类字段名（值必须是字符串）。 */
const PATH_KEYS = ["file_path", "path", "notebook_path"];

/** diff 类字段名：出现任意一个就按「改文件」渲染。 */
const DIFF_KEYS = ["old_string", "new_string", "edits", "content", "new_source"];

/** 这一块的值要按「大段文本」渲染的门槛（字符数 / 行数）。 */
const LONG_TEXT_CHARS = 120;

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** 字段名 → 人话标签；没有收录时原样返回（等宽显示，看得出是协议字段）。 */
function labelOf(key: string, t: (zh: string, en?: string) => string): string {
  const zh = KEY_LABELS[key];
  return zh ? t(zh, key) : key;
}

/**
 * Base64 图片 / 超长 blob 不做「一行文本」，也不塞进 DOM：审批卡上它的信息量只有
 * 「这里有这么大一坨」，写清体积就够。
 */
function blobLabel(text: string, t: (zh: string, en?: string) => string): string {
  return t(`（${text.length} 字符，不展开）`, `(${text.length} chars, not expanded)`);
}

function isBlob(text: string): boolean {
  return text.length > 2000;
}

/** 值是「大段文本」还是「一行说明」。 */
function looksLong(text: string): boolean {
  return text.includes("\n") || text.length > LONG_TEXT_CHARS;
}

/**
 * 数字字段的人话写法：`timeout` 是毫秒，要换算；其余原样。
 *
 * 与 `lib/bashParams` 同一条理由——`300000` 得读者自己换算成 5 分钟，而换算是机器
 * 该做的事。
 */
function numberText(key: string, value: number, locale: Locale): string {
  if (key === "timeout" && value > 0) {
    return locale === "en" ? `${value}ms` : formatDurationWords(value);
  }
  return String(value);
}

/**
 * 把一份工具入参摊成若干块。
 *
 * 顺序是固定的：先「这次要做什么」（计划 / 技能 / 命令），再「动哪个文件」（路径行 +
 * diff），最后才是其余字段。读者放行前先看的东西永远在最上面。
 *
 * `keepDescription` 关掉「吃掉 `description`」那一档：审批卡与卡片标题已经把那一句
 * 作为副标题显示过（见 `components/permission/PermissionPanel`），摊进正文就是同一句
 * 话说两遍。**普通工具卡片是另一个用途**（`GenericCard` 把入参摊开给人看，不吞任何
 * 字段）——那里传 `true`，否则 MCP / CLI 新增工具带回来的 `description` 会在兜底卡片
 * 里凭空消失。
 */
export function describeToolInput(
  input: unknown,
  t: (zh: string, en?: string) => string,
  locale: Locale = "zh",
  opts: { keepDescription?: boolean; labels?: Record<string, string> } = {},
): InputPart[] {
  const rec = record(input);
  // 不是对象（老版本 / 被改坏的载荷）：只能原样给出去，调用方按 JSON 渲染。
  if (!rec) return input === undefined ? [] : [{ kind: "json", key: "input", label: t("参数", "Input"), json: pretty(input) }];

  const parts: InputPart[] = [];
  const consumed = new Set<string>();
  const fieldLabel = (key: string) => opts.labels?.[key] ?? labelOf(key, t);
  const eat = (...keys: string[]) => keys.forEach((k) => consumed.add(k));

  // `description` 是「这次调用要做什么」的一句话，标题下面已经显示过一次；摊进正文
  // 就是同一句话说两遍。技能审批里它更是整份技能说明（1000+ 字符），必须丢掉。
  if (!opts.keepDescription) eat("description");

  // 计划模式：一整份 Markdown 计划，摊 JSON 是一堆 `\n`。
  const plan = str(rec.plan);
  if (plan.trim() !== "") {
    parts.push({ kind: "plan", key: "plan", markdown: plan.trim() });
    eat("plan");
  }

  // 技能：`{skill, args}`，名字 + 参数就够；技能说明在上面的 `description` 里。
  const skill = str(rec.skill).trim();
  if (skill !== "") {
    parts.push({ kind: "skill", key: "skill", name: skill, args: str(rec.args).trim() });
    eat("skill", "args");
  }

  // 命令：按 shell 命令渲染（着色 + `$` 提示符）。**有 `skill` 时不认**——那是技能名
  // 或斜杠命令，不是一条要在 shell 里跑的东西。
  const command = str(rec.command);
  if (skill === "" && command.trim() !== "") {
    // 附加参数（`timeout` / `run_in_background` / `dangerouslyDisableSandbox`）交给
    // `lib/bashParams`：它已经在那一份里写好「毫秒怎么换算、哪个开关要警示」，
    // 这里再抄一遍必然漂移。
    const pills = bashParams(rec, t, locale);
    eat("timeout", "run_in_background", "dangerouslyDisableSandbox");
    parts.push({ kind: "command", key: "command", command: command.trim(), pills });
    eat("command");
  }

  // 文件行：`file_path` / `path` / `notebook_path`。有多个时只把第一个当主路径，
  // 其余照常列出（各自可点）。
  const paths = PATH_KEYS.filter((k) => str(rec[k]).trim() !== "");
  /**
   * 这一份入参里有没有「改文件」的形状。
   *
   * `content` 单独出现**不算**：MCP 工具（发消息、写缓存）也常有一个叫 `content` 的
   * 普通字符串参数，把它画成「写入一个文件」是凭空造出一个不存在的目标。所以
   * `content` 只在**已经有路径**时才算「这个文件的新内容」；而 `old_string` /
   * `new_string` / `edits` / `new_source` 本身就说明是在改文件，没有路径也成立。
   */
  const mutateShape =
    Array.isArray(rec.edits) ||
    typeof rec.new_source === "string" ||
    (typeof rec.old_string === "string" && typeof rec.new_string === "string");
  const hasDiffFields = mutateShape || (paths.length > 0 && typeof rec.content === "string");
  const diff = hasDiffFields ? fileToolDiff({ input: rec }) : null;
  for (const key of paths) {
    parts.push({
      kind: "path",
      key,
      path: str(rec[key]).trim(),
      // 增删行跟着文件走：`path` 与 `notebook_path` 都有时，那份 diff 属于第一行。
      diff: key === paths[0] ? diff : null,
    });
    eat(key);
  }

  // 变更内容：行级 diff（新建文件时整份内容都是新增行）。
  if (diff) {
    const label =
      str(rec.content) !== "" ? t("写入内容", "Content") : t("变更内容", "Changes");
    parts.push({ kind: "diff", key: "diff", label, diff });
    eat(...DIFF_KEYS);
  }

  // 其余字段：按值的形状摊开。**不按名字白名单**——CLI 新增的参数会落到这里，
  // 于是「新参数在审批卡上消失」这件事不会再发生。
  //
  // 大段文本按**文件扩展名**推断语言：`content` / `new_string` 这些已经在 diff 里，
  // 落到这里的长文本通常仍是「这个文件的一段内容」（`Write` 之外的写入类工具），
  // 有路径就按路径着色，没有就纯文本（`prompt` / 搜索词这类本来就不是代码）。
  const lang = paths.length > 0 ? languageForPath(str(rec[paths[0]!])) : undefined;
  for (const [key, value] of Object.entries(rec)) {
    if (consumed.has(key)) continue;
    if (value === undefined || value === null) continue;
    // 显式 `false` 就是默认行为：写成胶囊等于假装这次调用有什么特别之处。
    if (value === false) continue;

    if (value === true) {
      parts.push({ kind: "pills", key, label: fieldLabel(key), pills: [{ label: fieldLabel(key), tone: "info" }] });
      continue;
    }
    if (typeof value === "number") {
      const text = numberText(key, value, locale);
      parts.push({ kind: "pills", key, label: fieldLabel(key), pills: [{ label: `${fieldLabel(key)} ${text}`, tone: "info" }] });
      continue;
    }
    if (typeof value === "string") {
      const text = value.trim();
      if (text === "") continue;
      if (isBlob(text)) {
        parts.push({ kind: "text", key, label: fieldLabel(key), text: blobLabel(text, t) });
        continue;
      }
      if (looksLong(text)) {
        parts.push({ kind: "code", key, label: fieldLabel(key), code: text, ...(lang ? { lang } : {}) });
        continue;
      }
      parts.push({ kind: "text", key, label: fieldLabel(key), text });
      continue;
    }
    // 标量数组（`pattern` 列表、`todos` 之外的简单清单）→ 一组胶囊。
    if (Array.isArray(value) && value.every((v) => typeof v === "string" || typeof v === "number")) {
      const items = value.map(String).filter((s) => s !== "");
      if (items.length > 0) {
        parts.push({ kind: "pills", key, label: fieldLabel(key), pills: items.map((s) => ({ label: s, tone: "info" as const })) });
        continue;
      }
    }
    // 嵌套结构：这是唯一还摊 JSON 的一档，且一定是为了「不丢信息」。
    parts.push({ kind: "json", key, label: fieldLabel(key), json: pretty(value) });
  }

  return parts;
}

function pretty(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    return String(v);
  }
}
