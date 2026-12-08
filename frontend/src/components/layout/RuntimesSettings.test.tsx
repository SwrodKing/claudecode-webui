// 「运行时」页的几处关键呈现。守的是「说错了比不说更糟」那几条。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { RuntimesSettings } from "./RuntimesSettings";
import { useRuntimesStore } from "../../store/useRuntimesStore";
import type { RuntimesStatus } from "../../transport/types";

function status(patch: Partial<RuntimesStatus> = {}): RuntimesStatus {
  return {
    root: "/data/runtime",
    supported: true,
    node: {
      version: "26.14.0",
      installed: true,
      path: "/data/runtime/node/26.14.0/bin/node",
      npm_path: "/data/runtime/node/26.14.0/bin/npm",
      version_actual: "v26.14.0",
      size_bytes: 232 << 20,
    },
    python: {
      uv_version: "0.13.13",
      py_version: "3.14.10",
      uv_path: "/data/runtime/python/uv/0.13.13/uv",
      installed: true,
      path: "/data/runtime/python/cpython-3.14.10-linux-x86_64-gnu/bin/python3",
      venv: "/data/runtime/python/office-venv/bin/python3",
      venv_installed: true,
      size_bytes: 400 << 20,
    },
    phase: "done",
    note: "",
    error: "",
    running: false,
    needed: false,
    ...patch,
  };
}

beforeEach(() => {
  useRuntimesStore.setState({ status: null, error: null, busy: false, load: vi.fn() });
});

describe("RuntimesSettings", () => {
  it("三个运行时就绪时显示已安装，并给出「重新安装」", () => {
    useRuntimesStore.setState({ status: status() });
    render(<RuntimesSettings />);
    expect(screen.getAllByText("已安装").length).toBe(3);
    expect(screen.getByText("重新安装")).toBeTruthy();
  });

  // 只装了 node、Python 库没装：生成文档不能用，这三行必须分开说话。
  it("Python 库缺失时单独标出来", () => {
    const s = status();
    s.python = { ...s.python, venv_installed: false };
    useRuntimesStore.setState({ status: s });
    render(<RuntimesSettings />);
    expect(screen.getByText(/模型生成文档需要它/)).toBeTruthy();
    expect(screen.getByText("安装运行时")).toBeTruthy();
  });

  // 平台不支持时不让点安装（点了必然失败）。
  it("本平台不支持时禁用安装", () => {
    useRuntimesStore.setState({ status: status({ supported: false }) });
    render(<RuntimesSettings />);
    expect(screen.getByText(/当前平台没有预编译的运行时/)).toBeTruthy();
    const btn = screen.getByText("重新安装").closest("button");
    expect(btn?.hasAttribute("disabled")).toBe(true);
  });

  it("安装中显示取消按钮与进度文案", () => {
    useRuntimesStore.setState({ status: status({ running: true, phase: "downloading", note: "正在下载 Node.js 26.14.0" }) });
    render(<RuntimesSettings />);
    expect(screen.getByText("取消")).toBeTruthy();
    expect(screen.getByText(/正在下载 Node.js/)).toBeTruthy();
    expect(screen.queryByText("重新安装")).toBeNull();
  });

  // node 实测版本与钉的不一致时要露出来：那是「界面写着 26.14、实际跑别的」。
  it("node 实测版本不符时显示实情", () => {
    const s = status();
    s.node = { ...s.node, version_actual: "v20.11.0" };
    useRuntimesStore.setState({ status: s });
    render(<RuntimesSettings />);
    expect(screen.getByText(/实测 v20\.11\.0/)).toBeTruthy();
  });
});
