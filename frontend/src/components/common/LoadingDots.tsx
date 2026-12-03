// 首屏「正在连接服务」末尾那三颗会依次亮起的点（`App` 的加载态）。
//
// **为什么不直接写一个「…」字符**：那句提示在慢网络 / 冷启动时能挂上好几秒，
// 一个静止的省略号读起来就是「界面卡住了」——而它恰恰是唯一能说明「还在等」的东西。
// 点依次亮起是「在处理」的语汇，与 StateDot 的进度环、计时行的翻书同一类
// （见 frontend/AGENTS.md 规则 11 对循环动画的取舍）。
//
// **是「步进」不是「呼吸」**：三颗点各自 `steps(1, end)` 在「亮 / 暗」两档之间跳，
// 不做渐变。渐变的三颗点连在一起就是一颗在喘气的灯——那是规范明确禁止的形态；
// 步进读起来才像终端里在一行行打点。
//
// **三颗点始终占位**：暗态用 `opacity` 而不是 `display: none` / 空字符，
// 否则「亮起来」的那一刻整行文字会往后挪一格，在居中的加载页上表现为左右抖动。
//
// **减动效时停成静态的「…」**：三颗点都回到满不透明度。停在「一颗都不亮」等于
// 让提示失去标点，那比动起来更糟。
interface Props {
  /** 单颗点的直径（px），默认 4。跟着它周围那行字的字号走，别单独调大。 */
  size?: number;
  className?: string;
}

export function LoadingDots({ size = 4, className = "" }: Props) {
  return (
    <span className={`loading-dots ${className}`} aria-hidden="true" data-testid="loading-dots">
      {[0, 1, 2].map((i) => (
        <span key={i} style={{ width: size, height: size }} />
      ))}
    </span>
  );
}
