// 归一化的最小公共件：id 生成、`seq` 递增、宽泛类型收窄、ANSI 清洗。
//
// `nextId` 的计数器**全库只有这一份**：Item 的 id 是渲染时的 key 与去重标识，
// 从两处各发一个计数器，两个不同来源的条目就会撞 id。任何新增的 Item 都走它。

import type { Item } from "../model";

let idCounter = 0;

export function nextId(): string {
  idCounter += 1;
  return `it-${idCounter}`;
}

/** 仅用于测试：重置 id 计数器。 */
export function __resetIds(): void {
  idCounter = 0;
}

export function seqOf(items: Item[]): number {
  return items.length === 0 ? 0 : items[items.length - 1].seq + 1;
}

export type Raw = Record<string, unknown>;

export function asRecord(v: unknown): Raw | undefined {
  return v && typeof v === "object" ? (v as Raw) : undefined;
}

export function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function int(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

// CSI（颜色/光标/清屏）、OSC（窗口标题、超链接）、其余单字符 ESC 序列。
// 只清颜色不够用：进度条、光标控制、超链接都会出现在 hooks 输出里，
// 留在正文里就是一堆 `[2K`、`]8;;` 之类的乱码。
// eslint-disable-next-line no-control-regex
const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

// eslint-disable-next-line no-control-regex
const CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

// eslint-disable-next-line no-control-regex
const ESC_RE = /\u001b[@-_]/g;

/** 去掉终端转义，并把 `\r` 覆盖还原成最终那一版（进度条会把同一行刷很多遍）。 */
export function stripAnsi(s: string): string {
  return s
    .replace(/\r\n/g, "\n")
    .replace(OSC_RE, "")
    .replace(CSI_RE, "")
    .replace(ESC_RE, "")
    .split("\n")
    .map((line) => (line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line))
    .join("\n");
}
