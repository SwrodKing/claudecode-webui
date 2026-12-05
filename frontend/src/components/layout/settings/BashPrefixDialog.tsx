// 「免审批命令前缀」的编辑弹窗：一行一项、就地增删，三颗按钮都在标题区。
//
// 以前是设置行里的一块 textarea（「一行一个」）。它与这个设置的性质对不上：前缀是
// 一串**独立的短字符串**，而 textarea 把「加一条」变成「在末尾敲回车再打字」、
// 删除要精确选中那一行；手机上没有方向键，误删一行的代价是整段重敲。
//
// 现在每一项是它自己的一行（等宽输入框 + 删除），上方只有三颗按钮：添加 / 保存 / 关闭。
// 三颗都放在**标题区**（`Dialog.headerActions`）而不是底栏：内容会滚，底栏按钮要
// 滚到底才看得见，而「添加一条」与「滚到第几行」无关。
//
// 保存时机只有一个：点「保存」。没有「失焦自动保存」——这里改的是要拼进
// `--allowedTools` 的值，中途的稿子不该一次次写盘。

import { useEffect, useRef, useState } from "react";
import { NO_AUTOFILL } from "../../../lib/autofill";
import { MAX_BASH_PREFIXES, normalizeBashPrefixes } from "../../../lib/bashPrefix";
import { useT } from "../../../lib/i18n";
import { Button } from "../../common/Button";
import { Dialog } from "../../common/Dialog";
import { IconPlus, IconTrash } from "../../common/Icons";
import { askConfirm } from "../../common/SystemDialogs";

/**
 * 一行草稿。**必须带稳定的 id**：用数组下标当 key，删掉中间一行时 React 会复用后面
 * 那几行的 DOM 节点，焦点与光标跟着错位（在第三个输入框里按删除，光标跳到上一个）。
 */
interface DraftRow {
  id: number;
  text: string;
}

