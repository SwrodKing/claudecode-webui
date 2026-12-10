// 「自动换行」开关：文件预览的源码行与 Git 面板的 diff 共用这一颗。
//
// 两处的口径必须一致（文案、图标、按下的主题色）：同一个人会在两个面板里接着读代码，
// 一边写着「关闭自动换行」、另一边写着别的词，看起来像两件不同的事。
//
// 两处都在**右侧栏**：触屏上命中区跟着右侧栏一起放大（`pointer-coarse`），
// 判据与 `FilesPanel` 那一套相同，别按宽度断点切。
import { useT } from "../../lib/i18n";
import { IconWrap } from "./Icons";

export function WrapToggle({ wrap, onToggle }: { wrap: boolean; onToggle: () => void }) {
  const t = useT();
  const label = wrap ? t("关闭自动换行", "Disable word wrap") : t("开启自动换行", "Enable word wrap");
  return (
    <button
      type="button"
      onClick={onToggle}
      className={`rounded-md p-1.5 hover:bg-black/5 pointer-coarse:p-2 ${wrap ? "text-brand" : "text-muted hover:text-ink"}`}
      aria-label={label}
      aria-pressed={wrap}
      title={label}
    >
      <IconWrap size={14} className="pointer-coarse:h-4 pointer-coarse:w-4" />
    </button>
  );
}
