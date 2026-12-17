// 轮末改动卡的 git 侧查询 hook：在尾轮结束后问一次后端「这一轮相对基线改了什么」。
//
// 与 `useTurnChangesPresent` 同一套时序约束：
//   - 同一轮（同一个 turnKey）只问一次，重渲染不重复发请求；
//   - 晚到的响应不能挂到下一轮上（cleanup 关活标记；key 变了旧结果自动作废）；
//   - 失败一律 fail-open 返回 null，调用方退回工具推导，不影响卡片出现。
import { useEffect, useRef, useState } from "react";
import { apiFetch } from "./runtime";
import type { GitTurnChangesResponse } from "./gitTurnChanges";

/** 单次请求超时（毫秒）：轮末卡片不能一直等 git。 */
const GIT_TURN_TIMEOUT_MS = 8000;

export function useGitTurnChanges(
  sessionId: string,
  turnKey: string,
  enabled: boolean,
): GitTurnChangesResponse | null {
  const [state, setState] = useState<{ key: string; data: GitTurnChangesResponse | null }>({
    key: "",
    data: null,
  });
  const asked = useRef("");
  const key = enabled && sessionId !== "" && turnKey !== "" ? `${sessionId}\u0000${turnKey}` : "";

  useEffect(() => {
    if (key === "") {
      asked.current = "";
      setState((prev) => (prev.key === "" ? prev : { key: "", data: null }));
      return;
    }
    if (asked.current === key) return;
    asked.current = key;
    let alive = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GIT_TURN_TIMEOUT_MS);
    void apiFetch<GitTurnChangesResponse>(
      `/api/session/turn-changes?id=${encodeURIComponent(sessionId)}`,
      { signal: controller.signal },
    )
      .then((data) => {
        if (alive) setState({ key, data });
      })
      .catch(() => {
        // 失败就退回工具推导：清掉去重标记，下次挂载还能再试。
        if (alive && asked.current === key) asked.current = "";
      })
      .finally(() => clearTimeout(timer));
    return () => {
      alive = false;
      clearTimeout(timer);
      controller.abort();
      if (asked.current === key) asked.current = "";
    };
  }, [key, sessionId]);

  return state.key === key ? state.data : null;
}
