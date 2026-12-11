// 上游 / 网关的 API 报错 → 结构化字段。
//
// CLI 把上游报错包装成一句「API Error: <人话> · <JSON 载荷>」的正文（`isApiErrorMessage`）。
// 直接把整行当正文渲染，用户看到的就是一坨 JSON：真正要读的那句原因（`msg`）、
// 什么时候能重试（`resetAt`）、报障时要给的 `requestId` 全埋在转义字符里。
//
// 这里只做「按形状认字段」，**不认具体网关**——两种实际见过的形状都要认：
//   ① 第三方 Anthropic 兼容网关：`{"code":6004,"msg":"…","requestId":"…","resetAt":1796788840}`
//   ② Anthropic 原生：`{"type":"error","error":{"type":"rate_limit_error","message":"…"}}`
// 认不出来的键不丢：`raw` 与 `payload` 原样留着（界面只在「认出了载荷、却认不出人话」
// 时才折一份原文给排查——字段都摆出来之后再贴一遍原文只是噪音）。
//
// 纯函数，不碰 DOM，不做 i18n（文案归组件）。

import type { Locale } from "./i18n";

/**
 * 报错的类别。
 *
 * 为什么要分类而不是「把上游那句话原样摆出来」：不同类别**该做的事不一样**——
 * 认证失败要用户去改密钥、限流只要等、配额用尽要换模型或充值、上下文超限要压缩或换会话。
 * 同一句「Request rejected」对这几件事毫无区分度。分类在解析层做一次，界面只按类别选文案
 * （对齐 DSH 的 `LlmFailure.code`：分类前置、UI 只认码，不 re-parse 文本）。
 *
 * `unknown` 保留原始正文——认不出来时原文就是唯一线索。
 */
export type ApiErrorKind = "auth" | "quota" | "rate_limit" | "context" | "server" | "network" | "unknown";

/** 一个 API 报错解析出来的字段。除 `raw` 外全部可能缺席。 */
export interface ApiErrorInfo {
  /** 原始全文，一个字符都没改（折叠展示时用它）。 */
  raw: string;
  /** 有没有 CLI 的 `API Error: ` 前缀。有前缀就说明这条确实是上游报错，不是普通正文。 */
  prefixed: boolean;
  /** 冒号之后、JSON 之前的那句人话（「Request rejected (429)」）。 */
  headline: string;
  /** 类别（见 `ApiErrorKind`）。 */
  kind: ApiErrorKind;
  /** HTTP 状态码。 */
  status?: number;
  /** 上游给人看的原因：`msg` / `message` / `error.message`。 */
  message?: string;
  /** 上游业务码：`code` / `error.type`（如 `rate_limit_error`）。 */
  code?: string;
  /** 报障时该带上的请求 id。 */
  requestId?: string;
  /** 配额重置时刻（**unix 毫秒**；载荷里给秒时已换算）。 */
  resetAt?: number;
  /** 解析出来的 JSON 载荷；没有或解析不出来时为 undefined。 */
  payload?: unknown;
}

/** 载荷里认领过的键（其余键只在 `raw` 里出现，不在这里）。 */
const MESSAGE_KEYS = ["msg", "message"] as const;
const CODE_KEYS = ["code", "errorType"] as const;
const REQUEST_ID_KEYS = ["requestId", "request_id", "traceId", "trace_id"] as const;

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function str(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}

function firstStr(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const s = str(obj[key]);
    if (s !== undefined) return s;
  }
  return undefined;
}

/**
 * 从一段文本里找出第一段能 `JSON.parse` 成对象的 JSON。
 *
 * 为什么不是「第一个 `{` 到最后一个 `}`」：正文里 JSON 后面可能还跟着别的字
 * （网关的补充说明、CLI 的换行），一刀切会把尾巴带进去、解析失败，于是又退回整段原样
 * 显示。从后往前逐个 `}` 试，第一个解析成功的区间就是载荷本体。
 */
