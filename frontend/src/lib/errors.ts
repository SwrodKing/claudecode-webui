// 异常 → 一句给人看的文本。
//
// 这个函数曾经在每个 store 里各写一份（useAppStore / useBrowserStore / useDirsStore /
// useGitRepo / useMcpStore / usePluginStore / useScheduleStore / useSearchStore /
// useSidebarStore，一共 9 份，实现逐字节相同）。收在这里只为一件事：改口径时改一处。
//
// 口径本身刻意简单：`Error` 取 `message`，其余 `String()`。**不要在这里加兜底文案**
// （「操作失败」之类）——真正的原因就藏在 `message` 里，糊掉之后界面上的红条只剩一句
// 什么也没说的话。后端给的人话（`ApiError` 的 message）就是要显示的那一句。

/** 把任意抛出的值换成一句可显示的文本。 */
export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 取一个 HTTP 错误的状态码；不是 HTTP 错误（网络故障、本地抛的 Error）时返回 `null`。
 *
 * **按形状判、不用 `instanceof ApiError`**：好几个 store / 组件测试整体 mock 了
 * `lib/runtime`，那里没有 `ApiError` 这个导出，`x instanceof undefined` 会抛
 * TypeError，把一次本该安静的判定变成一句 JS 崩溃（同 `conversations.archiveBlockersOf`）。
 */
export function httpStatusOf(e: unknown): number | null {
  if (!e || typeof e !== "object") return null;
  const status = (e as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}
