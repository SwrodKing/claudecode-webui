// 工具卡片里的「文件路径」：显示与打开两条口径。
//
// 对齐 DSH 的 `relativizeToCwd`（`@deepseek-ai/dsh-client-ui-tool` 的
// `toolRowModel`）：模型给的是**绝对路径**（Read/Edit/Write 的 `file_path`），
// 而一行里塞 `backend/internal/gateway/files_api.go` 就够了
// ——去掉工作区前缀之后剩下的那一段才是用户要看的。工作区外的路径**原样显示**：
// 那时前缀不是噪音，它是「这个文件不在这里」的唯一提示（`~` 之外的 `/etc/...`）。
//
// 与 DSH 的差别只有一条：它的 `openFile` 交给宿主解析，我们交给右侧栏的文件面板，
// 所以这里还负责判断「能不能在右栏打开」——只有工作区内的路径能（`/api/fs/file`
// 的围栏只认工作区内），工作区外的图片按字节就地弹窗（`/api/fs/host-file`）、
// 其余类型走宿主文件管理器（`lib/fnos`）。

/** 去掉末尾斜杠；空串原样返回。 */
function trimRoot(dir: string): string {
  return dir.replace(/\/+$/, "");
}

/**
 * 把工作区内的绝对路径折成相对路径（显示用）。
 *
 * 只做**纯字符串**判断，不解析 `..` / 符号链接：这个函数只决定标题行写什么，
 * 真正打开时后端还会按真实路径再围一次栏。因此这里认不出的写法退回原样显示，
 * 而不是猜一个可能对不上的相对路径。
 *
 * @param path - 工具入参里的路径（模型通常给绝对路径，也可能已经给了相对路径）。
 * @param cwd - 会话工作区根目录的绝对路径；空串表示不知道，原样返回。
 */
export function relativeToWorkspace(path: string, cwd: string): string {
  const raw = path.trim();
  if (!raw || !cwd) return raw;
  const root = trimRoot(cwd.trim());
  if (!root) return raw;
  // 相对路径（含 `./x`、`../x`）保持原样：它已经是「相对某个基准」的写法，
  // 再折一次只会把 `../x` 折成一个假的工作区路径。
  if (!raw.startsWith("/")) return raw;
  if (raw === root) return ".";
  if (!raw.startsWith(`${root}/`)) return raw;
  return raw.slice(root.length + 1);
}

/** 路径是否落在工作区内（**真实打开**前的判定，比显示严格一点点）。 */
export function withinWorkspace(path: string, cwd: string): boolean {
  const raw = path.trim();
  if (!raw || !cwd) return false;
  const root = trimRoot(cwd.trim());
  if (!root) return false;
  if (!raw.startsWith("/")) return true; // 相对路径按 cwd 解析，天然在工作区内
  if (raw === root) return true;
  return raw.startsWith(`${root}/`);
}

/**
 * 绝对路径归一：相对写法按 cwd 拼成绝对路径，并把 `.` / `..` 消掉。
 *
 * `../../logs/app.log` 这类**已经越出工作区**的相对写法必须消掉 `..` 之后才交给宿主，
 * 否则路径里会带着一段无意义的 `../../`（宿主那边照样能解析，但界面上、
 * 日志里都是一串看不懂的东西）。
 *
 * @returns 绝对路径；输入不是绝对路径又没有 cwd 时返回空串。
 */
export function absolutePath(path: string, cwd: string): string {
  const raw = path.trim();
  if (!raw) return "";
  const base = trimRoot(cwd.trim());
  const joined = raw.startsWith("/") ? raw : base ? `${base}/${raw}` : "";
  if (!joined) return "";
  const out: string[] = [];
  for (const seg of joined.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return `/${out.join("/")}`;
}

/**
 * 「在右侧栏打开这个文件」的目标写法（工作区内 → 相对路径；工作区外 → 绝对路径 + host）。
 *
 * 文件打开入口的**唯一**路径判定：工具卡片（`useFileOpener`）、交付卡、改动卡的
 * 回退与右侧栏 `ReviewPanel` 的「打开当前文件」按钮都走它——各处各写一份迟早会出现
 * 「同一份文件在工具卡片里点得开、在交付卡里点了没反应」。
 */
export interface OpenTarget {
  /** 交给 `/api/fs/file` 的相对路径，或交给 `/api/fs/host-*` 的绝对路径。 */
  path: string;
  /** 工作区外的绝对路径为 true（走 host 那一组接口）。 */
  host?: boolean;
}

export function openTargetOf(path: string, cwd: string): OpenTarget | null {
  const raw = path.trim();
  if (!raw) return null;
  if (withinWorkspace(raw, cwd)) {
    const rel = relativeToWorkspace(raw, cwd);
    if (rel === "" || rel === "." || rel.startsWith("/")) return null;
    return { path: rel };
  }
  const abs = absolutePath(raw, cwd);
  if (!abs) return null;
  return { path: abs, host: true };
}

/** 文件名（含扩展名）；没有斜杠时原样返回。 */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * 工具入参里的文件路径。
 *
 * 三种键都要认：`file_path`（Read / Edit / Write 的常规写法）、`path`（部分工具与
 * MCP 的写法）、`notebook_path`（NotebookRead / NotebookEdit）。只认第一个的话，
 * 笔记本类工具会显示成一行没有路径的「读取笔记本」。
 *
 * 放在 `lib/` 而不是某张卡片的组件文件里：工具卡片（`ToolFileRow`）与本轮改动汇总
 * （`lib/turnChanges`）都要用它，后者是纯函数、不能反过来 import 组件。
 */
export function toolPathOf(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const obj = input as Record<string, unknown>;
  for (const key of ["file_path", "path", "notebook_path"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}
