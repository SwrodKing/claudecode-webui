// 轮末改动卡的「还在不在」查询 hook：把 `lib/turnChangesPresence` 接到 React 生命周期上。
//
// 为什么单列一个文件而不是塞进 `MessageList`：那段逻辑要处理三件容易出错的时序——
//   ① **同一批文件只问一次**：`MessageList` 的 `latestChanges` 会在 `running` 翻转、
//      重连等时机换一个新对象（即使文件清单没变）。按**文件清单的签名**去重，
//      而不是按对象身份，才不会反复发请求、也不会把已经查到的结果清掉闪一下；
//   ② **晚到的响应不能盖掉新一轮的结果**：用户已经发了下一条消息、卡片换了一轮，
//      上一轮的 `gone` 回来时不能按路径去删新卡里的同名文件——用 cleanup 关掉活标记；
//   ③ **上一轮的存在性事实不能拿来删这一轮**：文件清单变了就把表清空，重新问。
//
// 口径与 `lib/turnChangesPresence` 一致：只有 404 才算 `gone`，其余一律保留。
import { useEffect, useMemo, useRef, useState } from "react";
import { checkPaths, omitGoneFiles, type PathPresence } from "./turnChangesPresence";
import type { TurnChanges } from "./turnChanges";
import { absolutePath } from "./filePath";

const EMPTY: ReadonlyMap<string, PathPresence> = new Map();

/**
 * 这一轮改动涉及的文件清单签名（`cwd` + 每个文件的绝对路径）。
 *
 * 只用路径、不带增删行数：同一批文件的计数变了（例如工具结果晚到一帧）不必重查
 * 「还在不在」。
 */
function filesSignature(changes: TurnChanges | null): string {
  if (changes === null) return "";
  const keys: string[] = [];
  for (const f of changes.files) {
    const abs = absolutePath(f.path, changes.cwd) || f.path;
    if (abs !== "") keys.push(abs);
  }
  keys.sort();
  return `${changes.cwd}\u0000${keys.join("\u0000")}`;
}

/**
 * 把 `changes` 过一遍存在性检查。
 *
 * **检查没回来之前就返回原样的 `changes`**（不等、不闪）：卡片先按工具调用画出来，
 * stat 回来只可能「少一行」（确实被删了）。反过来「先空着等 100ms」会让每轮结尾都
 * 出现一次「卡片晚一拍才冒出来」。
 *
 * @param changes - 本轮改动汇总（null 表示没改文件，直接返回 null）。
 * @param enabled - 是否启用检查（流式进行中 / 子代理面板都传 false）。
 * @returns 剔除已删除文件后的汇总；全被剔掉时返回 null。
 */
export function useTurnChangesPresent(
  changes: TurnChanges | null,
  enabled: boolean,
): TurnChanges | null {
  const [state, setState] = useState<{ key: string; found: ReadonlyMap<string, PathPresence> }>({
    key: "",
    found: EMPTY,
  });
  const key = enabled ? filesSignature(changes) : "";
  /** 最近一次发起查询的签名：同一个签名不重复发请求。 */
  const asked = useRef("");
  const changesRef = useRef(changes);
  changesRef.current = changes;

  useEffect(() => {
    if (key === "") {
      asked.current = "";
      setState((prev) => (prev.key === "" ? prev : { key: "", found: EMPTY }));
      return;
    }
    if (asked.current === key) return;
    asked.current = key;
    const cur = changesRef.current;
    if (cur === null) return;
    const paths: string[] = [];
    const seen = new Set<string>();
    for (const f of cur.files) {
      const abs = absolutePath(f.path, cur.cwd) || f.path;
      if (abs === "" || seen.has(abs)) continue;
      seen.add(abs);
      paths.push(abs);
    }
    if (paths.length === 0) return;
    let alive = true;
    void checkPaths(paths, cur.cwd).then((found) => {
      if (alive) setState({ key, found });
    });
    return () => {
      alive = false;
      // 允许同一签名在重新挂载 / 重新启用后再问一次。
      if (asked.current === key) asked.current = "";
    };
  }, [key]);

  const found = state.key === key ? state.found : EMPTY;
  return useMemo(
    () => (enabled ? omitGoneFiles(changes, found) : changes),
    [changes, found, enabled],
  );
}
