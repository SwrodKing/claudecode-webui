import { beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AboutSettings } from "./SettingsDrawer";
import { useAppStore } from "../../store/useAppStore";

describe("AboutSettings", () => {
  beforeEach(() => {
    useAppStore.setState({ info: { version: "1.2.3" } as never });
  });

  it("一句话介绍特性并显示版本", () => {
    render(<AboutSettings />);
    expect(screen.getByText("Claude Code WebUI")).toBeInTheDocument();
    expect(screen.getByText("v1.2.3")).toBeInTheDocument();
    // 特性说明收在页头那一句里（合并后正文不再重复一遍）。
    expect(screen.getByText(/消息、思考、工具卡片、diff 与审批全部结构化渲染/)).toBeInTheDocument();
    expect(screen.queryByText(/不做终端模拟/)).toBeNull();
    // 运行形态那句已经删掉，关于页只讲特性。
    expect(screen.queryByText(/unix socket/)).toBeNull();
  });

  it("致谢 DeepSeek / DeepSeekRuntime / dsh-better-sidebar / dsh-free-search", () => {
    render(<AboutSettings />);
    expect(screen.getByText("DeepSeek Harness")).toBeInTheDocument();
    expect(screen.getByText("dsh-better-sidebar")).toBeInTheDocument();
    // 免费搜索与直连抓取的引擎规则、SSRF 判据都是照它写的；MIT 声明见
    // THIRD_PARTY_NOTICES.md。
    expect(screen.getByText("dsh-free-search")).toBeInTheDocument();
  });

  it("GitHub 图标在标题右侧，指向仓库、新窗口打开且带 noreferrer", () => {
    render(<AboutSettings />);
    const link = screen.getByRole("link", { name: "GitHub 仓库" });
    expect(link).toHaveAttribute("href", "https://github.com/shuangji66/claudecode-webui");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noreferrer");
    // 图标按钮里没有文字，只有 svg
    expect(link.textContent).toBe("");
    expect(link.querySelector("svg")).not.toBeNull();
  });
});
