// 轻提示（toast）的**唯一配色与形状**：主题色底 + 白字 + 大圆角。
//
// 全局 `Toast`（视口底部）与设置弹窗内那条（`layout/settings/SettingsToast`）共用
// 这一份：两处以前各写一串 `bg-ink text-canvas` 与 `bg-brand text-white`，同一句
// 「已保存」在对话里和在设置里长得不一样。**改配色只改这里**。
//
// 底色 `bg-brand`（陶土色 #D97757）+ `text-white` 是按「全站统一用主题色底白字」
// 定的。**如实记一笔**：这一对的对比度约 3.1:1，低于正文 AA 的 4.5:1，靠
// `font-medium` 与阴影补齐可读性；它出现在屏幕上的时间很短（几秒），且不与正文
// 争夺阅读。要改得更稳，动的应该是 `--c-brand` 本身，而不是在这里换回深底浅字
// （以前那种 `bg-ink/text-canvas` 在深色主题下是一块灰底浅字，浮在设置抽屉那层
// `bg-canvas` 上几乎看不出来——那才是被替换掉的原因）。
//
// 内边距由各宿主自己给（底部那条 py-2、设置页那条 py-1.5，高度差来自行高不同）。
export const TOAST_BOX = "rounded-xl bg-brand font-medium leading-relaxed text-white shadow-xl";
