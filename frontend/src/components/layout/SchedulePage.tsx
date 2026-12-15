// 「自动化任务」页（侧栏功能区的一整页视图）：列表 + 新建/编辑弹窗 + 运行记录。
//
// 参考 DSH 的自动化任务页，但按本项目的约定收敛：列表是整页，编辑是一个**弹窗**
// （与 BOT 页的「添加机器人」同一个形状：Dialog + 表单 + 页脚保存）。原来是整页
// 两态，改弹窗的理由与 BOT 一样——编辑器有七八项设置，整页切换会让「改一项再回去
// 看列表」变成两次页面跳转。
//
// 数据在 useScheduleStore，规则文案在 lib/scheduleRule，组件只管排布与本地草稿。
// 时间规则走引导式控件 + 自定义 cron；时区固定用浏览器时区（后端按 IANA 解释）。
//
// **会话设置（模型 / 推理 / 权限 / 模式）是逐任务的**，与 BOT 的 `BotDefaults`
// 同一个形状与理由：定时任务投递时没有人看着，这几项必须在建任务时定下来，
// 否则它跟着全局默认漂，改一次设置所有任务一起变。
import { useEffect, useMemo, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useScheduleStore } from "../../store/useScheduleStore";
import { useLocale, useT } from "../../lib/i18n";
import {
  RULE_KINDS,
  defaultRule,
  ruleSummary,
  statusLabel,
  targetLabel,
  toLocalInputValue,
  toRFC3339,
  weekdayLabel,
  weekdayOptions,
  type RuleKind,
} from "../../lib/scheduleRule";
import { conversationTitle, permissionLabel } from "../../lib/labels";
import { workspaceNameFor } from "../../lib/conversations";
import {
  EFFORT_DEFAULT,
  effortChoices,
  effortName,
  findOption,
  modelOptionsFromSettings,
} from "../../lib/providerForm";
import { isDangerousPermissionMode, permissionModeOptionsFor } from "../../lib/permissionModes";
import type {
  ScheduleDelivery,
  ScheduleRule,
  ScheduleSettings,
  ScheduleTask,
  ScheduleTarget,
  Selection,
} from "../../transport/types";
import { PageShell } from "./FeaturePage";
import { Button } from "../common/Button";
import { Dialog } from "../common/Dialog";
import { Select } from "../common/Select";
import { DateTimeInput } from "../common/DateTimeInput";
import { TimeInput } from "../common/TimeInput";
import { askConfirm } from "../common/SystemDialogs";
import { ConversationPicker } from "./ConversationPicker";
import { IconAlert, IconChat, IconPlus, IconRefresh, IconTrash } from "../common/Icons";
import { SETTINGS_INPUT } from "./settings/Section";

interface Props {
  /** 回到对话（整页视图没有遮罩，关闭就是回对话区）。 */
  onClose: () => void;
  /** 移动端抽屉入口：整页视图会把对话区的页头一起盖掉。 */
  onOpenSidebar?: () => void;
}

interface Draft {
  id?: string;
  name: string;
  prompt: string;
  workspace: string;
  targetKind: ScheduleTarget["kind"];
  conversationId: string;
  rule: ScheduleRule;
  settings: ScheduleSettings;
  /** 编辑时后端那一版的时间戳（乐观并发）。 */
  expected?: string;
}

function draftOf(task: ScheduleTask): Draft {
  return {
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    workspace: task.workspace,
    targetKind: task.target.kind,
    conversationId: task.target.conversation_id ?? "",
    rule: task.rule,
    settings: task.settings ?? {},
    expected: task.updated_at,
  };
}

function emptyDraft(workspace: string): Draft {
  return {
    name: "",
    prompt: "",
    workspace,
    targetKind: "new-reuse",
    conversationId: "",
    rule: defaultRule("daily"),
    settings: {},
  };
}

