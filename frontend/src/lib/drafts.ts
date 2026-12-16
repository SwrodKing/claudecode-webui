// 输入框草稿：按对话存在浏览器本地，重进前端（页面重载 / webview 被回收 /
// APP 被杀掉）之后还在。
//
// 为什么是浏览器而不是后端：草稿是「这台设备上的编辑状态」，和主题、侧栏排序一样
// 属于本机偏好，不进 settings.json——否则手机上没打完的半句会飘到 NAS 面板里。
//
// **只存正文**：附件是 File / blob，序列化不了；把 base64 塞进 localStorage 更不行
// （10MB 的图直接顶满配额，还会让别的草稿一起写失败）。
//
// 附件走另一条路：**清单**按同一个键存 localStorage（`lib/draftAttachments.ts`），
// **字节**存服务端（`/api/attachments`，见后端 `internal/attachstore`）。两个键必须
// 是同一个（`draftAttachmentKeyFor` 就是本文件的 `draftKeyFor`），否则会出现
// 「正文换了、附件没换」。待发送队列仍然只在内存里（见 lib/queue.ts）。

const STORAGE_KEY = "ccweb-drafts";

/** 单条草稿的字符上限：超过就不落盘（一条巨稿写失败会连累整张草稿表）。 */
export const MAX_DRAFT_CHARS = 100_000;
/** 最多保留多少条草稿（按最近编辑）。 */
export const MAX_DRAFT_ENTRIES = 20;
/** 草稿的保留时长：太久没动过的直接丢，不占着配额。 */
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 混排内容的一块：一段正文，或一段引用。
 *
 * **定义在这里而不是 `composerValue.ts`**：草稿是这个类型的第一持有者（落盘要它），
 * 而 `composerValue` 本来就依赖 `drafts`。反过来定义就是循环依赖。
 *
 * `para` 是**段号**：同一个段落里的块共用一个段号（引用是行内 atom，夹在正文中间时
 * 「正文 / 引用 / 正文」是三个块、但仍是**一段**）。少了它，重建时就分不出「这三个块
 * 同属一段」与「三段各自成段」，刷新后引用与手敲的文字会变成两行（实测，用户截图报过）。
 * 老草稿没有这个字段（`undefined`）：按「每块一段」还原，与旧行为一致。
 */
export type ComposerBlock =
  | { kind: "text"; text: string; para?: number }
  | { kind: "quote"; text: string; para?: number };

export interface DraftEntry {
  text: string;
  /**
   * 这一格草稿引用的正文块（每项是一段待展开的引用原文，按插入顺序）。
   *
   * 老草稿没有这个字段：读出来当 `[]`（见 `readDraftContent`）。
   */
  quotes?: string[];
  /** 最后一次编辑时间（unix ms）：决定淘汰顺序。 */
  at: number;
}

/**
 * 一条草稿里「属于正文那一格」的部分：正文 + 引用块。
 *
 * **引用块从正文里拆出来**（见 `lib/selectionQuote`）：它们在界面上是输入卡里的一枚
 * chip（主题色、悬停看全文、带删除），不是 `>` 文本，所以不能混在 `text` 里——
 * 混进去的话切对话重进前端，chip 会变成一串裸 `> ` 行躺在输入框里。
 *
 * 兼容性：老草稿没这个字段（读出来就是 `[]`），新代码写回时会补上；`text` 里如果曾经
 * 手打过 `> ` 引用行，它与 `quotes` 无关，照旧当正文。
 */
export interface DraftEntry {
  text: string;
  /**
   * 这一格草稿引用的正文块（每项是一段待展开的引用原文）。
   *
   * 与 `blocks` 的分工：`blocks` 记**位置**，这里只是引用原文的清单。为兼容
   * 「只认 quotes 的老读者」而留着，新代码读草稿一律优先用 `blocks`。
   */
  quotes?: string[];
  /**
   * 混排内容的块序列（`lib/composerValue` 的 `ComposerBlock[]`）。
   *
   * **位置全靠它**：正文与引用混排时，`text` 只能是展开后的纯文本（引用变成 `> `
   * 行），单靠 `text` + `quotes` 还原不出「引用夹在两段正文中间」——重进前端会
   * 变成「引用在前、正文在后」（实测）。老草稿没有这个字段，读出来是 `undefined`。
   */
  blocks?: ComposerBlock[];
  /** 最后一次编辑时间（unix ms）：决定淘汰顺序。 */
  at: number;
}

/**
 * 一条草稿里「属于正文那一格」的部分：正文 + 引用块 + 混排位置。
 *
 * **引用是编辑器里的行内 atom**（见 `lib/composerValue` 与 `QuoteNode`），不是
 * `>` 文本，所以不能混在 `text` 里——混进去的话切对话重进前端，芯片会变成一串
 * 裸 `> ` 行躺在输入框里。三格各管一段：
 * - `text`：展开后的纯文本，兼容只认字符串的老路径；
 * - `quotes`：引用原文清单，给不需要位置的地方用；
 * - `blocks`：真正的还原依据（位置、顺序）。
 *
 * 兼容性：老草稿没有后两个字段（读出来是 `[]` / `undefined`），调用方要能退化成
 * 「只有正文」。`text` 里如果曾经手打过 `> ` 引用行，它与这两个字段无关，照旧当正文。
 */
