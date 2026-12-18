// 用量投影由 host 结算（backend usage_state.go）：前端只消费
// `conversation.usage` / `session.snapshot` / 转录响应里的快照，不从流式帧自己攒。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "./useAppStore";
import type { UsageSnapshot } from "../lib/usage";

let transcript: Record<string, unknown> = { id: "c1", cwd: "/w", lines: [] };

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (path.startsWith("/api/history/transcript")) return transcript;
      return {};
    }),
  };
});

const { __resetIds } = await import("../lib/normalize");
const { __resetSyncState } = await import("./useAppStore");

const HOST_USAGE: UsageSnapshot = {
  contextTokens: 341_831,
  contextWindow: 1_000_000,
  cacheHitRate: 0.993,
  inputTokens: 2247,
  cacheReadTokens: 339_584,
  cacheCreationTokens: 0,
  sessionInputTokens: 16_230_344,
  sessionOutputTokens: 75_747,
  decodeMs: 949_879,
  decodeTokens: 177_194,
  updatedAt: 1000,
};

describe("host 用量投影", () => {
  beforeEach(() => {
    __resetIds();
    __resetSyncState();
    transcript = { id: "c1", cwd: "/w", lines: [] };
    useAppStore.setState({
      activeId: "c1",
      conversations: [{ id: "c1", cwd: "/w", title: "对话", messages: 2 }] as never,
      workspaces: [],
      sessions: [],
      items: {},
      usage: {},
      states: {},
      perms: {},
      liveTasks: {},
      error: null,
    });
  });

  it("系统通道的 conversation.usage 更新 usage 与对话列表那一行", () => {
    useAppStore.getState().applyEvent("", {
      kind: "conversation.usage",
      data: { id: "c1", usage: HOST_USAGE },
    });
    expect(useAppStore.getState().usage.c1).toEqual(HOST_USAGE);
    expect(useAppStore.getState().conversations[0].usage).toEqual(HOST_USAGE);
  });

  it("迟到的旧快照（updatedAt 更小）不会把新投影盖回去", () => {
    useAppStore.getState().applyEvent("", {
      kind: "conversation.usage",
      data: { id: "c1", usage: HOST_USAGE },
    });
    const older: UsageSnapshot = { ...HOST_USAGE, contextTokens: 800_000, updatedAt: 900 };
    useAppStore.getState().applyEvent("", {
      kind: "conversation.usage",
      data: { id: "c1", usage: older },
    });
    expect(useAppStore.getState().usage.c1?.contextTokens).toBe(341_831);
  });

  it("session.snapshot 带上 host 投影并直接落进 usage", () => {
    useAppStore.getState().applyEvent("c1", {
      kind: "session.snapshot",
      data: { info: { state: "busy" }, usage: HOST_USAGE, seq: 5, epoch: "e1" },
    });
    expect(useAppStore.getState().usage.c1).toEqual(HOST_USAGE);
  });

  it("流式 message_start / message_delta 不再在前端改用量（估算值不进上下文）", () => {
    useAppStore.getState().applyEvent("c1", {
      kind: "cli",
      seq: 1,
      data: {
        type: "stream_event",
        event: { type: "message_start", message: { id: "msg-1", usage: { input_tokens: 800_000, output_tokens: 0 } } },
      },
    });
    useAppStore.getState().applyEvent("c1", {
      kind: "cli",
      seq: 2,
      data: {
        type: "stream_event",
        event: { type: "message_delta", usage: { input_tokens: 341_831, output_tokens: 12 } },
      },
    });
    expect(useAppStore.getState().usage.c1).toBeUndefined();
  });

  it("transcript 回放采用后端随响应下发的 host 投影", async () => {
    const trUsage: UsageSnapshot = { ...HOST_USAGE, updatedAt: 2000, contextTokens: 351_261 };
    transcript = {
      id: "c1",
      cwd: "/w",
      lines: [
        { type: "user", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "hi" } },
        {
          type: "assistant",
          timestamp: "2026-01-01T00:00:05Z",
          message: { role: "assistant", content: [{ type: "text", text: "回复" }] },
        },
      ],
      usage: trUsage,
    };
    useAppStore.getState().applyEvent("c1", { kind: "session.resync", data: { seq: 7, epoch: "e2" } });
    await vi.waitFor(() => expect(useAppStore.getState().usage.c1).toBeDefined());
    expect(useAppStore.getState().usage.c1?.contextTokens).toBe(351_261);
  });
});
