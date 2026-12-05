import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../../store/useAppStore";
import { tr, useLocale, useT } from "../../../lib/i18n";
import { permissionLabel } from "../../../lib/labels";
import {
  isDangerousPermissionMode,
  permissionModeHint,
  permissionModeWarning,
  permissionModesFor,
  resolvePermissionMode,
  sandboxModesUsable,
} from "../../../lib/permissionModes";
import { Select } from "../../common/Select";
import { permissionModeIcon } from "../../common/PermissionModeIcon";
import { askConfirm } from "../../common/SystemDialogs";
import { SettingRow, SettingRows } from "./Section";
import { normalizeSessionMode, setSessionModePref, useSessionModePref } from "../../../lib/sessionMode";

/** 空闲回收的步进与范围（分钟），与后端 settings.Min/Max/StepIdleMinutes 对齐。 */
const IDLE_MIN = 5;
const IDLE_MAX = 60;
const IDLE_STEP = 5;

/** 并发子代理的范围，与后端 settings.Min/MaxSubagentMaxConcurrent 对齐。 */
const CONCURRENT_MIN = 1;
const CONCURRENT_MAX = 50;
/** 递归深度 1–5：1 = 关闭嵌套，5 是 CLI 2.1.172–2.1.216 时期的原生默认。 */
const DEPTH_OPTIONS = [1, 2, 3, 4, 5];

/** 常驻会话数的范围与步进（个），与后端 settings.Min/Max/StepMaxSessions 对齐。 */
const SESSIONS_MIN = 6;
const SESSIONS_MAX = 12;
const SESSIONS_STEP = 2;

/** 把配置里的实际值并进候选档位，避免手改出来的值在下拉里显示成空。 */
function withCurrent(options: number[], current: number): number[] {
  if (options.includes(current)) return options;
  return [...options, current].sort((a, b) => a - b);
}

/**
 * 「设置 → CLI」：与 claude 会话进程直接相关的几项。
 *
 * 子代理那两项映射成 claude 子进程环境变量，在**进程启动时**读取
 * （`settings.Env()` → `process.CleanEnv` 后追加），没有控制请求、也没有命令行参数，
 * 所以改完只对新建会话生效——已跑着的会话保持启动时的那份。
 * 常驻会话数与空闲回收由**宿主自己**执行（manager 现读设置），改完立刻生效。
 * 界面上的说明必须讲清楚这个差别，否则「改了没反应」会被当成 bug。
 *
 * **子代理那两项排在这一页最后**（连同它们那句「只在会话启动时读取」的说明）：
 * 它们与「默认会话模式」「默认权限」同属「只作用于新建会话」的一组，但那两项的位置
 * 已经被另一条约束钉住——**默认权限必须紧挨着命令沙箱**（档位集合由沙箱开关决定，
 * 见 `lib/permissionModes`）。所以这一页的顺序是「默认会话模式 → 默认权限 →
 * 命令沙箱 → 宿主自己执行的几项 → 子代理两项」。
 */
