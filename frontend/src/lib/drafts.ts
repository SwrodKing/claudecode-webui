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

const STORAGE_KEY = "ccweb2-drafts";

/** 单条草稿的字符上限：超过就不落盘（一条巨稿写失败会连累整张草稿表）。 */
export const MAX_DRAFT_CHARS = 100_000;
/** 最多保留多少条草稿（按最近编辑）。 */
export const MAX_DRAFT_ENTRIES = 20;
/** 草稿的保留时长：太久没动过的直接丢，不占着配额。 */
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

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
export interface DraftContent {
  text: string;
  quotes: string[];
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
    // 「空草稿」是**正文和引用都空**：只引用了两段话、还没写问题，这也是一条草稿，
    // 不能因为正文是空串就丢掉（那正是用户最不想丢的那一种）。
    if (entry.text.trim() === "" && quotes.length === 0) continue;
    const at = Number.isFinite(entry.at) ? entry.at : 0;
    if (now - at > DRAFT_MAX_AGE_MS) continue;
    rows.push([key, quotes.length === 0 ? { text: entry.text, at } : { text: entry.text, quotes, at }]);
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
  return { text: entry.text, quotes: cleanQuotes(entry.quotes) };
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
  const empty = content.text.trim() === "" && quotes.length === 0;
  if (empty) {
    if (!(key in map)) return;
    delete map[key];
    writeMap(map);
    return;
  }
  if (content.text.length > MAX_DRAFT_CHARS) return;
  map[key] = quotes.length === 0 ? { text: content.text, at: now } : { text: content.text, quotes, at: now };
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
  const entry = map[from];
  if (!entry) return;
  delete map[from];
  if (!(to in map)) {
    const quotes = cleanQuotes(entry.quotes);
    map[to] = quotes.length === 0 ? { text: entry.text, at: now } : { text: entry.text, quotes, at: now };
  }
  writeMap(pruneDraftMap(map, now));
}
