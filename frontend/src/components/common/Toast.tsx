import { useAppStore } from "../../store/useAppStore";
import { TOAST_BOX } from "./toastStyle";

/**
 * 全局轻提示（toast）：只报一句话，`store.showToast` 弹、几秒后自己消失。
 *
 * 与顶部那条错误提示分开：错误要用户处理（带关闭键、不会自动收），
 * 而「已归档的对话先取消归档」这类说明看完就过去了。
 * 整块 `pointer-events-none`：它浮在输入框上方，绝不能挡住点按。
 *
 * 外观（主题色底 + 白字）来自 `TOAST_BOX`，与设置弹窗内那条
 * （`layout/settings/SettingsToast`）**共用同一份**。
 *
 * **默认压在弹窗下面**（`z-[46]` < Dialog 的 `z-50`）：所以弹窗里的保存回执不能靠它，
 * 那条走 `SettingsToast`。不要为了「让它也看得见」把默认值抬到 `z-50` 以上——
 * 那会让一条两秒就消失的话浮在模态上面、挡住正在填的表单。
 *
 * **唯一的例外是 `aboveModal`**（`showToast(text, { aboveModal: true })`）：留给
 * 「应用级状态提醒」。目前只有附件占用用它——那条提醒要盖过首屏可能出现的
 * 「claude 未安装」弹窗，否则用户根本看不见（实测：弹窗开着时 `z-46` 的 toast
 * 整条被吃掉）。它仍然是 `pointer-events-none`，不挡任何操作。
 */
export function Toast() {
  const toast = useAppStore((s) => s.toast);
  // 活区（role=status / aria-live）必须**一直在 DOM 里**：读屏软件通常不会朗读
  // 「和容器一起插入」的内容，只朗读「已在监听里的容器内容变了」。所以这里始终渲染
  // 那个空容器，只替换里面的文字（没提示时容器没有可见内容，也不占位）。
  return (
    <div
      className={`pointer-events-none fixed inset-x-0 bottom-[calc(var(--ccweb-safe-bottom)+88px)] flex justify-center px-3 md:bottom-6 ${
        // 默认在模态之下（见文件头）；`aboveModal` 的那一类要盖过它。
        toast?.aboveModal ? "z-[60]" : "z-[46]"
      }`}
    >
      <div role="status" aria-live="polite" aria-atomic="true">
        {toast && <div className={`max-w-[min(560px,100%)] animate-rise px-3.5 py-2 text-[12px] ${TOAST_BOX}`}>{toast.text}</div>}
      </div>
    </div>
  );
}
