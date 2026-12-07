import { useState } from "react";
import { clockTime } from "../../lib/labels";
import { imageSrcOf } from "../../lib/imageRef";
import { splitQuotes } from "../../lib/selectionQuote";
import type { UserImage } from "../../lib/model";
import { useLocale, useT } from "../../lib/i18n";
import { CopyButton } from "./CopyButton";
import { ImageLightbox } from "./ImageLightbox";

/**
 * 用户消息气泡。
 *
 * 图片附件直接画在气泡里（不是在正文里写「附件：a.png」）：截图/图片就是内容本身，
 * 缩略图可点开看大图——与 DSH 一样。文本文件、PDF 仍以正文那一行出现。
 *
 * 图片有两种形态（内联 base64 / 转录外置后的内容地址），统一走 `lib/imageRef`
 * 的 `imageSrcOf`——见那里的注释。
 *
 * 正文里由「引用文本」插进来的 Markdown 引用块（`> ` 连续行）要**单独排版**，不能把
 * `>` 原样摆给人看：那是语法不是用户打的字（对齐 dsh 的 `quote-rule` + `QuotePreview`）。
 * 识别与格式化都在 `lib/selectionQuote`（纯函数），这里只管画。
 */
export function UserBubble({
  text,
  ts,
  images = [],
  sessionId = "",
}: {
  text: string;
  ts?: number;
  images?: UserImage[];
  /**
   * 这条消息属于哪条对话。
   *
   * 转录回放出来的图片是**外置**的（只有 sha256 引用），地址要拼会话 id。空串时
   * 外置图片不渲染——宁可不画，也不要拼出一个必然 404 的 URL。
   */
  sessionId?: string;
}) {
  const t = useT();
  const locale = useLocale();
  const [preview, setPreview] = useState<UserImage | null>(null);
  const srcOf = (image: UserImage) => imageSrcOf(image, sessionId);
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="chat-text max-w-[86%] rounded-[18px] rounded-br-[6px] bg-bubble px-4 py-2.5 text-ink" data-quote-source>
        {images.length > 0 && (
          <div className={`flex flex-wrap justify-end gap-1.5 ${text ? "mb-2" : ""}`}>
            {images.map((image, index) => {
              const src = srcOf(image);
              if (!src) return null;
              return (
                <button
                  key={`${image.name}-${index}`}
                  type="button"
                  onClick={() => setPreview(image)}
                  className="shrink-0 cursor-zoom-in overflow-hidden rounded-lg border border-line/60"
                  aria-label={t(`预览图片 ${image.name}`, `Preview image ${image.name}`)}
                  title={t("点开看大图", "Open a larger view")}
                >
                  <img src={src} alt={image.name} className="max-h-40 max-w-[16rem] object-cover" />
                </button>
              );
            })}
          </div>
        )}
        {text && <UserText text={text} />}
      </div>
      <div className="flex items-center gap-1.5 pr-1 chat-caption text-faint">
        {/* 不是当天时这里会带上月日，别让它折成两行（`whitespace-nowrap`）。 */}
        {typeof ts === "number" && ts > 0 && (
          <span className="whitespace-nowrap tabular-nums">{clockTime(ts, locale)}</span>
        )}
        <CopyButton text={text} label={t("复制消息", "Copy message")} />
      </div>

      {preview && srcOf(preview) && (
        <ImageLightbox
          key={preview.name}
          src={srcOf(preview)}
          alt={preview.name}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}

/**
 * 气泡正文：普通段落与引用块分开画。
 *
 * 没有引用行时**原样**走 `whitespace-pre-wrap`（与改造前逐字一致，包括行首空格）——
 * 这条很重要：绝大多数消息里一个 `>` 都没有，任何「顺手规范化一下」都会让它们的
 * 换行/缩进开始漂。有引用块时按段排：正文段保持 `pre-wrap`，引用段走左边一道竖线。
 */
function UserText({ text }: { text: string }) {
  const segments = splitQuotes(text);
  if (segments.every((s) => s.kind === "text")) {
    return <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>;
  }
  return (
    <div className="space-y-1.5">
      {segments.map((seg, i) =>
        seg.kind === "quote" ? (
          <blockquote
            key={i}
            // 引用的是**已经说过的东西**，不该和这次的问题抢同一档墨色；长选区折到
            // 六行（`title` 里仍是全文），否则引用一大段代码就能把气泡撑满整屏。
            className="line-clamp-6 whitespace-pre-wrap border-l-2 border-brand/50 pl-2.5 text-ink-2 [overflow-wrap:anywhere]"
            title={seg.text}
          >
            {seg.text}
          </blockquote>
        ) : (
          <div key={i} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
            {seg.text}
          </div>
        ),
      )}
    </div>
  );
}