function jsonSpan(s: string): [number, number] | undefined {
  const start = s.indexOf("{");
  if (start < 0) return undefined;
  let end = s.lastIndexOf("}");
  while (end > start) {
    try {
      const parsed: unknown = JSON.parse(s.slice(start, end + 1));
      if (asObject(parsed)) return [start, end + 1];
    } catch {
      // 这个收尾不合法（JSON 后面还跟着别的字），往前缩一格再试。
    }
    end = s.lastIndexOf("}", end - 1);
  }
  return undefined;
}

/** 从 `Request rejected (429)` / `429 rate limit` / `400` 里取状态码。 */
function statusOf(headline: string): number | undefined {
  const paren = /\((\d{3})\)/.exec(headline);
  if (paren) return Number(paren[1]);
  const lead = /^(\d{3})\b/.exec(headline);
  if (lead) return Number(lead[1]);
  return undefined;
}

/**
 * 时间戳归一成毫秒。
 *
 * 载荷里给的是**秒**（`1796788840` 这种十位整数）；直接当毫秒用会得到 1970 年，
 * 界面就会显示「1970-01-21 重置」——比不显示更糟。阈值取 1e12：十位秒与十三位毫秒
 * 差三个数量级，中间没有歧义区间。
 */
function toMillis(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

/**
 * 按状态码 + 错误码 + 正文关键词判类别。
 *
 * 顺序有讲究，别重排：
 *   ① **认证优先**：401/403 即使正文里写着「quota」也是凭据问题（实测某些网关把
 *      「额度已用尽」也回 403，但用户该做的是查密钥而不是充值——分类错会把人引到
 *      错误的方向）。DSH 同样把 AUTH 判在最前面。
 *   ② **配额只认明确说法**：402 / `insufficient_quota` / 「余额不足」「请充值」。
 *      不能见「超出」就算配额——见下面 ③。
 *   ③ **限流排在「用量」类关键词之前**：429 或正文带 `rate limit` / 「频率限制」。
 *      截图那条 429 的正文是「您的使用量已超出频率限制，将在 … 重置」，字面上既有
 *      「使用量超出」又有「重置」；但**有重置窗口就说明等得及**（限流），按配额处置会
 *      让用户去做一件没用的事（充值）。`resetAt` 存在时更该判成限流。
 *   ④ 上下文超限（`context_length_exceeded`、「prompt is too long」）。
 *   ⑤ 5xx / 连不上。
 *
 * 关键词匹配的是**小写后的正文**；认不出来的落到 `unknown`，原文照样显示——分类只是
 * 「给一句该怎么办」，不是「不认就不显示」。
 */
function kindOf(
  status: number | undefined,
  code: string | undefined,
  text: string,
  resetAt: number | undefined,
): ApiErrorKind {
  const c = (code ?? "").toLowerCase();
  const t = text.toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    c.includes("auth") ||
    c.includes("api_key") ||
    c.includes("permission") ||
    /invalid api key|authentication|unauthorized|api key|凭据|密钥|未授权|认证/.test(t)
  ) {
    return "auth";
  }
  if (
    status === 402 ||
    c.includes("quota") ||
    c.includes("insufficient_balance") ||
    /insufficient quota|exceeded your current quota|余额不足|额度不足|请充值|额度已用尽/.test(t)
  ) {
    return "quota";
  }
  if (
    status === 429 ||
    resetAt !== undefined ||
    c.includes("rate_limit") ||
    /rate limit|too many requests|限流|频率限制/.test(t)
  ) {
    return "rate_limit";
  }
  if (
    c.includes("context_length") ||
    c.includes("context_window") ||
    /context length|context window|prompt is too long|上下文长度|上下文超限/.test(t)
  ) {
    return "context";
  }
  if (status !== undefined && status >= 500) return "server";
  if (/unable to connect|econnrefused|enotfound|timeout|network|socket|proxy/i.test(t)) return "network";
  return "unknown";
}

