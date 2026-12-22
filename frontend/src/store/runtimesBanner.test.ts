// 运行时横幅（对话页顶部那条）与设置页状态必须同步。
//
// 守的是：**装完之后横幅立刻消失**。以前 `runtimesMissing` 只在 bootstrap 里算一次，
// 设置页的轮询拿到「已安装」只写进自己的 store，横幅要刷新一次页面才肯走。
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.fn(async (_path: string) => ({}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return { ...actual, apiFetch };
});

const { useRuntimesStore } = await import("./useRuntimesStore");
const { useAppStore } = await import("./useAppStore");

/** 一份「三样齐全」的运行时快照（只填判定用得到的字段）。 */
function ready(needed = false) {
  return {
    root: "/data/runtime",
    supported: true,
    node: { version: "26.15.1", installed: !needed, path: "", npm_path: "", version_actual: "", size_bytes: 0, outdated_version: "" },
    python: {
      uv_version: "0.13.13",
      py_version: "3.14.10",
      uv_path: "",
      installed: !needed,
      path: "",
      venv: "",
      venv_installed: !needed,
      size_bytes: 0,
      outdated_version: "",
    },
    install: {
      node: { phase: "", note: "", error: "", running: false },
      python: { phase: "", note: "", error: "", running: false },
      libs: { phase: "", note: "", error: "", running: false },
    },
    running: false,
    needed,
  };
}

beforeEach(() => {
  apiFetch.mockReset();
  useRuntimesStore.setState({ status: null, error: null, busy: false });
  useAppStore.setState({ runtimesMissing: false, runtimesOutdated: false, settings: { locale: "zh" } as never });
});

describe("运行时横幅随设置页状态更新", () => {
  // 装完那一下：设置页轮询拿到 needed=false，横幅必须同一次渲染就消失。
  it("轮询拿到「不缺」时立刻清掉横幅", async () => {
    useAppStore.setState({ runtimesMissing: true });
    apiFetch.mockResolvedValueOnce(ready(false));
    await useRuntimesStore.getState().load();
    expect(useAppStore.getState().runtimesMissing).toBe(false);
  });

  // 反过来也要成立：删掉运行时之后横幅要自己回来，而不是等刷新。
  it("删掉之后横幅立刻回来", async () => {
    apiFetch.mockResolvedValueOnce(ready(true));
    await useRuntimesStore.getState().remove();
    expect(useAppStore.getState().runtimesMissing).toBe(true);
  });

  // 平台不支持时挂横幅只会误导（那个按钮点了必然失败），设置页负责说事实。
  it("平台不支持时不挂横幅", async () => {
    apiFetch.mockResolvedValueOnce({ ...ready(true), supported: false });
    await useRuntimesStore.getState().load();
    expect(useAppStore.getState().runtimesMissing).toBe(false);
  });

  // 升级 ccweb 之后磁盘上只剩旧版本：仍然是「缺」，但要标成 outdated，
  // 横幅才能说「需要更新」而不是「未安装」。
  it("只剩旧版本时标成需要更新", async () => {
    const s = ready(true);
    s.node = { ...s.node, outdated_version: "26.15.0" };
    apiFetch.mockResolvedValueOnce(s);
    await useRuntimesStore.getState().load();
    expect(useAppStore.getState().runtimesMissing).toBe(true);
    expect(useAppStore.getState().runtimesOutdated).toBe(true);
  });

  it("装完新版本之后 outdated 跟着清掉", async () => {
    const old = ready(true);
    old.node = { ...old.node, outdated_version: "26.15.0" };
    apiFetch.mockResolvedValueOnce(old);
    await useRuntimesStore.getState().load();
    expect(useAppStore.getState().runtimesOutdated).toBe(true);
    apiFetch.mockResolvedValueOnce(ready(false));
    await useRuntimesStore.getState().load();
    expect(useAppStore.getState().runtimesMissing).toBe(false);
    expect(useAppStore.getState().runtimesOutdated).toBe(false);
  });
});
