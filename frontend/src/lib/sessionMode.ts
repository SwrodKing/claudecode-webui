// 「会话模式」偏好：新建对话用标准模式、极简模式还是聊天模式。
//
// 对齐 DSH 的三个预设。三档在 claude 这边的启动参数分别是：
//   - 标准（standard）：什么都没有，全量工具面；
//   - 极简（minimal）：`--bare`，只有 Bash / Edit / Read，不加载 CLAUDE.md / 技能 /
//     插件 / hook，不连接任何 MCP 服务，系统提示词从 5669 字符掉到 170；
//   - 聊天（chat）：`--bare --tools ""` + 只连内置搜索这一个 MCP（`--mcp-config`
//     内联 + `--strict-mcp-config`）+ `--append-system-prompt` 补一段说明。对齐
//     DSH 的 chat preset：一个本地工具都没有，只联网搜索。附件走内联（没有 Read，
//     路径引用是读不到的）。
//
// 三件事必须分清：
//   1. **这条对话用什么模式**，是对话自己的属性（后端记在 conversations.json 里），
//      进程启动时定死、中途改不了——想换模式就新建一条对话。
//   2. **新对话默认用哪一档**，是本机偏好（`sessionModePref`），和主题、过程展示
//      同一类：不进 `settings.json`，换台设备各调各的。入口只有「设置 → CLI」。
//   3. **这一张新对话页当前选的是哪一档**（`store.newChatMode`）：初始值取 2，用户
//      在胶囊上改只改 3，**不写回 2**——那是「这次新建用哪个模式」，不是全局设置。
//      新建结束复位回 2。
//
// 这个模块只管第 2 件事（第 3 件在 store 里）；第 1 件由 `store.createSession` 随请求
// 发给后端。
import { useSyncExternalStore } from "react";

export const SESSION_MODES = ["standard", "minimal", "chat"] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

const KEY = "ccweb-session-mode";

/** 默认标准模式：与加入这个选择之前的行为一致。 */
export const DEFAULT_SESSION_MODE: SessionMode = "standard";

/** localStorage 是不可信输入：不认识的值一律折回默认档。 */
export function parseSessionMode(raw: string | null | undefined): SessionMode {
  return SESSION_MODES.includes(raw as SessionMode) ? (raw as SessionMode) : DEFAULT_SESSION_MODE;
}

/** 归一化后端 / 对话元数据里带回来的模式值（空串与未知值都算标准）。 */
export function normalizeSessionMode(raw: string | null | undefined): SessionMode {
  return raw === "minimal" || raw === "chat" ? raw : "standard";
}

/** 极简模式下有哪些东西不可用（界面上要如实说清，别让用户以为坏了）。 */
export function isMinimalMode(mode: string | null | undefined): boolean {
  return normalizeSessionMode(mode) === "minimal";
}

/** 是不是聊天模式（只有联网搜索、没有本地工具的纯对话）。 */
export function isChatMode(mode: string | null | undefined): boolean {
  return normalizeSessionMode(mode) === "chat";
}

let cached: SessionMode | null = null;
const listeners = new Set<() => void>();
// 跨标签页同步用**一份**模块级监听：每个订阅者各造一个 onStorage 并在自己的卸载里
// removeEventListener 会让「先挂的卸载了、后挂的还活着」时移除错函数、首个监听永久残留。
let storageBound = false;
function onStorage(event: StorageEvent) {
  if (event.key !== KEY) return;
  cached = null; // 让下一次读取重新解析盘上的值
  for (const fn of [...listeners]) fn();
}
function bindStorage() {
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  window.addEventListener("storage", onStorage);
}
function unbindStorage() {
  if (!storageBound || typeof window === "undefined" || listeners.size > 0) return;
  storageBound = false;
  window.removeEventListener("storage", onStorage);
}

export function sessionModePref(): SessionMode {
  if (cached !== null) return cached;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    raw = null; // 隐私模式 / 配额异常：当没设置过
  }
  cached = parseSessionMode(raw);
  return cached;
}

export function setSessionModePref(next: SessionMode): void {
  const value = parseSessionMode(next);
  cached = value;
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // 写不进去只影响「下次打开」，当前会话照常生效
  }
  for (const fn of listeners) fn();
}

export function subscribeSessionMode(fn: () => void): () => void {
  listeners.add(fn);
  bindStorage();
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) unbindStorage();
  };
}

export function useSessionModePref(): SessionMode {
  return useSyncExternalStore(subscribeSessionMode, sessionModePref, sessionModePref);
}

/** 仅测试用：清掉模块缓存（`localStorage.clear()` 之后必须调它才读得到新值）。 */
export function resetSessionModeCache(): void {
  cached = null;
}
