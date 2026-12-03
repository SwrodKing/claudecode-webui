import { useMemo, useState } from "react";
import type { PermissionPayload, PermissionSuggestion } from "../../transport/types";
import { useLocale, useT } from "../../lib/i18n";
import { IconAlert, IconShield, IconSubagent } from "../common/Icons";
import { useAppStore } from "../../store/useAppStore";
import { subagentLabel } from "../../lib/subagents";
import { Markdown } from "../common/Markdown";
import { CommandSource } from "../common/CommandSource";
import { bashExtraInput, bashParams } from "../../lib/bashParams";

export interface PermissionReply {
  allow: boolean;
  updatedInput?: unknown;
  updatedPermissions?: unknown;
  message?: string;
}

interface Props {
  perm: PermissionPayload;
  onReply: (opts: PermissionReply) => void;
}

/**
 * 工具审批面板。
 *
 * `permission_suggestions` 是后端原样透传的「可选项」，直接对应按钮：
 *   addRules → 始终允许这类调用（把规则写回设置）
 *   setMode  → 切到更宽松的权限模式
 * 这也是本项目相对 TUI 的增强点：可以把命令编辑后再放行（updatedInput）。
 */
export function PermissionPanel({ perm, onReply }: Props) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => safePretty(perm.input));
  const [editError, setEditError] = useState<string | null>(null);

  // 子代理里的工具调用会带 agent_id：标出归属，并允许跳到那个子代理的对话。
  const agentId = perm.agent_id;
  const showSubagent = useAppStore((s) => s.showSubagent);
  /**
   * 只订阅当前会话的消息数组：整份 `s.items` 会让别的会话的每一帧都把这张审批卡
   * 重画一遍（审批卡在界面上是常驻的，重画的代价比消息行更高）。
   */
  const sessionItems = useAppStore((s) => (s.activeId ? s.items[s.activeId] : undefined));
  const fromSubagent = agentId ? subagentLabel(sessionItems ?? [], agentId) : undefined;

  // 计划模式的审批：入参是 {plan: "<整份 Markdown>"}，把 JSON 摊开等于让人读一堆 \n。
  // 只在审批卡上替换展示，「编辑后运行」里仍然是可编辑的 JSON。
  const planText = useMemo(() => {
    if (perm.tool_name !== "ExitPlanMode") return "";
    const input = perm.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return "";
    const plan = (input as Record<string, unknown>).plan;
    return typeof plan === "string" ? plan.trim() : "";
  }, [perm.tool_name, perm.input]);

  /**
   * Bash 的命令正文：审批卡上要读的只有它。
   *
   * 摊成 JSON 会把同一条命令说两遍——`description`（模型写的「这条命令在做什么」）
   * 已经在标题下面显示过一次，JSON 里又来一次；而 `command` 被包在引号里，多行命令
   * 的换行全变成字面量 `\n`，读者得自己在脑子里反转义（截图里那条 heredoc 正是如此）。
   * 所以命令按命令区渲染（`CommandSource`，shellscript 着色 + `$` 提示符），
   * 与对话里的 `BashCard` 同一套长相。
   *
   * **只认 `Bash`**：别的工具也可能有叫 `command` 的入参（`Skill` 之类），但它们的
   * 语义不是「一条要在 shell 里跑的命令」，套上终端绿字只会误导。
   */
  const command = useMemo(() => {
    if (perm.tool_name !== "Bash") return "";
    const input = perm.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return "";
    const raw = (input as Record<string, unknown>).command;
    return typeof raw === "string" ? raw.trim() : "";
  }, [perm.tool_name, perm.input]);

  /**
   * 命令之外的入参：`timeout` / `run_in_background` / `dangerouslyDisableSandbox`
   * 翻成人话（见 `lib/bashParams`），认不出的键原样列出。
   *
   * 摊 JSON 时那块是 `{ "timeout": 300000 }`——读者得自己换算成 5 分钟，而
   * `dangerouslyDisableSandbox: true` 真正的含义（这条命令要跳出沙箱跑）一个字都没说。
   * **认不出的键不能丢**：CLI 版本漂移会带来新参数，少显示一个字段等于让人在一张
   * 写着「待确认」的卡片上凭猜测点允许。
   */
  const params = useMemo(() => (command ? bashParams(perm.input, t, locale) : []), [command, perm.input, t, locale]);
  const extraInput = useMemo(() => {
    if (!command) return "";
    const rest = bashExtraInput(perm.input);
    return rest ? safePretty(rest) : "";
  }, [command, perm.input]);

  const suggestions = useMemo(() => perm.permission_suggestions ?? [], [perm.permission_suggestions]);
  const addRules = suggestions.find((s) => s.type === "addRules") as Extract<PermissionSuggestion, { type: "addRules" }> | undefined;
  const setMode = suggestions.find((s) => s.type === "setMode") as Extract<PermissionSuggestion, { type: "setMode" }> | undefined;

  const allowOnce = () => onReply({ allow: true });
  const allowForever = () => onReply({ allow: true, updatedPermissions: addRules });
  const switchMode = () => onReply({ allow: true, updatedPermissions: setMode });
  const deny = () => onReply({ allow: false, message: t("用户拒绝", "User denied") });

  const allowEdited = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch (e) {
      setEditError(e instanceof Error ? e.message : t("JSON 解析失败", "Invalid JSON"));
      return;
    }
    setEditError(null);
    onReply({ allow: true, updatedInput: parsed });
  };

  const ruleLabel =
    addRules?.rules?.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join("、") ??
    perm.tool_name;

  return (
    <div
      role="dialog"
      aria-label={t("工具调用审批", "Tool permission request")}
      // 背景**必须不透明**：这块浮在对话之上，半透明时下面的消息会透上来，和审批的
      // 命令/JSON 叠在一起（截图里「需要授权：Bash」的正文与工具输出糊成一团）。
      // 浅色用 amber-50、深色用 amber-950，别写 `/80`、`/20` 这类透明度。
      // `shadow-soft` 与提问卡片同一条理由不能用在浮层里：28px 的大外扩阴影会在圆角
      // 外侧留下矩形浅灰块，看起来像「圆角外还有一层方角」。
      className="overflow-hidden rounded-2xl border border-amber-300/70 bg-amber-50 shadow-sm dark:border-amber-800/60 dark:bg-amber-950"
    >
      <div className="flex items-center gap-2 px-3.5 pt-3 text-[13px] font-semibold text-amber-900 dark:text-amber-200">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
          <IconAlert size={15} />
        </span>
        <span>{t("需要授权：", "Permission required: ")}{perm.display_name || perm.tool_name}</span>
        {agentId && (
          <button
            type="button"
            onClick={() => showSubagent(agentId, fromSubagent || agentId)}
            className="inline-flex min-w-0 items-center gap-1 rounded-full bg-amber-100/70 px-2 py-0.5 text-[10px] font-normal text-amber-800 hover:bg-amber-200/70 dark:bg-amber-900/40 dark:text-amber-300"
            title={t("这次调用来自子代理，点开看它的对话", "This call comes from a subagent; open its chat")}
          >
            <IconSubagent size={11} />
            <span className="truncate">{fromSubagent || t("子代理", "Subagent")}</span>
          </button>
        )}
        <span className="ml-auto inline-flex items-center gap-1 rounded-full bg-amber-100/70 px-2 py-0.5 text-[10px] font-normal text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
          <IconShield size={11} />
          {t("待确认", "Pending")}
        </span>
      </div>
      {perm.description && <p className="px-3.5 pt-1 text-[11.5px] leading-relaxed text-amber-800 dark:text-amber-300">{perm.description}</p>}
      {perm.blocked_path && (
        <p className="px-3.5 pt-1 break-all font-mono text-[10.5px] text-amber-700 dark:text-amber-400">{t("路径：", "Path: ")}{perm.blocked_path}</p>
      )}

      {planText ? (
        <div className="dsh-scroll mx-3.5 mt-2 max-h-60 overflow-y-auto rounded-xl border border-amber-200/60 bg-white p-3 dark:border-amber-900/40 dark:bg-black/40">
          <Markdown text={planText} />
        </div>
      ) : command ? (
        // 命令区：与对话里的 `BashCard` 同一套（`bg-cmd` 底色 + `CommandSource` 的
        // shellscript 着色），读者在审批卡和事后的工具卡上看到的是同一种长相。
        // **命令不折行**：换行是语义（heredoc、`&&` 链），自动折行会让一条命令看起来
        // 像两条；长命令横向滚，`.cmd-scroll` 只关横向 overscroll、纵轴留给浏览器。
        // `pb-3` 是给横向滚动条的带子（与 `BashCard` 同一条理由）：overlay 滑块画在
        // 内容上面，不留空它就会横穿最后一行命令。
        <div className="mx-3.5 mt-2 overflow-hidden rounded-xl border border-amber-200/60 bg-cmd dark:border-amber-900/40">
          <pre className="cmd-scroll max-h-60 overflow-auto px-3 pt-2 pb-3 text-[11.5px] leading-relaxed text-cmd-ink">
            <code>
              <CommandSource command={command} />
            </code>
          </pre>
          {(params.length > 0 || extraInput) && (
            <div className="space-y-1.5 border-t border-amber-200/60 px-3 py-1.5 dark:border-amber-900/40">
              {params.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {params.map((p) => (
                    // `warn` 那一档（跳出沙箱）用琥珀色：它是这条命令里唯一会绕开常规
                    // 约束的一环，混在同样灰度的说明里就等于没提示。
                    <span
                      key={p.label}
                      className={`rounded-full px-2 py-0.5 text-[10.5px] ${
                        p.tone === "warn"
                          ? "bg-amber-200/70 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200"
                          : "bg-black/5 text-amber-800 dark:bg-white/10 dark:text-amber-300"
                      }`}
                    >
                      {p.label}
                    </span>
                  ))}
                </div>
              )}
              {extraInput && (
                // 用 `code-scroll` 而不是 `dsh-scroll`：后者是 `overscroll-behavior: contain`，
                // 而这块限高但内容通常只有一两行、没有可滚余量——`contain` 会把滚轮一起
                // 关掉，鼠标停在这行上就滚不动对话（见 styles.css 里 `.dsh-scroll` 那条）。
                <pre className="code-scroll max-h-24 overflow-auto font-mono text-[10.5px] leading-relaxed text-amber-800/80 dark:text-amber-300/70">
                  {extraInput}
                </pre>
              )}
            </div>
          )}
        </div>
      ) : (
        <pre className="mx-3.5 mt-2 max-h-40 overflow-auto rounded-xl border border-amber-200/60 bg-white p-2.5 font-mono text-[11px] leading-relaxed text-ink-2 dark:border-amber-900/40 dark:bg-black/40">
          {safePretty(perm.input)}
        </pre>
      )}

      {editing && (
        <div className="mx-3.5 mt-2">
          <textarea
            className="h-32 w-full rounded-xl border border-amber-300 bg-canvas p-2.5 font-mono text-[11px] outline-none dark:border-amber-800 dark:text-ink"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          {editError && <p className="mt-1 text-[11px] text-danger">{editError}</p>}
          <div className="mt-1.5 flex gap-2">
            <button type="button" onClick={allowEdited} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-emerald-700">
              {t("执行修改后的输入", "Run edited input")}
            </button>
            <button type="button" onClick={() => setEditing(false)} className="rounded-lg px-3 py-1.5 text-[11.5px] text-muted hover:bg-black/5">
              {t("取消编辑", "Cancel editing")}
            </button>
          </div>
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-amber-200/60 px-3.5 py-3 dark:border-amber-900/40">
        <button
          type="button"
          onClick={allowOnce}
          className="rounded-lg bg-ink px-3 py-1.5 text-[11.5px] font-medium text-canvas hover:opacity-90"
        >
          {t("仅此次允许", "Allow once")}
        </button>
        {addRules && (
          // **按钮上不跟规则正文**：`Bash(rm -rf /tmp/x)` 或 `Bash(python3:*)` 会把这一行
          // 撑满、在手机上还折行，而读者此刻要判断的是「放不放这条命令」——规则本身
          // 已经在命令区里看过了。完整规则留在悬停提示里，需要核对时仍查得到。
          <button
            type="button"
            onClick={allowForever}
            title={ruleLabel}
            className="rounded-lg bg-emerald-50 px-3 py-1.5 text-[11.5px] font-medium text-emerald-800 ring-1 ring-emerald-300 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-800"
          >
            {t("始终允许", "Always allow")}
          </button>
        )}
        {setMode?.mode && !addRules && (
          <button
            type="button"
            onClick={switchMode}
            className="rounded-lg bg-sky-50 px-3 py-1.5 text-[11.5px] font-medium text-sky-800 ring-1 ring-sky-300 hover:bg-sky-100 dark:bg-sky-950/40 dark:text-sky-300 dark:ring-sky-800"
          >
            {t("切到", "Switch to")} {setMode.mode} {t("模式", "mode")}
          </button>
        )}
        {!editing && (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="rounded-lg px-3 py-1.5 text-[11.5px] text-muted ring-1 ring-line-strong hover:bg-canvas hover:text-ink"
          >
            {t("编辑后运行", "Edit then run")}
          </button>
        )}
        <button
          type="button"
          onClick={deny}
          className="ml-auto rounded-lg px-3 py-1.5 text-[11.5px] font-medium text-danger ring-1 ring-rose-300 hover:bg-rose-50 dark:ring-rose-900"
        >
          {t("拒绝", "Deny")}
        </button>
      </div>
    </div>
  );
}

function safePretty(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? "";
  } catch {
    return String(v);
  }
}
