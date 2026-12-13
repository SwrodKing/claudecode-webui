// Excel 预览：只读表格，多工作表用一排标签切换。
//
// 解析放在 effect 的 setTimeout(0) 里，先让「正在解析」渲染出来——大工作簿的
// sharedStrings 解析在手机上要几百毫秒，同步跑会让点击看起来像没反应。
//
// 表格怎么画（列字母表头、边框、冻结、选中复制）全在 `SheetTable` 里，那个组件
// 不认识 xlsx，csv / tsv 也用它。这个文件只负责「哪一份字节 → 哪几个工作表」。
import { useEffect, useState } from "react";
import { useT } from "../../../lib/i18n";
import { isTooLargeError } from "../../../lib/ooxml";
import { XLSX_MAX_COLS, XLSX_MAX_ROWS, parseXlsx, type XlsxDoc, type XlsxHidden } from "../../../lib/xlsx";
import { SheetTable } from "./SheetTable";

interface Props {
  bytes: ArrayBuffer;
  name: string;
}

type State =
  | { status: "loading" }
  | { status: "ready"; doc: XlsxDoc }
  | { status: "error"; message: string; tooLarge: boolean };

export default function XlsxPreview({ bytes, name }: Props) {
  const t = useT();
  const [state, setState] = useState<State>({ status: "loading" });
  const [active, setActive] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    setActive(0);
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      try {
        const doc = parseXlsx(new Uint8Array(bytes));
        setState({ status: "ready", doc });
      } catch (reason) {
        setState({
          status: "error",
          message: reason instanceof Error ? reason.message : String(reason),
          tooLarge: isTooLargeError(reason),
        });
      }
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [bytes]);

  if (state.status === "loading") {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("正在解析表格…", "Parsing spreadsheet…")}</p>;
  }
  if (state.status === "error") {
    return (
      <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
        {state.tooLarge
          ? t(
              "文档解压后体积过大（超过 128MB），侧栏无法预览，请下载后用桌面应用打开。",
              "This document expands beyond 128MB; download it and open it in a desktop app.",
            )
          : t(`无法解析表格：${state.message}`, `Cannot parse spreadsheet: ${state.message}`)}
      </div>
    );
  }

  const sheets = state.doc.sheets;
  if (sheets.length === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("工作簿里没有可显示的工作表。", "No visible worksheet.")}</p>;
  }
  const sheet = sheets[Math.min(active, sheets.length - 1)];

  return (
    // 底部安全区走 `--ccweb-safe-bottom`（平板以上由 RightSidebar 清零）：
    // 表格的最后一屏不能贴着屏幕底边，但那一栏底边不再等于屏幕底边时也不该空一截。
    <div className="min-h-full pb-[calc(var(--ccweb-safe-bottom)+8px)]" data-name={name}>
      {sheets.length > 1 && (
        <div className="sticky top-0 z-10 flex flex-wrap gap-1 border-b border-line bg-panel px-2 py-1.5 pointer-coarse:py-2">
          {sheets.map((item, i) => (
            <button
              key={`${item.name}-${i}`}
              type="button"
              onClick={() => setActive(i)}
              aria-pressed={i === active}
              className={`max-w-[12rem] truncate rounded-md px-2 py-0.5 text-[11px] pointer-coarse:px-2.5 pointer-coarse:py-1 pointer-coarse:text-[12px] ${
                i === active ? "bg-brand/12 text-brand" : "text-muted hover:bg-black/5 hover:text-ink"
              }`}
            >
              {item.name}
            </button>
          ))}
        </div>
      )}

      <SheetTable sheet={sheet} />

      {state.doc.hidden.length > 0 && <HiddenNote features={state.doc.hidden} />}

      {sheet.truncated && (
        <p className="mx-3 mb-3 mt-1 rounded-md bg-warn/10 px-2 py-1 text-[10.5px] text-warn">
          {t(
            `仅显示前 ${XLSX_MAX_ROWS} 行 / ${XLSX_MAX_COLS} 列，其余请下载查看。`,
            `Showing first ${XLSX_MAX_ROWS} rows / ${XLSX_MAX_COLS} columns; download for the rest.`,
          )}
        </p>
      )}
    </div>
  );
}

/**
 * 「文件里有、这里没画」的那一条。
 *
 * 与 `FallbackNote` 同一条原则：**静默丢弃等于骗人**。用户在 Excel 里看到一片
 * 标红的条件格式、一张柱状图，这里却只有素净的格子，不说一声就会以为「表就长
 * 这样」——然后拿这份预览去核对数字，得出错误结论。
 *
 * 措辞是陈述不是道歉：这些内容本来就不该在侧栏里画（图表要么太小要么变形，
 * 条件格式的颜色还可能把数据盖住），说清楚就够。
 */
function HiddenNote({ features }: { features: XlsxHidden[] }) {
  const t = useT();
  const names = features.map((f) =>
    f === "charts"
      ? t("图表", "charts")
      : f === "shapes"
        ? t("形状", "shapes")
        : t("条件格式", "conditional formatting"),
  );
  return (
    <p
      className="mx-3 mb-3 mt-1 rounded-md bg-black/[0.03] px-2 py-1 text-[10.5px] leading-snug text-faint"
      title={t(
        "这些内容预览里不画：图表与形状在窄栏里读不出信息，条件格式的配色会盖住数字。需要看完整效果请下载后用桌面应用打开。",
        "These are not drawn here: charts and shapes are unreadable in a narrow pane, and conditional formatting colors can hide the numbers. Download and open in a desktop app for the full view.",
      )}
      data-xlsx-hidden
    >
      {t(
        `文件里还有${names.join("、")}，这里没有画出来（下载后可看完整效果）。`,
        `This workbook also contains ${names.join(", ")}, not drawn here (download for the full view).`,
      )}
    </p>
  );
}
