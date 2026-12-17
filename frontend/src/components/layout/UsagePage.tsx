// 「用量」页（侧栏功能区的一整页视图）：区间选择 + 总量卡片 + 按模型明细 + 每日柱状图。
//
// # 数据从哪来
//
// 全部来自后端 `GET /api/usage`，它读的是 `internal/usagestat` 的账本（定时扫
// claude 转录累计出来的）。**这一页不做任何本地累计**：口径（输入侧含缓存、
// 按 message.id 去重）已经在后端实现过一遍，前端再算一份必然漂移。
//
// # 时间区间
//
// 预设区间是**自然日**（见 lib/usageRange 的 RANGE_DAYS），起止时刻在这里算成绝对
// 毫秒再发给后端——后端不知道浏览器在哪个时区，也不该猜。自定义区间同样是本地
// 墙上时间。
import { useCallback, useEffect, useMemo, useState } from "react";
import { useT } from "../../lib/i18n";
import { formatCacheHit } from "../../lib/usage";
import {
  RANGE_LABELS,
  formatScale,
  formatTokens,
  groupHoursByLocalDay,
  parseLocalInput,
  rangeWindow,
  toLocalInput,
  usageCacheHit,
  type RangeWindow,
  type UsageRange,
} from "../../lib/usageRange";
import { inputOf, totalOf, useUsageStore, type ToolUsageGroup, type UsageTotals } from "../../store/useUsageStore";
import { PageShell } from "./FeaturePage";
import { Button } from "../common/Button";
import { DateTimeInput } from "../common/DateTimeInput";
import { IconRefresh } from "../common/Icons";

interface Props {
  /** 回到对话（整页视图没有遮罩，关闭就是回对话区）。 */
  onClose: () => void;
  /** 移动端抽屉入口：整页视图会把对话区的页头一起盖掉。 */
  onOpenSidebar?: () => void;
}

/**
 * 一张大数字卡片。
 *
 * `hint` 是卡片底下那行小字：数字本身不说口径（「35K」是输入加输出？含不含缓存？），
 * 而那正是最容易看错的地方，所以每张卡都必须带。
 */
function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "muted";
}) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-panel/40 p-3.5">
      <div className="text-[11.5px] text-muted">{label}</div>
      <div
        className={`mt-1.5 truncate text-[26px] font-semibold leading-tight tabular-nums ${
          tone === "muted" ? "text-muted" : "text-ink"
        }`}
      >
        {value}
      </div>
      {hint && <div className="mt-1.5 text-[11px] leading-relaxed text-faint">{hint}</div>}
    </div>
  );
}

/**
 * 一日的「上下对开」柱：**中间一条水平时间轴，轴上方是输入、下方是输出**。
 *
 * # 为什么不是堆叠柱
 *
 * 输入侧含缓存读取，实测一天的输入是 4.4B 而输出只有 19.5M——**225 : 1**。
 * 堆叠时输出那一段占整柱 0.44%，不到 2px，在界面上等于不存在
 * （用户原话「柱子根本看不出输出量」）。同一根线性轴画不下差两个数量级的两件事。
 *
 * # 为什么是上下对开
 *
 * 上下各占一半画布、各自按自己那一侧的最大值归一：输入向上长、输出向下长，
 * 两半互不争夺像素，输出自然看得见。相比「并排两根柱」，读同一天时视线不用
 * 左右跳，而且「零轴」是那同一条横线——时间仍然是一根轴，不会因为分成两列
 * 而看起来像两份独立的图。
 *
 * 代价是**上下不能比高度**（比例尺不同），所以两侧的刻度值写在图例里，
 * 副标题也明说是各自归一。
 */
