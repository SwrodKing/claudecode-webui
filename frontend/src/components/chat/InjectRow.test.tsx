import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { InjectGroup } from "./InjectRow";
import { injectLabel, type InjectItem } from "../../lib/model";
import { apiFetch } from "../../lib/runtime";

vi.mock("../../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runtime")>();
  return { ...actual, apiFetch: vi.fn() };
});

const item = (over: Partial<InjectItem> = {}): InjectItem => ({
  id: "i1",
  seq: 0,
  ts: Date.UTC(2026, 11, 7, 0, 0, 0),
  kind: "inject",
  injectType: "skill_listing",
  role: "system",
  size: 8619,
  row: 9,
  names: ["vue-best-practices", "dataviz"],
  ...over,
});

beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
});

describe("InjectGroup：至多三行", () => {
  /**
   * 一次首轮装配是十项。逐条摊开是十行旁注，其中六项只有一句「注入了 200 字节」，
   * 读者看不出区别；折成「其余 6 项」仍然是一行噪音。所以只留带实体名的那三类，
   * 其余完全不画。
   */
  it("十项首轮装配只出三行，其余类型不渲染", () => {
    const items = [
      item({ id: "a", injectType: "environment" }),
      item({ id: "b", injectType: "model" }),
      item({ id: "c", injectType: "mcp_instructions_delta", names: ["ccweb-browser"], row: 8 }),
      item({ id: "d", injectType: "skill_listing" }),
      item({ id: "e", injectType: "instructions", names: ["/w/AGENTS.md"], row: 11 }),
      item({ id: "f", injectType: "agent_listing_delta", names: ["claude"] }),
      item({ id: "g", injectType: "session_context" }),
      item({ id: "h", injectType: "date" }),
      item({ id: "i", injectType: "remote_session_change" }),
      item({ id: "j", injectType: "deferred_tools_delta" }),
    ];
    const { container } = render(<InjectGroup items={items} sessionId="s1" />);
    expect(container.querySelectorAll("button")).toHaveLength(3);
    expect(screen.getByText("MCP 说明")).toBeInTheDocument();
    expect(screen.getByText("技能清单")).toBeInTheDocument();
    expect(screen.getByText("项目说明文件")).toBeInTheDocument();
    // 子代理清单与其余类型一个都不出现。
    expect(screen.queryByText("子代理清单")).toBeNull();
    expect(screen.queryByText(/其余/)).toBeNull();
  });

  it("行标题恒定是「上下文注入」，第二段才是来源", () => {
    // 对齐 DSH 的 `message.contextInjection`：十行各不相同的标题读起来像十件不相干的事。
    render(<InjectGroup items={[item()]} sessionId="s1" />);
    expect(screen.getByText("上下文注入")).toBeInTheDocument();
    expect(screen.getByText("技能清单")).toBeInTheDocument();
  });

  /**
   * **行上不挂摘要**：摘要会说「22 个」「等 2 个」，那是把名单压成一个数字之后再换个
   * 说法；点开就能看到真实名单，没必要先在行上复述一遍。也一样不显示字节数。
   */
  it("行上不显示摘要、不显示大小", () => {
    render(<InjectGroup items={[item({ names: ["a", "b", "c"] })]} sessionId="s1" />);
    expect(screen.queryByText(/等 3 个/)).not.toBeInTheDocument();
    expect(screen.queryByText(/KB|B$/)).toBeNull();
  });

  it("只有其余类型时一行都不画（后续轮只重写了工作目录）", () => {
    // 实测 60% 的后续轮一条新注入都没有，往往是这种：只有 environment 变了。
    const { container } = render(<InjectGroup items={[item({ injectType: "environment" })]} sessionId="s1" />);
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("空组什么都不画", () => {
    const { container } = render(<InjectGroup items={[]} sessionId="s1" />);
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("同一类型来两条也只占一行", () => {
    const { container } = render(
      <InjectGroup items={[item({ id: "a", row: 4 }), item({ id: "b", row: 9 })]} sessionId="s1" />,
    );
    expect(container.querySelectorAll("button")).toHaveLength(1);
  });
});

describe("展开后只显示正文块", () => {
  it("收起时不请求", () => {
    render(<InjectGroup items={[item()]} sessionId="s1" />);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("展开时按物理行号拉正文，正文块直接铺开", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ row: 9, type: "skill_listing", text: "技能正文内容" });
    render(<InjectGroup items={[item({ row: 9 })]} sessionId="s1" />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(screen.getByText("技能正文内容")).toBeInTheDocument());
    // **按物理行号**取，不是按类型名：同一类型一份转录里会出现几十次。
    expect(apiFetch).toHaveBeenCalledWith("/api/history/injection-body?id=s1&row=9");
  });

  /**
   * 展开里**不列名单、不写来源与位置**：正文块就是全部。名单在正文里（技能清单那份
   * 正文本身就是逐条带描述的列表），再列一遍是同一句话说两遍。
   */
  it("展开里不列名单、不显示类型 · 位置", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ row: 11, type: "instructions", text: "# AGENTS.md\n正文" });
    render(
      <InjectGroup
        items={[item({ injectType: "instructions", names: ["/w/AGENTS.md"], row: 11, role: "user" })]}
        sessionId="s1"
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    // 正文按 Markdown 渲染：`# AGENTS.md` 是一级标题，不是带井号的原文。
    await waitFor(() => expect(screen.getByRole("heading", { name: "AGENTS.md" })).toBeInTheDocument());
    expect(screen.queryByText(/# AGENTS\.md/)).toBeNull();
    expect(screen.queryByText("/w/AGENTS.md")).toBeNull();
    expect(screen.queryByText(/用户消息|user message/)).toBeNull();
    expect(screen.queryByText(/instructions · /)).toBeNull();
  });

  /**
   * 正文外层裹着 CLI 的 `<system-reminder>` 边界标记（实测三类 76 条全都是首尾各一次）。
   * 那是给模型看的边界，不是内容：不剥掉就会在标题前面多出一行尖括号。
   */
  it("剥掉 <system-reminder> 包裹，只渲染里面的 Markdown", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      row: 8,
      type: "mcp_instructions_delta",
      text: "<system-reminder>\n# MCP Server Instructions\n\n## ccweb\n\n正文\n</system-reminder>",
    });
    render(<InjectGroup items={[item({ injectType: "mcp_instructions_delta", row: 8 })]} sessionId="s1" />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(screen.getByRole("heading", { name: "MCP Server Instructions" })).toBeInTheDocument());
    expect(screen.queryByText(/system-reminder/)).toBeNull();
  });

  it("正文被截断时说明原文长度", async () => {
    vi.mocked(apiFetch).mockResolvedValue({ row: 9, type: "x", text: "前一段", truncated: true, total: 101000 });
    render(<InjectGroup items={[item({ row: 9 })]} sessionId="s1" />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(screen.getByText(/已截断（原文 101000 字符）/)).toBeInTheDocument());
  });

  it("404 时说「正文不可用」，不报错", async () => {
    // 文件可能已被压缩改写，行号对不上是常态。
    vi.mocked(apiFetch).mockRejectedValue(new Error("404"));
    render(<InjectGroup items={[item({ row: 9 })]} sessionId="s1" />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(screen.getByText(/正文不可用/)).toBeInTheDocument());
  });

  it("没有行号时不发请求（老数据）", async () => {
    render(<InjectGroup items={[item({ row: undefined })]} sessionId="s1" />);
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(screen.getByText(/正文不可用/)).toBeInTheDocument());
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe("injectLabel", () => {
  it("已知类型给人话", () => {
    expect(injectLabel({ injectType: "environment" }, "zh")).toBe("工作环境");
    expect(injectLabel({ injectType: "instructions" }, "zh")).toBe("项目说明文件");
    expect(injectLabel({ injectType: "environment" }, "en")).toBe("Environment");
  });

  it("认不出的类型原样显示，不回落到「未知」", () => {
    // CLI 加新类型比我们改代码快。显示原名至少能让人搜到，显示「未知」就什么都不是。
    expect(injectLabel({ injectType: "brand_new_injection" }, "zh")).toBe("brand_new_injection");
  });
});
