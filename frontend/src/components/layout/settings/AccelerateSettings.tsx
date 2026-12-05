import { NO_AUTOFILL } from "../../../lib/autofill";
import { useEffect, useState } from "react";
import { useAppStore } from "../../../store/useAppStore";
import { useT } from "../../../lib/i18n";
import { proxyUrlIssue } from "../../../lib/proxy";
import { npmMirrorChoices, npmMirrorLabel, NPM_MIRROR_DEFAULT } from "../../../lib/npmMirror";
import { askConfirm } from "../../common/SystemDialogs";
import { IconCheck } from "../../common/Icons";
import { Select } from "../../common/Select";
import { Section, SettingRow, SettingRows } from "./Section";

/**
 * 「设置 → 加速」：让 claude 的出站全部走国内可达的通道。
 *
 * 两项都是 claude 子进程的**启动环境变量**，改完必须重开进程才生效
 * （`POST /api/settings/proxy`，与命令沙箱同一条路）：
 *   - 代理：`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 等，也顺带作用于右侧栏 git 拉取
 *     与面板自己的请求（见后端 `settings.SetProxySource` 的装配）；
 *   - npm 镜像源：`npm_config_registry`，让 claude 里跑的 npm / npx 拉包也有加速。
 *
 * 与「设置 → 部署」的下载源**不是同一个东西**：那边只管 claude 二进制从哪下载。
 */
export function AccelerateSettings() {
  const t = useT();
  const settings = useAppStore((s) => s.settings);
  const sessions = useAppStore((s) => s.sessions);
  const saving = useAppStore((s) => s.settingsSaving);
  const applyProxy = useAppStore((s) => s.applyProxy);
  const [url, setUrl] = useState(settings?.proxy_url ?? "");
  // 空串是**合法取值**（不注入，跟随 npm 自己的配置），所以只有「字段缺失」才补默认镜像：
  // `normalizeSettings` 已经做过同样的兜底，这里再兜一次是为了 settings 还没拉回来时
  // 下拉不是空白（空白会被读成「没设置」，而默认值其实是阿里云）。
  const savedMirror = settings ? settings.npm_mirror ?? NPM_MIRROR_DEFAULT : NPM_MIRROR_DEFAULT;
  const [mirror, setMirror] = useState(savedMirror);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const issue = proxyUrlIssue(url);

  useEffect(() => {
    setUrl(settings?.proxy_url ?? "");
    setMirror(savedMirror);
    setSavedAt(null);
    setLocalError(null);
  }, [settings?.proxy_url, savedMirror]);

  const dirty = url.trim() !== (settings?.proxy_url ?? "") || mirror !== savedMirror;

  const save = async () => {
    if (proxyUrlIssue(url)) return;
    if (sessions.length > 0) {
      const ok = await askConfirm({
        title: t("保存加速设置", "Save acceleration settings"),
        message: t(
          `代理与 npm 镜像都是进程启动参数，保存后需要重启 ${sessions.length} 个 claude 会话才能生效；对话记录会保留并自动恢复。继续？`,
          `The proxy and the npm mirror are process startup settings, so saving restarts ${sessions.length} claude session(s); conversations are kept and resumed. Continue?`,
        ),
        confirmText: t("继续", "Continue"),
      });
      if (!ok) return;
    }
    setLocalError(null);
    const result = await applyProxy(url.trim(), mirror);
    if (result.ok) setSavedAt(Date.now());
    else if (result.warning) setLocalError(result.warning);
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h3 className="text-[15px] font-semibold text-ink">{t("加速", "Acceleration")}</h3>
        <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
          {t(
            "为 claude 子进程、右侧栏的 git 拉取以及面板自己的请求设置 HTTP / HTTPS 代理，并指定 claude 里 npm / npx 使用的镜像源。两者都是进程启动参数，改完需要重开会话。",
            "Set an HTTP / HTTPS proxy for the claude subprocess, the sidebar's git pull and the panel's own requests, and pick the npm mirror used by npm / npx inside claude. Both are process startup settings, so sessions must be reopened.",
          )}
        </p>
      </div>

      <Section title={t("网络代理", "Network proxy")}>
        <SettingRow
          stacked
          title={t("代理地址", "Proxy URL")}
          desc={t("只支持 http:// 与 https://；可包含用户名密码。留空表示直连。", "Only http:// and https:// are supported; credentials are allowed. Leave blank for direct access.")}
        >
          <input {...NO_AUTOFILL}
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setSavedAt(null);
              setLocalError(null);
            }}
            placeholder="http://127.0.0.1:7890"
            spellCheck={false}
            className="w-full rounded-lg border border-line-strong bg-canvas px-2.5 py-2 font-mono text-[12px] outline-none placeholder:text-faint focus:border-brand/60"
            aria-label={t("代理地址", "Proxy URL")}
          />
        </SettingRow>

        {issue && (
          <p className="rounded-lg bg-rose-50 px-3 py-2 text-[11px] text-danger dark:bg-rose-950/30">
            {issue === "scheme"
              ? t("不支持 SOCKS 代理：claude 只认 HTTP 代理，填 SOCKS 地址会直接报 UnsupportedProxyProtocol。请改用代理客户端提供的 HTTP 端口，例如 http://127.0.0.1:7890。", "SOCKS proxies are not supported: claude only speaks HTTP proxies and fails with UnsupportedProxyProtocol. Use the HTTP port your proxy client exposes, e.g. http://127.0.0.1:7890.")
              : t("代理地址无效：需要带协议与主机，例如 http://127.0.0.1:7890。", "Invalid proxy URL: include the scheme and host, e.g. http://127.0.0.1:7890.")}
          </p>
        )}
      </Section>

      <Section title={t("npm 镜像源", "npm mirror")}>
        <SettingRows>
          <SettingRow
            title={t("镜像源", "Mirror")}
            desc={t(
              "作为 npm_config_registry 注入 claude 的启动环境：claude 里跑的 npm / npx（比如用 npx 拉起的 MCP 服务器）都走它。",
              "Injected as npm_config_registry into claude's startup environment, so npm / npx inside claude (e.g. MCP servers spawned with npx) use it.",
            )}
          >
            <Select
              variant="pill"
              value={mirror}
              ariaLabel={t("镜像源", "Mirror")}
              onChange={(v) => {
                setMirror(v);
                setSavedAt(null);
                setLocalError(null);
              }}
              // 手改配置填了私有 registry 时，下拉也要能显示它——否则触发器上是空白，
              // 随手一选就把私有源覆盖掉（见 lib/npmMirror）。
              options={npmMirrorChoices(mirror).map((v) => ({ value: v, label: npmMirrorLabel(v, t) }))}
              menuWidth={200}
            />
          </SettingRow>
        </SettingRows>
      </Section>

      <div className="flex items-center gap-3">
        {(saving || savedAt) && (
          <span className="text-[10.5px] text-faint">
            {saving ? t("保存并重启中…", "Saving and restarting…") : t("已保存并重启 Claude", "Saved and restarted Claude")}
          </span>
        )}
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || issue !== null || !dirty}
          className="ml-auto flex items-center gap-1.5 rounded-lg bg-brand px-4 py-2 text-[12px] font-medium text-white hover:bg-brand-hover disabled:opacity-40"
        >
          <IconCheck size={14} />
          {t("保存并重启 Claude", "Save & restart Claude")}
        </button>
      </div>
      {localError && <p className="rounded-lg bg-rose-50 px-3 py-2 text-[11px] text-danger dark:bg-rose-950/30">{localError}</p>}
    </div>
  );
}