export interface DraftContent {
  text: string;
  quotes: string[];
  blocks?: ComposerBlock[];
}

type DraftMap = Record<string, DraftEntry>;

/**
 * draftKeyFor 返回草稿的键：有会话就用会话 id，否则按工作区分桶。
 *
 * 按会话分而不是全局一份：切回某条对话时应该看到那条对话自己的草稿，而不是
 * 上一条对话顺手打了一半的句子。还没有会话（空工作区 / 正在建）时按工作区分，
 * 别让两个目录共用同一份草稿。两者都没有就返回空串，表示不落盘。
 */
export function draftKeyFor(
  sessionId: string | null | undefined,
  workspace: string | null | undefined,
): string {
  if (sessionId) return sessionId;
  return workspace ? `ws:${workspace}` : "";
}

/** pruneDraftMap 丢掉空草稿、过期条目与超出上限的旧条目，返回新表（不改入参）。 */
export function pruneDraftMap(map: DraftMap | null | undefined, now: number = Date.now()): DraftMap {
  const rows: [string, DraftEntry][] = [];
  for (const [key, entry] of Object.entries(map ?? {})) {
    if (!key || !entry || typeof entry.text !== "string") continue;
    const quotes = cleanQuotes(entry.quotes);
    const blocks = cleanBlocks(entry.blocks);
    // 「空草稿」是**正文、引用、块全都空**：只引用了两段话、还没写问题，这也是一条
    // 草稿，不能因为正文是空串就丢掉（那正是用户最不想丢的那一种）。
    if (entry.text.trim() === "" && quotes.length === 0 && blocks === undefined) continue;
    const at = Number.isFinite(entry.at) ? entry.at : 0;
    if (now - at > DRAFT_MAX_AGE_MS) continue;
    // 只写有内容的字段：空数组 / 空块序列不落盘，省配额也让老读者看不出差别。
    const row: DraftEntry = { text: entry.text, at };
    if (quotes.length > 0) row.quotes = quotes;
    if (blocks !== undefined) row.blocks = blocks;
    rows.push([key, row]);
  }
  // 新的在前：超出上限时淘汰的必须是老草稿。
  rows.sort((a, b) => b[1].at - a[1].at);
  const out: DraftMap = {};
  for (const [key, entry] of rows.slice(0, MAX_DRAFT_ENTRIES)) out[key] = entry;
  return out;
}

/**
 * 清洗引用清单：只留非空字符串，压掉重复项。
 *
 * 同一个 localStorage 可能被手改、被别的版本写过：这里是唯一一道校验，
 * 后面的渲染直接把每一项当正文用。
 */
function cleanQuotes(quotes: unknown): string[] {
  if (!Array.isArray(quotes)) return [];
  const out: string[] = [];
  for (const item of quotes) {
    if (typeof item !== "string" || item.trim() === "") continue;
    out.push(item);
  }
  return out;
}

/**
 * 清洗块序列：只留形状正确的项。
 *
 * 与 `cleanQuotes` 同一个理由——同一个 localStorage 可能被手改、被别的版本写过。
 * 坏项**丢弃而不是整份作废**：一条坏块不该让整条草稿消失。
 */
function cleanBlocks(blocks: unknown): ComposerBlock[] | undefined {
  if (!Array.isArray(blocks)) return undefined;
  const out: ComposerBlock[] = [];
  for (const item of blocks) {
    if (!item || typeof item !== "object") continue;
    const { kind, text, para } = item as { kind?: unknown; text?: unknown; para?: unknown };
    if (typeof text !== "string") continue;
    // 段号只认非负整数（手改过的数据里可能是字符串 / 小数 / NaN）：认不出来就当没有，
    // 退化成「每块一段」——那正是老草稿的行为，不会更糟。
    const p = typeof para === "number" && Number.isInteger(para) && para >= 0 ? para : undefined;
    if (kind === "quote") {
      if (text.trim() === "") continue;
      out.push(p === undefined ? { kind: "quote", text } : { kind: "quote", text, para: p });
    } else if (kind === "text") {
      if (text === "") continue;
      out.push(p === undefined ? { kind: "text", text } : { kind: "text", text, para: p });
    }
  }
  return out.length > 0 ? out : undefined;
}

function readMap(): DraftMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return pruneDraftMap(parsed as DraftMap);
  } catch {
    // 隐私模式 / 手改坏了 JSON：当没有草稿，别拦着用户输入。
    return {};
  }
}

function writeMap(map: DraftMap): void {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 配额满 / 隐私模式：草稿只是便利功能，写失败绝不能影响发送。
  }
}

