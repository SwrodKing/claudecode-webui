import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DeploySettings } from "./DeploySettings";
import { useAppStore } from "../../store/useAppStore";
import type { ClaudeStatus } from "../../transport/types";

/**
 * 「设置 → 部署」在本版本里只回答两件事：**现在用的是哪个版本、沙箱依赖在不在**。
 *
 * 旧测试还写着「下载源、安装进度、切换版本、删除旧版本、检查更新」——那些能力
 * 已随「二进制由宿主提供」一起下线（见 DeploySettings.tsx 头注）。测试留着旧断言，
 * 会让人以为功能还在。所以整份重写，断言的是**现在这一版真的会渲染什么**。
 *
 * 判据只认用户能看到的事实：版本号徽章、来源说明、沙箱状态。
 */
const loadClaudeStatus = vi.fn();
const loadSandboxStatus = vi.fn();
const installSandbox = vi.fn();

const STATUS: ClaudeStatus = {
  platform: "linux-x64",
  dir: "/data/claude/versions",
  installed: [
    { version: "2.1.325", path: "/data/claude/versions/2.1.325/claude", size: 365842960, installed_at: "2026-11-16T10:00:00Z" },
    { version: "2.1.311", path: "/data/claude/versions/2.1.311/claude", size: 293776752, installed_at: "2026-11-10T10:00:00Z" },
  ],
  active: "2.1.325",
  source: "npmmirror",
  latest: "2.1.325",
  update_available: false,
  job: null,
};

beforeEach(() => {
  loadClaudeStatus.mockReset().mockResolvedValue(undefined);
  loadSandboxStatus.mockReset().mockResolvedValue(undefined);
  installSandbox.mockReset().mockResolvedValue(true);
  useAppStore.setState({
    claude: STATUS,
    claudeError: null,
    sandbox: { available: false, path: "", version: "", managed: false, dir: "", note: "" },
    loadClaudeStatus,
    loadSandboxStatus,
    installSandbox,
  });
});

describe("DeploySettings（只读版）", () => {
  it("显示当前生效版本", () => {
    render(<DeploySettings />);
    expect(screen.getByText("2.1.325")).toBeInTheDocument();
  });

  it("说明二进制由宿主提供，不再提供下载与切换", () => {
    render(<DeploySettings />);
    expect(screen.getByText(/不下载、不更新、不切换版本/)).toBeInTheDocument();
    // 旧页面的动作入口都不该再出现（按「按钮」判，不按文案——说明文字里
    // 本来就有「不下载、不更新」这几个字，用文案匹配会误命中）
    for (const name of [/检查更新/, /下载源/, /切换/, /删除/]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("检测不到版本时给出醒目提示而不是空白", () => {
    useAppStore.setState({ claude: { ...STATUS, installed: [], active: "" } });
    render(<DeploySettings />);
    expect(screen.getByText("未检测到")).toBeInTheDocument();
  });

  it("挂载时读取版本与沙箱状态", async () => {
    render(<DeploySettings />);
    await waitFor(() => {
      expect(loadClaudeStatus).toHaveBeenCalled();
      expect(loadSandboxStatus).toHaveBeenCalled();
    });
  });

  it("沙箱已就绪时显示版本号", () => {
    useAppStore.setState({ sandbox: { available: true, path: "/usr/bin/bwrap", version: "bubblewrap 0.8.0", managed: false, dir: "", note: "" } });
    render(<DeploySettings />);
    // 版本号与「来自系统 / 由本应用托管」在同一行渲染，按子串匹配
    expect(screen.getByText(/bubblewrap 0\.8\.0/)).toBeInTheDocument();
  });

  it("沙箱缺失时给安装入口，点了会调用安装", async () => {
    render(<DeploySettings />);
    const btn = screen.getByRole("button", { name: /安装|安装沙箱/ });
    fireEvent.click(btn);
    await waitFor(() => expect(installSandbox).toHaveBeenCalled());
  });
});
