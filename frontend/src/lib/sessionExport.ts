// 把当前会话导出为 Markdown（右上角「更多」菜单用）。
// 不含费用信息：对话结束的统计里已经去掉了花费，导出也保持一致。
import { goalLabel, wakeLabel } from "./model";
import type { Item } from "./model";
import { tr, type Locale } from "./i18n";
import { parseApiError, apiErrorSummary } from "./apiError";

function fence(content: string, lang = ""): string {
  const ticks = content.includes("```") ? "````" : "```";
  return `${ticks}${lang}\n${content.replace(/\n$/, "")}\n${ticks}`;
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export interface ExportInput {
  title: string;
  cwd: string;
  items: Item[];
  locale?: Locale;
  now?: Date;
}

export function sessionToMarkdown({ title, cwd, items, locale = "zh", now = new Date() }: ExportInput): string {
  const lines: string[] = [
    `# ${title || "Claude Code 2"}`,
    "",
    `- ${tr(locale, "工作区", "Workspace")}: \`${cwd || "-"}\``,
    `- ${tr(locale, "导出时间", "Exported")}: ${now.toLocaleString(locale === "en" ? "en-US" : "zh-CN")}`,
    "",
  ];

  for (const item of items) {
    switch (item.kind) {
      case "user": {
        // 图片是内联 base64，塞进 Markdown 会让导出文件几十 MB：只记名字。
        const images = (item.images ?? []).map((image) =>
          tr(locale, `[图片：${image.name}]`, `[Image: ${image.name}]`),
        );
        lines.push(
          `## ${tr(locale, "用户", "User")}`,
          "",
          [item.text, images.join(" ")].filter(Boolean).join("\n\n"),
          "",
        );
        break;
      }
      case "assistant":
        // CLI 包装的上游报错（`apiError`）不是模型说的话：导出里也不该顶着「Claude」
        // 的标题、把网关的 JSON 当正文贴进去。带上解析出来的人话与请求 id；认证类错误
        // 的原文已被 `parseApiError` 清空（防凭据随导出文件外流）。
        if (item.apiError) {
          const info = parseApiError(item.text);
          // 状态码由 `apiErrorSummary` 自己带上（`认证失败 (HTTP 401)`），这里不要再拼一遍。
          lines.push(`> ${tr(locale, "上游报错", "Upstream error")}: ${apiErrorSummary(info, locale)}`, "");
          if (info.requestId !== undefined) {
            lines.push(`> ${tr(locale, "请求 ID", "Request ID")}: \`${info.requestId}\``, "");
          }
          break;
        }
        lines.push(`## Claude`, "", item.text, "");
        break;
      case "thinking":
        lines.push(
          `<details>`,
          `<summary>${tr(locale, "思考过程", "Reasoning")}</summary>`,
          "",
          item.text,
          "",
          `</details>`,
          "",
        );
        break;
      case "tool": {
        lines.push(`### ${tr(locale, "工具", "Tool")}: ${item.name}`, "");
        lines.push(`**${tr(locale, "输入", "Input")}**`, "", fence(pretty(item.input), "json"), "");
        if (item.result !== undefined) {
          lines.push(`**${tr(locale, "结果", "Result")}**`, "", fence(item.result, ""), "");
        } else {
          lines.push(`> ${tr(locale, "运行中", "Running")}`, "");
        }
        break;
      }
      case "error":
        lines.push(`> ${tr(locale, "错误", "Error")}: ${item.text}`, "");
        break;
      case "system":
        lines.push(`> ${item.text}`, "");
        break;
      case "interrupt":
        lines.push(
          `> ${
            item.reason === "session"
              ? tr(locale, "会话已结束，本轮未完成", "Session ended before this turn finished")
              : tr(locale, "已中断", "Interrupted")
          }`,
          "",
        );
        break;
      case "result":
        // 刻意不导出耗时/费用。
        break;
      case "wake":
        // 后台任务唤醒了一轮：写成一行引用块，**不导出通知原文**——那里面是
        // 子代理的整份报告，塞进 Markdown 会让导出文件翻好几倍，而正文里主任务
        // 已经把它消化成结论了。要看原文的场合是界面里点开那条横条。
        lines.push(`> ${wakeLabel(item, locale)}`, "");
        break;
      case "goal":
        // `/goal` 的目标状态：一句话引用块，带上条件原文（那才是这条的意义）。
        // 判定理由另起一行——它是「为什么没达成」的唯一解释，塞进同一行会读成条件的一部分。
        lines.push(`> ${goalLabel(item, locale)}: ${item.condition}`, "");
        if (item.reason) lines.push(`> ${tr(locale, "理由", "Reason")}: ${item.reason}`, "");
        break;
      case "inject":
        // 上下文注入摘要：**默认不导出**。它是「界面上的提示」，不是对话内容；
        // 导出文件是给人读的，混进几十行「注入：工作环境 240 B」只会稀释正文。
        // 要看注入清单的场合是界面里点开那一行。
        break;
      default:
        break;
    }
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
