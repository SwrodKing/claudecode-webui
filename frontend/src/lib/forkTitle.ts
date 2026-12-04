// 分叉出来的对话叫什么：在原标题尾部加一个自增编号。
//
// 为什么不是「（分叉）」：分叉的转录首条消息与原会话一模一样（CLI 的 `--fork-session`
// 只是复制历史），不加工的话列表里就是两条同名对话。但**同一个源可以分叉多次**，
// 固定后缀会堆成「（分叉）（分叉）」，而且它占四个字——标题长一点就整段被截掉，
// 侧栏那一行是单行 `truncate`，实际只能显示二十来个字。
//
// 编号只占三个字符（`（1）`），源再分叉会自己变 `（2）`、`（3）`，且**撞名自动加一**
// （`taken` 是列表里已有的标题）。这与 DSH 的 `incrementedTitle` 同一规则
// （`@deepseek-ai/dsh-api-session-controller` 的 `client/sessions/service.ts`）。
import type { Locale } from "./i18n";

/**
 * 标题长度上限，与后端 `normalizeTitle` 的 `maxTitleRunes` 同一数字。
 *
 * 不夹的话：一条已经 120 字的自定义标题，分叉时追加 `（1）` 会被后端回 400，
 * 而此时新会话**已经建好并起了进程**——前端只剩「分叉失败」一条误导性的提示。
 */
export const MAX_TITLE_RUNES = 120;

/** 尾部编号的括号形态：沿用源标题自己用的那一套，别把 `build (4)` 变成 `build（4）`。 */
type SuffixStyle = "ascii" | "full";

/** 把标题拆成「主体 + 尾部编号」；没有编号时 `n` 为 undefined。 */
function splitNumber(title: string): { base: string; n?: number; style: SuffixStyle } {
  const trimmed = title.trim();
  // 半角与全角括号都要认：老标题可能是 `xxx (2)`，而我们自己写的是 `xxx（2）`。
  const ascii = /^(.*)\((\d+)\)$/u.exec(trimmed);
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) {
    return { base: ascii[1].trimEnd(), n: Number(ascii[2]), style: "ascii" };
  }
  const full = /^(.*)（(\d+)）$/u.exec(trimmed);
  if (full?.[1] !== undefined && full[2] !== undefined) {
    return { base: full[1].trimEnd(), n: Number(full[2]), style: "full" };
  }
  return { base: trimmed, style: "full" };
}

/** 编号后缀：括号跟随 `style`（源标题原有形态），缺省时跟随界面语言。 */
function numbered(n: number, locale: Locale, style?: SuffixStyle): string {
  const ascii = (style ?? (locale === "en" ? "ascii" : "full")) === "ascii";
  return ascii ? ` (${n})` : `（${n}）`;
}

/** 主体 + 后缀，超长时截主体（后缀不能被截掉，它正是分叉的标记）。 */
function fit(base: string, suffix: string): string {
  // 半角后缀自带前导空格，主体已经 trimEnd 过，拼起来正好一个空格。
  const room = MAX_TITLE_RUNES - Array.from(suffix).length;
  const chars = Array.from(base);
  return `${chars.length > room ? chars.slice(0, Math.max(0, room)).join("").trimEnd() : base}${suffix}`;
}

/** 标题的下一个编号版本；无编号的从 `（1）` 起。 */
export function incrementedTitle(title: string, locale: Locale = "zh"): string {
  const { base, n, style } = splitNumber(title);
  return fit(base, numbered((n ?? 0) + 1, locale, n === undefined ? undefined : style));
}

/**
 * 分叉出来的对话标题：`source` 的下一个未占用编号。
 *
 * `taken` 传列表里**现在显示的**标题（含那些回落到首条消息的），不只是用户重命名过
 * 的那些：两条同源分叉通常都没有自定义标题，只比自定义标题的话永远只得到 `（1）`。
 */
export function forkTitle(source: string, taken: Iterable<string>, locale: Locale = "zh"): string {
  const used = new Set<string>();
  for (const title of taken) used.add(title.trim());
  let next = incrementedTitle(source, locale);
  // 上限只是防御：`taken` 是有限集合，正常情况下第一两次就命中空位。
  for (let i = 0; i < 1000 && used.has(next); i += 1) next = incrementedTitle(next, locale);
  return next;
}
