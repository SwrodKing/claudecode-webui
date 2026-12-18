import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { UsagePage, niceCeil } from "./UsagePage";
import { useUsageStore, type UsagePayload, type UsageSettings } from "../../store/useUsageStore";

// 这一页的全部数据来自 `/api/usage*`。测试按「后端会回什么」造响应，
// 不 mock store：区间换算、按模型排序、柱状图聚合都是本页的行为。

const basePayload: UsagePayload = {
  from: "2026-03-01T00:00:00Z",
  to: "2026-03-08T00:00:00Z",
  enabled: true,
  total: { in: 1000, cr: 90000, cw: 0, out: 500, think: 20, req: 12 },
  models: [
    { model: "alpha", usage: { in: 800, cr: 80000, cw: 0, out: 400, think: 20, req: 10 } },
    { model: "beta", usage: { in: 200, cr: 10000, cw: 0, out: 100, req: 2 } },
  ],
  hours: [
    { hour: "20260301T10", usage: { in: 500, cr: 45000, cw: 0, out: 250, req: 6 } },
    { hour: "20260302T11", usage: { in: 500, cr: 45000, cw: 0, out: 250, think: 20, req: 6 } },
  ],
  earliest: "20260301",
  scan: { at: "2026-03-08T00:00:00Z", files: 3, messages: 12, running: false },
};

const enabledSettings: UsageSettings = {
  enabled: true,
  tracking_since: "2026-03-01T00:00:00Z",
  scan: { at: "2026-03-08T00:00:00Z" },
  dir: "/data/usage",
};

function mockFetch(payload: UsagePayload, settings: UsageSettings) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    const body = url.includes("/api/usage/settings") ? settings : payload;
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  });
}

