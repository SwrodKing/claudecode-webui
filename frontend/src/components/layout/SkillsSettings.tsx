// 「设置 → 技能」：claude 的 SKILL.md 管理。
//
// 只做文件层面：个人技能（claude home 下，所有会话可见）与项目技能
// （仓库里的 .claude/skills，随提交共享）。claude.ai 同步来的技能只读列出；
// 插件技能与 bundled 技能的开关不在这里，归 `claude plugin` 与 settings.json。
//
// 改完不需要重启会话：claude 会监听这几个目录，当前会话内即生效。

import { useEffect, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { useSkillsStore } from "../../store/useSkillsStore";
import { useAppStore } from "../../store/useAppStore";
import { initialTarget, workspaceOptions } from "../../lib/workspaceTarget";
import type { SkillEntry, SkillImportResult, SkillScope } from "../../transport/types";
import { Button } from "../common/Button";
import { Select } from "../common/Select";
import { askConfirm } from "../common/SystemDialogs";
import { IconClose, IconDownload, IconPlus, IconRefresh, IconTrash, IconWrench } from "../common/Icons";
import { PageShell } from "./FeaturePage";
import { SETTINGS_PANE_FLEX } from "./settings/SettingsSurface";
import { SkillImportDialog } from "./SkillImportDialog";

/** 新建技能时的骨架：description 是 claude 判断「何时自动加载」的唯一依据。 */
const TEMPLATE = `---
description: 说明这个技能做什么、什么时候该用它。
---

## 步骤

1. 
`;

export function SkillsSettings({
  cwd,
  onClose,
  onOpenSidebar,
}: {
  cwd: string;
  /** 回到对话（整页视图没有遮罩）。 */
  onClose?: () => void;
  /** 移动端抽屉入口。 */
  onOpenSidebar?: () => void;
}) {
  const t = useT();
  const data = useSkillsStore((s) => s.data);
  const doc = useSkillsStore((s) => s.doc);
  const error = useSkillsStore((s) => s.error);
  const busy = useSkillsStore((s) => s.busy);
  const load = useSkillsStore((s) => s.load);
  const read = useSkillsStore((s) => s.read);
  const save = useSkillsStore((s) => s.save);
  const remove = useSkillsStore((s) => s.remove);
  const clearDoc = useSkillsStore((s) => s.clearDoc);
  const setError = useSkillsStore((s) => s.setError);

  // 初值直接取自 store 里还留着的 doc：关掉技能中心再进来时组件会重新挂载，
  // 而 store 是模块级、doc 仍然在。从空串起步的话，页头写着 `/xxx`、编辑区却是
  // 一片空白，并且因为 `draft !== doc.content` 还会误报「未保存」——看起来就像
  // 上次打开的技能被清空了。
  const [draft, setDraft] = useState(() => useSkillsStore.getState().doc?.content ?? "");
  const [creating, setCreating] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [createScope, setCreateScope] = useState<SkillScope>("personal");
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  // 导入完成后弹窗自己关掉，结果落在这里：成功的数量与每条失败原因，
  // 不显示的话「点了导入什么都没发生」和「导失败了」在界面上没有区别。
  const [importNotice, setImportNotice] = useState<{ ok: number; failed: { label: string; error: string }[] } | null>(null);

  const workspaces = useAppStore((s) => s.workspaces);
  const options = workspaceOptions(workspaces);

  // 项目技能长在 <工作区>/.claude/skills 上，写哪个工作区由这里选：
  // 默认取当前对话所属的工作区，用户选过之后就不再被上层 cwd 覆盖。
  // cwd 只是默认值——多工作区下「把技能建到另一个仓库」是常态。
  const [target, setTarget] = useState(() => initialTarget(cwd, workspaces));
  const picked = useRef(false);

  const chooseTarget = (v: string) => {
    picked.current = true;
    setTarget(v);
  };

  useEffect(() => {
    // 用户选过的目标被移除后要回落默认值，否则后续请求会撞 400。
    if (picked.current && workspaces.some((w) => w.path === target)) return;
    setTarget(initialTarget(cwd, workspaces));
  }, [cwd, workspaces, target]);

  useEffect(() => {
    void load(target);
  }, [target, load]);

  const dirty = doc !== null && draft !== doc.content;
  const readOnly = doc?.read_only === true;

  // 「放弃未保存的修改」这个框只有标题会变成一个空壳（Delete 那种标题本身就说明了
  // 后果，这里的标题只说「要不要放弃」，不说放弃的是哪个技能的改动）。正文里点明
  // 技能名与「改了没保存」，用户才知道自己正要丢掉什么。
  const confirmDiscard = (name: string) =>
    askConfirm({
      title: t("放弃未保存的修改？", "Discard unsaved changes?"),
      message: name
        ? t(
            `「${name}」的改动还没有保存，放弃后无法恢复。`,
            `Changes to "${name}" are not saved yet; discarding cannot be undone.`,
          )
        : t("当前改动还没有保存，放弃后不可恢复。", "The current changes are not saved yet; discarding cannot be undone."),
      danger: true,
    });

  const open = async (scope: SkillScope, name: string) => {
    if (dirty && !(await confirmDiscard(doc?.name ?? ""))) return;
    setCreating(false);
    setSavedAt(null);
    const next = await read(scope, name);
    if (next) setDraft(next.content);
  };

  const startCreate = () => {
    clearDoc();
    setCreating(true);
    setNameDraft("");
    setDraft(TEMPLATE);
    setCreateScope("personal");
    setSavedAt(null);
  };

  const cancel = () => {
    setCreating(false);
    setDraft("");
    setNameDraft("");
    clearDoc();
  };

  // 关掉右栏的编辑器（回到「从左边选一个技能」的空态）。
  //
  // 只在**没有**未保存改动时走到这里：改过之后那颗按钮变成「取消」，直接丢弃
  // （见动作行）。所以这里不再问一句——留一个永远不触发的确认分支只会让人以为
  // 「改过也能安全关掉」。要换技能时仍然问（`open` 里的 confirmDiscard），
  // 那是被动丢失，用户没打算放弃。
  const closeDoc = () => {
    setSavedAt(null);
    cancel();
  };

  const submit = async () => {
    const scope: SkillScope = creating ? createScope : doc?.scope ?? "personal";
    const name = creating ? nameDraft.trim() : doc?.name ?? "";
    if (!name) {
      setError(t("先给技能起个名字（会成为 /命令名）", "Give the skill a name first (it becomes the /command)"));
      return;
    }
    if (scope === "project" && !target) {
      setError(t("先选一个工作区，才能建项目技能", "Pick a workspace first to create project skills"));
      return;
    }
    const next = await save(scope, name, draft);
    if (!next) return;
    setDraft(next.content);
    setCreating(false);
    setSavedAt(Date.now());
  };

  const confirmRemove = async () => {
    if (!doc || readOnly) return;
    const ok = await askConfirm({
      title: t(`删除技能「${doc.name}」？`, `Delete skill "${doc.name}"?`),
      message: t("整个技能目录都会被删除，无法撤销。", "The whole skill directory is removed. This cannot be undone."),
      danger: true,
    });
    if (!ok) return;
    if (await remove(doc.scope, doc.name)) {
      setDraft("");
      setSavedAt(null);
    }
  };

  const group = (label: string, hint: string, items: SkillEntry[], scope: SkillScope) => (
    <div className="mb-4">
      <div className="flex items-baseline gap-1.5 px-1">
        <h4 className="text-[11.5px] font-medium text-ink">{label}</h4>
        <span className="text-[10.5px] text-faint">{items.length}</span>
      </div>
      <p className="mt-0.5 px-1 text-[10.5px] leading-relaxed text-faint">{hint}</p>
      {scope === "project" && options.length > 0 && (
        <div className="mt-1.5 px-1">
          <Select ariaLabel={t("项目技能工作区", "Project skills workspace")} value={target} onChange={chooseTarget} options={options} />
        </div>
      )}
      <div className="mt-1.5 space-y-0.5">
        {items.length === 0 ? (
          <p className="px-1 py-1.5 text-[11px] text-faint">{t("暂无", "None")}</p>
        ) : (
          items.map((item) => {
            const active = doc?.scope === item.scope && doc?.name === item.name;
            return (
              <button
                key={`${item.scope}/${item.name}`}
                type="button"
                onClick={() => void open(item.scope, item.name)}
                className={`flex w-full items-start gap-1.5 rounded-lg px-2 py-1.5 text-left transition ${
                  active ? "bg-panel-strong text-ink" : "text-muted hover:bg-black/5 hover:text-ink"
                }`}
              >
                <IconWrench size={13} className={active ? "mt-0.5 shrink-0 text-brand" : "mt-0.5 shrink-0 text-faint"} />
                <span className="min-w-0 flex-1">
                  {/* 只列技能名：description 是给 claude 判断「何时自动加载」用的，
                      在左栏列出来会把列表撑成一面文字墙——三四个技能就占满一屏。
                      正文里的 frontmatter 仍然完整可见。 */}
                  <span className="block truncate font-mono text-[11.5px]" title={item.description || item.name}>
                    {item.name}
                  </span>
                  {item.invalid && <span className="mt-0.5 block text-[10.5px] text-danger">{item.invalid}</span>}
                </span>
                {item.read_only && <span className="shrink-0 rounded bg-black/5 px-1 text-[9.5px] text-faint">{t("只读", "RO")}</span>}
              </button>
            );
          })
        )}
      </div>
      {scope === "project" && !target && (
        <p className="mt-1 px-1 text-[10.5px] text-faint">{t("先选择一个工作区才能管理项目技能", "Pick a workspace to manage project skills")}</p>
      )}
    </div>
  );

  return (
    // 技能页自己渲染 PageShell（与模型 / MCP 页同一套）：三颗整体动作摆在页头右侧，
    // 正文里不再有标题行和那句 SKILL.md 说明——页头已经写着「技能中心」，
    // 说明又把两栏往下压了一截。
    //
    // 正文那层 `SETTINGS_PANE_FLEX` 不带滚动，滚动归下面这个 div：桌面是两栏
    // （左栏自己滚、右栏 textarea 自己滚），所以 `md:overflow-hidden`；移动端是单列，
    // 列表长过一屏、右栏又跟在它下面，**根节点不滚就谁也滚不动**（技能列表那一层
    // 高度等于内容、永远没有溢出，手指划它等于划在一张静态图上）。所以移动端把整页
    // 交给根节点滚、桌面再把这条关掉。
    //
    // `pr-4 md:pr-8` 与左内边距（`SETTINGS_PANE_FLEX` 的 `pl-4 md:pl-8`）完全对称：
    // 桌面这一层 `md:overflow-hidden` 不滚（左右两栏各自滚），没有滚动条要算宽度。
    // 必须给在**滚动容器自己**身上：给在外层就变成「滚动条离面板右沿还有一段空白」，
    // 看着像多画了一条。移动端这层会滚，是 overlay 滚动条（压在内容上 8px），
    // 16px 的右内边距正好容下它，文字不会被压。
    <PageShell
      title={t("技能中心", "Skills")}
      onClose={onClose}
      onOpenSidebar={onOpenSidebar}
      bodyClassName={SETTINGS_PANE_FLEX}
      // 三颗动作摆页头：整页视图没有页脚，钉在正文顶部就是「滚下去之后要翻回来
      // 才能刷新/导入」。与 MCP 页的「添加」、模型页的「保存」同一个位置。
      // 样式统一到一套：刷新 / 导入 是次要动作（描边），新建是主题色主按钮；
      // 尺寸、圆角、图标（13）都走 `Button`，不要在页头手写按钮串。
      //
      // 窄屏只留图标：页头是固定 `h-14` 且不换行，360px 宽里标题 + 三颗带文字的
      // 按钮 + 关闭键放不下，标题会被压成省略号。文字用 `hidden sm:inline` 收掉，
      // 无障碍名改由 `aria-label` 给（图标本身没有可读文本）。
      actions={
        <>
          <Button
            size="sm"
            variant="secondary"
            icon={<IconRefresh size={13} />}
            aria-label={t("刷新", "Refresh")}
            onClick={() => void load(target)}
            disabled={busy}
          >
            <span className="hidden sm:inline">{t("刷新", "Refresh")}</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={<IconDownload size={13} />}
            aria-label={t("导入", "Import")}
            onClick={() => {
              setImportNotice(null);
              setImportOpen(true);
            }}
            disabled={busy}
          >
            <span className="hidden sm:inline">{t("导入", "Import")}</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon={<IconPlus size={13} />}
            aria-label={t("新建", "New")}
            onClick={startCreate}
            disabled={busy}
          >
            <span className="hidden sm:inline">{t("新建", "New")}</span>
          </Button>
        </>
      }
    >
      <div
        data-testid="skills-scroll"
        className="dsh-scroll flex min-h-0 flex-1 flex-col overflow-y-auto pr-4 pb-[calc(env(safe-area-inset-bottom,0px)+16px)] md:overflow-hidden md:pr-8 md:pb-5"
      >
        {error && <p className="mb-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-danger">{error}</p>}
        {importNotice && (
          <div
            className={`mt-2 flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] leading-relaxed ${
              importNotice.failed.length > 0
                ? "border-amber-200 bg-amber-50 text-warn dark:border-amber-900/60 dark:bg-amber-950/30"
                : "border-line bg-panel/60 text-muted"
            }`}
          >
            <div className="min-w-0 flex-1">
              <p>
                {importNotice.ok > 0
                  ? t(`已导入 ${importNotice.ok} 个技能`, `Imported ${importNotice.ok} skill(s)`)
                  : t("没有导入成功", "Nothing was imported")}
                {importNotice.failed.length > 0 ? t(`，${importNotice.failed.length} 个失败`, `, ${importNotice.failed.length} failed`) : ""}
              </p>
              {importNotice.failed.length > 0 && (
                <ul className="mt-0.5 space-y-0.5">
                  {importNotice.failed.map((item, i) => (
                    <li key={`${item.label}-${i}`} className="break-words">
                      {item.label}: <span className="text-danger">{item.error}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <button
              type="button"
              aria-label={t("关闭提示", "Dismiss")}
              onClick={() => setImportNotice(null)}
              className="shrink-0 rounded p-0.5 text-faint transition hover:bg-black/5 hover:text-ink"
            >
              <IconClose size={12} />
            </button>
          </div>
        )}

        {/* 移动端这一层不参与「填满剩余高度」：根节点在滚，给它 flex-1 等于让下面
            那栏被压成 0 高、再把内容溢出到滚动区外面。桌面（md）才恢复两栏的满高布局。 */}
        <div className="mt-3 flex flex-col gap-3 md:min-h-0 md:flex-1 md:flex-row">
          {/* 移动端这一列不设自己的滚动（高度等于内容，永远不溢出）；桌面那栏才有固定
              高度、才需要 `overflow-y-auto`。留一个空的滚动容器在 iOS 上只会让人以为
              「划了没反应」。 */}
          <div className="dsh-scroll shrink-0 pb-4 md:w-[218px] md:overflow-y-auto md:border-r md:border-line md:pr-3">
            {group(t("个人", "Personal"), t("所有会话可见，存在数据目录里", "All sessions, stored in the data dir"), data.personal, "personal")}
            {group(t("项目", "Project"), t("跟着仓库走，可提交共享", "Shipped with the repo, commit to share"), data.project, "project")}
            {data.synced.length > 0 &&
              group(t("claude.ai 同步", "Synced from claude.ai"), t("只读，在 claude.ai 上改", "Read-only, edit on claude.ai"), data.synced, "synced")}
          </div>

          <div className="flex min-w-0 flex-col md:min-h-0 md:flex-1">
            {creating ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    autoFocus
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    placeholder={t("技能名（会成为 /命令名）", "Skill name (becomes /command)")}
                    className="min-w-0 flex-1 rounded-lg border border-line-strong bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-brand/60"
                  />
                  <div className="w-[7.5rem] shrink-0">
                    <Select
                      ariaLabel={t("作用域", "Scope")}
                      value={createScope}
                      onChange={(v) => setCreateScope(v as SkillScope)}
                      options={[
                        { value: "personal", label: t("个人", "Personal") },
                        { value: "project", label: t("项目", "Project") },
                      ]}
                    />
                  </div>
                  {createScope === "project" && (
                    <div className="w-[11rem] shrink-0">
                      <Select
                        ariaLabel={t("目标工作区", "Target workspace")}
                        value={target}
                        onChange={chooseTarget}
                        options={options}
                        placeholder={t("先选工作区", "Pick a workspace")}
                      />
                    </div>
                  )}
                </div>
                {createScope === "project" && (
                  <p className="mt-1 truncate font-mono text-[10.5px] text-faint" title={target ? `${target}/.claude/skills` : ""}>
                    {target
                      ? t(`写入 ${target}/.claude/skills`, `Writes to ${target}/.claude/skills`)
                      : t("先选一个工作区，才能建项目技能", "Pick a workspace first to create project skills")}
                  </p>
                )}
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  spellCheck={false}
                  className="dsh-scroll mt-2 min-h-[220px] flex-1 resize-none rounded-lg border border-line-strong bg-canvas p-2.5 font-mono text-[11.5px] leading-relaxed text-ink outline-none focus:border-brand/60"
                />
                <div className="mt-2 flex items-center gap-2">
                  <Button size="sm" variant="primary" onClick={() => void submit()} disabled={busy || !nameDraft.trim()}>
                    {t("创建", "Create")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={cancel}>
                    {t("取消", "Cancel")}
                  </Button>
                </div>
              </>
            ) : doc ? (
              <>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-mono text-[12.5px] font-medium text-ink">/{doc.name}</span>
                  <span className="text-[10.5px] text-faint">
                    {doc.scope === "personal" ? t("个人", "Personal") : doc.scope === "project" ? t("项目", "Project") : t("同步", "Synced")}
                  </span>
                  <span className="truncate font-mono text-[10.5px] text-faint" title={doc.path}>
                    {doc.path}
                  </span>
                  <span className="ml-auto text-[10.5px] text-faint">
                    {busy ? t("保存中…", "Saving…") : dirty ? t("未保存", "Unsaved") : savedAt ? t("已保存", "Saved") : ""}
                  </span>
                </div>
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  readOnly={readOnly}
                  spellCheck={false}
                  className="dsh-scroll mt-2 min-h-[220px] flex-1 resize-none rounded-lg border border-line-strong bg-canvas p-2.5 font-mono text-[11.5px] leading-relaxed text-ink outline-none focus:border-brand/60 read-only:opacity-70"
                />
                <div className="mt-2 flex items-center gap-2">
                  <Button size="sm" variant="primary" onClick={() => void submit()} disabled={busy || readOnly || !dirty}>
                    {t("保存", "Save")}
                  </Button>
                  {!readOnly && (
                    <Button size="sm" variant="ghost" icon={<IconTrash size={13} />} onClick={() => void confirmRemove()} disabled={busy}>
                      {t("删除", "Delete")}
                    </Button>
                  )}
                  {/* 打开技能后要有退出去的地方：这里原先只有保存/删除，读完想收起编辑器
                      只能去点左边别的技能，或者整页退出去再进来。
                      按钮跟着「有没有动过」变：没改是「关闭」（读一眼就走），改过了是
                      「取消」（意思是要丢掉这些改动）。改过时不再套一层确认框——按钮本身
                      已经说清了会发生什么，再问一遍就是让人点两次。 */}
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconClose size={13} />}
                    onClick={() => (dirty ? cancel() : closeDoc())}
                  >
                    {dirty ? t("取消", "Cancel") : t("关闭", "Close")}
                  </Button>
                  <span className="ml-auto text-[10.5px] text-faint">{readOnly ? t("该来源只读", "Read-only source") : ""}</span>
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-line-strong px-6 py-10 text-center">
                <IconWrench size={18} className="text-faint" />
                <p className="text-[12px] text-muted">{t("从左边选一个技能，或新建一个", "Pick a skill on the left, or create one")}</p>
                <p className="max-w-sm text-[10.5px] leading-relaxed text-faint">
                  {t("个人技能对所有会话生效；项目技能跟着仓库走。", "Personal skills apply to every session; project skills travel with the repo.")}
                </p>
              </div>
            )}
          </div>
        </div>
        <SkillImportDialog
          open={importOpen}
          onClose={() => setImportOpen(false)}
          onImported={(results: SkillImportResult[]) => {
            setImportNotice({
              ok: results.filter((r) => r.ok).length,
              failed: results
                .filter((r) => !r.ok)
                .map((r) => ({ label: r.name || r.path || t("未知技能", "Unknown skill"), error: r.error || t("未知原因", "Unknown error") })),
            });
          }}
          target={target}
          onTargetChange={chooseTarget}
          existing={{
            personal: data.personal.map((s) => s.name),
            project: data.project.map((s) => s.name),
          }}
          workspaces={workspaces}
        />
      </div>
    </PageShell>
  );
}
