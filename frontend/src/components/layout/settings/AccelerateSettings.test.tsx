import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { AccelerateSettings } from "./AccelerateSettings";
import { SystemDialogs } from "../../common/SystemDialogs";
import { useAppStore } from "../../../store/useAppStore";

// 「设置 → 加速」两项都是 claude 子进程的**启动环境变量**（HTTP 代理与
// npm_config_registry），所以保存走同一条「确认 → 重开全部会话」的路。
describe("设置 → 加速", () => {
  const applyProxy = vi.fn(async () => ({ ok: true }));

  beforeEach(() => {
    localStorage.clear();
    applyProxy.mockClear();
    useAppStore.setState({
      settings: { proxy_url: "", npm_mirror: "https://registry.npmmirror.com" } as never,
      sessions: [],
      settingsSaving: false,
      applyProxy: applyProxy as never,
    });
  });

  it("默认显示阿里云镜像", () => {
    render(<AccelerateSettings />);
    expect(screen.getByRole("button", { name: "镜像源" })).toHaveTextContent("阿里云镜像");
  });

  // 页签改名了，页面标题也得跟着改（否则点进「加速」看到的是「代理」）。
  it("页面标题是「加速」，两块设置都在", () => {
    render(<AccelerateSettings />);
    expect(screen.getByRole("heading", { name: "加速" })).toBeInTheDocument();
    expect(screen.getByText("网络代理")).toBeInTheDocument();
    expect(screen.getByText("npm 镜像源")).toBeInTheDocument();
  });

  // 没有存活会话时不问：没有进程要重开，弹出来只是问了个不用问的问题。
  it("没有存活会话时直接保存代理与镜像", async () => {
    render(<AccelerateSettings />);
    const input = screen.getByRole("textbox", { name: "代理地址" });
    await act(async () => {
      input.focus();
    });
    await act(async () => {
      // 先换镜像源，再填代理，最后一次性保存。
      screen.getByRole("button", { name: "镜像源" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "腾讯云镜像" }).click();
    });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "http://127.0.0.1:7890");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      screen.getByRole("button", { name: "保存并重启 Claude" }).click();
    });
    expect(applyProxy).toHaveBeenCalledWith("http://127.0.0.1:7890", "https://mirrors.cloud.tencent.com/npm");
    expect(screen.queryByText("保存加速设置")).toBeNull();
  });

  // 有存活会话时先确认（与命令沙箱同一条口径），取消就什么都不发。
  it("有存活会话时先确认，取消则不发请求", async () => {
    useAppStore.setState({ sessions: [{ id: "a" }] as never });
    render(
      <>
        <SystemDialogs />
        <AccelerateSettings />
      </>,
    );
    await act(async () => {
      screen.getByRole("button", { name: "镜像源" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "华为云镜像" }).click();
    });
    await act(async () => {
      screen.getByRole("button", { name: "保存并重启 Claude" }).click();
    });
    expect(await screen.findByText("保存加速设置")).toBeInTheDocument();
    await act(async () => {
      screen.getByText("取消").click();
    });
    expect(applyProxy).not.toHaveBeenCalled();
  });

  it("确认后带上镜像源保存并重开", async () => {
    useAppStore.setState({ sessions: [{ id: "a" }] as never });
    render(
      <>
        <SystemDialogs />
        <AccelerateSettings />
      </>,
    );
    await act(async () => {
      screen.getByRole("button", { name: "镜像源" }).click();
    });
    await act(async () => {
      screen.getByRole("option", { name: "不指定（跟随 npm 配置）" }).click();
    });
    await act(async () => {
      screen.getByRole("button", { name: "保存并重启 Claude" }).click();
    });
    await act(async () => {
      screen.getByText("继续").click();
    });
    // 空串是「不注入」这个合法取值，必须原样提交（不能被缺省成默认镜像）。
    expect(applyProxy).toHaveBeenCalledWith("", "");
  });

  // 没有改动时按钮不可点：这一页保存的代价是重开所有会话，白点一次就白断一轮。
  it("没有改动时保存按钮禁用", () => {
    render(<AccelerateSettings />);
    expect(screen.getByRole("button", { name: "保存并重启 Claude" })).toBeDisabled();
  });

  // 私有 registry 手改进来的值时，下拉要能显示它，而不是空白。
  it("自定义镜像源在下拉里原样显示", () => {
    useAppStore.setState({ settings: { proxy_url: "", npm_mirror: "https://npm.example.com/internal" } as never });
    render(<AccelerateSettings />);
    expect(screen.getByRole("button", { name: "镜像源" })).toHaveTextContent("https://npm.example.com/internal");
  });
});
