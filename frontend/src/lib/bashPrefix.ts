// 「免审批命令前缀」（settings.PublicSettings.bash_prefixes）的清洗与校验。
//
// 规则与后端 `settings.NormalizeBashPrefixes` 同一套：逐条 TrimSpace、丢掉空行、
// 去重（保序），挡掉会拼出畸形 allow 规则的字符。前端先挡一道的理由不是安全
// （后端才是权威），而是**让错误当场可见**——畸形规则会被 CLI 静默忽略，
// 用户会以为豁免生效了，等到的却是每条命令照样弹审批。
//
// 长度按 JS 的 `.length`（UTF-16 码元）比，后端按字节比。前缀是程序名（ASCII），
// 两者在这里不会分叉；真要填非 ASCII 的名字，后端会给出它自己的那条错误。

/** 条数上限，与后端 `settings.MaxBashPrefixes` 一致。 */
export const MAX_BASH_PREFIXES = 64;
/** 单条长度上限，与后端 `settings.MaxBashPrefixLen` 一致。 */
export const MAX_BASH_PREFIX_LEN = 64;

/**
 * 不允许出现的字符：`(` `)` `,` `:` `*` 会改变 allow 规则的语义，
 * `"` `'` `\` 会被规则解析吃掉。
 *
 * **空白也算**（与后端 `settings.NormalizeBashPrefixes` 同一份）：`--allowedTools`
 * 是逗号拼接的**单个参数**，`git status` 这种带空格的前缀在 CLI 那边会被切成两条
 * 规则、结果两条都失效——界面上显示「已保存」，实际一条都没生效。
 */
const UNSAFE_CHARS = " \t\n\r(),:*\"'\\";

export type BashPrefixError =
  | { kind: "unsafe"; value: string }
  /** 挡住的是哪一条：弹窗要用它写清楚「哪一行不对」。 */
  | { kind: "too-long"; value: string }
  | { kind: "too-many"; limit: number };

export type BashPrefixResult = { ok: true; list: string[] } | { ok: false; error: BashPrefixError };

/**
 * 把「一行一个」的草稿折成可以提交的列表。
 *
 * 空列表是合法的（用户把预填的几条全删了，那就是「一条都不豁免」）。
 */
export function normalizeBashPrefixes(rows: readonly string[]): BashPrefixResult {
  const list: string[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    const value = raw.trim();
    if (!value) continue;
    if ([...value].some((ch) => UNSAFE_CHARS.includes(ch))) {
      return { ok: false, error: { kind: "unsafe", value } };
    }
    if (value.length > MAX_BASH_PREFIX_LEN) {
      return { ok: false, error: { kind: "too-long", value } };
    }
    if (seen.has(value)) continue;
    seen.add(value);
    list.push(value);
    if (list.length > MAX_BASH_PREFIXES) {
      return { ok: false, error: { kind: "too-many", limit: MAX_BASH_PREFIXES } };
    }
  }
  return { ok: true, list };
}
