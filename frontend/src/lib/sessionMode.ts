// 「会话模式」偏好：新建对话时用标准模式还是极简模式。
//
// 对齐 DSH 的「极简」预设。极简模式在 claude 这边是 `--bare`（见后端
// `process.Options.Minimal`），是一整套能力面：
//   - 工具只剩 Bash / Edit / Read；
//   - 系统提示词从 5669 字符掉到 170，首轮请求体从 ~48 KB 掉到 ~4.5 KB；
//   - 不加载 CLAUDE.md / 技能 / 斜杠命令 / 插件 / hook，不连接任何 MCP 服务。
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

export const SESSION_MODES = ["standard", "minimal"] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

const KEY = "ccweb2-session-mode";

/** 默认标准模式：与加入这个选择之前的行为一致。 */
export const DEFAULT_SESSION_MODE: SessionMode = "standard";

/** localStorage 是不可信输入：不认识的值一律折回默认档。 */
export function parseSessionMode(raw: string | null | undefined): SessionMode {
  return SESSION_MODES.includes(raw as SessionMode) ? (raw as SessionMode) : DEFAULT_SESSION_MODE;
}

/** 归一化后端 / 对话元数据里带回来的模式值（空串与未知值都算标准）。 */
export function normalizeSessionMode(raw: string | null | undefined): SessionMode {
  return raw === "minimal" ? "minimal" : "standard";
}

/** 极简模式下有哪些东西不可用（界面上要如实说清，别让用户以为坏了）。 */
export function isMinimalMode(mode: string | null | undefined): boolean {
  return normalizeSessionMode(mode) === "minimal";
}

let cached: SessionMode | null = null;
const listeners = new Set<() => void>();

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
  // 跨标签页同步：另一页在设置里改了默认档，这一页的新对话页也要跟着换
  // （与 `lib/busyEnter` 同一个做法）。只在有订阅者时挂监听。
  const onStorage = (event: StorageEvent) => {
    if (event.key !== KEY) return;
    cached = null; // 让下一次读取重新解析盘上的值
    fn();
  };
  if (listeners.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useSessionModePref(): SessionMode {
  return useSyncExternalStore(subscribeSessionMode, sessionModePref, sessionModePref);
}

/** 仅测试用：清掉模块缓存（`localStorage.clear()` 之后必须调它才读得到新值）。 */
export function resetSessionModeCache(): void {
  cached = null;
}
