// 草稿里的附件清单：按对话存在浏览器本地，字节存在服务端。
//
// 为什么拆成两半：
//   - **字节不能进 localStorage**。一张手机截图 3~5MB，base64 之后还要 ×4/3，
//     而 localStorage 整站配额通常只有 5~10MB——存一张图就能让整张草稿表写失败
//     （连带正文一起丢）。所以字节走 `/api/attachments` 落到服务端（内容寻址 +
//     过期回收，见后端 `internal/attachstore`）。
//   - **清单必须进 localStorage**。这是 DSH 没做而我们要做对的那一半：它的字节存好了，
//     但 `attachmentIds` 只在 `SessionInputShell` 的内存里，刷新之后字节还在、引用不上，
//     等于没存（见 dsh-client-ui-conversation README 的 "Browser-owned attachment File
//     objects are not persisted by this mechanism"）。
//
// 清单里只存「够画回输入框、够重新上传」的最小信息：内容地址、名字、媒体类型、字节数。
// 字节本身在需要时按 id 现取（`fetchDraftAttachment`）。

import { draftKeyFor } from "./drafts";

const STORAGE_KEY = "ccweb2-draft-attachments";

/** 单条草稿最多挂多少个附件。与发送侧 `MAX_TOTAL_BYTES` 一起把总量兜住。 */
export const MAX_DRAFT_ATTACHMENTS = 20;
/** 清单条的保留时长：与正文草稿（`DRAFT_MAX_AGE_MS`）对齐，免得「正文还在、图先没了」。 */
export const DRAFT_ATTACHMENT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** 一条已保存附件的引用（不含字节）。 */
export interface DraftAttachmentRef {
  /** 内容地址（`sha256:<hex>`），即后端存储的主键。 */
  id: string;
  name: string;
  mediaType: string;
  size: number;
  /** 最后一次保存时间（unix ms），决定淘汰顺序。 */
  at: number;
}

type Entry = { items: DraftAttachmentRef[]; at: number };
type RefMap = Record<string, Entry>;

/**
 * draftAttachmentKeyFor 返回清单的键，与正文草稿共用同一套规则。
 *
 * **必须与 `draftKeyFor` 一致**：两边的键一旦不同，就会出现「正文按会话存、附件按
 * 工作区存」，切对话时正文换了而附件没换——正是当初「粘贴的图跟着切到别的对话」那个 bug。
 */
export function draftAttachmentKeyFor(
  sessionId: string | null | undefined,
  workspace: string | null | undefined,
): string {
  return draftKeyFor(sessionId, workspace);
}

/** 丢掉过期、空清单与超出上限的条目，返回新表（不改入参）。 */
export function pruneRefMap(map: RefMap | null | undefined, now: number = Date.now()): RefMap {
  const rows: [string, Entry][] = [];
  for (const [key, entry] of Object.entries(map ?? {})) {
    if (!key || !entry || !Array.isArray(entry.items)) continue;
    const items = entry.items.filter(
      (item) =>
        item &&
        typeof item.id === "string" &&
        item.id !== "" &&
        typeof item.name === "string" &&
        typeof item.mediaType === "string" &&
        Number.isFinite(item.size),
    );
    if (items.length === 0) continue;
    const at = Number.isFinite(entry.at) ? entry.at : 0;
    if (now - at > DRAFT_ATTACHMENT_MAX_AGE_MS) continue;
    rows.push([key, { items: items.slice(0, MAX_DRAFT_ATTACHMENTS), at }]);
  }
  rows.sort((a, b) => b[1].at - a[1].at);
  const out: RefMap = {};
  for (const [key, entry] of rows) out[key] = entry;
  return out;
}

function readMap(): RefMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return pruneRefMap(parsed as RefMap);
  } catch {
    // 隐私模式 / 手改坏了 JSON：当没有附件，别拦着用户输入。
    return {};
  }
}

function writeMap(map: RefMap): void {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 配额满 / 隐私模式：清单只是便利功能，写失败绝不能影响发送。
  }
}

/** readDraftAttachments 读取某条草稿的附件清单；没有（或已过期）就是空数组。 */
export function readDraftAttachments(key: string, now: number = Date.now()): DraftAttachmentRef[] {
  if (!key) return [];
  const entry = readMap()[key];
  if (!entry) return [];
  if (now - entry.at > DRAFT_ATTACHMENT_MAX_AGE_MS) return [];
  return entry.items;
}

/**
 * writeDraftAttachments 保存某条草稿的附件清单。空数组等于删掉这一条。
 *
 * 与正文草稿同一个取舍：**超长不清旧值**。清单只存元数据，超上限只可能是挂了太多
 * 附件；那时截断到上限而不是整条删掉，用户至少还能看到前几个。
 */
export function writeDraftAttachments(
  key: string,
  items: DraftAttachmentRef[],
  now: number = Date.now(),
): void {
  if (!key) return;
  const map = readMap();
  if (items.length === 0) {
    if (!(key in map)) return;
    delete map[key];
    writeMap(map);
    return;
  }
  map[key] = { items: items.slice(0, MAX_DRAFT_ATTACHMENTS), at: now };
  writeMap(pruneRefMap(map, now));
}

/** dropDraftAttachments 丢掉某条草稿的附件清单（删对话时用）。 */
export function dropDraftAttachments(key: string): void {
  if (!key) return;
  const map = readMap();
  if (!(key in map)) return;
  delete map[key];
  writeMap(map);
}

/**
 * moveDraftAttachments 把附件清单从一个键搬到另一个键。
 *
 * 用在「新对话页的草稿 → 刚建好的会话 id」（与 `moveDraft` 同一处调用）。目标键已有
 * 清单时**合并而不是覆盖**：两边都是用户还想要的图，覆盖等于悄悄删掉一份。
 */
export function moveDraftAttachments(from: string, to: string, now: number = Date.now()): void {
  if (!from || !to || from === to) return;
  const map = readMap();
  const entry = map[from];
  if (!entry) return;
  delete map[from];
  const existing = map[to]?.items ?? [];
  const seen = new Set(existing.map((item) => item.id));
  const merged = [...existing, ...entry.items.filter((item) => !seen.has(item.id))];
  map[to] = { items: merged.slice(0, MAX_DRAFT_ATTACHMENTS), at: now };
  writeMap(pruneRefMap(map, now));
}
