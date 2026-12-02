import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../../lib/runtime";
import { formatBytes } from "../../lib/workspace";
import { relativeTime } from "../../lib/labels";
import { useLocale, useT } from "../../lib/i18n";
import type { OrphanConversation } from "../../transport/types";
import { Collapsible } from "../common/Collapsible";
import { Button } from "../common/Button";
import { askConfirm } from "../common/SystemDialogs";
import { IconDatabase, IconTrash } from "../common/Icons";

/**
 * 老版本软删除残留的转录清理（历史记录页底部）。
 *
 * **这是给升级兜底的，不是日常功能**：删除对话曾经是软删除——只往
 * `conversations.json` 写一个 `deleted` 墓碑，jsonl 原样留在磁盘上。现在删除会真删文件，
 * 但那些旧残骸既不在侧栏里（被墓碑挡着）、也没有任何入口能清掉，于是一直占着空间。
 *
 * 所以：
 * - **一条都没有时整块不渲染**（不是显示一个空面板）：新装或从没用过旧版本的人
 *   永远看不到它，也不该看到；
 * - 默认收起，摘要直接报「几条 · 多大」，收起状态下也能决定要不要展开；
 * - 删除是**不可撤销**的（那是磁盘上唯一的一份历史），必须先 `askConfirm`；
 * - 只处理**已删除墓碑**对应的转录，后端还会再挡一次——界面上的「清理」不是授权，
 *   它只是入口。
 */
export function OrphanTranscripts() {
  const t = useT();
  const locale = useLocale();
  const [items, setItems] = useState<OrphanConversation[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch<{ orphans: OrphanConversation[] }>("/api/conversations/orphans");
      setItems(r.orphans ?? []);
    } catch {
      // 拉不到就当没有：这块是兜底入口，为它弹一条红字反而像出了故障。
      setItems([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** 清掉指定的（空数组 = 全部）。失败项留在列表里，让用户看得见哪条没清掉。 */
  const purge = async (ids: string[]) => {
    setBusy(true);
    setNote(null);
    try {
      const r = await apiFetch<{ purged: string[]; failed?: { id: string; error: string }[] }>(
        "/api/conversations/orphans/purge",
        { method: "POST", body: JSON.stringify({ ids }) },
      );
      const done = r.purged?.length ?? 0;
      const failed = r.failed ?? [];
      if (failed.length > 0) {
        // 逐条说清哪条没成：糊成「清理失败」的话用户不知道该重试哪一条。
        setNote(
          t(
            `清理了 ${done} 条，${failed.length} 条失败：${failed.map((f) => f.error).join("；")}`,
            `Purged ${done}, ${failed.length} failed: ${failed.map((f) => f.error).join("; ")}`,
          ),
        );
      }
      await load();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const askPurgeOne = async (o: OrphanConversation) => {
    const ok = await askConfirm({
      title: t("删除残留转录", "Delete leftover transcript"),
      message: t(
        `「${labelOf(o, t)}」的转录文件（${formatBytes(o.size)}）会从磁盘上删除，不可撤销。`,
        `The transcript of "${labelOf(o, t)}" (${formatBytes(o.size)}) is deleted from disk. This cannot be undone.`,
      ),
      danger: true,
      confirmText: t("删除", "Delete"),
    });
    if (ok) void purge([o.id]);
  };

  const askPurgeAll = async () => {
    const total = items.reduce((n, o) => n + (o.size || 0), 0);
    const ok = await askConfirm({
      title: t("清理全部残留转录", "Delete all leftover transcripts"),
      message: t(
        `这 ${items.length} 份转录共占 ${formatBytes(total)}，会从磁盘上全部删除，不可撤销。`,
        `All ${items.length} transcripts (${formatBytes(total)}) are deleted from disk. This cannot be undone.`,
      ),
      danger: true,
      confirmText: t("全部删除", "Delete all"),
    });
    if (ok) void purge([]);
  };

  // 一条都没有时整块不渲染：这是升级兜底，不是常驻功能。
  if (items.length === 0) return null;

  const total = items.reduce((n, o) => n + (o.size || 0), 0);

  return (
    <div className="mt-4 border-t border-line pt-3">
      <Collapsible
        title={t("残留转录", "Leftover transcripts")}
        icon={<IconDatabase size={13} />}
        summary={t(`${items.length} 份 · ${formatBytes(total)}`, `${items.length} · ${formatBytes(total)}`)}
        tone="muted"
        actions={
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void askPurgeAll()}>
            {t("全部清理", "Clean all")}
          </Button>
        }
      >
        <div className="space-y-2">
          <p className="text-[11px] leading-relaxed text-muted">
            {t(
              "旧版本的「删除对话」只把它从列表里藏起来，转录文件一直留在磁盘上。这里列出那些还占着空间的残骸，删掉不可撤销。",
              "Older versions only hid deleted conversations; their transcripts stayed on disk. These leftovers still take up space — deleting them cannot be undone.",
            )}
          </p>
          {note && <p className="text-[11px] leading-relaxed text-danger">{note}</p>}
          {items.map((o) => (
            <div key={o.id} className="flex items-start gap-2 rounded-lg px-1.5 py-1.5 hover:bg-panel-strong/60">
              <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-panel-strong text-faint">
                <IconDatabase size={12} />
              </span>
              <span className="min-w-0 flex-1" title={o.cwd}>
                <span className="block truncate text-[12px] text-ink">{labelOf(o, t)}</span>
                <span className="mt-0.5 block truncate text-[10px] text-faint">
                  {relativeTime(o.last_active, Date.now(), locale)}
                  {" · "}
                  {formatBytes(o.size)}
                  {o.messages ? ` · ${t(`${o.messages} 条`, `${o.messages} msgs`)}` : ""}
                </span>
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void askPurgeOne(o)}
                className="shrink-0 rounded-md p-1.5 text-muted transition hover:bg-black/5 hover:text-danger disabled:opacity-50"
                aria-label={`${t("删除残留转录", "Delete leftover transcript")} ${labelOf(o, t)}`}
                title={t("删除残留转录", "Delete leftover transcript")}
              >
                <IconTrash size={14} />
              </button>
            </div>
          ))}
        </div>
      </Collapsible>
    </div>
  );
}

/** 行的显示名：墓碑上的标题 > 转录里的标题 > id（残骸至少还能靠 id 对上文件）。 */
function labelOf(o: OrphanConversation, t: (zh: string, en: string) => string): string {
  const title = (o.title || "").trim();
  return title || `${t("已删除的对话", "Deleted conversation")} ${o.id.slice(0, 8)}`;
}
