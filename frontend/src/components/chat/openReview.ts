// 轮末改动卡点一行 → 在右侧栏打开本轮改动对比的「打开器」。
//
// 与 `ToolOpenFileContext` 同一个理由：右侧栏可能是收起的（移动端默认就是抽屉
// 收着），只往 store 里登记 `openReviewRequest` 不够——`RightSidebarDock` 要 open
// 才挂载、挂载之后才消费那条请求，移动端点了列表行就什么都不会发生。
// 所以由 `ChatPane` 提供这一版「先登记请求、再打开侧栏」；拿不到时退回只登记
// （单测 / 非主对话区）。
import { createContext } from "react";

/** 打开某个会话里某个文件的本轮改动对比（按路径定位，见 `turnDiffUrl`）。 */
export type OpenReview = (sessionId: string, path: string) => void;

export const OpenReviewContext = createContext<OpenReview | null>(null);
