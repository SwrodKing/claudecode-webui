// CSV / TSV 预览：解析成二维表，交给与 xlsx 共用的 `SheetTable` 渲染。
//
// 为什么与 xlsx 共用渲染：读表的动作是同一件事——对列、看数字、报「C12 那格」。
// 另写一份会立刻出现两套口径（一个修了列字母表头、另一个没修）。
//
// 入口收文本而不是字节：csv 走 `/api/fs/file`（与源码预览同一条），后端已经
// 校验过 UTF-8 并做 1MB 截断。非 UTF-8 的 CSV 在那边被标成二进制，界面如实说
// 「这是二进制文件」——把乱码摊进表格会看起来像「文件坏了」，那是最难解释的症状。
import { useEffect, useMemo, useState } from "react";
import { parseDelimited } from "../../../lib/csv";
import { useT } from "../../../lib/i18n";
import type { XlsxDoc } from "../../../lib/xlsx";
import { SheetTable } from "./SheetTable";

interface Props {
  /** 已经取回的文本（后端校验过 UTF-8）。 */
  text: string;
  name: string;
}

export default function CsvPreview({ text, name }: Props) {
  const t = useT();
  const delimiter = /\.tsv$/i.test(name) ? "\t" : ",";
  // 解析放到 effect 的 setTimeout(0) 里，先让「正在解析」渲染出来——几千行的
  // 文件同步跑会让点击看起来像没反应（与 XlsxPreview 同一条口径）。
  const [doc, setDoc] = useState<XlsxDoc | null>(null);
  useEffect(() => {
    let cancelled = false;
    setDoc(null);
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      try {
        setDoc(parseDelimited(text, delimiter, name));
      } catch (reason) {
        // 解析器本身不该抛（它按字面切，不校验语法）；真抛了也要有话说，
        // 而不是留一片空白。
        setDoc({ sheets: [], hidden: [] });
        console.error("CSV 解析失败", reason);
      }
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [text, delimiter, name]);

  const sheet = useMemo(() => doc?.sheets[0] ?? null, [doc]);
  if (!doc) return <p className="px-3 py-3 text-[11.5px] text-faint">{t("正在解析表格…", "Parsing spreadsheet…")}</p>;
  if (!sheet || sheet.rows.length === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">{t("这个文件是空的。", "This file is empty.")}</p>;
  }
  return (
    // 底部安全区走 `--ccweb-safe-bottom`（与 XlsxPreview 同一条，平板以上清零）。
    <div className="min-h-full pb-[calc(var(--ccweb-safe-bottom)+8px)]" data-name={name}>
      <SheetTable sheet={sheet} />
      {sheet.truncated && (
        <p className="mx-3 mb-3 mt-1 rounded-md bg-warn/10 px-2 py-1 text-[10.5px] text-warn">
          {t("文件太大，只显示了前面一部分；其余请下载查看。", "File too large; showing the first part. Download for the rest.")}
        </p>
      )}
    </div>
  );
}
