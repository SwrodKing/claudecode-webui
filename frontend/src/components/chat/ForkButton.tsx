// 「从这条回答处分叉」：把对话复制到这个点为一份新会话，然后从这儿继续下去。
//
// 与侧栏菜单的「分叉会话」区别只有一个——**复制到哪里**：菜单复制整份，这颗按钮
// 复制到这条回答为止（`at_seq` = 转录行号）。所以两者共用 `store.forkConversation`，
// 只多传一个 `atSeq`。
//
// 为什么要它：想换个方向重问时，用整份对话分叉会把之后那些已经跑偏的内容也带进
// 新会话的上下文里；从半路分叉才是「拿这段历史重新开始」的准确语义。
import { IconGitBranch } from "../common/Icons";
import { useT } from "../../lib/i18n";

/** 与 `CopyButton` 同一套尺寸与颜色：它们并排出现，样式必须一致。 */
const BUTTON_BASE = "flex h-7 w-7 shrink-0 items-center justify-center rounded-md";
const BUTTON_IDLE = "text-faint hover:bg-panel-strong hover:text-ink active:text-brand";

export function ForkButton({
  onFork,
  label,
  unavailable = false,
  unavailableLabel,
}: {
  onFork?: () => void;
  label: string;
  /**
   * 置灰态：按钮**仍然画出来、仍然可聚焦**，只是点不动。
   *
   * 对齐 DSH 的 `branchUnavailable`：被中断 / 出错的轮没有「可续的起点」——`atSeq`
   * 指向被打断的那半句，分叉出来的是一段本来就截断的对话。直接把按钮藏掉的话，
   * 用户只会觉得「这条回答没有分叉入口」，而不知道是这一轮的性质决定的。
   *
   * 不用原生 `disabled`：它会让按钮脱离 Tab 序列、也不派发 hover/focus，
   * 于是那句原因（`title` / 读屏）永远没人看得到。
   */
  unavailable?: boolean;
  /** 置灰时的说明；不传用通用文案（与 DSH 的 `message.branchUnavailable` 同义）。 */
  unavailableLabel?: string;
}) {
  const t = useT();
  const hint = unavailable
    ? unavailableLabel ?? t("仅可从已完成轮次的最后一条消息分支", "Available only on the last message of a completed turn")
    : label;
  return (
    <button
      type="button"
      onClick={unavailable ? undefined : onFork}
      aria-label={label}
      aria-disabled={unavailable || undefined}
      title={hint}
      className={unavailable ? `${BUTTON_BASE} text-faint opacity-40` : `${BUTTON_BASE} ${BUTTON_IDLE}`}
    >
      <IconGitBranch size={14} />
    </button>
  );
}

/**
 * 这颗按钮该不该出现：**只有从转录里回放出来、且带行号的条目**才有分叉点。
 *
 * 实时跑出来的回答没有 `row`（那时它还没落盘），点「从这里分叉」只能截到转录里
 * 最后一条完整行——那与「整份复制」几乎没有区别，还容易让人以为分叉点很精确。
 * 与其给一个行为与预期不符的按钮，不如等这一轮落盘、重开时再出现。
 */
export function forkPointOf(item: { row?: number }, canFork: boolean): number | undefined {
  if (!canFork) return undefined;
  return item.row !== undefined && item.row >= 0 ? item.row : undefined;
}

/** 分叉按钮的无障碍标签。 */
export function useForkLabel(): string {
  const t = useT();
  return t("从这条回复分叉", "Fork from this reply");
}
