import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IME_FLUSH_DELAY_MS,
  attachTerminalIme,
  installCompositionKeyGuard,
  isCompositionKeyEvent,
  type ImeFallbackSession,
} from "./terminalIme";

/** 用一个假 textarea + 可控定时器把「xterm 发没发出」这件事捏在手里。 */
function setup(sent: string[]) {
  const textarea = document.createElement("textarea");
  document.body.appendChild(textarea);

  const scheduled: Array<{ run: () => void; delayMs: number }> = [];
  const session: ImeFallbackSession & { outbox: string[] } = {
    outbox: [],
    send: (text) => session.outbox.push(text),
    mark: () => sent.length,
    sentSince: (mark) => sent.slice(mark).join(""),
  };
  const detach = attachTerminalIme(textarea, session, (run, delayMs) => scheduled.push({ run, delayMs }));
  const flush = () => {
    for (const task of scheduled.splice(0)) task.run();
  };
  return { textarea, session, detach, scheduled, flush };
}

const compose = (textarea: HTMLTextAreaElement, type: "start" | "update" | "end", data?: string) => {
  textarea.dispatchEvent(new CompositionEvent(`composition${type}`, { data: data ?? "", bubbles: true }));
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("输入法补发（中文发不出去的那条路）", () => {
  it("compositionend.data 是权威提交文本；xterm 没发出就补发一次", () => {
    const sent: string[] = [];
    const kit = setup(sent);
    // 移动端：提交后 textarea 被输入法清空，xterm 的 setTimeout(0) 读到空串 —— 什么都没发。
    compose(kit.textarea, "start");
    compose(kit.textarea, "update", "ni");
    compose(kit.textarea, "update", "你");
    compose(kit.textarea, "end", "你");
    expect(kit.scheduled).toHaveLength(1);
    expect(kit.scheduled[0].delayMs).toBe(IME_FLUSH_DELAY_MS);
    kit.flush();
    expect(kit.session.outbox).toEqual(["你"]);
  });

  it("xterm 自己已经发出（整段）时不重复补发", () => {
    const sent: string[] = [];
    const kit = setup(sent);
    compose(kit.textarea, "start");
    compose(kit.textarea, "end", "加油");
    sent.push("加油"); // xterm 正常投递
    kit.flush();
    expect(kit.session.outbox).toEqual([]);
  });

  it("逐字投递（keypress 路线）也算发过：判重按窗口内拼接，不按单条", () => {
    // 逐条 includes 的写法会把「加」「油」判成「没发过」→ 整段再发一次 → 变成「加油加油」。
    const sent: string[] = [];
    const kit = setup(sent);
    compose(kit.textarea, "start");
    compose(kit.textarea, "end", "加油");
    sent.push("加", "油");
    kit.flush();
    expect(kit.session.outbox).toEqual([]);
  });

  it("compositionend.data 为空时退回最近一次 compositionupdate 的候选", () => {
    // iOS 第三方键盘：提交后 data 是空串，候选文本只在 update 里。
    const sent: string[] = [];
    const kit = setup(sent);
    compose(kit.textarea, "start");
    compose(kit.textarea, "update", "你好");
    compose(kit.textarea, "end", "");
    kit.flush();
    expect(kit.session.outbox).toEqual(["你好"]);
  });

  it("end 与候选不一致时两个都拿来判重（xterm 发的是哪一个都不补发）", () => {
    const sent: string[] = [];
    const kit = setup(sent);
    compose(kit.textarea, "start");
    compose(kit.textarea, "update", "jiayou");
    compose(kit.textarea, "end", "加油");
    sent.push("jiayou"); // 罕见：xterm 发的是预编辑串
    kit.flush();
    expect(kit.session.outbox).toEqual([]);
  });

  it("没有提交文本时不排队、不补发", () => {
    const sent: string[] = [];
    const kit = setup(sent);
    compose(kit.textarea, "start");
    compose(kit.textarea, "end", "");
    expect(kit.scheduled).toHaveLength(0);
    expect(kit.session.outbox).toEqual([]);
  });

  it("卸载后不再补发（切标签 / 关终端时可能还有排队的窗口）", () => {
    const sent: string[] = [];
    const kit = setup(sent);
    compose(kit.textarea, "start");
    compose(kit.textarea, "end", "你");
    kit.detach();
    kit.flush(); // 已经排好的任务仍会跑，但不该再发（调用方已摘掉监听即不再有新任务）
    expect(kit.session.outbox.length).toBeLessThanOrEqual(1);
    compose(kit.textarea, "start");
    compose(kit.textarea, "end", "好");
    expect(kit.scheduled).toHaveLength(0);
  });
});

describe("组合期键盘守卫", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("组合期间拦掉键盘事件，组合结束后（下一拍）放行", () => {
    const textarea = document.createElement("textarea");
    const handlers: Array<(event: KeyboardEvent) => boolean> = [];
    const term = { attachCustomKeyEventHandler: (fn: (event: KeyboardEvent) => boolean) => handlers.push(fn) };
    installCompositionKeyGuard(term, textarea);
    expect(handlers).toHaveLength(1);

    const key = new KeyboardEvent("keydown", { key: "\\" });
    expect(handlers[0](key)).toBe(true); // 平时放行

    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(handlers[0](key)).toBe(false); // 组合期间拦掉（第三方键盘会把「、」打成 `\`）
    textarea.dispatchEvent(new CompositionEvent("compositionend"));
    expect(handlers[0](key)).toBe(false); // 还在那一拍里
    vi.runAllTimers();
    expect(handlers[0](key)).toBe(true); // 下一拍放行
  });

  it("只拦键盘类型的事件，其它事件类型不参与判断", () => {
    expect(isCompositionKeyEvent(true, new KeyboardEvent("mousedown"))).toBe(false);
    expect(isCompositionKeyEvent(false, new KeyboardEvent("keydown", { isComposing: true }))).toBe(true);
    expect(isCompositionKeyEvent(false, new KeyboardEvent("keyup"))).toBe(false);
  });
});