export function BashPrefixDialog({
  open,
  onClose,
  value,
  onSave,
}: {
  open: boolean;
  onClose: () => void;
  /** 当前生效的列表（`settings.bash_prefixes`）。 */
  value: string[];
  onSave: (next: string[]) => Promise<boolean>;
}) {
  const t = useT();
  /** 行 id 的发号器。**必须在 `useState` 的惰性初始化之前声明**：初始化器会立刻调用它。 */
  const nextId = useRef(0);
  /** 刚「添加」出来的那一行：渲染完把焦点送进去。 */
  const [focusId, setFocusId] = useState<number | null>(null);
  const [rows, setRows] = useState<DraftRow[]>(() => toRows(value));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const focusRef = useRef<HTMLInputElement>(null);

  const freshRow = (text = ""): DraftRow => ({ id: nextId.current++, text });

  function toRows(list: string[]): DraftRow[] {
    return list.map((text) => ({ id: nextId.current++, text }));
  }

  // 每次打开都从权威值重来：上次关掉前的改动是草稿，留着会让人以为已经保存。
  // `value` 是数组引用（每次保存都是新数组），只跟着 open 重置。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    setRows(toRows(value));
    setError(null);
    setFocusId(null);
  }, [open]);

  useEffect(() => {
    if (focusId === null) return;
    focusRef.current?.focus();
  }, [focusId, rows.length]);

  const add = () => {
    const row = freshRow();
    setError(null);
    setFocusId(row.id);
    setRows((prev) => [...prev, row]);
  };

  const remove = (id: number) => {
    setError(null);
    setFocusId(null);
    setRows((prev) => prev.filter((row) => row.id !== id));
  };

  const patch = (id: number, text: string) => {
    setError(null);
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, text } : row)));
  };

  const describe = (result: ReturnType<typeof normalizeBashPrefixes>): string => {
    if (result.ok) return "";
    const e = result.error;
    if (e.kind === "too-many") return t(`最多只能填 ${e.limit} 条`, `At most ${e.limit} prefixes`);
    if (e.kind === "too-long") return t(`「${e.value}」太长了：只写程序名`, `"${e.value}" is too long — program name only`);
    return t(
      `「${e.value}」含有不支持的字符：只写程序名，不要括号、冒号或星号`,
      `"${e.value}" has unsupported characters — program name only`,
    );
  };

  const commit = async () => {
    const result = normalizeBashPrefixes(rows.map((row) => row.text));
    if (!result.ok) {
      setError(describe(result));
      return;
    }
    setError(null);
    // 只加了空行、或内容与顺序都没变：不产生一个 PATCH，直接关。
    if (result.list.join("\n") === value.join("\n")) {
      onClose();
      return;
    }
    setSaving(true);
    const ok = await onSave(result.list);
    setSaving(false);
    if (ok) onClose();
    else setError(t("没有保存成功，请重试", "Could not save; try again"));
  };

  /** 关闭前问一句：「删光了」与「改了没存」都不该悄悄丢掉。 */
  const askClose = async () => {
    const result = normalizeBashPrefixes(rows.map((row) => row.text));
    const dirty = !result.ok ? true : result.list.join("\n") !== value.join("\n");
    if (!dirty) {
      onClose();
      return;
    }
    const ok = await askConfirm({
      title: t("放弃未保存的改动？", "Discard unsaved changes?"),
      message: t("关掉这个弹窗，刚才的修改不会保存。", "Closing this dialog discards your changes."),
      confirmText: t("放弃", "Discard"),
      cancelText: t("继续编辑", "Keep editing"),
      danger: true,
    });
    if (ok) onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={() => void askClose()}
      label={t("免审批命令前缀", "Pre-approved command prefixes")}
      title={t("免审批命令前缀", "Pre-approved command prefixes")}
      size="md"
      bodyClassName="px-4 py-3"
      headerActions={
        <>
          <Button size="sm" icon={<IconPlus size={13} />} disabled={saving || rows.length >= MAX_BASH_PREFIXES} onClick={add}>
            {t("添加", "Add")}
          </Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void commit()}>
            {t("保存", "Save")}
          </Button>
        </>
      }
    >
      {/* **右侧要给滚动条留位置**：`.dsh-scroll` 的滚动条在桌面 WebKit 上是占位的
          （8px），而输入框占满整行宽度——不留槽位时滚动条正好压在输入框右边框上，
          看起来像框画歪了。 */}
      <div className="flex flex-col gap-1 pr-2">
        {rows.length === 0 && (
          <p className="rounded-lg border border-dashed border-line-strong px-3 py-6 text-center text-[11.5px] text-faint">
            {t("还没有前缀", "No prefixes yet")}
          </p>
        )}
        {rows.map((row, index) => (
          <div key={row.id} className="flex items-center gap-1.5">
            <input
              {...NO_AUTOFILL}
              ref={row.id === focusId ? focusRef : undefined}
              value={row.text}
              onChange={(e) => patch(row.id, e.target.value)}
              onKeyDown={(e) => {
                // 回车＝接着加一条：填完最后一条不必再去点一次「添加」。
                if (e.key === "Enter") {
                  e.preventDefault();
                  add();
                }
              }}
              spellCheck={false}
              aria-label={t(`第 ${index + 1} 条前缀`, `Prefix ${index + 1}`)}
              placeholder={t("例如 python3", "e.g. python3")}
              className="min-w-0 flex-1 rounded-lg border border-line-strong bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-faint focus:border-brand/60"
            />
            <Button
              size="sm"
              variant="ghost"
              className="text-muted hover:text-danger"
              onClick={() => remove(row.id)}
              aria-label={t(`删除第 ${index + 1} 条前缀`, `Delete prefix ${index + 1}`)}
            >
              <IconTrash size={13} />
            </Button>
          </div>
        ))}
        {error && <p className="mt-1 text-[11px] leading-relaxed text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}