/**
 * 「被当成字符串塞进 message 的上游响应体」往里再解一层。
 *
 * 中转的常见写法：它把上游的 429 原样塞进自己的错误信封
 * （`{"error":{"message":"{\"code\":6004,\"msg\":\"…\"}"}}`）。只认外层的话，
 * 用户看到的仍是一张套着转义的内层 JSON——最该读的「使用量已超出频率限制」
 * 还在里面躺着。
 *
 * 只在**整串就是一个 JSON 对象**时解，且最多三层（兜住套了两层的中转）。
 * 正文里「夹」了一段 JSON 的情况由 `jsonSpan` 负责，这里不猜。
 * 返回**最深的一层**：内层才是真正的错误信封。
 */
function unwrapJsonString(s: string | undefined): Record<string, unknown> | undefined {
  let cur = s?.trim();
  let deepest: Record<string, unknown> | undefined;
  for (let i = 0; i < 3 && cur; i++) {
    if (!cur.startsWith("{") || !cur.endsWith("}")) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(cur);
    } catch {
      break;
    }
    const obj = asObject(parsed);
    if (!obj) break;
    deepest = obj;
    // 下一层要解的字符串：这一层的 `message` / `msg`（外层是 Anthropic 形状时在 `error` 里）。
    cur = (firstStr(asObject(obj.error), MESSAGE_KEYS) ?? firstStr(obj, MESSAGE_KEYS))?.trim();
  }
  return deepest;
}

/**
 * 这条正文像不像上游 API 报错。
 *
 * `ResultBar` 用它决定「按结构化卡片渲染」还是「原样 `<pre>`」：只有 `API Error:` 前缀、
 * 状态码、或一段 JSON 载荷三者有其一才算——模型自己写的正文里恰好有花括号时不会被
 * 误当成报错。
 */
export function isApiErrorText(text: string): boolean {
  const body = text.trim();
  if (body === "") return false;
  if (/^api error:/i.test(body)) return true;
  if (jsonSpan(body)) return true;
  return statusOf(body) !== undefined;
}

/**
 * 解析一段上游报错。
 *
 * `opts.status` 是**调用方已知的** HTTP 状态码。设置页的「验证模型」走的是后端
 * 自己的探测请求，正文里没有 CLI 那层 `API Error: Request rejected (429)` 信封，
 * 状态码只在 `ProbeResult.status` 里——不传进来的话「限流 / 认证」这类分类会全落到
 * `unknown`，一行「该怎么办」也出不来。
 */
