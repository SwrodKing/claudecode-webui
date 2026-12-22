import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../common/SystemDialogs", () => ({ askConfirm: vi.fn().mockResolvedValue(true) }));
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { askConfirm } from "../common/SystemDialogs";
import { DeploySettings } from "./DeploySettings";
import { ClaudeInstallPrompt } from "./ClaudeInstallPrompt";
import { useAppStore } from "../../store/useAppStore";
import type { ClaudeStatus } from "../../transport/types";

const loadClaudeStatus = vi.fn();
const checkClaudeUpdate = vi.fn();
const installClaude = vi.fn();
const cancelClaudeInstall = vi.fn();
const clearClaudeJob = vi.fn();
const deleteClaudeVersion = vi.fn();
const setClaudeActive = vi.fn();
const setClaudeSource = vi.fn();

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
  checkClaudeUpdate.mockReset();
  installClaude.mockReset().mockResolvedValue(true);
  cancelClaudeInstall.mockReset().mockResolvedValue(true);
  clearClaudeJob.mockReset().mockResolvedValue(true);
  deleteClaudeVersion.mockReset().mockResolvedValue(true);
  setClaudeActive.mockReset().mockResolvedValue(true);
  setClaudeSource.mockReset().mockResolvedValue(true);
  useAppStore.setState({
    claude: STATUS,
    claudeError: null,
    loadClaudeStatus,
    checkClaudeUpdate,
    installClaude,
    cancelClaudeInstall,
    clearClaudeJob,
    deleteClaudeVersion,
    setClaudeActive,
    setClaudeSource,
  });
});

