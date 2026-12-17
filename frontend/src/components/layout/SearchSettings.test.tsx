import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SearchSettings } from "./SearchSettings";
import { useSearchStore } from "../../store/useSearchStore";
import type { SearchStatus } from "../../transport/types";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", () => ({
  apiFetch: (path: string, init?: unknown) => apiFetch(path, init),
}));

const STATUS: SearchStatus = {
  base_url: "https://api.deepseek.com/v1/tools",
  search_count: 10,
  search_api_key_set: true,
  search_api_key_masked: "****abcd",
  search_bing_market: "",
  attached: true,
  disabled: false,
  server_name: "ccweb-web",
  command: "/bin/ccweb",
  mcp_supported: true,
};

function mount(status: SearchStatus = STATUS) {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/api/search") return Promise.resolve(status);
    if (path === "/api/search/config") return Promise.resolve({ ...status, search_count: 5 });
    if (path === "/api/search/test")
      return Promise.resolve({ ok: true, engine: "DeepSeek", latency_ms: 240, count: 3, results: [] });
    return Promise.resolve(status);
  });
  useSearchStore.setState({ status: null, error: null, busy: false, testing: false, test: null });
  render(<SearchSettings />);
}

/** 这块默认折叠成一行，表单要展开才在 DOM 里（省空间就是这个功能的目的）。 */
async function expand(expectSummary: RegExp | string = "已就绪") {
  const header = screen.getByRole("button", { name: /内置搜索/ });
  // 先等状态回来（摘要里出现配置状态），再展开；否则展开的是一个还没回填的表单。
  await waitFor(() => expect(header).toHaveTextContent(expectSummary));
  fireEvent.click(header);
  await screen.findByDisplayValue("https://api.deepseek.com/v1/tools");
}

beforeEach(() => {
  apiFetch.mockReset();
});

