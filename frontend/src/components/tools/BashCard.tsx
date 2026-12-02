import { useRef } from "react";
import { Collapsible } from "../common/Collapsible";
import { CommandSource } from "../common/CommandSource";
import { IconTerminal } from "../common/Icons";
import type { ToolItem } from "../../lib/model";
import { toolLabel } from "../../lib/tools";
import { useT } from "../../lib/i18n";
import { useWheelScrollX } from "../../lib/wheelScroll";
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
  // 命令常常长过一屏（一整条 `curl` 带十几个参数），横向滚动区里纵向滚轮默认什么都
  // 不做——只能去拖那条 8px 的细滑块。这台机器上滚轮比拖动准得多，所以把纯纵向滚轮
  // 换算成横向（触控板的横滑/斜滑不接管，见 `useWheelScrollX` 的注释）。
  const commandRef = useRef<HTMLPreElement>(null);
  useWheelScrollX(commandRef);

  return (
    <>
      {/* 命令经常要拿去改一改再跑，手机上长按选中一条多行命令基本没法操作，所以给一颗
          复制按钮。
          **按钮不能浮在命令块上面**：命令是横向可滚的，浮层会一直压在文字上——只有拖到
          最右侧才看得到「被盖住的那几个字」（截图复现过），`pr-*` 也救不了（滚动时
          内边距跟着文字一起走）。所以按钮是这一行里的**兄弟节点**：底色由外层给，
          里面 `flex` 出「可滚的命令 + 固定的按钮」，文字滚到头也只会停在按钮左边。
          **命令区是绿字、底色沿用代码块**（`bg-cmd` / `text-cmd-ink`，对齐 dsh 的终端
          语义）：浅色下是浅灰底深绿字（`--c-cmd` 直接引用 `--c-code`，两处灰必须永远
          一致），深色下是黑底亮绿字。**浅色下底色不跟着变绿**——绿底绿字像另一套主题
          混进来（用户原话「太诡异了」），命令区与正文代码块的区别只该是字色。
          它与卡片底只差一档，所以底下那条分隔线不能省，否则「命令」和「输出」两段读
          起来是同一块。 */}
      <div className="flex items-start gap-1 border-b border-line/70 bg-cmd py-2.5 pl-3 pr-1.5">
        {/* 滚动条分两档（见 styles.css 的 `.cmd-scroll`）：浅色下与 `.code-scroll` 用
            同一组灰；只有深色下命令区是纯黑底、灰滑块只剩一条影子，才换成跟随绿字的
            浅绿滑块。
            `pb-2.5` 再在文字下面留出 10px 的带子专门给滑块：8–10px 的 overlay 滑块
            只会落在带子里，不压字。光靠「自定义滚动条会变成占位的经典形态」不够稳：
            headless / 移动端 WebView 仍然是 overlay，留出这条带子才是两种形态下都
            成立的解法。 */}
        <pre
          ref={commandRef}
          className="cmd-scroll min-w-0 flex-1 overflow-x-auto pb-2.5 text-[12px] leading-relaxed text-cmd-ink"
        >
          <code>
            <CommandSource command={command} />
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
