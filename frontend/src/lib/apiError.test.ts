import { describe, expect, it } from "vitest";
import { apiErrorSummary, isApiErrorText, parseApiError } from "./apiError";

// 线上实测的那条（用户截图里的 429）：第三方 Anthropic 兼容网关的信封。
const GATEWAY_429 =
  'API Error: Request rejected (429) · {"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-12-09 12:00:40 UTC+8 重置，您也可以切换其他模型继续使用。","requestId":"01a2563721d403dc0a4ded43c843baa8","resetAt":1796788840,"extra":{"resetAt":1796788840}}';

describe("parseApiError 第三方网关信封", () => {
  const info = parseApiError(GATEWAY_429);

  it("认出前缀与状态码", () => {
    expect(info.prefixed).toBe(true);
    expect(info.status).toBe(429);
    expect(info.headline).toBe("Request rejected (429)");
  });

  // msg 才是给人看的那句话；把整段 JSON 当正文是这一版要修掉的东西。
  it("取出 msg 作为原因，而不是整段 JSON", () => {
    expect(info.message).toContain("您的使用量已超出频率限制");
    expect(info.message).not.toContain("{");
  });

  it("业务码与请求 id 都取到", () => {
    expect(info.code).toBe("6004");
    expect(info.requestId).toBe("01a2563721d403dc0a4ded43c843baa8");
  });

  // 载荷里是十位秒（1796788840）；当毫秒用会显示成 1970 年。
  it("resetAt 从秒换算成毫秒", () => {
    expect(info.resetAt).toBe(1796788840 * 1000);
  });

  it("原始全文一字不改地留着", () => {
    expect(info.raw).toBe(GATEWAY_429);
  });
});

