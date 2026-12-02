// 右侧栏文件预览的「自动换行」开关。
//
// 默认开：右侧栏宽度是拖出来的，窄栏里的横向滚动条基本没法用（与 Git diff 同一条理由）；
// 但源码逐行带行号，看大段代码时也有人更想要「一行就是一行」，所以给个开关。
//
// **不落盘**：它跟这段阅读习惯走，不值得为它多加一个 localStorage 键（与 Git 面板那枚
// 开关同一条规矩）。**放在模块级而不是组件 state**：`FilePreview` 的两个调用方
// （`FilesPanel` 的预览态、`FileTabPanel`）都按 `key={path}` 挂载，换一个文件就重挂一次
// ——组件内的状态会让开关自己弹回默认值，用户看到的是「关掉换行，切到下一个文件又折行了」。
import { useSyncExternalStore } from "react";

let wrap = true;
const listeners = new Set<() => void>();

export function previewWrap(): boolean {
  return wrap;
}

export function setPreviewWrap(next: boolean): void {
  if (next === wrap) return;
  wrap = next;
  for (const fn of listeners) fn();
}

export function subscribePreviewWrap(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function usePreviewWrap(): boolean {
  return useSyncExternalStore(subscribePreviewWrap, previewWrap, previewWrap);
}

/** 仅测试用：复位成默认值。 */
export function resetPreviewWrap(): void {
  wrap = true;
}
