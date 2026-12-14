import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ApiErrorCard } from "./ApiErrorCard";
import { I18nProvider } from "../../lib/i18n";

// 截图里那条（第三方网关 429）：resetAt 是十位秒，折成绝对时刻是 2026-12-09 04:00:40 UTC。
const GATEWAY_429 =
  'API Error: Request rejected (429) · {"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-12-09 12:00:40 UTC+8 重置，您也可以切换其他模型继续使用。","requestId":"01a2563721d403dc0a4ded43c843baa8","resetAt":1796788840,"extra":{"resetAt":1796788840}}';

// 钉住「现在」：倒计时是相对量，不冻时间的话断言会随跑测时刻漂移。
// 取 resetAt 前 42 分钟。
const RESET_AT_MS = 1796788840 * 1000;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(RESET_AT_MS - 42 * 60_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ApiErrorCard 字段", () => {
  it("把载荷拆成字段，不把 JSON 当正文", () => {
    const { container } = render(<ApiErrorCard text={GATEWAY_429} defaultOpen />);
    expect(screen.getByText("上游报错")).toBeInTheDocument();
    expect(screen.getByText("HTTP 429")).toBeInTheDocument();
    expect(screen.getByText("6004")).toBeInTheDocument();
    expect(screen.getByText("01a2563721d403dc0a4ded43c843baa8")).toBeInTheDocument();
    // 键名一个都不出现在界面上。
    expect(container.textContent).not.toContain('"requestId"');
    expect(container.textContent).not.toContain('"code"');
  });

  // 服务端给的是绝对时刻；两台设备时钟差几分钟就会显示成两个不同的「几点重置」。
  // 报「还要等多久」对两边都成立（对齐 DSH：倒计时锚在浏览器渲染时刻）。
  it("限流报剩余时间，不自己再渲染一个绝对时刻", () => {
    render(<ApiErrorCard text={GATEWAY_429} defaultOpen />);
    expect(screen.getByText("约 42 分钟")).toBeInTheDocument();
    // 上游 `msg` 原文里的时刻照常显示（那是它说的话）；我们自己不再算一个
    // 「2026/12/09 12:00:40」出来——带斜杠的格式就是 `toLocaleString` 的产物。
    expect(screen.queryByText(/\d{4}\/\d{2}\/\d{2}/)).toBeNull();
  });

  it("剩余时间已过时不显示这一行（不报「0 分钟」）", () => {
    vi.setSystemTime(RESET_AT_MS + 60_000);
    render(<ApiErrorCard text={GATEWAY_429} />);
    expect(screen.queryByText("可重试")).toBeNull();
  });

  it("英文界面用英文单位", () => {
    render(
      <I18nProvider locale="en">
        <ApiErrorCard text={GATEWAY_429} defaultOpen />
      </I18nProvider>,
    );
    expect(screen.getByText("about 42 min")).toBeInTheDocument();
  });
});

describe("ApiErrorCard 分类建议", () => {
  // 分类的全部意义：同一句 Request rejected，对认证失败、限流、上下文超限的处置不同。
  it("限流建议等待或换模型", () => {
    render(<ApiErrorCard text={GATEWAY_429} defaultOpen />);
    expect(screen.getByText(/等一会儿再发/)).toBeInTheDocument();
  });

  it("上下文超限建议压缩或开新对话", () => {
    render(
      <ApiErrorCard
        text='API Error: 400 · {"error":{"type":"invalid_request_error","message":"prompt is too long"}}'
        defaultOpen
      />,
    );
    expect(screen.getByText(/上下文超长/)).toBeInTheDocument();
  });

  it("网络类建议检查网络与代理", () => {
    render(<ApiErrorCard text="API Error: Unable to connect to API (UnsupportedProxyProtocol)" defaultOpen />);
    expect(screen.getByText(/网络 \/ 代理不通/)).toBeInTheDocument();
  });
});

describe("ApiErrorCard 认证类不回显凭据", () => {
  const LEAKY = 'API Error: 401 invalid api key sk-ant-api03-SECRET · {"error":{"type":"authentication_error","message":"invalid x-api-key sk-ant-api03-SECRET"}}';

  // provider 的 AUTH 消息常回显密钥的一部分「帮忙排查」，但那是凭据：进了界面就可能
  // 被截图、被导出。诊断价值由状态码与错误码承担。
  it("界面上一个字都不出现密钥", () => {
    const { container } = render(<ApiErrorCard text={LEAKY} />);
    expect(container.textContent).not.toContain("SECRET");
    expect(container.textContent).not.toContain("sk-ant");
  });

  it("仍然说清是什么错、该怎么办", () => {
    render(<ApiErrorCard text={LEAKY} defaultOpen />);
    expect(screen.getByText("HTTP 401")).toBeInTheDocument();
    expect(screen.getByText("authentication_error")).toBeInTheDocument();
    expect(screen.getByText(/检查 API 密钥/)).toBeInTheDocument();
  });

  it("不给「原始响应」入口（载荷已被清空，展开也是空的）", () => {
    render(<ApiErrorCard text={LEAKY} defaultOpen />);
    expect(screen.queryByText("原始响应")).toBeNull();
  });
});

