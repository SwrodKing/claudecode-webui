import { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useDirsStore } from "../../store/useDirsStore";
import type { FsPickListing } from "../../transport/types";
import { baseName } from "../../lib/labels";
import { ApiError } from "../../lib/runtime";
import { authorizeFnosDir, pickFnosDir } from "../../lib/fnos";
import { useT } from "../../lib/i18n";
import { Button } from "../common/Button";
import { Dialog } from "../common/Dialog";
import { askPrompt } from "../common/SystemDialogs";
import { IconChevronRight, IconFolder, IconFolderPlus, IconSearch } from "../common/Icons";

interface Props {
  open: boolean;
  onClose: () => void;
}

/**
 * 这次失败是不是「父目录没有写权限」。
 *
 * 后端 `handleMkdir` 对 `project.ErrNotWritable` 回 **403**（其余校验失败是 400），
 * 所以按状态码判定最稳——不要看错误文本：那句话是中文提示，改文案就断。
 *
 * 退回文本匹配只在拿不到 ApiError 时用（例如单测里 mock 出来的普通 Error）。
 */
function isNotWritable(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === 403;
  const msg = e instanceof Error ? e.message : String(e);
  return /permission denied|不可写|没有写权限/i.test(msg);
}

/**
 * 添加授权目录：服务端目录浏览器。
 *
 * 与 DSH 的「Select Workspace Directory」一致：路径输入 + 目录列表 +
 * 「显示隐藏目录」+ 底部确认。授权成功后后端会把它设为当前工作区，
 * store 紧接着 ensure 一个 claude 会话。
 */
