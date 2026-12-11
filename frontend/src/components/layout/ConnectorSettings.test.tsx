import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConnectorRow } from "./ConnectorSettings";
import { SystemDialogs } from "../common/SystemDialogs";
import { useMcpStore } from "../../store/useMcpStore";
import { useAppStore } from "../../store/useAppStore";
import { connectorOf } from "../../lib/mcpConnectors";
import type { McpServer } from "../../transport/types";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", () => ({
  apiFetch: (path: string, init?: unknown) => apiFetch(path, init),
  runtimeBase: () => "",
}));

const AUTH_URL = "https://mcp.notion.com/authorize?client_id=abc";

/** Notion：OAuth 形态、未添加。 */
const OAUTH = connectorOf("notion")!;
/** 飞书：Header 形态、需要填凭据。 */
const FEISHU = connectorOf("feishu")!;

/** 假的占位窗口：记录导航与切断的顺序，可配置哪一步抛错。 */
function fakeWindow(opts: { onReplace?: () => void; openerSet?: () => void; openerThrows?: boolean; replaceThrows?: boolean } = {}) {
  let opener: unknown = {};
  return {
    closed: false,
    close: vi.fn(),
    get opener() {
      return opener;
    },
    set opener(v: unknown) {
      opts.openerSet?.();
      if (opts.openerThrows) throw new Error("SecurityError");
      opener = v;
    },
    location: {
      href: "",
      replace: vi.fn(() => {
        if (opts.replaceThrows) throw new Error("SecurityError");
        opts.onReplace?.();
      }),
    },
  };
}

function savedServer(name: string): McpServer {
  return { name, scope: "user", type: "http", url: "https://mcp.notion.com/mcp", disabled: false, config_path: "" };
}

function setup(connector = OAUTH, user: ReturnType<typeof savedServer>[] = [], activeId: string | null = "s1") {
  useAppStore.setState({ activeId });
  useMcpStore.setState({
    cwd: "",
    data: { user, project: [], project_root: "", user_path: "", project_path: "" },
    probes: {},
    error: null,
    busy: false,
    probing: null,
    runtime: {},
    authing: null,
  });
  render(
    <>
      <SystemDialogs />
      <ConnectorRow connector={connector} />
    </>,
  );
}

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation((path: string) => {
    if (path === "/api/mcp/auth") return Promise.resolve({ auth_url: AUTH_URL });
    // save 之后 store 会重新拉列表：回一份空表即可。
    return Promise.resolve({ user: [], project: [], project_root: "", user_path: "", project_path: "" });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ConnectorRow 的授权页打开", () => {
  // 弹窗拦截只看点击那一刻的用户手势：等 `POST /api/mcp/auth` 回来之后再
  // `window.open` 已经不算手势，浏览器直接返回 null、什么都不发生（钉钉那 12 张卡
  // 曾经全是这个症状：点「安装」毫无反应，也没有报错）。
  it("点「安装」时**同步**占一个窗口，拿到地址后把它导航过去", async () => {
    const win = fakeWindow();
    const open = vi.spyOn(window, "open").mockReturnValue(win as unknown as Window);
    setup();

    fireEvent.click(screen.getByRole("button", { name: "安装" }));

    // 同步：点完立刻就有窗口，不等任何请求。
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toBe("about:blank");

    await waitFor(() => expect(win.location.replace).toHaveBeenCalledWith(AUTH_URL));
    // 只开这一个窗口：拿到地址后不再二次 window.open（那次必然被拦）。
    expect(open).toHaveBeenCalledTimes(1);
    expect(win.close).not.toHaveBeenCalled();
  });

  // 先 `opener = null` 再改 `location`，在 Gecko / 部分 WebView 上那张窗口的代理
  // 已被视作跨域，赋值抛 SecurityError —— 外层 catch 到再 close 掉，用户看到的就是
  // 「窗口闪一下就没了」（Firefox 上实测过，见坑库 search-browser-oauth）。
  // 所以顺序必须是「先导航、后切断」，且切断失败不能动那个窗口。
  it("导航先于切断 opener；切断抛错也不关窗口", async () => {
    const order: string[] = [];
    const win = fakeWindow({
      onReplace: () => order.push("replace"),
      openerSet: () => order.push("opener"),
      openerThrows: true,
    });
    vi.spyOn(window, "open").mockReturnValue(win as unknown as Window);
    setup();

    fireEvent.click(screen.getByRole("button", { name: "安装" }));

    await waitFor(() => expect(win.location.replace).toHaveBeenCalledWith(AUTH_URL));
    expect(order).toEqual(["replace", "opener"]);
    // 切断失败只是没做成，窗口与用户都在授权页上。
    expect(win.close).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: "打开授权页" })).toBeNull();
  });

  it("窗口开不出来（WebView 拦了）时给一条可点的链接", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    setup();

    fireEvent.click(screen.getByRole("button", { name: "安装" }));

    const link = await screen.findByRole("link", { name: "打开授权页" });
    expect(link).toHaveAttribute("href", AUTH_URL);
    expect(link).toHaveAttribute("target", "_blank");
  });

  // 导航被拦（占位窗口跨域了 / 已被用户关掉）时不能赌第二次 window.open。
  it("导航失败时收掉占位窗口并给出可点链接", async () => {
    const win = fakeWindow({ replaceThrows: true });
    vi.spyOn(window, "open").mockReturnValue(win as unknown as Window);
    setup();

    fireEvent.click(screen.getByRole("button", { name: "安装" }));

    const link = await screen.findByRole("link", { name: "打开授权页" });
    expect(link).toHaveAttribute("href", AUTH_URL);
    expect(win.close).toHaveBeenCalled();
  });

  // 没有活跃对话时授权请求发不出去（控制请求要发给那个 claude 进程）。
  // **一个窗口都不该开**：开了再关就是「闪一下就没了」，用户还以为点错了。
  it("没有活跃对话时不开窗，原因写在这一行", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(fakeWindow() as unknown as Window);
    setup(OAUTH, [], null);

    fireEvent.click(screen.getByRole("button", { name: "安装" }));

    expect(open).not.toHaveBeenCalled();
    expect(await screen.findByText(/先打开一条对话/)).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalledWith("/api/mcp/auth", expect.anything());
  });

  // 授权请求本身失败（409 / 网络）时，原因同样要在这一行看得见 —— 顶部那条在视口之外。
  it("授权请求失败时把原因写在这一行", async () => {
    const win = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(win as unknown as Window);
    apiFetch.mockImplementation((path: string) => {
      if (path === "/api/mcp/auth") return Promise.reject(new Error("HTTP 409"));
      return Promise.resolve({ user: [], project: [], project_root: "", user_path: "", project_path: "" });
    });
    setup();

    fireEvent.click(screen.getByRole("button", { name: "安装" }));

    expect(await screen.findByText(/HTTP 409/)).toBeInTheDocument();
    expect(win.close).toHaveBeenCalled();
  });
});

