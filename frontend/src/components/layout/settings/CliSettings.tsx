import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../../store/useAppStore";
import { tr, useLocale, useT } from "../../../lib/i18n";
import { permissionLabel } from "../../../lib/labels";
import {
  defaultPermissionModeOptionsFor,
  isDangerousPermissionMode,
  permissionModeHint,
  permissionModeWarning,
  requiresPermissionModeConfirm,
  resolveDefaultPermissionMode,
  sandboxModesUsable,
} from "../../../lib/permissionModes";
import { Button } from "../../common/Button";
import { Select } from "../../common/Select";
import { permissionModeIcon } from "../../common/PermissionModeIcon";
import { askConfirm } from "../../common/SystemDialogs";
import { BashPrefixDialog } from "./BashPrefixDialog";
import { SETTINGS_INPUT, SettingRow, SettingRows, SettingsPage, Stepper } from "./Section";
import { useSettingsNotice, useSettingsSaveToast } from "./SettingsToast";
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

/**
 * 转录保留期的范围（天），与后端 settings.Min/MaxCleanupPeriodDays 对齐。
 * 这一项用输入框而不是 ± 步进（30–3650 跨度太大，见组件里那段说明）。
 *
 * **下限 30 是刻意的**（与 CLI 自己的默认值一致）：调小这个旋钮等于「下一次
 * 随便哪个 claude 进程启动时，一次删掉一大批还能用的历史」。实测用 5 天窗口
 * 扫掉过 567 条真实对话（坑库 persistence-replay 4.4.2）。
 */
const CLEANUP_MIN = 30;
const CLEANUP_MAX = 3650;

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
 * 命令沙箱 → 自动审查 → 宿主自己执行的几项 → 子代理两项」。
 */
