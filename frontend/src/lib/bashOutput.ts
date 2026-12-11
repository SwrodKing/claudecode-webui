// Bash 工具卡「输出面板」要显示什么：无输出、行数。
//
// `tool_use_result` 里 `stdout` / `stderr` 是机读事实；`result` 那串文本是**界面
// 文案**——无输出时它给一句英文说明（`(Bash completed with no output)`），有输出时
// 是内容本身。
//
// 判据按顺序走四条（**顺序本身是判据的一部分**，别调换，理由见每条后面）：
//   1. `stdout` / `stderr` 任一非空 → **有输出**；
//   2. 文案是空串或那句已知哨兵 → **收掉**；
//   3. 除 `stdout`/`stderr` 外还有任何有值的字段 → **有输出**（正文得留着）；
//   4. 都不匹配 → **收掉**（认不出的措辞 + 没有附加信息，按「没吐字节」处理）。
//
// **为什么 2 在 3 前面**：单看字段会把附加字段当成正文的替代品。实测本机 37,427 条
// Bash 结果里，114 条 `stdout`/`stderr` 双空、却带着
// `returnCodeInterpretation: "No matches found"`——正文仍是那句哨兵，用户看到的还是
// 一个「输出 / 1 行」的空壳。3 排在 2 前面的话，这个 bug 就留着。
//
// **为什么 3 存在**：先前的白名单写法（只认 `backgroundTaskId` / `persistedOutputPath`）
// 漏掉 7 条 `staleReadFileStateHint`——`stdout`/`stderr` 双空、正文是
// `[This command modified 1 file you've previously read: … Call Read before editing.]`，
// 那句提示是模型和用户唯一的线索，判成空就没了。CLI 还在继续加字段
// （`backgroundOutputPath` / `backgroundCwdHint` / `backgroundedToDeliverMessage` /
// `gitOperation` 都是后来才出现的），所以是黑名单：**看不懂的字段一律当「有东西」**。
//
// **为什么 4 存在**：CLI 换一次措辞，2 就失效；但那时「没有附加字段」说明这次调用
// 什么也没留下，收掉是对的。万一以后真出现「换措辞 + 带新字段」的组合，3 会兜住
// （最坏是退回改动前的「1 行折叠框」，不会藏真输出）。
//
// 抽成纯函数而不是留在组件里：这条判据要能用真实转录的字段形态来测（见
// `bashOutput.test.ts`），而组件只能靠 DOM 文本间接断言。

import type { ToolItem } from "./model";

/**
 * CLI 对「跑完了但没吐字节」给的固定说明。
 *
 * 比对它**只用于判定「可以收」**，从不用于判定「有输出」——认不出的文案走第 4 条，
 * 所以 CLI 改措辞不会导致真输出被藏。
 */
const EMPTY_OUTPUT_SENTINEL = "(Bash completed with no output)";

/** 第 1 条：字段里有没有字节。 */
function hasBytes(r: Record<string, unknown>): boolean {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return text(r.stdout) !== "" || text(r.stderr) !== "";
}

/** 第 2 条：文案是不是「空壳说明」。 */
function isSentinelText(result: string): boolean {
  const t = result.trim();
  return t === "" || t === EMPTY_OUTPUT_SENTINEL;
}

/**
 * 第 3 条：除 `stdout`/`stderr` 外，有没有字段说明这次调用留下了东西。
 *
 * **布尔一律不算**：`dangerouslyDisableSandbox` / `interrupted` 是状态位，说明发生了
 * 什么，正文里没有与它对应的字节。字符串 / 数字 / 非空对象才算。
 */
function hasExtraField(r: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(r)) {
    if (k === "stdout" || k === "stderr") continue;
    if (v === undefined || v === null || v === false || v === "") continue;
    if (typeof v === "boolean") continue;
    if (Array.isArray(v)) {
      if (v.length > 0) return true;
      continue;
    }
    if (typeof v === "object") {
      if (Object.keys(v as object).length > 0) return true;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * 这次调用该不该收成「（这条命令没有打印任何输出）」。
 *
 * 拿不到 `structured` 时（老数据、或一条 user 行里有多个 `tool_result`，见
 * `normalize/user.ts` 里那段说明）**不冒充知道**：退回「整段文本为空」这一条最保守
 * 的判断，宁可保留一块可折叠正文，也不把真输出藏掉。
 *
 * **报错的空输出不收**：`is_error` 时那行说明就是唯一线索，收掉会把错误信息本身
 * 吞掉（红色正文也没了）。这一条由 `bashOutputOf` 负责，不在这里判。
 */
export function isEmptyOutput(item: ToolItem): boolean {
  if (item.result === undefined) return false;
  const s = item.structured;
  if (!s || typeof s !== "object") return item.result.trim() === "";
  const r = s as Record<string, unknown>;
  if (hasBytes(r)) return false;
  if (isSentinelText(item.result)) return true;
  if (hasExtraField(r)) return false;
  return true;
}

export interface BashOutput {
  /** 确实没吐字节：面板换成一句人话，不占一个可展开的空框。 */
  empty: boolean;
  /** 行数，按真输出算（末尾换行不多算一行）。 */
  lines: number;
}

/** 输出面板要用的两样东西。 */
export function bashOutputOf(item: ToolItem): BashOutput {
  if (item.result === undefined) return { empty: false, lines: 0 };
  if (!item.isError && isEmptyOutput(item)) return { empty: true, lines: 0 };
  const trimmed = item.result.replace(/\n+$/, "");
  return { empty: false, lines: trimmed === "" ? 0 : trimmed.split("\n").length };
}
