// 转录保留期倒计时（纯函数，便于单测）。
//
// 谁在删：claude 自己按 `cleanupPeriodDays`（设置 → CLI 的「转录保留期」，默认 180、
// 范围 30–3650）定期扫 `~/.claude/projects` 删旧 jsonl。我们**不自己删**，只把天数
// 交给会话进程，见坑库 docs/pitfalls/persistence-replay 的 4.4.2。
//
// 倒计时从哪算：**转录文件的 mtime**。实测（2.1.346）sweep 的判据是 mtime，
// 不是内容里的 timestamp——「内容时间戳 200 天前、mtime 是现在」的文件不会被删，
// 反之会。所以这里必须用后端下发的 `file_mod_time`，不能拿 `created_at` /
// `last_message_at` / `last_active` 顶替：前者是创建时刻，中者只认用户说的话
// （助手行追加会 touch 文件却不动它），后者是打开时间（打开对话不写转录、不续命）。
//
// 第二条要知道的事实：**过期不等于立刻消失**。sweep 每进程每天最多跑一次
// （哨兵 `~/.claude/.last-cleanup`），所以超过保留期的对话会以「已过期、等清理」
// 的状态再躺一阵。界面上照实说，不要写成「今天就会被删」。

import type { ConversationInfo } from "../transport/types";
import { timeValue, sortByRecent } from "./conversations";
import { tr, type Locale } from "./i18n";

export const DAY_MS = 86_400_000;

/** 快过期的判定线（天）。 */
export const EXPIRY_SOON_DAYS = 15;



export interface RetentionExpiry {
  /** 距过期还有几天（向上取整；已过期是 0）。 */
  daysLeft: number;
  /**
   * 已经超过保留期。
   *
   * **不代表文件已被删**：进程的 sweep 每天最多跑一次，过期之后还要等下一次。
   */
  expired: boolean;
}

/**
 * 这条对话还剩多久过期；算不出来（没有转录 / 保留期非法）返回 null。
 *
 * 没有转录的条目返回 null 而不是 0：新建的空对话、以及 claude 已经把它转录清掉的
 * 空壳记录都没有「倒计时」可言，显示成「已过期」是撒谎。
 */
export function retentionExpiry(
  c: Pick<ConversationInfo, "file_mod_time">,
  periodDays: number,
  now = Date.now(),
): RetentionExpiry | null {
  const mod = timeValue(c.file_mod_time);
  const days = Math.floor(periodDays);
  if (mod <= 0 || !Number.isFinite(days) || days <= 0) return null;
  const raw = (mod + days * DAY_MS - now) / DAY_MS;
  return { daysLeft: Math.max(0, Math.ceil(raw)), expired: raw <= 0 };
}

/** 行上那句倒计时；算不出来返回空串（调用方据此不渲染这一段）。 */
export function expiryLabel(expiry: RetentionExpiry | null, locale: Locale = "zh"): string {
  if (!expiry) return "";
  if (expiry.expired) return tr(locale, "已过保留期", "past retention");
  if (expiry.daysLeft <= 1) return tr(locale, "今天过期", "expires today");
  return tr(locale, `还剩 ${expiry.daysLeft} 天过期`, `${expiry.daysLeft} d to expiry`);
}

/** 该不该用警示色：已过期或落在 `EXPIRY_SOON_DAYS` 以内。 */
export function expirySoon(expiry: RetentionExpiry | null): boolean {
  if (!expiry) return false;
  return expiry.expired || expiry.daysLeft <= EXPIRY_SOON_DAYS;
}

/** 历史记录页的排序方式。 */
export type HistorySort = "recent" | "title" | "retention";

/**
 * 按名称排（区分语言的 `localeCompare`，中文按拼音、英文按字母）。
 *
 * 用 `localeCompare` 而不是 `<`：标题大多是中文，按码位比大小会把同一批对话排得
 * 毫无规律（而 `localeCompare('zh')` 是拼音序）。`numeric` 让「会话 2」排在
 * 「会话 10」前面。
 */
export function sortByTitle(list: ConversationInfo[], locale: Locale = "zh"): ConversationInfo[] {
  const tag = locale === "en" ? "en" : "zh-CN";
  return [...list].sort((a, b) =>
    (a.title ?? "").localeCompare(b.title ?? "", tag, { numeric: true, sensitivity: "base" }),
  );
}

/**
 * 按保留期排：**快过期的排最上面**（用户要处理的先出现）。
 *
 * 没有转录的那几条（新建的空对话、已被清掉的空壳）没有倒计时，一律排到最后并保持
 * 「最近更新」的相对顺序——把它们混进中间会让「还剩 3 天」的行前后夹两条没有天数的
 * 行，整列读起来没有方向。
 */
export function sortByRetention(list: ConversationInfo[], periodDays: number): ConversationInfo[] {
  const days = Math.floor(periodDays);
  const withExpiry: { c: ConversationInfo; at: number }[] = [];
  const noExpiry: ConversationInfo[] = [];
  for (const c of list) {
    // 排序用**精确的过期时刻**（mtime + 保留期），不用 `daysLeft`：后者是向上取整的
    // 展示值，同一天内的几条会打平，顺序就退化成输入顺序了。
    const mod = timeValue(c.file_mod_time);
    if (mod <= 0 || !Number.isFinite(days) || days <= 0) noExpiry.push(c);
    else withExpiry.push({ c, at: mod + days * DAY_MS });
  }
  withExpiry.sort((a, b) => a.at - b.at);
  return [...withExpiry.map((x) => x.c), ...sortByRecent(noExpiry)];
}

/**
 * 按当前模式排序（历史记录页唯一入口）。
 *
 * 「保留时间」这一档不需要 `now`：它比的是**过期时刻**本身（mtime + 保留期），
 * 与此刻几点无关——把 `now` 掺进来只会让「按剩余天数排序」在同一天内的几条之间
 * 打平，顺序退化成输入顺序。
 */
export function sortHistory(
  list: ConversationInfo[],
  sort: HistorySort,
  opts: { periodDays: number; locale?: Locale },
): ConversationInfo[] {
  if (sort === "title") return sortByTitle(list, opts.locale ?? "zh");
  if (sort === "retention") return sortByRetention(list, opts.periodDays);
  return sortByRecent(list);
}

/** 统计：总条数 + 快过期的条数（都基于**完整**列表，不跟着搜索框变）。 */
export function retentionStats(
  list: ConversationInfo[],
  periodDays: number,
  now = Date.now(),
): { total: number; expiringSoon: number } {
  let expiringSoon = 0;
  for (const c of list) {
    const expiry = retentionExpiry(c, periodDays, now);
    if (expiry && expiry.daysLeft <= EXPIRY_SOON_DAYS) expiringSoon += 1;
  }
  return { total: list.length, expiringSoon };
}

const SORTS: HistorySort[] = ["recent", "title", "retention"];
const SORT_KEY = "ccweb-history-sort";

/** localStorage 是不可信输入：不认识的值回落「最近更新」。 */
export function parseHistorySort(raw: unknown): HistorySort {
  return typeof raw === "string" && (SORTS as string[]).includes(raw) ? (raw as HistorySort) : "recent";
}

/** 读排序偏好（只存本机：这是「我这一屏怎么看」，不是对话本身的属性）。 */
export function loadHistorySort(): HistorySort {
  try {
    return parseHistorySort(localStorage.getItem(SORT_KEY));
  } catch {
    return "recent";
  }
}

export function saveHistorySort(sort: HistorySort): void {
  try {
    localStorage.setItem(SORT_KEY, sort);
  } catch {
    /* 隐私模式 */
  }
}
