import { NO_AUTOFILL } from "../../../lib/autofill";
import { useEffect, useState } from "react";
import { useAppStore } from "../../../store/useAppStore";
import { useT } from "../../../lib/i18n";
import { loginAccess, setToken } from "../../../lib/runtime";
import { passwordIssue, type PasswordIssue } from "../../../lib/password";
import {
  LOGIN_TTL_MAX,
  LOGIN_TTL_DEFAULT,
  LOGIN_TTL_MIN,
  LOGIN_TTL_STEP,
  TCP_PORT_MAX,
  TCP_PORT_MIN,
  clampLoginTTL,
  validTCPPort,
} from "../../../lib/access";
import { Button } from "../../common/Button";
import { IconAlert, IconCheck, IconEye, IconEyeOff } from "../../common/Icons";
import { Switch } from "../../common/Switch";
import { SaveStatus, Section, SETTINGS_INPUT, SETTINGS_INPUT_INVALID, SettingRow, SettingRows, SettingsPage, Stepper } from "./Section";

/**
 * 「设置 → 访问」：TCP 端口访问开关、端口与访问密码。
 *
 * 规则：
 *   - 端口访问默认关闭；开启后必须登录（单个访问密码，无用户名）；
 *   - 密码开启前必须设置，且有基础复杂度（≥8 位、含字母与数字）——后端存 PBKDF2
 *     摘要，不落明文；
 *   - 端口范围 1025–65535，保存时后端会真的 bind 一次，端口被占用就报错、不落盘；
 *   - 登录有效期 12–72 小时、步进 12、默认 24：会话表在服务端落盘，重启进程不会
 *     踢人，有效期是登录态唯一的过期边界；改密码仍然让旧会话立刻失效（指纹即摘要，
 *     当前若走 TCP 通道会用新密码重新登录一次，用户无感）；
 *   - unix socket（前置网关反代）是本机可信入口，不校验这个密码。
 */
