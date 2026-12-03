// Bash 的附加参数：把「这条命令会怎么跑」翻译成人话。
//
// 为什么不是把入参整个摊成 JSON：`Bash` 的入参里除了 `command` / `description`，
// 真正有信息量的只有三个开关——`timeout`、`run_in_background`、
// `dangerouslyDisableSandbox`（本机 27k 次 Bash 调用里，除这两个之外只出现过这三个
// 键）。摊 JSON 的结果是审批卡上多出一块 `{ "timeout": 300000 }`：读者得自己把
// 300000 换算成 5 分钟，而 `dangerouslyDisableSandbox: true` 这一行真正的含义
// ——「这条命令要跳出沙箱跑」——一个字都没说（截图里正是如此）。
//
// **认不出的键不静默丢弃**：CLI 版本漂移会带来新参数，调用方仍要把剩下的原样列出
// （`bashExtraInput`）。少显示一个字段，等于让人在一张写着「待确认」的卡片上
// 凭猜测点允许。
import { formatDuration, formatDurationWords } from "./elapsed";
import type { Locale } from "./i18n";

/** 一条附加参数的说明。 */
export interface BashParam {
  /** 已经翻译好的一句话（「超时 5 分」/「后台运行」/「跳出沙箱」）。 */
  label: string;
  /**
   * `warn` 表示这条命令会绕开常规约束（跳出沙箱），放行前值得多看一眼；
   * `info` 只是说明它怎么跑。
   */
  tone: "info" | "warn";
}

/** 这个模块自己消费掉的键：其余的一律进 `bashExtraInput`。 */
const HANDLED = new Set(["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox"]);

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

/**
 * 超时 → 一句话。
 *
 * 中文用口语（「5 分」），英文用 mm:ss——与 `lib/elapsed` 的既有分工一致：
 * `formatDurationWords` 只有中文写法（`5 min 30 sec` 会把这一行撑得很长）。
 */
function timeoutLabel(ms: number, t: (zh: string, en?: string) => string, locale: Locale): string {
  const human = locale === "en" ? formatDuration(ms) : formatDurationWords(ms);
  return `${t("超时", "Timeout")} ${human}`;
}

/**
 * 入参里的开关 → 审批卡上那几个胶囊。
 *
 * 只认「显式给值」的：`run_in_background: false` 与 `dangerouslyDisableSandbox: false`
 * 都是默认行为，写成胶囊只会让人以为这条命令有什么特别。
 */
export function bashParams(
  input: unknown,
  t: (zh: string, en?: string) => string,
  locale: Locale = "zh",
): BashParam[] {
  const fields = record(input);
  const out: BashParam[] = [];

  const timeout = fields.timeout;
  if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) {
    out.push({ label: timeoutLabel(timeout, t, locale), tone: "info" });
  }
  if (fields.run_in_background === true) {
    out.push({ label: t("后台运行", "Background"), tone: "info" });
  }
  if (fields.dangerouslyDisableSandbox === true) {
    // 这一条的措辞要说清后果：审批卡上的「允许」在这里等于「允许它出沙箱」。
    out.push({ label: t("跳出沙箱", "Outside sandbox"), tone: "warn" });
  }
  return out;
}

/**
 * 这个模块不认识的入参（CLI 新增的参数）：原样交给调用方列出。
 *
 * 返回 `null` 表示没有剩余——调用方据此决定要不要渲染那一块。
 */
export function bashExtraInput(input: unknown): Record<string, unknown> | null {
  const fields = record(input);
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!HANDLED.has(k)) rest[k] = v;
  }
  return Object.keys(rest).length > 0 ? rest : null;
}
