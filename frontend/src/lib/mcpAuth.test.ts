import { describe, expect, it } from "vitest";
import { isMcpCallbackPath, mcpCallbackSucceeded, readMcpCallback } from "./mcpAuth";

describe("MCP 授权回调页", () => {
  it("认得出带前缀与不带前缀两种路径", () => {
    expect(isMcpCallbackPath("/app/ClaudeCode/oauth/mcp/callback", "/app/ClaudeCode")).toBe(true);
    expect(isMcpCallbackPath("/oauth/mcp/callback", "")).toBe(true);
    // 飞牛目录授权的回调页是另一条路径，别互相认领。
    expect(isMcpCallbackPath("/app/ClaudeCode/callback", "/app/ClaudeCode")).toBe(false);
    // 多一级路径不算。
    expect(isMcpCallbackPath("/app/ClaudeCode/oauth/mcp/callback/x", "/app/ClaudeCode")).toBe(false);
  });

  it("解析 code / state / error", () => {
    const ok = readMcpCallback("?code=abc&state=xyz");
    expect(ok.code).toBe("abc");
    expect(ok.state).toBe("xyz");
    expect(mcpCallbackSucceeded(ok)).toBe(true);

    const denied = readMcpCallback("?error=access_denied&error_description=nope&state=xyz");
    expect(mcpCallbackSucceeded(denied)).toBe(false);
    expect(denied.errorDescription).toBe("nope");

    // 只有 code 没 state 也算成功：state 的比对在 CLI 那边，前端不替它判。
    expect(mcpCallbackSucceeded(readMcpCallback("?code=abc"))).toBe(true);
    expect(mcpCallbackSucceeded(readMcpCallback(""))).toBe(false);
  });
});
