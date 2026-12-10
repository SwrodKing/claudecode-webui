// `ready` / `status` 不能依赖 `WebSocket.OPEN` 这个静态常量。
//
// 临床上见过的一类替身（测试里的 FakeWS、少数 polyfill / 打包环境）没有在构造函数
// 上挂 OPEN：那时 `WebSocket.OPEN` 与 `ws.readyState` 都是 undefined，
// `undefined === undefined` 成立，一条**从没连上**的 socket 被判成「已就绪」。
// 后果不是测试问题——`sendPrompt` 会对着它 send，消息静默丢掉。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeClient } from "./client";

class BareWS {
  // 故意不定义 static OPEN / CONNECTING
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  send() {}
  close() {}
}

describe("连接可用性的判据不依赖构造函数上的常量", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", BareWS as unknown as typeof WebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("只有真正 open（readyState=1）才算就绪", async () => {
    const c = new ClaudeClient("s1", "t", { onEvent: () => {} });
    // 还没 connect：没有 socket，ready 必须为假。
    expect(c.ready).toBe(false);
    c.connect();
    // 替身停在 CONNECTING（readyState 0）：仍然不算就绪。
    expect(c.ready).toBe(false);
    expect(c.status).not.toBe("open");
  });
});