export function WorkspaceDialog({ open, onClose }: Props) {
  const t = useT();
  const workspaces = useAppStore((s) => s.workspaces);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const workspaceRoot = useAppStore((s) => s.workspaceRoot);
  const workspaceBusy = useAppStore((s) => s.workspaceBusy);
  const browseDirs = useAppStore((s) => s.browseDirs);
  const addWorkspace = useAppStore((s) => s.addWorkspace);
  const mkdirDir = useAppStore((s) => s.mkdirDir);
  const probeDir = useAppStore((s) => s.probeDir);
  // 飞牛那边的「已授权目录」：它就是最准确的快捷入口，打开弹窗时查一次。
  const fnosDirs = useDirsStore((s) => s.dirs);
  const loadFnosDirs = useDirsStore((s) => s.load);

  const [path, setPath] = useState("");
  const [listing, setListing] = useState<FsPickListing | null>(null);
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** 独立 Web 下弹窗被拦时拿到的授权页地址：渲染成可点链接（用户点一下就是手势）。 */
  const [authUrl, setAuthUrl] = useState("");
  const trimApp = useAppStore((s) => s.info?.trim_app);

  // 目录浏览的请求序号：用户连点几个目录时，先发的请求可能后回来，
  // 把列表覆盖成他已经离开的那个目录。
  const loadSeq = useRef(0);
  const load = async (p: string, showHidden = hidden) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setErr(null);
    setPath(p);
    try {
      const r = await browseDirs(p, showHidden);
      if (seq !== loadSeq.current) return;
      setListing(r);
      setPath(r.path);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  };

  // 「已授权目录」= 飞牛授权列表 + 已登记的工作区（同一目录只出现一次）。
  // **这一栏只用于跳转**：撤销授权是「设置 → 目录」的事，这里不放删除按钮——
  // 应用自己的安装目录也在列表里（ClaudeCode），在这里顺手删掉等于自断手脚。
  const shortcuts = useMemo(() => {
    const out: { path: string; name: string }[] = [];
    const seen = new Set<string>();
    for (const w of workspaces) {
      if (seen.has(w.path)) continue;
      seen.add(w.path);
      out.push({ path: w.path, name: w.name });
    }
    for (const dir of fnosDirs) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      out.push({ path: dir, name: baseName(dir) });
    }
    return out;
  }, [workspaces, fnosDirs]);

  useEffect(() => {
    if (!open) return;
    setErr(null);
    setHidden(false);
    void load(currentWorkspace || workspaceRoot || "", false);
    // 「已授权目录」每次都现查：用户可能在别处（飞牛桌面 / 设置 → 目录）改过授权。
    void loadFnosDirs();
    // 只在打开时初始化；后续输入由用户控制。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  // 用户可能改了输入框但没点「前往」；提交时以输入框为准，避免
  // 把当前列表目录当成目标授权出去。
  const target = (path.trim() || listing?.path || "").trim();
  const busy = authorizing || workspaceBusy;

  // 应用用户已经能读写的目录（应用自己的数据目录、用户授权过的共享、刚建的空文件夹）
  // 不必再申请一次 ACL：能进能选却还要去飞牛确认页点一下，是纯噪音。
  // 探测本身失败时按「未授权」处理，交给飞牛授权兜底，不要因为探测挂了就加不了目录。
  const dirReady = async (p: string) => {
    try {
      return (await probeDir(p)).writable;
    } catch (e) {
      console.warn("[fnos] 目录权限探测失败，按未授权处理", e);
      return false;
    }
  };

  const submit = async () => {
    if (!target) return;
    setErr(null);
    setAuthUrl("");
    setAuthorizing(true);
    try {
      if (await dirReady(target)) {
        if (await addWorkspace(target)) onClose();
        return;
      }
      // 写不进去才请飞牛把该目录的 ACL 授予应用用户：ACL 没写进去，
      // claude 起来后读写真目录会被 trim_acl 拒掉（表现为一切都没权限）。
      // 宿主内走 authorizeUserFile 桥接；独立 Web（挂在飞牛网关下）走路由授权页，
      // 需要 `trim_app` 这个 appname。
      const verdict = await authorizeFnosDir(target, { appName: trimApp, onNeedClick: setAuthUrl });
      if (verdict.state === "denied") {
        setErr(
          verdict.reason === "cancel"
            ? t("已取消飞牛目录授权，未添加工作区。", "fnOS authorization cancelled; the directory was not added.")
            : t(`飞牛目录授权失败：${verdict.message}`, `fnOS authorization failed: ${verdict.message}`),
        );
        return;
      }
      if (verdict.state === "skipped") {
        // 不在飞牛宿主里（直连端口 / 本地开发）：按旧行为继续，不阻塞添加目录。
        console.warn("[fnos] 跳过飞牛目录授权:", verdict.reason);
      }
      if (await addWorkspace(target)) {
        void loadFnosDirs();
        onClose();
      }
    } finally {
      setAuthorizing(false);
    }
  };

  // 「选择飞牛目录」：用户自己挑，挑完即授权（飞牛选择器本身就是授权入口）。
  // 挑完只在弹窗里进入该目录，登记工作区交给用户再点「添加」——那时探测已经能写，
  // 不会再弹第二次确认；用户也可以挑完先看看里面有什么再决定。
  // 宿主外（独立 Web）走飞牛路由授权页，结果由回调页 postMessage 送回来。
  const pickFnos = async () => {
    setErr(null);
    setAuthUrl("");
    setAuthorizing(true);
    try {
      const picked = await pickFnosDir({
        appName: trimApp,
        onNeedClick: setAuthUrl,
        title: t("选择工作区目录", "Choose a workspace directory"),
        // 挑完只是进到这个目录，真正登记要回到弹窗点「添加」，按钮文案别误导。
        okText: t("选择", "Choose"),
      });
      if (picked.state === "skipped") {
        setErr(
          picked.reason === "bridge"
            ? t("飞牛宿主连接不可用，请稍后重试，或在上方浏览目录后点「添加」。", "The fnOS host is not responding; retry later, or browse above and use Add.")
            : t("当前不在飞牛宿主中，无法打开飞牛目录选择器；可在上方浏览目录后点「添加」。", "Not running inside fnOS, so the fnOS picker is unavailable; browse above and use Add instead."),
        );
        return;
      }
      if (picked.state === "denied") {
        if (picked.reason === "message") setErr(t(`飞牛目录选择失败：${picked.message}`, `fnOS directory pick failed: ${picked.message}`));
        return;
      }
      // 选择器本身就是授权入口：挑完刷新一次列表，芯片里马上能看到它。
      void loadFnosDirs();
      await load(picked.path);
    } finally {
      setAuthorizing(false);
    }
  };

  // 「新建文件夹」：在当前浏览的目录下建一层，然后直接进去。
  //
  // 父目录没有写权限时（后端回 403 + ErrNotWritable）**先请飞牛把该目录授权给
  // 本应用，再重试一次**。飞牛上这条失败几乎总是「父目录还没把应用用户写进
  // trim_acl」：能浏览（祖先有 --x 穿越权）不等于能在里面新增目录项。只把
  // `mkdir …: permission denied` 摆出来，用户没有下一步——而这个弹窗里本来就有
  // 授权入口，只是没人把它和这句 errno 连起来。
  //
  // 只重试一次：授权成功后仍失败，说明是别的原因（只读挂载、不可变标志），
  // 再问一次只会让人多点一次确认框。
  const mkdir = async () => {
    // **与「添加」用同一个目标目录**（`target`：输入框优先）。
    //
    // 早先这里是 `listing?.path || path`，优先级与本文件上面的 `target` **相反**。
    // 后果：用户在输入框里指到 A、没点「前往」就点「新建文件夹」，文件夹会建到
    // **上一次浏览过的那个目录 B** 里；而 B 未必可写（飞牛的 trim_acl 是逐目录的，
    // 见坑库 fnos-acl 4.6.3），于是报出来的是
    // `mkdir <用户没选过的 B>/x: permission denied`——路径都不是他指的那个，
    // 后面「先授权父目录再重试」也会授错目录。
    const parent = target;
    if (!parent) return;
    const name = await askPrompt({
      title: t("新建文件夹", "New folder"),
      message: t(`将在 ${parent} 下创建一层文件夹。`, `Creates one folder under ${parent}.`),
      placeholder: t("文件夹名称", "Folder name"),
      confirmText: t("创建", "Create"),
    });
    if (name === null || name.trim() === "") return;
    setErr(null);
    setAuthUrl("");
    setLoading(true);
    try {
      let created: string;
      try {
        created = await mkdirDir(parent, name);
      } catch (e) {
        if (!isNotWritable(e)) throw e;
        // 父目录不可写：走与「添加」同一条授权路径（宿主内 postMessage 桥接，
        // 独立 Web 走路由授权页），成功后再建一次。
        const verdict = await authorizeFnosDir(parent, { appName: trimApp, onNeedClick: setAuthUrl });
        if (verdict.state !== "ok") {
          setErr(
            verdict.state === "denied" && verdict.reason === "cancel"
              ? t(
                  `父目录 ${parent} 没有写权限，飞牛授权已取消，未创建文件夹。`,
                  `The parent folder ${parent} is not writable; fnOS authorization was cancelled, so no folder was created.`,
                )
              : t(
                  `父目录 ${parent} 没有写权限，飞牛授权没有完成，未创建文件夹。`,
                  `The parent folder ${parent} is not writable and fnOS authorization did not complete; no folder was created.`,
                ),
          );
          return;
        }
        created = await mkdirDir(parent, name);
      }
      await load(created);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const toggleHidden = (v: boolean) => {
    setHidden(v);
    void load(path, v);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={t("添加工作区", "Add workspace")}
      title={t("添加工作区", "Add workspace")}
      size="lg"
      sheet
      bodyScroll={false}
      bodyClassName="flex min-h-0 flex-1 flex-col"
      footer={
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" icon={<IconFolder size={14} />} disabled={busy || loading} onClick={() => void pickFnos()}>
              {t("选择飞牛目录", "Choose in fnOS")}
            </Button>
            <Button variant="secondary" size="sm" icon={<IconFolderPlus size={14} />} disabled={busy || loading || !target} onClick={() => void mkdir()}>
              {t("新建文件夹", "New folder")}
            </Button>
            <label className="ml-auto flex items-center gap-1.5 text-[11px] text-muted">
              <input type="checkbox" checked={hidden} onChange={(e) => toggleHidden(e.target.checked)} className="accent-[var(--c-brand)]" />
              {t("显示隐藏目录", "Show hidden")}
            </label>
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              {t("取消", "Cancel")}
            </Button>
            <Button variant="primary" icon={<IconFolderPlus size={14} />} disabled={!target || busy || loading} onClick={() => void submit()}>
              {busy ? t("授权中…", "Authorizing…") : t("添加", "Add")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="border-b border-line px-4 py-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void load(path);
          }}
          className="flex items-center gap-2"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-line-strong bg-canvas px-2.5 py-1.5 focus-within:border-brand/60">
            <IconFolder size={15} className="shrink-0 text-muted" />
            <input
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="/path/to/workspace"
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent font-mono text-[12px] outline-none placeholder:text-faint"
              aria-label={t("目录路径", "Directory path")}
            />
          </div>
          <Button type="submit" variant="secondary" size="sm" icon={<IconSearch size={14} />} disabled={loading}>
            {t("前往", "Go")}
          </Button>
        </form>

        {err && <p className="mt-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11px] text-danger dark:bg-rose-950/30">{err}</p>}
        {/* 独立 Web 下浏览器拦下了授权窗口：给一条真的可点链接（用户点一下就是手势）。
            点开之后授权页会跳回回调页，结果经 postMessage 送回，等待中的请求继续生效。 */}
        {authUrl && (
          <p className="mt-2 text-[11px] leading-relaxed text-muted">
            {t("已生成飞牛授权页，但浏览器拦下了新窗口：", "The fnOS authorization page is ready, but the browser blocked the popup:")}
            <a href={authUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-brand underline underline-offset-2">
              {t("点这里打开飞牛授权页", "open it here")}
            </a>
            {t("，确认后会自动继续。", " — it will continue once you confirm.")}
          </p>
        )}
      </div>

      <div className="dsh-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {listing?.parent && listing.parent !== listing.path && (
          <button
            type="button"
            onClick={() => void load(listing.parent)}
            className="side-row mb-0.5 text-muted"
            title={listing.parent}
          >
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-panel-strong text-[13px]">..</span>
            <span className="text-[12px]">{t("上一级", "Parent")}</span>
          </button>
        )}
        {loading && !listing && <p className="px-3 py-6 text-center text-[12px] text-muted">{t("正在读取目录…", "Reading directory…")}</p>}
        {listing && listing.entries.length === 0 && !loading && (
          <p className="px-3 py-8 text-center text-[12px] text-muted">{t("这个目录下没有子目录。", "No subdirectories here.")}</p>
        )}
        {listing?.entries.map((entry) => (
          <button
            key={entry.path}
            type="button"
            onClick={() => void load(entry.path)}
            onDoubleClick={() => void load(entry.path)}
            className="side-row text-ink-2"
            title={entry.path}
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
              <IconFolder size={15} />
            </span>
            <span className="truncate text-[12.5px]">{entry.name}</span>
            <IconChevronRight size={14} className="ml-auto shrink-0 text-faint" />
          </button>
        ))}
      </div>

      {shortcuts.length > 0 && (
        <div className="shrink-0 border-t border-line px-4 py-2">
          <p className="mb-1 text-[10px] text-faint">{t("已授权目录", "Authorized directories")}</p>
          <div className="-mr-4 thin-scroll flex max-h-24 flex-wrap gap-1.5 overflow-y-auto pr-4">
            {shortcuts.map((item) => (
              <button
                key={item.path}
                type="button"
                onClick={() => void load(item.path)}
                className={`max-w-[12rem] truncate rounded-full border px-2 py-0.5 text-[10px] ${
                  item.path === currentWorkspace ? "border-brand/40 bg-brand-soft text-brand" : "border-line text-muted hover:bg-panel-strong"
                }`}
                title={item.path}
                aria-label={t(`进入 ${item.path}`, `Open ${item.path}`)}
              >
                {item.name}
              </button>
            ))}
          </div>
        </div>
      )}
    </Dialog>
  );
}
