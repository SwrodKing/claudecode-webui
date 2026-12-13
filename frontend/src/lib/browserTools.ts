// 内置浏览器（`mcp__ccweb-browser__*`）工具卡片的字段解析（纯函数）。
//
// 为什么需要：这十个工具的入参是**扁平的结构化字段**，而兜底卡片把它们摊成一块 JSON
// ——「打开网页 / 网页截图 / 点击元素」这几步真正的信息（地址、保存路径、ref）全埋在
// 花括号里，不展开就看不到。而这几个字段恰恰应该摆在步骤行上、并且能点。
//
// **字段名以 `backend/cmd/ccweb/browser_schema.go` 的 inputSchema 为准**，两侧是同一份
// 契约：那边决定模型能传什么，这边决定哪几个字段是「这一步的目标」。schema 加了字段
// 而这里没跟上时不会静默丢掉——认不出的键会落到卡片的「其它参数」块里。
//
// 值的措辞不带 i18n：`ref e3` / `selector .btn` 用的是接口自己的字段名，与标题里那句中
// 文动作（「点击元素」）正好分工，读者一眼能对回模型传了什么。
import type { ToolItem } from "./model";
import type { ToolOption } from "./toolArgs";
import { normalizeBrowserUrl } from "./browserUrl";
import {
  HAS_SCHEME,
  localPathOf,
  toolFields,
  toolOptions,
  toolText,
  unknownInputJson,
} from "./toolArgs";

/** 内置浏览器 MCP 服务的工具名前缀（后端 `gateway.BrowserMCPServer` = `ccweb-browser`）。 */
export const BROWSER_TOOL_PREFIX = "mcp__ccweb-browser__";

/** 十个工具的短名（与后端 `browser_schema.go` 的常量一一对应）。 */
export const BROWSER_TOOLS: readonly string[] = [
  "browser_open",
  "browser_snapshot",
  "browser_text",
  "browser_click",
  "browser_type",
  "browser_press",
  "browser_screenshot",
  "browser_eval",
  "browser_status",
  "browser_close",
];

/**
 * 每个工具的入参键。
 *
 * 顺序即卡片的显示顺序（`browserOptionsOf` 按它排），所以按「先重要的、后收尾的」写。
 * 新增工具时这里与 `BROWSER_TOOLS`、后端 schema 三处一起加。
 */
const INPUT_KEYS: Record<string, readonly string[]> = {
  browser_open: ["url", "wait_until", "timeout_ms"],
  browser_snapshot: ["max_refs"],
  browser_text: ["selector", "max_chars"],
  browser_click: ["ref", "selector", "text", "timeout_ms"],
  browser_type: ["ref", "selector", "text", "clear", "submit"],
  browser_press: ["key"],
  browser_screenshot: ["path", "full_page"],
  browser_eval: ["script", "max_chars"],
  browser_status: [],
  browser_close: [],
};

/**
 * 「这一步作用在什么东西上」的那几个键：它们进标题行，而不是正文的参数块。
 *
 * `browser_type` 的 `text` 是**要填进去的内容**（`browser_click` 的 `text` 是可见文字
 * 定位），两者语义不同但都该摆出来，所以都收在这一层，措辞按字段名如实写。
 */
const TARGET_KEYS: Record<string, readonly string[]> = {
  browser_open: ["url"],
  browser_text: ["selector"],
  browser_click: ["ref", "selector", "text"],
  browser_type: ["ref", "selector", "text"],
  browser_press: ["key"],
  browser_screenshot: ["path"],
};

/** 正文里单独成块的字段（代码块渲染，不是 `key=value` 的碎片）。 */
const SCRIPT_KEY = "script";

/**
 * 这一步的目标。
 *
 *   - `link`：http(s) 地址（含 `example.com` 这种没写协议的）——标题行上是能点开的地址；
 *   - `file`：**绝对**本地文件路径（`browser_open` 的 `file://` 或工作区内的绝对路径）
 *     ——交给 `ToolFileRow`，与 `Read` / `Write` 同一套「相对路径 + 体积 + 点开」；
 *   - `path`：相对路径（`browser_screenshot` 的保存位置）——只显示、不可点，理由见
 *     下面那个分支；
 *   - `text`：ref / selector / key 这类纯文本定位信息，只显示、不可点。
 */
