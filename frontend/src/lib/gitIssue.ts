// Git 面板的错误文案：把后端分类过的 git 故障翻成人话。
//
// 后端 `gitctl.ClassifyError` 只负责「认得出是哪一类」，文案在这里——界面语言在
// 前端，而 gitctl 是纯 Go 层，不该管中英文。
//
// **认不出的错误照旧显示原文**：`fatal: …` 至少是可搜索的线索，糊成一句「操作失败」
// 等于把真正的原因吞掉。分类只是为了把最常见的几条说清楚，不是错误显示的替代品。
import { tr, type Locale } from "./i18n";

/** 与后端 `gitctl.RepoIssue.Kind` 一一对应。 */
export type GitIssueKind = "dubious" | "not_repo" | "index_lock";

export interface GitIssue {
  kind: GitIssueKind | string;
  path?: string;
  detail?: string;
}

/**
 * 从 `ApiError.body` 里取 `issue`。
 *
 * 拿不到（老后端、非 git 的失败、响应体不是 JSON）时返回 null，调用方落到原文。
 * 这里刻意不抛：错误展示本身不该再产生一个错误。
 */
export function gitIssueOf(body: unknown): GitIssue | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as Record<string, unknown>).issue;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== "string" || !obj.kind) return null;
  return {
    kind: obj.kind,
    path: typeof obj.path === "string" ? obj.path : undefined,
    detail: typeof obj.detail === "string" ? obj.detail : undefined,
  };
}

/** 一条错误的一句话说明（不含原文）；认不出时返回 null。 */
export function gitIssueText(issue: GitIssue, locale: Locale = "zh"): string | null {
  switch (issue.kind) {
    case "dubious":
      // 飞牛上应用以独立用户跑、工作区目录属于飞牛用户，这条最常见，而且**可操作**：
      // 一句话说清「为什么」+「怎么办」，不把用户丢进 git 的英文里找答案。
      return tr(
        locale,
        "这个仓库属于另一个系统用户，Git 出于安全拒绝操作。在终端里执行下面这条命令把它加入可信目录即可。",
        "This repository belongs to another system user, so Git refuses to operate on it. Run the command below in a terminal to trust it.",
      );
    case "not_repo":
      return tr(locale, "这个目录不在 Git 仓库里。", "This directory is not inside a Git repository.");
    case "index_lock":
      return tr(
        locale,
        "仓库里有一份上次中断留下的锁文件（index.lock），先删掉它再试。",
        "The repository has a leftover lock file (index.lock) from an interrupted run; remove it and retry.",
      );
    default:
      return null;
  }
}

/**
 * 用户要执行的那条命令（只有 dubious 有）。
 *
 * 路径来自后端的 `RepositoryIssue.Path`；摘不出时给一条 `*` 通配——比指错一个目录好，
 * 而且 git 的 `safe.directory` 本来就支持它。
 */
export function gitIssueCommand(issue: GitIssue): string | null {
  if (issue.kind !== "dubious") return null;
  const path = issue.path?.trim() || "*";
  return `git config --global --add safe.directory ${quoteShell(path)}`;
}

/**
 * 需要 shell 引号时加上。
 *
 * 路径里带空格时不加引号的话，用户复制去执行会得到 `argument 2` 被拆成两段的报错，
 * 而错误信息完全指不到这里。单引号内不能再有单引号，所以按 `'\''` 拼接。
 */
function quoteShell(value: string): string {
  if (/^[A-Za-z0-9_./@%+:=-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