function MirrorBars({
  input,
  output,
  maxIn,
  maxOut,
  onEnter,
  onLeave,
}: {
  input: number;
  output: number;
  maxIn: number;
  maxOut: number;
  /** 指针进入**柱体本身**时回调（空白处不触发，见下面 `pointer-events` 的注释）。 */
  onEnter: () => void;
  onLeave: () => void;
}) {
  // 2px 的下限：一天只要有过一点量就留一条可见的线，否则「有但极小」与「没有」
  // 在界面上分不出来（而这正是输出那一侧最常见的形态）。
  const pct = (v: number, max: number) => (max > 0 && v > 0 ? Math.max(2, (v / max) * 100) : 0);
  // **监听器只挂在画出来的柱体上**，不挂在整列：一列是满高的（上下两半 + 中轴），
  // 挂在列上时鼠标落在柱子**上方那一大片空白**也会弹说明——图里最常用的动作就是
  // 把鼠标从图表上划过，那样几乎每个位置都在「柱子上」，提示等于常驻。
  // 用 `pointer-events` 分层：容器 `none`、柱体 `auto`，于是空白处直接穿透。
  const hoverProps = { onPointerEnter: onEnter, onPointerLeave: onLeave };
  return (
    <div className="pointer-events-none flex h-full w-full flex-col">
      {/* 上半：输入，从下方（中轴）往上长。 */}
      <div className="flex min-h-0 flex-1 items-end">
        <div
          {...hoverProps}
          className="pointer-events-auto w-full rounded-t-[2px] bg-brand"
          style={{ height: `${pct(input, maxIn)}%` }}
        />
      </div>
      {/* 中轴：全宽一条细线，就是这一天的零点。 */}
      <div className="my-[1px] h-px w-full shrink-0 bg-line-strong" />
      {/* 下半：输出，从中轴往下长。 */}
      <div className="flex min-h-0 flex-1 items-start">
        <div
          {...hoverProps}
          className="pointer-events-auto w-full rounded-b-[2px] bg-brand/35"
          style={{ height: `${pct(output, maxOut)}%` }}
        />
      </div>
    </div>
  );
}

/**
 * 把「最大值」抬到一个好看的刻度顶点。
 *
 * # 为什么档位要细
 *
 * 顶点抬得太高，柱子就永远够不到顶：803.6M 按四档（1/2/2.5/5）会抬到 **1B**，
 * 于是最高的那根柱只画到 80%，上面空出五分之一——读者会以为「还有更高的数据没
 * 显示出来」或者「柱子被截断了」。这里用 1 / 1.2 / 1.5 / 2 / 2.5 / 3 / 4 / 5 / 6 / 8
 * 十档，803.6M → 1B 仍是 1B（那本来就该是 1B 的刻度），但 620M → 800M、
 * 4.37M → 5M 这类会收紧到 10~20% 以内。
 *
 * 不用「精确到最大值」（`v` 本身）：那会让刻度出现 `803.6M` 这种没法估读的数，
 * 而且中间那一格变成 `401.8M`，读者心算不出来。
 */
export function niceCeil(v: number): number {
  if (!(v > 0)) return 0;
  const exp = Math.floor(Math.log10(v));
  const base = Math.pow(10, exp);
  const frac = v / base;
  // 按「向上取整」找档：**恰好落在档位上时不再抬高**（1.2M 就该是 1.2M），
  // 但浮点误差不能把 803,615,968 / 1e8 = 8.036… 这种算成「已在 8 档上」——
  // 那样得到 800M < 真实值，柱子会溢出顶点。
  //
  // 判据是相对容差 `1e-9`：只吸收除法的末位误差，不会把真的超出 8 档的值
  // （多出 0.036）当成命中。命中之后 `step * base` 一定 >= v。
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const step = steps.find((s) => frac <= s * (1 + 1e-9)) ?? 10;
  return step * base;
}

/**
 * 纵轴：**左侧一列刻度，中间一条 0 线，上输入、下输出**。
 *
 * **不写那个 `0`**：它正好压在中轴线上，与上下两侧的刻度（`500M` / `2.5M`）挤成
 * 三行贴在一起，看起来像一串错位的数字；而「中轴是 0」这件事由**柱子从中轴往外长**
 * 本身就说清楚了——上下两半各自归一，那个 0 只对各自的半轴有意义，写出来反而
 * 暗示「上下是同一个刻度」（它们不是）。轴线本身画成一条实线，就是零点。
 *
 * 每半轴只标两个值（顶点与一半）：这一列宽 44px，再密就排不下 `803.6M` 这种。
 */
