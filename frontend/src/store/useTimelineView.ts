// 读取某条对话的时间线视图：打开对话时拉一次，timeline_* 工具结果变化时补拉。
import { useEffect } from "react";
import { timelineToolSignal } from "../lib/timeline";
import { useAppStore } from "./useAppStore";
import { useTimelineStore, type TimelineEntry } from "./useTimelineStore";

export function useTimelineView(
  sessionId: string | null,
  enabled: boolean,
  active = true,
): TimelineEntry | undefined {
  // 直接选「工具结果签名」而不是整份 items：流式 token 帧会频繁换 items 数组，
  // 但签名不变时 selector 返回同一个字符串，不会触发重渲染。
  const signal = useAppStore((s) =>
    sessionId && active ? timelineToolSignal(s.items[sessionId]) : "",
  );
  const entry = useTimelineStore((s) => (sessionId ? s.entries[sessionId] : undefined));
  const load = useTimelineStore((s) => s.load);
  useEffect(() => {
    if (!enabled || !sessionId || !active) return;
    void load(sessionId);
  }, [enabled, sessionId, active, signal, load]);
  return entry;
}
