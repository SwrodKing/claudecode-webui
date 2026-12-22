import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserSettings } from "./BrowserSettings";
import { useBrowserStore } from "../../store/useBrowserStore";
import type { BrowserStatus } from "../../transport/types";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", () => ({
  apiFetch: (path: string, init?: unknown) => apiFetch(path, init),
}));

const STATUS: BrowserStatus = {
  root: "/data/browser",
  playwright: "1.66.1",
  installed: true,
  node_path: "/usr/bin/node",
  node_version: "v24.22.3",
  kernels: [
    { id: "chromium", label: "Chromium 无头内核", version: "161.0.8219.4", build: "1260", installed: true, available: true },
  ],
  phase: "done",
  progress: 0,
  total: 0,
  note: "",
  error: "",
  source: "npmmirror",
  stale_versions: [],
  running: false,
  testing: false,
};

function mount(status: BrowserStatus = STATUS) {
  apiFetch.mockImplementation((path: string) => {
    if (path === "/api/browser/prune") return Promise.resolve({ ...status, stale_versions: [] });
    if (path === "/api/browser/install") return Promise.resolve({ ...status, installed: true });
    return Promise.resolve(status);
  });
  useBrowserStore.setState({ status: null, error: null, busy: false });
  render(<BrowserSettings />);
  return status;
}

/** 这块默认折叠成一行，按钮要展开才在 DOM 里。 */
async function expand(expectSummary: RegExp | string) {
  const header = screen.getByRole("button", { name: /内置浏览器/ });
  await waitFor(() => expect(header).toHaveTextContent(expectSummary));
  fireEvent.click(header);
}

beforeEach(() => {
  apiFetch.mockReset();
});

describe("BrowserSettings 内置浏览器", () => {
  // 这一块的动作全在卡片内部：标题行只报状态，不挂按钮。
  it("标题行没有动作按钮，安装与删除都在卡片内", async () => {
    mount();
    const header = await screen.findByRole("button", { name: /内置浏览器/ });
    await waitFor(() => expect(header).toHaveTextContent("已就绪"));
    expect(header).toHaveAttribute("aria-expanded", "false");
    // 收起时连安装按钮都不该有——省空间是折叠的全部意义。
    expect(screen.queryByRole("button", { name: "重新安装" })).toBeNull();

    fireEvent.click(header);
    expect(await screen.findByRole("button", { name: "重新安装" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "删除运行时" })).toBeInTheDocument();
  });

  // 安装中的「取消」贴在进度条下面：它只对这一次安装有意义，离进度越近越好找。
  it("安装中的取消按钮在卡片内部，不在标题行", async () => {
    mount({ ...STATUS, installed: false, running: true, phase: "downloading", note: "正在下载 chromium-headless-shell", total: 100, progress: 40 });
    const header = await screen.findByRole("button", { name: /内置浏览器/ });
    await waitFor(() => expect(header).toHaveTextContent("正在下载"));
    await expand("正在下载");
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();
    // 安装中不给安装/删除：点了也只会撞 ErrBusy。
    expect(screen.queryByRole("button", { name: "重新安装" })).toBeNull();
    expect(screen.queryByRole("button", { name: "删除运行时" })).toBeNull();
  });

  // 升级 ccweb 之后：当前版本目录是空的（installed=false），旧版本还在盘上。
  // 卡片里只说「需要更新」——升级提示已经合进对话页顶部的运行时横幅，
  // 这里不再重复挂一条大段说明；按钮也改成「更新」。
  it("有旧版本残留时说「需要更新」，而不是「未安装」", async () => {
    mount({ ...STATUS, installed: false, phase: "", kernels: [], stale_versions: ["1.63.0"] });
    const header = await screen.findByRole("button", { name: /内置浏览器/ });
    await waitFor(() => expect(header).toHaveTextContent("需要更新"));
    await expand("需要更新");
    expect(screen.queryByText(/已升级到 playwright/)).toBeNull();
    expect(screen.queryByText(/旧版本 1.63.0/)).toBeNull();
    // 还没装新的就不给「清理旧版本」：先装再清，否则中间那段时间完全不可用。
    expect(screen.queryByRole("button", { name: /清理旧版本/ })).toBeNull();
    expect(screen.getByRole("button", { name: "更新" })).toBeInTheDocument();
  });

  it("从来没有装过时说「未安装」", async () => {
    mount({ ...STATUS, installed: false, phase: "", kernels: [], stale_versions: [] });
    const header = await screen.findByRole("button", { name: /内置浏览器/ });
    await waitFor(() => expect(header).toHaveTextContent("未安装"));
  });

  it("缺 node 时优先说缺 node（那是装不了的原因，不是版本问题）", async () => {
    mount({ ...STATUS, installed: false, phase: "", node_path: "", kernels: [], stale_versions: ["1.63.0"] });
    const header = await screen.findByRole("button", { name: /内置浏览器/ });
    await waitFor(() => expect(header).toHaveTextContent("缺少 node"));
  });

  // 当前版本装好之后才清旧版本：这是「升级后的正常收尾」。
  it("装好之后可以清理旧版本，点完旧版本就没了", async () => {
    mount({ ...STATUS, installed: true, stale_versions: ["1.63.0"] });
    await expand("已就绪");
    const btn = await screen.findByRole("button", { name: /清理旧版本（1\.63\.0）/ });
    fireEvent.click(btn);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/browser/prune", expect.objectContaining({ method: "POST" })));
    await waitFor(() => expect(screen.queryByRole("button", { name: /清理旧版本/ })).toBeNull());
  });
});