beforeEach(() => {
  useUsageStore.setState({ data: null, settings: null, loading: false, error: null });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("UsagePage", () => {
  it("显示总量卡片与按模型明细", async () => {
    mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);

    // 输入 1000+90000 = 91K，输出 500 → 合计 91.5K（formatTokens 的 1000 制缩写）。
    await waitFor(() => expect(screen.getByText("91.5K")).toBeInTheDocument());
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.getByText("beta")).toBeInTheDocument();
    // 命中率 90000 / 91000 ≈ 98.9% → formatCacheHit 取整到 99%。
    expect(screen.getByText("99%")).toBeInTheDocument();
  });

  it("显示工具调用（MCP）独立分区，只报次数不报 token", async () => {
    mockFetch(
      {
        ...basePayload,
        tools: {
          calls: 3,
          images: 1,
          input_tokens: 10,
          output_tokens: 20,
          total_tokens: 30,
          usage_calls: 1,
          groups: [
            { tool: "web_search", source: "deepseek", endpoint: "official", calls: 2 },
            {
              tool: "generate_image",
              source: "provider",
              provider: "网关",
              model: "img-1",
              calls: 1,
              images: 1,
              input_tokens: 10,
              output_tokens: 20,
              total_tokens: 30,
              usage_calls: 1,
            },
          ],
        },
      },
      enabledSettings,
    );
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText("工具调用（MCP）")).toBeInTheDocument());
    expect(screen.getByText("联网搜索")).toBeInTheDocument();
    expect(screen.getByText("DeepSeek 官方")).toBeInTheDocument();
    expect(screen.getByText("生成图片")).toBeInTheDocument();
    expect(screen.getByText("网关 · img-1")).toBeInTheDocument();
    expect(screen.getByText(/2 次/)).toBeInTheDocument();
    expect(screen.getByText((_, el) => el?.textContent === "1 次 · 1 张")).toBeInTheDocument();
    expect(screen.queryByText(/30 token/)).not.toBeInTheDocument();
    expect(screen.queryByText(/不计入上方对话 token/)).not.toBeInTheDocument();
  });

  it("没开统计时说清原因并给开启入口", async () => {
    mockFetch({ ...basePayload, enabled: false, total: { in: 0, cr: 0, cw: 0, out: 0, req: 0 }, models: [], hours: [] }, {
      enabled: false,
      scan: {},
    });
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText(/还没有开启用量统计/)).toBeInTheDocument());
    // 开关在顶栏（不在空态块里）。
    expect(screen.getByRole("button", { name: "开启统计" })).toBeInTheDocument();
  });

  it("切换区间会按新区间重新请求", async () => {
    const spy = mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(spy).toHaveBeenCalled());

    const before = spy.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
    await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(before));

    const last = String(spy.mock.calls[spy.mock.calls.length - 1][0]);
    expect(last).toContain("group=hour");
    // 今日的区间长度应远小于 7 天的那次请求。
    const q = new URLSearchParams(last.split("?")[1]);
    const from = Number(q.get("from"));
    const to = Number(q.get("to"));
    expect(to - from).toBeLessThan(25 * 3600 * 1000);
  });

  it("自定义区间用 24 小时制显示（不是 AM/PM）", async () => {
    mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "今日" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    const start = screen.getByLabelText("开始时间");
    // 触发器上是定长的 `YYYY-MM-DD HH:mm`，没有 AM/PM。
    expect(start.textContent).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(start.textContent).not.toMatch(/AM|PM/);
  });

  it("开始晚于结束时退回 7 天，不会发出坏请求", async () => {
    const spy = mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(spy).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    // 把开始调到结束之后（两个面板各点一次「现在」→ 再改开始到明年）。
    const start = screen.getByLabelText("开始时间");
    fireEvent.click(start);
    // 面板里翻到下个月，挑 15 号，填一个晚于结束的时刻。
    fireEvent.click(screen.getByRole("button", { name: "下个月" }));
    const day = screen.getAllByRole("button").find((b) => b.textContent === "15");
    expect(day).toBeTruthy();
    fireEvent.click(day!);

    await waitFor(() => {
      const last = String(spy.mock.calls[spy.mock.calls.length - 1][0]);
      const q = new URLSearchParams(last.split("?")[1]);
      // 区间必须始终合法（to > from）：后端对倒置区间回 400。
      expect(Number(q.get("to"))).toBeGreaterThan(Number(q.get("from")));
    });
    expect(screen.queryByText(/时间区间无效/)).not.toBeInTheDocument();
  });

  it("接口报错时显示错误，不把页面打白", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(JSON.stringify({ error: "用量统计未启用" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    });
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText("用量统计未启用")).toBeInTheDocument());
    // 骨架仍在（卡片显示 —）。
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });

  it("区间没有用量时给出空态文案", async () => {
    mockFetch(
      {
        ...basePayload,
        total: { in: 0, cr: 0, cw: 0, out: 0, req: 0 },
        models: [],
        hours: [],
      },
      enabledSettings,
    );
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getAllByText("这个区间没有用量").length).toBeGreaterThan(0));
  });

  it("开启统计后自动等扫描完成并显示数据（不用手动刷新）", async () => {
    // 第一次查询是空的（还没扫），settings 报 disabled；
    // 开启后 settings 报 running=true 一次、然后 false，届时用量已有数。
    let scanPolls = 0;
    let toggled = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? "GET";
      if (url.includes("/api/usage/settings")) {
        if (method === "POST") {
          return new Response(JSON.stringify({ ...enabledSettings }), { status: 200 });
        }
        if (!toggled) {
          // 刚挂载：还没开。
          return new Response(JSON.stringify({ enabled: false, scan: {} }), { status: 200 });
        }
        scanPolls += 1;
        // 第一次轮询还在扫，第二次已结束。
        const running = scanPolls === 1;
        return new Response(
          JSON.stringify({
            enabled: true,
            scan: { at: "2026-03-08T00:00:00Z", running },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/usage/rescan")) {
        return new Response(JSON.stringify({ at: "2026-03-08T00:00:00Z", running: true }), { status: 200 });
      }
      // 用量查询：开启之后返回有数的 payload。
      return new Response(JSON.stringify({ ...basePayload, enabled: true }), { status: 200 });
    });

    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText(/还没有开启用量统计/)).toBeInTheDocument());

    toggled = true;
    fireEvent.click(screen.getByRole("button", { name: "开启统计" }));
    // 关键断言：**没有**点任何刷新，数据自己出来了。
    await waitFor(() => expect(screen.getByText("91.5K")).toBeInTheDocument());
    expect(spy).toHaveBeenCalled();
  });

  it("思考 token 不占独立卡片，只在第一张卡片的附注里出现", async () => {
    mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText("91.5K")).toBeInTheDocument());
    // 没有一张叫「思考 token」的卡片。
    expect(screen.queryByText("思考 token")).not.toBeInTheDocument();
    // 有数时写进第一张卡片的附注（basePayload 里 think=20）。
    const first = screen.getByText("输入 + 输出").parentElement!;
    expect(first.textContent).toContain("思考 20");
  });

  it("上游没报思考 token 时不显示那一段（不显示 0）", async () => {
    mockFetch({ ...basePayload, total: { ...basePayload.total!, think: 0 } }, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText("91.5K")).toBeInTheDocument());
    const first = screen.getByText("输入 + 输出").parentElement!;
    expect(first.textContent).not.toContain("思考");
  });

  it("鼠标落在柱子上会显示那一天的数值", async () => {
    mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText("91.5K")).toBeInTheDocument());

    // 悬浮说明默认不出现。
    expect(screen.queryByText("2026-03-01")).not.toBeInTheDocument();

    // 事件挂在**柱体本身**（列容器上没有监听，空白处不该触发）。
    const chart = screen.getByText("每日用量").closest("section")!;
    const bars = chart.querySelectorAll("[class*='pointer-events-auto']");
    expect(bars.length).toBeGreaterThan(0);
    fireEvent.pointerEnter(bars[0]);

    // 说明里要有日期与两个数。
    await waitFor(() => expect(screen.getByText("2026-03-01")).toBeInTheDocument());
    const tip = screen.getByText("2026-03-01").parentElement!;
    expect(tip.textContent).toContain("2026-03-01");
    expect(tip.textContent).toMatch(/输入|In/);
    expect(tip.textContent).toMatch(/输出|Out/);

    fireEvent.pointerLeave(bars[0]);
    await waitFor(() => expect(screen.queryByText("2026-03-01")).not.toBeInTheDocument());
  });

  it("鼠标在柱子**上方空白**处不弹说明（只认柱体本身）", async () => {
    mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText("91.5K")).toBeInTheDocument());

    const chart = screen.getByText("每日用量").closest("section")!;
    // 整列容器（上下两半 + 中轴，满高）不该带监听：鼠标扫过图表时绝大多数位置
    // 都在它上面，挂了监听就等于说明常驻。
    const columns = chart.querySelectorAll('[class*="min-w-[10px]"]');
    expect(columns.length).toBeGreaterThan(0);
    for (const col of columns) fireEvent.pointerEnter(col);
    expect(screen.queryByText("2026-03-01")).not.toBeInTheDocument();
    // 柱体内部那层是 pointer-events-auto，容器是 none —— 空白穿透。
    const inner = chart.querySelector('[class*="pointer-events-none"]');
    expect(inner).toBeTruthy();
  });

  it("柱区不能带 dsh-scroll（否则滚轮落在柱子上滚不动整页）", async () => {
    mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText("91.5K")).toBeInTheDocument());
    const chart = screen.getByText("每日用量").closest("section")!;
    const scroller = chart.querySelector('[class*="overflow-x-auto"]') as HTMLElement;
    expect(scroller).toBeTruthy();
    // `.dsh-scroll` 的 `overscroll-behavior: contain` 会把纵向滚动链切断。
    expect(scroller.className).not.toContain("dsh-scroll");
    expect(scroller.className).toContain("overscroll-x-contain");
  });

  it("刷新会先 rescan、等扫描结束、再重查用量", async () => {
    const spy = mockFetch(basePayload, enabledSettings);
    render(<UsagePage onClose={() => {}} />);
    await waitFor(() => expect(spy).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      const urls = spy.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes("/api/usage/rescan"))).toBe(true);
    });
    // rescan 之后必须**再查一次用量**（否则界面还停在扫描前的数）。
    await waitFor(() => {
      const calls = spy.mock.calls.map((c) => String(c[0]));
      const rescanAt = calls.findIndex((u) => u.includes("/api/usage/rescan"));
      const after = calls.slice(rescanAt + 1).filter((u) => u.includes("/api/usage?"));
      expect(after.length).toBeGreaterThan(0);
    });
  });
});