describe("DeploySettings", () => {
  it("列出已安装版本并标出使用中的那个", () => {
    render(<DeploySettings />);
    // 生效版本在状态卡与清单里各出现一次（状态卡回答「现在跑的是哪个」，
    // 清单回答「这台机器上有哪些」），所以这里按出现次数断言而不是唯一匹配。
    expect(screen.getAllByText("2.1.325").length).toBeGreaterThan(0);
    expect(screen.getByText("2.1.311")).toBeTruthy();
    expect(screen.getByText("使用中")).toBeTruthy();
    // 生效版本那一行不能再给「切换到此版本」。
    const switches = screen.getAllByRole("button", { name: "切换到此版本" });
    expect(switches).toHaveLength(1);
  });

  it("切换版本调用 store", async () => {
    render(<DeploySettings />);
    fireEvent.click(screen.getByRole("button", { name: "切换到此版本" }));
    await waitFor(() => expect(setClaudeActive).toHaveBeenCalledWith("2.1.311"));
  });

  it("未安装时给出醒目提示", () => {
    useAppStore.setState({ claude: { ...STATUS, installed: [], active: "", latest: "" } });
    render(<DeploySettings />);
    expect(screen.getByText(/尚未安装任何版本/)).toBeTruthy();
  });

  it("下载源包含腾讯云与华为云镜像", () => {
    render(<DeploySettings />);
    fireEvent.click(screen.getByRole("button", { name: "下载源" }));
    expect(screen.getByRole("option", { name: /腾讯云镜像/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /华为云镜像/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /官方 npm registry/ })).toBeTruthy();
  });

  it("已安装未使用的版本可删除，生效版本没有删除按钮", async () => {
    render(<DeploySettings />);
    expect(screen.queryByRole("button", { name: "删除版本 2.1.325" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "删除版本 2.1.311" }));
    await waitFor(() => expect(deleteClaudeVersion).toHaveBeenCalledWith("2.1.311"));
  });

  // 删除会先结束正在使用该版本的会话，确认框必须把这件事说清楚。
  it("删除仍被会话使用的旧版本时提示会先结束对话", async () => {
    useAppStore.setState({
      claude: {
        ...STATUS,
        installed: [
          { version: "2.1.325", path: "/data/claude/versions/2.1.325/claude", size: 1, installed_at: "", in_use: 1 },
          { version: "2.1.311", path: "/data/claude/versions/2.1.311/claude", size: 1, installed_at: "", in_use: 2 },
        ],
      },
    });
    render(<DeploySettings />);
    expect(screen.getByText("2 个对话使用中")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "删除版本 2.1.311" }));
    await waitFor(() => expect(deleteClaudeVersion).toHaveBeenCalledWith("2.1.311"));
    const opts = vi.mocked(askConfirm).mock.calls[0][0];
    expect(opts.message).toContain("2 个对话正在使用该版本");
    expect(opts.message).toContain("先被结束");
  });

  it("删除没有会话在用的旧版本时不说会打断对话", async () => {
    render(<DeploySettings />);
    fireEvent.click(screen.getByRole("button", { name: "删除版本 2.1.311" }));
    await waitFor(() => expect(deleteClaudeVersion).toHaveBeenCalledWith("2.1.311"));
    const opts = vi.mocked(askConfirm).mock.calls[0][0];
    expect(opts.message).toContain("该版本会被移除");
    expect(opts.message).not.toContain("先被结束");
  });

  it("安装中可取消", async () => {
    useAppStore.setState({
      claude: {
        ...STATUS,
        job: {
          version: "2.1.330",
          source: "npmmirror",
          phase: "downloading",
          downloaded: 12,
          total: 100,
          started_at: "2026-11-16T10:00:00Z",
        },
      },
    });
    render(<DeploySettings />);
    fireEvent.click(screen.getByRole("button", { name: /取消安装/ }));
    await waitFor(() => expect(cancelClaudeInstall).toHaveBeenCalled());
    // 进行中不给「清除下载记录」：那条进度是取消按钮的承载体。
    expect(screen.queryByRole("button", { name: "清除下载记录" })).toBeNull();
  });

  // 「下载记录」是 job 那一行状态：装完之后它会一直挂在页面上，得能自己清掉。
  it("安装完成后可以清除下载记录", async () => {
    useAppStore.setState({
      claude: {
        ...STATUS,
        job: {
          version: "2.1.325",
          source: "npmmirror",
          phase: "done",
          downloaded: 100,
          total: 100,
          started_at: "2026-11-16T10:00:00Z",
        },
      },
    });
    render(<DeploySettings />);
    fireEvent.click(screen.getByRole("button", { name: "清除下载记录" }));
    await waitFor(() => expect(clearClaudeJob).toHaveBeenCalled());
  });

  // 「检查更新」是「安装与更新」那一块的动作，不是整页的：它查的是 registry
  // 有什么可装、可升级，页头那颗离它作用的两行隔着整份已安装清单。
  it("检查更新长在「安装与更新」里，不在页头", () => {
    render(<DeploySettings />);
    const button = screen.getByRole("button", { name: /检查更新/ });
    const section = button.closest("section")!;
    expect(within(section).getByText("安装与更新")).toBeTruthy();
    expect(within(section).getByText("下载源")).toBeTruthy();
  });

  it("展示安装进度与失败原因", () => {
    useAppStore.setState({
      claude: {
        ...STATUS,
        job: {
          version: "2.1.330",
          source: "npmmirror",
          phase: "error",
          downloaded: 12,
          total: 100,
          error: "完整性校验失败",
          started_at: "2026-11-16T10:00:00Z",
        },
      },
    });
    render(<DeploySettings />);
    expect(screen.getByText("安装失败")).toBeTruthy();
    expect(screen.getByText("完整性校验失败")).toBeTruthy();
  });

  // 已是最新版本时顶部不画状态卡：那一行的信息由清单第一行（带「使用中」）给，
  // 两处都摆一遍就是同一句话在同一屏出现两次。
  it("已是最新版本时不重复显示状态卡", () => {
    render(<DeploySettings />);
    expect(screen.queryByText(/有可用的新版本/)).toBeNull();
    expect(screen.queryByText("当前生效")).toBeNull();
  });

  it("有更新时顶部给出更新入口，并直接安装最新版", async () => {
    useAppStore.setState({
      claude: { ...STATUS, latest: "2.1.330", update_available: true },
    });
    render(<DeploySettings />);
    expect(screen.getByText(/有可用的新版本 2\.1\.330/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /更新到 2\.1\.330/ }));
    await waitFor(() => expect(installClaude).toHaveBeenCalledWith("2.1.330", "npmmirror"));
  });

  // 新版已经下载成功、只差切换时，按钮必须变成「切换到 xxx」并调切换，
  // 不能再写着「更新到 xxx」骗用户重复下载一遍。
  it("新版已安装后按钮变成切换到该版本", async () => {
    useAppStore.setState({
      claude: {
        ...STATUS,
        latest: "2.1.330",
        update_available: true,
        installed: [
          { version: "2.1.330", path: "/data/claude/versions/2.1.330/claude", size: 365842960, installed_at: "2026-11-16T10:00:00Z" },
          ...STATUS.installed,
        ],
      },
    });
    render(<DeploySettings />);
    expect(screen.queryByRole("button", { name: /更新到/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /切换到 2\.1\.330/ }));
    await waitFor(() => expect(setClaudeActive).toHaveBeenCalledWith("2.1.330"));
    expect(installClaude).not.toHaveBeenCalled();
  });

  // 「已安装」不再是颗禁用按钮：一颗淡掉的 primary 实心块看起来像「能点但暂时不
  // 让你点」，而事实是这件事已经做完了。
  it("选中已安装的版本时不摆安装按钮", () => {
    useAppStore.setState({ claude: { ...STATUS, latest: "2.1.325" } });
    render(<DeploySettings />);
    // 只看「要安装的版本」那一行：沙箱依赖那一段也有个「安装」按钮（缺 bwrap 时），
    // 按全页匹配会把它算进来。
    const row = screen.getByText("要安装的版本").closest("div")!.parentElement!;
    const controls = row.nextElementSibling!;
    expect(within(controls as HTMLElement).queryByRole("button", { name: /^安装$/ })).toBeNull();
    expect(within(controls as HTMLElement).getByText("已安装")).toBeTruthy();
  });

  // 生效版本那一行没有任何操作控件：它不能删、也不需要「切换」到自己。
  it("生效版本行没有按钮", () => {
    render(<DeploySettings />);
    const row = screen.getByText("2.1.311").closest("li")!;
    expect(within(row).getByRole("button", { name: "切换到此版本" })).toBeTruthy();
    const activeRow = screen.getByText("使用中").closest("li")!;
    expect(within(activeRow).queryByRole("button")).toBeNull();
  });
});

describe("ClaudeInstallPrompt", () => {
  it("「去安装」把人送到部署页", () => {
    const onGoDeploy = vi.fn();
    const onClose = vi.fn();
    render(<ClaudeInstallPrompt open onClose={onClose} onGoDeploy={onGoDeploy} />);
    fireEvent.click(screen.getByRole("button", { name: "去安装" }));
    expect(onGoDeploy).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("关闭时不跳转", () => {
    const onGoDeploy = vi.fn();
    const onClose = vi.fn();
    render(<ClaudeInstallPrompt open onClose={onClose} onGoDeploy={onGoDeploy} />);
    fireEvent.click(screen.getByRole("button", { name: "稍后" }));
    expect(onClose).toHaveBeenCalled();
    expect(onGoDeploy).not.toHaveBeenCalled();
  });
});