export function CliSettings() {
  const t = useT();
  const locale = useLocale();
  // 沙箱依赖的探测结果（「设置 → 部署」里安装）。开关与依赖是两件事：
  // 缺 bwrap 时后端会在启动时把开关关掉，界面这里也要说清为什么。
  const sandbox = useAppStore((s) => s.sandbox);
  const applySandbox = useAppStore((s) => s.applySandbox);
  // 存活的会话数：切换沙箱要重开它们，确认框得说清「会打断几个对话」。
  const liveSessions = useAppStore((s) => s.sessions);
  // 默认会话模式只存本机（与主题、过程展示同一类），不进 settings.json。
  const sessionMode = useSessionModePref();
  const settings = useAppStore((s) => s.settings);
  const saving = useAppStore((s) => s.settingsSaving);
  const saveSettings = useAppStore((s) => s.saveSettings);
  // 保存回执走弹窗内容区顶部那条，不再占页头右端。
  const saveToast = useSettingsSaveToast(saving);
  const notify = useSettingsNotice();
  /** 前缀编辑弹窗：列表长短不定，编辑放在弹窗里（与「查看快捷键」同一形态）。 */
  const [prefixesOpen, setPrefixesOpen] = useState(false);

  const save = async (patch: Parameters<typeof saveSettings>[0]) => {
    const ok = await saveSettings(patch);
    if (ok) saveToast.saved();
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
      notify(tr(locale, "请先在「设置 → 部署」里安装沙箱依赖", "Install the sandbox dependency under Settings → Deploy first"));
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
  // 「自动审查」只在会话权限菜单里可选，不能设成默认权限（见 lib/permissionModes）。
  const autoModeEnabled = settings?.auto_mode_enabled ?? false;
  /**
   * 这一行改的是**当前开关状态对应那一份**默认档位。
   *
   * 两份各存各的（`permission_mode` = 沙箱开、`permission_mode_no_sandbox` = 沙箱关，
   * 见 settings.DefaultPermissionMode*）：切开关**不动任何一份**，所以用户显式选过
   * 的档位不会被回落值吃掉，切回去还是原来那一档。
   *
   * 以前只有一份、切换开关时在后端收敛，代价是「关一次沙箱再打开」就把用户选的
   * 档位换成了回落值；而且「没设过」与「设成了回落值」分不开，全新部署的默认值
   * 实际落在 CLI 的 `default`（每条命令都问），与这里显示的「工作区内修改」不一致。
   */
  const permissionField = (settings?.sandbox_enabled ?? true) && sandbox?.available !== false
    ? ("permission_mode" as const)
    : ("permission_mode_no_sandbox" as const);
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
    const current = settings?.[permissionField] ?? "";
    if (next !== current && requiresPermissionModeConfirm(next)) {
      const warn = permissionModeWarning(next, locale, sandboxUsable);
      const ok = await askConfirm({
        title: warn.title,
        message: warn.message,
        danger: true,
        confirmText: t("仍然设为默认", "Set as default anyway"),
        cancelText: t("保持当前设置", "Keep current"),
      });
      if (!ok) return;
    }
    await save({ [permissionField]: next });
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

  // 常驻会话数：6–12，步进 2（6/8/10/12 四档）。档位归并交给 `Stepper`（它在
  // `step` 的整数倍上算），这里只负责「先记本地递进值、再排队保存」。
  const maxSessions = settings?.max_sessions || 8;
  const [pendingSessions, setPendingSessions] = useState<number | null>(null);
  const shownSessions = pendingSessions ?? maxSessions;
  const bumpSeq = useRef(0);
  const setSessionsFromStepper = (next: number) => {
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
  const idleSeq = useRef(0);
  const setIdleFromStepper = (next: number) => {
    if (next === shownIdle) return;
    const seq = ++idleSeq.current;
    setPendingIdle(next);
    void queueSave({ idle_minutes: next }).then(() => {
      if (idleSeq.current === seq) setPendingIdle(null);
    });
  };

  // 转录保留期用输入框而不是 ± 步进：范围 30–3650，一档 30 天要点一百多次才从
  // 默认的 180 挪到十年。与「并发子代理」同一套写法：输入期间只留数字、不夹范围
  // （打「18」想接「0」时被夹成 18 就跳字了），失焦 / 回车时夹，成不了合法值就回填。
  //
  // **这一项比其它几项更容易让人以为「改了没反应」**：它是 CLI 的
  // `cleanupPeriodDays`，只写进新进程的 `--settings`，而且 CLI 的清理 sweep
  // 每进程每天最多跑一次。说明里必须讲清这两点。
  const cleanupDays = settings?.cleanup_period_days || 180;
  const [cleanupDraft, setCleanupDraft] = useState(String(cleanupDays));
  useEffect(() => {
    setCleanupDraft(String(cleanupDays));
  }, [cleanupDays]);

  const commitCleanup = () => {
    const digits = cleanupDraft.replace(/[^\d]/g, "");
    if (digits === "") {
      setCleanupDraft(String(cleanupDays));
      return;
    }
    const next = Math.min(CLEANUP_MAX, Math.max(CLEANUP_MIN, Number(digits)));
    setCleanupDraft(String(next));
    if (next === cleanupDays) return;
    void save({ cleanup_period_days: next }).then((ok) => {
      if (!ok) setCleanupDraft(String(cleanupDays));
    });
  };

  return (
    <SettingsPage
      title={t("CLI 设置", "CLI")}
      desc={t(
        "默认会话模式、默认权限，以及靠下的转录保留期、子代理两项与提交署名都只作用于新建的会话；其余几项改完立刻生效。",
        "Default mode, default permission, and the retention, subagent limits and commit attribution further down only apply to new sessions; the rest take effect immediately.",
      )}
    >
      <SettingRows>
        {/* 默认会话模式：只存本机（与主题、过程展示同一类），只决定**新对话页**
            默认选中哪一档。已经在跑的对话不受影响——模式是 `--bare` 启动参数，
            进程起来之后就定死了，想换就新建一条对话。 */}
        <SettingRow
          title={t("默认会话模式", "Default session mode")}
          desc={t(
            "新对话默认用哪一档。极简模式只有 Bash 与文件读写；聊天模式只有联网搜索、不读写工作区文件也不运行命令；对话开始后不能切换。",
            "Which mode new conversations start in. Minimal has only Bash and file tools; Chat has web search only, with no workspace files or shell commands; it cannot be changed once a conversation starts.",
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
              { value: "chat", label: t("聊天模式", "Chat") },
            ]}
            menuWidth={168}
          />
        </SettingRow>

        {/* 时间线：与默认会话模式同属「新会话拥有哪些工具 / 能力」。
            它既注册一个内置 MCP 服务，又取代 Todo / Tasks 工具，改的是服务端
            会话能力而不是本机展示偏好，所以放在 CLI 页而不是通用页。
            MCP 注册与工具规则都是进程启动参数，只对新建会话生效。
            定时报告随它一起启用，不再单独设开关。 */}
        <SettingRow
          title={t("时间线", "Timeline")}
          desc={t(
            "开启后模型可用 timeline_* 工具维护持久任务树，输入框上方与右侧栏显示进度；会取代 Todo / Tasks 工具，并按 15 分钟 / 1 小时 / 4 小时在后台生成进展报告（会额外消耗 token）。",
            "Lets the agent maintain a persistent task tree with timeline_* tools and shows progress above the composer and in the sidebar; replaces Todo / Tasks tools and generates progress reports in the background at 15 min / 1 hour / 4 hours (uses extra tokens).",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("时间线", "Timeline")}
            value={settings?.timeline_enabled ? "on" : "off"}
            options={[
              { value: "off", label: t("关闭", "Off") },
              { value: "on", label: t("开启", "On") },
            ]}
            menuWidth={140}
            onChange={(next) => void save({ timeline_enabled: next === "on" })}
          />
        </SettingRow>

        {/* 持久终端：实验性能力。开启后注册 ccweb-terminal MCP 服务，模型可用
            terminal_* 工具在右侧栏的可见终端里跑长命令 / 交互式程序。沙箱内免审批，
            沙箱外走逐次审批；与时间线一样属于新会话能力，只对新建会话生效。 */}
        <SettingRow
          title={t("持久终端", "Persistent terminal")}
          desc={t(
            "开启后模型可用 terminal_* 工具在右侧栏的可见终端里运行长命令或交互式程序，你可以旁观、接管输入或交还给 Agent；沙箱内免审批，沙箱外逐次审批。仅对新建会话生效。",
            "Lets the agent use terminal_* tools in visible sidebar terminals for long-running or interactive work; you can watch, take over, or hand back. Pre-approved only inside the sandbox, otherwise approved per call. Applies to new sessions.",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("持久终端", "Persistent terminal")}
            value={settings?.terminal_enabled ? "on" : "off"}
            options={[
              { value: "off", label: t("关闭", "Off") },
              { value: "on", label: t("开启", "On") },
            ]}
            menuWidth={140}
            onChange={(next) => void save({ terminal_enabled: next === "on" })}
          />
        </SettingRow>

        {/* 默认权限紧挨着命令沙箱：档位集合由沙箱开关决定（沙箱开着才有「仅查看 /
            工作区内修改」），两行分开放会让人在一个页签里找不到另一半。
            它只管**新建会话**用哪一档，已经打开的对话各自记着自己那一份。 */}
        <SettingRow
          title={t("默认权限", "Default permission")}
          desc={t(
            sandboxOff
              ? "沙箱关闭时新建会话使用的权限模式（与沙箱开启时的那一份分开保存）。"
              : "沙箱开启时新建会话使用的权限模式（与沙箱关闭时的那一份分开保存）。",
            sandboxOff
              ? "Permission mode for new sessions while the sandbox is off (stored separately from the sandbox-on value)."
              : "Permission mode for new sessions while the sandbox is on (stored separately from the sandbox-off value).",
          )}
        >
          {(() => {
            // 两份默认各存各的，这一行显示 / 保存的是**当前开关对应那一份**
            // （`permissionField`，见上面那段注释）。切换沙箱不动任何一份。
            const shown = resolveDefaultPermissionMode(settings?.[permissionField], sandboxUsable);
            return (
              <Select
                variant="pill"
                ariaLabel={t("默认权限", "Default permission")}
                // 存下来的值可能不在这一套集合里（迁移后的老配置、手改的配置文件），
                // 那时要回落这一套的默认档，否则下拉会显示一个列表里没有的项。
                // **`plan` 例外**：撤出菜单后老配置里可能还躺着它，如实显示而不是折成
                // 别的档（见 resolvePermissionMode 的注释）。
                value={shown}
                onChange={(next) => void changeDefaultMode(next)}
                // 图标与对话框里那一份是同一套（`permissionModeIcon`）：两处菜单摆在一起时
                // 同一档就得是同一个形状，否则「仅查看」在两个入口看起来像两件东西。
                leading={permissionModeIcon(shown, 13)}
                options={defaultPermissionModeOptionsFor(shown, sandboxUsable).map((m) => ({
                  value: m,
                  label: permissionLabel(m, locale, sandboxUsable),
                  // 说明里的「跳出沙箱」只在真的有沙箱时才成立（见 `permissionModeHint`）。
                  hint: permissionModeHint(m, locale, sandboxUsable),
                  icon: permissionModeIcon(m),
                  danger: isDangerousPermissionMode(m),
                }))}
                menuWidth={240}
              />
            );
          })()}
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

        {/* 自动审查：与命令沙箱同属「权限菜单里有哪些档位」的决定项，但它是会话级
            选择，不能充当默认权限（设置里存不了它，权限菜单之外也不显示）。
            默认关闭：它依赖中转服务端实现 safeguards，且每次需要检查的工具调用都会
            多一次分类器请求。 */}
        <SettingRow
          title={t("自动审查", "Auto review")}
          desc={t(
            "提供「自动审查」访问模式：每次工具调用前，由模型对照你的要求检查，获准的调用立即运行，被拒绝的调用等你审批；不使用命令沙箱，需要官方 API 或中转服务支持 safeguards。",
            "Offers Auto review: before each tool call, a model checks it against your request — approved calls run immediately and denied calls wait for your approval. It does not use the command sandbox and requires the official API or a relay that supports safeguards.",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("自动审查", "Auto review")}
            value={autoModeEnabled ? "on" : "off"}
            options={[
              { value: "on", label: t("开启", "On") },
              { value: "off", label: t("关闭", "Off") },
            ]}
            menuWidth={140}
            onChange={(next) => void save({ auto_mode_enabled: next === "on" })}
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
            <Stepper
              value={shownSessions}
              min={SESSIONS_MIN}
              max={SESSIONS_MAX}
              step={SESSIONS_STEP}
              onChange={setSessionsFromStepper}
              decreaseLabel={t("减少常驻会话数", "Decrease resident sessions")}
              increaseLabel={t("增加常驻会话数", "Increase resident sessions")}
            />
            <span className="text-[11.5px] text-muted">{t("个", "sessions")}</span>
          </div>
        </SettingRow>

        <SettingRow
          title={t("空闲回收", "Idle recycle")}
          desc={t("会话闲置这么久了就结束进程，下次打开会重新接上。", "End the process after this much idle time; reopening reconnects it.")}
        >
          <div className="flex items-center gap-1.5">
            <Stepper
              value={shownIdle}
              min={IDLE_MIN}
              max={IDLE_MAX}
              step={IDLE_STEP}
              onChange={setIdleFromStepper}
              decreaseLabel={t("缩短空闲回收", "Decrease idle timeout")}
              increaseLabel={t("延长空闲回收", "Increase idle timeout")}
            />
            <span className="text-[11.5px] text-muted">{t("分钟", "min")}</span>
          </div>
        </SettingRow>

        {/* 转录保留期：claude 自己的 `cleanupPeriodDays`，我们只是把它做成设置项。
            放在「空闲回收」后面是刻意的——两行都是「什么时候清掉东西」，但清的
            对象不同（一个是常驻进程，一个是磁盘上的转录）。
            **这一项同时写两处**：会话进程的 `--settings`（管 ccweb 起的对话）与
            claude 的用户级 settings.json（管用户在终端里裸跑的 `claude`）。
            两处必须说同一个数——sweep 是全局的，用跑它那个进程自己那份保留期扫
            所有 project 目录，只写一处的话裸跑那次会按 CLI 默认的 30 天把这里的
            转录一起删掉（实测删过 567 条，见坑库 persistence-replay 4.4.2）。
            **清理依据是转录文件的 mtime**，而每条消息追加都会刷新它，所以倒计时
            从「最后一次发消息」起算，不是创建时间——这一点必须写在说明里，
            否则用户会以为「昨天的对话 180 天后一定被删」。 */}
        <SettingRow
          title={t("转录保留期", "Transcript retention")}
          desc={t(
            `claude 保留对话记录的时长（${CLEANUP_MIN}–${CLEANUP_MAX} 天），按每条对话最后一次活动的时间算。会同时写进 claude 的 settings.json，终端里直接跑的 claude 也按它清理；改完对新建会话生效，清理每天最多跑一次。`,
            `How long claude keeps conversation records (${CLEANUP_MIN}–${CLEANUP_MAX} days), counted from each conversation's last activity. Also written to claude's own settings.json so a claude run from a terminal uses the same window; changes apply to new sessions, and the sweep runs at most once a day.`,
          )}
        >
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              value={cleanupDraft}
              onChange={(e) => setCleanupDraft(e.target.value.replace(/[^\d]/g, ""))}
              onBlur={commitCleanup}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              aria-label={t("转录保留期", "Transcript retention")}
              className={`w-20 text-center font-mono ${SETTINGS_INPUT}`}
            />
            <span className="text-[11.5px] text-muted">{t("天", "days")}</span>
          </div>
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
            className={`w-20 text-center font-mono ${SETTINGS_INPUT}`}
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
            沙箱开关决定，插进去会拆散那一对（见本组件顶部的顺序说明）。
            控件是一颗按钮（与「查看快捷键」同一形态）：列表长短不定，一行一项
            塞进设置行会把下面几行挤出屏幕，所以编辑在弹窗里做。 */}
        <SettingRow
          title={t("免审批命令前缀", "Pre-approved command prefixes")}
          desc={
            sandboxOff ? (
              // 沙箱关掉时后端**不加**这些规则（见 main.go 的注入点）：没有沙箱时
              // 一份 allow 规则就是「免审批 + 无隔离」，实测能直接写穿工作区外。
              // 这里必须如实说，否则用户会以为填了却没生效。
              <span className="text-amber-700 dark:text-amber-400">
                {t(
                  "命令沙箱已关闭，这些前缀暂不生效。",
                  "The command sandbox is off, so these prefixes are not applied.",
                )}
              </span>
            ) : undefined
          }
        >
          <Button size="sm" onClick={() => setPrefixesOpen(true)}>
            {t("编辑前缀", "Edit prefixes")}
          </Button>
        </SettingRow>

        {/* 提交署名排在整页最末：它**不归 ccweb 执行**，只是把 claude 的
            `attribution` 设置项转成一颗开关（关 = commit/pr/sessionUrl 全清空）。
            放在页尾是因为它与上面「宿主自己执行」的几项性质又不同：改完只影响
            新进程，且连用户在终端里裸跑的 claude 也一起变（那一份写进用户级
            settings.json）。**默认关闭**——单人本地开发（AGENTS.md 约定 18），
            提交信息是给人看的工作记录，多一行机器署名只是噪音。
            说明里必须点明「管不到文档里的徽章」：那类「Generated with …」是模型
            写进正文的，CLI 没有开关，写成「关掉就没有徽章了」会是一句假话。 */}
        <SettingRow
          title={t("提交署名", "Commit attribution")}
          desc={t(
            "让 Claude 在提交与 PR 描述里加署名（Co-Authored-By）。只影响 git，管不到模型写进文档正文的徽章。",
            "Let Claude add a Co-Authored-By trailer to commits and an attribution line to pull requests. Git only — badges written into documents are unaffected.",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("提交署名", "Commit attribution")}
            value={settings?.commit_attribution ? "on" : "off"}
            options={[
              { value: "off", label: t("关闭", "Off") },
              { value: "on", label: t("开启", "On") },
            ]}
            menuWidth={140}
            onChange={(next) => void save({ commit_attribution: next === "on" })}
          />
        </SettingRow>

        {/* 非必要流量开关排在整页最末：与提交署名同一性质——只是把一个 CLI 开关
            做成设置项，改完只影响新会话。但方向相反：默认「拦截」（注入
            `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`），「允许」才不注入——
            NAS 部署下这些请求本来一个都发不出去，拦掉是更合理的默认。
            说明点到为止：只讲那条真实存在的代价（部分插件装不了，想装再允许），
            其余被挡的功能（更新检查、遥测）对本部署本来就不生效，写进去只是噪音。 */}
        <SettingRow
          title={t("非必要流量", "Nonessential traffic")}
          desc={t(
            "拦截 CLI 除模型对话外的联网请求。代价：部分插件会因下载被拦而装不上，需要时选「允许」；只对新建会话生效。",
            "Blocks the CLI's non-model network requests. Trade-off: some plugins fail to install because their download is blocked — choose “Allow” when needed. Applies to new sessions.",
          )}
        >
          <Select
            variant="pill"
            ariaLabel={t("非必要流量", "Nonessential traffic")}
            value={settings?.nonessential_traffic_allowed ? "allowed" : "blocked"}
            options={[
              { value: "blocked", label: t("拦截", "Blocked") },
              { value: "allowed", label: t("允许", "Allowed") },
            ]}
            menuWidth={140}
            onChange={(next) => void save({ nonessential_traffic_allowed: next === "allowed" })}
          />
        </SettingRow>
      </SettingRows>

      <BashPrefixDialog
        open={prefixesOpen}
        onClose={() => setPrefixesOpen(false)}
        value={settings?.bash_prefixes ?? []}
        onSave={(next) => save({ bash_prefixes: next })}
      />
    </SettingsPage>
  );
}
