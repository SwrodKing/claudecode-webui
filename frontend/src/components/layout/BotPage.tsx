// BOT 页：把钉钉 / QQ 官方机器人接到工作区上。
//
// 布局对齐插件页：页头（标题 + 刷新 / 添加）→ 两个页签（机器人 / 已接入的聊天）→
// 各自的内容。机器人回答「接了哪些机器人、默认怎么起对话」，聊天回答「哪些群与单聊
// 已经在用、各自落在哪条对话」。两件事分开之后，聊天一多不会把机器人配置顶出屏幕，
// 停留在哪一页也不会把另一页的列表一起铺开。
//
// **不需要手填任何 openid**：chat id 由平台事件带进来（QQ 的 group_openid 只能从
// 收到的消息里拿，钉钉的 conversationId 也一样）。用户在平台上把机器人拉进群、
// @ 它一下，我们就拿到了 id，并按机器人配置里的默认值起对话——那条路上没有
// 「新对话页」，所以工作区与权限档位必须在配置机器人时先选好。
//
// 三件必须让用户看见的事实：
//   1. 密钥只写不回显（列表里只有脱敏串与「已设置」）；
//   2. 机器人要的平台权限在平台后台申请（钉钉：企业内机器人收发消息；QQ：群/单聊事件），
//      这里连不上时把平台的错误原样摆出来；
//   3. 改完配置会立刻按新配置重连，不用重启 ccweb。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NO_AUTOFILL } from "../../lib/autofill";
import { useLocale, useT } from "../../lib/i18n";
import { useBotsStore, scanBindIntervalMs, type ScanBindKind } from "../../store/useBotsStore";
import { useAppStore } from "../../store/useAppStore";
import { conversationTitle, permissionLabel } from "../../lib/labels";
import { chatDisplayName, maskChatID } from "../../lib/chatIds";
import {
  EFFORT_DEFAULT,
  effortChoices,
  effortName,
  findOption,
  modelOptionsFromSettings,
} from "../../lib/providerForm";
import { isDangerousPermissionMode, permissionModeOptionsFor } from "../../lib/permissionModes";
import { qrSvg } from "../../lib/qr";
import type { BotAccess, BotBinding, BotDefaults, BotInfo, Selection } from "../../transport/types";
import { Button } from "../common/Button";
import { Dialog } from "../common/Dialog";
import { Select } from "../common/Select";
import { Switch } from "../common/Switch";
import { askConfirm } from "../common/SystemDialogs";
import { IconAlert, IconBot, IconEye, IconEyeOff, IconPlus, IconRefresh, IconTrash } from "../common/Icons";
import { PageShell } from "./FeaturePage";
import { SETTINGS_PANE_FLEX } from "./settings/SettingsSurface";
import { SETTINGS_INPUT } from "./settings/Section";

const PLATFORM_LABEL: Record<string, { zh: string; en: string }> = {
  dingtalk: { zh: "钉钉", en: "DingTalk" },
  lark: { zh: "飞书", en: "Lark" },
  qq: { zh: "QQ", en: "QQ" },
  telegram: { zh: "Telegram", en: "Telegram" },
  weixin: { zh: "微信", en: "WeChat" },
};

/** 飞书两个域名：国内版与国际版是两套 AppID / 密钥，所以逐机器人选。 */
const LARK_DOMAINS: Record<string, { zh: string; en: string }> = {
  feishu: { zh: "飞书（open.feishu.cn）", en: "Feishu (open.feishu.cn)" },
  lark: { zh: "Lark（open.larksuite.com）", en: "Lark (open.larksuite.com)" },
};

/** 平台的 id / 密钥在后台叫什么：各平台叫法不同，混着写会让人填错框。 */
function platformFields(platform: string, t: (zh: string, en: string) => string) {
  switch (platform) {
    case "qq":
      return {
        appIdLabel: t("AppID", "AppID"),
        appIdPlaceholder: "102xxxxxx",
        secretLabel: t("AppSecret", "AppSecret"),
        secretPlaceholder: "",
        // Telegram 只有一整串 Bot Token，界面上不拆成「ID + 密钥」两个框。
        singleToken: false,
      };
    case "lark":
      return {
        appIdLabel: t("App ID", "App ID"),
        appIdPlaceholder: "cli_xxxxxxxxxxxx",
        secretLabel: t("App Secret", "App Secret"),
        secretPlaceholder: "",
        singleToken: false,
      };
    case "telegram":
      return {
        appIdLabel: "",
        appIdPlaceholder: "",
        secretLabel: t("Bot Token", "Bot Token"),
        secretPlaceholder: "123456789:ABCdef…",
        singleToken: true,
      };
    case "weixin":
      // 微信没有 AppID / 密钥对：凭据靠扫码登录换 bot_token（见 BOT 页的
      // 「扫码登录」按钮）。表单里两个框都不出现，只留一句说明。
      return {
        appIdLabel: "",
        appIdPlaceholder: "",
        secretLabel: "",
        secretPlaceholder: "",
        singleToken: true,
        scanLogin: true,
      };
    default:
      return {
        appIdLabel: t("clientId / AppKey", "clientId / AppKey"),
        appIdPlaceholder: "dingxxxxxx",
        secretLabel: t("clientSecret / AppSecret", "clientSecret / AppSecret"),
        secretPlaceholder: "",
        singleToken: false,
      };
  }
}

/** 平台卡片上的名字：飞书要按域名分成「飞书」与「Lark」。 */
function platformName(platform: string, domain: string | undefined, t: (zh: string, en: string) => string) {
  if (platform === "lark" && domain === "lark") return t("Lark", "Lark");
  return t(PLATFORM_LABEL[platform]?.zh ?? platform, PLATFORM_LABEL[platform]?.en ?? platform);
}

/**
 * 「单聊里审批」这个开关要不要显示。
 *
 * **以机器人自己的 `supports_actions` 为准**，不要按平台名写死：那张卡片是后端
 * 按「这个平台的适配器实现了 ActionAdapter 没有」算出来的，写死一份前端镜像
 * 会在加平台时静默不同步（症状是「新平台没有审批开关」，不报错）。
 *
 * 新建时还没有机器人记录，退回「这个平台有没有卡片能力」的静态表。
 */
function supportsActionsOf(platform: string, bots: BotInfo[], editID: string | null): boolean {
  if (editID) {
    const b = bots.find((x) => x.id === editID);
    if (b && b.platform === platform) return !!b.supports_actions;
  }
  return PLATFORMS_WITH_ACTIONS.has(platform);
}

/** 新建时的静态兜底表（与 backend 的 ActionAdapter 实现保持一致）。 */
const PLATFORMS_WITH_ACTIONS = new Set(["lark", "qq", "telegram"]);

const STATE_LABEL: Record<string, { zh: string; en: string }> = {
  online: { zh: "已连接", en: "Connected" },
  connecting: { zh: "连接中", en: "Connecting" },
  offline: { zh: "未连接", en: "Offline" },
  error: { zh: "连接失败", en: "Error" },
};

interface Draft {
  platform: string;
  label: string;
  app_id: string;
  secret: string;
  domain: string;
  enabled: boolean;
  defaults: BotDefaults;
  access: BotAccess;
}

const EMPTY: Draft = {
  platform: "dingtalk",
  label: "",
  app_id: "",
  secret: "",
  domain: "feishu",
  enabled: true,
  defaults: {},
  access: { mode: "open", allowed_users: [], allowed_chats: [], group_mode: "mention", deny_commands: false },
};

/** 「给某个聊天换工作区」的表单状态。 */
interface BindTarget {
  botID: string;
  botLabel: string;
  chatID: string;
  kind: string;
  title: string;
  workspace: string;
}

type BotTab = "bots" | "chats";

