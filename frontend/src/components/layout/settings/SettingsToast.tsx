// 设置弹窗内的轻提示：外观与全局 `Toast` 同一套（主题色底 + 白字），
// 只是**落点在面板内容区的顶部**，而不是视口底部。
//
// 为什么必须另做一份：全局 `Toast` 是 `fixed` + `z-[46]`，而 `Dialog` 是 `z-50`——
// 设置抽屉打开时它整条压在弹窗底下，用户什么都看不到，「保存成功」于是变成了
// 「点了没反应」。这里的回执挂在**内容区自己的定位块**里（`absolute`，不随页面滚动），
// 页面滚到哪里都挡不住它。
//
// 三块：
//   - `SettingsToastProvider`：状态与计时（不画东西，只给上下文）；
//   - `SettingsToastViewport`：画那条 toast，放在内容区的定位块里；
//   - `useSettingsSaveToast` / `useSettingsNotice`：设置页用的两个入口。
//
// 没有宿主时（独立渲染的页面 / 单测）两个入口自动退回全局 `Toast`。

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAppStore } from "../../../store/useAppStore";
import { useT } from "../../../lib/i18n";
import { IconCheck } from "../../common/Icons";
import { TOAST_BOX } from "../../common/toastStyle";

export type SettingsToastTone = "ok" | "saving";

interface SettingsToastState {
  seq: number;
  text: string;
  tone: SettingsToastTone;
}

export interface SettingsToastApi {
  /** 弹一条（覆盖上一条并重新计时）。 */
  push: (text: string, tone?: SettingsToastTone) => void;
  /** 收掉「保存中…」：保存结束却没有成果（失败）时用它，否则那条永远不会自己消失。 */
  dismissSaving: () => void;
}

/**
 * **状态与操作分两个 context**：`api` 的形状与身份恒定，只有 `toast` 会变。
 *
 * 合在一起的话，每弹一条 toast，七个挂着的设置页都会因为 context 换了身份而重渲染
 * ——更要紧的是 `useSettingsSaveToast` 的 effect 依赖里有 ctx，它会跟着重跑一遍。
 * effect 里有 `prev` 守卫，不会真的再 push，但「自己喂自己」那次死循环就是从这种
 * 不稳定的依赖里长出来的，没必要给它留缝。
 */
const SettingsToastStateContext = createContext<SettingsToastState | null>(null);
const SettingsToastApiContext = createContext<SettingsToastApi | null>(null);

/** 当前这一页是不是**看得见**的那一页（切走的页仍然挂载着，只是 `hidden`）。 */
const PaneActiveContext = createContext(true);

export function useSettingsPaneActive(): boolean {
  return useContext(PaneActiveContext);
}

/** 给一页内容挂上「现在可见吗」的标记。 */
export function SettingsPaneActive({ active, children }: { active: boolean; children: ReactNode }) {
  return <PaneActiveContext.Provider value={active}>{children}</PaneActiveContext.Provider>;
}

/**
 * 「已保存」停留多久：回执看过就过去了，不像全局 toast（`TOAST_MS`）那样要读完一句
 * 需要用户照做的事。2.4 秒够看清，又不至于挡着下面接着改下一项。
 */
export const SAVED_TOAST_MS = 2400;

export function SettingsToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<SettingsToastState | null>(null);
  const seq = useRef(0);

  // 只有「已保存」自己消失；`保存中…` 由 `dismissSaving` 收尾——保存失败时那个状态
  // 可能永远不会变成「已保存」，给它配一个超时只是把一条假话拖长。
  useEffect(() => {
    if (!toast || toast.tone !== "ok") return;
    const id = window.setTimeout(() => {
      // 期间又弹了一条就不收：那条有自己的计时器。
      setToast((cur) => (cur && cur.seq === toast.seq ? null : cur));
    }, SAVED_TOAST_MS);
    return () => window.clearTimeout(id);
  }, [toast]);

  // 恒定的身份：setToast 本身稳定，闭包里的行为也不依赖任何会变的值。
  const api = useMemo<SettingsToastApi>(
    () => ({
      push: (text, tone = "ok") => setToast({ seq: ++seq.current, text, tone }),
      dismissSaving: () => setToast((cur) => (cur && cur.tone === "saving" ? null : cur)),
    }),
    [],
  );

  return (
    <SettingsToastApiContext.Provider value={api}>
      <SettingsToastStateContext.Provider value={toast}>{children}</SettingsToastStateContext.Provider>
    </SettingsToastApiContext.Provider>
  );
}