describe("ApiErrorCard 默认折叠", () => {
  // 网关报错常常有四五行长文本，摊在对话里会把上下文挤掉。收起态只留**一行**：
  // 报错见过的用户看一眼状态码 / 业务码就知道该怎么办。
  it("默认收起：只剩一行摘要，正文与字段都不渲染", () => {
    render(<ApiErrorCard text={GATEWAY_429} />);
    const toggle = screen.getByRole("button", { name: /上游报错/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("上游报错")).toBeInTheDocument();
    expect(screen.getByText("HTTP 429")).toBeInTheDocument();
    expect(screen.getByText("6004")).toBeInTheDocument();
    // 冒号后面那半句留着：正文收起时它是这一行里唯一的原因。
    expect(screen.getByText("Request rejected (429)")).toBeInTheDocument();
    // 正文、建议、重试、请求 id 一件都不该渲染。
    expect(screen.queryByText(/您的使用量已超出频率限制/)).toBeNull();
    expect(screen.queryByText(/等一会儿再发/)).toBeNull();
    expect(screen.queryByText("可重试")).toBeNull();
    expect(screen.queryByText("01a2563721d403dc0a4ded43c843baa8")).toBeNull();
  });

  it("点一下展开，再点一下收起", () => {
    render(<ApiErrorCard text={GATEWAY_429} />);
    const toggle = screen.getByRole("button", { name: /上游报错/ });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/您的使用量已超出频率限制/)).toBeInTheDocument();
    expect(screen.getByText(/等一会儿再发/)).toBeInTheDocument();
    expect(screen.getByText("01a2563721d403dc0a4ded43c843baa8")).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/等一会儿再发/)).toBeNull();
  });

  // 没有载荷的报错（`API Error: Unable to connect …`）正文就是那句人话：收起时正文不
  // 渲染，标题行必须留住它，否则一行摘要里只剩「上游报错」四个字。
  it("没有载荷时，收起态仍说清是什么错", () => {
    render(<ApiErrorCard text="API Error: Unable to connect to API (UnsupportedProxyProtocol)" />);
    expect(screen.getByText("Unable to connect to API (UnsupportedProxyProtocol)")).toBeInTheDocument();
  });

  // 设置页的「验证模型」是用户主动点出来的结果，还要再点一次才看得到细节就多了一步。
  it("defaultOpen 时直接摊开（设置页的验证结果用）", () => {
    render(<ApiErrorCard text={GATEWAY_429} defaultOpen />);
    expect(screen.getByRole("button", { name: /上游报错/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/等一会儿再发/)).toBeInTheDocument();
  });
});

describe("ApiErrorCard 外部状态码与紧凑档", () => {
  // 设置页的探测正文里没有 CLI 那层 `API Error: … (429)` 信封，状态码只在回包字段里。
  // 不传进来的话「限流/认证」这类分类会全落到 unknown，一行「该怎么办」都出不来。
  it("外部给的状态码参与分类", () => {
    const body = '{"code":6004,"msg":"usage exceeds frequency limit"}';
    const { rerender } = render(<ApiErrorCard text={body} status={429} defaultOpen />);
    expect(screen.getByText("HTTP 429")).toBeInTheDocument();
    expect(screen.getByText(/等一会儿再发/)).toBeInTheDocument();
    rerender(<ApiErrorCard text={body} />);
    expect(screen.queryByText(/等一会儿再发/)).toBeNull();
  });

  // 设置页卡片里的大字号与内边距会把左侧那一列挤得很空；紧凑档只改尺寸。
  it("紧凑档只改尺寸，字段照旧全在", () => {
    const { container } = render(<ApiErrorCard text={GATEWAY_429} status={429} defaultOpen dense />);
    expect(container.firstElementChild?.className).toContain("text-[10.5px]");
    // 受字号设置驱动的 `chat-secondary` 不能出现在紧凑档里（否则字号设置一动就走样）。
    expect(container.firstElementChild?.className).not.toContain("chat-secondary");
    expect(screen.getByText("HTTP 429")).toBeInTheDocument();
    expect(screen.getByText("6004")).toBeInTheDocument();
    expect(screen.getByText("上游报错")).toBeInTheDocument();
  });
});
