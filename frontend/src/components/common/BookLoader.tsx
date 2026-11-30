// 回合进行中的「翻书」动画（替代计时行里那颗 11px 的进度环）。
//
// **为什么不塞进 StateDot**：StateDot 的 `ongoing` 还挂在两个 9px 的位置（侧栏对话行、
// 子代理列表），那里这个图形糊成一串点——实测 11–14px 就只剩「书形勉强可辨」，翻页
// 过程完全读不出来，16px 才看得见「页立起来」那几帧。所以它是独立组件，只给空间够
// 的位置用；StateDot 保持原样，小尺寸继续转圈。
//
// **形态**：一本摊开的书，每隔 5.2 秒翻一页——页绕书脊 `scaleX: 1 → 0 → -1`，同时轻微
// 上抬与压扁（读起来是「立起来再落下去」，而不是左右搓）。`0` 是页立起来的那一帧，
// 翻过它之后继续往左、**一路落在左页上**：只翻到中线就淡出等于书永远停在同一页，
// 看不出「翻过去了」这件事。
// 落点与左页逐像素重合——这条路径就是右页的镜像，而左右两页本来就是互为镜像画的；
// 落地之后才收掉不透明度，那时外轮廓一点都没动，所以看不见。
// **一页翻完还有 3 秒静止**：一直在动就成了呼吸灯，而这个动画要表达的是「在翻书」，
// 不是「在喘息」。周期与曲线的具体数值在 styles.css 的 `book-loader-flip`。
//
// **描边宽度必须按 size 反算**（`1.55 * 24 / size`）：viewBox 是 24、实际渲染 16px，
// 固定一个 strokeWidth 会在小尺寸下细到看不见、在大尺寸下粗得糊成一团（踩过）。
//
// 颜色走 `currentColor`，**三片页同色**：翻动页与底下那两片是一样的线，只是多一层淡填充。
// 底页再压一档不透明度的话，翻动页会像从另一本书上飘过来（两种深度读起来是两块东西，
// 而不是一张纸在动）。计时行整条是主题色（`text-brand`），这里不再单独指定。
interface Props {
  /** 边长（px）。默认 16——再小翻页过程就辨认不出来了，见上面那段。 */
  size?: number;
  className?: string;
}

// 摊开的两片页（左 / 右）。曲率对齐 `IconFile` 一类线性图标的手感，别改成直线矩形，
// 那是「两扇门」不是书。
const BOOK_LEFT = "M12 7.6C9.7 6.3 6.7 6.1 4.2 7.1v10.2c2.5-1 5.5-.8 7.8.5";
const BOOK_RIGHT = "M12 7.6c2.3-1.3 5.3-1.5 7.8-.5v10.2c-2.5-1-5.5-.8-7.8.5";
// 翻动的那一页：与右页同形，绕书脊（x=12）做 scaleX。它比底下的右页多一层淡填充，
// 翻动时才有「一张纸」的体积感，不然只是一根线在抖。
const BOOK_PAGE = "M12 7.6c2.3-1.3 5.3-1.5 7.8-.5v10.2c-2.5-1-5.5-.8-7.8.5Z";

export function BookLoader({ size = 16, className = "" }: Props) {
  return (
    <svg
      className={`book-loader ${className}`}
      data-testid="book-loader"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={(1.55 * 24) / size}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={BOOK_LEFT} />
      <path d={BOOK_RIGHT} />
      <path className="book-loader-page" d={BOOK_PAGE} fill="currentColor" fillOpacity={0.12} />
    </svg>
  );
}
