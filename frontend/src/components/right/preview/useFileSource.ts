// 右侧栏文件预览的「读一份文件 + 盯着磁盘」这一段。
//
// 两个调用方（`FilesPanel` 的树内预览、`FileTabPanel` 的独立文件标签）原先各自写
// 一遍「按路径读、迟到的响应作废」。现在多了两件事——磁盘变了自动重读、以及
// 「正在编辑时不许被覆盖」——再各写一遍必然有一边漏。收敛在这里。
//
// 自动重读的判据是**后端给的毫秒 mtime**，不是体积：只改一个字符、体积不变的文件
// 用体积看不出来；秒级 mtime 又会在同一秒内连存两次时看不出变化。
import { useCallback, useEffect, useRef, useState } from "react";
import { useSidebarStore } from "../../../store/useSidebarStore";
import type { FsFile } from "../../../transport/types";

/** 磁盘轮询间隔。编辑器保存、claude 写文件都在秒级，再快只是白耗 NAS 的 IO。 */
const POLL_MS = 3000;

interface Options {
  /** 工作区绝对路径：与面板的 cwd prop 同一个值（不读 store 的当前目录）。 */
  cwd: string;
  path: string;
  /** 这一栏此刻是否看得见：不可见时不读、也不轮询。 */
  active: boolean;
  /**
   * 外部强制重读的序号（`FilesPanel` 的「再打开同一个文件」用它）。
   * 值变化即重读一次；与路径无关，所以同一个路径点第二次也能刷到最新。
   */
  reloadSeq?: number;
  /**
   * 暂停自动覆盖：正在编辑、或草稿与磁盘不一致时为真。
   * 暂停期间只**标记**磁盘变了（`stale`），由用户决定重读还是保留草稿。
   */
  paused: boolean;
  /** 读的是工作区外的文件（思维链里的 /tmp 产物）：没有 mtime、不轮询。 */
  host?: boolean;
}

export interface FileSource {
  file: FsFile | null;
  loading: boolean;
  error: string;
  /** 磁盘上的内容已经变了，但因为 `paused` 没有自动覆盖。 */
  stale: boolean;
  /** 手动重读（顶栏刷新键、冲突提示里的「重新加载」）。 */
  reload: () => void;
  clearStale: () => void;
  /** 保存成功后把内存里的内容与 mtime 更新成刚写回的那一版。 */
  commit: (next: FsFile) => void;
}

export function useFileSource({ cwd, path, active, reloadSeq = 0, paused, host = false }: Options): FileSource {
  const readFile = useSidebarStore((s) => s.readFile);
  const statFile = useSidebarStore((s) => s.statFile);
  const [file, setFile] = useState<FsFile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [tick, setTick] = useState(0);
  /** 迟到的响应不许盖掉新请求（切路径、切工作区、连点刷新都会改变目标）。 */
  const requestSeq = useRef(0);
  /** 最近一次读到的 mtime：轮询比它用，effect 里重读后会同步。 */
  const knownMtime = useRef(0);

  const reload = useCallback(() => setTick((n) => n + 1), []);
  const clearStale = useCallback(() => setStale(false), []);

  // 轮询基准在**读到内容的那一刻**就写进 ref，不靠 effect 追：effect 要等下一轮
  // render 才跑，而 visibilitychange / focus 的「立刻查一次」可能就挤在这中间，
  // 那时 ref 还是 0，这一次检查会被当成「无从比较」直接跳过。
  useEffect(() => {
    if (file?.mtime) knownMtime.current = file.mtime;
  }, [file]);

  useEffect(() => {
    if (!cwd || !path || !active) return;
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setLoading(true);
    setError("");
    void (async () => {
      try {
        const next = await readFile(path, { cwd, host });
        if (requestSeq.current !== seq) return;
        if (next.mtime) knownMtime.current = next.mtime;
        setFile(next);
        setStale(false);
      } catch (reason) {
        if (requestSeq.current !== seq) return;
        setFile(null);
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (requestSeq.current === seq) setLoading(false);
      }
    })();
    return () => {
      // 卸载 / 换路径：让在途响应作废，别把上一个文件的内容写到新标签里。
      requestSeq.current += 1;
    };
  }, [cwd, path, active, reloadSeq, tick, readFile, host]);

  // 盯着磁盘：可见时才轮询（手机锁屏、切到别的 App 时不该让 NAS 一直转）。
  // 恢复可见的那一刻立刻查一次，不必等下一个 3 秒。
  // 工作区外的文件不轮询：`/api/fs/stat` 只认工作区内相对路径。
  useEffect(() => {
    if (!cwd || !path || !active || host) return;
    let stopped = false;
    const check = async () => {
      if (stopped || document.hidden) return;
      try {
        const st = await statFile(path, { cwd });
        if (stopped) return;
        const seen = knownMtime.current;
        // 老字段是秒，新字段是毫秒；统一到毫秒再比（旧后端只给 `mtime`）。
        const now = st.mtime_ms ?? (st.mtime ? st.mtime * 1000 : 0);
        // 还没读到内容 / 后端没给 mtime：无从比较，不做判断（不猜「变了」）。
        if (!seen || !now) return;
        if (now === seen) return;
        knownMtime.current = now;
        if (paused) setStale(true);
        else setTick((n) => n + 1);
      } catch {
        // 文件被删 / 暂时读不到：不弹错，也不反复重试。下一次轮询自然会再试。
      }
    };
    const timer = window.setInterval(() => void check(), POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [cwd, path, active, paused, statFile, host]);

  // 解除暂停（退出编辑）后，把暂停期间攒下的「磁盘已变」补读一次。
  //
  // 必须单独一条：轮询在 `paused` 时只置 `stale`，同时把 `knownMtime` 推到了新值
  // ——下次轮询看到「相等」就不再动作。不补这一下，退出编辑后那条黄色提示会一直
  // 挂着，而用户以为「自动刷新坏了」（实测踩到）。
  useEffect(() => {
    if (!paused && stale) {
      setStale(false);
      setTick((n) => n + 1);
    }
  }, [paused, stale]);

  const commit = useCallback((next: FsFile) => {
    knownMtime.current = next.mtime ?? 0;
    setFile(next);
    setStale(false);
  }, []);

  return { file, loading, error, stale, reload, clearStale, commit };
}
