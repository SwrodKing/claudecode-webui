// 工具卡片 / 进度条 → 右侧栏「时间线」标签的打开器。
//
// 与 OpenReviewContext 同一条理由：右侧栏可能是收起的，只登记 store 请求不够，
// 必须由 ChatPane 先登记再打开侧栏，否则挂载前没人消费那条请求。
import { createContext } from "react";

export type OpenTimeline = () => void;

export const OpenTimelineContext = createContext<OpenTimeline | null>(null);
