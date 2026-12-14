// 「选一条已有对话」的弹窗：自动化任务的执行位置、以及任何要挑一条对话的地方共用。
//
// 三条规则都在这里，而不是各个调用点各写一遍：
//   - **只列未归档的**：归档的对话投进去等于消息落进一个用户打不开的地方（后端
//     `DeliverScheduledTask` 也会拒），所以这里先不让人选到；
//   - **按最近更新排序**：用 `conversationTime()`（`max(created_at, last_message_at)`），
//     与侧栏、历史记录页同一个公式。**不要用 `last_active`**——那是打开时间，
//     点开过一条老对话就会把它顶到最前（见坑库 conversations-sync）；
//   - **搜索**：标题、工作区显示名与完整路径都能搜（标题可能是空的，只按标题搜等于
//     搜不到新对话；而界面上显示的是工作区名，用户照着屏幕打的就是那个名字）。
//
// 行上**只显示工作区名**（`workspaceNameFor`），完整路径进 `title` 悬浮提示：
// 绝对路径一长就把标题挤成省略号，而用户认的是「这条对话属于哪个工作区」。
//
// 数据从 store 的 `conversations` 读（它本来就是侧栏那一份），打开时顺手刷一次：
// store 里那份可能是几分钟前的快照（别处刚归档 / 新建了一条），而「归档的不列」
// 正是靠列表里的 `archived` 判的。
import { useEffect, useMemo, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import { conversationTime, timeValue, workspaceNameFor } from "../../lib/conversations";
import { conversationTitle, relativeTime } from "../../lib/labels";
import { useLocale, useT } from "../../lib/i18n";
import type { ConversationInfo } from "../../transport/types";
import { Dialog } from "../common/Dialog";
import { IconCheck, IconSearch } from "../common/Icons";

interface Props {
  open: boolean;
  onClose: () => void;
  /** 当前选中的对话 id（选中项打勾）。 */
  value?: string;
  onPick: (conversation: ConversationInfo) => void;
}

/** 未归档的对话，按最近更新排序（导出给单测与调用方复用）。 */
export function pickableConversations(list: ConversationInfo[]): ConversationInfo[] {
  return list
    .filter((c) => !c.archived)
    // 用 `timeValue` 而不是 `Date.parse`：解析不了时它按 0（最旧）算，
    // 而 `Date.parse` 返回 NaN——NaN 参与比较永远为 false，排序会静默乱掉。
    .sort((a, b) => timeValue(conversationTime(b)) - timeValue(conversationTime(a)));
}

/** 按标题 / 工作目录过滤（空查询返回原样）。
 *
 * 目录一侧同时认**完整路径**与**工作区显示名**：界面上只显示工作区名（见
 * `workspaceNameFor`），用户照着屏幕打的就是那个名字；而路径仍然要能搜——同一
 * 工作区下有好几条时，按路径搜是最快的定位方式。
 */
export function filterConversations(
  list: ConversationInfo[],
  query: string,
  titleOf: (c: ConversationInfo) => string,
  nameOf: (c: ConversationInfo) => string = () => "",
): ConversationInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  return list.filter(
    (c) =>
      titleOf(c).toLowerCase().includes(q) ||
      c.cwd.toLowerCase().includes(q) ||
      nameOf(c).toLowerCase().includes(q),
  );
}

export function ConversationPicker({ open, onClose, value, onPick }: Props) {
  const t = useT();
  const locale = useLocale();
  const conversations = useAppStore((s) => s.conversations);
  const workspaces = useAppStore((s) => s.workspaces);
  const refreshConversations = useAppStore((s) => s.refreshConversations);
  const [query, setQuery] = useState("");

  // 每次打开都从空搜索开始：上一次搜的词留在框里，用户会以为列表只剩那几条。
  //
  // 顺手拉一次列表：store 那份可能是几分钟前的快照（别处刚归档 / 新建了一条），
  // 而「归档的不列」这条规则正是靠列表里的 `archived` 判的。**不传参**——传
  // `true`/`false` 是「切视图」，会把历史记录页那份 `include_superseded` 状态改掉。
  useEffect(() => {
    if (!open) return;
    setQuery("");
    void refreshConversations();
  }, [open, refreshConversations]);

  const titleOf = useMemo(
    () => (c: ConversationInfo) => conversationTitle(c.title, undefined, locale, c.messages),
    [locale],
  );
  // 行上只显示**工作区名**，不显示绝对路径：一长串 `/vol1/@appshare/...` 会把标题
  // 挤没，而用户认的是「这条对话属于哪个工作区」。
  const nameOf = useMemo(
    () => (c: ConversationInfo) => workspaceNameFor(c.cwd, workspaces),
    [workspaces],
  );
  const rows = useMemo(
    () => filterConversations(pickableConversations(conversations), query, titleOf, nameOf),
    [conversations, query, titleOf, nameOf],
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("选择对话", "Pick a conversation")}
      label={t("选择对话", "Pick a conversation")}
      size="md"
      // 搜索框钉在顶部、列表自己滚：列表几十条时搜索框不该跟着滚走。
      bodyScroll={false}
      bodyClassName="flex min-h-0 flex-col"
    >
      <div className="shrink-0 border-b border-line px-4 py-2.5">
        <div className="flex items-center gap-2 rounded-[10px] border border-line-strong px-2.5 py-1.5 focus-within:border-brand/60">
          <IconSearch size={14} className="text-muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("搜索对话", "Search conversations")}
            aria-label={t("搜索对话", "Search conversations")}
            className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-faint"
          />
        </div>
      </div>
      <div className="dsh-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {rows.length === 0 ? (
          <p className="px-2 py-8 text-center text-[12px] text-muted">
            {query.trim()
              ? t("没有匹配的对话。", "No matching conversations.")
              : t("还没有可选的对话（归档的不列）。", "No conversations to pick (archived ones are hidden).")}
          </p>
        ) : (
          <ul className="space-y-0.5">
            {rows.map((c) => {
              const on = c.id === value;
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onPick(c);
                      onClose();
                    }}
                    className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-panel-strong ${
                      on ? "bg-brand-soft" : ""
                    }`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] text-ink">{titleOf(c)}</span>
                      <span className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-faint">
                        {/* `title` 挂完整路径：显示的是工作区名，但排障 / 区分同名工作区
                            时用户还需要看到真实目录（悬浮即可，不占行宽）。 */}
                        <span className="truncate" title={c.cwd}>{nameOf(c)}</span>
                        <span className="shrink-0">·</span>
                        <span className="shrink-0">{relativeTime(conversationTime(c), Date.now(), locale)}</span>
                      </span>
                    </span>
                    {on && <IconCheck size={14} className="mt-1 shrink-0 text-brand" />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