function AxisColumn({ topIn, topOut }: { topIn: number; topOut: number }) {
  // 刻度**按数值比例定位**，不能用 `justify-between`：那样「一半」那个标签会被
  // 推到半轴底部（贴着中轴），而它本该在 50% 高度处——读起来就是「500M 紧贴 0 线，
  // 柱子明明只到八成就封顶了」，整张图的量级感全错。
  //
  // 用绝对定位 + `top: 百分比`：`top-0` 是半轴顶端（最大值），`top-1/2` 是 50%。
  const label = (text: string, style: { top?: string; bottom?: string }) => (
    <span className="absolute right-1 -translate-y-1/2 leading-none" style={style}>
      {text}
    </span>
  );
  return (
    <div className="relative w-11 shrink-0 text-[10px] tabular-nums text-faint">
      {/* 上半：输入。顶端是最大值，50% 处是一半；中轴处不写字。
          顶端那个标签用 `top: 0` 且**不再 -translate-y-1/2**（改用 1.5px 的视觉
          微调）：整块纵轴比柱区高出「日期行」那一截时，居中对齐会让最大值标签
          浮在柱区上方，看起来像柱子被这条线从上面截断了。 */}
      <div className="absolute inset-x-0 top-0 h-1/2">
        <span className="absolute right-1 top-0 text-[10px] leading-none tabular-nums">
          {formatScale(topIn)}
        </span>
        {label(formatScale(topIn / 2), { top: "50%" })}
      </div>
      {/* 中轴：与柱区那条 0 线同高。 */}
      <div className="absolute inset-x-0 top-1/2 h-px bg-line-strong" />
      {/* 下半：输出。0 线的下一格就是一半，底端是最大值。 */}
      <div className="absolute inset-x-0 top-1/2 h-1/2">
        {label(formatScale(topOut / 2), { top: "50%" })}
        {label(formatScale(topOut), { top: "100%" })}
      </div>
    </div>
  );
}

/** 按模型的明细行：模型名 · 输入 · 输出 · 缓存命中 · 请求数。 */
function ModelRow({ model, usage, share }: { model: string; usage: UsageTotals; share: number }) {
  const t = useT();
  const hit = usageCacheHit(usage);
  return (
    <div className="flex items-center gap-3 border-b border-line px-3 py-2 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] text-ink">{model || t("未标注", "Unknown")}</div>
        <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-line/60">
          <div className="h-full rounded-full bg-brand/60" style={{ width: `${Math.min(100, share * 100)}%` }} />
        </div>
      </div>
      <div className="shrink-0 text-right text-[11.5px] tabular-nums text-ink-2">
        {formatTokens(inputOf(usage))}
        <span className="text-faint"> / </span>
        {formatTokens(usage.out)}
      </div>
      <div className="w-14 shrink-0 text-right text-[11.5px] tabular-nums text-faint">
        {hit === undefined ? "—" : formatCacheHit(hit)}
      </div>
      <div className="w-16 shrink-0 text-right text-[11.5px] tabular-nums text-faint">
        {formatTokens(usage.req)}
      </div>
    </div>
  );
}