export function SchedulePage({ onClose, onOpenSidebar }: Props) {
  const t = useT();
  const locale = useLocale();
  const workspaces = useAppStore((s) => s.workspaces);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const openConversation = useAppStore((s) => s.openConversation);
  const settings = useAppStore((s) => s.settings);

  const tasks = useScheduleStore((s) => s.tasks);
  const error = useScheduleStore((s) => s.error);
  const loading = useScheduleStore((s) => s.loading);
  const saving = useScheduleStore((s) => s.saving);
  const load = useScheduleStore((s) => s.load);
  const save = useScheduleStore((s) => s.save);
  const action = useScheduleStore((s) => s.action);
  const remove = useScheduleStore((s) => s.remove);
  const setError = useScheduleStore((s) => s.setError);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [deliveries, setDeliveries] = useState<ScheduleDelivery[]>([]);
  /**
   * 表单校验错误单独放：store 的 `error` 是「接口报错」，而 `load()` 成功就会把它清空
   * （`save`/`action`/`remove` 每个动作都会调一次），拿它显示「名称不能为空」会被下一次
   * 刷新抹掉，反过来也会让接口错误混进表单里。
   */
  const [formError, setFormError] = useState<string | null>(null);
  const fetchDeliveries = useScheduleStore((s) => s.deliveries);

  // 页面挂载即进入：每次进来都是一份干净的列表（离开时组件卸载，草稿不跨次残留）。
  useEffect(() => {
    void load();
  }, [load]);

  // 切回前台 / 窗口重新获得焦点时补拉一次：系统通道在页面隐藏（手机锁屏、切走 App）
  // 期间可能错过推送（`schedules.changed` 不补发），回来时要追上。
  // 与 `ConnectorSettings` 同一条（`visibilitychange` 也要挂：移动端 WebView 切回来
  // 不一定有 `focus` 事件）。
  useEffect(() => {
    const refresh = () => void load();
    const onVis = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [load]);

  // 打开一条已有任务时把它的投递记录也取回来（分页在接口里，这里只取最近一批）。
  //
  // 依赖里带 `tasks`：别的设备改了 / 到点投递记账之后 `schedules.changed` 会重拉
  // 任务列表，但投递记录是组件本地 state——不跟着重拉的话，开着编辑器看到的
  // 「运行记录」还是打开那一刻的旧一份。
  useEffect(() => {
    if (!draft?.id) {
      setDeliveries([]);
      return;
    }
    let alive = true;
    void fetchDeliveries(draft.id).then((list) => {
      if (alive) setDeliveries(list);
    });
    return () => {
      alive = false;
    };
  }, [draft?.id, tasks, fetchDeliveries]);

  // 下拉里只显示**工作区名**（完整路径进选项的 hint 悬浮说明不需要——`Select`
  // 的触发器与菜单都只放一行，路径会把它撑成省略号）。`name` 是用户在侧栏配的名字，
  // 没配时退回目录名。
  const workspaceOptions = useMemo(() => {
    const list = Array.isArray(workspaces) ? workspaces : [];
    if (list.length === 0) {
      return [{ value: currentWorkspace, label: workspaceNameFor(currentWorkspace, list) }];
    }
    return list.map((w) => ({ value: w.path, label: w.name || workspaceNameFor(w.path, list) }));
  }, [workspaces, currentWorkspace]);

  const modelOptions = useMemo(() => modelOptionsFromSettings(settings), [settings]);

  const startNew = () => {
    const ws = workspaceOptions[0]?.value ?? currentWorkspace;
    setDraft(emptyDraft(ws));
    setError(null);
    setFormError(null);
  };

  const closeEditor = () => {
    setDraft(null);
    setFormError(null);
  };

  const submit = async () => {
    if (!draft) return;
    if (!draft.name.trim() || !draft.prompt.trim()) {
      setFormError(t("任务名称和内容都不能为空。", "Name and instruction are required."));
      return;
    }
    // 每周任务一天都没选：后端会拒绝（「每周任务要选至少一天」），在这里先说清楚。
    if (draft.rule.kind === "weekly" && (draft.rule.weekdays ?? []).length === 0) {
      setFormError(t("每周任务至少要选一天。", "Pick at least one day for a weekly schedule."));
      return;
    }
    // 选了「指定对话」却没挑：后端会拒绝，但错误条离这一行很远，不如先说。
    if (draft.targetKind === "conversation" && !draft.conversationId) {
      setFormError(t("执行位置选了「指定对话」，先选一条对话。", "Pick a conversation for “Existing chat”."));
      return;
    }
    setFormError(null);
    // 「指定对话」不提交会话设置：那几项对它不生效（投递时沿用对话自己那份，
    // 见后端 DeliverScheduledTask），存下来只会在列表摘要与 schedule_list 里
    // 写出一份假的设置。草稿里留着它们只是为了用户切回「新建对话」时不丢。
    const payloadSettings = draft.targetKind === "conversation" ? {} : draft.settings;
    const saved = await save({
      id: draft.id,
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      workspace: draft.workspace,
      target: { kind: draft.targetKind, conversation_id: draft.conversationId || undefined },
      rule: draft.rule,
      settings: payloadSettings,
      expected_updated_at: draft.expected,
    });
    if (saved) {
      // 保存成功就退出弹窗：列表里那一行已经能看到改动了，留在弹窗里只会让人
      // 以为「还没保存」。
      setDraft(null);
    }
  };

  const runNow = async () => {
    if (!draft?.id) return;
    await action(draft.id, "run");
  };

  const togglePause = async () => {
    if (!draft?.id) return;
    const cur = tasks.find((x) => x.id === draft.id);
    if (!cur) return;
    const ok = await action(draft.id, cur.status === "active" ? "pause" : "resume");
    if (ok) {
      const next = useScheduleStore.getState().tasks.find((x) => x.id === draft.id);
      if (next) setDraft(draftOf(next));
    }
  };

  const removeTask = async () => {
    if (!draft?.id) return;
    const ok = await askConfirm({
      title: t("删除自动化任务", "Delete automation"),
      message: t("删除后不再投递，运行记录也一并移除；已经投进对话的消息不受影响。", "It stops running and its delivery records are removed; messages already sent stay in their chats."),
      danger: true,
      confirmText: t("删除", "Delete"),
    });
    if (!ok) return;
    if (await remove(draft.id)) setDraft(null);
  };

  const current = draft?.id ? tasks.find((x) => x.id === draft.id) : undefined;

  return (
    <PageShell
      title={t("自动化任务", "Automations")}
      onClose={onClose}
      onOpenSidebar={onOpenSidebar}
      actions={
        <>
          {/* 手动刷新是兜底（系统通道的 `schedules.changed` 才是主路）：断线期间、
              推送没到、或者用户就是想确认一下时有个入口。与 BOT 页同一颗按钮。 */}
          <Button
            variant="secondary"
            size="sm"
            icon={<IconRefresh size={14} />}
            onClick={() => void load()}
            disabled={loading}
          >
            {t("刷新", "Refresh")}
          </Button>
          <Button variant="primary" size="sm" onClick={startNew} icon={<IconPlus size={13} />}>
            {t("新建", "New")}
          </Button>
        </>
      }
      bodyClassName="dsh-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-[calc(env(safe-area-inset-bottom,0px)+16px)] pt-4 md:px-8 md:pb-6 md:pt-5"
    >
      {error && (
        <p className="mb-2 rounded-lg bg-rose-50 px-3 py-2 text-[11.5px] text-danger dark:bg-rose-950/30">
          {error}
        </p>
      )}

      <TaskList
        tasks={tasks}
        emptyText={t("还没有自动化任务。点右上角「新建」，或直接让 Claude 帮你建一条。", "No automations yet. Create one, or ask Claude to do it.")}
        onPick={(task) => {
          setDraft(draftOf(task));
          setError(null);
          setFormError(null);
        }}
        nextRunText={(task) => nextRunText(task, locale, t)}
        // 「指定对话」不列会话设置：那几项对它不生效（投递时沿用对话自己那份），
        // 列出来等于告诉用户「这条任务按仅查看跑」。
        settingsText={(task) =>
          task.target.kind === "conversation" ? "" : settingsSummary(task.settings, settings?.sandbox_enabled ?? true, locale)
        }
      />

      <Dialog
        open={draft !== null}
        onClose={closeEditor}
        title={draft?.id ? t("编辑自动化任务", "Edit automation") : t("新建自动化任务", "New automation")}
        label={draft?.id ? t("编辑自动化任务", "Edit automation") : t("新建自动化任务", "New automation")}
        size="md"
        // **必须有横向内边距**：Dialog 的 body 默认没有 padding（见 Dialog.tsx 的注释），
        // 不给的话输入框会一路铺到面板边沿，框线和弹窗边框重合（BOT 页踩过）。
        bodyClassName="px-4 py-3.5"
        footer={
          <div className="flex flex-wrap items-center gap-2">
            {draft?.id && (
              <>
                <Button variant="ghost" size="sm" onClick={() => void runNow()}>
                  {t("立即执行", "Run now")}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void togglePause()}>
                  {current?.status === "active" ? t("暂停", "Pause") : t("恢复", "Resume")}
                </Button>
                <button
                  type="button"
                  onClick={() => void removeTask()}
                  className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] text-danger hover:bg-rose-50 dark:hover:bg-rose-950/30"
                >
                  <IconTrash size={13} />
                  {t("删除", "Delete")}
                </button>
              </>
            )}
            <div className="ml-auto flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={closeEditor}>
                {t("取消", "Cancel")}
              </Button>
              <Button variant="primary" size="sm" onClick={() => void submit()} disabled={saving}>
                {saving ? t("保存中…", "Saving…") : draft?.id ? t("保存", "Save") : t("创建", "Create")}
              </Button>
            </div>
          </div>
        }
      >
        {draft && (
          <Editor
            draft={draft}
            onChange={setDraft}
            workspaceOptions={workspaceOptions}
            modelOptions={modelOptions}
            globalSelected={settings?.selected}
            sandboxEnabled={settings?.sandbox_enabled ?? true}
            deliveries={deliveries}
            formError={formError}
            onOpenConversation={(id) => {
              // 与历史记录页同一条规矩：打开了才回对话区。失败（目录未授权 / 会话起不来）
              // 就留在这一页，原因由 store 的错误条说，别把人扔到一个空白的对话区。
              void openConversation(id).then((ok) => {
                if (ok) onClose();
              });
            }}
            locale={locale}
          />
        )}
      </Dialog>
    </PageShell>
  );
}

