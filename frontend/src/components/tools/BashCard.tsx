import { Collapsible } from "../common/Collapsible";
import { IconTerminal } from "../common/Icons";
import type { ToolItem } from "../../lib/model";
import { toolLabel } from "../../lib/tools";
import { useT } from "../../lib/i18n";
import { CopyCodeButton } from "./CopyCodeButton";
import { ToolImages } from "./ToolImages";
import { ToolShell } from "./ToolShell";

interface Props {
  item: ToolItem;
}

function fields(item: ToolItem): Record<string, unknown> {
  return (item.input ?? {}) as Record<string, unknown>;
}

/** Bash 正文：命令常显，输出默认收起（长输出会毁掉滚动）。 */
export function BashBody({ item }: Props) {
  const t = useT();
  const raw = fields(item).command;
  const command = typeof raw === "string" ? raw : "";
  const lines = item.result === undefined ? 0 : item.result.split("\n").length;

  return (
    <>
      {/* 命令经常要拿去改一改再跑，手机上长按选中一条多行命令基本没法操作，所以给一颗
          复制按钮。
          **按钮不能浮在命令块上面**：命令是横向可滚的，浮层会一直压在文字上——只有拖到
          最右侧才看得到「被盖住的那几个字」（截图复现过），`pr-*` 也救不了（滚动时
          内边距跟着文字一起走）。所以按钮是这一行里的**兄弟节点**：深色底由外层给，
          里面 `flex` 出「可滚的命令 + 固定的按钮」，文字滚到头也只会停在按钮左边。
          **底色现在跟随主题**（`bg-code`）：以前写死 `bg-[#0f1115]`，浅色主题下这块
          命令区是一块突兀的黑板。它与卡片底只差一档，所以底下那条分隔线不能省
          ——否则「命令」和「输出」两段读起来是同一块。 */}
      <div className="flex items-start gap-1 border-b border-line/70 bg-code py-2.5 pl-3 pr-1.5">
        {/* `code-scroll`：滚动条自己画（overlay 滚动条的滑块是**画在内容上面**的，
            默认样式下它会横穿这行命令 —— 截图复现过），`pb-2.5` 再在文字下面留出
            10px 的带子专门给滑块：8–10px 的 overlay 滑块只会落在带子里，不压字。
            光靠「自定义滚动条会变成占位的经典形态」不够稳：headless / 移动端 WebView
            仍然是 overlay，留出这条带子才是两种形态下都成立的解法。 */}
        <pre className="code-scroll min-w-0 flex-1 overflow-x-auto pb-2.5 text-[12px] leading-relaxed text-code-ink">
          <code>
            <span className="mr-1.5 select-none text-brand">$</span>
            {command}
          </code>
        </pre>
        {command !== "" && (
          <CopyCodeButton text={command} label={t("复制命令", "Copy command")} />
        )}
      </div>
      {item.result !== undefined && item.result !== "" && (
        <div className="px-3 py-2.5">
          <Collapsible
            title={t("输出", "Output")}
            summary={t(`${lines} 行`, `${lines} lines`)}
            actions={<CopyCodeButton text={item.result} label={t("复制输出", "Copy output")} />}
          >
            <pre
              className={`max-h-80 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11.5px] leading-relaxed ${
                item.isError ? "text-danger" : "text-ink-2"
              }`}
            >
              {item.result}
            </pre>
          </Collapsible>
        </div>
      )}
      {item.images && item.images.length > 0 && (
        <div className="px-3 pb-2.5">
          <ToolImages item={item} />
        </div>
      )}
    </>
  );
}

export function BashCard({ item }: Props) {
  const t = useT();
  const desc = fields(item).description;
  return (
    <ToolShell
      item={item}
      icon={<IconTerminal size={14} />}
      title={toolLabel(item.name, t)}
      subtitle={typeof desc === "string" ? desc : ""}
    >
      <BashBody item={item} />
    </ToolShell>
  );
}