export function parseApiError(text: string, opts?: { status?: number }): ApiErrorInfo {
  const raw = text;
  const trimmed = text.trim();
  const prefixed = /^api error:/i.test(trimmed);
  const body = prefixed ? trimmed.replace(/^api error:\s*/i, "") : trimmed;

  const span = jsonSpan(body);
  let payload: unknown;
  let headline = body;
  if (span) {
    const [start, end] = span;
    try {
      payload = JSON.parse(body.slice(start, end));
    } catch {
      payload = undefined;
    }
    if (payload !== undefined) {
      // 载荷前面那句人话：去掉尾部的分隔符（`·`、`-`、`—`、`|`）。
      headline = body
        .slice(0, start)
        .replace(/[\s·|\-—:：]+$/u, "")
        .trim();
    }
  }

  const obj = asObject(payload);
  // Anthropic 原生形状把一切放在 `error` 里；网关形状是平铺的。两个都试。
  const nested = asObject(obj?.error);
  /**
   * 中转把上游响应体**当成字符串**塞进 `message` 的那一层：
   * `{"error":{"message":"{\"code\":6004,\"msg\":\"…\",\"resetAt\":…}"}}`。
   * 它是真正的错误信封，字段全在里面；外面那层只说「上游返回了错误」。
   * 认不出就退回外层，行为与以前一致。
   */
  const inner =
    unwrapJsonString(firstStr(nested, MESSAGE_KEYS)) ?? unwrapJsonString(firstStr(obj, MESSAGE_KEYS));
  const innerNested = asObject(inner?.error);
  /**
   * 取字段的搜索范围，**内层优先**。
   *
   * 解出了内层就**不再看外层**：外层的 `message` 就是那份内层 JSON 的字符串，
   * 拿它当正文等于把要拆掉的那一坨又原样贴回来（这正是这一版要修的东西）。
   * `code` / `requestId` / `resetAt` 仍按内层 → 外层的顺序找，外层偶尔也带它们。
   */
  const textScopes = inner ? [innerNested, inner] : [nested, obj];
  const allScopes = [innerNested, inner, nested, obj];
  const pick = (scopes: (Record<string, unknown> | undefined)[], keys: readonly string[]) => {
    for (const s of scopes) {
      const v = firstStr(s, keys);
      if (v !== undefined) return v;
    }
    return undefined;
  };

  const message = pick(textScopes, MESSAGE_KEYS);
  // `type` 也按「内层 → 外层」找：解出内层时，外层的 `type` 常常是那份信封的类型
  // （`"error"`，没有信息量），真正的错误码在内层。`inner` 本身要在里面——
  // 内层常把 `type` 与 `msg` 平铺在同一层。
  const code = pick(allScopes, CODE_KEYS) ?? pick([inner, innerNested, nested], ["type"]);
  const requestId = pick(allScopes, REQUEST_ID_KEYS) ?? firstStr(nested, ["request_id", "requestId"]);
  const resetAt = allScopes
    .map(
      (s) =>
        toMillis(s?.resetAt ?? s?.reset_at ?? s?.resetTime) ??
        toMillis(asObject(s?.extra)?.resetAt ?? asObject(s?.extra)?.reset_at),
    )
    .find((v) => v !== undefined);

  let status = statusOf(headline) ?? statusOf(trimmed) ?? opts?.status;
  if (status === undefined) {
    // 有些网关把 HTTP 状态码塞在 `code` 里。只在它落在合法状态码区间时认——
    // 6004 这类业务码不能被当成 4xx/5xx 状态码显示出来。
    const n = typeof obj?.code === "number" ? obj.code : NaN;
    if (n >= 400 && n <= 599) status = n;
  }
  // 状态码已经单独显示了，人话里就别再重复一遍：`API Error: 400 bad request` 的正文
  // 该是「bad request」，而不是把 400 说两遍。只剩状态码、没有别的字时保留原样。
  if (status !== undefined && new RegExp(`^\\s*${status}\\b\\s*`).test(headline)) {
    const stripped = headline.replace(new RegExp(`^\\s*${status}\\b\\s*`), "").trim();
    if (stripped !== "") headline = stripped;
  }

  const kind = kindOf(status, code, `${headline}\n${message ?? ""}\n${trimmed}`, resetAt);
  // **认证类错误不保留上游原文**：provider 的 AUTH 消息常常回显密钥的一部分（掩码或
  // 前几位）用来「帮忙排查」，但那是凭据——进了界面状态就可能被截图、被导出、被复制。
  // 诊断价值由 `status` / `code` / `requestId` 承担，正文换成一句固定的人话（对齐 DSH
  // 的 `if (code === 'AUTH') return { code, message: '' }`）。`headline` 一并清空：
  // 它是载荷前面那半句，`invalid api key sk-…` 正是从这个位置漏出去的。
  const auth = kind === "auth";

  return {
    // `raw` 也清掉：它虽然不直接上界面，但 `ApiErrorInfo` 会流到导出、诊断等调用方手里，
    // 留一份带密钥的原文就是留一个「哪天有人打日志/贴诊断就漏出去」的口子。
    raw: auth ? "" : raw,
    prefixed,
    headline: auth ? "" : headline,
    kind,
    status,
    message: auth ? undefined : message,
    code,
    requestId,
    resetAt,
    payload: auth ? undefined : payload,
  };
}

/**
 * 一句话摘要（导出 Markdown、诊断信息用）。
 *
 * 认证类错误**不能**退回 `headline` / `raw`——那两个已被清空是故意的，这里再补一句
 * 固定文案，而不是让调用方各自决定「没有 message 时显示什么」（那样迟早有人写
 * `info.message ?? info.raw`，把凭据又捞回来）。
 */
export function apiErrorSummary(info: ApiErrorInfo, locale: Locale = "zh"): string {
  const head =
    info.kind === "auth"
      ? locale === "en"
        ? "Authentication failed"
        : "认证失败"
      : (info.message ?? info.headline);
  return info.status !== undefined ? `${head} (HTTP ${info.status})` : head;
}
