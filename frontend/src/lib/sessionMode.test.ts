import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SESSION_MODE,
  isChatMode,
  isMinimalMode,
  normalizeSessionMode,
  parseSessionMode,
  resetSessionModeCache,
  sessionModePref,
  setSessionModePref,
} from "./sessionMode";

describe("parseSessionMode", () => {
  it("认识的三档原样返回", () => {
    expect(parseSessionMode("standard")).toBe("standard");
    expect(parseSessionMode("minimal")).toBe("minimal");
    expect(parseSessionMode("chat")).toBe("chat");
  });

  it("localStorage 是不可信输入：空值、未知值一律折回标准模式", () => {
    expect(parseSessionMode(null)).toBe(DEFAULT_SESSION_MODE);
    expect(parseSessionMode(undefined)).toBe(DEFAULT_SESSION_MODE);
    expect(parseSessionMode("")).toBe(DEFAULT_SESSION_MODE);
    expect(parseSessionMode("Minimal")).toBe(DEFAULT_SESSION_MODE);
    expect(parseSessionMode("Chat")).toBe(DEFAULT_SESSION_MODE);
    expect(parseSessionMode("ptc")).toBe(DEFAULT_SESSION_MODE);
  });
});

describe("normalizeSessionMode", () => {
  it("只认 minimal / chat，其余（含老对话的空串）都是标准模式", () => {
    expect(normalizeSessionMode("minimal")).toBe("minimal");
    expect(normalizeSessionMode("chat")).toBe("chat");
    expect(normalizeSessionMode("standard")).toBe("standard");
    expect(normalizeSessionMode("")).toBe("standard");
    expect(normalizeSessionMode(undefined)).toBe("standard");
    expect(normalizeSessionMode(null)).toBe("standard");
    // 大小写敏感：后端只会给这几个字面量，别的都当没设置过。
    expect(normalizeSessionMode("MINIMAL")).toBe("standard");
    expect(normalizeSessionMode("CHAT")).toBe("standard");
  });

  it("isMinimalMode / isChatMode 跟着同一份归一化走", () => {
    expect(isMinimalMode("minimal")).toBe(true);
    expect(isMinimalMode("standard")).toBe(false);
    expect(isMinimalMode("chat")).toBe(false);
    expect(isMinimalMode(undefined)).toBe(false);

    expect(isChatMode("chat")).toBe(true);
    expect(isChatMode("minimal")).toBe(false);
    expect(isChatMode("standard")).toBe(false);
    expect(isChatMode(undefined)).toBe(false);
  });
});

describe("本机偏好", () => {
  beforeEach(() => {
    localStorage.clear();
    resetSessionModeCache();
  });

  it("没设置过时是标准模式", () => {
    expect(sessionModePref()).toBe("standard");
  });

  it("写进去之后读得回来", () => {
    setSessionModePref("minimal");
    expect(sessionModePref()).toBe("minimal");
    expect(localStorage.getItem("ccweb-session-mode")).toBe("minimal");
  });

  it("盘上存着不认识的值时按标准模式算", () => {
    localStorage.setItem("ccweb-session-mode", "ptc");
    expect(sessionModePref()).toBe("standard");
  });

  it("写入时也归一化：传不认识的值落盘的是 standard", () => {
    setSessionModePref("nonsense" as never);
    expect(sessionModePref()).toBe("standard");
  });
});
