import { NO_AUTOFILL } from "../../../lib/autofill";
import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../../store/useAppStore";
import { getToken, setToken } from "../../../lib/runtime";
import { useT } from "../../../lib/i18n";
import { setThemePreference, themePreference } from "../../../lib/theme";
import {
  COLLAPSE_TIMINGS,
  FOLDED_REPLIES,
  PROCESS_VIEWS,
  setCollapseTiming,
  setFoldedReplies,
  setProcessView,
  useCollapseTiming,
  useFoldedReplies,
  useProcessView,
} from "../../../lib/viewMode";
import { isValidWaitLabel, setWaitLabel, useWaitLabel, waitLabelWidth, WAIT_LABEL_MAX } from "../../../lib/waitLabel";
import { BUSY_ENTER_BEHAVIORS, setBusyEnter, useBusyEnter, type BusyEnterBehavior } from "../../../lib/busyEnter";
import { LINK_TARGETS, setLinkOpen, useLinkOpen, type LinkOpenTarget } from "../../../lib/linkOpen";
import { detectPlatform, keyboardHint, keysOf } from "../../../lib/shortcuts";
import { Button } from "../../common/Button";
import { Select } from "../../common/Select";
import { Segmented, SETTINGS_INPUT, SETTINGS_INPUT_INVALID, SettingRow, SettingRows, SettingsPage, Stepper } from "./Section";
import { useSettingsSaveToast } from "./SettingsToast";

const THEMES = ["light", "dark", "system"] as const;
const LOCALES = ["zh", "en"] as const;

