// 「设置 → 运行时」的数据层：托管 Node.js 与 Python 的安装与状态。
//
// 安装是后台任务（下 node 230MB、下 uv、下 CPython、建 venv 装库），接口立即返回，
// 进度靠轮询 status——与 claude 版本下载、浏览器运行时同一套形态。
//
// **三个步骤各自独立装**（node / python / libs）：一次只装一个，各自有进度与错误。
// 一起装的话，缺一样就得整轮重来，而失败时清半成品会把已经装好的那份也删掉。
import { create } from "zustand";
import { apiFetch } from "../lib/runtime";
import { errText } from "../lib/errors";
import { useAppStore } from "./useAppStore";
import type { RuntimesStatus, RuntimeTarget } from "../transport/types";

// 轮询定时器住在 store 里、不住在组件里。
//
// **装完不留尾巴**：安装是后台任务，进度只有轮询才知道。以前这个 interval 写在
// `RuntimesSettings` 的 effect 里，一关设置弹窗就停了——那时任务还在跑，装完之后
// 没人再拉一次状态，对话页顶部的横幅（读 `useAppStore.runtimesMissing`）就一直挂着，
// 要刷新页面才消失。放进 store 之后，只要还有任一步骤在跑就继续轮询，与弹窗开没开无关。
let pollTimer: ReturnType<typeof setInterval> | null = null;

interface RuntimesState {
  status: RuntimesStatus | null;
  error: string | null;
  busy: boolean;

  load: () => Promise<void>;
  /** 装**某一步骤**（node 自带 npm；python 是 uv + 解释器；libs 是 venv 里的库）。 */
  install: (target: RuntimeTarget) => Promise<void>;
  /** 取消安装：不给 target 表示全部取消。 */
  cancel: (target?: RuntimeTarget) => Promise<void>;
  /** 删掉某一步骤的东西；不给 target 表示全删。 */
  remove: (target?: RuntimeTarget) => Promise<void>;
  setError: (msg: string | null) => void;
}

export const useRuntimesStore = create<RuntimesState>((set) => {
  /**
   * 把一份新状态落到 store，并**同步对话页的横幅**。
   *
   * 横幅读的是 `useAppStore.runtimesMissing`（它原先只在 bootstrap 里算一次），
   * 不回写的话设置页写着「已安装」、横幅还挂在对话页上，要刷新才消失。
   * 判定规则与「发现时提示一次」的语义只有一份，见 `setRuntimesMissing`。
   */
  const apply = (status: RuntimesStatus) => {
    set({ status });
    useAppStore.getState().setRuntimesMissing(status);
    syncPolling(status.running);
  };

  /** 有任一步骤在跑就轮询，全部结束就停（幂等）。 */
  const syncPolling = (running: boolean) => {
    if (!running) {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      return;
    }
    if (pollTimer) return;
    pollTimer = setInterval(() => void useRuntimesStore.getState().load(), 1500);
  };

  return {
    status: null,
    error: null,
    busy: false,

    load: async () => {
      try {
        // 轮询路径：不要把 busy 拉起来（那会让安装按钮每一轮都闪一下）。
        apply(await apiFetch<RuntimesStatus>("/api/runtimes"));
      } catch (e) {
        set({ error: errText(e) });
      }
    },

    install: async (target) => {
      set({ busy: true, error: null });
      try {
        // 不收下载源：源固定为阿里（见后端 runtimebin 的说明）。
        const status = await apiFetch<RuntimesStatus>("/api/runtimes/install", {
          method: "POST",
          body: JSON.stringify({ target }),
        });
        set({ busy: false });
        apply(status);
      } catch (e) {
        set({ error: errText(e), busy: false });
      }
    },

    cancel: async (target) => {
      set({ busy: true });
      try {
        const status = await apiFetch<RuntimesStatus>("/api/runtimes/cancel", {
          method: "POST",
          body: JSON.stringify({ target: target ?? "" }),
        });
        set({ busy: false });
        apply(status);
      } catch (e) {
        set({ error: errText(e), busy: false });
      }
    },

    remove: async (target) => {
      set({ busy: true, error: null });
      try {
        const status = await apiFetch<RuntimesStatus>("/api/runtimes", {
          method: "DELETE",
          body: JSON.stringify({ target: target ?? "" }),
        });
        set({ busy: false });
        apply(status);
      } catch (e) {
        set({ error: errText(e), busy: false });
      }
    },

    setError: (msg) => set({ error: msg }),
  };
});