describe("niceCeil", () => {
  it("抬到十档里最近的上一档（不是只四档）", () => {
    // 4.37M → 5M（四档与十档一致）。
    expect(niceCeil(4_368_738)).toBe(5_000_000);
    // 1.2M 本身就在档位上 → 不抬（四档时会抬到 2M，柱子只能画到六成）。
    expect(niceCeil(1_200_000)).toBe(1_200_000);
    // 613K → 800K（四档时要抬到 1M，空档太大）。
    expect(niceCeil(613_000)).toBe(800_000);
    // 803.6M 抬到 1B：8 档只有 800M，比真实值小，必须再上抬一档。
    expect(niceCeil(803_615_968)).toBe(1_000_000_000);
  });

  it("已经落在档位上的值不再抬高", () => {
    expect(niceCeil(2_000_000)).toBe(2_000_000);
    expect(niceCeil(5_000_000)).toBe(5_000_000);
    expect(niceCeil(1_500)).toBe(1_500);
  });

  it("**永远是向上取整**：返回值不能小于入参（否则柱子溢出顶点）", () => {
    // 803,615,968 / 1e8 = 8.036…，落进「8」那一档是 800M < 真实值。
    const v = 803_615_968;
    expect(niceCeil(v)).toBeGreaterThanOrEqual(v);
    for (const n of [1, 7, 99, 4_368_738, 613_000, 999_999_999]) {
      expect(niceCeil(n)).toBeGreaterThanOrEqual(n);
    }
  });

  it("0 与非法值返回 0（调用方据此不画刻度）", () => {
    expect(niceCeil(0)).toBe(0);
    expect(niceCeil(-1)).toBe(0);
    expect(niceCeil(Number.NaN)).toBe(0);
  });
});