describe("SearchSettings 内置搜索", () => {
  it("默认折叠成一行：只露标题与状态，表单不渲染", async () => {
    mount();
    const header = await screen.findByRole("button", { name: /内置搜索/ });
    expect(header).toHaveAttribute("aria-expanded", "false");
    // 收起时也看得出「配没配好」，不用点开确认。
    await waitFor(() => expect(header).toHaveTextContent("已就绪"));
    expect(screen.queryByDisplayValue("https://api.deepseek.com/v1/tools")).toBeNull();

    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByDisplayValue("https://api.deepseek.com/v1/tools")).toBeInTheDocument();
  });

  it("回填基地址与条数，密钥只显示脱敏值", async () => {
    mount();
    await expand();
    expect(screen.getByDisplayValue("10")).toBeInTheDocument();
    // 已保存的密钥只体现在 placeholder 上，连脱敏串都不显示。
    expect(screen.queryByText("****abcd")).toBeNull();
    expect(screen.getByPlaceholderText("已保存，留空则不修改").getAttribute("placeholder")).not.toContain("****");
    // 密钥输入框本身永远是空的：它只用来换新密钥。
    expect(screen.getByPlaceholderText("已保存，留空则不修改")).toHaveValue("");
  });

  it("条数超出 1–50 时给中文提示且不发请求", async () => {
    mount();
    await expand();
    const count = screen.getByDisplayValue("10");
    fireEvent.change(count, { target: { value: "99" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByText(/结果条数必须在 1–50 之间/)).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalledWith("/api/search/config", expect.anything());
  });

  it("测试连接显示引擎、结果条数与耗时", async () => {
    mount();
    await expand();
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    // 用 textContent 断言整行：这条文案里同时有全角括号与中点，按正则直接匹配
    // 会被 Testing Library 的文本节点拆分判成不匹配。
    const line = await screen.findByText(/240ms/);
    expect(line.textContent).toContain("连接正常");
    expect(line.textContent).toContain("DeepSeek");
    expect(line.textContent).toContain("3 条结果");
  });

  // 注册由后端维护（`EnsureSearchMCP`）：保存配置即同步，界面不给手工的
  // 「注册到 Claude / 重新注册 / 移除」——同一份配置两个入口会造出「菜单里删了、
  // 设置里还写着已启用」这种自相矛盾的状态。
  it("不给手工注册/移除按钮", async () => {
    mount();
    await expand();
    expect(screen.queryByRole("button", { name: "注册到 Claude" })).toBeNull();
    expect(screen.queryByRole("button", { name: /重新注册|移除/ })).toBeNull();
  });

  // 启停就是「填没填密钥」：那颗按钮与「保存 / 清除密钥」是同一件事的第三种说法，
  // 而且它能造出「已启用但没密钥」这种谁都解释不清的状态。
  it("没有单独的启停按钮：开关就是填没填密钥", async () => {
    mount();
    await expand();
    expect(screen.queryByRole("button", { name: /^(启用|已启用|停用)$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "启用" })).toBeNull();
    expect(screen.queryByRole("button", { name: "已启用" })).toBeNull();
    // 摘要只说用户能改变的那件事，不再报「已注册」。
    expect(screen.getByRole("button", { name: /内置搜索/ })).toHaveTextContent("已就绪");
    expect(screen.getByRole("button", { name: /内置搜索/ })).not.toHaveTextContent("已注册");
  });

  // 停用与「没配密钥」是两个不同的答案：前者点一下就能恢复，后者要去填密钥。
  // 混成一句话，用户就查不到「搜索为什么没了」。
  it("在 MCP 页停用之后说「已停用」，不说已就绪", async () => {
    mount({ ...STATUS, attached: false, disabled: true });
    const header = await screen.findByRole("button", { name: /内置搜索/ });
    await waitFor(() => expect(header).toHaveTextContent("已停用"));
    await expand("已停用");
    expect(screen.getByText(/下面的用户级列表里「启用」它/)).toBeInTheDocument();
  });

  // 免费兜底之后「没密钥」不是错误态：搜索照样能用，只是只剩免费档。
  // 说成「未配置密钥」会让人以为搜索坏了，于是去填一个他其实不需要的密钥。
  it("没有密钥时说「免费引擎兜底」，并允许测试免费档", async () => {
    mount({ ...STATUS, search_api_key_set: false, attached: false });
    const header = await screen.findByRole("button", { name: /内置搜索/ });
    await waitFor(() => expect(header).toHaveTextContent("免费引擎兜底"));
    fireEvent.click(header);
    // 底部只留一句「也能用，只是质量低一档」：卡片里的说明曾经有两段长文案，
    // 配好之后没人读，反而把表单往下推。
    expect(await screen.findByText(/不填也能用/)).toBeInTheDocument();
    // 没密钥也能测：测的就是免费档通不通。
    expect(screen.getByRole("button", { name: "测试连接" })).not.toBeDisabled();
    // 免费档才受地区影响，这个下拉在没密钥时同样要能用（统一用自绘 Select）。
    expect(screen.getByRole("button", { name: "搜索地区" })).toBeInTheDocument();
  });

  // 地区只影响免费档，但它必须存在：Bing 的 mkt 与语言不匹配时会稳定返回 0 条，
  // 那是免费档最常见的「明明配了却搜不到」。
  it("能选免费引擎的地区并随保存提交", async () => {
    mount();
    await expand();
    fireEvent.click(screen.getByRole("button", { name: "搜索地区" }));
    fireEvent.click(screen.getByRole("option", { name: "美国 / 英语（en-US）" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/search/config",
        expect.objectContaining({ body: expect.stringContaining('"search_bing_market":"en-US"') }),
      ),
    );
  });

  // 有密钥却不在配置里：正常路径上不会停在这（保存即同步），所以要说怎么补救，
  // 而不是留一句「正在注册」永远转下去。
  it("有密钥但服务不在配置里时给补救提示", async () => {
    mount({ ...STATUS, attached: false, disabled: false, search_api_key_set: true });
    await expand();
    expect(screen.getByText(/再保存一次即可补上/)).toBeInTheDocument();
  });
});
