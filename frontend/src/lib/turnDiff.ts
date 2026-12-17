// 轮末改动卡逐文件对比（轮初 ↔ 轮末）的线上类型与校验。
//
// 与后端 `gateway/turn_diff.go` 的响应同构，也参照 DSH 的
// `WorkspaceFileDiff`：`text` 带统一 diff 的 hunk 列表（每行已带 `+` / `-` / 空格
// 前缀），`binary` / `oversized` / `unavailable` 只报种类、没有可读文本。
// 边界上做一次结构校验：认不出的响应折成 `unavailable`，不要往渲染层丢半截数据。

/** unified diff 的一个 hunk（3 行上下文）。 */
export interface TurnDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** 每行以 `+`（新增）/ `-`（删除）/ 空格（上下文）开头。 */
  lines: string[];
}

/** 一个列出文件的轮初 ↔ 轮末对比结果。 */
export type TurnDiff =
  | {
      kind: "text";
      path: string;
      display: string;
      /** 轮初是否存在这个文件。 */
      before: boolean;
      /** 轮末是否存在这个文件。 */
      after: boolean;
      hunks: TurnDiffHunk[];
      /** 差分超过步数上限、退化成整份替换。 */
      coarse: boolean;
    }
  | {
      kind: "binary" | "oversized" | "unavailable";
      path?: string;
      display?: string;
    };

/**
 * 后端 `GET /api/session/turn-diff?id=…&path=…` 的地址。
 *
 * 按**路径**而不是列表下标定位：前端列表经过 `mergeTurnChanges`（并入仓库外的工具
 * 推导文件）与 `omitGoneFiles`（剔除 404 的已删文件）后，下标与后端结果列表会漂移，
 * 按下标会打开错文件的 diff。
 */
export function turnDiffUrl(sessionId: string, path: string): string {
  const query = new URLSearchParams({ id: sessionId, path });
  return `/api/session/turn-diff?${query.toString()}`;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 校验并归一化后端响应。
 *
 * @param raw - 解析后的 JSON。
 * @returns 合法的对比结果；认不出返回 null（调用方按 unavailable 展示）。
 */
export function parseTurnDiff(raw: unknown): TurnDiff | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (v.kind === "binary" || v.kind === "oversized" || v.kind === "unavailable") {
    return {
      kind: v.kind,
      ...(typeof v.path === "string" && v.path !== "" ? { path: v.path } : {}),
      ...(typeof v.display === "string" && v.display !== "" ? { display: v.display } : {}),
    };
  }
  if (v.kind !== "text") return null;
  if (typeof v.path !== "string" || typeof v.display !== "string") return null;
  if (typeof v.before !== "boolean" || typeof v.after !== "boolean" || typeof v.coarse !== "boolean") return null;
  if (!Array.isArray(v.hunks)) return null;
  const hunks: TurnDiffHunk[] = [];
  for (const item of v.hunks) {
    if (!item || typeof item !== "object") return null;
    const h = item as Record<string, unknown>;
    if (!isNonNegInt(h.oldStart) || !isNonNegInt(h.oldLines) || !isNonNegInt(h.newStart) || !isNonNegInt(h.newLines)) {
      return null;
    }
    if (!Array.isArray(h.lines) || !h.lines.every((line) => typeof line === "string" && /^[+ -]/.test(line))) {
      return null;
    }
    hunks.push({
      oldStart: h.oldStart,
      oldLines: h.oldLines,
      newStart: h.newStart,
      newLines: h.newLines,
      lines: h.lines as string[],
    });
  }
  return {
    kind: "text",
    path: v.path,
    display: v.display,
    before: v.before,
    after: v.after,
    hunks,
    coarse: v.coarse,
  };
}
