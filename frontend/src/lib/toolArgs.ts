// MCP 工具入参/结果里的公共取值手段。
//
// 本仓库自己那几组 MCP 服务（`ccweb-browser` / `ccweb-web` / `ccweb-office` / `ccweb`）
// 的入参形状是我们自己定的：扁平对象、字段名 snake_case、`false` 与 `0` 表示「用默认」。
// 每个服务的卡片各写一遍 `fields()` / `str()` 只会让「什么算空值」慢慢漂移，所以收在这里。
//
// **只服务本项目的服务**，第三方 MCP 工具的入参不归我们定义，别拿这套去猜它们。
import type { ToolItem } from "./model";

/** 入参当对象看；不是对象（数组 / 字符串 / null）时给空对象。 */
export function toolFields(item: ToolItem): Record<string, unknown> {
  const input = item.input;
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

/** 字符串字段，去首尾空白；其余类型给空串。 */
export function toolText(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * 「没传」的判定。
 *
 * `false` 一律算没传：本项目的布尔入参（`full_page` / `clear` / `submit` / `freeze`）
 * 默认都是假，写出来只是把 `full_page=false` 这种噪音摆到卡片上。`0` 同理——超时、
 * 上限、间隔这些字段的 0 在各自的后端实现里都是「用默认」。
 */
export function toolEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === false || v === "" || v === 0;
}

/** 值的可读形态（`true` / `500` / 字符串原样）。 */
export function toolValueText(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (v === null || v === undefined) return "";
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

/** 有协议头（`file:` / `about:` / `data:` / `https:`）。 */
export const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** `file://…` → 路径；其余原样返回（模型给本地文件时常直接写绝对路径）。 */
export function localPathOf(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (!/^file:\/\//i.test(s)) return s;
  try {
    return decodeURIComponent(new URL(s).pathname);
  } catch {
    return "";
  }
}

/**
 * 入参里 schema 之外的字段（JSON 文本；没有时是空串）。
 *
 * 后端 schema 加了字段、前端这张卡还没跟上时的一条兜底：**不丢掉、也不假装没有**，
 * 折成一小块 JSON 摆在「其它参数」里。正常路径上它一直是空的。
 */
export function unknownInputJson(item: ToolItem, known: readonly string[]): string {
  const input = toolFields(item);
  const set = new Set(known);
  const rest: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(input)) {
    if (set.has(key) || toolEmpty(value)) continue;
    rest[key] = value;
    count += 1;
  }
  if (count === 0) return "";
  try {
    return JSON.stringify(rest, null, 2) ?? "";
  } catch {
    return "";
  }
}

/** 一行 `key=value` 的小字条（调参字段用，不含目标字段与原文段）。 */
export interface ToolOption {
  key: string;
  value: string;
}

/**
 * 按给定的键顺序挑出「`key=value` 收尾信息」。
 *
 * `skip` 是不该进这一行的键：目标字段已经在标题行上、`script` / `prompt` 这类原文
 * 要单独成块。空值（`false` / `0` / 空串）不显示——那是默认值的噪音。
 */
export function toolOptions(item: ToolItem, keys: readonly string[], skip: readonly string[] = []): ToolOption[] {
  const input = toolFields(item);
  const skipped = new Set(skip);
  const out: ToolOption[] = [];
  for (const key of keys) {
    if (skipped.has(key) || key === "") continue;
    const value = input[key];
    if (toolEmpty(value)) continue;
    out.push({ key, value: toolValueText(value) });
  }
  return out;
}

/** 截断到 n 个字符（按 code point，别把 emoji / 中文切坏）。 */
export function clipText(s: string, n: number): string {
  const chars = [...s];
  return chars.length > n ? `${chars.slice(0, n).join("")}…` : s;
}