export function CliSettings() {
  const t = useT();
  const locale = useLocale();
  // 沙箱依赖的探测结果（「设置 → 部署」里安装）。开关与依赖是两件事：
  // 缺 bwrap 时后端会在启动时把开关关掉，界面这里也要说清为什么。
  const sandbox = useAppStore((s) => s.sandbox);
  const showToast = useAppStore((s) => s.showToast);
  const applySandbox = useAppStore((s) => s.applySandbox);
  // 存活的会话数：切换沙箱要重开它们，确认框得说清「会打断几个对话」。
  const liveSessions = useAppStore((s) => s.sessions);
  // 默认会话模式只存本机（与主题、过程展示同一类），不进 settings.json。
  const sessionMode = useSessionModePref();
  const settings = useAppStore((s) => s.settings);
  const saving = useAppStore((s) => s.settingsSaving);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const save = async (patch: Parameters<typeof saveSettings>[0]) => {
    const ok = await saveSettings(patch);
    if (ok) setSavedAt(Date.now());
    return ok;
  };

  /**
   * 切换命令沙箱开关：**它会重开所有存活会话**，所以先确认。
   *
   * 沙箱配置是 claude 的进程启动参数（`--settings` 的 sandbox 段），CLI 没有能改它
   * 的控制请求。只写盘的话，界面上写着「关闭」而正在跑的那几条照样免审批跑命令
   * （权限菜单也已经掉回原生那套档位——屏幕和进程说的相反）。所以这里和改代理、
   * 在对话里切档位走同一条路：确认 → 重开。
   *
   * 一条会话都没在跑时**不问**：没有进程要重开，弹出来只是问了个不用问的问题
   * （新会话本来就会按新配置起）。
   */
  const changeSandbox = async (on: boolean) => {
    if (on === (settings?.sandbox_enabled ?? true)) return;
    // 依赖缺失时不允许打开：后端会照旧把沙箱关掉（启动检测），
    // 界面上留着「开启」只会让人以为它生效了。
    if (on && sandbox?.available === false) {
      showToast(tr(locale, "请先在「设置 → 部署」里安装沙箱依赖", "Install the sandbox dependency under Settings → Deploy first"));
      return;
    }
    if (liveSessions.length > 0) {
      const n = liveSessions.length;
      const ok = await askConfirm({
        title: on ? t("开启命令沙箱？", "Enable the command sandbox?") : t("关闭命令沙箱？", "Disable the command sandbox?"),
        message: t(
          `沙箱是进程启动参数，只有重开会话才换得掉，保存后会重开 ${n} 个正在运行的会话。这一轮正在进行的工作会被中断，对话记录保留并自动恢复。`,
          `The sandbox is a process startup setting, so it only changes on reopen. Saving reopens ${n} running session(s); work in progress is interrupted, and conversations are kept and resumed.`,
        ),
        confirmText: t("继续并重开", "Continue and reopen"),
        cancelText: t("取消", "Cancel"),
      });
      if (!ok) return;
    }
    await applySandbox(on);
  };

  /**
   * 档位 ± 的保存是**串行**的：连点两次会各发一个 PATCH，落库顺序与点击顺序无关，
   * 最后生效的可能是先点的那个档位（界面上明明停在 10，保存完又跳回 8）。
   */
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const queueSave = (patch: Parameters<typeof saveSettings>[0]) => {
    const next = saveQueue.current.then(() => save(patch));
    saveQueue.current = next.catch(() => undefined);
    return next;
  };

  const concurrent = settings?.subagent_max_concurrent || 10;
  const depth = settings?.subagent_spawn_depth || 1;
  // 默认权限：档位集合与可用性跟「命令沙箱」同一套（见 lib/permissionModes），
  // 所以这两行在这一页里紧挨着——沙箱关掉之后那两档就不在菜单里了。
  const sandboxUsable = sandboxModesUsable(settings?.sandbox_enabled ?? true, sandbox?.available);
  // 沙箱关掉时后端不加 Bash 前缀规则（见 cmd/ccweb/main.go 的注入点）：没有沙箱时
  // 一份 allow 规则就是「免审批 + 无隔离」。这里只是让界面如实说这件事。
  const sandboxOff = !(settings?.sandbox_enabled ?? true) || sandbox?.available === false;

  /**
   * 默认权限里的危险模式同样要二次确认：这里保存的是「以后新会话」的默认值。
   *
   * 与输入框工具条那条是同一套判定（`isDangerousPermissionMode` /
   * `permissionModeWarning`），只是确认文案说「设为默认」而不是「切换」。
   */
  const changeDefaultMode = async (next: string) => {
    const current = settings?.permission_mode ?? "";
    if (next !== current && isDangerousPermissionMode(next)) {
      const warn = permissionModeWarning(next, locale);
      const ok = await askConfirm({
        title: warn.title,
        message: warn.message,
        danger: true,
        confirmText: t("仍然设为默认", "Set as default anyway"),
        cancelText: t("保持当前设置", "Keep current"),
      });
      if (!ok) return;
    }
    await save({ permission_mode: next });
  };

  /**
   * 并发上限是输入框（范围 1–50，档位式下拉要连点几十次才能从 10 走到 50）。
   * 输入期间只做「只留数字」，**不在按键时夹范围**——打「5」想接「0」时会被夹成
   * 「5」再变「50」就跳字了；范围在失焦 / 回车时夹，成不了合法值就回填权威值。
   */
  const [concurrentDraft, setConcurrentDraft] = useState(String(concurrent));
  // 权威值变了要跟上（保存回来后端回的新值、或别处改了设置）。
  useEffect(() => {
    setConcurrentDraft(String(concurrent));
  }, [concurrent]);

  const commitConcurrent = () => {
    const digits = concurrentDraft.replace(/[^\d]/g, "");
    if (digits === "") {
      setConcurrentDraft(String(concurrent));
      return;
    }
    const next = Math.min(CONCURRENT_MAX, Math.max(CONCURRENT_MIN, Number(digits)));
    setConcurrentDraft(String(next));
    if (next === concurrent) return;
    void save({ subagent_max_concurrent: next }).then((ok) => {
      // 保存失败时 store 里的值没变，用户看到的必须是真实生效的那个数。
      if (!ok) setConcurrentDraft(String(concurrent));
    });
  };

  // 常驻会话数：6–12，步进 2（6/8/10/12 四档）。与空闲回收同一套算法——
  // 先把手改出来的非档位值归到最近的档位，再挪一档，而不是「当前值 ± 2」。
  const maxSessions = settings?.max_sessions || 8;
  const [pendingSessions, setPendingSessions] = useState<number | null>(null);
  const shownSessions = pendingSessions ?? maxSessions;
  const bumpSeq = useRef(0);
  const bumpSessions = (delta: number) => {
    const index = Math.round(shownSessions / SESSIONS_STEP) + delta;
    const next = Math.min(SESSIONS_MAX, Math.max(SESSIONS_MIN, index * SESSIONS_STEP));
    if (next === shownSessions) return;
    const seq = ++bumpSeq.current;
    setPendingSessions(next);
    // 只有「最后一次点击」的那次回包才清掉草稿：先点的回包到达时不能把界面
    // 拉回中间那个档位。
    void queueSave({ max_sessions: next }).then(() => {
      if (bumpSeq.current === seq) setPendingSessions(null);
    });
  };

  // 空闲回收同样按本地递进值算，连点两次不会都从同一个旧值起步。
  // 步进 5 分钟（5–60 共 12 档）：一分钟一档要点十几次才从默认值挪到半小时，
  // 而这个值本来就是粗粒度的时间尺度，不需要那个精度。
  const idleMinutes = settings?.idle_minutes || 10;
  const [pendingIdle, setPendingIdle] = useState<number | null>(null);
  const shownIdle = pendingIdle ?? idleMinutes;
  /**
   * 每次按键挪一档。**在 5 的整数倍上算档位**，而不是 `shownIdle + delta`：
   * 配置文件被手改成 7 这类不在档位上的值时，加一次要落到 10 而不是 12。
   */
  const idleSeq = useRef(0);
  const bumpIdle = (delta: number) => {
    const index = Math.round(shownIdle / IDLE_STEP) + delta;
    const next = Math.min(IDLE_MAX, Math.max(IDLE_MIN, index * IDLE_STEP));
    if (next === shownIdle) return;
    const seq = ++idleSeq.current;
    setPendingIdle(next);
    void queueSave({ idle_minutes: next }).then(() => {
      if (idleSeq.current === seq) setPendingIdle(null);
    });
  };

  return (
    <div className="mx-auto max-w-2xl">
      <div className="flex items-center gap-2">
        <h3 className="text-[15px] font-semibold text-ink">{t("CLI 设置", "CLI")}</h3>
        {(saving || savedAt) && (
          <span className="ml-auto text-[10.5px] text-faint">
            {saving ? t("保存中…", "Saving…") : t("已保存", "Saved")}
          </span>
        )}
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-muted">
        {t(
          "默认会话模式、默认权限与最末的子代理两项都只作用于新建的会话（已在跑的保持原样）；其余几项改完立刻生效。",
          "Default mode, default permission and the subagent limits at the end only apply to new sessions; the rest take effect immediately.",
        )}
      </p>

      <SettingRows>
        {/* 默认会话模式：只存本机（与主题、过程展示同一类），只决定**新对话页**
            默认选中哪一档。已经在跑的对话不受影响——模式是 `--bare` 启动参数，
            进程起来之后就定死了，想换就新建一条对话。 */}
        <SettingRow
          title={t("默认会话模式", "Default session mode")}
          desc={t(
            "新对话默认用哪一档。极简模式只有 Bash 与文件读写，不加载 MCP、技能、hook 与 CLAUDE.md；对话开始后不能切换。",
            "Which mode new conversations start in. Minimal has only Bash and file tools, without MCP, skills, hooks or CLAUDE.md; it cannot be changed once a conversation starts.",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("默认会话模式", "Default session mode")}
            value={sessionMode}
            onChange={(next) => setSessionModePref(normalizeSessionMode(next))}
            options={[
              { value: "standard", label: t("标准模式", "Standard") },
              { value: "minimal", label: t("极简模式", "Minimal") },
            ]}
            menuWidth={168}
          />
        </SettingRow>

        {/* 默认权限紧挨着命令沙箱：档位集合由沙箱开关决定（沙箱开着才有「仅查看 /
            工作区内修改」），两行分开放会让人在一个页签里找不到另一半。
            它只管**新建会话**用哪一档，已经打开的对话各自记着自己那一份。 */}
        <SettingRow
          title={t("默认权限", "Default permission")}
          desc={t(
            "新建会话时使用的权限模式；已打开的对话各自记住自己那一档。",
            "Permission mode for new sessions; open conversations keep their own.",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("默认权限", "Default permission")}
            // 默认值可能停在另一套集合里的档位（例如关掉沙箱后仍是「工作区内修改」），
            // 那时要回落默认档，否则下拉会显示一个列表里没有的项。
            value={resolvePermissionMode(settings?.permission_mode, sandboxUsable)}
            onChange={(next) => void changeDefaultMode(next)}
            // 图标与对话框里那一份是同一套（`permissionModeIcon`）：两处菜单摆在一起时
            // 同一档就得是同一个形状，否则「仅查看」在两个入口看起来像两件东西。
            leading={permissionModeIcon(resolvePermissionMode(settings?.permission_mode, sandboxUsable), 13)}
            options={permissionModesFor(sandboxUsable).map((m) => ({
              value: m,
              label: permissionLabel(m, locale),
              hint: permissionModeHint(m, locale),
              icon: permissionModeIcon(m),
              danger: isDangerousPermissionMode(m),
            }))}
            menuWidth={240}
          />
        </SettingRow>

        {/* 命令沙箱：claude 的权限模式是按「命令种类」判的，acceptEdits 只放行文件类
            操作，Bash 照样逐条审批。真正让「工作区内免审批」成立的是沙箱的
            autoAllowBashIfSandboxed。它依赖 bubblewrap，装没装由「设置 → 部署」管。
            **这一颗开关与这一页其它开关都不同**：沙箱是进程启动参数，切换必须重开
            存活的会话（见 `changeSandbox`），所以它走 `applySandbox` 而不是
            `saveSettings`。写成 saveSettings 的话界面写着「关闭」而进程照样免审批。 */}
        <SettingRow
          title={t("命令沙箱", "Command sandbox")}
          desc={
            sandbox?.available === false
              ? t(
                  "依赖 bubblewrap 尚未安装，沙箱无法启用。请到「设置 → 部署」里安装，装好后会自动开启。",
                  "bubblewrap is not installed, so the sandbox cannot be enabled. Install it under Settings → Deploy; the sandbox turns on automatically afterwards.",
                )
              : t(
                  "工作区内的命令免审批执行，越界由系统拦下。关掉则每条命令都要审批，权限菜单也会退回原生那几档。切换会重开正在运行的会话。",
                  "Commands inside the workspace run without asking; anything outside is blocked. Off means every command asks, and the permission menu falls back to the native modes. Switching reopens running sessions.",
                )
          }
        >
          <Select
            variant="pill"
            ariaLabel={t("命令沙箱", "Command sandbox")}
            value={(settings?.sandbox_enabled ?? true) ? "on" : "off"}
            options={[
              { value: "on", label: t("开启", "On") },
              { value: "off", label: t("关闭", "Off") },
            ]}
            menuWidth={140}
            onChange={(next) => void changeSandbox(next === "on")}
          />
        </SettingRow>

        <SettingRow
          title={t("常驻会话数", "Resident sessions")}
          desc={t(
            `同一时刻最多保留几个会话进程（${SESSIONS_MIN}–${SESSIONS_MAX}）。到上限后新建对话会提示「常驻会话数已达上限」；调低不会结束已经在跑的会话。`,
            `How many session processes may stay alive at once (${SESSIONS_MIN}–${SESSIONS_MAX}). Past the cap, new conversations are refused; lowering it does not end running sessions.`,
          )}
        >
          <div className="flex items-center gap-1.5">
            <div className="inline-flex items-center rounded-lg bg-panel dark:bg-panel-strong">
              <button
                type="button"
                onClick={() => bumpSessions(-1)}
                disabled={shownSessions <= SESSIONS_MIN}
                className="h-8 w-8 rounded-l-lg text-[13px] text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-30 dark:hover:bg-line disabled:hover:bg-transparent"
                aria-label={t("减少常驻会话数", "Decrease resident sessions")}
              >
                −
              </button>
              <span className="w-8 text-center font-mono text-[12.5px] text-ink tabular-nums">{shownSessions}</span>
              <button
                type="button"
                onClick={() => bumpSessions(1)}
                disabled={shownSessions >= SESSIONS_MAX}
                className="h-8 w-8 rounded-r-lg text-[13px] text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-30 dark:hover:bg-line disabled:hover:bg-transparent"
                aria-label={t("增加常驻会话数", "Increase resident sessions")}
              >
                +
              </button>
            </div>
            <span className="text-[11.5px] text-muted">{t("个", "sessions")}</span>
          </div>
        </SettingRow>

        <SettingRow
          title={t("空闲回收", "Idle recycle")}
          desc={t("会话闲置这么久了就结束进程，下次打开会重新接上。", "End the process after this much idle time; reopening reconnects it.")}
        >
          <div className="flex items-center gap-1.5">
            <div className="inline-flex items-center rounded-lg bg-panel dark:bg-panel-strong">
              <button
                type="button"
                onClick={() => bumpIdle(-1)}
                disabled={shownIdle <= IDLE_MIN}
                className="h-8 w-8 rounded-l-lg text-[13px] text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-30 dark:hover:bg-line disabled:hover:bg-transparent"
                aria-label={t("缩短空闲回收", "Decrease idle timeout")}
              >
                −
              </button>
              <span className="w-8 text-center font-mono text-[12.5px] text-ink tabular-nums">{shownIdle}</span>
              <button
                type="button"
                onClick={() => bumpIdle(1)}
                disabled={shownIdle >= IDLE_MAX}
                className="h-8 w-8 rounded-r-lg text-[13px] text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-30 dark:hover:bg-line disabled:hover:bg-transparent"
                aria-label={t("延长空闲回收", "Increase idle timeout")}
              >
                +
              </button>
            </div>
            <span className="text-[11.5px] text-muted">{t("分钟", "min")}</span>
          </div>
        </SettingRow>

        {/* 会话标题：宿主直接请求对话模型，不经过 CLI，也不等回合结束。
            两项都是「下一次发消息时」生效，所以放在宿主即时项这一组。 */}
        <SettingRow
          title={t("会话标题", "Conversation titles")}
          desc={t(
            "首条消息：只在第一句话后生成一次标题。每条消息：每次发送后重新评估，只有主话题实质变化才改。标题由对话模型直接生成，不经过 CLI。",
            "First message: generate the title once from the first prompt. Every message: re-evaluate after each send, changing it only when the main topic materially changes. Titles are generated by the conversation model directly, not through the CLI.",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("会话标题", "Conversation titles")}
            value={settings?.title_cadence || "first-prompt"}
            onChange={(next) => void save({ title_cadence: next })}
            options={[
              { value: "first-prompt", label: t("首条消息", "First message") },
              { value: "every-prompt", label: t("每条消息", "Every message") },
            ]}
            menuWidth={168}
          />
        </SettingRow>

        {/* 子代理两项排在最末：它们与上面几项的性质相反——上面改完立刻生效，
            这两项只是交给 claude 子进程的环境变量（`settings.Env()` →
            `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` / `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`），
            进程启动时才读一次。夹在中间时「改完没反应」会被当成 bug；放到页尾，
            再配合页头那句「这几项只作用于新建会话」，读者就知道该去哪儿验证。
            **不要为了美观把它们塞进同一个 `stacked` 行里**：这两项各是一个独立设置，
            与这一页其余行同一套「左边标题说明、右边控件」的形态。 */}
        <SettingRow
          title={t("并发子代理", "Concurrent subagents")}
          desc={t(
            `同一时刻最多同时运行多少个子代理（${CONCURRENT_MIN}–${CONCURRENT_MAX}）；到上限后模型再派生子代理会被拒绝。`,
            `How many subagents may run at once (${CONCURRENT_MIN}–${CONCURRENT_MAX}); spawning past the cap is rejected.`,
          )}
        >
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            value={concurrentDraft}
            // 只留数字：字母、符号、空格直接吞掉，粘贴「10 个」也只会落下 10。
            onChange={(e) => setConcurrentDraft(e.target.value.replace(/[^\d]/g, ""))}
            onBlur={commitConcurrent}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            aria-label={t("并发子代理", "Concurrent subagents")}
            className="w-20 rounded-lg border border-line-strong bg-canvas px-2.5 py-1.5 text-center font-mono text-[12px] text-ink outline-none focus:border-brand/60"
          />
        </SettingRow>

        <SettingRow
          title={t("子代理递归深度", "Subagent nesting depth")}
          desc={t(
            "主对话之下允许嵌套几层子代理；1 表示关闭嵌套（子代理自己不能再派子代理）。",
            "How many subagent layers may nest below the main conversation; 1 turns nesting off.",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("子代理递归深度", "Subagent nesting depth")}
            value={String(depth)}
            onChange={(next) => void save({ subagent_spawn_depth: Number(next) })}
            options={withCurrent(DEPTH_OPTIONS, depth).map((n) => ({
              value: String(n),
              label: n === 1 ? t("1 层（不嵌套）", "1 layer (off)") : t(`${n} 层`, `${n} layers`),
            }))}
            menuWidth={168}
          />
        </SettingRow>

        {/* Bash 前缀豁免排在页尾：它与上面几项同属「只作用于新建会话」的一组
            （`--allowedTools` 是进程启动参数），但性质最特殊——它不改变沙箱边界，
            只改「问不问人」。所以放在最后，配一段说清代价的说明。
            **不要把它挪到「命令沙箱」旁边**：那里紧挨着「默认权限」，而档位集合由
            沙箱开关决定，插进去会拆散那一对（见本组件顶部的顺序说明）。 */}
        <SettingRow
          stacked
          title={t("免审批命令前缀", "Pre-approved command prefixes")}
          desc={
            <>
              {t(
                "命中这些前缀的 Bash 命令不再弹审批，命令仍在沙箱内执行——越界写照样失败。",
                "Bash commands matching these prefixes run without a prompt; they still run inside the sandbox, so writes outside it still fail.",
              )}
              <br />
              {t(
                "它解决的是 heredoc / 复杂脚本必弹审批的问题（沙箱的自动放行只认静态分析得动的命令）。一行一个，只写程序名，不要括号或星号。改完只对新建会话生效。",
                "This is for scripts that always prompt (heredocs and complex expansions, which the sandbox cannot analyse statically). One per line, program name only — no brackets or wildcards. Applies to new sessions only.",
              )}
              {sandboxOff && (
                <>
                  <br />
                  {/* 沙箱关掉时后端**不加**这些规则（见 main.go 的注入点）：没有沙箱时
                      一份 allow 规则就是「免审批 + 无隔离」，实测能直接写穿工作区外。
                      这里必须如实说，否则用户会以为填了却没生效。 */}
                  <span className="text-amber-700 dark:text-amber-400">
                    {t(
                      "当前命令沙箱已关闭，这些前缀暂不生效——没有沙箱时免审批等于让命令无隔离执行。",
                      "The command sandbox is off, so these prefixes are not applied: without the sandbox, skipping the prompt would run commands with no isolation.",
                    )}
                  </span>
                </>
              )}
            </>
          }
        >
          <BashPrefixEditor
            value={settings?.bash_prefixes ?? []}
            onSave={(next) => save({ bash_prefixes: next })}
            saving={saving}
          />
        </SettingRow>
      </SettingRows>
    </div>
  );
}

/**
 * 「免审批命令前缀」的编辑框：一行一个，可拉高度。
 *
 * **为什么是一个 textarea 而不是标签列表**：前缀是纯程序名（`python3`、`go`），
 * 用户要么从别处粘一批、要么改一个字母。标签列表要配套「+ 添加」与每项一个删除键，
 * 为一串单行字符串摆那么多控件不划算；textarea 还能直接对齐 `settings.json` 里的形状。
 *
 * 保存时机是**失焦 / 回车**，不是每次按键：这是要拼进 `--allowedTools` 的值，
 * 打 `pytho` 的中间态没必要落盘（每次落盘都是一个 PATCH）。
 */
function BashPrefixEditor({
  value,
  onSave,
  saving,
}: {
  value: string[];
  onSave: (next: string[]) => Promise<boolean>;
  saving: boolean;
}) {
  const t = useT();
  const [draft, setDraft] = useState(() => value.join("\n"));
  const [error, setError] = useState<string | null>(null);
  // 权威值变了要跟上（保存回来后端清洗过的值、或别处改了设置）。
  // 用 join 后的字符串比较，避免每次 render 都因为新数组引用重置草稿。
  const authoritative = value.join("\n");
  useEffect(() => {
    setDraft(authoritative);
  }, [authoritative]);

  const commit = () => {
    const lines = draft
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    // 后端也会清洗一遍，这里先挡一道是为了让错误当场可见（不用等一个 PATCH 往返）。
    const bad = lines.find((s) => /[(),:*"'\\]/.test(s));
    if (bad) {
      setError(t(`「${bad}」含有不支持的字符：只写程序名，不要括号、冒号或星号`, `"${bad}" has unsupported characters — program name only`));
      return;
    }
    setError(null);
    // 去重（保序）：后端也会去，但这里先做，用户才看得到「粘了两遍」被收成一条。
    const next = [...new Set(lines)];
    // 顺序无关、内容相同就不发请求：失焦是高频动作。
    if (next.join("\n") === authoritative) {
      // 草稿里可能留着空行或重复项，即使不发请求也要把它规整成权威形状。
      setDraft(authoritative);
      return;
    }
    void onSave(next).then((ok) => {
      // 保存失败时 store 里的值没变，草稿要回到真实生效的那一份。
      if (!ok) setDraft(authoritative);
    });
  };

  return (
    <div className="min-w-0">
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          // 回车用于换行（一行一个），提交走 Ctrl/Cmd+Enter 或失焦。
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        spellCheck={false}
        rows={4}
        aria-label={t("免审批命令前缀", "Pre-approved command prefixes")}
        placeholder={t("一行一个，例如 python3", "One per line, e.g. python3")}
        className="h-24 w-full resize-y rounded-lg border border-line-strong bg-canvas px-2.5 py-1.5 font-mono text-[12px] leading-relaxed text-ink outline-none placeholder:text-faint focus:border-brand/60"
      />
      <div className="mt-1 flex items-center gap-2">
        {error ? (
          <span className="text-[11px] text-danger">{error}</span>
        ) : (
          <span className="text-[11px] text-muted">
            {saving ? t("保存中…", "Saving…") : t("失焦即保存", "Saves on blur")}
          </span>
        )}
      </div>
    </div>
  );
}
