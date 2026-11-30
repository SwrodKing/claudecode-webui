import { useEffect, useMemo, useState } from "react";
import { HERO_DOTS_HEIGHT, HERO_DOTS_WIDTH, heroDots } from "../../lib/heroDots";

/**
 * 整幅点阵的生命周期（毫秒）。
 *
 * 顺序是**延迟 → 渐入 → 停留 → 渐出 → 移除**：
 * - `delay`：新对话刚建好时先让页面安静一下。输入框出现的同时就浮出一张人像，
 *   读起来像「页面还在加载」；隔一秒半再出来，才像它自己慢慢浮现。
 * - `hold`：停够让人看清是一个人的长度（约 2.6s），太短只看到「有东西闪了一下」。
 * - 渐出之后**真的从 DOM 移除**（`phase === "gone"`）：2959 个 `<circle>` 一直留在
 *   不可见的 SVG 里没有意义，而且新对话页随时会变成正常对话页。
 */
export const HERO_DOTS_LIFE = {
  delay: 1200,
  fadeIn: 1100,
  hold: 2400,
  fadeOut: 1100,
} as const;

type Phase = "wait" | "shown" | "leaving" | "gone";

interface Props {
  /** 覆盖默认的延迟（毫秒），测试与需要更快露出时用。 */
  delay?: number;
}

/**
 * 新对话页背景的人像点阵。
 *
 * 点阵是从一张立绘直接转出来的（见 `lib/heroDots.ts` 与 `scripts/README.md`），
 * 这里负责把它按品牌色画成圆点，并走完一次**只播一遍**的出现与消失。
 *
 * ## 为什么是「播一遍」而不是循环
 *
 * 前端规范第 11 条：循环动画只留给「正在干活」（状态环、计时行的翻书）。
 * 新对话页是静止的，背景若一直动就变成呼吸灯，与那条规则冲突。这里播完就退场，
 * 之后页面上只剩标题与输入框——背景是**登场**，不是常驻装饰。
 *
 * ## 为什么用 SVG 而不是 canvas
 *
 * 2959 个圆点用 CSS 画不出来（那得 2959 个 DOM 节点），但 SVG 的 `<circle>` 是
 * 单节点内的图元，一屏的绘制成本与一张图相当；canvas 要自己管 DPR、尺寸变化、
 * 重绘时机，主题切换时 `currentColor` 也拿不到。SVG 里 `fill` 直接用 CSS 变量，
 * 换主题自动跟着变。
 */
export function HeroDotsBackdrop({ delay = HERO_DOTS_LIFE.delay }: Props) {
  const dots = useMemo(() => heroDots(), []);
  const [phase, setPhase] = useState<Phase>("wait");

  useEffect(() => {
    const atShow = delay;
    const atLeave = atShow + HERO_DOTS_LIFE.fadeIn + HERO_DOTS_LIFE.hold;
    const atGone = atLeave + HERO_DOTS_LIFE.fadeOut;
    const timers = [
      setTimeout(() => setPhase("shown"), atShow),
      setTimeout(() => setPhase("leaving"), atLeave),
      setTimeout(() => setPhase("gone"), atGone),
    ];
    // 切对话 / 发首条消息时会卸载，定时器必须一起收掉，
    // 否则已卸载的组件还在排 phase 更新。
    return () => timers.forEach(clearTimeout);
  }, [delay]);

  if (phase === "gone") return null;

  return (
    <svg
      className="hero-dots pointer-events-none absolute inset-0 h-full w-full select-none"
      viewBox={`0 0 ${HERO_DOTS_WIDTH.toFixed(1)} ${HERO_DOTS_HEIGHT.toFixed(1)}`}
      preserveAspectRatio="xMidYMax meet"
      aria-hidden="true"
      data-testid="hero-dots"
      data-phase={phase}
      // 渐入 / 渐出的时长只有一份真源：写在 JS 里，再用 CSS 变量交给 transition。
      // 两边各写一遍必然对不上（改了一边另一边没改，节奏就散了）。
      style={
        {
          "--hero-fade-in": `${HERO_DOTS_LIFE.fadeIn}ms`,
          "--hero-fade-out": `${HERO_DOTS_LIFE.fadeOut}ms`,
        } as React.CSSProperties
      }
    >
      {dots.map((d, i) => (
        <circle
          key={i}
          cx={d.x}
          cy={d.y}
          // 半径跟着覆盖率走：边缘那一圈更小，人形因此没有硬边
          r={0.52 * (0.45 + 0.55 * d.coverage)}
          fill="currentColor"
          // 覆盖率走 `fill-opacity` 而不是 `opacity`：整幅的淡入淡出由外层 SVG 的
          // `opacity` 控制，两者相乘；混用一个属性的话动画会把覆盖率冲掉。
          fillOpacity={0.3 + 0.7 * d.coverage}
        />
      ))}
    </svg>
  );
}