export type BrowserTarget =
  | { kind: "link"; url: string }
  | { kind: "file"; path: string }
  | { kind: "path"; path: string }
  | { kind: "text"; text: string };

/** 工具短名（`mcp__ccweb-browser__browser_click` → `browser_click`）。 */
export function browserToolOf(item: ToolItem): string {
  return item.name.startsWith(BROWSER_TOOL_PREFIX) ? item.name.slice(BROWSER_TOOL_PREFIX.length) : "";
}

/** 是不是这十个工具之一（注册表按全名登记，这里给测试与 `lib/tools` 用）。 */
export function isBrowserTool(name: string): boolean {
  if (!name.startsWith(BROWSER_TOOL_PREFIX)) return false;
  return BROWSER_TOOLS.includes(name.slice(BROWSER_TOOL_PREFIX.length));
}

/** 这一步的目标；没有可摆的字段时返回 `null`（`browser_status` / `browser_close` 之类）。 */
export function browserTargetOf(item: ToolItem): BrowserTarget | null {
  const tool = browserToolOf(item);
  const input = toolFields(item);

  if (tool === "browser_open") {
    const raw = toolText(input.url);
    if (!raw) return null;
    // 能补成 http(s) 的都算网页地址（含 `example.com` / `192.168.1.5:8080`），
    // 判定与右侧栏浏览器标签是同一套（`lib/browserUrl`）。
    if (normalizeBrowserUrl(raw) !== null) return { kind: "link", url: raw };
    // 认不出 http(s) 的（`about:blank`、`data:`、`javascript:`）只当文字显示：
    // 当成文件路径会让 `ToolFileRow` 去 stat 一个叫 `about:blank` 的文件。
    if (HAS_SCHEME.test(raw) && !/^file:/i.test(raw)) return { kind: "text", text: raw };
    // 其余按本地文件（`file://` 或裸绝对路径）：后端只放行工作区内的 file://。
    const path = localPathOf(raw);
    return path ? { kind: "file", path } : null;
  }

  if (tool === "browser_screenshot") {
    // 只在**绝对路径**上把文件交给 `ToolFileRow`。相对路径（后端默认的
    // `.ccweb-browser/shot-*.png`、或模型自己写的 `.scratch/zoom.png`）显示成原文、
    // 不给点：`ToolFileRow` 的「点开」按**会话 cwd** 解析，而模型说的相对基准不一定是
    // 它——指过去可能是一张不相干的旧图。磁盘上那份要看得走右侧栏的文件树。
    const raw = toolText(input.path);
    if (raw === "") return { kind: "text", text: ".ccweb-browser/shot-*.png" };
    if (raw.startsWith("/") || /^file:\/\//i.test(raw)) {
      const path = localPathOf(raw);
      return path ? { kind: "file", path } : null;
    }
    return { kind: "path", path: raw };
  }

  const keys = TARGET_KEYS[tool] ?? [];
  const parts: string[] = [];
  for (const key of keys) {
    const value = toolText(input[key]);
    if (value !== "") parts.push(`${key} ${value}`);
  }
  return parts.length > 0 ? { kind: "text", text: parts.join(" · ") } : null;
}

/**
 * 正文里的其余参数（`key=value` 一行），不含目标字段与脚本。
 *
 * 目标字段已经在标题行上，脚本单独成块——这里只是 `wait_until` / `max_chars` 这类
 * 「调参」的收尾信息，摊成一行小字就够。
 */
export function browserOptionsOf(item: ToolItem): ToolOption[] {
  const tool = browserToolOf(item);
  return toolOptions(item, INPUT_KEYS[tool] ?? [], [...(TARGET_KEYS[tool] ?? []), SCRIPT_KEY]);
}

/** 要填 / 要执行的那段原文（目前只有 `browser_eval` 的 `script`）。 */
export function browserScriptOf(item: ToolItem): string {
  if (browserToolOf(item) !== "browser_eval") return "";
  return toolText(toolFields(item).script);
}

/**
 * schema 之外的字段（JSON 文本；没有时是空串）。
 *
 * 后端 schema 加了字段、这边还没跟上时的那条兜底：**不丢掉、也不假装没有**，折成
 * 一小块 JSON 摆在「其它参数」里。正常路径上它一直是空的。
 */
export function browserUnknownOf(item: ToolItem): string {
  return unknownInputJson(item, INPUT_KEYS[browserToolOf(item)] ?? []);
}