export function BotPage({ onClose, onOpenSidebar }: { onClose: () => void; onOpenSidebar?: () => void }) {
  const t = useT();
  const locale = useLocale();
  const data = useBotsStore((s) => s.data);
  const error = useBotsStore((s) => s.error);
  const busy = useBotsStore((s) => s.busy);
  const load = useBotsStore((s) => s.load);
  const remove = useBotsStore((s) => s.remove);
  const update = useBotsStore((s) => s.update);

  const conversations = useAppStore((s) => s.conversations);
  const workspaces = useAppStore((s) => s.workspaces);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const settings = useAppStore((s) => s.settings);
  const refreshConversations = useAppStore((s) => s.refreshConversations);

  /** 当前页签：与插件页一致，默认停在主列表（机器人）。 */
  const [tab, setTab] = useState<BotTab>("bots");
  /** null = 关；Draft = 新增 / 编辑机器人。 */
  const [editing, setEditing] = useState<Draft | null>(null);
  const [editID, setEditID] = useState<string | null>(null);
  /** 正在给哪个聊天改工作区。 */
  const [binding, setBinding] = useState<BindTarget | null>(null);
  /** 正在给哪条微信机器人扫码登录。 */
  const [scanning, setScanning] = useState<BotInfo | null>(null);
  /** 正在配置哪条飞书机器人的用户身份授权（智能体代发）。 */
  const [userAuthBotID, setUserAuthBotID] = useState<string | null>(null);

  useEffect(() => {
    void load();
    if (conversations.length === 0) void refreshConversations();
  }, [load, refreshConversations, conversations.length]);

  // 连接状态是后端实时算的：页面开着时每 5 秒拉一次，别让「已连接」变成一张旧照片。
  // 新出现的聊天（有人在群里 @ 了机器人）也会跟着冒出来。
  useEffect(() => {
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  const workspaceOptions = useMemo(() => {
    const list = Array.isArray(workspaces) ? workspaces : [];
    if (list.length === 0) return [{ value: currentWorkspace, label: currentWorkspace }];
    return list.map((w) => ({ value: w.path, label: w.name || w.path }));
  }, [workspaces, currentWorkspace]);

  const modelOptions = useMemo(() => modelOptionsFromSettings(settings), [settings]);

  const openNew = () => {
    setEditID(null);
    setEditing({
      ...EMPTY,
      platform: data.platforms[0] ?? "dingtalk",
      // 默认工作区预填当前工作区：用户来配机器人时几乎总是想接手上这个项目。
      defaults: { workspace: workspaceOptions[0]?.value ?? currentWorkspace },
      access: { mode: "open", allowed_users: [], allowed_chats: [], group_mode: "mention", deny_commands: false },
    });
  };
  const openEdit = (b: BotInfo) => {
    setEditID(b.id);
    setEditing({
      platform: b.platform,
      label: b.label,
      app_id: b.app_id,
      secret: "",
      domain: b.domain || "feishu",
      enabled: b.enabled,
      defaults: { ...b.defaults },
      access: {
        mode: b.access?.mode === "allowlist" ? "allowlist" : "open",
        allowed_users: [...(b.access?.allowed_users ?? [])],
        allowed_chats: [...(b.access?.allowed_chats ?? [])],
        group_mode: b.access?.group_mode === "all" ? "all" : "mention",
        deny_commands: !!b.access?.deny_commands,
      },
    });
  };

  const submit = async () => {
    if (!editing) return;
    const ok = editID ? await update(editID, editing) : await useBotsStore.getState().create(editing);
    if (ok) setEditing(null);
  };

  const askDelete = async (b: BotInfo) => {
    const confirmed = await askConfirm({
      title: t("删除机器人", "Delete bot"),
      message: t(
        `会停止「${b.label}」的连接，并删掉它的全部聊天绑定；平台那边的应用不会被改动。已经建出来的对话留在列表里。`,
        `This stops "${b.label}" and removes all its chat bindings. The platform-side app is left untouched, and conversations already created stay in the list.`,
      ),
      confirmText: t("删除", "Delete"),
      danger: true,
    });
    if (confirmed) await remove(b.id);
  };

  /** 改某个聊天的工作区（覆盖机器人默认）。 */
  const editBinding = (b: BotInfo, bind: BotBinding) => {
    setBinding({
      botID: b.id,
      botLabel: b.label,
      chatID: bind.chat_id,
      kind: bind.kind,
      title: bind.title ?? "",
      workspace: bind.workspace || b.defaults.workspace || workspaceOptions[0]?.value || currentWorkspace,
    });
  };

  const bindings = data.bots.flatMap((b) => b.bindings.map((bind) => ({ bot: b, bind })));
  // 还没配默认工作区的机器人：给它一条醒目的提示——收到消息只会回一句「请先配置」。
  const unconfigured = data.bots.filter((b) => b.enabled && !b.defaults.workspace);

  return (
    <PageShell
      title={t("BOT", "BOT")}
      onClose={onClose}
      onOpenSidebar={onOpenSidebar}
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            icon={<IconRefresh size={14} />}
            onClick={() => void load()}
            disabled={busy}
          >
            {t("刷新", "Refresh")}
          </Button>
          <Button variant="secondary" size="sm" icon={<IconPlus size={14} />} onClick={openNew} disabled={busy}>
            {t("添加", "Add")}
          </Button>
        </>
      }
      bodyClassName={`${SETTINGS_PANE_FLEX} dsh-scroll overflow-y-auto pr-4 md:pr-6`}
    >
      <div className="mx-auto w-full max-w-3xl">
        {/* 页签：与插件页（已安装 / 插件市场）同一形态——一行文字、底部一条细线、
            选中项压一条 2px 的实线。机器人列表与已接入的聊天回答的是两件事，
            分页之后同一屏只摆一块，聊天多起来也不会把机器人配置顶出屏幕。 */}
        <div role="tablist" aria-label={t("BOT", "BOT")} className="flex items-end gap-5 border-b border-line">
          {(
            [
              ["bots", t("机器人", "Bots")],
              ["chats", t("已接入的聊天", "Connected chats")],
            ] as const
          ).map(([key, label]) => {
            const active = tab === key;
            const count = key === "bots" ? data.bots.length : bindings.length;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(key)}
                className={`relative -mb-px shrink-0 border-b-2 pb-2 pt-1.5 text-[13px] transition ${
                  active ? "border-ink font-medium text-ink" : "border-transparent text-muted hover:text-ink"
                }`}
              >
                {label}
                {count > 0 && <span className="ml-1.5 text-[11px] font-normal text-faint">{count}</span>}
              </button>
            );
          })}
        </div>

        <div className="pt-4">
          {error && (
            <div className="mb-4 flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
              <IconAlert size={12} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          {unconfigured.length > 0 && (
            <div className="mb-4 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
              <IconAlert size={12} className="mt-0.5 shrink-0" />
              <span className="min-w-0">
                {t(
                  `${unconfigured.map((b) => b.label).join("、")} 还没选默认工作区：现在收到消息只会回一句提示。点「编辑」选一个工作区就生效。`,
                  `${unconfigured.map((b) => b.label).join(", ")} has no default workspace yet: incoming messages only get a notice back. Use “Edit” to pick one.`,
                )}
              </span>
            </div>
          )}

          {tab === "bots" ? (
            <>
              <p className="mb-3 text-[11px] leading-relaxed text-muted">
                {t(
                  "钉钉 / 飞书 / QQ / 微信都支持卡片上「扫码绑定」，也可以手工填凭据；Telegram 只能去 @BotFather 拿 Bot Token（国内网络需先配代理）。",
                  "DingTalk / Feishu / QQ / WeChat all support “Scan to bind” on the card, or fill credentials manually; Telegram only takes a Bot Token from @BotFather (configure a proxy first if api.telegram.org is unreachable).",
                )}
              </p>
              {data.bots.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-[12px] text-muted">
                  {t("还没有机器人。点右上角「添加」接入第一个。", "No bots yet. Add one from the top right.")}
                </div>
              ) : (
                <div className="space-y-3">
                  {data.bots.map((b) => (
                    <BotCard
                      key={b.id}
                      bot={b}
                      onEdit={() => openEdit(b)}
                      onDelete={() => void askDelete(b)}
                      onScan={() => setScanning(b)}
                      onUserAuth={() => setUserAuthBotID(b.id)}
                      onToggle={(next) =>
                        void update(b.id, {
                          platform: b.platform,
                          label: b.label,
                          app_id: b.app_id,
                          secret: "",
                          domain: b.domain,
                          enabled: next,
                          defaults: b.defaults,
                        })
                      }
                      disabled={busy}
                      workspaceLabel={
                        workspaceOptions.find((w) => w.value === b.defaults.workspace)?.label ?? b.defaults.workspace ?? ""
                      }
                    />
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <p className="mb-3 text-[11px] leading-relaxed text-muted">
                {t(
                  "机器人收到过消息的群与单聊。每条聊天对应一条对话，第一次收到消息时按默认设置新建，之后一直复用；这里可以把某个聊天换到别的工作区。",
                  "Groups and DMs the bot has heard from. Each chat maps to one conversation, created on the first message with the defaults and reused afterwards; you can move a chat to another workspace here.",
                )}
              </p>
              {bindings.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-[12px] text-muted">
                  {t(
                    "还没有聊天。在群里 @ 一下机器人，它就会出现在这里。",
                    "No chats yet. @ the bot in a group and it shows up here.",
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  {bindings.map(({ bot, bind }) => (
                    <BindingRow
                      key={`${bot.id}:${bind.id}`}
                      bot={bot}
                      bind={bind}
                      conversations={conversations}
                      workspaceLabel={
                        workspaceOptions.find((w) => w.value === (bind.workspace || bot.defaults.workspace))?.label ??
                        (bind.workspace || bot.defaults.workspace || "")
                      }
                      onEdit={() => editBinding(bot, bind)}
                      onUnbind={() => void useBotsStore.getState().unbind(bot.id, bind.id)}
                      disabled={busy}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editID ? t("编辑机器人", "Edit bot") : t("添加机器人", "Add bot")}
        label={editID ? t("编辑机器人", "Edit bot") : t("添加机器人", "Add bot")}
        size="md"
        // **必须有横向内边距**：Dialog 的 body 默认没有 padding（见 Dialog.tsx 的注释），
        // 不给的话输入框会一路铺到面板边沿，框线和弹窗边框重合（用户截图报过）。
        bodyClassName="px-4 py-3.5"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>
              {t("取消", "Cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void submit()}
              disabled={
                busy ||
                !editing?.label.trim() ||
                // 只有 Telegram 必须填 Bot Token（它没有扫码，只能 @BotFather）。
                // 其余平台都可以先空着凭据保存，再到卡片上点「扫码绑定」回填——
                // 微信的凭据更是只有扫码这一条路。编辑时凭据留空一律表示「不改」。
                (editing?.platform === "telegram" ? !editID && !editing?.secret.trim() : false)
              }
            >
              {t("保存", "Save")}
            </Button>
          </div>
        }
      >
        {editing && (
          <BotForm
            draft={editing}
            onChange={setEditing}
            editing={editID !== null}
            platforms={data.platforms}
            workspaceOptions={workspaceOptions}
            modelOptions={modelOptions}
            globalSelected={settings?.selected}
            sandboxEnabled={settings?.sandbox_enabled ?? true}
            autoModeEnabled={settings?.auto_mode_enabled ?? false}
            supportsActions={supportsActionsOf(editing.platform, data.bots, editID)}
            locale={locale}
          />
        )}
      </Dialog>

      <Dialog
        open={binding !== null}
        onClose={() => setBinding(null)}
        title={t("聊天的工作区", "Chat workspace")}
        label={t("聊天的工作区", "Chat workspace")}
        size="sm"
        bodyClassName="px-4 py-3.5"
        footer={null}
      >
        {binding && (
          <BindForm
            target={binding}
            workspaceOptions={workspaceOptions}
            onChange={setBinding}
            onDone={() => setBinding(null)}
          />
        )}
      </Dialog>

      <Dialog
        open={scanning !== null}
        onClose={() => setScanning(null)}
        title={scanBindTitle(scanning?.platform ?? "", t)}
        label={scanBindTitle(scanning?.platform ?? "", t)}
        size="sm"
        bodyClassName="px-4 py-3.5"
        footer={null}
      >
        {scanning && <ScanBindDialog bot={scanning} onDone={() => setScanning(null)} />}
      </Dialog>

      <Dialog
        open={userAuthBotID !== null}
        onClose={() => setUserAuthBotID(null)}
        title={t("飞书用户身份（智能体代发）", "Feishu user identity (agent attribution)")}
        label={t("飞书用户身份（智能体代发）", "Feishu user identity (agent attribution)")}
        size="md"
        bodyClassName="px-4 py-3.5"
        footer={null}
      >
        {userAuthBotID && <LarkUserAuthDialog botID={userAuthBotID} onClose={() => setUserAuthBotID(null)} />}
      </Dialog>
    </PageShell>
  );
}

/** 扫码弹窗的标题（按平台换说法：微信是「登录」，其余是「绑定 / 创建」）。 */
function scanBindTitle(platform: string, t: (zh: string, en: string) => string): string {
  switch (platform) {
    case "weixin":
      return t("扫码登录微信", "Scan to log in to WeChat");
    case "qq":
      return t("扫码绑定 QQ 机器人", "Scan to bind a QQ bot");
    case "dingtalk":
      return t("扫码创建钉钉机器人", "Scan to create a DingTalk bot");
    case "lark":
      return t("扫码创建飞书应用", "Scan to create a Feishu app");
  }
  return t("扫码绑定", "Scan to bind");
}

/** 平台 → 扫码协议种类（与后端的四个接口一一对应）。 */
function scanKindOf(platform: string): ScanBindKind | null {
  if (platform === "weixin" || platform === "qq" || platform === "dingtalk" || platform === "lark") {
    return platform;
  }
  return null;
}

/** 扫码弹窗里那句「怎么扫」（按平台换）。 */
function scanBindHint(platform: string, t: (zh: string, en: string) => string): string {
  switch (platform) {
    case "weixin":
      return t(
        "在手机微信里打开「我 → 设置 → 插件 → 微信 ClawBot」，或用微信扫一扫。",
        "Open WeChat → Settings → Plugins → WeChat ClawBot, or scan with WeChat.",
      );
    case "qq":
      return t(
        "用手机 QQ 扫一扫，或打开链接后在 QQ 里选择要绑定的机器人并确认。",
        "Scan with QQ, or open the link in QQ and pick the bot to bind.",
      );
    case "dingtalk":
      return t(
        "用手机钉钉扫一扫，一键创建机器人（会自动配好发消息与 Stream 权限）。",
        "Scan with DingTalk to create the bot in one tap (send and Stream permissions are preconfigured).",
      );
    case "lark":
      return t(
        "用飞书 / Lark 扫一扫，一键创建应用（会自动配好机器人、长连接与消息事件）。",
        "Scan with Feishu / Lark to create the app in one tap (bot, long connection and message events are preconfigured).",
      );
  }
  return "";
}

/**
 * 扫码绑定 / 登录：取二维码 → 轮询扫码状态 → 完成时后端把凭据写回机器人。
 *
 * 四个平台共用这一份 UI，差别只在协议：
 *   - **微信**（iLink）：长轮询（服务端 hold 35 秒），状态 wait / scaned / confirmed。
 *   - **QQ**（q.qq.com bind-task）：立即回，2 秒间隔轮询，status 1/2/3。
 *   - **钉钉**（oapi.dingtalk.com 设备流）：立即回，2 秒间隔轮询，status WAITING/SUCCESS。
 *   - **飞书**（accounts.feishu.cn RFC 8628）：立即回，5 秒间隔轮询（slow_down 会加长）。
 *
 * 微信那条是长轮询，所以**前一次回来之后再打下一次**；其余按间隔等一等再打。
 * 间隔由后端在响应里给（`interval` 秒），`scanBindIntervalMs` 负责折算。
 * 绑定成功就直接关闭弹窗（卡片上会立刻变成「已连接」）；失败留在弹窗里显示原因。
 * 关闭弹窗 / 组件卸载时用 cancelled 标志收尾。
 */
function ScanBindDialog({ bot, onDone }: { bot: BotInfo; onDone: () => void }) {
  const t = useT();
  const kind = scanKindOf(bot.platform);
  const [sessionID, setSessionID] = useState("");
  const [qrcodeURL, setQrcodeURL] = useState("");
  const [message, setMessage] = useState(t("正在获取二维码…", "Fetching QR code…"));
  const [error, setError] = useState("");
  // reload 每次 +1 就重新发起一次扫码会话（「刷新二维码」按钮）。
  const [reload, setReload] = useState(0);
  // onDone 是父组件每次渲染都新建的箭头函数：放进 ref，别让它进 effect 依赖
  // （父组件每 5 秒轮询一次列表就重渲染，会把正在跑的轮询循环打断重启）。
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  }, [onDone]);

  useEffect(() => {
    if (!kind) return;
    let cancelled = false;
    (async () => {
      const res = await useBotsStore.getState().scanBindStart(kind, bot.id);
      if (cancelled) return;
      if (!res) {
        setError(t("获取二维码失败", "Failed to fetch the QR code"));
        return;
      }
      setSessionID(res.session_id);
      setQrcodeURL(res.qrcode_url);
      setMessage(
        kind === "weixin"
          ? t("请用手机微信扫描二维码", "Scan the QR code with WeChat")
          : kind === "qq"
            ? t("请用手机 QQ 扫描二维码", "Scan the QR code with QQ")
            : kind === "dingtalk"
              ? t("请用手机钉钉扫描二维码", "Scan the QR code with DingTalk")
              : t("请用飞书 / Lark 扫描二维码", "Scan the QR code with Feishu / Lark"),
      );
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id, kind, reload]);

  // 轮询：微信是长轮询（回来就接着打），其余按后端给的间隔等。
  useEffect(() => {
    if (!sessionID || !kind) return;
    let cancelled = false;
    (async () => {
      let intervalSec = 0;
      while (!cancelled) {
        const st = await useBotsStore.getState().scanBindPoll(kind, sessionID, bot.id);
        if (cancelled) return;
        if (!st) {
          setError(t("轮询扫码状态失败", "Failed to poll the scan status"));
          return;
        }
        if (st.interval && st.interval > 0) intervalSec = st.interval;
        if (st.qrcode_url) setQrcodeURL(st.qrcode_url);
        if (st.message) setMessage(st.message);
        if (st.connected) {
          // 绑定成功就直接关掉弹窗（卡片上立刻变「已连接」），不用再点「完成」。
          onDoneRef.current();
          return;
        }
        if (st.done) {
          setError(st.message || t("二维码已失效，请重新发起", "QR code expired, please start again"));
          return;
        }
        const wait = scanBindIntervalMs(kind, intervalSec);
        if (wait > 0) {
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionID, bot.id, t, kind]);

  // 重新要一张二维码（过期了 / 想换一张）：清掉旧会话再触发一次 start。
  const refresh = () => {
    setError("");
    setSessionID("");
    setQrcodeURL("");
    setMessage(t("正在获取二维码…", "Fetching QR code…"));
    setReload((n) => n + 1);
  };

  return (
    <div className="space-y-3">
      {error ? (
        <div className="space-y-2">
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-relaxed text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
            {error}
          </div>
          <div className="flex justify-end">
            <Button variant="secondary" size="sm" onClick={refresh}>
              {t("重新获取", "Get a new code")}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-center rounded-lg border border-line bg-white p-3">
            {qrcodeURL ? (
              <div
                className="h-48 w-48 [&>svg]:h-full [&>svg]:w-full"
                // 只喂 qrSvg 的输出（几何图形，坐标由 qrcode-generator 计算）。
                dangerouslySetInnerHTML={{ __html: qrSvg(qrcodeURL) }}
              />
            ) : (
              <div className="flex h-48 w-48 items-center justify-center text-[11px] text-muted">
                {t("正在生成二维码…", "Generating QR code…")}
              </div>
            )}
          </div>
          <p className="text-center text-[11px] leading-relaxed text-muted">{message}</p>
          <p className="text-center text-[10.5px] leading-relaxed text-faint">{scanBindHint(bot.platform, t)}</p>
          <div className="flex justify-center pt-0.5">
            <Button variant="secondary" size="sm" onClick={refresh}>
              {t("刷新二维码", "Refresh QR code")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** 最近说话人的平台 id：与聊天 id 一样默认打码，点眼睛看明文（配白名单时要复制它）。 */
function SpeakerID({ id }: { id: string }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  if (!id) return null;
  return (
    <span className="inline-flex items-center gap-1">
      <span
        className="font-mono text-[10px]"
        title={shown ? t("发送者 id（明文）", "Sender id (plain)") : t("发送者 id 已脱敏", "Sender id is masked")}
        data-speaker-id={shown ? "plain" : "masked"}
      >
        {shown ? id : maskChatID(id)}
      </span>
      <button
        type="button"
        onClick={() => setShown((v) => !v)}
        aria-label={shown ? t("隐藏发送者 id", "Hide sender id") : t("显示发送者 id", "Show sender id")}
        title={shown ? t("隐藏发送者 id", "Hide sender id") : t("显示发送者 id", "Show sender id")}
        className="shrink-0 rounded p-0.5 text-faint transition hover:bg-black/5 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 dark:hover:bg-white/10"
      >
        {shown ? <IconEyeOff size={11} /> : <IconEye size={11} />}
      </button>
    </span>
  );
}

/**
 * 聊天 id 的展示：默认打码，点眼睛看明文。
 *
 * 明文只在**本地展开**：它本来就已经在这个响应里（后端回给前端是为了排障），
 * 这里挡的是「截图、旁人瞄一眼」，不是权限边界。按钮上带 title / aria-label，
 * 键盘与读屏都能操作。
 */
function ChatID({ id, mono = false }: { id: string; mono?: boolean }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  if (!id) return null;
  return (
    <span className="inline-flex items-center gap-1">
      <span
        className={`font-mono ${mono ? "" : "text-[10px]"}`}
        title={shown ? t("聊天 id（明文）", "Chat id (plain)") : t("聊天 id 已脱敏", "Chat id is masked")}
        data-chat-id={shown ? "plain" : "masked"}
      >
        {shown ? id : maskChatID(id)}
      </span>
      <button
        type="button"
        onClick={() => setShown((v) => !v)}
        aria-label={shown ? t("隐藏聊天 id", "Hide chat id") : t("显示聊天 id", "Show chat id")}
        title={shown ? t("隐藏聊天 id", "Hide chat id") : t("显示聊天 id", "Show chat id")}
        className="shrink-0 rounded p-0.5 text-faint transition hover:bg-black/5 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 dark:hover:bg-white/10"
      >
        {shown ? <IconEyeOff size={11} /> : <IconEye size={11} />}
      </button>
    </span>
  );
}

function BotCard({
  bot,
  onEdit,
  onDelete,
  onToggle,
  onScan,
  onUserAuth,
  disabled,
  workspaceLabel,
}: {
  bot: BotInfo;
  onEdit: () => void;
  onDelete: () => void;
  onToggle: (next: boolean) => void;
  onScan: () => void;
  onUserAuth: () => void;
  disabled: boolean;
  workspaceLabel: string;
}) {
  const t = useT();
  const state = STATE_LABEL[bot.state] ?? STATE_LABEL.offline;
  const tone =
    bot.state === "online"
      ? "bg-emerald-500"
      : bot.state === "error"
        ? "bg-rose-500"
        : bot.state === "connecting"
          ? "bg-amber-400"
          : "bg-line-strong";
  const d = bot.defaults ?? {};
  return (
    <div className="rounded-xl border border-line bg-canvas px-3.5 py-3" data-bot={bot.id}>
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-panel-strong text-ink-2">
          <IconBot size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-[13px] font-medium text-ink">{bot.label}</span>
            <span className="rounded-full bg-panel-strong px-1.5 py-0.5 text-[10px] text-muted">
              {platformName(bot.platform, bot.domain, t)}
            </span>
            <span className="inline-flex items-center gap-1 text-[10.5px] text-muted">
              <span className={`h-1.5 w-1.5 rounded-full ${tone}`} />
              {t(state.zh, state.en)}
            </span>
            {bot.bindings.length > 0 && (
              <span className="text-[10.5px] text-muted">
                {t(`${bot.bindings.length} 个聊天`, `${bot.bindings.length} chat(s)`)}
              </span>
            )}
          </div>
          <div className="mt-0.5 truncate font-mono text-[10.5px] text-faint">
            {bot.app_id ||
              (scanKindOf(bot.platform)
                ? bot.platform === "weixin"
                  ? t("还没有扫码登录", "Not logged in yet")
                  : t("还没有凭据（点「扫码绑定」）", "No credentials yet (use “Scan to bind”)")
                : "")}
          </div>
          {/* 默认设置是这张卡最重要的一行：IM 那边来消息时就是按它起对话的。 */}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-muted">
            <span className={workspaceLabel ? "" : "text-amber-600 dark:text-amber-400"}>
              {workspaceLabel || t("未选默认工作区", "No default workspace")}
            </span>
            {d.permission_mode && <span>· {permissionLabel(d.permission_mode)}</span>}
            {d.model && (
              <span>
                · {d.model}
                {d.effort ? ` (${effortName(d.effort)})` : ""}
              </span>
            )}
            {d.mode === "minimal" && <span>· {t("极简", "Minimal")}</span>}
            {d.mode === "chat" && <span>· {t("聊天", "Chat")}</span>}
          </div>
          {bot.platform === "lark" && bot.lark_user && (
            <div
              className="mt-1 text-[10.5px] text-muted"
              data-lark-user={bot.lark_user.authorized ? (bot.lark_user.enabled ? "enabled" : "authorized") : bot.lark_user.needs_reauth ? "reauth" : "none"}
            >
              {bot.lark_user.authorized
                ? bot.lark_user.enabled
                  ? t(
                      `智能体代发：已开启${bot.lark_user.name ? `（${bot.lark_user.name}）` : ""}`,
                      `Agent attribution: on${bot.lark_user.name ? ` (${bot.lark_user.name})` : ""}`,
                    )
                  : t("智能体代发：已授权，已关闭", "Agent attribution: authorized, off")
                : bot.lark_user.needs_reauth
                  ? t("智能体代发：授权已过期，需重新授权", "Agent attribution: expired, authorize again")
                  : t("智能体代发：未授权（消息以机器人身份发送）", "Agent attribution: not authorized (sent as the bot)")}
            </div>
          )}
          {bot.last_error && (
            <div className="mt-1 break-words rounded-md bg-rose-50 px-2 py-1 text-[10.5px] leading-relaxed text-danger dark:bg-rose-950/30">
              {bot.last_error}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Switch checked={bot.enabled} onChange={onToggle} label={t("启用机器人", "Enable bot")} disabled={disabled} />
        </div>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" onClick={onEdit} disabled={disabled}>
          {t("编辑", "Edit")}
        </Button>
        {/* 扫码绑定 / 登录：四个平台都支持官方扫码（微信 iLink、QQ bind-task、
            钉钉设备流、飞书 RFC 8628）。手工填凭据那条路照旧可用——扫码只是捷径。
            Telegram 没有扫码，只能填 Bot Token。 */}
        {scanKindOf(bot.platform) && (
          <Button variant="secondary" size="sm" onClick={onScan} disabled={disabled}>
            {bot.platform === "weixin" ? t("扫码登录", "Scan to log in") : t("扫码绑定", "Scan to bind")}
          </Button>
        )}
        {bot.platform === "lark" && (
          <Button variant="secondary" size="sm" onClick={onUserAuth} disabled={disabled}>
            {bot.lark_user?.authorized ? t("用户身份", "User identity") : t("用户身份授权", "Authorize identity")}
          </Button>
        )}
        <Button variant="secondary" size="sm" icon={<IconTrash size={13} />} onClick={onDelete} disabled={disabled}>
          {t("删除", "Delete")}
        </Button>
      </div>
    </div>
  );
}

function BindingRow({
  bot,
  bind,
  conversations,
  workspaceLabel,
  onEdit,
  onUnbind,
  disabled,
}: {
  bot: BotInfo;
  bind: BotBinding;
  conversations: { id: string; title: string; messages: number }[];
  workspaceLabel: string;
  onEdit: () => void;
  onUnbind: () => void;
  disabled: boolean;
}) {
  const t = useT();
  const target = bind.conversation_id ? conversations.find((c) => c.id === bind.conversation_id) : undefined;
  const title = target ? conversationTitle(target.title, undefined, undefined, target.messages) : "";
  return (
    <div className="flex items-center gap-3 rounded-lg border border-line bg-canvas px-3 py-2" data-bind={bind.id}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="truncate text-[12px] text-ink">{chatDisplayName(bind.title, bind.chat_id)}</span>
          <span className="text-[10.5px] text-muted">{bind.kind === "group" ? t("群聊", "Group") : t("单聊", "Direct")}</span>
          {/* 平台要单独标出来：机器人可以重名（都叫「test」），而两条聊天 id 长得
              一样读不出来历——不标平台就只能靠 id 前缀猜这是 QQ 还是钉钉。 */}
          <span className="rounded-full bg-panel-strong px-1.5 py-0.5 text-[10px] text-muted">
            {platformName(bot.platform, bot.domain, t)}
          </span>
          <span className="text-[10px] text-faint">· {bot.label}</span>
          {(!bind.workspace || bind.workspace === bot.defaults.workspace) && (
            <span className="rounded-full bg-panel-strong px-1.5 py-0.5 text-[10px] text-muted">
              {t("默认工作区", "default")}
            </span>
          )}
        </div>
        {/* 聊天 id 是平台侧的不透明标识：整串既读不出来历，又会把「这条聊天叫什么」
            挤成省略号。展示用打码头尾，真值只在请求里传（见 lib/chatIds）。
            旁边那个眼睛是给排障用的：要拿整串去平台后台核对是哪个群时点开看。
            工作区另起一行——原来 `id → 路径` 挤在同一行，两个长串互相抢宽度，
            箭头指的正是那一行读不清的地方。 */}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-faint">
          <ChatID id={bind.chat_id} />
          {bind.user_id && (
            <span className="inline-flex items-center gap-1">
              <span className="text-muted">{t("最近说话", "Last sender")}</span>
              <SpeakerID id={bind.user_id} />
            </span>
          )}
          <span className="text-muted">
            {workspaceLabel || t("未设置工作区", "no workspace")}
          </span>
        </div>
        <div className="mt-0.5 truncate text-[10.5px] text-muted">
          {title
            ? t(`对话：${title}`, `Conversation: ${title}`)
            : t("对话：还没开始（第一条消息时自动新建）", "Conversation: not started yet (created on the first message)")}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button variant="secondary" size="sm" onClick={onEdit} disabled={disabled}>
          {t("改工作区", "Change")}
        </Button>
        <Button variant="secondary" size="sm" icon={<IconTrash size={13} />} onClick={onUnbind} disabled={disabled}>
          {t("解除", "Unbind")}
        </Button>
      </div>
    </div>
  );
}

function BotForm({
  draft,
  onChange,
  editing,
  platforms,
  workspaceOptions,
  modelOptions,
  globalSelected,
  sandboxEnabled,
  autoModeEnabled,
  supportsActions,
  locale,
}: {
  draft: Draft;
  onChange: (d: Draft) => void;
  editing: boolean;
  platforms: string[];
  workspaceOptions: { value: string; label: string }[];
  modelOptions: ReturnType<typeof modelOptionsFromSettings>;
  /** 设置页里选中的模型：机器人没单独指定模型时，用的就是它。 */
  globalSelected: Selection | undefined;
  sandboxEnabled: boolean;
  autoModeEnabled: boolean;
  /** 这个平台能不能发卡片按钮（决定要不要渲染「单聊里审批」）。 */
  supportsActions: boolean;
  locale: string;
}) {
  const t = useT();
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  const setDefaults = (patch: Partial<BotDefaults>) => onChange({ ...draft, defaults: { ...draft.defaults, ...patch } });
  const setAccess = (patch: Partial<BotAccess>) => onChange({ ...draft, access: { ...draft.access, ...patch } });
  const d = draft.defaults;
  const access = draft.access ?? {};
  const allowlist = access.mode === "allowlist";

  const modelKey = d.model ? `${d.provider ?? ""}/${d.model}` : "";
  // 推理等级跟「这条机器人实际会用哪个模型」走：显式选了模型就用它，没选就是全局默认
  // 那一个（与投递时一致，见 gateway.DeliverBotChat）。以前只在**显式选过模型**时才
  // 渲染这一行，于是「跟随设置里的默认」时整行消失——用户根本找不到默认推理等级在哪设。
  const selected = d.model
    ? findOption(modelOptions, d.provider ?? "", d.model)
    : findOption(modelOptions, globalSelected?.provider ?? "", globalSelected?.model ?? "");
  const efforts = effortChoices(selected?.spec);
  const globalEffort = globalSelected?.effort ?? EFFORT_DEFAULT;
  const permModes = permissionModeOptionsFor(d.permission_mode ?? "", sandboxEnabled, autoModeEnabled);
  // 入站媒体预算（零值按默认：10 MiB / 9 个，与 dsh 同）。
  //
  // 输入框用**本地草稿**（`mediaDraft`），失焦才提交：直接受控于计算值的话，
  // 用户清空重打或打到 `0.` 时会被「非正数即忽略」的守卫按回去，光标里的值
  // 立刻跳回旧数字（改不动）。提交时把非法输入折回当前有效值。
  const mediaBytes = d.media?.max_bytes || 10 << 20;
  const mediaMB = Math.round((mediaBytes / (1 << 20)) * 10) / 10 || 10;
  const mediaItems = d.media?.max_items || 9;
  const [mediaDraft, setMediaDraft] = useState({ mb: String(mediaMB), items: String(mediaItems) });
  useEffect(() => {
    setMediaDraft({ mb: String(mediaMB), items: String(mediaItems) });
  }, [mediaMB, mediaItems]);
  const commitMediaDraft = () => {
    const mb = Number(mediaDraft.mb);
    const items = Math.round(Number(mediaDraft.items));
    const nextMB = Number.isFinite(mb) && mb > 0 ? Math.min(1024, mb) : mediaMB;
    const nextItems = Number.isFinite(items) && items > 0 ? Math.min(50, items) : mediaItems;
    setMediaDraft({ mb: String(nextMB), items: String(nextItems) });
    if (nextMB === mediaMB && nextItems === mediaItems) return;
    setDefaults({ media: { max_bytes: Math.round(nextMB * 1024 * 1024), max_items: nextItems } });
  };
  const fields = platformFields(draft.platform, t);
  const isLark = draft.platform === "lark";

  return (
    <div className="space-y-3">
      <label className="block">
        <span className="mb-1 block text-[11px] text-muted">{t("平台", "Platform")}</span>
        <Select
          value={draft.platform}
          ariaLabel={t("平台", "Platform")}
          disabled={editing}
          options={platforms.map((p) => ({
            value: p,
            label: t(PLATFORM_LABEL[p]?.zh ?? p, PLATFORM_LABEL[p]?.en ?? p),
          }))}
          onChange={(v) => set({ platform: v })}
        />
      </label>
      <label className="block">
        <span className="mb-1 block text-[11px] text-muted">{t("名称", "Label")}</span>
        <input
          {...NO_AUTOFILL}
          className={`${SETTINGS_INPUT} w-full`}
          value={draft.label}
          onChange={(e) => set({ label: e.target.value })}
          placeholder={t("运维群机器人", "Ops bot")}
        />
      </label>
      {/* 飞书 / Lark 是两个主机（国内版与国际版），两套 AppID 与密钥互不相通，
          所以逐机器人选，不做成全局设置。 */}
      {isLark && (
        <label className="block">
          <span className="mb-1 block text-[11px] text-muted">{t("域名", "Domain")}</span>
          <Select
            value={draft.domain || "feishu"}
            ariaLabel={t("域名", "Domain")}
            options={Object.entries(LARK_DOMAINS).map(([value, label]) => ({
              value,
              label: t(label.zh, label.en),
            }))}
            onChange={(v) => set({ domain: v })}
          />
        </label>
      )}
      {/* Telegram 只有一整串 Bot Token（`123456:ABC…`），不拆成两个框：
          拆开让用户填「哪段是 AppID」只会填错。后端保存时会把它拆成 AppID + Secret。
          微信没有 AppID / 密钥：凭据靠扫码登录换 bot_token，保存后在卡片上点「扫码登录」。
          钉钉 / QQ / 飞书可以填，也可以空着先保存再扫码绑定——这里给一句提示。 */}
      {fields.scanLogin ? (
        <div className="rounded-lg border border-line bg-panel/50 px-3 py-2 text-[11px] leading-relaxed text-muted">
          {t(
            "微信没有 AppID / 密钥：先保存这条机器人，再在卡片上点「扫码登录」，用手机微信扫描二维码即可。回复只能跟在用户发来的消息后面（不能主动推送）。",
            "WeChat has no AppID / secret: save the bot first, then click “Scan to log in” on the card and scan the QR code with WeChat. Replies can only follow a message from the user (no unsolicited push).",
          )}
        </div>
      ) : (
        <>
          {!fields.singleToken && (
            <label className="block">
              <span className="mb-1 block text-[11px] text-muted">{fields.appIdLabel}</span>
              <input
                {...NO_AUTOFILL}
                className={`${SETTINGS_INPUT} w-full font-mono`}
                value={draft.app_id}
                onChange={(e) => set({ app_id: e.target.value })}
                placeholder={fields.appIdPlaceholder}
              />
            </label>
          )}
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{fields.secretLabel}</span>
            <input
              {...NO_AUTOFILL}
              className={`${SETTINGS_INPUT} w-full font-mono`}
              value={draft.secret}
              onChange={(e) => set({ secret: e.target.value })}
              placeholder={editing ? t("留空则不修改", "Leave blank to keep") : fields.secretPlaceholder}
            />
          </label>
          {!editing && scanKindOf(draft.platform) && (
            <p className="text-[10.5px] leading-relaxed text-faint">
              {t(
                "也可以先空着保存，再到卡片上点「扫码绑定」一键创建机器人。",
                "You can also save with these blank and use “Scan to bind” on the card to create the bot in one tap.",
              )}
            </p>
          )}
        </>
      )}

      {/* 默认对话设置：IM 那条路上没有「新对话页」，这几项是起对话唯一的依据。 */}
      <div className="space-y-3 rounded-xl border border-line bg-panel/40 p-3">
        <p className="text-[11px] leading-relaxed text-muted">
          {t(
            "收到消息时按这些设置新建对话。IM 里没有人能点审批卡，所以权限档位建议用「仅查看」或「工作区内修改」。",
            "New conversations use these settings. Nobody can tap an approval card in a chat, so “Read only” or “Workspace edit” is recommended.",
          )}
        </p>
        <label className="block">
          <span className="mb-1 block text-[11px] text-muted">{t("默认工作区", "Default workspace")}</span>
          {workspaceOptions.length === 0 || !workspaceOptions[0]?.value ? (
            <p className="text-[11px] text-danger">
              {t("还没有已授权的工作区，先在左侧「工作区」里添加一个。", "No authorized workspace yet; add one from the sidebar first.")}
            </p>
          ) : (
            <Select
              value={d.workspace ?? ""}
              ariaLabel={t("默认工作区", "Default workspace")}
              placeholder={t("选择工作区", "Pick a workspace")}
              options={workspaceOptions}
              onChange={(v) => setDefaults({ workspace: v })}
            />
          )}
        </label>
        <label className="block">
          <span className="mb-1 block text-[11px] text-muted">{t("默认权限", "Default permission")}</span>
          <Select
            value={d.permission_mode ?? ""}
            ariaLabel={t("默认权限", "Default permission")}
            // 显式给一个空值项：选过一次之后还要能改回「跟随全局默认」，否则
            // 这个下拉就是单向的（用户只能靠重配机器人清掉）。
            options={[
              { value: "", label: t("跟随设置里的默认", "Follow global default") },
              ...permModes.map((m) => ({
                value: m,
                label: permissionLabel(m, locale as "zh" | "en", sandboxEnabled),
                danger: isDangerousPermissionMode(m),
              })),
            ]}
            onChange={(v) => setDefaults({ permission_mode: v })}
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-[11px] text-muted">{t("默认模型", "Default model")}</span>
          {modelOptions.length === 0 ? (
            <p className="text-[11px] text-muted">
              {t("还没有可用模型，先在「设置 → 模型」里添加提供商。", "No models yet; add a provider under Settings → Models.")}
            </p>
          ) : (
            <Select
              value={modelKey}
              ariaLabel={t("默认模型", "Default model")}
              options={[
                { value: "", label: t("跟随设置里的默认", "Follow global default") },
                ...modelOptions.map((o) => ({ value: `${o.provider}/${o.model}`, label: o.label })),
              ]}
              onChange={(v) => {
                if (!v) {
                  setDefaults({ provider: "", model: "", effort: EFFORT_DEFAULT });
                  return;
                }
                const [provider, ...rest] = v.split("/");
                const model = rest.join("/");
                // 换模型时清掉推理等级：档位是按模型声明的，留着上一家的值会让
                // 下拉显示一个这一家不认识的档。
                setDefaults({ provider, model, effort: EFFORT_DEFAULT });
              }}
            />
          )}
        </label>
        {efforts.length > 0 && (
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("推理等级", "Reasoning level")}</span>
            <Select
              value={d.effort ?? ""}
              ariaLabel={t("推理等级", "Reasoning level")}
              options={[
                // 空值的含义跟着模型选择走，所以两种情况的标签不一样：
                //   - 模型跟随全局 → 空 = 「推理等级也跟随全局」（选一个具体档位会把它钉住）
                //   - 模型是自己选的 → 空 = 这一档的「默认」（不向 API 声明推理等级）
                {
                  value: EFFORT_DEFAULT,
                  label: d.model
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
              onChange={(v) => setDefaults({ effort: v })}
            />
          </label>
        )}
        <label className="block rounded-lg border border-line px-3 py-2">
          <span className="mb-1 block text-[12px] text-ink">{t("会话模式", "Session mode")}</span>
          <span className="mb-1.5 block text-[10.5px] text-muted">
            {t(
              "极简模式不加载 MCP 与项目指令；聊天模式只有联网搜索、不读写工作区文件。都适合问答类聊天。",
              "Minimal skips MCP and project instructions; Chat has web search only, with no workspace files. Both suit Q&A chats.",
            )}
          </span>
          <Select
            value={d.mode ?? ""}
            ariaLabel={t("会话模式", "Session mode")}
            options={[
              { value: "", label: t("标准模式", "Standard") },
              { value: "minimal", label: t("极简模式", "Minimal") },
              { value: "chat", label: t("聊天模式", "Chat") },
            ]}
            onChange={(v) => setDefaults({ mode: v })}
          />
        </label>

        {/* 单聊里审批：能发卡片的平台发按钮，钉钉 / 微信以及多选 / 多题提问用文字回复。
            **群聊永远只提醒**，所以这里写的是「单聊」。 */}
        <div className="rounded-lg border border-line px-3 py-2">
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <div className="text-[12px] text-ink">{t("单聊里审批", "Approve in DMs")}</div>
              <div className="text-[10.5px] text-muted">
                {supportsActions
                  ? t(
                      "单聊里发「允许 / 拒绝」按钮，也可以直接文字回复「批准 / 拒绝」或选项序号。群聊永远只发一句提醒、不发按钮——群里任何人点一下就是一次真实授权。",
                      "Send Allow / Deny buttons in direct chats, or reply with approve / deny or an option number. Groups only get a notice, never buttons — anyone in a group could otherwise authorize a write.",
                    )
                  : t(
                      "单聊里通过文字回复「批准 / 拒绝」或选项序号来处理审批与提问。群聊永远只发一句提醒、不接受审批。",
                      "Approve or answer in direct chats by replying with approve / deny or an option number. Groups only get a notice and never accept approvals.",
                    )}
              </div>
            </div>
            <Switch
              checked={!!d.approve_in_chat}
              onChange={(v) => setDefaults({ approve_in_chat: v })}
              label={t("单聊里审批", "Approve in DMs")}
            />
          </div>
          {/* **别在这里写「去后台开通消息按钮 / 勾 intents」**：QQ 群与单聊机器人
              的后台里没有这些配置项（按官方 FAQ，消息按钮已对所有机器人开放；
              INTERACTION 对这类机器人是默认授予的，不存在「没授予」这一档）。
              连不上就是普通连接失败、按退避重连并在卡片上写明原因；这里只需要
              说清按钮不需要任何开通动作。 */}
          {d.approve_in_chat && draft.platform === "feishu" && (
            <div className="mt-1.5 rounded-md bg-amber-50 px-2 py-1.5 text-[10.5px] leading-relaxed text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              {t(
                "飞书还需要在开发者后台开启「卡片回调」权限。没开通时按钮能显示但点了没有反应（文字回复不受影响）。",
                "Feishu also needs card callbacks enabled in the developer console. Without it buttons render but do nothing (text replies still work).",
              )}
            </div>
          )}
        </div>

        {/* 入站媒体预算（对齐 dsh 的 media.maxBytes / media.maxItems）：IM 里发来的
            图片 / 文件 / 语音 / 视频。上限逐机器人可配：群聊与私聊的媒体体量差得远。 */}
        <div className="rounded-lg border border-line px-3 py-2">
          <div className="text-[12px] text-ink">{t("入站媒体", "Inbound media")}</div>
          <div className="mb-1.5 text-[10.5px] leading-relaxed text-muted">
            {t(
              "聊天里发来的图片 / 文件 / 语音 / 视频。图片进原生 image block，其余落成只读副本、消息里给路径。超过上限的会附一句说明，不会静默丢。",
              "Images, files, voice and video sent in chats. Images go into the native image block; the rest are stored as read-only copies and linked by path. Over-limit items get a note instead of being dropped silently.",
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-muted">
            <label className="flex items-center gap-1">
              <span>{t("单个上限", "Per item")}</span>
              <input
                {...NO_AUTOFILL}
                type="number"
                min={1}
                className={`${SETTINGS_INPUT} w-20`}
                value={mediaDraft.mb}
                onChange={(e) => setMediaDraft({ ...mediaDraft, mb: e.target.value })}
                onBlur={() => commitMediaDraft()}
                aria-label={t("单个媒体上限（MB）", "Per-item media limit (MB)")}
              />
              <span>MB</span>
            </label>
            <label className="flex items-center gap-1">
              <span>{t("每条最多", "Max per message")}</span>
              <input
                {...NO_AUTOFILL}
                type="number"
                min={1}
                max={50}
                className={`${SETTINGS_INPUT} w-14`}
                value={mediaDraft.items}
                onChange={(e) => setMediaDraft({ ...mediaDraft, items: e.target.value })}
                onBlur={() => commitMediaDraft()}
                aria-label={t("每条消息最多几个媒体", "Max items per message")}
              />
              <span>{t("个", "items")}</span>
            </label>
          </div>
        </div>
      </div>

      {/* 访问控制：默认开放（升级前的既有机器人行为不变）；切到白名单后可按
          发送者 / 聊天收口，并可单独关闭聊天命令。 */}
      <div className="space-y-3 rounded-xl border border-line bg-panel/40 p-3" data-access-section>
        <div>
          <div className="text-[12px] text-ink">{t("访问控制", "Access control")}</div>
          <div className="mt-0.5 text-[10.5px] leading-relaxed text-muted">
            {t(
              "默认允许所有人发消息。切到「仅白名单」后，只有列出的发送者和 / 或聊天能驱动机器人；未授权消息会被静默忽略。",
              "Everyone can message the bot by default. With “Allowlist only”, only listed senders and/or chats can drive it; others are silently ignored.",
            )}
          </div>
        </div>
        <label className="block">
          <span className="mb-1 block text-[11px] text-muted">{t("访问模式", "Access mode")}</span>
          <Select
            value={allowlist ? "allowlist" : "open"}
            ariaLabel={t("访问模式", "Access mode")}
            options={[
              { value: "open", label: t("允许所有人（默认）", "Everyone (default)") },
              { value: "allowlist", label: t("仅白名单", "Allowlist only") },
            ]}
            onChange={(v) => setAccess({ mode: v })}
          />
        </label>
        {draft.platform === "telegram" && (
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("群聊触发方式", "Group trigger")}</span>
            <Select
              value={access.group_mode === "all" ? "all" : "mention"}
              ariaLabel={t("群聊触发方式", "Group trigger")}
              options={[
                { value: "mention", label: t("仅 @ 机器人或回复机器人（默认）", "Only @mentions or replies to the bot (default)") },
                { value: "all", label: t("群里所有消息（需关闭 Telegram 隐私模式）", "All group messages (requires Telegram privacy mode off)") },
              ]}
              onChange={(v) => setAccess({ group_mode: v })}
            />
            <span className="mt-1 block text-[10.5px] leading-relaxed text-faint">
              {t(
                "Telegram 群里默认只响应 @ 机器人或回复机器人消息；选「所有消息」时机器人必须是管理员或已在 @BotFather 关闭 Privacy Mode。",
                "In Telegram groups the bot responds only to @mentions or replies by default. For all messages it must be an admin or have Privacy Mode disabled in @BotFather.",
              )}
            </span>
          </label>
        )}
        {allowlist && (
          <>
            <label className="block">
              <span className="mb-1 block text-[11px] text-muted">
                {t("允许的发送者 ID（每行一个）", "Allowed sender IDs (one per line)")}
              </span>
              <textarea
                className={`${SETTINGS_INPUT} min-h-20 w-full font-mono text-[11px]`}
                value={(access.allowed_users ?? []).join("\n")}
                onChange={(e) => setAccess({ allowed_users: e.target.value.split(/\r?\n/) })}
                aria-label={t("允许的发送者 ID", "Allowed sender IDs")}
                placeholder={t("留空表示不限发送者", "Leave blank for any sender")}
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-[11px] text-muted">
                {t("允许的聊天 ID（每行一个）", "Allowed chat IDs (one per line)")}
              </span>
              <textarea
                className={`${SETTINGS_INPUT} min-h-20 w-full font-mono text-[11px]`}
                value={(access.allowed_chats ?? []).join("\n")}
                onChange={(e) => setAccess({ allowed_chats: e.target.value.split(/\r?\n/) })}
                aria-label={t("允许的聊天 ID", "Allowed chat IDs")}
                placeholder={t("留空表示不限聊天", "Leave blank for any chat")}
              />
            </label>
            <p className="text-[10.5px] leading-relaxed text-faint">
              {t(
                "两份名单都填时需同时满足；都留空表示谁都不允许。发送者和聊天 ID 可在「已接入的聊天」里点眼睛查看最近说话的 ID 与聊天 ID。",
                "If both lists are filled, both must match; if both are empty, nobody is allowed. Reveal sender and chat IDs under Connected chats with the eye button.",
              )}
            </p>
          </>
        )}
        <div className="flex items-center justify-between rounded-lg border border-line px-3 py-2">
          <div className="min-w-0">
            <div className="text-[12px] text-ink">{t("允许聊天命令", "Allow chat commands")}</div>
            <div className="text-[10.5px] text-muted">
              {t(
                "/stop /help /new /status。关掉后这些命令不再响应（也不会交给模型）。",
                "/stop, /help, /new, /status. When off these commands are ignored (and not sent to the model).",
              )}
            </div>
          </div>
          <Switch
            checked={!access.deny_commands}
            onChange={(v) => setAccess({ deny_commands: !v })}
            label={t("允许聊天命令", "Allow chat commands")}
          />
        </div>
      </div>

      <div className="flex items-center justify-between rounded-lg border border-line px-3 py-2">
        <div className="min-w-0">
          <div className="text-[12.5px] text-ink">{t("启用", "Enabled")}</div>
          <div className="text-[10.5px] text-muted">{t("保存后立即按新配置连接，不用重启。", "Connects right after saving; no restart needed.")}</div>
        </div>
        <Switch checked={draft.enabled} onChange={(v) => set({ enabled: v })} label={t("启用", "Enabled")} />
      </div>
    </div>
  );
}

function BindForm({
  target,
  workspaceOptions,
  onChange,
  onDone,
}: {
  target: BindTarget;
  workspaceOptions: { value: string; label: string }[];
  onChange: (t: BindTarget) => void;
  onDone: () => void;
}) {
  const t = useT();
  const bind = useBotsStore((s) => s.bind);
  const busy = useBotsStore((s) => s.busy);

  const submit = async () => {
    const created = await bind(target.botID, {
      chat_id: target.chatID,
      kind: target.kind,
      title: target.title,
      workspace: target.workspace,
    });
    if (created) onDone();
  };

  return (
    <div className="space-y-3">
      <p className="text-[11px] leading-relaxed text-muted">
        {t(
          "把这个聊天换到另一个工作区：下一次收到消息时会在新工作区里新建一条对话，旧的那条留在列表里。",
          "Move this chat to another workspace: the next message creates a conversation there; the old one stays in the list.",
        )}
      </p>
      <div className="rounded-lg border border-line bg-panel/50 px-3 py-2">
        <div className="text-[12px] text-ink">{chatDisplayName(target.title, target.chatID)}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-1 gap-y-0.5 font-mono text-[10px] text-faint">
          <ChatID id={target.chatID} mono />
          <span className="font-sans">· {target.kind === "group" ? t("群聊", "Group") : t("单聊", "Direct")}</span>
          {target.botLabel ? <span className="font-sans">· {target.botLabel}</span> : null}
        </div>
      </div>
      <label className="block">
        <span className="mb-1 block text-[11px] text-muted">{t("工作区", "Workspace")}</span>
        <Select
          value={target.workspace}
          ariaLabel={t("工作区", "Workspace")}
          placeholder={t("选择工作区", "Pick a workspace")}
          options={workspaceOptions}
          onChange={(v) => onChange({ ...target, workspace: v })}
        />
      </label>
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="ghost" size="sm" onClick={onDone}>
          {t("取消", "Cancel")}
        </Button>
        <Button variant="primary" size="sm" onClick={() => void submit()} disabled={busy || !target.workspace}>
          {t("保存", "Save")}
        </Button>
      </div>
    </div>
  );
}

/**
 * 飞书用户身份授权（智能体代发）：设备流扫码 → 轮询 → 把 token 留在后端。
 *
 * 开启后回答用授权用户的 user_access_token 发送，飞书按「智能体代发」在消息
 * 下方展示应用头像与名称。应用要在开放平台开通用户身份权限
 * （im:message / im:message.send_as_user / im:resource / offline_access），
 * 租户管理员还要把「应用代发消息」设为「随消息展示」——缺前者的症状是授权页
 * 报 20027，缺后者的症状是只有消息详情里看得到标识。
 */
function LarkUserAuthDialog({ botID, onClose }: { botID: string; onClose: () => void }) {
  const t = useT();
  const bot = useBotsStore((s) => s.data.bots.find((b) => b.id === botID));
  const busy = useBotsStore((s) => s.busy);
  const authorized = !!bot?.lark_user?.authorized;
  const enabled = !!bot?.lark_user?.enabled;

  const [flowActive, setFlowActive] = useState(!authorized);
  const [starting, setStarting] = useState(false);
  const [sessionID, setSessionID] = useState("");
  const [qrURL, setQRURL] = useState("");
  const [userCode, setUserCode] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const startReq = useRef(0);

  const beginAuth = useCallback(() => {
    const token = ++startReq.current;
    setFlowActive(true);
    setStarting(true);
    setError("");
    setSessionID("");
    setQRURL("");
    setUserCode("");
    setMessage(t("正在发起授权…", "Starting authorization…"));
    void (async () => {
      const res = await useBotsStore.getState().larkUserAuthStart(botID);
      if (startReq.current !== token) return;
      setStarting(false);
      if (!res) {
        setError(t("发起授权失败，请检查 App ID / App Secret", "Could not start authorization; check App ID / App Secret"));
        return;
      }
      setSessionID(res.session_id);
      setQRURL(res.qrcode_url);
      setUserCode(res.user_code ?? "");
      setMessage(t("请用飞书 / Lark 扫码或打开链接完成授权", "Scan or open the link with Feishu / Lark to authorize"));
    })();
  }, [botID, t]);

  useEffect(() => {
    if (!authorized) beginAuth();
    return () => {
      startReq.current++;
    };
    // 只在打开弹窗 / 换机器人时自动发起一次；授权状态变化不再重置二维码。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botID]);

  useEffect(() => {
    if (!sessionID) return;
    let cancelled = false;
    void (async () => {
      let intervalSec = 5;
      while (!cancelled) {
        const st = await useBotsStore.getState().larkUserAuthPoll(botID, sessionID);
        if (cancelled) return;
        if (!st) {
          setError(t("轮询授权状态失败", "Failed to poll authorization status"));
          setSessionID("");
          return;
        }
        if (st.interval && st.interval > 0) intervalSec = st.interval;
        if (st.message) setMessage(st.message);
        if (st.authorized) {
          setFlowActive(false);
          setSessionID("");
          setQRURL("");
          setMessage(t("授权成功", "Authorized"));
          return;
        }
        if (st.done) {
          setError(st.message || t("授权已失效，请重新发起", "Authorization expired; please start again"));
          setSessionID("");
          return;
        }
        await new Promise((r) => setTimeout(r, intervalSec * 1000));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionID, botID, t]);

  const toggle = async (next: boolean) => {
    setError("");
    const ok = await useBotsStore.getState().setLarkUserEnabled(botID, next);
    if (!ok) setError(t("切换失败", "Failed to update"));
  };

  const clearAuth = async () => {
    const confirmed = await askConfirm({
      title: t("取消用户身份授权", "Clear user identity authorization"),
      message: t(
        "会删掉已保存的用户令牌，回答改回机器人身份发送（不再显示智能体代发标识）。",
        "This deletes the saved user tokens and answers go back to bot identity (no agent attribution).",
      ),
      confirmText: t("取消授权", "Clear"),
      danger: true,
    });
    if (!confirmed) return;
    setError("");
    const ok = await useBotsStore.getState().clearLarkUserAuth(botID);
    if (ok) {
      setFlowActive(false);
      setSessionID("");
      setQRURL("");
    } else {
      setError(t("取消授权失败", "Failed to clear authorization"));
    }
  };

  const requirements = (
    <p className="text-[10.5px] leading-relaxed text-faint">
      {t(
        "开启后回答以你的飞书身份发出，消息下方显示应用头像与名称（智能体代发）。应用需在飞书开放平台开通用户身份权限 im:message、im:message.send_as_user、im:resource、offline_access 并发布版本；租户管理员还需在管理后台 → 产品设置 → 即时消息 → 消息权限管控 → 应用代发消息里选「随消息展示」。",
        "Answers are sent as your Feishu identity and Feishu shows the app avatar and name under the message. The app needs the user-identity permissions im:message, im:message.send_as_user, im:resource and offline_access and a published version; a tenant admin must also choose “Show with message” under Admin → Product Settings → Messenger → Message permission controls → App-sent messages.",
      )}
    </p>
  );

  if (flowActive) {
    return (
      <div className="space-y-3">
        {error ? (
          <div className="space-y-2">
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-relaxed text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
              {error}
            </div>
            <div className="flex justify-end">
              <Button variant="secondary" size="sm" onClick={beginAuth}>
                {t("重新获取", "Get a new link")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-center rounded-lg border border-line bg-white p-3">
              {qrURL ? (
                <div
                  className="h-44 w-44 [&>svg]:h-full [&>svg]:w-full"
                  dangerouslySetInnerHTML={{ __html: qrSvg(qrURL) }}
                />
              ) : (
                <div className="flex h-44 w-44 items-center justify-center text-[11px] text-muted">
                  {starting ? t("正在获取授权二维码…", "Fetching authorization QR code…") : "…"}
                </div>
              )}
            </div>
            <p className="text-center text-[11px] leading-relaxed text-muted">{message}</p>
            {userCode && (
              <p className="text-center font-mono text-[11px] text-ink-2" data-user-code={userCode}>
                {userCode}
              </p>
            )}
            <div className="flex justify-center pt-0.5">
              <Button variant="secondary" size="sm" onClick={beginAuth} disabled={starting}>
                {t("刷新二维码", "Refresh QR code")}
              </Button>
            </div>
          </>
        )}
        {requirements}
        <div className="flex justify-end">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t("关闭", "Close")}
          </Button>
        </div>
      </div>
    );
  }

  if (!authorized) {
    return (
      <div className="space-y-3">
        <p className="text-[11px] leading-relaxed text-muted">
          {bot?.lark_user?.needs_reauth
            ? t("授权已过期，需要重新授权。", "Authorization expired; authorize again.")
            : t("还没授权用户身份。授权后回答可以以你的身份发出，并在飞书显示智能体代发标识。", "No user identity yet. Authorize to send answers as yourself with the agent attribution in Feishu.")}
        </p>
        {requirements}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t("关闭", "Close")}
          </Button>
          <Button variant="primary" size="sm" onClick={beginAuth} disabled={busy}>
            {t("开始授权", "Authorize")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-line bg-panel/50 px-3 py-2">
        <div className="text-[12px] text-ink">
          {t("已授权用户", "Authorized user")}：{bot?.lark_user?.name || t("已授权", "Authorized")}
        </div>
        <div className="mt-0.5 text-[10.5px] text-muted">
          {enabled
            ? t("智能体代发已开启：回答会以你的身份发出。", "Agent attribution is on: answers are sent as you.")
            : t("智能体代发已关闭：回答仍以机器人身份发出。", "Agent attribution is off: answers are sent as the bot.")}
        </div>
      </div>
      <div className="flex items-center justify-between rounded-lg border border-line px-3 py-2">
        <div className="min-w-0">
          <div className="text-[12px] text-ink">{t("以我的身份发送回答", "Send answers as me")}</div>
          <div className="text-[10.5px] text-muted">
            {t("关闭只停用代发，授权保留。", "Turning it off keeps the authorization.")}
          </div>
        </div>
        <Switch checked={enabled} onChange={(v) => void toggle(v)} label={t("以我的身份发送回答", "Send answers as me")} />
      </div>
      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-relaxed text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
          {error}
        </div>
      )}
      {requirements}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t("关闭", "Close")}
        </Button>
        <Button variant="secondary" size="sm" onClick={clearAuth} disabled={busy}>
          {t("取消授权", "Clear authorization")}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setError("");
            beginAuth();
          }}
          disabled={busy}
        >
          {t("重新授权", "Re-authorize")}
        </Button>
      </div>
    </div>
  );
}