describe("ConnectorRow 的展开/收起", () => {
  // 未添加的 Header 卡只有「配置」这一颗按钮，它自己必须是开关：只写
  // `setOpen(true)` 的话展开之后界面上再没有任何一颗能把它收起来。
  it("「配置」展开之后还能收起", () => {
    setup(FEISHU);
    const row = screen.getByRole("button", { name: "配置" }).closest(".rounded-xl") as HTMLElement;

    fireEvent.click(within(row).getByRole("button", { name: "配置" }));
    expect(within(row).getByPlaceholderText("token")).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: "收起" }));
    expect(within(row).queryByPlaceholderText("token")).toBeNull();
    expect(within(row).getByRole("button", { name: "配置" })).toBeInTheDocument();
  });

  // 移除之后 `saved` 变 undefined 而 `open` 还是 true：折叠按钮按 `saved` 渲染的话
  // 那一刻整颗消失，表单留在展开状态却再也收不起来。
  it("展开状态下移除之后，折叠按钮还在", async () => {
    setup(OAUTH, [savedServer(OAUTH.name)]);
    const row = screen.getByRole("button", { name: "编辑" }).closest(".rounded-xl") as HTMLElement;

    fireEvent.click(within(row).getByRole("button", { name: "编辑" }));
    fireEvent.click(within(row).getByRole("button", { name: "移除" }));
    // 确认弹窗里也有一颗「移除」，这里限定在弹窗内（卡片那颗仍在展开的表单里）。
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "移除" }));

    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining("/api/mcp?"), expect.objectContaining({ method: "DELETE" })));
    // 表单仍展开着，但必须有能收起它的那一颗。
    expect(within(row).getByRole("button", { name: "收起" })).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "收起" }));
    expect(within(row).queryByRole("button", { name: "移除" })).toBeNull();
  });
});