/**
 * 那条 toast 本身。**必须挂在内容区自己的 `relative` 容器里**：
 * `absolute` 相对它定位，于是不管页面滚到哪儿，它都在内容区顶部。
 */
export function SettingsToastViewport() {
  const toast = useContext(SettingsToastStateContext);
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center px-3 pt-2">
      {/* 活区常驻（与全局 Toast 同一条理由）：读屏只朗读「已在监听的容器内容变了」。 */}
      <div role="status" aria-live="polite" aria-atomic="true">
        {toast && (
          <div className={`flex max-w-[min(420px,100%)] animate-rise items-center gap-1.5 ${TOAST_BOX} px-3.5 py-2 text-[12px]`}>
            {toast.tone === "ok" ? (
              <IconCheck size={12} className="shrink-0" />
            ) : (
              <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-white" />
            )}
            <span className="min-w-0 break-words">{toast.text}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 一页设置的保存回执：保存中 → 顶部一条「保存中…」，调用方在成功处 `saved()`，
 * 那条换成「已保存」并自己消失。
 *
 * 成功后**由调用方显式报**，而不是靠 `savedAt` 变没变：`saveSettings` 会把
 * `settingsSaving` 置回 false，而 `savedAt` 是页面自己的 state，两处更新的渲染批次
 * 不一定同一次——按「`saving` 落了、`savedAt` 没动就是失败」判，会在成功那一帧里
 * 误报一次失败。
 *
 * **只有「保存中被看见的那一页」才弹「保存中…」**（切走的页仍挂载着）：
 * `settingsSaving` 是全局一个标志，每页各弹一份的话，在「通用」改一项会让同时在
 * 页面上的 CLI / 访问页一起弹。切走再切回来，结果那一条仍然会报（`saved()` 不看可见性）。
 *
 * 失败不用特别处理：`saving` 落下时收掉那句「保存中…」，原因走各自的就地报错
 * （访问页的 `saveError`）与顶部错误条。
 */
export function useSettingsSaveToast(
  saving: boolean,
  opts?: {
    /** 「保存中…」那句（加速页保存顺带重开会话，要说清）。 */
    savingLabel?: string;
  },
): { saved: (label?: string) => void } {
  const t = useT();
  const ctx = useContext(SettingsToastApiContext);
  const active = useSettingsPaneActive();
  const showToast = useAppStore((s) => s.showToast);
  const marked = useRef(false);
  const prev = useRef(saving);

  useEffect(() => {
    const was = prev.current;
    prev.current = saving;
    // **只在边沿上动作**：`saving` 保持 true 的每一次重渲染都不能再 push。
    // 曾经 push 会改 context 对象、而那个对象本身在下面的依赖里，等于自己喂自己
    // （实测跑成死循环）。现在 api 的身份恒定，但守卫仍然要留——这是唯一一道
    // 「保存中还剩几次渲染」与「弹几条」之间的闸。
    if (saving && !was) {
      marked.current = false;
      // 没有宿主时**不弹**「保存中…」：全局 toast 没有「收掉」这条路径，
      // 保存万一失败，它就会永远挂在屏幕底部（那正是「保存中… 永远不结束」的症状）。
      if (active && ctx) ctx.push(opts?.savingLabel ?? t("保存中…", "Saving…"), "saving");
      return;
    }
    // 保存结束了却没有 `saved()`：收掉那句「保存中…」（它不会自己变好）。
    if (!saving && was && !marked.current) ctx?.dismissSaving();
  }, [saving, active, ctx, opts?.savingLabel, t]);

  return {
    saved: (label?: string) => {
      marked.current = true;
      const text = label ?? t("已保存", "Saved");
      if (ctx) ctx.push(text);
      else showToast(text);
    },
  };
}

/**
 * 设置页里的「一句话说明」（对话里那句「请先去装沙箱依赖」这类）：
 * 优先弹在弹窗顶部，没有宿主时退回全局 `Toast`。
 */
export function useSettingsNotice(): (text: string) => void {
  const ctx = useContext(SettingsToastApiContext);
  const showToast = useAppStore((s) => s.showToast);
  return useMemo(
    () => (text: string) => (ctx ? ctx.push(text, "ok") : showToast(text)),
    [ctx, showToast],
  );
}
