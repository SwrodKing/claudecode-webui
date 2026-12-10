import { useEffect, useRef, useState } from "react";
import { useT } from "../../../lib/i18n";
import { runtimeBase } from "../../../lib/runtime";
import { addFnosDirAuth, fnosHostAvailable } from "../../../lib/fnos";
import { AUTH_MESSAGE, authCallbackPath, authStatusOutcome, authSucceeded, newAuthState, type AuthResult } from "../../../lib/fnosAuth";
import { isProtectedDir } from "../../../lib/dirs";
import { useAppStore } from "../../../store/useAppStore";
import { useDirsStore } from "../../../store/useDirsStore";
import { Button } from "../../common/Button";
import { askConfirm, askPrompt } from "../../common/SystemDialogs";
import { IconAlert, IconFolder, IconPlus, IconRefresh, IconTrash } from "../../common/Icons";
import { SettingsPage } from "./Section";

/**
 * 「设置 → 目录」：飞牛授权给本应用的目录。
 *
 * 只有三件事——看列表、添加（走飞牛授权）、撤销。**不打开目录、不标目录徽章、不写说明**：
 * 这一页回答的只有一个问题「claude 现在能碰哪些目录」。
 *
 * 列表宽度跟着面板走（`w-full` + 路径 `truncate`）：NAS 上的路径很长，
 * 定死宽度会把删除按钮挤出屏幕；完整路径放 `title`。
 */