export function GeneralSettings() {
  const t = useT();
  const settings = useAppStore((s) => s.settings);
  const info = useAppStore((s) => s.info);
  const saving = useAppStore((s) => s.settingsSaving);
  const saveSettings = useAppStore((s) => s.saveSettings);
  // 保存回执走弹窗内容区顶部那条（页面窄 / 内容长时页头那颗会被挤到看不见）。
  const saveToast = useSettingsSaveToast(saving);
  const [token, setTokenDraft] = useState(getToken());

  const save = async (patch: Parameters<typeof saveSettings>[0]) => {
    const ok = await saveSettings(patch);
    if (ok) saveToast.saved();
  };

  // 主题只存在浏览器：进页面读缓存，切换直接写 DOM + localStorage，不调后端。
  const [theme, setTheme] = useState(themePreference);
  const locale = settings?.locale || "zh";
  const fontSize = settings?.font_size || 15;
  /**
   * 字号按钮的本地递进值：`settings` 要等 PUT 回来才更新，按它算的话连点两次
   * 「+」都是 15→16（第二次读到的还是 15），用户以为按钮没反应。
   * 请求回来后清掉，回到 store 的权威值。
   */
  const [pendingFontSize, setPendingFontSize] = useState<number | null>(null);
  const shownFontSize = pendingFontSize ?? fontSize;
  // 连续点字号：请求必须串行（否则两个 PUT 并发、落库顺序不定），且只有**最后一次**
  // 的回包才能清 pending（先回的那个清了会让字号回跳一下）。
  const fontSaveSeq = useRef(0);
  const fontSaveChain = useRef<Promise<void>>(Promise.resolve());
  const applyFontSize = (next: number) => {
    if (next === shownFontSize) return;
    setPendingFontSize(next);
    const seq = ++fontSaveSeq.current;
    fontSaveChain.current = fontSaveChain.current.then(async () => {
      await save({ font_size: next });
      if (fontSaveSeq.current === seq) setPendingFontSize(null);
    });
  };
  // 过程展示只存本设备（和主题同理）：手机要挤、桌面可以宽松。
  const view = useProcessView();
  const timing = useCollapseTiming();
  const replies = useFoldedReplies();
  // 回合进行中的发送行为（对齐 DSH 的「繁忙时的发送行为」）：Enter 与发送按钮共用一档，
  // Ctrl/⌘+Enter 永远用另一档。只存本机，和过程展示同理。
  const busyEnter = useBusyEnter();
  // 对话里的链接去处（只存本机，与过程展示同理）。
  const linkTarget = useLinkOpen();
  // 速查面板的开关住在 store 里（`App` 挂的那一份要能从这里打开）。
  const setShortcutsOpen = useAppStore((s) => s.setShortcutsOpen);
  // 键帽按接收输入的设备给：NAS 是 Linux，但用户可能在 mac 上开这个页面。
  const platform = detectPlatform();
  // 计时行文案同样只存本设备：输入框里的草稿与「已生效」的值要分开，
  // 不合法的中间态（打了两个字母）不能进 localStorage。
  const waitLabel = useWaitLabel();
  const [labelDraft, setLabelDraft] = useState(waitLabel);
  const labelInvalid = labelDraft.trim() !== "" && !isValidWaitLabel(labelDraft);
  /**
   * 抽屉按 Esc 直接 onClose（Dialog 不派发 blur），只靠 onBlur 落盘会在「打了字按 Esc
   * 关掉」时静默丢掉这次输入。卸载时补一次提交。
   */
  const unmountCommit = useRef<() => void>(() => {});
  useEffect(() => () => unmountCommit.current(), []);

  const commitLabel = () => {
    if (!isValidWaitLabel(labelDraft)) {
      setLabelDraft(waitLabel); // 不合法：退回上次生效的值
      return;
    }
    const next = labelDraft.trim();
    setWaitLabel(next);
    setLabelDraft(next); // 输入框跟着显示落盘后的样子（去掉首尾空白）
  };
  // 每次渲染都把「当前输入框内容」这次提交挂上去：卸载时调用它。
  // 只落合法值——不合法的那份本来就不该进 localStorage。
  unmountCommit.current = () => {
    const next = labelDraft.trim();
    if (next !== waitLabel && isValidWaitLabel(next)) setWaitLabel(next);
  };

  // 每行的说明跟着当前选中值走：三档/两档的具体差别没法塞进标题，又不想让
  // 分段控件下面再挂一行解释（那正是排版稀疏的来源）。
  const viewHint =
    view === "concise"
      ? t(
          "连续的过程折成一行摘要（已读取文件并运行了命令），点开才看每一步。",
          "Consecutive steps fold into one summary line; click to see each step.",
        )
      : view === "standard"
        ? t(
            "不分组：每一步各占一行，工具操作折成一行，点开看正文。",
            "No grouping: each step keeps its own line, tool calls fold into one line you can open.",
          )
        : t("每一步都是完整卡片，命令、diff 与输出直接铺在对话里。", "Every step is a full card: command, diff and output laid out inline.");
  const timingHint =
    timing === "onComplete"
      ? t("一轮跑完就把这一轮的过程收进开头一行，只留正文输出。", "When a turn finishes, its process folds into one line at the top, leaving only the replies.")
      : t("一轮跑完后过程仍然展开，等你发出下一条消息再收起来。", "A finished turn stays expanded until you send the next message.");
  const repliesHint =
    replies === "all"
      ? t("阶段回复与最终答案都保留，只收起过程。", "Intermediate replies and the final answer both stay; only the process folds.")
      : t("被折叠的轮次只留最后一条回答，阶段回复随过程一起收起。", "Folded turns keep only their last reply; intermediate replies hide with the process.");
  const busyEnterHint =
    busyEnter === "steer"
      ? t(
          "回合进行中发送＝立刻并入本轮，在下一个工具边界接住；Ctrl/⌘+Enter 改为排队。",
          "While a turn runs, sending interjects right away and is merged at the next tool boundary; Ctrl/⌘+Enter queues instead.",
        )
      : t(
          "回合进行中发送＝排队，等本轮结束后自动发出；Ctrl/⌘+Enter 改为立刻插话。",
          "While a turn runs, sending queues and is delivered when the turn ends; Ctrl/⌘+Enter interjects right away.",
        );
  // 链接去处这一行的说明跟着当前值走：两档的差别只有一句话能说清（同一页还是新页面）。
  const linkTargetHint =
    linkTarget === "tab"
      ? t(
          "点对话里的链接，在右侧栏的浏览器标签里打开，不离开当前页。",
          "Links in the chat open in the sidebar browser tab, without leaving this page.",
        )
      : t(
          "点对话里的链接，在浏览器的新标签页里打开。",
          "Links in the chat open in a new browser tab.",
        );

  // 思考翻译：一个下拉同时表达开关与服务；自定义模型时再多一个已添加模型下拉。
  const translation = settings?.thinking_translation ?? { mode: "off", provider: "", model: "" };
  const translationMode = translation.mode || "off";
  const translationModelOptions: { value: string; label: string }[] = [];
  for (const p of settings?.providers ?? []) {
    for (const m of p.models ?? []) {
      translationModelOptions.push({
        value: `${p.id}\u0000${m}`,
        label: `${p.name || p.id} · ${p.model_meta?.[m]?.name || m}`,
      });
    }
  }
  const currentTranslationModel =
    translation.provider && translation.model ? `${translation.provider}\u0000${translation.model}` : "";
  const translationModelMissing =
    currentTranslationModel !== "" && !translationModelOptions.some((o) => o.value === currentTranslationModel);
  const translationModelList = translationModelMissing
    ? [
        {
          value: currentTranslationModel,
          label: `${t("不可用", "Unavailable")} · ${translation.model}`,
        },
        ...translationModelOptions,
      ]
    : translationModelOptions;
  const translationHint =
    translationMode === "bing"
      ? t("用 Bing 翻译展开的思考，内容会发送给 Bing。", "Translates expanded reasoning with Bing; text is sent to Bing.")
      : translationMode === "google"
        ? t("用 Google 翻译展开的思考，内容会发送给 Google。", "Translates expanded reasoning with Google; text is sent to Google.")
        : translationMode === "follow"
          ? t("用当前对话的模型翻译展开的思考，可能产生额外费用。", "Uses the conversation's model; may incur extra charges.")
          : translationMode === "custom"
            ? t("用所选模型翻译展开的思考，可能产生额外费用。", "Uses the selected model; may incur extra charges.")
            : t("关闭。展开的思考只显示原文。", "Off. Expanded reasoning shows the original text only.");
  const saveTranslation = (next: { mode: string; provider?: string; model?: string }) => {
    let provider = next.provider ?? translation.provider ?? "";
    let model = next.model ?? translation.model ?? "";
    // 切到自定义模型时，旧选择可能已被从模型页删掉（悬空引用）；这时不要把它
    // 连同 custom 档位一起提交，否则后端校验拒绝会让用户永远切不过去。清空后
    // 先保存「未选模型」，等二级下拉选好再提交。
    if (next.mode === "custom" && next.provider === undefined) {
      const key = provider && model ? `${provider}\u0000${model}` : "";
      if (key === "" || !translationModelOptions.some((o) => o.value === key)) {
        provider = "";
        model = "";
      }
    }
    void save({
      thinking_translation: { mode: next.mode, provider, model },
    });
  };

  return (
    <SettingsPage
      title={t("通用设置", "General")}
      desc={t(
        "外观、字号与会话里怎么展示过程。这一页大多只作用于本机浏览器，改完立刻生效。",
        "Appearance, text size, and how a turn is laid out. Most of these are local to this browser and apply immediately.",
      )}
    >
      <SettingRows>
        <SettingRow title={t("外观", "Appearance")} desc={t("选择浅色、深色，或跟随系统。", "Choose light, dark, or follow the system.")}>
          <Segmented
            ariaLabel={t("外观", "Appearance")}
            value={theme}
            items={THEMES.map((item) => ({
              value: item,
              label: item === "light" ? t("浅色", "Light") : item === "dark" ? t("深色", "Dark") : t("跟随系统", "System"),
            }))}
            onChange={(next) => {
              setThemePreference(next);
              setTheme(next);
            }}
          />
        </SettingRow>

        <SettingRow title={t("语言", "Language")} desc={t("切换界面语言；模型与工具输出保持原文。", "Switch the interface language; model and tool output stays as-is.")}>
          <Segmented
            ariaLabel={t("语言", "Language")}
            value={locale === "en" ? "en" : "zh"}
            items={LOCALES.map((item) => ({ value: item, label: item === "zh" ? "简体中文" : "English" }))}
            onChange={(next) => void save({ locale: next })}
          />
        </SettingRow>

        <SettingRow
          title={t("字号", "Font size")}
          desc={
            <>
              {t(
                "会话正文与输入框的字号；工具行、思考、代码块与标题按同一根轴联动。",
                "Conversation and composer text; tool rows, reasoning, code and headings follow the same axis.",
              )}
              {/* 预览挂在说明下面：单独占一行会让这一项比别的行高出一截。
                  预览里叠三档，让「联动」是看得见的：正文 / 工具行 / 代码块
                  各挂一个档位类，拖 ± 时三行一起变。 */}
              <span className="mt-1 flex flex-col gap-0.5">
                <span className="chat-text min-w-0 truncate text-muted">
                  {t("Claude 会在当前工作区读取文件并执行命令。", "Claude reads files and runs commands in the current workspace.")}
                </span>
                <span className="chat-secondary min-w-0 truncate text-faint">
                  {t("读取 src/App.tsx · 运行 npm test", "Read src/App.tsx · ran npm test")}
                </span>
                <span className="chat-code min-w-0 truncate font-mono text-faint">
                  {"npm test -- --watch=false"}
                </span>
              </span>
            </>
          }
        >
          <div className="flex items-center gap-1.5">
            <Stepper
              value={shownFontSize}
              min={12}
              max={20}
              onChange={applyFontSize}
              decreaseLabel={t("减小字号", "Decrease font size")}
              increaseLabel={t("增大字号", "Increase font size")}
            />
            <span className="text-[11.5px] text-muted">px</span>
          </div>
        </SettingRow>

        {/* 会话标题：宿主直接请求对话模型，不经过 CLI，也不改任何进程启动参数，
            所以它是「通用」而不是「CLI」。改完对下一次发消息生效。 */}
        <SettingRow
          title={t("会话标题", "Conversation titles")}
          desc={t(
            "首条消息：只在第一句话后生成一次标题。每条消息：每次发送后重新评估，只有主话题实质变化才改。",
            "First message: generate the title once from the first prompt. Every message: re-evaluate after each send, changing it only when the main topic materially changes.",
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

        <SettingRow title={t("过程展示", "Process display")} desc={viewHint}>
          <Select
            variant="pill"
            ariaLabel={t("过程展示", "Process display")}
            value={view}
            onChange={(next) => setProcessView(next as typeof view)}
            options={PROCESS_VIEWS.map((item) => ({
              value: item,
              label: item === "concise" ? t("简洁", "Concise") : item === "standard" ? t("标准", "Standard") : t("详细", "Detailed"),
            }))}
            menuWidth={140}
          />
        </SettingRow>

        <SettingRow title={t("收起时机", "Collapse timing")} desc={timingHint}>
          <Select
            variant="pill"
            ariaLabel={t("收起时机", "Collapse timing")}
            value={timing}
            onChange={(next) => setCollapseTiming(next as typeof timing)}
            options={COLLAPSE_TIMINGS.map((item) => ({
              value: item,
              label: item === "onComplete" ? t("完成时收起", "On completion") : t("下次发送时收起", "On next message"),
            }))}
            menuWidth={168}
          />
        </SettingRow>

        <SettingRow title={t("收起后的回复", "Replies after folding")} desc={repliesHint}>
          <Select
            variant="pill"
            ariaLabel={t("收起后的回复", "Replies after folding")}
            value={replies}
            onChange={(next) => setFoldedReplies(next as typeof replies)}
            options={FOLDED_REPLIES.map((item) => ({
              value: item,
              label: item === "all" ? t("全部回复", "All replies") : t("仅最终回答", "Final answer only"),
            }))}
            menuWidth={168}
          />
        </SettingRow>

        <SettingRow title={t("思考翻译", "Thinking translation")} desc={translationHint}>
          <Select
            variant="pill"
            ariaLabel={t("思考翻译", "Thinking translation")}
            value={translationMode}
            onChange={(next) => saveTranslation({ mode: next })}
            options={[
              { value: "off", label: t("关闭", "Off") },
              { value: "bing", label: "Bing" },
              { value: "google", label: "Google" },
              { value: "follow", label: t("跟随对话模型", "Conversation model") },
              { value: "custom", label: t("自定义模型", "Custom model") },
            ]}
            menuWidth={168}
          />
        </SettingRow>

        {translationMode === "custom" && (
          <SettingRow
            title={t("翻译模型", "Translation model")}
            desc={t("选择用于翻译思考的模型。", "Model used to translate reasoning.")}
          >
            <Select
              variant="pill"
              ariaLabel={t("翻译模型", "Translation model")}
              value={translationModelList.some((o) => o.value === currentTranslationModel) ? currentTranslationModel : ""}
              placeholder={
                translationModelOptions.length === 0
                  ? t("请先在模型页添加模型", "Add a model first")
                  : t("选择翻译模型", "Select a model")
              }
              options={translationModelList}
              onChange={(next) => {
                const sep = next.indexOf("\u0000");
                const provider = sep >= 0 ? next.slice(0, sep) : "";
                const model = sep >= 0 ? next.slice(sep + 1) : "";
                if (provider && model) saveTranslation({ mode: "custom", provider, model });
              }}
              menuWidth={240}
            />
          </SettingRow>
        )}

        {/* 只有「环境变量令牌」这一种凭据在这里填；TCP 访问密码在「设置 → 访问」里管。 */}
        {info?.auth_mode === "token" && (
          <SettingRow
            stacked
            title={t("访问令牌", "Access token")}
            desc={t("后端启用了 CCWEB_AUTH_TOKEN。令牌只保存在本浏览器。", "The backend requires CCWEB_AUTH_TOKEN. The token is stored only in this browser.")}
          >
            <div className="flex gap-2">
              {/* 明文显示：令牌要自己核对粘贴结果，遮成圆点反而没法确认。
                  自动填充仍由 NO_AUTOFILL 挡掉。 */}
              <input
                {...NO_AUTOFILL}
                type="text"
                value={token}
                onChange={(e) => setTokenDraft(e.target.value)}
                className={`min-w-0 flex-1 font-mono ${SETTINGS_INPUT}`}
                placeholder="CCWEB_AUTH_TOKEN"
              />
              <button
                type="button"
                onClick={() => {
                  setToken(token.trim());
                  location.reload();
                }}
                className="shrink-0 rounded-lg bg-ink px-3 py-1.5 text-[12px] font-medium text-canvas hover:opacity-90"
              >
                {t("保存并重新加载", "Save and reload")}
              </button>
            </div>
          </SettingRow>
        )}

        {/* 回合进行中的发送行为（对齐 DSH 的「繁忙时的发送行为」）：Enter 与右下角发送
            按钮共用一档、Ctrl/⌘+Enter 永远用另一档。它换的是输入手感，不是会话行为，
            所以只存本机（`lib/busyEnter.ts`），不进 settings.json。 */}
        <SettingRow title={t("繁忙时的发送行为", "Send behavior while busy")} desc={busyEnterHint}>
          <Select
            variant="pill"
            ariaLabel={t("繁忙时的发送行为", "Send behavior while busy")}
            value={busyEnter}
            onChange={(next) => setBusyEnter(next as BusyEnterBehavior)}
            options={BUSY_ENTER_BEHAVIORS.map((behavior) => ({
              value: behavior,
              label: behavior === "queue" ? t("排队发送", "Queue") : t("插话发送", "Steer"),
            }))}
            menuWidth={140}
          />
        </SettingRow>

        {/* 对话里的链接去处：默认在右侧栏的「浏览器」标签里打开（对话不离开当前页），
            也可以选浏览器新标签页——那是这条功能之前的行为。只存本机。 */}
        <SettingRow
          title={t("链接打开方式", "Where links open")}
          desc={linkTargetHint}
        >
          <Select
            variant="pill"
            ariaLabel={t("链接打开方式", "Where links open")}
            value={linkTarget}
            onChange={(next) => setLinkOpen(next as LinkOpenTarget)}
            options={LINK_TARGETS.map((target) => ({
              value: target,
              label: target === "tab" ? t("侧栏标签", "Sidebar tab") : t("浏览器标签页", "Browser tab"),
            }))}
            menuWidth={148}
          />
        </SettingRow>

        <SettingRow
          title={t("快捷键", "Keyboard shortcuts")}
          desc={t(
            "查看当前可用的快捷键和输入操作；键位固定，不可自定义。",
            "See the available shortcuts and input actions. Bindings are fixed and cannot be customized.",
          )}
        >
          <Button
            size="sm"
            // 悬停里给一次键位，省掉「先点开再看」那一步（对齐 DSH 那颗按钮的提示）。
            // 没有绑定时（不该发生）只给标签，不摆一个空提示。
            title={keyboardHint(keysOf("help", platform)) || undefined}
            aria-keyshortcuts={keyboardHint(keysOf("help", platform)) || undefined}
            onClick={() => setShortcutsOpen(true)}
          >
            {t("查看快捷键", "View shortcuts")}
          </Button>
        </SettingRow>

        {/* 计时行那句「少女祈祷中」的自定义文案（`lib/waitLabel`）：一行说明写清「换的是
            哪句话 + 口径」，再凑第二条解释就是噪音。不合法时边框变红、失焦后退回上次
            生效的值：悄悄吞掉输入等于让人以为自己没敲进去。
            输入框右端那个小计数器是实时的口径反馈——中英混写时「宽了几个字符」光看
            字数看不出来（四个汉字就已经 8 了）。 */}
        <SettingRow
          title={t("自定义", "Custom")}
          desc={t("计时行的那句等待文案；6–12 个字符，汉字算 2 个。", "The waiting text next to the timer; 6–12 characters, CJK counts as 2.")}
        >
          <div className="relative">
            <input
              {...NO_AUTOFILL}
              value={labelDraft}
              onChange={(e) => setLabelDraft(e.target.value)}
              onBlur={commitLabel}
              onKeyDown={(e) => {
                // Enter 只是「提交」的手势：真正落盘的那一次在 blur 里，
                // 两条路都写会让回退逻辑分叉。
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              aria-label={t("自定义", "Custom")}
              aria-invalid={labelInvalid || undefined}
              placeholder={t("少女祈祷中", "Waiting on Claude")}
              className={`w-40 pr-10 ${SETTINGS_INPUT} ${labelInvalid ? SETTINGS_INPUT_INVALID : ""}`}
            />
            {labelDraft.trim() !== "" && (
              <span
                aria-hidden
                className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 font-mono text-[10px] tabular-nums ${
                  labelInvalid ? "text-warn" : "text-faint"
                }`}
              >
                {waitLabelWidth(labelDraft)}/{WAIT_LABEL_MAX}
              </span>
            )}
          </div>
        </SettingRow>
      </SettingRows>
    </SettingsPage>
  );
}
