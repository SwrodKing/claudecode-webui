import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PluginsSettings } from "./PluginsSettings";
import { stopPluginPolling, usePluginStore } from "../../store/usePluginStore";
import { useAppStore } from "../../store/useAppStore";
import { EMPTY_PLUGINS } from "../../lib/plugins";
import type { PluginAvailable, PluginAvailablePage, PluginDetailsPayload, PluginsPayload } from "../../transport/types";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", () => ({
  apiFetch: (path: string, init?: unknown) => apiFetch(path, init),
}));

const PAYLOAD: PluginsPayload = {
  supported: true,
  home: "/home/claude",
  installed: [
    {
      id: "hello@pt-market",
      version: "0.1.0",
      scope: "user",
      enabled: true,
      install_path: "/home/claude/.claude/plugins/cache/pt-market/hello/0.1.0",
      has_mcp_servers: false,
    },
  ],
  marketplaces: [{ name: "pt-market", source: "directory", install_location: "/tmp/m" }],
  available_total: 1,
  available_at: "2026-11-17T16:00:00Z",
  job: null,
};

const PAGE_ONE: PluginAvailablePage = {
  items: [{ plugin_id: "hello@pt-market", name: "hello", description: "demo plugin", marketplace: "pt-market" }],
  matched: 1,
  total: 1,
  offset: 0,
  limit: 20,
};

const DETAILS: PluginDetailsPayload = {
  id: "hello@pt-market",
  details: { text: "hello 0.1.0\n\nComponent inventory\n  Hooks (1)  SessionStart", skills: 0, agents: 0, hooks: 1, mcp_servers: 0 },
  inspect: { found: true, dir: "/tmp/m/plugins/hello", hooks: true, mcp_servers: false, commands: 1, skills: 0 },
};

function doneJob(kind: string) {
  return { kind, target: "hello@pt-market", phase: "done" as const, started_at: new Date().toISOString() };
}

/** 目录接口的默认桩：返回一页，并按 offset 追加（模拟服务端分页）。 */
function pageOf(all: PluginAvailable[], qs: string): PluginAvailablePage {
  const params = new URLSearchParams(qs);
  const offset = Number(params.get("offset") ?? 0);
  const limit = Number(params.get("limit") ?? 20);
  const q = (params.get("q") ?? "").toLowerCase();
  const matched = q ? all.filter((p) => (p.name + p.description).toLowerCase().includes(q)) : all;
  return {
    items: matched.slice(offset, offset + limit),
    matched: matched.length,
    total: all.length,
    offset,
    limit,
    fetched_at: "2026-11-17T16:00:00Z",
  };
}

let catalog: PluginAvailable[] = PAGE_ONE.items;
/** GET /api/plugins 的返回；组件挂载一定会 load 一次，所以按用例改它而不是只改 store。 */
let listPayload: PluginsPayload = PAYLOAD;

beforeEach(() => {
  stopPluginPolling();
  catalog = PAGE_ONE.items;
  listPayload = PAYLOAD;
  usePluginStore.setState({
    data: PAYLOAD,
    details: null,
    error: null,
    busy: false,
    job: null,
    cwd: "/ws",
    loaded: true,
    avail: { items: [], matched: 0, total: 0, loading: false, query: "", market: "" },
  });
  // 项目级安装要选工作区：两份已授权目录，当前对话在 alpha。
  useAppStore.setState({
    workspaces: [
      { path: "/alpha", name: "alpha", last_used: "", exists: true },
      { path: "/beta", name: "beta", last_used: "", exists: true },
    ],
  });
  apiFetch.mockReset();
  apiFetch.mockImplementation((path: string) => {
    if (path.startsWith("/api/plugins/details")) return Promise.resolve(DETAILS);
    if (path.startsWith("/api/plugins/available")) {
      const qs = path.split("?")[1] ?? "";
      return Promise.resolve(pageOf(catalog, qs));
    }
    if (path.startsWith("/api/plugins/install")) return Promise.resolve({ job: doneJob("install") });
    if (path.startsWith("/api/plugins/enabled")) return Promise.resolve({ job: doneJob("disable") });
    if (path.startsWith("/api/plugins")) return Promise.resolve(listPayload);
    return Promise.resolve({});
  });
});