export function DirsSettings() {
  const t = useT();
  const info = useAppStore((s) => s.info);
  const dirs = useDirsStore((s) => s.dirs);
  const protectedDirs = useDirsStore((s) => s.protected);
  const error = useDirsStore((s) => s.error);
  const loading = useDirsStore((s) => s.loading);
  const removing = useDirsStore((s) => s.removing);
  const load = useDirsStore((s) => s.load);
  const remove = useDirsStore((s) => s.remove);

  /** 等待回调的那次授权；只认这个 state 的结果。 */
  const pending = useRef<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    void load();
  }, [load]);

  // 宿主外的授权走新窗口：结果由回调页 postMessage 回来。
  // 收不到也不影响——页面上留着「刷新」，用户回到这里照样能拿到最新列表。
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; result?: AuthResult } | null;
      if (!data || data.type !== AUTH_MESSAGE || !data.result) return;
      const expected = pending.current;
      // 只认自己发起的那一次：state 是发起时生成的一次性随机串。
      if (!expected || data.result.state !== expected) return;
      pending.current = null;
      if (authSucceeded(data.result, expected)) {
        setNotice(null);
        void load();
        return;
      }
      setNotice(
        authStatusOutcome(data.result) === "cancel"
          ? t("已取消授权。", "Authorization cancelled.")
          : (data.result.error ?? t("授权没有完成，请重试。", "Authorization did not complete; try again.")),
      );
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [load, t]);

  const add = async () => {
    if (adding) return;
    // 宿主外靠飞牛授权页（/app-auth/…）：它只在飞牛网关前缀下存在。
    // 直连端口访问（base 为空）时打不开授权页——但手动添加通路（/api/workspaces）
    // 在直连下完全可用，所以同样降级到输入框，而不是只摆一行提示。
    if (!fnosHostAvailable() && !runtimeBase()) {
      const manual = await askPrompt({
        title: t("手动添加授权目录", "Add folder manually"),
        initial: "/vol2/",
        placeholder: t("输入绝对路径，如 /vol2/media", "Enter an absolute path, e.g. /vol2/media"),
      });
      if (manual && manual.trim()) {
        const added = await useAppStore.getState().addWorkspace(manual.trim(), false);
        if (added) {
          await load();
          setNotice(null);
        } else {
          setNotice(useAppStore.getState().error ?? t("添加失败。", "Failed to add."));
        }
      }
      return;
    }
    setAdding(true);
    setNotice(null);
    // 中间态即时反馈：宿主握手+选择器请求要几秒，一行字先告诉用户"点了有效果"，
    // 免得这几秒被当成「按钮没反应」。
    setNotice(
      t(
        "正在请求飞牛目录选择器…（若几秒内没有弹出，会自动切换为手动输入）",
        "Requesting the fnOS folder picker… (falls back to manual input if nothing pops up shortly)",
      ),
    );
    const state = newAuthState();
    pending.current = state;
    try {
      const res = await addFnosDirAuth({
        appName: info?.trim_app || "ClaudeCode",
        state,
        redirectUri: authCallbackPath(runtimeBase()),
        // 选择器文案由调用方给：lib/fnos.ts 不碰 i18n。
        title: t("选择要授权的目录", "Choose a folder to authorize"),
        okText: t("确认授权", "Authorize"),
      });
      if (res.state === "opened") {
        setNotice(
          t(
            "已打开飞牛授权页，选好目录、确认后回到这里（或点刷新）。",
            "The fnOS authorization page is open. Pick a folder there, then come back (or hit Refresh).",
          ),
        );
        return;
      }
      if (res.state === "ok") {
        // 飞牛官方选择器授权成功：res.path 是用户挑中的目录。授权只在 trim 侧生效
        // （飞牛 ACL），本应用自己的 workspaces.json 没有它——不登记的话列表里
        // 「添加了目录根本没有显示」（用户实测踩过）。登记进主 store，双视图同步。
        const added = await useAppStore.getState().addWorkspace(res.path, false);
        if (added) {
          await load();
          setNotice(t(`已授权并添加：${res.path}`, `Authorized and added: ${res.path}`));
        } else {
          setNotice(useAppStore.getState().error ?? t("授权成功，但登记失败，请手动添加。", "Authorized, but registration failed; please add manually."));
        }
        return;
      }
      if (res.state === "skipped") {
        // 宿主桥接不可用（握手超时/不在宿主内）：不再只摆一行提示——降级到手动输入
        // 路径，走 /api/workspaces 添加（与工作区对话框同一后端）。这样
        // 「添加目录」按钮在任何环境下都有实际效果。
        const manual = await askPrompt({
          title: t("手动添加授权目录", "Add folder manually"),
          initial: "/vol2/",
          placeholder: t("输入绝对路径，如 /vol2/media", "Enter an absolute path, e.g. /vol2/media"),
        });
        if (manual && manual.trim()) {
          // open=false：目录页只添加授权，不切会话（那是工作区对话框的事）。
          const added = await useAppStore.getState().addWorkspace(manual.trim(), false);
          if (added) {
            await load();
            setNotice(null);
          } else {
            setNotice(useAppStore.getState().error ?? t("添加失败。", "Failed to add."));
          }
        }
        return;
      }
      if (res.state === "denied") {
        if (res.reason === "cancel") {
          // 取消是用户自己的选择，不当错误报红。
          setNotice(t("已取消授权。", "Authorization cancelled."));
          return;
        }
        // 宿主明确报错（桥接不可用 / 应用未注册 / 选择器打不开）：一行小字用户根本
        // 看不见，等于「点了没反应」。同样降级到手动输入——这条路不依赖宿主。
        const manual = await askPrompt({
          title: t("手动添加授权目录", "Add folder manually"),
          initial: "/vol2/",
          placeholder: t("输入绝对路径，如 /vol2/media", "Enter an absolute path, e.g. /vol2/media"),
        });
        if (manual && manual.trim()) {
          const added = await useAppStore.getState().addWorkspace(manual.trim(), false);
          if (added) {
            await load();
            setNotice(null);
          } else {
            setNotice(useAppStore.getState().error ?? t("添加失败。", "Failed to add."));
          }
        }
        return;
      }
      pending.current = null;
      await load();
    } finally {
      setAdding(false);
    }
  };

  const askRemove = async (path: string) => {
    const ok = await askConfirm({
      title: t("撤销目录授权", "Revoke folder access"),
      message: t(
        `撤销后 claude 将无法再访问 ${path}，已打开的会话需要重新授权。`,
        `Claude will lose access to ${path}; open sessions need to be authorized again.`,
      ),
      danger: true,
      confirmText: t("撤销", "Revoke"),
    });
    if (ok) await remove(path);
  };

  return (
    <SettingsPage
      title={t("已授权目录", "Authorized folders")}
      desc={t(
        "claude 只能在这些目录里读写文件与执行命令；不在列表里的路径会被拒绝。",
        "Claude may only read, write and run commands inside these folders; anything else is refused.",
      )}
      status={
        <>
          <Button variant="ghost" size="sm" onClick={() => void load()} disabled={loading}>
            <IconRefresh size={14} className={loading ? "opacity-50" : ""} />
            {t("刷新", "Refresh")}
          </Button>
          <Button variant="primary" size="sm" onClick={() => void add()} disabled={adding}>
            <IconPlus size={14} />
            {adding ? t("正在请求目录选择器…", "Contacting the folder picker…") : t("添加目录", "Add folder")}
          </Button>
        </>
      }
    >
      {notice && <p className="text-[11.5px] leading-relaxed text-muted">{notice}</p>}
      {adding && !notice && (
        <p className="text-[11.5px] leading-relaxed text-muted">
          {t(
            "正在请求飞牛目录选择器（约数秒）；若宿主无应答会自动切换为手动输入。",
            "Requesting the fnOS folder picker (a few seconds); falls back to manual input if the host does not respond.",
          )}
        </p>
      )}

      {error && (
        <p className="flex items-start gap-1.5 rounded-lg border border-line-strong bg-panel-strong px-3 py-2 text-[11.5px] leading-relaxed text-warn">
          <IconAlert size={13} className="mt-[2px] shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      )}

      {!error && dirs.length === 0 && !loading && (
        <p className="rounded-lg border border-dashed border-line-strong px-3 py-6 text-center text-[11.5px] text-faint">
          {t("还没有授权目录", "No authorized folders yet")}
        </p>
      )}

      {dirs.length > 0 && (
        <ul className="flex flex-col gap-1">
          {dirs.map((path) => (
            <li
              key={path}
              className="flex min-w-0 items-center gap-2 rounded-lg border border-line bg-panel px-3 py-2"
            >
              <IconFolder size={14} className="shrink-0 text-muted" />
              {/* 路径是唯一内容：长路径截断显示，完整值放 title。 */}
              <span className="min-w-0 flex-1 truncate text-[12px] text-ink-2" title={path}>
                {path}
              </span>
              {/* 应用自己的安装/数据目录是安装包固有目录：撤销等于让进程读不到自己的
                  二进制/数据，后端也会拒绝。之前这里直接藏按钮，用户以为是功能缺失
                  （「这行为什么没有删除键」）——现在摆一颗禁用态按钮 + 说明，语义明确。 */}
              {isProtectedDir(path, protectedDirs) ? (
                <span
                  className="shrink-0 cursor-not-allowed rounded-md p-1.5 text-faint opacity-50"
                  aria-disabled="true"
                  title={t("应用自身目录，不可撤销", "App's own folder; cannot be revoked")}
                >
                  <IconTrash size={14} />
                </span>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void askRemove(path)}
                  disabled={removing === path}
                  aria-label={t(`撤销 ${path} 的授权`, `Revoke access to ${path}`)}
                  title={t("撤销授权", "Revoke")}
                  className="shrink-0 text-muted hover:text-danger"
                >
                  <IconTrash size={14} />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </SettingsPage>
  );
}
