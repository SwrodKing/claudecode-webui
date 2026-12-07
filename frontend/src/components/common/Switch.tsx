// 开关：自绘按钮 + role="switch"，不摆原生 checkbox。
//
// **只有这一份**：以前「设置 → 访问」里那份写死在页面组件里，换一处要用的地方就得
// 复制一遍——而开关的圆角、滑块位移、禁用态与聚焦环最容易被复制走样。
// 视觉对齐 DSH 的 Switch：轨道 36×20、滑块 16px、选中走品牌色。

export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** 无障碍名称（屏幕上通常已经有可见标题，这里给读屏用）。 */
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-40 ${
        checked ? "bg-brand" : "bg-line-strong"
      }`}
    >
      {/* 位移用 `translate-x` 而不是切 `left` 值：后者是布局属性，每帧都要重排；
          滑块只有 16px，`left-0.5 → left-[18px]` 在低端机上会抖一下。 */}
      <span
        aria-hidden
        className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
          checked ? "translate-x-4" : "translate-x-0"
        }`}
      />
    </button>
  );
}
