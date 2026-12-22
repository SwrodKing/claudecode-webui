// 「内置 Office」卡的几个关键呈现。守的是几条「说错了比不说更糟」的判定。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { OfficeSettings } from "./OfficeSettings";
import { useOfficeStore } from "../../store/useOfficeStore";
import { useRuntimesStore } from "../../store/useRuntimesStore";
import type { OfficeStatus } from "../../transport/types";

function status(patch: Partial<OfficeStatus> = {}): OfficeStatus {
  return {
    root: "/data/office",
    kit_version: "0.2.5",
    engine_version: "0.2.4",
    engine_package: "@deepseek-ai/libreoffice-kit-linux-x64-glibc",
    installed: false,
    node_path: "/usr/bin/node",
    node_version: "v24.0.0",
    npm_path: "/usr/bin/npm",
    backend: "",
    phase: "",
    note: "",
    error: "",
    stale_versions: [],
    running: false,
    size_bytes: 0,
    python: {
      installed: true,
      version: "1",
      python: "/data/office/python/1/bin/python3",
      base_python: "/usr/bin/python3",
      packages: { "python-docx": "1.2.0", openpyxl: "3.1.5", "python-pptx": "1.0.2" },
      size_bytes: 70 << 20,
    },
    // 字体默认已装：老用例不该因为新增的「字体未装」提示而失败。
    fonts: { version: "20240730+repack1-1", installed: true, running: false, size_bytes: 83 << 20 },
    ...patch,
  };
}

beforeEach(() => {
  useOfficeStore.setState({ status: null, error: null, busy: false, load: vi.fn() });
  // Python 库现在归「运行时」页管：Office 卡读它的状态来判断「能不能生成」。
  useRuntimesStore.setState({
    status: {
      root: "/data/runtime",
      supported: true,
      node: { version: "26.15.1", installed: true, path: "", npm_path: "", version_actual: "v26.15.1", size_bytes: 0, outdated_version: "" },
      python: {
        uv_version: "0.13.13",
        py_version: "3.14.10",
        uv_path: "",
        installed: true,
        path: "",
        venv: "/data/runtime/python/office-venv/bin/python3",
        venv_installed: true,
        size_bytes: 0,
        outdated_version: "",
      },
      install: {
        node: { phase: "done", note: "", error: "", running: false },
        python: { phase: "done", note: "", error: "", running: false },
        libs: { phase: "done", note: "", error: "", running: false },
      },
      running: false,
      needed: false,
    },
    error: null,
    busy: false,
    load: vi.fn(),
  });
});

/**
 * 这一块默认折叠成一行（与浏览器、搜索那几块同一形态），按钮要展开才进 DOM。
 * 不展开就直接查按钮，得到的是「找不到元素」这种与真实问题无关的失败。
 */
function mount(patch: Partial<OfficeStatus> = {}) {
  useOfficeStore.setState({ status: status(patch) });
  render(<OfficeSettings />);
  fireEvent.click(screen.getByRole("button", { name: /内置 Office/ }));
}

