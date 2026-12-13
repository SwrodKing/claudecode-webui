// Office（`mcp__ccweb-office__*`）与自动化任务（`mcp__ccweb__schedule_*`）的卡片。
//
// **为什么合并成一张**：这八个工具的结果都是「后端写给模型的一段说明 + 一个路径」，
// 过程里读者要的只有两件事——「动的是哪个文件 / 哪条任务」和「成了没有」。
// 各自写一份只会让八张卡慢慢长歪，而它们的正文结构完全一样（见 `McpBody`）。
//
// 三条口径：
//   1. **路径能点**（`ToolFileRow`）：`office_render` / `office_convert` /
//      `office_recalculate` 的入参就是磁盘上的文件，与 `Read` / `Write` 同一条需求；
//   2. **渲染出来的图放正文**（`ToolImages`）：`office_render` 的产物就是那几张图，
//      兜底卡片只显示一句「已渲染 3 张图」，图在下面单独一块，读起来像两件事；
//   3. **失败时说出是哪一步**：`office_env` 的结论（生成 / 查看 / 转格式各能不能）
//      折进标题，不必展开才知道「这台机器到底能不能干」。
import type { ToolItem } from "../../lib/model";
import { useT } from "../../lib/i18n";
import { toolLabel } from "../../lib/tools";
import {
  OFFICE_TOOLS,
  SCHEDULE_TOOLS,
  describeScheduleRule,
  officeEnvVerdictOf,
  officeFormatOf,
  officeKindOf,
  officeOptionsOf,
  officeOutputOf,
  officePathOf,
  officeRenderedCount,
  officeUnknownOf,
  parseScheduleList,
  scheduleActionOf,
  scheduleCountOf,
  scheduleIdOf,
  scheduleNameOf,
  scheduleOptionsOf,
  schedulePromptOf,
  scheduleRuleOf,
  scheduleUnknownOf,
} from "../../lib/officeTools";
import { IconClock, IconFile, IconWrench } from "../common/Icons";
import { ToolFileRow } from "./ToolFileRow";
import { ToolImages } from "./ToolImages";
import { PANEL_BOX, ToolOptionRow, ToolResultBlock, ToolSourceBlock, ToolUnknownBlock } from "./McpBody";
import { ToolShell, type ToolStatus } from "./ToolShell";

/**
 * 标题行上那个文件。
 *
 * `office_create` 的产物就是 `path`；`office_render` / `office_convert` /
 * `office_recalculate` 的**输入**是 `path`（渲染的产物是图片、转换的产物是后端临时文件）。
 * 两者都摆这一个路径：过程里要回答的是「这一步动的是哪个文件」。
 * `office_recalculate` 还会把输出临时文件写进结果，有就一起给（那是模型接下来要 cp 的）。
 */
function OfficePath({ item }: { item: ToolItem }) {
  const path = officePathOf(item);
  if (path !== "") return <ToolFileRow path={path} settled={item.doneAt !== undefined} />;
  return null;
}

/**
 * 标题：`生成 Office 文档 docx` / `转换文档格式 → pdf` / `渲染文档预览 · 2 张`。
 *
 * **摘要故意留空**：这五个工具的入参里能摆到步骤行上的只有路径（走 `filePath` 的
 * `ToolFileRow`：相对路径 + 体积 + 点开），而产物类型 / 目标格式 / 渲染张数已经在标题
 * 里——再写一份摘要就是同一件事说两遍。`ToolShell` 那边节点副标题与字符串摘要互斥，
 * 硬塞一个字符串摘要反而什么都不显示（那是死代码）。
 */
export function officeTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  const base = toolLabel(item.name, t);
  if (item.name === OFFICE_TOOLS.create) {
    const kind = officeKindOf(item);
    return kind !== "" ? `${base} ${kind}` : base;
  }
  if (item.name === OFFICE_TOOLS.convert) {
    const format = officeFormatOf(item);
    return format !== "" ? `${base} → ${format}` : base;
  }
  if (item.name === OFFICE_TOOLS.render) {
    const n = officeRenderedCount(item);
    return n > 0 ? t(`${base} · ${n} 张`, `${base} · ${n} pages`) : base;
  }
  return base;
}