/** readDraft 读取某条对话的草稿；没有（或已过期）就是空串。 */
export function readDraft(key: string, now: number = Date.now()): string {
  return readDraftContent(key, now).text;
}

/** readDraftContent 读取草稿的正文与引用（老草稿的引用是 `[]`）。 */
export function readDraftContent(key: string, now: number = Date.now()): DraftContent {
  if (!key) return { text: "", quotes: [] };
  const entry = readMap()[key];
  if (!entry) return { text: "", quotes: [] };
  if (now - entry.at > DRAFT_MAX_AGE_MS) return { text: "", quotes: [] };
  const out: DraftContent = { text: entry.text, quotes: cleanQuotes(entry.quotes) };
  const blocks = cleanBlocks(entry.blocks);
  if (blocks !== undefined) out.blocks = blocks;
  return out;
}

/**
 * writeDraft 保存草稿的正文。空正文**且没有引用**才等于删掉这一条。
 *
 * 只引用了引用块、正文还空着时，传空串会把整条草稿（连同引用）删掉——所以这里
 * 读到已有的引用并保留它。要同时改两者请用 `writeDraftContent`。
 *
 * 超长正文**只跳过写入、不删已有草稿**：一次粘贴几十万字的日志很常见，把上一次
 * 存下的那版删掉就成了「什么都没存下」——刷新页面连之前打的字都找不回来。
 * 留着旧的那份，用户改短一点就又能正常保存。
 */
export function writeDraft(key: string, text: string, now: number = Date.now()): void {
  writeDraftContent(key, { text, quotes: readDraftContent(key, now).quotes }, now);
}

/**
 * writeDraftContent 保存正文与引用。
 *
 * 两者都空才删这一条。超长正文的处理同 `writeDraft`：跳过写入、保留旧版。
 */
export function writeDraftContent(key: string, content: DraftContent, now: number = Date.now()): void {
  if (!key) return;
  const map = readMap();
  const quotes = cleanQuotes(content.quotes);
  const blocks = cleanBlocks(content.blocks);
  const empty = content.text.trim() === "" && quotes.length === 0 && blocks === undefined;
  if (empty) {
    if (!(key in map)) return;
    delete map[key];
    writeMap(map);
    return;
  }
  if (content.text.length > MAX_DRAFT_CHARS) return;
  const entry: DraftEntry = { text: content.text, at: now };
  if (quotes.length > 0) entry.quotes = quotes;
  if (blocks !== undefined) entry.blocks = blocks;
  map[key] = entry;
  writeMap(pruneDraftMap(map, now));
}

/** dropDraft 丢掉某条对话的草稿（删对话时用）。 */
export function dropDraft(key: string): void {
  if (!key) return;
  const map = readMap();
  if (!(key in map)) return;
  delete map[key];
  writeMap(map);
}

/** 取出一条草稿的落盘形状（清洗过），并把原键删掉；没有这一条返回 null。 */
function takeDraft(map: DraftMap, key: string, now: number): DraftEntry | null {
  const entry = map[key];
  if (!entry) return null;
  delete map[key];
  // 原样搬（含 `blocks`）：混排位置不能丢。
  const quotes = cleanQuotes(entry.quotes);
  const blocks = cleanBlocks(entry.blocks);
  const moved: DraftEntry = { text: entry.text, at: now };
  if (quotes.length > 0) moved.quotes = quotes;
  if (blocks !== undefined) moved.blocks = blocks;
  return moved;
}

/**
 * moveDraft 把草稿从一个键搬到另一个键。
 *
 * 用在「新对话页的草稿 → 刚建好的会话 id」：那个新对话拿到 id 之后仍是同一条
 * 对话，输入框里的字（与引用块）不能因为换了键就消失。目标键已有草稿时不覆盖
 * （宁可留着原来那份，也不要把用户后来打的字冲掉），只丢掉旧的。
 */
export function moveDraft(from: string, to: string, now: number = Date.now()): void {
  if (!from || !to || from === to) return;
  const map = readMap();
  const moved = takeDraft(map, from, now);
  if (!moved) return;
  if (!(to in map)) map[to] = moved;
  writeMap(pruneDraftMap(map, now));
}

/**
 * carryDraft 把草稿从一个键带到另一个键，**源有内容就覆盖目标那份**。
 *
 * 用在「新对话页换工作区」（对齐 DSH 的 `selectWorkspace`）：源有正文/引用时
 * 原样写进目标并清空源；源为空时目标原样不动（不清空目标、也不写空草稿）。
 * 与 `moveDraft` 的唯一差别是目标已有草稿时谁留下：这里源赢（用户眼前那份不能丢）。
 */
export function carryDraft(from: string, to: string, now: number = Date.now()): void {
  if (!from || !to || from === to) return;
  const map = readMap();
  const moved = takeDraft(map, from, now);
  if (!moved) return;
  map[to] = moved;
  writeMap(pruneDraftMap(map, now));
}
