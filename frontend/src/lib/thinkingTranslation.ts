// 思考正文的机器翻译：分片、流式调度与取消。
//
// 只翻译「完整段落」与长流式段落中达到请求长度的前缀，未完成的尾段保留原文；
// 每个展开的思考块一个控制器，折叠/卸载即 abort，迟到结果丢弃。
// 真正的网络请求与按对话落盘缓存都在后端（/api/thinking-translation）。

import { apiFetch } from "./runtime";

/** 思考翻译单次提交上限（与后端 translate.MaxTextChars 同一口径）。 */
export const DEFAULT_THINKING_TRANSLATION_MAX_CHARS = 4000;

/** 一个待翻译片段与它后面的原始空白分隔符。 */
export interface ThinkingFragment {
  text: string;
  suffix: string;
  complete: boolean;
}

/** 展示用的译文状态。 */
export interface TranslationState {
  text: string;
  pending: boolean;
  failed: boolean;
}

/** 一个可取消的片段翻译请求。 */
export type TranslateText = (text: string, signal: AbortSignal) => Promise<string>;

/**
 * 把思考正文切成完整段落与达到请求长度的片段，保留原始空白。
 * @param text - 当前思考正文，原样保留空白
 * @param running - 尾段是否还在流式增长
 * @param maxTextChars - 单次请求的 UTF-16 上限
 */
export function reasoningFragments(text: string, running: boolean, maxTextChars: number): ThinkingFragment[] {
  const result: ThinkingFragment[] = [];
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  let start = 0;
  while (true) {
    const match = separator.exec(text);
    let remaining = text.slice(start, match?.index ?? text.length);
    while (remaining.length > maxTextChars) {
      let cut = maxTextChars;
      if (/[\uD800-\uDBFF]/.test(remaining.charAt(cut - 1))) cut -= 1;
      const whitespace = remaining.slice(0, cut).search(/\s+\S*$/);
      if (whitespace > 0) cut = whitespace;
      const source = remaining.slice(0, cut);
      remaining = remaining.slice(cut);
      const suffix = remaining.match(/^\s+/)?.[0] ?? "";
      remaining = remaining.slice(suffix.length);
      result.push({ text: source, suffix, complete: true });
    }
    result.push({ text: remaining, suffix: match?.[0] ?? "", complete: match !== null || !running });
    if (match === null) return result;
    start = match.index + match[0].length;
  }
}

/**
 * 一个展开思路块的生命周期控制器：串行翻译已完成片段，缓存本次挂载期间的结果，
 * 失败后停止并等待重试，取消后忽略所有迟到结果。
 */
export class ThinkingTranslation {
  private readonly controller = new AbortController();
  private readonly cache = new Map<string, string>();
  private fragments: ThinkingFragment[] = [];
  private pending = false;
  private failed = false;

  constructor(
    private readonly maxTextChars: number,
    private readonly translate: TranslateText,
    private readonly publish: (state: TranslationState) => void,
  ) {}

  /** 采纳最新原文并继续翻译新完成的片段。 */
  update(text: string, running: boolean): void {
    this.fragments = reasoningFragments(text, running, this.maxTextChars);
    this.emit();
    void this.run();
  }

  /** 失败后重试尚未翻译的片段。 */
  retry(): void {
    this.failed = false;
    void this.run();
  }

  /** 中止请求并忽略之后的一切结果（折叠/卸载/切换设置）。 */
  dispose(): void {
    this.controller.abort();
  }

  private isDisposed(): boolean {
    return this.controller.signal.aborted;
  }

  private emit(): void {
    if (this.isDisposed()) return;
    const text = this.fragments
      .map((fragment) => {
        const content = fragment.complete ? (this.cache.get(fragment.text) ?? fragment.text) : fragment.text;
        return content + fragment.suffix;
      })
      .join("");
    this.publish({ text, pending: this.pending, failed: this.failed });
  }

  private async run(): Promise<void> {
    if (this.pending || this.failed || this.isDisposed()) return;
    let next = this.fragments.find(
      (fragment) => fragment.complete && fragment.text.trim() !== "" && !this.cache.has(fragment.text),
    );
    if (next === undefined) return;
    this.pending = true;
    this.emit();
    try {
      while (next !== undefined) {
        const translated = await this.translate(next.text, this.controller.signal);
        if (this.isDisposed()) return;
        this.cache.set(next.text, translated);
        this.emit();
        next = this.fragments.find(
          (fragment) => fragment.complete && fragment.text.trim() !== "" && !this.cache.has(fragment.text),
        );
      }
    } catch {
      if (!this.isDisposed()) this.failed = true;
    } finally {
      this.pending = false;
      this.emit();
    }
  }
}

/**
 * 请求后端翻译一个思考片段。
 * @param sessionId - 所属对话 id（后端按它落盘缓存，并解析「跟随对话模型」）
 * @param text - 片段原文
 * @param signal - 折叠/卸载时的取消信号
 */
export async function translateThinking(sessionId: string, text: string, signal: AbortSignal): Promise<string> {
  const res = await apiFetch<{ text?: unknown }>("/api/thinking-translation", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, text }),
    signal,
    cache: "no-store",
  });
  if (!res || typeof res.text !== "string") {
    throw new Error("invalid translation response");
  }
  return res.text;
}
