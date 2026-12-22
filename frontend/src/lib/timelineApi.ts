// 时间线的用户操作接口（优先级、讨论、暂停/继续、报告）。
import { apiFetch } from "./runtime";
import type { TimelineAnnotationTarget } from "../transport/types";

export async function setTimelinePriority(
  conversation: string,
  tree: string,
  task: string,
  priority: string | null,
): Promise<void> {
  await apiFetch("/api/timeline/priority", {
    method: "POST",
    body: JSON.stringify({ conversation, tree, task, priority }),
  });
}

export async function annotateTimeline(
  conversation: string,
  target: TimelineAnnotationTarget,
  text: string,
): Promise<{ notified: boolean }> {
  const res = await apiFetch<{ notified?: boolean }>("/api/timeline/annotate", {
    method: "POST",
    body: JSON.stringify({ conversation, target, text }),
  });
  return { notified: res.notified !== false };
}

export async function controlTimeline(
  conversation: string,
  target: TimelineAnnotationTarget,
  action: "pause" | "resume",
  text: string,
): Promise<{ notified: boolean }> {
  const res = await apiFetch<{ notified?: boolean }>("/api/timeline/control", {
    method: "POST",
    body: JSON.stringify({ conversation, target, action, text }),
  });
  return { notified: res.notified !== false };
}