function nextRunText(task: ScheduleTask, locale: "zh" | "en", t: (zh: string, en?: string) => string): string {
  if (task.status === "ended") return statusLabel("ended", t);
  if (task.status === "paused") return statusLabel("paused", t);
  if (!task.next_run) return "";
  const d = new Date(task.next_run);
  if (Number.isNaN(d.getTime())) return "";
  return t(`下次 ${d.toLocaleString(locale === "zh" ? "zh-CN" : "en-US", { hour12: false })}`, `Next ${d.toLocaleString("en-US", { hour12: false })}`);
}

/**
 * 列表行上的会话设置摘要。
 *
 * 只列**显式设过的**项：全空的含义是「跟随全局默认」，把三个「默认」并排摆出来
 * 等于什么都没说，还会把规则摘要挤成省略号。
 */
function settingsSummary(
  s: ScheduleSettings | undefined,
  sandboxEnabled: boolean,
  locale: "zh" | "en",
): string {
  const parts: string[] = [];
  if (s?.model) parts.push(s.effort ? `${s.model} (${effortName(s.effort)})` : s.model);
  if (s?.permission_mode) parts.push(permissionLabel(s.permission_mode, locale, sandboxEnabled));
  if (s?.mode === "minimal") parts.push(locale === "en" ? "Minimal" : "极简");
  else if (s?.mode === "chat") parts.push(locale === "en" ? "Chat" : "聊天");
  return parts.join(" · ");
}