/** 内置 MCP 工具的一行：工具名 · 来源 · 调用次数 ·（上游上报的）token。 */
function ToolUsageRow({ group }: { group: ToolUsageGroup }) {
  const t = useT();
  const tool =
    group.tool === "web_search"
      ? t("联网搜索", "Web search")
      : group.tool === "web_fetch"
        ? t("网页抓取", "Web fetch")
        : group.tool === "generate_image"
          ? t("生成图片", "Generate image")
          : group.tool === "edit_image"
            ? t("编辑图片", "Edit image")
            : group.tool;
  let source: string;
  switch (group.source) {
    case "deepseek":
      source =
        group.endpoint === "official"
          ? t("DeepSeek 官方", "DeepSeek official")
          : group.endpoint === "relay"
            ? t("DeepSeek 中转", "DeepSeek relay")
            : "DeepSeek";
      break;
    case "free":
      source = t("免费引擎", "Free engines");
      break;
    case "direct":
      source = t("直连抓取", "Direct fetch");
      break;
    case "provider":
      source = [group.provider, group.model].filter(Boolean).join(" · ") || t("提供商", "Provider");
      break;
    default:
      source = group.source || t("未知来源", "Unknown");
  }
  const inTok = group.input_tokens ?? 0;
  const outTok = group.output_tokens ?? 0;
  const totalTok = group.total_tokens ?? inTok + outTok;
  const isImage = group.tool === "generate_image" || group.tool === "edit_image";
  const tokenText =
    totalTok > 0
      ? `${formatTokens(totalTok)} token`
      : isImage
        ? t("未上报 token", "No token usage")
        : "—";
  return (
    <div className="flex items-center gap-3 border-b border-line px-3 py-2 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] text-ink">{tool}</div>
        <div className="mt-0.5 truncate text-[10.5px] text-faint">{source}</div>
      </div>
      <div className="shrink-0 text-right text-[11.5px] tabular-nums text-ink-2">
        {formatTokens(group.calls)} {t("次", "calls")}
        {group.images ? (
          <span className="text-faint">
            {" "}
            · {formatTokens(group.images)} {t("张", "images")}
          </span>
        ) : null}
      </div>
      <div className="w-24 shrink-0 text-right text-[11.5px] tabular-nums text-faint">{tokenText}</div>
    </div>
  );
}

