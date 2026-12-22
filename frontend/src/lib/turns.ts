// 「轮」的切分：侧栏/对话区的轮次刻度与跳转都靠它（纯函数，可单测）。
//
// 我们的消息流里没有显式的 turn 字段，但每一轮都以一条用户消息开头
// （本地插入的那条，或 CLI 回显去重后的那条），所以「用户消息」就是轮的锚点。

import { isTurnHead, wakeLabel } from "./model";
import type { Item } from "./model";

export interface Turn {
  /** 在 items 里的下标。 */
  index: number;
  /** 这条用户消息的 item id（定位 DOM 元素用）。 */
  id: string;
  /** 这条用户消息的 seq（稳定，不受窗口截断影响）。 */
  seq: number;
  /** 刻度悬停/无障碍用的短标签：用户消息首行。 */
  label: string;
}

const LABEL_MAX = 40;

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  const trimmed = line.trim();
  return trimmed.length > LABEL_MAX ? `${trimmed.slice(0, LABEL_MAX)}…` : trimmed;
}

/**
 * 底栏「N 轮」该报几轮：**整份对话的轮数，不受分页影响**。
 *
 * 为什么不能数 `items`（`turnsOf`）：回放只下发尾部几轮（后端 `PageTurns=8`），
 * `items` 里只有那几轮，于是底栏写着「8 轮」而磁盘上有 22 轮——用户往上翻、
 * 点「加载更早」才一格一格涨上去。同一个界面里轨迹面板（读整份 `turns`）报的是
 * 22 轮，两处对不上（用户截图报的正是这个）。会话累计用量早就走的是同一条规矩
 * （后端 `usage` 整份下发，见 `UsageStats`），轮数没跟上。
 *
 * 基准是**整份轮清单**（后端 `turns`，与窗口无关），但清单是「上次拉转录那一刻」
 * 的快照：这之后新发的消息**不在清单里**。所以还要把本地新开的那几轮补上，
 * 否则聊到第 23 轮时底栏会一直停在 22（要刷新才动）——那又变成另一种「数不准」。
 *
 * 怎么认「清单之后新开的轮」：按**物理行号**比。清单里每一轮都有 `Row`（磁盘上的
 * 行号），消息流里回放出来的条目也带 `row`（`itemsFromTranscript` 逐条写上的），
 * 两套是同一个坐标系；行号缺省（本地新插的气泡还没落盘）或**比清单最后一轮还大**
 * 的，就是清单之后新开的轮。
 *
 * **不能拿 `outline.length` 与已加载轮数相加或取大**：清单覆盖整份，窗口内那几轮
 * 本来就在里面，加了就是重复计数。
 */
export function totalTurnCount(
  outline: readonly { row: number }[] | undefined,
  items: Item[],
): number {
  let live = 0;
  if (!outline || outline.length === 0) {
    // 没有整份清单（刚打开、请求在途，或老后端不给这个字段）：只能数已加载的。
    // 这时会短暂显示窗口内的轮数，清单到了再顶上去——与用量那条路同一档。
    for (const it of items) if (isTurnHead(it)) live += 1;
    return live;
  }
  // 清单最后一轮的行号：比它还大的轮都不在清单里。
  let maxRow = -1;
  for (const turn of outline) {
    if (typeof turn.row === "number" && turn.row > maxRow) maxRow = turn.row;
  }
  // **一行行号都没有时不敢补**：这时没有任何可靠的分界，窗口里那几轮很可能就是
  // 清单尾部那几轮，补上去等于重复计数（22 变 30，比晚一轮更糟）。宁可让新轮
  // 等到下次回放，也不要报一个虚高的数。
  if (maxRow < 0) return outline.length;
  for (const it of items) {
    if (!isTurnHead(it)) continue;
    if (it.row === undefined || it.row > maxRow) live += 1;
  }
  return outline.length + live;
}

/** 每条用户消息算一轮；没有用户消息时返回空数组（不画刻度）。 */
export function turnsOf(items: Item[]): Turn[] {
  const out: Turn[] = [];
  items.forEach((item, index) => {
    // 插话并进当前回合，不单独占一刻度（刻度是「跳到某一轮」的入口，插话不是一轮）。
    // **唤醒通知要占一刻度**：CLI 把它算作新的一轮，不占的话底下「1 轮」与刻度格数
    // 又会和收起行对不上（一段对话里被唤醒三次就是三轮）。
    // 回合**进行中**被吸收的通知不会走到这里——它压根不造 `wake`
    // （见 `normalize.applyTaskEvent`）。
    if (!isTurnHead(item)) return;
    const label =
      item.kind === "wake"
        ? wakeLabel(item)
        : item.kind === "user"
          ? firstLine(item.text)
          : "";
    out.push({ index, id: item.id, seq: item.seq, label: label || `#${index + 1}` });
  });
  return out;
}

