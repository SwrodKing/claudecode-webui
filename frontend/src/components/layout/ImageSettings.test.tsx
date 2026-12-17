import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ImageSettings } from "./ImageSettings";
import { useAppStore } from "../../store/useAppStore";
import { useMcpStore } from "../../store/useMcpStore";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", () => ({
  apiFetch: (path: string, init?: unknown) => apiFetch(path, init),
}));

const SETTINGS = {
  providers: [
    {
      id: "gw",
      name: "网关 A",
      base_url: "https://gw.example",
      api_key_set: true,
      api_key_masked: "****",
      models_path: "",
      models: ["raccoon-image", "chat"],
      model_meta: { "raccoon-image": { name: "浣熊生图" } },
    },
  ],
  selected: { provider: "gw", model: "chat" },
  image_gen: { provider: "", model: "" },
};

const saveSettings = vi.fn(async () => true);

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({ user: [], project: [], project_root: "", user_path: "", project_path: "" });
  saveSettings.mockClear();
  useAppStore.setState({
    settings: SETTINGS as never,
    settingsSaving: false,
    saveSettings: saveSettings as never,
  });
  useMcpStore.setState({
    cwd: "",
    data: { user: [], project: [], project_root: "", user_path: "", project_path: "" },
    probes: {},
    error: null,
    busy: false,
    probing: null,
  });
});

describe("ImageSettings 内置生图", () => {
  it("默认折叠且默认停用：不选模型时摘要写「默认停用」", () => {
    render(<ImageSettings />);
    const header = screen.getByRole("button", { name: /内置生图/ });
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header).toHaveTextContent("默认停用");
    expect(screen.queryByRole("button", { name: "生图模型" })).toBeNull();
  });

  it("展开后只有一个精简说明与模型下拉，选项只来自已添加的模型", async () => {
    render(<ImageSettings />);
    fireEvent.click(screen.getByRole("button", { name: /内置生图/ }));
    expect(screen.getByText(/保存到当前工作区/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "生图模型" }));
    expect(screen.getByRole("option", { name: /不选择（默认停用）/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "网关 A · 浣熊生图" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "网关 A · chat" })).toBeInTheDocument();
  });

  it("选中模型即保存并启用；摘要只显示「已就绪」", async () => {
    render(<ImageSettings />);
    fireEvent.click(screen.getByRole("button", { name: /内置生图/ }));
    fireEvent.click(screen.getByRole("button", { name: "生图模型" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("option", { name: "网关 A · 浣熊生图" }));
    });

    await waitFor(() =>
      expect(saveSettings).toHaveBeenCalledWith({ image_gen: { provider: "gw", model: "raccoon-image" } }),
    );

    await act(async () => {
      useAppStore.setState({
        settings: { ...SETTINGS, image_gen: { provider: "gw", model: "raccoon-image" } } as never,
      });
    });
    expect(screen.getByRole("button", { name: /内置生图/ })).toHaveTextContent("已就绪");
    expect(screen.getByRole("button", { name: /内置生图/ })).not.toHaveTextContent("浣熊生图");
  });

  it("在 MCP 列表手动停用后摘要显示已停用", () => {
    useAppStore.setState({
      settings: { ...SETTINGS, image_gen: { provider: "gw", model: "raccoon-image" } } as never,
    });
    useMcpStore.setState({
      data: {
        user: [{ name: "ccweb-image", scope: "user", type: "stdio", disabled: true, builtin: true, config_path: "" }],
        project: [],
        project_root: "",
        user_path: "",
        project_path: "",
      },
    });
    render(<ImageSettings />);
    expect(screen.getByRole("button", { name: /内置生图/ })).toHaveTextContent("已停用");
  });

  it("选回「不选择」会清空生图模型（服务随之停用）", async () => {
    useAppStore.setState({
      settings: { ...SETTINGS, image_gen: { provider: "gw", model: "raccoon-image" } } as never,
    });
    render(<ImageSettings />);
    fireEvent.click(screen.getByRole("button", { name: /内置生图/ }));
    fireEvent.click(screen.getByRole("button", { name: "生图模型" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("option", { name: /不选择/ }));
    });
    await waitFor(() =>
      expect(saveSettings).toHaveBeenCalledWith({ image_gen: { provider: "", model: "" } }),
    );
  });

  it("没有已添加模型时给出去「模型」页添加的提示，不渲染下拉", () => {
    useAppStore.setState({
      settings: { ...SETTINGS, providers: [] } as never,
    });
    render(<ImageSettings />);
    fireEvent.click(screen.getByRole("button", { name: /内置生图/ }));
    expect(screen.getByText(/先到「模型」页添加提供商与模型/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生图模型" })).toBeNull();
  });
});