export function AccessSettings() {
  const t = useT();
  const settings = useAppStore((s) => s.settings);
  const info = useAppStore((s) => s.info);
  const saving = useAppStore((s) => s.settingsSaving);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const loadInfo = useAppStore((s) => s.loadInfo);

  const savedEnabled = Boolean(settings?.tcp_enabled);
  const savedPort = settings?.tcp_port ?? 3141;
  const passwordSet = Boolean(settings?.tcp_password_set);
  // 后端允许任意 12–72（手改配置写 30 也有效），界面只按 12 的档位展示。
  // 两者不同时记下「漂移」，否则界面显示 36、`dirty` 认为与已保存一致，
  // 保存永远不会把它纠正过来。
  const savedTTLRaw = settings?.login_ttl_hours ?? LOGIN_TTL_DEFAULT;
  const savedTTL = clampLoginTTL(savedTTLRaw);
  const ttlDrift = savedTTL !== savedTTLRaw;

  const [enabled, setEnabled] = useState(savedEnabled);
  const [port, setPort] = useState(String(savedPort));
  const [ttl, setTTL] = useState(savedTTL);
  const [pwd, setPwd] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // 保存成功后后端会回新的 Public，重置草稿；密码框永远清空（不回显明文）。
  useEffect(() => {
    setEnabled(savedEnabled);
    setPort(String(savedPort));
    setTTL(savedTTL);
    setPwd("");
    setNotice(null);
    setSaveError(null);
  }, [savedEnabled, savedPort, savedTTL, passwordSet]);

  const portValid = validTCPPort(port);
  const issue = pwd ? passwordIssue(pwd) : null;
  const pwdValid = pwd === "" || issue === null;
  // 开启时必须有一个密码：要么已经存过，要么这次输入一个合规的。
  const hasPassword = passwordSet || (pwd !== "" && issue === null);
  const dirty =
    enabled !== savedEnabled || Number(port) !== savedPort || ttl !== savedTTL || ttlDrift || pwd !== "";
  const canSave = !saving && portValid && pwdValid && (!enabled || hasPassword) && dirty;

  const issueText = (v: PasswordIssue) => {
    switch (v) {
      case "short":
        return t("密码至少 8 位", "At least 8 characters");
      case "long":
        return t("密码最长 128 位", "At most 128 characters");
      case "control":
        return t("密码不能包含控制字符", "No control characters");
      case "letter":
        return t("密码需要包含字母", "Include at least one letter");
      case "digit":
        return t("密码需要包含数字", "Include at least one digit");
      default:
        return t("至少 8 位，需同时包含字母与数字。", "At least 8 characters, with letters and digits.");
    }
  };

  const save = async () => {
    setNotice(null);
    setSaveError(null);
    const turningOff = savedEnabled && !enabled;
    const patch: Parameters<typeof saveSettings>[0] = {
      tcp_enabled: enabled,
      tcp_port: Number(port),
    };
    if (ttl !== savedTTL || ttlDrift) patch.login_ttl_hours = ttl;
    if (pwd !== "") patch.tcp_password = pwd;

    const ok = await saveSettings(patch);
    if (!ok) {
      // 端口被占用 / 权限不足等错误由后端在落盘前返回，这里就地显示，
      // 不只依赖顶部那条全局提示。
      setSaveError(useAppStore.getState().error ?? t("保存失败，请重试。", "Save failed. Try again."));
      return;
    }
    setSavedAt(Date.now());

    // 正在用 TCP 访问时改密码：旧会话立刻失效，用刚输入的密码换一个新令牌，
    // 否则下一个请求就 401、看起来像「保存把自己锁在门外」。
    // unix 通道用的是环境变量令牌，绝不能拿访问密码覆盖它。
    if (pwd !== "" && info?.channel === "tcp") {
      try {
        setToken(await loginAccess(pwd));
      } catch {
        setNotice(t("密码已更新，请刷新页面重新登录。", "Password updated. Reload the page and sign in again."));
      }
    }
    setPwd("");

    if (turningOff) {
      setNotice(
        t(
          "端口访问已关闭，TCP 连接会随之断开；unix socket（网关）入口不受影响。",
          "Port access is off; TCP connections are being closed. The unix socket (gateway) entry is unaffected.",
        ),
      );
      return;
    }
    void loadInfo();
  };

  return (
    <SettingsPage
      title={t("访问", "Access")}
      desc={t(
        "本机的 unix socket 入口免密；这里的开关只决定是否额外开一个 TCP 端口，以及登录它的方式。",
        "The local unix socket entry needs no password; this page only decides whether an extra TCP port is opened, and how signing in works.",
      )}
      status={<SaveStatus saving={saving} saved={savedAt !== null} />}
    >
      {/* 调试通道：只绑回环、免访问密码，由启动参数 `--debug` /
          CCWEB_DEBUG_ADDR 打开。**必须在这里说一句**——否则密码看上去「没生效」，
          而用户不知道这条会话走的是另一条入口。只在真的经过它访问时出现
          （`channel === "debug"`），不是给调试模式的全局提示。 */}
      {info?.channel === "debug" && (
        <div className="flex items-start gap-2 rounded-xl border border-warn/35 bg-warn/[0.07] px-3 py-2 text-[11px] leading-relaxed text-warn">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1">
            {t(
              `调试模式：当前是通过本机回环地址 ${info.debug_addr ?? ""} 访问的，不收访问密码。重启去掉 --debug 即恢复。`,
              `Debug mode: this page is served from the loopback address ${info.debug_addr ?? ""}, so no access password is required. Restart without --debug to undo.`,
            )}
          </span>
        </div>
      )}

      <Section title={t("端口访问", "Port access")}>
        <SettingRows>
          <SettingRow
            title={t("启用端口访问", "Enable port access")}
            desc={
              !enabled ? (
                t("端口访问已关闭。", "Port access is off.")
              ) : info?.tcp_listening ? (
                <span className="text-ok">{t(`监听中：端口 ${info.tcp_port}`, `Listening on port ${info.tcp_port}`)}</span>
              ) : (
                <span className="text-danger">{t("当前没有在监听 TCP 端口。", "Not listening on a TCP port right now.")}</span>
              )
            }
          >
            <Switch
              checked={enabled}
              onChange={(v) => {
                setEnabled(v);
                setSavedAt(null);
                setSaveError(null);
              }}
              label={t("启用端口访问", "Enable port access")}
            />
          </SettingRow>

          <SettingRow
            stacked
            title={t("端口", "Port")}
            desc={t(
              `TCP 通道监听的端口（${TCP_PORT_MIN}–${TCP_PORT_MAX}）。保存时后端会真的 bind 一次，被占用就报错、不落盘。`,
              `The port the TCP channel listens on (${TCP_PORT_MIN}–${TCP_PORT_MAX}). Saving really binds it once; a busy port is reported and nothing is stored.`,
            )}
          >
            <input
              value={port}
              onChange={(e) => {
                setPort(e.target.value.replace(/[^\d]/g, ""));
                setSavedAt(null);
                setSaveError(null);
              }}
              inputMode="numeric"
              spellCheck={false}
              aria-label={t("TCP 端口", "TCP port")}
              className={`w-28 font-mono ${SETTINGS_INPUT} ${portValid ? "" : SETTINGS_INPUT_INVALID}`}
            />
            {!portValid && (
              <p className="mt-1 text-[11px] text-danger">
                {t(`端口必须在 ${TCP_PORT_MIN}–${TCP_PORT_MAX} 之间`, `Port must be between ${TCP_PORT_MIN} and ${TCP_PORT_MAX}`)}
              </p>
            )}
            {info?.tcp_error && (
              <p className="mt-1 break-words text-[11px] leading-relaxed text-danger">
                {t("最近一次监听失败：", "Last listen attempt failed: ")}
                {info.tcp_error}
              </p>
            )}
          </SettingRow>

          <SettingRow
            title={t("登录有效期", "Login validity")}
            desc={t(
              `登录一次可以保持多久（${LOGIN_TTL_MIN}–${LOGIN_TTL_MAX} 小时，默认 24）。会话表在服务端落盘，重启进程不会踢人。`,
              `How long a sign-in lasts (${LOGIN_TTL_MIN}–${LOGIN_TTL_MAX} hours, default 24). Sessions are stored server-side, so restarting does not sign anyone out.`,
            )}
          >
            <div className="flex items-center gap-1.5">
              <Stepper
                value={ttl}
                min={LOGIN_TTL_MIN}
                max={LOGIN_TTL_MAX}
                step={LOGIN_TTL_STEP}
                onChange={(next) => {
                  setTTL(clampLoginTTL(next));
                  setSavedAt(null);
                  setSaveError(null);
                }}
                decreaseLabel={t("缩短登录有效期", "Shorten login validity")}
                increaseLabel={t("延长登录有效期", "Extend login validity")}
                format={(v) => t(`${v} 小时`, `${v} h`)}
              />
            </div>
          </SettingRow>
        </SettingRows>
        {ttlDrift && (
          <p className="mt-2 text-[11px] leading-relaxed text-muted">
            {t(
              `配置文件里的有效期是 ${savedTTLRaw} 小时，界面只按 ${LOGIN_TTL_STEP} 的档位展示；保存会把它归到 ${savedTTL} 小时。`,
              `The stored validity is ${savedTTLRaw} hours and the UI only steps by ${LOGIN_TTL_STEP}; saving normalizes it to ${savedTTL} hours.`,
            )}
          </p>
        )}
      </Section>

      <Section
        title={t("访问密码", "Access password")}
        desc={t(
          "端口访问开启后，用这一个密码登录（无用户名）。服务端只存摘要，任何接口都不回传明文。",
          "Once port access is on, this single password signs you in (no username). Only a digest is stored, and no endpoint ever returns the plaintext.",
        )}
      >
        <div className="relative">
          <input
            {...NO_AUTOFILL}
            id="ccweb-tcp-password"
            type={showPwd ? "text" : "password"}
            value={pwd}
            onChange={(e) => {
              setPwd(e.target.value);
              setSavedAt(null);
              setSaveError(null);
            }}
            autoComplete="new-password"
            aria-label={t("访问密码", "Access password")}
            placeholder={
              passwordSet
                ? t("已设置（留空不修改）", "Set — leave blank to keep")
                : t("设置访问密码", "Set an access password")
            }
            className={`w-full pr-10 font-mono ${SETTINGS_INPUT}`}
          />
          <button
            type="button"
            onClick={() => setShowPwd((v) => !v)}
            aria-label={showPwd ? t("隐藏密码", "Hide password") : t("显示密码", "Show password")}
            title={showPwd ? t("隐藏密码", "Hide password") : t("显示密码", "Show password")}
            className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted transition hover:bg-black/5 hover:text-ink dark:hover:bg-white/5"
          >
            {showPwd ? <IconEyeOff size={15} /> : <IconEye size={15} />}
          </button>
        </div>
        <p className={`mt-1.5 text-[11px] leading-relaxed ${pwd !== "" && issue ? "text-danger" : "text-muted"}`}>
          {pwd !== "" && issue ? issueText(issue) : issueText(null)}
        </p>
        {enabled && !hasPassword && (
          <p className="mt-1 text-[11px] text-danger">
            {t("开启端口访问前必须先设置访问密码。", "Set an access password before enabling port access.")}
          </p>
        )}
      </Section>

      <div className="flex items-center gap-3 border-t border-line pt-4">
        <Button variant="primary" onClick={() => void save()} disabled={!canSave} icon={<IconCheck size={14} />} className="ml-auto">
          {t("保存访问设置", "Save access settings")}
        </Button>
      </div>
      {saveError && (
        <p className="break-words rounded-lg bg-danger/[0.07] px-3 py-2 text-[11px] leading-relaxed text-danger">{saveError}</p>
      )}
      {notice && <p className="rounded-lg bg-brand-soft px-3 py-2 text-[11px] leading-relaxed text-ink-2">{notice}</p>}
    </SettingsPage>
  );
}