export function UsagePage({ onClose, onOpenSidebar }: Props) {
  const t = useT();
  const data = useUsageStore((s) => s.data);
  const settings = useUsageStore((s) => s.settings);
  const loading = useUsageStore((s) => s.loading);
  const error = useUsageStore((s) => s.error);
  const load = useUsageStore((s) => s.load);
  const loadSettings = useUsageStore((s) => s.loadSettings);
  const setEnabled = useUsageStore((s) => s.setEnabled);
  const rescan = useUsageStore((s) => s.rescan);
  const waitForScan = useUsageStore((s) => s.waitForScan);

  const [range, setRange] = useState<UsageRange>("7d");
  /** 鼠标落在第几根柱子上（null = 没有）。悬浮说明读它。 */
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  // 自定义区间的两个输入（`datetime-local` 的本地墙上时间字符串）。
  const [customFrom, setCustomFrom] = useState(() => toLocalInput(rangeWindow("3d", Date.now()).from));
  const [customTo, setCustomTo] = useState(() => toLocalInput(Date.now()));

  /** 当前区间的绝对毫秒。自定义时读输入框；解析失败退回 7 天。 */
  const window: RangeWindow = useMemo(() => {
    if (range === "custom") {
      const from = parseLocalInput(customFrom);
      const to = parseLocalInput(customTo);
      if (from !== undefined && to !== undefined && to > from) return { from, to };
      return rangeWindow("7d", Date.now());
    }
    return rangeWindow(range, Date.now(), data?.earliest);
  }, [range, customFrom, customTo, data?.earliest]);

  // 每次区间变化（或首次进入）都重新查一次。`window` 是对象，用两个数当依赖，
  // 否则每次渲染都会换新引用、请求无限循环。
  const { from, to } = window;
  useEffect(() => {
    void load({ from, to, groupHour: true });
  }, [from, to, load]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const refresh = useCallback(() => {
    void load({ from, to, groupHour: true });
  }, [load, from, to]);

  /** 统计是否开启（顶栏开关、空态提示、刷新行为都读它）。 */
  const enabled = settings?.enabled ?? false;

  /**
   * 顶栏那一颗按钮：**先让后端扫一轮，等它跑完，再重查用量**。
   *
   * 它把原来分开的「立即统计」与「刷新」合成一个动作。理由：这两颗按钮的差别
   * 只有用户自己知道（「我改的是磁盘上的转录」还是「我看的只是这一页的数据」），
   * 而两条路径的**结局是同一次重查**——分开摆只会让人每次都点两遍，或者点了
   * 「刷新」发现数没变、以为坏了（那正是因为没先扫）。
   *
   * 开统计时也走它（见下面的「开启统计」按钮）：扫描是后台 goroutine，只调
   * `/api/usage/rescan` 就立刻重查的话，读到的是**扫描前**的账本。
   */
  const onRefresh = useCallback(async () => {
    if (!enabled) {
      // 没开统计时没什么可扫的，只重查一次（可能是别的设备刚打开）。
      refresh();
      return;
    }
    await rescan();
    await waitForScan();
    refresh();
  }, [enabled, refresh, rescan, waitForScan]);

  /** 开启统计：打开开关 → 后台会立刻扫一轮 → 等它跑完 → 重查。 */
  const onEnable = useCallback(async () => {
    if (!(await setEnabled(true))) return;
    await waitForScan();
    refresh();
  }, [setEnabled, waitForScan, refresh]);

  const total = data?.total;
  const input = inputOf(total);
  const output = total?.out ?? 0;
  const grand = totalOf(total);
  const hit = total ? usageCacheHit(total) : undefined;
  const requests = total?.req ?? 0;
  const models = data?.models ?? [];
  const toolGroups: ToolUsageGroup[] = Array.isArray(data?.tools?.groups) ? data!.tools!.groups! : [];
  const days = useMemo(() => groupHoursByLocalDay(data?.hours ?? []), [data?.hours]);
  // 上下两半各按自己的最大值归一（见 MirrorBars 的注释）：输入与输出差两个
  // 数量级，共用一个刻度的话输出永远是 0。
  const maxIn = useMemo(() => niceCeil(days.reduce((m, d) => Math.max(m, d.input), 0)), [days]);
  const maxOut = useMemo(() => niceCeil(days.reduce((m, d) => Math.max(m, d.output), 0)), [days]);
  const modelTotal = useMemo(() => models.reduce((s, m) => s + totalOf(m.usage), 0), [models]);

  const scannedAt = data?.scan?.at ? new Date(data.scan.at) : undefined;
  const hasData = grand > 0 || models.length > 0;

  return (
    <PageShell
      title={t("用量", "Usage")}
      onClose={onClose}
      onOpenSidebar={onOpenSidebar}
      bodyClassName="dsh-scroll min-h-0 flex-1 overflow-y-auto"
      actions={
        <>
          {scannedAt && (
            <span className="hidden shrink-0 text-[11px] text-faint sm:inline">
              {t("上次统计", "Last scanned")} {scannedAt.toLocaleTimeString(undefined, { hour12: false })}
            </span>
          )}
          {settings && (
            <Button
              size="sm"
              variant={enabled ? "secondary" : "primary"}
              onClick={() => void (enabled ? setEnabled(false) : onEnable())}
            >
              {enabled ? t("关闭统计", "Turn off") : t("开启统计", "Turn on")}
            </Button>
          )}
          <Button size="sm" variant="secondary" icon={<IconRefresh size={13} />} onClick={() => void onRefresh()} disabled={loading}>
            {t("刷新", "Refresh")}
          </Button>
        </>
      }
    >
      <div className="mx-auto w-full max-w-4xl px-4 py-4">
        {/* 区间选择：预设五个 + 自定义。窄屏换行，不挤成一颗颗小药丸。 */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1">
            {RANGE_LABELS.map((r) => (
              <button
                key={r.value}
                type="button"
                onClick={() => setRange(r.value)}
                className={`rounded-lg px-2.5 py-1.5 text-[12px] transition ${
                  range === r.value
                    ? "bg-panel-strong font-medium text-ink"
                    : "text-muted hover:bg-panel/60 hover:text-ink"
                }`}
              >
                {t(r.zh, r.en)}
              </button>
            ))}
          </div>
          {range === "custom" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <DateTimeInput value={customFrom} onChange={setCustomFrom} ariaLabel={t("开始时间", "Start")} />
              <span className="text-[12px] text-faint">→</span>
              <DateTimeInput value={customTo} onChange={setCustomTo} ariaLabel={t("结束时间", "End")} />
            </div>
          )}
        </div>

        {/* 统计没开：说清楚「为什么这里是空的」。开关本身在顶栏，这里只解释一行。 */}
        {settings && !enabled && (
          <div className="mt-3 rounded-xl border border-line bg-panel/60 px-3.5 py-2.5 text-[12px] text-muted">
            {t(
              "还没有开启用量统计，开启后会定期扫描本机的 claude 转录。",
              "Usage tracking is off. When on, local claude transcripts are scanned periodically.",
            )}
          </div>
        )}

        {error && (
          <div className="mt-3 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-[12px] text-danger">
            {error}
          </div>
        )}

        {/* 总量卡片。
            **思考 token 不做成独立卡片**：它只有部分模型会上报（实测全库只有
            `deepseek-flash` 有数，其余 53,707 条请求都是 0），单独占一格给读者的是
            「这套部署没在用思考」的错觉，而实际上思考每轮都在发生。做成第一张卡片
            脚注里的一句附注：有数就写出来，没数就说「上游未上报」，不占版面。 */}
        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          <Stat
            label={t("输入 + 输出", "Input + output")}
            value={hasData ? formatTokens(grand) : "—"}
            hint={
              hasData
                ? [
                    t(`${formatTokens(input)} 输入 / ${formatTokens(output)} 输出`, `${formatTokens(input)} in / ${formatTokens(output)} out`),
                    total?.think
                      ? t(`思考 ${formatTokens(total.think)}`, `thinking ${formatTokens(total.think)}`)
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : undefined
            }
          />
          <Stat
            label={t("请求数", "Requests")}
            value={hasData ? formatTokens(requests) : "—"}
            hint={t("按消息去重", "De-duplicated")}
          />
          <Stat
            label={t("缓存命中率", "Cache hit")}
            value={hit === undefined ? "—" : formatCacheHit(hit)}
            hint={total ? t(`${formatTokens(total.cr)} 命中 / ${formatTokens(input)} 输入`, `${formatTokens(total.cr)} read / ${formatTokens(input)} in`) : undefined}
            tone={hit === undefined ? "muted" : undefined}
          />
        </div>

        {/* 每日用量柱状图（按本地自然日）。 */}
        <section className="mt-3 rounded-xl border border-line">
          <header className="flex items-center justify-between border-b border-line px-3 py-2.5">
            <h2 className="text-[12.5px] font-semibold text-ink">{t("每日用量", "Daily usage")}</h2>
            <div className="flex items-center gap-2 text-[10.5px] text-faint">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-brand" />
                {t("输入", "Input")}
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-brand/35" />
                {t("输出", "Output")}
              </span>
            </div>
          </header>
          <div className="px-3 pb-2.5 pt-3">
            {days.length === 0 ? (
              <div className="py-8 text-center text-[12px] text-faint">
                {loading ? t("正在加载…", "Loading…") : t("这个区间没有用量", "No usage in this range")}
              </div>
            ) : (
              <>
                {/* 上下对开各占一半：h-64 让每侧约 128px。
                    h-44（每侧 88px）时柱子看起来是一排扁条——上下对开把可用高度
                    劈成两半，同样的总高比单列柱图更显矮，所以这里给得比普通柱图高。 */}
                <div className="relative flex h-64 items-stretch gap-2">
                  {/* 纵轴：两端的刻度值就是「这一侧画到多少」。没有它，柱子只有
                      相对高低，读者说不出「那天到底多少」。 */}
                  <AxisColumn topIn={maxIn} topOut={maxOut} />
                  {/* **不能带 `dsh-scroll`**：它带 `overscroll-behavior: contain`，在这个
                      「横向滚动、纵向无处可去」的容器上会把滚轮吃掉——鼠标落在柱子
                      上就滚不动整页（用户报的正是这个）。`overscroll-x-contain` 只拦
                      横向边界，纵向仍然交给页面。这条是项目里已经踩过的坑
                      （见 styles.css 里 `.dsh-scroll` 那段注释）。 */}
                  <div className="thin-scroll flex min-w-0 flex-1 items-stretch gap-1.5 overflow-x-auto overscroll-x-contain">
                  {days.map((d, i) => (
                    <div key={d.day} className="flex h-full min-w-[10px] flex-1 flex-col justify-end">
                      <MirrorBars
                        input={d.input}
                        output={d.output}
                        maxIn={maxIn}
                        maxOut={maxOut}
                        onEnter={() => setHoverDay(i)}
                        // 从输入柱滑到同一天的输出柱时 `leave` 会先到：只在离开的仍是
                        // 当前这一天时才清，否则那一下会把说明闪掉。
                        onLeave={() => setHoverDay((cur) => (cur === i ? null : cur))}
                      />
                    </div>
                  ))}
                  </div>
                  {/* 悬浮说明：**挂在滚动容器外面**（挂在里面会被 overflow-x-auto 裁掉，
                      而且 appear 的瞬间撑出滚动条会让鼠标下的柱子移位）。
                      位置用 left 百分比跟柱子走，垂直居中于柱区。 */}
                  {hoverDay !== null && days[hoverDay] && (
                    <div
                      className="pointer-events-none absolute top-1/2 z-20 -translate-y-1/2 whitespace-nowrap rounded-md bg-ink px-2 py-1.5 text-[10.5px] leading-snug text-canvas shadow-soft"
                      style={{
                        // 纵轴占 52px（w-11 + gap-2），剩下的是柱区；n 根柱平分。
                        left: `calc(52px + (100% - 52px) * ${(hoverDay + 0.5) / Math.max(1, days.length)})`,
                        transform: "translate(-50%, -50%)",
                      }}
                    >
                      <div className="font-medium">{days[hoverDay]!.day}</div>
                      <div className="tabular-nums">
                        {t("输入", "In")} {formatTokens(days[hoverDay]!.input)}
                      </div>
                      <div className="tabular-nums">
                        {t("输出", "Out")} {formatTokens(days[hoverDay]!.output)}
                      </div>
                    </div>
                  )}
                </div>
                {/* 轴下的日期：只在首尾各标一个，中间留空——柱子多时全标会糊成一片。
                    左侧空出 w-11 + gap-2，与上面那列纵轴对齐，否则日期会往右错位。 */}
                <div className="ml-[52px] mt-1 flex justify-between text-[10.5px] text-faint">
                  <span>{days[0]?.day.slice(5)}</span>
                  {days.length > 1 && <span>{days[days.length - 1]?.day.slice(5)}</span>}
                </div>
              </>
            )}
          </div>
        </section>

        {/* 按模型 */}
        <section className="mt-3 rounded-xl border border-line">
          <header className="flex items-center justify-between border-b border-line px-3 py-2.5">
            <h2 className="text-[12.5px] font-semibold text-ink">{t("按模型", "By model")}</h2>
            <div className="flex gap-3 text-[10.5px] text-faint">
              <span className="w-16 text-right">{t("输入 / 输出", "In / out")}</span>
              <span className="w-14 text-right">{t("缓存命中", "Hit")}</span>
              <span className="w-16 text-right">{t("请求数", "Requests")}</span>
            </div>
          </header>
          {models.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-faint">
              {t("这个区间没有用量", "No usage in this range")}
            </div>
          ) : (
            <div>
              {models.map((m) => (
                <ModelRow
                  key={m.model}
                  model={m.model}
                  usage={m.usage}
                  share={modelTotal > 0 ? totalOf(m.usage) / modelTotal : 0}
                />
              ))}
            </div>
          )}
        </section>

        {/* 内置 MCP 工具自己的上游调用：搜索按次 / 生图可能有上游 usage。
            与上方对话 token 合计分开，不并入 total / models。 */}
        <section className="mt-3 rounded-xl border border-line">
          <header className="flex items-center justify-between border-b border-line px-3 py-2.5">
            <h2 className="text-[12.5px] font-semibold text-ink">{t("工具调用（MCP）", "Tool calls (MCP)")}</h2>
            <span className="text-[10.5px] text-faint">{t("不计入上方对话 token", "Not included in chat tokens above")}</span>
          </header>
          {toolGroups.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-faint">
              {t("这个区间没有工具调用", "No tool calls in this range")}
            </div>
          ) : (
            <div>
              {toolGroups.map((g, i) => (
                <ToolUsageRow
                  key={`${g.tool}:${g.source}:${g.endpoint ?? ""}:${g.model ?? ""}:${g.provider ?? ""}:${i}`}
                  group={g}
                />
              ))}
            </div>
          )}
        </section>

      </div>
    </PageShell>
  );
}
