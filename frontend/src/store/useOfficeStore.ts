// 「设置 → MCP → 内置 Office」的数据层。
//
// 内置 Office = 本二进制的 `mcp-office` 子命令（渲染 / 转格式 / 重算公式）+
// 托管下载的 libreoffice-kit 运行时与预编译引擎。
//
// 与内置浏览器那一套的**唯一区别**在注册时机：浏览器启动即注册（没装时工具会
// 报一句去装），Office 装好之后才注册（没装时它根本不出现在 MCP 列表里）——
// 因为它的运行时 260MB，无条件注册等于给每个没装的用户每次新开会话多一次
// 握手超时。所以这里的 `enable` 与 `install` 是两件事，但界面上合成一个动作。
import { create } from "zustand";
import { apiFetch } from "../lib/runtime";
import { errText } from "../lib/errors";
import { useAppStore } from "./useAppStore";
import type { OfficeStatus } from "../transport/types";

interface OfficeState {
  status: OfficeStatus | null;
  error: string | null;
  busy: boolean;

  load: () => Promise<void>;
  install: () => Promise<void>;
  cancel: () => Promise<void>;
  remove: () => Promise<void>;
  /** 清掉升级后留下的旧版本运行时（当前版本保留）。 */
  prune: () => Promise<void>;
  setError: (msg: string | null) => void;
}

export const useOfficeStore = create<OfficeState>((set) => {
  /** 落状态并同步对话页顶部的运行时横幅（与浏览器、语言运行时合为一条）。 */
  const apply = (status: OfficeStatus) => {
    set({ status });
    useAppStore.getState().setOfficeRuntimeStatus(status);
  };

  return {
    status: null,
    error: null,
    busy: false,

    load: async () => {
      try {
        // 轮询路径：不要把 busy 拉起来（那会让「下载」按钮在每一轮闪烁）。
        apply(await apiFetch<OfficeStatus>("/api/office"));
      } catch (e) {
        set({ error: errText(e) });
      }
    },

    install: async () => {
      set({ busy: true, error: null });
      try {
        // 不收下载源：源固定为阿里。
        const status = await apiFetch<OfficeStatus>("/api/office/install", { method: "POST" });
        set({ busy: false });
        apply(status);
      } catch (e) {
        set({ error: errText(e), busy: false });
      }
    },

    cancel: async () => {
      set({ busy: true });
      try {
        const status = await apiFetch<OfficeStatus>("/api/office/cancel", { method: "POST" });
        set({ busy: false });
        apply(status);
      } catch (e) {
        set({ error: errText(e), busy: false });
      }
    },

    remove: async () => {
      set({ busy: true, error: null });
      try {
        const status = await apiFetch<OfficeStatus>("/api/office", { method: "DELETE" });
        set({ busy: false });
        apply(status);
      } catch (e) {
        set({ error: errText(e), busy: false });
      }
    },

    prune: async () => {
      set({ busy: true, error: null });
      try {
        const status = await apiFetch<OfficeStatus>("/api/office/prune", { method: "POST" });
        set({ busy: false });
        apply(status);
      } catch (e) {
        set({ error: errText(e), busy: false });
      }
    },

    setError: (msg) => set({ error: msg }),
  };
});