describe("parseApiError Anthropic 原生形状", () => {
  const info = parseApiError(
    'API Error: 529 · {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  );

  it("从 error 里取 message 与 type", () => {
    expect(info.status).toBe(529);
    expect(info.message).toBe("Overloaded");
    expect(info.code).toBe("overloaded_error");
  });
});

describe("parseApiError 没有载荷", () => {
  // 连不上、代理协议不支持这类：整段就是一句人话，没有 JSON。
  it("只有一句人话时原样当原因", () => {
    const info = parseApiError("API Error: Unable to connect to API (UnsupportedProxyProtocol)");
    expect(info.message).toBeUndefined();
    expect(info.headline).toBe("Unable to connect to API (UnsupportedProxyProtocol)");
    expect(info.payload).toBeUndefined();
  });

  it("状态码能从开头取到", () => {
    expect(parseApiError("API Error: 400 bad request").status).toBe(400);
  });
});

describe("parseApiError 边界", () => {
  // JSON 后面还跟着别的字（网关补一句说明）：不能因为「最后一个 }」后面有尾巴就整段放弃。
  it("JSON 后面还有正文时仍能解析", () => {
    const info = parseApiError('API Error: 429 · {"code":6004,"msg":"限流"} 请稍后重试');
    expect(info.code).toBe("6004");
    expect(info.message).toBe("限流");
  });

  it("业务码 6004 不会被当成 HTTP 状态码", () => {
    const info = parseApiError('API Error: {"code":6004,"msg":"限流"}');
    expect(info.code).toBe("6004");
    expect(info.status).toBeUndefined();
  });

  it("没有前缀的裸 JSON 也能解析（result.errors 里的形态）", () => {
    const info = parseApiError('{"error":{"message":"model overloaded, try again","type":"overloaded_error"}}');
    expect(info.message).toBe("model overloaded, try again");
    expect(info.code).toBe("overloaded_error");
    expect(info.prefixed).toBe(false);
  });

  it("解析不出来的 JSON 不抛错，退回整段原样", () => {
    const info = parseApiError("API Error: {坏掉的 json");
    expect(info.payload).toBeUndefined();
    expect(info.headline).toBe("{坏掉的 json");
  });
});

describe("parseApiError 中转把上游响应体塞进 message 的形态", () => {
  // 设置页「验证模型」实测到的那条：中转把上游的 429 原样塞进自己的错误信封
  // （内层是字符串，还带着转义）。只认外层的话，用户看到的还是一坨套着转义的 JSON。
  const NESTED =
    '{"error":{"message":"{\\"code\\":6004,\\"msg\\":\\"usage exceeds frequency limit\\",\\"requestId\\":\\"req-1\\",\\"resetAt\\":1796788840}"}}';

  it("解出内层的 msg 当原因，而不是贴外层那份转义 JSON", () => {
    const info = parseApiError(NESTED);
    expect(info.message).toBe("usage exceeds frequency limit");
    expect(info.message).not.toContain("\\");
  });

  it("内层的业务码、请求 id、重置时刻都能取到", () => {
    const info = parseApiError(NESTED);
    expect(info.code).toBe("6004");
    expect(info.requestId).toBe("req-1");
    expect(info.resetAt).toBe(1796788840 * 1000);
  });

  // 设置页的探测正文里没有 CLI 那层信封，状态码只在回包字段里。
  it("外部给的状态码参与分类", () => {
    const body = '{"code":6004,"msg":"usage exceeds frequency limit"}';
    // 不传：6004 不是合法状态码，也没有关键词 → unknown（一行「该怎么办」都没有）
    expect(parseApiError(body).kind).toBe("unknown");
    expect(parseApiError(body, { status: 429 }).kind).toBe("rate_limit");
  });

  // 「正文里夹了一段 JSON」不是这里的活（那是 jsonSpan）：这一段整串就是 JSON 对象，
  // 解出来后 message 不是 JSON，就停在那一层。
  it("message 不是 JSON 时不继续往里解", () => {
    const info = parseApiError('{"error":{"message":"plain human text","type":"overloaded_error"}}');
    expect(info.message).toBe("plain human text");
    expect(info.code).toBe("overloaded_error");
  });

  // `type` 也要内层优先：外层那份信封的类型常常就是没信息量的 `"error"`。
  it("type 取内层那个，不是外层信封的 type", () => {
    const info = parseApiError(
      '{"type":"error","error":{"message":"{\\"code\\":6004,\\"type\\":\\"rate_limit_exceeded\\",\\"msg\\":\\"slow down\\"}"}}',
    );
    expect(info.code).toBe("6004");
    expect(info.message).toBe("slow down");
  });
});

describe("isApiErrorText", () => {
  it("认前缀、认状态码、认 JSON 载荷", () => {
    expect(isApiErrorText("API Error: 500")).toBe(true);
    expect(isApiErrorText("429 rate limited")).toBe(true);
    expect(isApiErrorText('{"code":6004}')).toBe(true);
  });

  // 模型自己写的正文里带花括号很常见，不能因此被当成报错卡片。
  it("普通正文不认", () => {
    expect(isApiErrorText("答案在这里")).toBe(false);
    expect(isApiErrorText("   ")).toBe(false);
  });
});

describe("parseApiError 分类", () => {
  // 分类是「给一句该怎么办」的依据：同一句 Request rejected 对认证失败、限流、
  // 上下文超限的处置完全不同。
  it("429 带重置窗口 → 限流（等得及，不是配额用尽）", () => {
    // 截图那条：正文里有「使用量已超出」，字面像配额，但它带 resetAt、状态码 429，
    // 说明是限流窗口——按配额处置会让用户去做一件没用的事。
    expect(parseApiError(GATEWAY_429).kind).toBe("rate_limit");
  });

  it("401 / 403 → 认证", () => {
    expect(parseApiError("API Error: 401 Unauthorized").kind).toBe("auth");
    expect(parseApiError("API Error: 403 Forbidden").kind).toBe("auth");
    expect(parseApiError('API Error: {"error":{"type":"authentication_error","message":"x"}}').kind).toBe("auth");
  });

  // 某些网关把「额度用尽」也回 403：认证优先于配额——用户该查密钥，不是充值。
  it("403 + 正文说额度用尽 → 仍判认证（顺序不能反）", () => {
    expect(parseApiError("API Error: 403 · 额度已用尽").kind).toBe("auth");
  });

  it("402 / insufficient_quota → 配额", () => {
    expect(parseApiError("API Error: 402 Payment Required").kind).toBe("quota");
    expect(
      parseApiError('API Error: 429 · {"error":{"type":"insufficient_quota","message":"You exceeded your current quota"}}').kind,
    ).toBe("quota");
  });

  it("上下文超限 → context", () => {
    expect(
      parseApiError('API Error: 400 · {"error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens"}}').kind,
    ).toBe("context");
  });

  it("5xx → server；连不上 → network", () => {
    expect(parseApiError("API Error: 500 internal server error").kind).toBe("server");
    expect(parseApiError("API Error: Unable to connect to API (ECONNREFUSED)").kind).toBe("network");
    expect(parseApiError("API Error: Unable to connect to API (UnsupportedProxyProtocol)").kind).toBe("network");
  });

  it("认不出来 → unknown，原文照样保留", () => {
    const info = parseApiError("API Error: 418 我是一把茶壶");
    expect(info.kind).toBe("unknown");
    expect(info.headline).toContain("茶壶");
  });
});

describe("parseApiError 认证类错误不回显凭据", () => {
  // provider 的 AUTH 消息常常回显密钥的一部分「帮忙排查」，但那是凭据：进了界面状态
  // 就可能被截图、被导出、被复制（对齐 DSH 的 `if (code === 'AUTH') message = ''`）。
  const LEAKY =
    'API Error: 401 invalid api key sk-ant-api03-SECRETSECRET · {"error":{"type":"authentication_error","message":"invalid x-api-key sk-ant-api03-SECRETSECRET"}}';

  it("正文、headline、payload、raw 都不再带密钥", () => {
    const info = parseApiError(LEAKY);
    expect(info.kind).toBe("auth");
    expect(info.message).toBeUndefined();
    expect(info.headline).toBe("");
    expect(info.payload).toBeUndefined();
    // `raw` 也要清：解析结果会流到导出、诊断等调用方手里，留原文就是留一个漏口。
    expect(info.raw).toBe("");
  });

  it("诊断价值仍在：状态码与错误码保留", () => {
    const info = parseApiError(LEAKY);
    expect(info.status).toBe(401);
    expect(info.code).toBe("authentication_error");
  });

  // 摘要是导出的入口：它必须自己兜住「没有 message」，不能退回 raw。
  it("摘要给固定文案，不退回原文", () => {
    expect(apiErrorSummary(parseApiError(LEAKY))).toBe("认证失败 (HTTP 401)");
    expect(apiErrorSummary(parseApiError(LEAKY), "en")).toBe("Authentication failed (HTTP 401)");
    expect(apiErrorSummary(parseApiError(LEAKY))).not.toContain("SECRET");
  });
});
