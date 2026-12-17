// 右侧栏「本轮改动」面板的数据 hook：取本轮摘要 + 当前选中文件的轮初 ↔ 轮末对比。
//
// 时序约束与 `useGitTurnChanges` / `useTurnChangesPresent` 同一套：
//   - 同一份请求（同一个 key）不重复发；
//   - 晚到的响应不能盖掉新选择（cleanup 关活标记 + AbortController）；
//   - 失败保留错误态供界面重试，不静默假装没有改动。
import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "./runtime";
import type { GitTurnChangesResponse } from "./gitTurnChanges";
import type { TurnChanges } from "./turnChanges";
import { parseTurnDiff, turnDiffUrl, type TurnDiff } from "./turnDiff";

export type TurnReviewStatus = "idle" | "loading" | "ready" | "error";

export interface TurnReviewSummary {
  status: TurnReviewStatus;
  changes: TurnChanges | null;
  retry: () => void;
}

/**
 * 取某条会话最新一轮的改动摘要（`/api/session/turn-changes`）。
 *
 * @param sessionId - 会话 id；空串不发请求。
 * @param active - 面板是否可见（隐藏的作用域不该打接口）。
 * @param version - 刷新令牌：每次从改动卡重新打开会递增，保证同一会话的新一轮
 *   也能重拉摘要（否则面板一直显示上一轮的文件列表与 diff）。
 */
export function useTurnReviewSummary(sessionId: string, active: boolean, version = 0): TurnReviewSummary {
  const [attempt, setAttempt] = useState(0);
  const key = active && sessionId !== "" ? `${sessionId}\u0000${version}\u0000${attempt}` : "";
  const [state, setState] = useState<{
    key: string;
    status: TurnReviewStatus;
    changes: TurnChanges | null;
  }>({ key: "", status: "idle", changes: null });

  useEffect(() => {
    if (key === "") {
      setState((prev) => (prev.key === "" ? prev : { key: "", status: "idle", changes: null }));
      return;
    }
    let alive = true;
    setState({ key, status: "loading", changes: null });
    const controller = new AbortController();
    void apiFetch<GitTurnChangesResponse>(
      `/api/session/turn-changes?id=${encodeURIComponent(sessionId)}`,
      { signal: controller.signal },
    )
      .then((data) => {
        if (!alive) return;
        setState({
          key,
          status: "ready",
          changes: data.available === true ? (data.changes ?? null) : null,
        });
      })
      .catch(() => {
        if (alive) setState({ key, status: "error", changes: null });
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [key, sessionId]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const cur =
    key !== "" && state.key === key
      ? state
      : { key, status: (key === "" ? "idle" : "loading") as TurnReviewStatus, changes: null };
  return { status: cur.status, changes: cur.changes, retry };
}

export interface TurnReviewDiff {
  status: TurnReviewStatus;
  diff: TurnDiff | null;
  retry: () => void;
}

/**
 * 取某个列出文件的轮初 ↔ 轮末对比（`/api/session/turn-diff`）。
 *
 * @param sessionId - 会话 id。
 * @param path - 选中文件路径（后端 `TurnFile.Path`）；空串表示没有选中文件。
 * @param enabled - 面板可见且摘要已有文件时才请求。
 * @param version - 与摘要相同的刷新令牌（见 `useTurnReviewSummary`）。
 */
export function useTurnReviewDiff(sessionId: string, path: string, enabled: boolean, version = 0): TurnReviewDiff {
  const [attempt, setAttempt] = useState(0);
  const key = enabled && sessionId !== "" && path !== "" ? `${sessionId}\u0000${path}\u0000${version}\u0000${attempt}` : "";
  const [state, setState] = useState<{
    key: string;
    status: TurnReviewStatus;
    diff: TurnDiff | null;
  }>({ key: "", status: "idle", diff: null });

  useEffect(() => {
    if (key === "") {
      setState((prev) => (prev.key === "" ? prev : { key: "", status: "idle", diff: null }));
      return;
    }
    let alive = true;
    setState({ key, status: "loading", diff: null });
    const controller = new AbortController();
    void apiFetch<unknown>(turnDiffUrl(sessionId, path), { signal: controller.signal })
      .then((raw) => {
        if (!alive) return;
        const diff = parseTurnDiff(raw) ?? ({ kind: "unavailable" } as const);
        setState({ key, status: "ready", diff });
      })
      .catch(() => {
        if (alive) setState({ key, status: "error", diff: null });
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [key, sessionId, path]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const cur =
    key !== "" && state.key === key
      ? state
      : { key, status: (key === "" ? "idle" : "loading") as TurnReviewStatus, diff: null };
  return { status: cur.status, diff: cur.diff, retry };
}