interface ListProps {
  tasks: ScheduleTask[];
  emptyText: string;
  onPick: (task: ScheduleTask) => void;
  nextRunText: (task: ScheduleTask) => string;
  settingsText: (task: ScheduleTask) => string;
}

function TaskList({ tasks, emptyText, onPick, nextRunText, settingsText }: ListProps) {
  const t = useT();
  const locale = useLocale() === "en" ? "en" : "zh";
  if (tasks.length === 0) {
    return <p className="px-1 py-8 text-center text-[12px] text-muted">{emptyText}</p>;
  }
  return (
    <ul className="space-y-1.5">
      {tasks.map((task) => {
        const extra = settingsText(task);
        return (
          <li key={task.id}>
            <button
              type="button"
              onClick={() => onPick(task)}
              className="flex w-full flex-col gap-1 rounded-xl border border-line bg-canvas px-3 py-2.5 text-left hover:border-line-strong hover:bg-panel-strong/60"
            >
              <span className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{task.name}</span>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] ${statusClass(task.status)}`}>
                  {statusLabel(task.status, t)}
                </span>
              </span>
              <span className="flex items-center gap-2 text-[11px] text-muted">
                <span className="shrink-0">{ruleSummary(task.rule, t, locale)}</span>
                <span className="min-w-0 truncate text-faint">{nextRunText(task)}</span>
                <span className="ml-auto shrink-0 text-faint">{targetLabel(task.target.kind, t)}</span>
              </span>
              {extra && <span className="truncate text-[10.5px] text-faint">{extra}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function statusClass(status: ScheduleTask["status"]): string {
  switch (status) {
    case "active":
      return "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300";
    case "paused":
      return "bg-amber-50 text-warn dark:bg-amber-950/30";
    case "ended":
      return "bg-panel-strong text-muted";
  }
}

interface EditorProps {
  draft: Draft;
  onChange: (d: Draft) => void;
  workspaceOptions: { value: string; label: string }[];
  modelOptions: ReturnType<typeof modelOptionsFromSettings>;
  /** 设置页里选中的模型：任务没单独指定模型时，用的就是它。 */
  globalSelected: Selection | undefined;
  sandboxEnabled: boolean;
  deliveries: ScheduleDelivery[];
  formError: string | null;
  onOpenConversation: (id: string) => void;
  locale: "zh" | "en";
}

function Editor({
  draft,
  onChange,
  workspaceOptions,
  modelOptions,
  globalSelected,
  sandboxEnabled,
  deliveries,
  formError,
  onOpenConversation,
  locale,
}: EditorProps) {
  const t = useT();
  const patch = (p: Partial<Draft>) => onChange({ ...draft, ...p });
  const patchRule = (p: Partial<ScheduleRule>) => onChange({ ...draft, rule: { ...draft.rule, ...p } });
  const patchSettings = (p: Partial<ScheduleSettings>) =>
    onChange({ ...draft, settings: { ...draft.settings, ...p } });

  // 执行位置 = 指定对话：选中的那条从 store 的列表里查（标题 / 目录都要显示）。
  //
  // **查不到也要能显示「已选了一条」**：那条对话可能已被归档（列表里没有了），
  // 这时按钮上写 id，用户能看出来「这里绑着一条已经不在列表里的对话」，
  // 而不是一片空白让他以为没选。
  const conversations = useAppStore((st) => st.conversations);
  const workspaces = useAppStore((st) => st.workspaces);
  const authorizeWorkspace = useAppStore((st) => st.authorizeWorkspace);
  const [picking, setPicking] = useState(false);
  const picked = draft.conversationId ? conversations.find((c) => c.id === draft.conversationId) : undefined;
  const pickedTitle = picked
    ? conversationTitle(picked.title, undefined, locale, picked.messages)
    : draft.conversationId;
  // 界面上显示**工作区名**而不是绝对路径（`/vol1/@appshare/...` 那种路径一长就把
  // 整行占满，而用户认的是「这个任务跑在哪个工作区」）。完整路径留进 `title` 悬浮。
  const workspaceLabel = workspaceNameFor(draft.workspace, Array.isArray(workspaces) ? workspaces : []);

  // 工作区下拉要能显示「当前选中的这个目录」，即使它不在授权列表里。
  //
  // 选一条对话时我们把工作区对齐到它的 cwd，而那条对话的目录可能还没授权（用户从
  // 别的设备建的）。不在选项里的话下拉会显示成空白——用户看不到「保存会 403」的
  // 原因，只看到一颗空控件。补进去之后界面说的是实话：这个目录不在授权列表里，
  // 用户能看见它是哪个、也能自己换。
  const mergedWorkspaceOptions = useMemo(() => {
    const cur = draft.workspace;
    if (!cur || workspaceOptions.some((o) => o.value === cur)) return workspaceOptions;
    const name = workspaceNameFor(cur, Array.isArray(workspaces) ? workspaces : []);
    return [{ value: cur, label: t(`${name}（未授权）`, `${name} (not authorized)`) }, ...workspaceOptions];
  }, [draft.workspace, workspaceOptions, workspaces, t]);

  // 「添加为工作区」：与历史记录页同一条路（探测 → 飞牛授权 → 登记 → 刷新列表）。
  const [authorizing, setAuthorizing] = useState(false);
  const authorizePicked = async () => {
    if (!draft.workspace) return;
    setAuthorizing(true);
    try {
      await authorizeWorkspace(draft.workspace);
    } finally {
      setAuthorizing(false);
    }
  };

  const s = draft.settings;
  // 推理等级跟「这条任务实际会用哪个模型」走：显式选了模型就用它，没选就是全局默认
  // 那一个（与投递时一致）。与 BOT 页同一条判据——只在显式选过模型时才渲染这一行的话，
  // 「跟随设置里的默认」时整行消失，用户根本找不到默认推理等级在哪设。
  const modelKey = s.model ? `${s.provider ?? ""}/${s.model}` : "";
  const selected = s.model
    ? findOption(modelOptions, s.provider ?? "", s.model)
    : findOption(modelOptions, globalSelected?.provider ?? "", globalSelected?.model ?? "");
  const efforts = effortChoices(selected?.spec);
  const globalEffort = globalSelected?.effort ?? EFFORT_DEFAULT;
  const permModes = permissionModeOptionsFor(s.permission_mode ?? "", sandboxEnabled);

  return (
    <div className="space-y-3">
      {formError && (
        <p className="rounded-lg bg-rose-50 px-3 py-2 text-[11.5px] text-danger dark:bg-rose-950/30">{formError}</p>
      )}

      <label className="block">
        <span className="mb-1 block text-[11px] text-muted">{t("任务名称", "Name")}</span>
        <input
          value={draft.name}
          onChange={(e) => patch({ name: e.target.value })}
          className={`${SETTINGS_INPUT} w-full`}
          placeholder={t("例如：每日巡检", "e.g. Daily check")}
        />
      </label>

      <label className="block">
        <span className="mb-1 block text-[11px] text-muted">{t("任务内容", "Instruction")}</span>
        <textarea
          value={draft.prompt}
          onChange={(e) => patch({ prompt: e.target.value })}
          rows={4}
          className={`${SETTINGS_INPUT} w-full resize-y leading-relaxed`}
          placeholder={t("到点后发给 Claude 的那句话", "What Claude should do when it fires")}
        />
      </label>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <span className="mb-1 block text-[11px] text-muted">{t("执行位置", "Runs in")}</span>
          {/* **不能用 `<label>`**：里面有一颗「选择对话」按钮，label 会把点它转发给
              第一个 labelable 后代（与上面「时间」那一行同一个坑）。 */}
          <Select
            value={draft.targetKind}
            onChange={(v) => {
              const kind = v as ScheduleTarget["kind"];
              // 换离开「指定对话」时清掉 id：留着它会让任务带一个界面上看不见的目标，
              // 下次切回来又冒出一条用户早就不想要的旧对话。
              if (kind !== "conversation") patch({ targetKind: kind, conversationId: "" });
              else patch({ targetKind: kind });
            }}
            ariaLabel={t("执行位置", "Runs in")}
            options={[
              { value: "new-reuse", label: targetLabel("new-reuse", t) },
              { value: "new-each", label: targetLabel("new-each", t) },
              { value: "conversation", label: targetLabel("conversation", t) },
            ]}
          />
          {/* 选了「指定对话」才出现这一行：平时它只是一个更长的下拉，
              多出来的按钮会让人以为执行位置有两种选法。 */}
          {draft.targetKind === "conversation" && (
            <button
              type="button"
              onClick={() => setPicking(true)}
              className="mt-1 flex w-full items-center gap-1.5 rounded-lg border border-line-strong px-2.5 py-1.5 text-left text-[12px] text-ink hover:bg-panel-strong"
            >
              <IconChat size={13} className="shrink-0 text-muted" />
              <span className={`min-w-0 flex-1 truncate ${picked ? "" : "text-faint"}`}>
                {picked ? pickedTitle : t("选择一条对话…", "Pick a conversation…")}
              </span>
            </button>
          )}
        </div>
        {/* 选了「指定对话」时**不给工作区下拉**：对话属于它自己的目录，工作区就是它，
            摆一个能选别的值的控件等于邀请用户造一条「对话与工作区对不上」的任务——
            后端会拒绝保存（`--resume` 按 cwd 找转录）。改成只读展示，让「为什么不能改」
            自己说出来。 */}
        {draft.targetKind === "conversation" ? (
          <div className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("关联工作区", "Workspace")}</span>
            <div className="flex w-full items-center rounded-lg border border-line bg-panel/60 px-2.5 py-1.5 text-[12.5px] text-ink-2">
              <span className="min-w-0 flex-1 truncate" title={draft.workspace}>
                {draft.workspace
                  ? workspaceLabel
                  : t("选好对话后自动确定", "Set once you pick a conversation")}
              </span>
            </div>
            {/* 目录还没授权时保存会 403（后端 `ensureCwdAuthorizedReal`）。这里先说，
                并给一个直接入口：光说「会被拒绝」等于把用户堵在这儿——他得自己猜到
                去侧栏加工作区。授权走的是与历史记录页同一条 `authorizeWorkspace`
                （探测 → 飞牛授权 → 登记），不要在这里另写一套。 */}
            {draft.workspace && !workspaceOptions.some((o) => o.value === draft.workspace) && (
              <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10.5px] text-warn">
                <IconAlert size={12} className="mt-0.5 shrink-0" />
                {t("这个目录还没添加为工作区。", "This folder isn't an authorized workspace yet.")}
                <button
                  type="button"
                  disabled={authorizing}
                  onClick={() => void authorizePicked()}
                  className="rounded-md px-1.5 py-0.5 font-medium text-brand hover:bg-brand-soft disabled:opacity-50"
                >
                  {authorizing ? t("添加中…", "Adding…") : t("添加为工作区", "Add it")}
                </button>
              </p>
            )}
          </div>
        ) : (
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("关联工作区", "Workspace")}</span>
            <Select
              value={draft.workspace}
              onChange={(v) => patch({ workspace: v })}
              ariaLabel={t("关联工作区", "Workspace")}
              options={mergedWorkspaceOptions}
            />
          </label>
        )}
      </div>

      <div>
        <span className="mb-1 block text-[11px] text-muted">{t("运行时间", "Schedule")}</span>
        <div className="space-y-2 rounded-xl border border-line bg-panel/50 p-2.5">
          <Select
            value={draft.rule.kind}
            onChange={(v) => patch({ rule: defaultRule(v as RuleKind) })}
            ariaLabel={t("运行时间", "Schedule")}
            options={RULE_KINDS.map((k) => ({ value: k, label: ruleKindLabel(k, t) }))}
          />
          {/* 日期 + 时刻都是自绘的（`DateTimeInput` / `TimeInput`）：原生
              `datetime-local` / `time` 的显示格式由浏览器 locale 决定，中文界面在
              英文 locale 的浏览器里会显示成 12 小时制，而规则摘要写的是 24 小时。 */}
          {draft.rule.kind === "once" && (
            <DateTimeInput
              value={toLocalInputValue(draft.rule.at)}
              onChange={(v) => patchRule({ at: toRFC3339(v) })}
              ariaLabel={t("执行时间", "Run at")}
              className="w-full"
            />
          )}
          {(draft.rule.kind === "minutes" || draft.rule.kind === "hours") && (
            <label className="flex items-center gap-2 text-[12px] text-ink-2">
              {t("间隔", "Every")}
              <input
                type="number"
                min={1}
                value={draft.rule.interval ?? 1}
                onChange={(e) => patchRule({ interval: Math.max(1, Number(e.target.value) || 1) })}
                className={`${SETTINGS_INPUT} w-20 tabular-nums`}
              />
              {draft.rule.kind === "minutes" ? t("分钟", "minutes") : t("小时", "hours")}
            </label>
          )}
          {draft.rule.kind === "weekly" && (
            <div className="flex flex-wrap gap-1">
              {weekdayOptions().map((d) => {
                const on = (draft.rule.weekdays ?? []).includes(d);
                return (
                  <button
                    key={d}
                    type="button"
                    onClick={() => {
                      const cur = new Set(draft.rule.weekdays ?? []);
                      if (cur.has(d)) cur.delete(d);
                      else cur.add(d);
                      patchRule({ weekdays: [...cur].sort() });
                    }}
                    className={`rounded-full border px-2.5 py-1 text-[11px] ${
                      on ? "border-brand bg-brand-soft text-brand" : "border-line text-muted hover:text-ink"
                    }`}
                  >
                    {weekdayLabel(d, locale)}
                  </button>
                );
              })}
            </div>
          )}
          {draft.rule.kind === "monthly" && (
            <label className="flex items-center gap-2 text-[12px] text-ink-2">
              {t("每月", "Day")}
              <input
                type="number"
                min={1}
                max={31}
                value={draft.rule.day ?? 1}
                onChange={(e) => patchRule({ day: Math.min(31, Math.max(1, Number(e.target.value) || 1)) })}
                className={`${SETTINGS_INPUT} w-20 tabular-nums`}
              />
              {t("日", "of month")}
            </label>
          )}
          {draft.rule.kind === "cron" && (
            <input
              value={draft.rule.cron ?? ""}
              onChange={(e) => patchRule({ cron: e.target.value })}
              placeholder="0 9 * * 1-5"
              className={`${SETTINGS_INPUT} w-full font-mono`}
            />
          )}
          {["daily", "weekdays", "weekly", "monthly"].includes(draft.rule.kind) && (
            // **`<div>` 不是 `<label>`**：`<label>` 会把其中任意位置的点击转发给
            // 第一个 labelable 后代，而 `<button>`（TimeInput 的触发器）也是
            // labelable——于是点「时间」两个字、点右边的时区文字，都会把时间面板
            // 打开（截图报过）。`TimeInput` 自己带 `aria-label`，不需要 label 关联。
            <div className="flex items-center gap-2 text-[12px] text-ink-2">
              <span>{t("时间", "Time")}</span>
              <TimeInput
                value={draft.rule.time ?? "09:00"}
                onChange={(v) => patchRule({ time: v })}
                ariaLabel={t("时间", "Time")}
              />
              <span className="text-[10.5px] text-faint">{draft.rule.timezone || t("服务器时区", "Server timezone")}</span>
            </div>
          )}
        </div>
      </div>

      {/* 会话设置：与 BOT 页的「默认对话设置」同一个形状与理由。
          **「指定对话」时整块不给**：那条对话本来就有自己的模型 / 推理等级 / 权限档位 /
          模式，任务只是往里投一句话，按任务里的设置把它重开成别的样子没有道理
          （后端 `DeliverScheduledTask` 对 `conversation` 也只认对话自己那份）。摆着
          一个不生效的控件，用户会以为「选了仅查看就真的只读」。 */}
      {draft.targetKind === "conversation" ? (
        <p className="rounded-xl border border-line bg-panel/40 px-3 py-2 text-[11px] leading-relaxed text-muted">
          {t(
            "会话设置沿用这条对话自己的（模型、推理等级、权限档位、会话模式），到点只是把内容投进去。",
            "This chat keeps its own settings (model, reasoning level, permission, session mode); the task only delivers the instruction.",
          )}
        </p>
      ) : (
        <div className="space-y-3 rounded-xl border border-line bg-panel/40 p-3">
          <p className="text-[11px] leading-relaxed text-muted">
            {t(
              "到点起会话时按这些设置来。没人在看着，所以权限档位建议用「仅查看」或「工作区内修改」——需要审批的那几档会让 CLI 一直卡住。",
              "Sessions start with these settings. Nobody is watching, so prefer “Read only” or “Workspace edit” — approval-heavy modes leave the CLI waiting.",
            )}
          </p>
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("模型", "Model")}</span>
            {modelOptions.length === 0 ? (
              <p className="text-[11px] text-muted">
                {t("还没有可用模型，先在「设置 → 模型」里添加提供商。", "No models yet; add a provider under Settings → Models.")}
              </p>
            ) : (
              <Select
                value={modelKey}
                ariaLabel={t("模型", "Model")}
                options={[
                  { value: "", label: t("跟随设置里的默认", "Follow global default") },
                  ...modelOptions.map((o) => ({ value: `${o.provider}/${o.model}`, label: o.label })),
                ]}
                onChange={(v) => {
                  if (!v) {
                    patchSettings({ provider: "", model: "", effort: EFFORT_DEFAULT });
                    return;
                  }
                  const [provider, ...rest] = v.split("/");
                  const model = rest.join("/");
                  // 换模型时清掉推理等级：档位是按模型声明的，留着上一家的值会让
                  // 下拉显示一个这一家不认识的档。
                  patchSettings({ provider, model, effort: EFFORT_DEFAULT });
                }}
              />
            )}
          </label>
          {efforts.length > 0 && (
            <label className="block">
              <span className="mb-1 block text-[11px] text-muted">{t("推理等级", "Reasoning level")}</span>
              <Select
                value={s.effort ?? ""}
                ariaLabel={t("推理等级", "Reasoning level")}
                options={[
                  // 空值的含义跟着模型选择走（与 BOT 页同一条）：
                  //   - 模型跟随全局 → 空 = 「推理等级也跟随全局」
                  //   - 模型是自己选的 → 空 = 这一档的「默认」（不向 API 声明）
                  {
                    value: EFFORT_DEFAULT,
                    label: s.model
                      ? t("默认", "Default")
                      : t(
                          `跟随设置里的默认${globalEffort ? `（${effortName(globalEffort)}）` : ""}`,
                          `Follow global default${globalEffort ? ` (${effortName(globalEffort)})` : ""}`,
                        ),
                  },
                  ...efforts
                    .filter((e) => e !== EFFORT_DEFAULT)
                    .map((e) => ({ value: e, label: effortName(e) })),
                ]}
                onChange={(v) => patchSettings({ effort: v })}
              />
            </label>
          )}
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("权限档位", "Permission")}</span>
            <Select
              value={s.permission_mode ?? ""}
              ariaLabel={t("权限档位", "Permission")}
              // 显式给一个空值项：选过一次之后还要能改回「跟随全局默认」，否则
              // 这个下拉就是单向的。
              options={[
                { value: "", label: t("跟随设置里的默认", "Follow global default") },
                ...permModes.map((m) => ({
                  value: m,
                  label: permissionLabel(m, locale, sandboxEnabled),
                  danger: isDangerousPermissionMode(m),
                })),
              ]}
              onChange={(v) => patchSettings({ permission_mode: v })}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("会话模式", "Session mode")}</span>
            <Select
              value={s.mode ?? ""}
              ariaLabel={t("会话模式", "Session mode")}
              options={[
                { value: "", label: t("标准模式", "Standard") },
                { value: "minimal", label: t("极简模式（仅 Bash 与文件读写）", "Minimal (Bash and file tools only)") },
                { value: "chat", label: t("聊天模式（仅联网搜索）", "Chat (web search only)") },
              ]}
              onChange={(v) => patchSettings({ mode: v })}
            />
          </label>
        </div>
      )}

      {draft.id && (
        <div>
          <p className="mb-1 text-[11px] text-muted">{t("运行记录", "Recent runs")}</p>
          {deliveries.length === 0 ? (
            <p className="text-[11px] text-faint">{t("还没有投递记录。", "No runs yet.")}</p>
          ) : (
            <ul className="max-h-40 space-y-1 overflow-y-auto dsh-scroll">
              {deliveries.map((d, i) => (
                <li key={`${d.at}-${i}`} className="flex items-start gap-2 rounded-lg bg-panel/60 px-2 py-1.5 text-[11px]">
                  <span className="shrink-0 text-faint">{new Date(d.at).toLocaleString(locale === "zh" ? "zh-CN" : "en-US", { hour12: false })}</span>
                  {d.error ? (
                    <span className="min-w-0 flex-1 truncate text-danger" title={d.error}>
                      {t("失败", "Failed")} · {d.error}
                    </span>
                  ) : (
                    // 成功那条**显示状态而不是对话 id**：一串 UUID 对用户没有信息量，
                    // 他要知道的是「这一次到点跑了没有、跑成了没有」。仍然可以点
                    // 「成功」跳进那次投递的对话（与原来那条路同一条）。
                    <button
                      type="button"
                      onClick={() => d.conversation_id && onOpenConversation(d.conversation_id)}
                      className="min-w-0 flex-1 truncate text-left text-muted hover:text-ink"
                      title={t("打开这次投递的对话", "Open the chat this ran in")}
                    >
                      {t("成功", "Delivered")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {deliveries.some((d) => d.error) && (
            <p className="mt-1 text-[10.5px] leading-relaxed text-faint">
              {t("投递记录只确认消息进了对话，不代表 Claude 已经做完。", "Delivery records only confirm the message reached a chat, not that Claude finished the work.")}
            </p>
          )}
        </div>
      )}

      {draft.id && !draft.workspace && (
        <p className="flex items-start gap-1.5 text-[10.5px] text-warn">
          <IconAlert size={12} className="mt-0.5 shrink-0" />
          {t("还没选工作区，保存会被拒绝。", "Pick a workspace before saving.")}
        </p>
      )}

      {/* 选择对话的弹窗挂在编辑器里：它比编辑器更高一层（Dialog 是 body 上的 Portal），
          叠在编辑器上时 Esc 只关它（见 Dialog 的对话框栈）。 */}
      <ConversationPicker
        open={picking}
        onClose={() => setPicking(false)}
        value={draft.conversationId}
        onPick={(c) => {
          // **工作区跟着对话走**：对话属于它自己的目录，`--resume` 按 cwd 找转录，
          // 两边不一致时投递每轮都会失败（后端也会拒绝保存）。选完顺手对齐，
          // 省掉「选了对话还要再想一下它的目录是哪个」这一步。
          patch({ conversationId: c.id, workspace: c.cwd || draft.workspace });
        }}
      />
    </div>
  );
}

function ruleKindLabel(kind: RuleKind, t: (zh: string, en?: string) => string): string {
  switch (kind) {
    case "once":
      return t("仅一次", "Once");
    case "minutes":
      return t("每隔几分钟", "Every N minutes");
    case "hours":
      return t("每隔几小时", "Every N hours");
    case "daily":
      return t("每天", "Daily");
    case "weekdays":
      return t("周一至周五", "Weekdays");
    case "weekly":
      return t("每周", "Weekly");
    case "monthly":
      return t("每月", "Monthly");
    case "cron":
      return t("自定义规则（cron）", "Custom (cron)");
  }
}