/**
 * 「只渲染最近一批」的窗口起点（按条数切，但**不切在轮中间**）。
 *
 * 切点绝不能落在某一轮的过程里：一轮的工具调用与思考轻松超过 80 条，按条数直接切
 * 会把这一轮的用户消息整个切出去，界面上只剩一屏「正在分析请求」——用户看到的就是
 * 「我刚发的话不见了，只剩思考过程」，而且内容塌成两三行、下面大片空白。
 *
 * 规则与 `turnsOf` 一致：**每条用户消息是一轮的起点**（一次发送里的图片与附件是
 * 同一条消息里的多个 content block，不是多条 user 行）。
 *
 *   ① 当前这一轮整轮保留（无论多少条）；
 *   ② 原始切点落在某一轮中间时，往回退到那一轮的用户消息。
 *
 * 返回的是起点下标，同时也是「被隐藏的条数」。
 */
export function windowStart(items: Item[], limit: number): number {
  const raw = items.length - limit;
  if (raw <= 0) return 0;

  // 当前这一轮的开头。没有用户消息时没有「轮」，按条数切。
  let lastUser = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (isTurnHead(items[i])) {
      lastUser = i;
      break;
    }
  }
  if (lastUser < 0) return raw;
  // 切点落在当前这一轮里（或更靠后）：整轮保留，从这一轮的轮头开始。
  if (raw > lastUser) return lastUser;

  // 否则往回退到既不早于 0、也是某一轮起点的那一条。
  let cut = raw;
  while (cut > 0 && !isTurnHead(items[cut])) cut -= 1;
  return cut;
}

/**
 * 本地还有没显示完的行时，点一次「加载更多」之后的新 `limit`。
 *
 * **不能直接给 `limit` 加固定条数**（原来写的是 `+VISIBLE_STEP`）：`windowStart`
 * 的切点只落在轮首，而长对话里一轮（用户消息 + 思考/工具卡片 + 回复）经常超过
 * 80 条。加 80 后的原始切点仍落在同一轮里，`windowStart` 又退回同一个轮首——
 * 渲染结果完全没变，按钮留在原地，用户得连点好几次才跨过轮界。最后一轮比
 * `limit + 80` 还长时更糟：`raw > lastUser` 每次都返回同一个最后一轮轮首，点击
 * 全部空转。
 *
 * 所以这里按轮推进：至少露出当前起点之前的一整轮；如果那一轮不足 `minItems`
 * 条，就继续往前走，凑够一批为止；翻到文件头就全部露出。没有轮头的兜底
 * （纯按条数切）仍按 `minItems` 前进。
 */
export function nextOlderLimit(items: Item[], limit: number, minItems: number): number {
  const start = windowStart(items, limit);
  if (start <= 0) return limit;
  // 没有用户/唤醒消息时 `windowStart` 直接返回 `raw`，不是轮首——按条数前进本来就有效。
  if (!isTurnHead(items[start])) return limit + minItems;

  let cursor = start;
  while (cursor > 0 && start - cursor < minItems) {
    let prev = cursor - 1;
    while (prev > 0 && !isTurnHead(items[prev])) prev -= 1;
    if (!isTurnHead(items[prev])) {
      cursor = 0;
      break;
    }
    cursor = prev;
  }
  // 把 limit 撑到「原始切点正好落在 cursor」：cursor 是轮首（或 0），
  // 因此下一次 `windowStart` 的起点就是它，不会又被取整回原地。
  return items.length - cursor;
}

/**
 * 当前视口顶部落在哪一轮：最后一个「顶部已滚过阈值」的轮。
 *
 * tops 与 turns 一一对应（元素相对滚动容器的顶部距离）；都还没滚到时返回第一轮。
 *
 * `atBottom` 为真时直接取最后一轮：**贴底说明用户在看最新进展**。贴底那一刻视口顶部
 * 通常还停在上一轮的正文里（一轮的末尾可能就是整屏），按 top 算会一直亮着上一轮，
 * 看上去「滚到底了刻度却没走到最后一个」。
 */
export function activeTurnIndex(tops: number[], scrollTop: number, threshold = 24, atBottom = false): number {
  if (tops.length === 0) return -1;
  if (atBottom) return tops.length - 1;
  let active = 0;
  for (let i = 0; i < tops.length; i += 1) {
    if (tops[i] <= scrollTop + threshold) active = i;
    else break;
  }
  return active;
}