/** 切到「插件市场」页签（市场相关内容都只在这一页）。 */
async function openMarket() {
  fireEvent.click(screen.getByRole("tab", { name: "插件市场" }));
  await screen.findByPlaceholderText("搜索插件名或说明");
}

describe("PluginsSettings · 已安装", () => {
  it("默认停在已安装页签，按作用域分组列出插件", async () => {
    render(<PluginsSettings cwd="/ws" />);
    expect(await screen.findByText("hello")).toBeTruthy();
    // 名字与「@市场」标签分开渲染，所以按行查而不是查整串 id。
    expect(screen.getByText("0.1.0")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /用户级/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /已安装/ })).toHaveAttribute("aria-selected", "true");
  });

  it("停用开关发出 enabled=false", async () => {
    render(<PluginsSettings cwd="/ws" />);
    fireEvent.click(await screen.findByRole("switch", { name: "停用「hello@pt-market」" }));
    await waitFor(() => {
      const call = apiFetch.mock.calls.find(([p]) => String(p).startsWith("/api/plugins/enabled"));
      expect(call).toBeTruthy();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toMatchObject({
        id: "hello@pt-market",
        scope: "user",
        enabled: false,
      });
    });
  });

  it("详情是页内视图：展示组件清单与风险提示，并能返回列表", async () => {
    render(<PluginsSettings cwd="/ws" />);
    fireEvent.click(await screen.findByRole("button", { name: "查看「hello@pt-market」详情" }));
    expect(await screen.findByText(/Component inventory/)).toBeTruthy();
    expect(screen.getByText(/只在信任来源时启用/)).toBeTruthy();
    // 页内替换视图，不再叠一层模态。
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText("返回"));
    expect(await screen.findByRole("tab", { name: /已安装/ })).toBeTruthy();
    expect(screen.queryByText("返回")).toBeNull();
  });

  // 重装也要过安装确认框：作用域在那里选，装之前能看见「装到哪」。
  // 点开详情要起一次 CLI（几百毫秒到几秒），所以视图先切过去、数据后到：
  // 点下去立刻看到详情页骨架，而不是盯着一个没反应的列表。
  it("点名字立刻切进详情页，数据后到", async () => {
    let resolveDetails: (v: PluginDetailsPayload) => void = () => {};
    apiFetch.mockImplementation((path: string) => {
      if (path.startsWith("/api/plugins/details")) {
        return new Promise<PluginDetailsPayload>((resolve) => {
          resolveDetails = resolve;
        });
      }
      if (path.startsWith("/api/plugins/available")) return Promise.resolve(pageOf(catalog, path.split("?")[1] ?? ""));
      return Promise.resolve(listPayload);
    });
    render(<PluginsSettings cwd="/ws" />);
    fireEvent.click(await screen.findByRole("button", { name: "查看「hello@pt-market」详情" }));

    // 回包还没到，详情视图已经在屏幕上（列表让位，返回按钮在）。
    expect(screen.getByText("返回")).toBeTruthy();
    expect(screen.getByText("hello@pt-market")).toBeTruthy();
    expect(screen.getByText("读取中…")).toBeTruthy();

    await act(async () => resolveDetails(DETAILS));
    expect(await screen.findByText(/Component inventory/)).toBeTruthy();
  });

  it("详情里重装会先弹安装确认框，默认落在它原来的作用域", async () => {
    render(<PluginsSettings cwd="/ws" />);
    fireEvent.click(await screen.findByRole("button", { name: "查看「hello@pt-market」详情" }));
    await screen.findByText(/Component inventory/);
    fireEvent.click(screen.getByText("重新安装"));

    const dialog = await screen.findByRole("dialog", { name: "安装插件" });
    expect(within(dialog).getByRole("heading", { name: "重新安装插件" })).toBeTruthy();
    expect(within(dialog).getByRole("radio", { name: /用户级/ })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(within(dialog).getByRole("button", { name: "重新安装" }));
    await waitFor(() => {
      const call = apiFetch.mock.calls.find(([p]) => String(p).startsWith("/api/plugins/install"));
      expect(call).toBeTruthy();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toMatchObject({ id: "hello@pt-market", scope: "user" });
    });
  });

  // 行内没有「更多」菜单：更新 / 卸载都在详情页里，而内置插件连那些都没有。
  it("内置插件的行只有开关，没有更多菜单", async () => {
    const builtinPayload: PluginsPayload = {
      ...PAYLOAD,
      installed: [
        {
          id: "cc-plugin-verbs@builtin",
          version: "unknown",
          scope: "user",
          enabled: true,
          install_path: "",
          has_mcp_servers: false,
          builtin: true,
        },
      ],
    };
    listPayload = builtinPayload;
    usePluginStore.setState({ data: builtinPayload, loaded: true });
    render(<PluginsSettings cwd="/ws" />);

    expect(await screen.findByText("cc-plugin-verbs")).toBeTruthy();
    // 版本位显示「内置」而不是 `unknown`
    expect(screen.getByText("内置")).toBeTruthy();
    expect(screen.queryByText("unknown")).toBeNull();
    expect(screen.getByRole("switch", { name: "停用「cc-plugin-verbs@builtin」" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更多操作" })).toBeNull();
  });

  it("非内置插件的行也只有开关：更新/卸载在详情页里", async () => {
    render(<PluginsSettings cwd="/ws" />);
    await screen.findByText("hello");
    expect(screen.queryByRole("button", { name: "更多操作" })).toBeNull();
    expect(screen.queryByText("更新")).toBeNull();
    expect(screen.queryByText("卸载")).toBeNull();
  });

  it("内置插件的详情页没有任何动作按钮", async () => {
    listPayload = {
      ...PAYLOAD,
      installed: [
        {
          id: "hello@pt-market",
          version: "0.1.0",
          scope: "user",
          enabled: true,
          install_path: "/home/claude/.claude/plugins/cache/pt-market/hello/0.1.0",
          has_mcp_servers: false,
          builtin: true,
        },
      ],
    };
    usePluginStore.setState({ data: listPayload, loaded: true });
    render(<PluginsSettings cwd="/ws" />);
    fireEvent.click(await screen.findByRole("button", { name: "查看「hello@pt-market」详情" }));
    await screen.findByText(/Component inventory/);
    expect(screen.queryByText("重新安装")).toBeNull();
    expect(screen.queryByText("更新")).toBeNull();
    expect(screen.queryByText("卸载")).toBeNull();
    // 启停只在列表行上；详情页里不该有第二处开关/按钮。
    expect(screen.queryByText("停用")).toBeNull();
    expect(screen.queryByText("启用")).toBeNull();
  });

  // 非内置的已安装插件：详情页给重装 / 更新 / 卸载，但不给启停。
  it("已安装插件的详情页给重装/更新/卸载，不给启停", async () => {
    render(<PluginsSettings cwd="/ws" />);
    fireEvent.click(await screen.findByRole("button", { name: "查看「hello@pt-market」详情" }));
    await screen.findByText(/Component inventory/);
    expect(screen.getByText("重新安装")).toBeTruthy();
    expect(screen.getByText("更新")).toBeTruthy();
    expect(screen.getByText("卸载")).toBeTruthy();
    expect(screen.queryByText("停用")).toBeNull();
  });

  // 内置插件的行上不该同时挂「内置」与「@builtin」：那是同一件事。
  it("内置插件的行不重复显示 @builtin", async () => {
    listPayload = {
      ...PAYLOAD,
      installed: [
        { id: "cc-plugin-verbs@builtin", version: "unknown", scope: "user", enabled: true, install_path: "", has_mcp_servers: false, builtin: true },
      ],
    };
    usePluginStore.setState({ data: listPayload, loaded: true });
    render(<PluginsSettings cwd="/ws" />);
    await screen.findByText("cc-plugin-verbs");
    expect(screen.getByText("内置")).toBeTruthy();
    expect(screen.queryByText("@builtin")).toBeNull();
  });

  it("claude 不支持 plugin 子命令时给出原因而不是一堆按钮", async () => {
    usePluginStore.setState({
      data: { ...PAYLOAD, supported: false, reason: "unknown command 'plugin'", installed: [] },
      loaded: true,
    });
    render(<PluginsSettings cwd="/ws" />);
    expect(await screen.findByText(/unknown command/)).toBeTruthy();
  });

  // 读取失败（500/断网）不能显示成「版本不支持」：那会让用户去升级 claude。
  it("读取失败时显示错误与重试，不说版本不支持", async () => {
    apiFetch.mockImplementation((path: string) => {
      if (path.startsWith("/api/plugins")) return Promise.reject(new Error("读取插件列表失败: 状态文件损坏"));
      return Promise.resolve({});
    });
    usePluginStore.setState({ data: { ...PAYLOAD, supported: false, installed: [] }, error: null, loaded: true });
    render(<PluginsSettings cwd="/ws" />);
    expect(await screen.findByText(/状态文件损坏/)).toBeTruthy();
    expect(screen.getByText("重试")).toBeTruthy();
    expect(screen.queryByText(/不支持 plugin 子命令/)).toBeNull();
  });

  it("还没读到状态时显示「读取中」，不说版本不支持", async () => {
    apiFetch.mockImplementation(() => new Promise(() => {}));
    usePluginStore.setState({ data: EMPTY_PLUGINS, error: null, loaded: false });
    render(<PluginsSettings cwd="/ws" />);
    expect(await screen.findByText("读取插件状态…")).toBeTruthy();
    expect(screen.queryByText(/不支持 plugin 子命令/)).toBeNull();
  });
});

describe("PluginsSettings · 插件市场", () => {
  const bigCatalog = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      plugin_id: `p${i}@big`,
      name: `plugin-${i}`,
      description: `demo plugin number ${i}`,
      marketplace: "big",
    }));

  it("市场是一个独立页签：首屏直接读落盘缓存的第一页", async () => {
    catalog = bigCatalog(300);
    listPayload = { ...PAYLOAD, available_total: 300 };
    usePluginStore.setState({ data: listPayload, loaded: true });
    render(<PluginsSettings cwd="/ws" />);
    await openMarket();
    // 一页 20 条：不依赖排序，只数条数。
    await waitFor(() => expect(screen.getAllByText(/^plugin-\d+$/)).toHaveLength(20));
    expect(apiFetch.mock.calls.some(([p]) => String(p).includes("offset=0"))).toBe(true);
    // 工具条上不再有「N 个 · 目录已缓存」这类内部指标。
    expect(screen.queryByText(/个 · 目录已缓存/)).toBeNull();
  });

  it("「显示更多」按 offset 取下一页并追加", async () => {
    catalog = bigCatalog(300);
    listPayload = { ...PAYLOAD, available_total: 300 };
    usePluginStore.setState({ data: listPayload, loaded: true });
    render(<PluginsSettings cwd="/ws" />);
    await openMarket();
    await waitFor(() => expect(screen.getAllByText(/^plugin-\d+$/)).toHaveLength(20));
    fireEvent.click(screen.getByText(/显示更多/));
    await waitFor(() => expect(screen.getAllByText(/^plugin-\d+$/)).toHaveLength(40));
    expect(apiFetch.mock.calls.some(([p]) => String(p).includes("offset=20"))).toBe(true);
    // 页内列表不会因为「显示更多」就变成 300 条。
    expect(screen.queryByText("plugin-299")).toBeNull();
  });

  it("搜索把 q 交给服务端（防抖后只发一次）", async () => {
    catalog = bigCatalog(300);
    listPayload = { ...PAYLOAD, available_total: 300 };
    usePluginStore.setState({ data: listPayload, loaded: true });
    render(<PluginsSettings cwd="/ws" />);
    await openMarket();
    await waitFor(() => expect(screen.getAllByText(/^plugin-\d+$/)).toHaveLength(20));
    const before = apiFetch.mock.calls.filter(([p]) => String(p).includes("/api/plugins/available")).length;
    fireEvent.change(screen.getByPlaceholderText("搜索插件名或说明"), { target: { value: "number 217" } });
    await waitFor(() => expect(screen.getByText("plugin-217")).toBeTruthy());
    const after = apiFetch.mock.calls.filter(([p]) => String(p).includes("/api/plugins/available")).length;
    expect(after - before).toBe(1);
    expect(apiFetch.mock.calls.some(([p]) => String(p).includes("q=number+217"))).toBe(true);
  });

  it("没有命中时给出空态文案", async () => {
    catalog = bigCatalog(5);
    listPayload = { ...PAYLOAD, available_total: 5 };
    usePluginStore.setState({ data: listPayload, loaded: true });
    render(<PluginsSettings cwd="/ws" />);
    await openMarket();
    await waitFor(() => expect(screen.getAllByText(/^plugin-\d+$/)).toHaveLength(5));
    fireEvent.change(screen.getByPlaceholderText("搜索插件名或说明"), { target: { value: "zzz" } });
    expect(await screen.findByText(/没有匹配/)).toBeTruthy();
  });

  // 作用域不再是列表上方的下拉：它只在「点安装」这一刻有意义，收进弹窗。
  it("市场行点「安装」先弹确认框，选项目级时再选工作区，请求带那个目录", async () => {
    // 目录里放一条**未安装**的：默认桩里那条已经装过，按钮文案是「重装」。
    catalog = [{ plugin_id: "fresh@pt-market", name: "fresh", description: "new plugin", marketplace: "pt-market" }];
    render(<PluginsSettings cwd="/ws" />);
    await openMarket();
    fireEvent.click(await screen.findByRole("button", { name: "安装" }));

    const dialog = await screen.findByRole("dialog", { name: "安装插件" });
    // 工具条上不再有「装到」——弹窗里才有。
    expect(screen.queryByText("装到")).toBeNull();
    // 用户级时没有工作区下拉，选了项目级才出现。
    expect(within(dialog).queryByRole("button", { name: "工作区" })).toBeNull();

    const project = within(dialog).getByRole("radio", { name: /项目级/ });
    fireEvent.click(project);
    expect(project).toHaveAttribute("aria-checked", "true");

    // 项目级要选工作区：默认取当前对话所属的那个，可以改成另一个。
    fireEvent.click(within(dialog).getByRole("button", { name: "工作区" }));
    fireEvent.click(await screen.findByRole("option", { name: "beta" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "安装" }));

    await waitFor(() => {
      const call = apiFetch.mock.calls.find(([p]) => String(p).startsWith("/api/plugins/install"));
      expect(call).toBeTruthy();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toMatchObject({
        id: "fresh@pt-market",
        scope: "project",
        cwd: "/beta",
      });
    });
  });

  it("没有已授权工作区时项目级那一档不可选", async () => {
    catalog = [{ plugin_id: "fresh@pt-market", name: "fresh", description: "new plugin", marketplace: "pt-market" }];
    useAppStore.setState({ workspaces: [] });
    render(<PluginsSettings cwd="" />);
    await openMarket();
    fireEvent.click(await screen.findByRole("button", { name: "安装" }));
    const dialog = await screen.findByRole("dialog", { name: "安装插件" });
    expect(within(dialog).getByRole("radio", { name: /项目级/ })).toBeDisabled();
  });

  it("市场来源是一颗真按钮：默认收起，展开后可以添加", async () => {
    render(<PluginsSettings cwd="/ws" />);
    await openMarket();
    expect(screen.queryByPlaceholderText("anthropics/claude-code")).toBeNull();
    const toggle = screen.getByRole("button", { name: "市场来源（1）" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByPlaceholderText("anthropics/claude-code")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("anthropics/claude-code"), { target: { value: "owner/repo" } });
    fireEvent.click(screen.getByText("添加市场"));
    await waitFor(() => {
      const call = apiFetch.mock.calls.find(([p]) => String(p).startsWith("/api/plugins/marketplace"));
      expect(call).toBeTruthy();
      expect(JSON.parse(String((call![1] as RequestInit).body))).toMatchObject({ action: "add", source: "owner/repo" });
    });
  });
});
