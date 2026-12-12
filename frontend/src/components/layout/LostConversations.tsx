import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../../lib/runtime";
import { relativeTime } from "../../lib/labels";
import { useLocale, useT } from "../../lib/i18n";
import type { LostConversation } from "../../transport/types";
import { Collapsible } from "../common/Collapsible";
import { Button } from "../common/Button";
import { askConfirm } from "../common/SystemDialogs";
import { IconDatabase, IconTrash } from "../common/Icons";

/**
 * 「记录还在、转录已经没了」的空壳对话清理（历史记录页底部）。
 *
 * **与 `OrphanTranscripts` 方向相反，别合并**：
 * - `OrphanTranscripts`：老版本软删除留下的**文件**（记录已删、转录还在）；
 * - 本组件：claude 自己的保留期清理留下的**记录**（转录已删、记录还在）。
 *   清的时候只删 `conversations.json` 里的那一行，**绝不碰磁盘**——判据就是
 *   「转录不存在」，万一判错了，少一行记录是可恢复的，删文件不是。
 *
 * 这些东西是自动出现的：CLI 按转录文件的 mtime 删旧 jsonl（`cleanupPeriodDays`），
 * 而 `conversations.json` 不归它管。实测一次清理留下 567 条。
 *
 * **两类都在这里收**（第一版只列「无标题」的，漏了 294 条）：
 *   - 普通记录：转录被清理掉、记录原样留着——有标题的和没标题的都算；
 *   - 已删除墓碑：用户当年删过、转录也早没了。`OrphanTranscripts` 要求「转录还在」
 *     才列（它要删文件），所以这些**一条都不在那儿出现**，只能靠这里。
 *
 * 所以：
 * - **一条都没有时整块不渲染**（新装的人永远看不到）；
 * - 默认收起，摘要报「几条」；
 * - **只删记录，绝不碰磁盘**：判据就是「转录不存在」，后端在落地的每一行还会
 *   再过一次 `history.TranscriptExists`——判错了少一行记录可恢复，删文件不可撤销。
 */
export function LostConversations() {
  const t = useT();
  const locale = useLocale();
  const [items, setItems] = useState<LostConversation[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch<{ lost: LostConversation[] }>("/api/conversations/lost");
      setItems(r.lost ?? []);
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
        "/api/conversations/lost/purge",
        { method: "POST", body: JSON.stringify({ ids }) },
      );
      const done = r.purged?.length ?? 0;
      const failed = r.failed ?? [];
      if (failed.length > 0) {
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

  const askPurgeAll = async () => {
    const ok = await askConfirm({
      title: t("清理空壳对话记录", "Clean up empty records"),
      message: t(
        `这 ${items.length} 条记录的转录已被 claude 按保留期清理掉（其中 ${items.filter((o) => !o.title?.trim()).length} 条连标题都没有）。清理只删除这些记录，不会碰磁盘上的任何文件。`,
        `The transcripts of these ${items.length} conversations were removed by claude's retention policy. Cleaning removes these records and touches no file on disk.`,
      ),
      confirmText: t("清理记录", "Clean up"),
    });
    if (ok) void purge([]);
  };

  // 一条都没有时整块不渲染：这不是常驻功能。
  if (items.length === 0) return null;

  return (
    <div className="mt-4 border-t border-line pt-3">
      <Collapsible
        title={t("空壳对话记录", "Empty conversation records")}
        icon={<IconDatabase size={13} />}
        summary={t(`${items.length} 条`, `${items.length}`)}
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
              "claude 会按「转录保留期」清理旧对话，而这些对话的记录还留在列表里——打开只会看到空页。清理只删除记录，磁盘上没有可删的文件。",
              "claude removes old conversations per its transcript retention, but their records stay in the list and open to a blank page. Cleaning removes only the records; there is nothing on disk to delete.",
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
                  {o.archived ? ` · ${t("已归档", "archived")}` : ""}
                  {o.deleted ? ` · ${t("已删除过", "deleted")}` : ""}
                </span>
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void purge([o.id])}
                className="shrink-0 rounded-md p-1.5 text-muted transition hover:bg-black/5 hover:text-danger disabled:opacity-50"
                aria-label={`${t("清理空壳记录", "Remove empty record")} ${labelOf(o, t)}`}
                title={t("清理空壳记录", "Remove empty record")}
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

/**
 * 行的显示名：优先用记录上的标题（用户改过名 / 自动生成的都在这里），
 * 没有才退到「新对话 + id 前 8 位」。
 *
 * **一定要显示标题**：这一页现在把「有标题的空壳」也列进来了，用统一的
 * 「新对话」会让人以为那是一堆没名字的残骸，从而不敢点清理。
 */
function labelOf(o: LostConversation, t: (zh: string, en: string) => string): string {
  const title = (o.title || "").trim();
  if (title) return title;
  return `${t("新对话", "New conversation")} ${o.id.slice(0, 8)}`;
}