describe("OfficeSettings", () => {
  it("没装时摘要说未安装，并给出「下载并启用」", () => {
    mount();
    expect(screen.getAllByText(/未安装/).length).toBeGreaterThan(0);
    expect(screen.getByText("下载并启用")).toBeTruthy();
  });

  // 「这平台没有引擎」与「没装」是两件事：前者点下载必然失败，必须单独说。
  it("本平台没有引擎时不让人去下载", () => {
    mount({ engine_package: "" });
    expect(screen.getByText(/当前平台没有预编译的 LibreOffice 引擎/)).toBeTruthy();
    expect(screen.getByText(/本平台不支持/)).toBeTruthy();
    const btn = screen.getByText("下载并启用").closest("button");
    expect(btn?.hasAttribute("disabled")).toBe(true);
  });

  // 文件都在但引擎起不来，是这台机器上最可能的失败（缺系统库）。
  // 这时说「已就绪」就是撒谎，界面必须红着说清楚。
  it("引擎起不来时摘要说引擎起不来", () => {
    mount({ installed: true, backend: "unavailable", size_bytes: 260 << 20 });
    expect(screen.getAllByText(/引擎起不来/).length).toBeGreaterThan(0);
    // 「检测引擎」那颗按钮已删（自检在安装之后与启动时自动跑），
    // 所以这里只断言状态说清了，不再断言有那颗按钮。
    expect(screen.queryByText("检测引擎")).toBeNull();
  });

  // 还没测过时不能显示「可用」：那是把「没测」当成「没问题」。
  it("还没检测时如实说还没检测", () => {
    mount({ installed: true, backend: "" });
    expect(screen.getByText("还没检测")).toBeTruthy();
    expect(screen.getByText("已就绪")).toBeTruthy();
  });

  it("缺 node 时说明缺什么，而不是只显示未安装", () => {
    mount({ node_path: "" });
    expect(screen.getByText(/找不到 node/)).toBeTruthy();
    expect(screen.getByText(/缺少 node/)).toBeTruthy();
  });

  it("缺 npm 时单独说缺 npm（引擎只能经 npm 装）", () => {
    mount({ npm_path: "" });
    expect(screen.getByText(/找不到 npm/)).toBeTruthy();
    expect(screen.getByText(/缺少 npm/)).toBeTruthy();
  });

  // 升级 ccweb 之后旧版本还在、新版本没装：卡片只说「需要更新」并把按钮改成
  // 「更新并启用」——升级提示已合进对话页顶部的运行时横幅，不再在这里重复挂一条。
  it("只剩旧版本时说需要更新并改按钮", () => {
    mount({ installed: false, stale_versions: ["0.2.0"] });
    expect(screen.getByText("需要更新")).toBeTruthy();
    expect(screen.queryByText(/已升级到引擎/)).toBeNull();
    expect(screen.getByText("更新并启用")).toBeTruthy();
  });

  // 升级 ccweb 之后旧版本目录还占着磁盘：界面必须说清「先装新的再清旧的」，
  // 否则用户会以为点「下载」能把旧的替换掉。
  it("有旧版本时给出重装与清理两条路", () => {
    mount({ installed: true, backend: "native", stale_versions: ["0.2.0"], size_bytes: 260 << 20 });
    // 旧版本号会在提示条与清理按钮里各出现一次，所以用 getAllByText。
    expect(screen.getAllByText(/0\.2\.0/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /清理旧版本（0\.2\.0）/ })).toBeTruthy();
  });

  // 引擎装好但字体没装：中文文档会整页豆腐块，而引擎状态仍是「已就绪」。
  // 这一栏必须单独说出来，否则用户只会觉得「这功能渲染不对」。
  it("引擎已装但字体没装时给出提示与补救办法", () => {
    mount({
      installed: true,
      backend: "native",
      fonts: { version: "20240730+repack1-1", installed: false, running: false, size_bytes: 0 },
    });
    expect(screen.getByText(/未安装/)).toBeTruthy();
    // 两处都会说「方块」：字体那一行的说明，以及下方那条带补救办法的黄条。
    expect(screen.getAllByText(/方块/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/重新点「下载并启用」/)).toBeTruthy();
  });

  // Python 库这一行只说状态与版本，不写 venv 的绝对路径（部署细节，手机上还会折行）。
  it("Python 库就绪时不显示 venv 路径", () => {
    mount({ installed: true, backend: "native" });
    expect(screen.getByText("可用")).toBeTruthy();
    expect(screen.queryByText(/office-venv/)).toBeNull();
    expect(screen.getByText(/Python 3\.14\.10/)).toBeTruthy();
  });

  // 字体装好了就该说已安装，且不再挂那条黄色提示。
  it("字体装好时显示版本与占用", () => {
    mount({ installed: true, backend: "native" });
    expect(screen.getByText(/Noto Serif \/ Sans CJK SC/)).toBeTruthy();
    expect(screen.getByText(/20240730\+repack1-1/)).toBeTruthy();
    expect(screen.queryByText(/方块/)).toBeNull();
  });

  it("安装中显示取消按钮，而不是再给一个下载按钮", () => {
    mount({ running: true, phase: "downloading", note: "正在下载 Office 引擎 0.2.4" });
    expect(screen.getByText("取消")).toBeTruthy();
    expect(screen.queryByText("下载并启用")).toBeNull();
    expect(screen.getByText(/正在下载 Office 引擎/)).toBeTruthy();
  });
});
