// npm 下载源的人读文案。**部署页与「设置 → MCP → 内置 Office」共用这一份**。
//
// 为什么抽出来：两处各写一份必然漂移，而「部署页写着腾讯云、MCP 卡里还写着阿里云」
// 是那种没人会去查的错——用户看到的是两个不同的名字，实际上后端存的是同一个值。
// 顺序即界面上展示的顺序，与后端 `claudebin.Sources` / `officebin.Sources` 一致。
import type { ClaudeSource } from "../../../transport/types";

export const SOURCES: { value: ClaudeSource; zh: string; en: string }[] = [
  { value: "npmmirror", zh: "阿里云镜像", en: "Alibaba Cloud mirror" },
  { value: "tencent", zh: "腾讯云镜像", en: "Tencent Cloud mirror" },
  { value: "huawei", zh: "华为云镜像", en: "Huawei Cloud mirror" },
  { value: "official", zh: "官方 npm registry", en: "Official npm registry" },
];
