// 「设置 → 运行时」的数据层：托管 Node.js 与 Python 的安装与状态。
//
// 安装是后台任务（下 node 230MB、下 uv、下 CPython、建 venv 装库），接口立即返回，
// 进度靠轮询 status——与 claude 版本下载、浏览器运行时同一套形态。
import { create } from "zustand";
import { apiFetch } from "../lib/runtime";
import { errText } from "../lib/errors";
import type { RuntimesStatus } from "../transport/types";

interface RuntimesState {
  status: RuntimesStatus | null;
  error: string | null;
  busy: boolean;

  load: () => Promise<void>;
  install: () => Promise<void>;
  cancel: () => Promise<void>;
  remove: () => Promise<void>;
  setError: (msg: string | null) => void;
}

export const useRuntimesStore = create<RuntimesState>((set) => ({
  status: null,
  error: null,
  busy: false,

  load: async () => {
    try {
      // 轮询路径：不要把 busy 拉起来（那会让安装按钮每一轮都闪一下）。
      set({ status: await apiFetch<RuntimesStatus>("/api/runtimes") });
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  install: async () => {
    set({ busy: true, error: null });
    try {
      // 不收下载源：源固定为阿里（见后端 runtimebin 的说明）。
      const status = await apiFetch<RuntimesStatus>("/api/runtimes/install", { method: "POST" });
      set({ status, busy: false });
    } catch (e) {
      set({ error: errText(e), busy: false });
    }
  },

  cancel: async () => {
    set({ busy: true });
    try {
      set({ status: await apiFetch<RuntimesStatus>("/api/runtimes/cancel", { method: "POST" }), busy: false });
    } catch (e) {
      set({ error: errText(e), busy: false });
    }
  },

  remove: async () => {
    set({ busy: true, error: null });
    try {
      set({ status: await apiFetch<RuntimesStatus>("/api/runtimes", { method: "DELETE" }), busy: false });
    } catch (e) {
      set({ error: errText(e), busy: false });
    }
  },

  setError: (msg) => set({ error: msg }),
}));
