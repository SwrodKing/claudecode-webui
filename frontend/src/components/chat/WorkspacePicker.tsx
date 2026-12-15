// 新建对话页的「工作区 + 模式」两枚胶囊。
//
// 工作区：对话一旦建立就绑定了 cwd，所以这个入口只在「还没有对话」的空态出现；
// 选中的工作区既决定新会话的 cwd，也决定侧栏高亮，两者必须同步（走
// store.setCurrentWorkspace，而不是只改本地 state）。
//
// 模式：标准 / 极简 / 聊天（对齐 DSH 的预设）。它是**进程启动参数**（后端 `--bare` /
// `--tools ""` + `--mcp-config`），对话一开始就定死、中途改不了——所以这里只在空态
// 给选择，和 cwd 并排。选中的这一档**只管这一次新建**（`store.newChatMode`，新建
// 结束复位），不写回本机偏好：那是「设置 → CLI」里那一档的事。

import { useState } from "react";
import type { WorkspaceEntry } from "../../transport/types";
import { baseName } from "../../lib/labels";
import { useT } from "../../lib/i18n";
import { Menu, toggleAnchor, type MenuItem } from "../common/Menu";
import { IconCheck, IconChevronDown, IconFolder, IconFolderPlus, IconSpark } from "../common/Icons";
import { normalizeSessionMode, useSessionModePref, type SessionMode } from "../../lib/sessionMode";
import { useAppStore } from "../../store/useAppStore";

interface Props {
  workspaces: WorkspaceEntry[];
  current: string;
  disabled?: boolean;
  onPick: (path: string) => void;
  onAdd: () => void;
}

export function WorkspacePicker({ workspaces, current, disabled = false, onPick, onAdd }: Props) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  const label = current ? (workspaces.find((w) => w.path === current)?.name || baseName(current)) : "";
  const items: MenuItem[] = [
    ...workspaces.map((w) => ({
      id: w.path,
      label: (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate">{w.name || baseName(w.path)}</span>
          {w.path === current && <IconCheck size={12} className="ml-auto shrink-0 text-brand" />}
        </span>
      ),
      onSelect: () => onPick(w.path),
    })),
    {
      id: "__add",
      label: t("添加工作区…", "Add a workspace…"),
      icon: <IconFolderPlus size={13} />,
      onSelect: onAdd,
    },
  ];

  // 一个目录都没授权时没什么可选的，直接给「添加工作区」入口。
  const empty = workspaces.length === 0;

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={(e) => {
          if (empty) {
            onAdd();
            return;
          }
          // 先同步取出再进更新函数：等更新函数真跑时事件对象已经回收（见 `toggleAnchor`）。
          const anchor = e.currentTarget;
          setAnchor((prev) => toggleAnchor(prev, anchor));
        }}
        title={current || t("选择工作区", "Choose a workspace")}
        aria-label={t("工作区", "Workspace")}
        aria-haspopup={empty ? undefined : "menu"}
        aria-expanded={empty ? undefined : anchor !== null}
        className="flex max-w-full items-center gap-1.5 rounded-full bg-panel-strong/70 px-2.5 py-1 text-[11.5px] text-ink-2 hover:bg-panel-strong disabled:opacity-40"
      >
        {empty ? <IconFolderPlus size={13} className="shrink-0 text-muted" /> : <IconFolder size={13} className="shrink-0 text-muted" />}
        <span className="max-w-[12rem] truncate">{empty ? t("添加工作区", "Add workspace") : label || t("选择工作区", "Choose a workspace")}</span>
        {!empty && <IconChevronDown size={12} className="shrink-0 text-faint" />}
      </button>
      <Menu open={anchor !== null} anchor={anchor} items={items} onClose={() => setAnchor(null)} width={248} align="start" />
    </>
  );
}

/**
 * 会话模式胶囊（新建对话页用）。
 *
 * 与工作区选择器并排：两者都是「这条对话怎么起」的参数，而且都在对话开始之后
 * 就固定下来。**只在新对话页出现**——已经有消息的对话不给这个入口，点了也改不了
 * 已经在跑的进程（模式是 `--bare`，CLI 没有能改它的控制请求）。
 */
export function ModePicker({ disabled = false }: { disabled?: boolean }) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // **只读 store 里的临时选择，不碰本机偏好**：这一档是「这一次新建用哪个模式」，
  // 不是全局设置。写进 `setSessionModePref` 的话，在这里随手选一次极简就等于把
  // 设置 → CLI 里的默认档也改了，而用户并没有表达那个意思。
  // 没临时选过时回落到设置里那一档（`newChatMode` 为 null 就是「没选过」）。
  const override = useAppStore((s) => s.newChatMode);
  const setNewChatMode = useAppStore((s) => s.setNewChatMode);
  const pref = useSessionModePref();
  const selected = normalizeSessionMode(override ?? pref);
  const minimal = selected === "minimal";
  const chat = selected === "chat";

  const modeLabel = (mode: SessionMode): string =>
    mode === "minimal" ? t("极简模式", "Minimal") : mode === "chat" ? t("聊天模式", "Chat") : t("标准模式", "Standard");

  const items: MenuItem[] = (["standard", "minimal", "chat"] as SessionMode[]).map((mode) => ({
    id: mode,
    label: modeLabel(mode),
    // 选中态交给 Menu 的 `checked`（role=menuitemradio + 右侧对勾），别自己塞一个图标：
    // 那样会和分组里的对勾两套画法并存。
    checked: mode === selected,
    // 极简 / 聊天砍掉的东西是用户最需要提前知道的，`meta` 吃整行宽度（`hint` 只有 42%）。
    // **只写最要紧的一句**：能力面的完整清单（MCP / 技能 / hook / CLAUDE.md）
    // 塞在菜单里会被截成半句，读起来像坏掉的文案；那一句只留在按钮的 title 悬停里。
    meta:
      mode === "minimal"
        ? t("仅 Bash 与文件读写", "Bash and file tools only")
        : mode === "chat"
          ? t("仅联网搜索，不读写文件", "Web search only; no file or shell tools")
          : t("全部工具与能力", "All tools and capabilities"),
    onSelect: () => setNewChatMode(mode),
  }));

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={(e) => {
          // 先同步取出再进更新函数：等更新函数真跑时事件对象已经回收（见 `toggleAnchor`）。
          const anchor = e.currentTarget;
          setAnchor((prev) => toggleAnchor(prev, anchor));
        }}
        title={
          minimal
            ? t("极简模式：只有 Bash 与文件读写，不加载 MCP、技能、hook 与 CLAUDE.md", "Minimal: only Bash and file tools; no MCP, skills, hooks or CLAUDE.md")
            : chat
              ? t("聊天模式：只有联网搜索，不读写工作区文件、不运行命令", "Chat: web search only; no file access or shell commands")
              : t("标准模式：全部工具与能力", "Standard: all tools and capabilities")
        }
        aria-label={t("会话模式", "Session mode")}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        className={`flex max-w-full items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] hover:bg-panel-strong disabled:opacity-40 ${
          minimal || chat ? "bg-brand/10 text-brand" : "bg-panel-strong/70 text-ink-2"
        }`}
      >
        <IconSpark size={13} className="shrink-0 opacity-70" />
        <span className="truncate">{modeLabel(selected)}</span>
        <IconChevronDown size={12} className="shrink-0 text-faint" />
      </button>
      <Menu open={anchor !== null} anchor={anchor} items={items} onClose={() => setAnchor(null)} width={272} align="start" />
    </>
  );
}
