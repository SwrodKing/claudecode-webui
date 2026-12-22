// 「运行时」页的几处关键呈现。守的是「说错了比不说更糟」那几条。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { RuntimesSettings } from "./RuntimesSettings";
import { useRuntimesStore } from "../../store/useRuntimesStore";
import type { RuntimesStatus, RuntimeJobStatus } from "../../transport/types";

const idle = (): RuntimeJobStatus => ({ phase: "done", note: "", error: "", running: false });

function status(patch: Partial<RuntimesStatus> = {}): RuntimesStatus {
  return {
    root: "/data/runtime",
    supported: true,
    node: {
      version: "26.15.1",
      installed: true,
      path: "/data/runtime/node/26.15.1/bin/node",
      npm_path: "/data/runtime/node/26.15.1/bin/npm",
      version_actual: "v26.15.1",
      size_bytes: 232 << 20,
      outdated_version: "",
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
      outdated_version: "",
    },
    install: { node: idle(), python: idle(), libs: idle() },
    running: false,
    needed: false,
    ...patch,
  };
}

beforeEach(() => {
  useRuntimesStore.setState({
    status: null,
    error: null,
    busy: false,
    load: vi.fn(),
    install: vi.fn(),
    cancel: vi.fn(),
    remove: vi.fn(),
  });
});

describe("RuntimesSettings", () => {
  it("三个运行时就绪时显示已安装，每行各有一个「重新安装」", () => {
    useRuntimesStore.setState({ status: status() });
    render(<RuntimesSettings />);
    expect(screen.getAllByText("已安装").length).toBe(3);
    // 三项各自一个按钮：页级不再有「安装运行时」这种「装哪个说不清」的入口。
    expect(screen.getAllByText("重新安装").length).toBe(3);
    expect(screen.queryByText("安装运行时")).toBeNull();
  });

  // 只装了 node、Python 库没装：生成文档不能用，这三行必须分开说话。
  it("Python 库缺失时单独标出来，且只有那一行的按钮是「安装」", () => {
    const s = status();
    s.python = { ...s.python, venv_installed: false };
    s.install = { node: idle(), python: idle(), libs: { phase: "", note: "", error: "", running: false } };
    useRuntimesStore.setState({ status: s });
    render(<RuntimesSettings />);
    expect(screen.getByText(/模型生成文档需要它/)).toBeTruthy();
    expect(screen.getAllByText("重新安装").length).toBe(2);
    expect(screen.getByText("安装").closest("button")).toBeTruthy();
    // 没全就绪时不给「删除运行时」，也不留一个空的「安装与更新」区块。
    expect(screen.queryByText("删除运行时")).toBeNull();
    expect(screen.queryByText("安装与更新")).toBeNull();
  });

  // **要点**：库装失败不能把已经装好的 node 也说成「未安装」，错误也只挂在库那一行。
  it("某一项失败时其余各项仍是已安装，错误只出现在自己那一行", () => {
    const s = status();
    s.python = { ...s.python, venv_installed: false };
    s.install = {
      node: idle(),
      python: idle(),
      libs: { phase: "error", note: "", error: "runtimebin: 安装 Python 库失败: 连不上镜像", running: false },
    };
    useRuntimesStore.setState({ status: s });
    render(<RuntimesSettings />);
    // node 与 python 两行仍「已安装」。
    expect(screen.getAllByText("已安装").length).toBe(2);
    expect(screen.getByText(/连不上镜像/)).toBeTruthy();
  });

  // 平台不支持时不让点安装（点了必然失败）。
  it("本平台不支持时禁用每一行的安装按钮", () => {
    useRuntimesStore.setState({ status: status({ supported: false }) });
    render(<RuntimesSettings />);
    expect(screen.getByText(/当前平台没有预编译的运行时/)).toBeTruthy();
    for (const btn of screen.getAllByText("重新安装")) {
      expect(btn.closest("button")?.hasAttribute("disabled")).toBe(true);
    }
  });

  it("某一项安装中只把那一行换成取消，其余行仍可操作", () => {
    useRuntimesStore.setState({
      status: status({
        running: true,
        install: {
          node: { phase: "downloading", note: "正在下载 Node.js 26.15.1", error: "", running: true },
          python: idle(),
          libs: idle(),
        },
      }),
    });
    render(<RuntimesSettings />);
    expect(screen.getByText("取消")).toBeTruthy();
    expect(screen.getByText(/正在下载 Node.js/)).toBeTruthy();
    // 另外两行还是「重新安装」——三项互不影响。
    expect(screen.getAllByText("重新安装").length).toBe(2);
  });

  // 装到哪个绝对路径是部署细节：界面上没人用得上，长路径在手机上还会折成两行。
  it("不显示运行时的绝对路径", () => {
    useRuntimesStore.setState({ status: status() });
    const { container } = render(<RuntimesSettings />);
    expect(container.textContent).not.toContain("/data/runtime");
  });

  // node 实测版本与钉的不一致时要露出来：那是「界面写着 26.15、实际跑别的」。
  it("node 实测版本不符时显示实情", () => {
    const s = status();
    s.node = { ...s.node, version_actual: "v20.11.0" };
    useRuntimesStore.setState({ status: s });
    render(<RuntimesSettings />);
    expect(screen.getByText(/实测 v20\.11\.0/)).toBeTruthy();
  });

  // 升级 ccweb 改了钉死的 node 版本之后，旧托管版本还在：要说「需要更新」，
  // 不能说「未安装」（用户明明装过）。按钮跟着改成「更新」。
  it("只剩旧版本时说需要更新并带出旧版本号", () => {
    const s = status();
    s.node = { ...s.node, installed: false, version_actual: "", outdated_version: "26.15.0" };
    s.needed = true;
    useRuntimesStore.setState({ status: s });
    render(<RuntimesSettings />);
    expect(screen.getByText("需要更新")).toBeTruthy();
    expect(screen.getByText(/旧版本 26\.15\.0/)).toBeTruthy();
    expect(screen.getByText("更新").closest("button")).toBeTruthy();
    // 另外两项仍是已安装 / 重新安装，不被 node 的更新状态带偏。
    expect(screen.getAllByText("已安装").length).toBe(2);
  });

  // 库装在解释器的 venv 里：没装解释器就点「安装库」必然失败，得先说清楚。
  it("Python 解释器没装时提示先装解释器", () => {
    const s = status();
    s.python = { ...s.python, installed: false, venv_installed: false };
    useRuntimesStore.setState({ status: s });
    render(<RuntimesSettings />);
    expect(screen.getByText(/先装 Python 解释器/)).toBeTruthy();
  });
});
