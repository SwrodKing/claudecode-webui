import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BrowserSettings } from "./BrowserSettings";
import { useBrowserStore } from "../../store/useBrowserStore";
import type { BrowserStatus } from "../../transport/types";

/**
 * 「内置浏览器」现在只报真实状态 + 内核安装/移除。
 *
 * 旧测试断言的是「playwright 包 / node 运行时 / 安装进度 / 清理旧版本」——那些
 * 都随「驱动改由二进制自带」下线了（见 BrowserSettings.tsx 头注）。测试跟着旧页面
 * 走，会长期报假红，也会让人误以为功能还在。整份按现在的渲染重写。
 *
 * 判据：标题行只报状态、动作在展开后；驱动写明「内置，无需 node」。
 */
const STATUS: BrowserStatus = {
  root: "/data/browser",
  playwright: "",
  installed: true,
  node_path: "",
  node_version: "",
  kernels: [],
  phase: "done",
  progress: 0,
  total: 0,
  note: "",
  error: "",
  source: "",
  stale_versions: [],
  running: false,
  testing: false,
  engine: "chrome-headless-shell (CDP)",
  runner: "mcp-browser (built-in)",
  needs_node: false,
  version: "159.0.8154.6",
  mcp_server: { name: "ccweb-browser", command: "ccweb", args: ["mcp-browser"], tools: ["browser_open", "browser_text"] },
};

beforeEach(() => {
  useBrowserStore.setState({
    status: STATUS as BrowserStatus,
    error: null,
    busy: false,
    load: vi.fn().mockResolvedValue(undefined),
    install: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  });
});

describe("BrowserSettings 内置浏览器", () => {
  it("标题行只报状态，不挂动作按钮", async () => {
    render(<BrowserSettings />);
    const header = screen.getByRole("button", { name: /内置浏览器/ });
    expect(header).toHaveTextContent("已就绪");
    // 标题行是全宽折叠开关，里面不该再嵌按钮
    expect(within(header).queryAllByRole("button")).toHaveLength(0);
  });

  it("展开后写明驱动内置、不依赖 node", async () => {
    render(<BrowserSettings />);
    expect(screen.getByText(/内置，无需 node/)).toBeInTheDocument();
    expect(screen.getByText("mcp-browser (built-in)")).toBeInTheDocument();
  });

  it("未安装内核时标题报未安装", () => {
    useBrowserStore.setState({ ...useBrowserStore.getState(), status: { ...STATUS, installed: false } });
    render(<BrowserSettings />);
    expect(screen.getByRole("button", { name: /内置浏览器/ })).toHaveTextContent("未安装");
  });

  it("未安装时按钮写「安装内核」，点了调用 install", async () => {
    const install = vi.fn().mockResolvedValue(undefined);
    useBrowserStore.setState({ ...useBrowserStore.getState(), status: { ...STATUS, installed: false }, install });
    render(<BrowserSettings />);
    fireEvent.click(screen.getByRole("button", { name: /安装内核/ }));
    await waitFor(() => expect(install).toHaveBeenCalled());
  });

  it("已安装时给「重新安装」与删除入口", () => {
    render(<BrowserSettings />);
    expect(screen.getByRole("button", { name: /重新安装/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /删除内核/ })).toBeInTheDocument();
  });

  it("工具面列出 MCP 工具名", () => {
    render(<BrowserSettings />);
    expect(screen.getByText("browser_open")).toBeInTheDocument();
    expect(screen.getByText(/2 个/)).toBeInTheDocument();
  });
});
