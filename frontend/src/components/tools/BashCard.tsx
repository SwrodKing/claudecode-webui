import { Collapsible } from "../common/Collapsible";
import { CommandSource } from "../common/CommandSource";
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

/**
 * 判据：**这次调用到底有没有字节输出**，看字段，不看句子。
 *
 * `tool_use_result` 里 `stdout` / `stderr` 是机读事实；`result` 那串文本是 CLI 的
 * **界面文案**——无输出时它给一句英文说明，有输出时是内容本身。拿句子当判据，
 * CLI 改一次措辞就失效；而 `stdout="" && stderr=""` 无论文案怎么写都成立。
 *
 * 三种「看起来像空、其实不是空」的必须放过：
 *   - 后台命令：`tool_result` 只是启动回执，`stdout` 为空但活儿还在跑
 *     （`backgroundTaskId` 在位），那行字得留着；
 *   - 大输出外置：`stdout` 为空、正文落在 `persistedOutputPath`，界面仍要能点开；
 *   - 带了图片的结果：正文为空但图要渲染。
 *
 * 拿不到 `structured` 时（字段缺席）**不冒充知道**：退回「整段文本为空」这一条
 * 最保守的判断，宁可保留一块可折叠正文，也不把真输出藏掉。
 */
function hasRealOutput(item: ToolItem): boolean {
  if (item.result === undefined) return false;
  const s = item.structured;
  if (s && typeof s === "object") {
    const r = s as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    if (r.backgroundTaskId || r.persistedOutputPath) return true;
    if (text(r.stdout) !== "" || text(r.stderr) !== "") return true;
    // 字段在手且两边都空：这次调用确实没吐字节。图与「是不是报错」另算——
    // 报错的空输出仍要让人看见红色正文（哪怕只有一行说明）。
    return false;
  }
  return item.result.trim() !== "";
}

/** Bash 正文：命令常显，输出默认收起（长输出会毁掉滚动）。 */
export function BashBody({ item }: Props) {
  const t = useT();
  const raw = fields(item).command;
  const command = typeof raw === "string" ? raw : "";
  // 行数按「真输出」算：无字节输出算 0 行，末尾换行不多算一行。
  // 报错的空输出例外：那行文本本身就是唯一线索，照常显示正文。
  const empty = item.result !== undefined && !hasRealOutput(item) && !item.isError;
  const trimmed = item.result === undefined || empty ? "" : item.result.replace(/\n+$/, "");
  const lines = trimmed === "" ? 0 : trimmed.split("\n").length;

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
            成立的解法。
            **纵向滚轮必须放行**：命令块也常常占大半屏，鼠标停在上面滚不动对话是硬伤。
            `.cmd-scroll` 只写 `overscroll-behavior-x`，纵轴走浏览器默认的滚动链——
            别再挂「纵向换算成横向」那一套，换算就得 `preventDefault`，纵向一起没了。
            **不要写 `overflow-y-visible`**：`overflow-x: auto` 会把它算回 `auto`，纯噪音。 */}
        <pre className="cmd-scroll min-w-0 flex-1 overflow-x-auto pb-2.5 chat-reading leading-relaxed text-cmd-ink">
          <code>
            <CommandSource command={command} />
          </code>
        </pre>
        {command !== "" && (
          <CopyCodeButton text={command} label={t("复制命令", "Copy command")} />
        )}
      </div>
      {item.result !== undefined && (empty ? (
        <div className="px-3 py-2.5">
          <div className="chat-secondary text-faint">{t("（这条命令没有打印任何输出）", "(this command printed nothing)")}</div>
        </div>
      ) : (
        <div className="px-3 py-2.5">
          <Collapsible
            title={t("输出", "Output")}
            summary={t(`${lines} 行`, `${lines} lines`)}
            actions={<CopyCodeButton text={item.result} label={t("复制输出", "Copy output")} />}
          >
            <pre
              className={`max-h-80 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] font-mono chat-secondary leading-relaxed ${
                item.isError ? "text-danger" : "text-ink-2"
              }`}
            >
              {item.result}
            </pre>
          </Collapsible>
        </div>
      ))}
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