/** `office_env` 的结论折成状态胶囊：这台机器到底能干什么，一眼看到，不必展开。 */
export function officeStatus(item: ToolItem, t: (zh: string, en?: string) => string): ToolStatus {
  if (item.result === undefined) {
    return { label: t("检查中…", "Checking…"), className: "bg-brand-soft text-brand", tone: "run" };
  }
  if (item.isError) {
    return { label: t("失败", "Failed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
  }
  if (item.name !== OFFICE_TOOLS.env) {
    return { label: t("完成", "Done"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
  switch (officeEnvVerdictOf(item)) {
    case "ready":
      return { label: t("全部可用", "All available"), className: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300", tone: "ok" };
    case "create-only":
      return { label: t("只能生成", "Create only"), className: "bg-amber-50 text-warn dark:bg-amber-950/30", tone: "warn" };
    case "view-only":
      return { label: t("只能看 / 转", "View & convert only"), className: "bg-amber-50 text-warn dark:bg-amber-950/30", tone: "warn" };
    case "none":
      return { label: t("都没有装", "Not installed"), className: "bg-rose-50 text-danger dark:bg-rose-950/30", tone: "fail" };
    default:
      return { label: t("已检查", "Checked"), className: "bg-panel-strong text-muted", tone: "ok" };
  }
}

/** Office 正文：参数行 → 结果（含渲染出来的图）→ 其它参数。 */
export function OfficeBody({ item }: { item: ToolItem }) {
  const t = useT();
  const output = item.name === OFFICE_TOOLS.recalculate ? officeOutputOf(item) : "";
  return (
    <div className="space-y-2 px-3 py-2.5">
      <ToolOptionRow options={officeOptionsOf(item)} />
      <ToolResultBlock item={item} text={item.result ?? ""} />
      {/* 渲染的产物就是那几张图：摆在结果下面，与「已渲染 N 张图」紧挨着。 */}
      {item.images && item.images.length > 0 && (
        <div className={`${PANEL_BOX} px-3 py-2`}>
          <ToolImages item={item} />
        </div>
      )}
      {/* 重算的输出是后端临时文件：模型下一步要 `cp` 它，这里给成可点的一份。 */}
      {output !== "" && (
        <div className={`${PANEL_BOX} flex min-w-0 items-center gap-2 px-3 py-2`}>
          <span className="shrink-0 chat-caption text-faint">{t("输出", "Output")}</span>
          <ToolFileRow path={output} settled={item.doneAt !== undefined} />
        </div>
      )}
      <ToolUnknownBlock json={officeUnknownOf(item)} />
    </div>
  );
}

export function OfficeCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconWrench size={14} />}
      title={officeTitle(item, t)}
      subtitle={<OfficePath item={item} />}
      status={officeStatus(item, t)}
      titleHint={item.name}
    >
      <OfficeBody item={item} />
    </ToolShell>
  );
}

export function OfficeEnvCard({ item }: { item: ToolItem }) {
  const t = useT();
  return (
    <ToolShell
      item={item}
      icon={<IconFile size={14} />}
      title={officeTitle(item, t)}
      status={officeStatus(item, t)}
      titleHint={item.name}
    >
      <div className="space-y-2 px-3 py-2.5">
        <ToolResultBlock item={item} text={item.result ?? ""} foldOver={99} />
      </div>
    </ToolShell>
  );
}

/* ------------------------------------------------------------- 自动化任务 */

/** 标题：任务名（`新建自动化任务 每日巡检`），没有名字时回动作名。 */
export function scheduleTitle(item: ToolItem, t: (zh: string, en?: string) => string): string {
  const base = toolLabel(item.name, t);
  if (item.name === SCHEDULE_TOOLS.list) {
    const n = scheduleCountOf(item);
    return n > 0 ? t(`自动化任务 · ${n} 条`, `Automations · ${n}`) : base;
  }
  if (item.name === SCHEDULE_TOOLS.edit) {
    const action = scheduleActionOf(item);
    const verb =
      action === "pause" ? t("暂停", "Pause") : action === "resume" ? t("恢复", "Resume") : action === "delete" ? t("删除", "Delete") : t("修改", "Edit");
    return `${verb} ${base}`;
  }
  const name = scheduleNameOf(item);
  return name !== "" ? `${base} ${name}` : base;
}

/**
 * 步骤行摘要：规则的一句话（`每天 09:00`）。
 *
 * 定时任务这一步唯一要看的就是「什么时候跑」，名字已经在标题里了。
 */
export function scheduleSummary(item: ToolItem): string {
  return describeScheduleRule(scheduleRuleOf(item));
}

/** 正文：指令原文 + 参数行 + 结果（清单类单独渲染）。 */
export function ScheduleBody({ item }: { item: ToolItem }) {
  const t = useT();
  const prompt = schedulePromptOf(item);
  const rows = item.name === SCHEDULE_TOOLS.list ? parseScheduleList(item.result) : [];
  const id = scheduleIdOf(item);

  return (
    <div className="space-y-2 px-3 py-2.5">
      {id !== "" && (
        <div className="font-mono chat-caption text-faint">
          id=<span className="text-muted">{id}</span>
        </div>
      )}
      {/* 指令原文：定时任务的「内容」就是这句 prompt，展开就该看到它。 */}
      {prompt !== "" && <ToolSourceBlock label={t("到点发给模型", "Prompt sent on schedule")} code={prompt} />}
      <ToolOptionRow options={scheduleOptionsOf(item)} />
      {rows.length > 0 ? (
        <ul className="space-y-1.5">
          {rows.map((row) => (
            <li key={row.id} className={`${PANEL_BOX} px-3 py-2`}>
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 truncate chat-reading font-medium text-ink">{row.name}</span>
                <span className="ml-auto shrink-0 chat-caption text-faint">{row.status}</span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 chat-caption text-faint">
                <span>{row.rule}</span>
                {row.next !== "" && <span>{t(`下次 ${row.next}`, `Next ${row.next}`)}</span>}
                {row.rest.map((r) => (
                  <span key={r}>{r}</span>
                ))}
              </div>
              <div className="font-mono chat-caption text-faint">id {row.id}</div>
            </li>
          ))}
        </ul>
      ) : (
        <ToolResultBlock item={item} text={item.result ?? ""} />
      )}
      <ToolUnknownBlock json={scheduleUnknownOf(item)} />
    </div>
  );
}

export function ScheduleCard({ item }: { item: ToolItem }) {
  const t = useT();
  const rule = describeScheduleRule(scheduleRuleOf(item));
  // 规则为空时不给副标题（否则 `ToolShell` 会以为右边有东西、把标题挤窄）。
  return (
    <ToolShell
      item={item}
      icon={<IconClock size={14} />}
      title={scheduleTitle(item, t)}
      subtitle={rule !== "" ? rule : undefined}
      titleHint={item.name}
    >
      <ScheduleBody item={item} />
    </ToolShell>
  );
}

export const ScheduleListCard = ScheduleCard;
