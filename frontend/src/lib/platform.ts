// 运行平台的判定（纯函数，UA 可注入，单测直接喂字符串）。
//
// 用途只有一个：**决定 `<input type="file">` 的 `accept` 该写什么**。
// 目前只剩技能导入在用（`SkillImportDialog`，只收 `.md` / `.markdown`）；
// **输入框的附件选择器已经不设 `accept` 了**——见下面「附件为什么退出了这条规则」。
//
// ## 为什么这件事非按平台分开不可
//
// 用户报「安卓上输入框加号里的本地文件/图片没有文件选择器」。原因是 `accept`：
//
// - `accept` 里的 MIME（`image/*`）在 Android 上被翻译成 `type=image/*` 的
//   `ACTION_GET_CONTENT` / `ACTION_OPEN_DOCUMENT`，系统据此只保留「相册 / 相机」入口；
// - `accept` 里的**纯扩展名**（`.pdf`、`.txt`、`.md`…）在 Android 上没有对应的 MIME
//   映射，**被整段丢弃**。
//
// 于是系统只看到 `image/*`，「文件」入口根本不出现。iOS Safari 与桌面 Chrome 会为
// 扩展名单独提供「文件」入口，所以那两边一直正常——这也是这个问题只在 Android 上
// 暴露的原因。
//
// ## 修法
//
// Android 上改用**只含 MIME 的 accept**（技能导入是 `text/*`）：每一项都能映射到
// 系统 MIME，系统于是把「文件」入口放回来。扩展名过滤在 Android 上既然会被丢弃，
// 写上去只是噪音，不写反而少一处误导。
//
// ## 附件为什么退出了这条规则
//
// 附件曾经也走 `acceptForPlatform`，桌面那份是「`image/*` + 24 个扩展名」的白名单。
// 代价是**无扩展名的文本文件选不到**（`manifest`、`Dockerfile`、`Makefile`、
// `.gitignore`…），而这类文件在 `accept` 里根本没有可写的匹配项——补扩展名补不出来。
// 所以附件 input **整体不设 `accept`**，类型判定改由 `lib/attachments` 的
// `readAttachment` 负责（名字/MIME 认不出时按文件头嗅探；不再拒收任何类型）。
// 顺带把上面那个 Android 坑一起绕过去了：不设 `accept` 就是「全部文件」，
// 「文件」入口天然存在。
//
// **拍照不在这个模块的职责里**：Android 的相机入口在各家 WebView 上行为不一致
// （同一台设备：系统浏览器有、飞牛 App 只有文件、别人的 App 连文件都没有），
// 试过 `capture` 的各种写法都救不回来，已主动放弃——只保证文件选择器能打开。
// **任何 file input 都不要加 `capture`**。
//
// **也不要指望扩展名在 Android 上生效**：部分厂商 ROM（华为 EMUI、小米 MIUI）会
// 完全忽略 `accept`，那时列表是全量的；所以**选完之后的校验必须照旧做**
// （技能导入按扩展名自筛，附件按 `classifyAttachment` + 嗅探定类型）。

/**
 * 是不是 Android（含飞牛 App 的 WebView 与各家手机浏览器）。
 *
 * 判据只有 `Android` 这一个 token：它在所有 Android 浏览器 / WebView 的 UA 里都有，
 * 且不会误伤桌面 Chrome（桌面 UA 里是 `X11; Linux x86_64`，没有 `Android`）。
 *
 * **不要用「有没有 touch」来判**：iPad 也是触屏，但 iOS Safari 的 accept 行为与
 * 桌面一致（扩展名有效），按触屏判会让 iPad 白白丢掉扩展名过滤。
 */
export function isAndroidPlatform(
  userAgent: string = typeof navigator === "undefined" ? "" : navigator.userAgent,
): boolean {
  return /Android/u.test(userAgent);
}

/**
 * 给 `<input type="file">` 用的 accept，按平台取。
 *
 * - Android：**只给 MIME**，理由见文件头。系统会把「文件」入口放回来；
 * - 其它（桌面 / iOS）：扩展名 + MIME 都给，选择器默认只显示能传的类型。
 *
 * `mime` / `desktop` 由调用方传入（目前只有技能导入，`lib/skillsImport`），
 * 这样这个函数不依赖任何一个业务模块。
 *
 * **附件选择器不走这里**：它不设 `accept`，理由见文件头。
 */
export function acceptForPlatform(
  desktop: string,
  mime: string,
  userAgent?: string,
): string {
  return isAndroidPlatform(userAgent) ? mime : desktop;
}

/**
 * 视觉隐藏（但**仍然可交互**）的 file input 类名。
 *
 * **不能用 `hidden` / `display:none`**：那会让元素退出可访问性树，移动端浏览器
 * （iOS Safari、安卓 WebView）会因此切断 `click()` 的交互能力——点了完全没反应，
 * `accept` 的类型识别也依赖元素仍可交互。
 *
 * `opacity-0` + 尺寸归零 + 绝对定位：看不见、不占位，但留在渲染树里。
 *
 * 放在这里而不是各组件里：**所有 `input[type=file]` 都必须用它**，分散定义迟早
 * 漏一个（输入框附件与技能导入各有一处，漏掉的那处就是「点了没反应」）。
 */
export const HIDDEN_FILE_INPUT = "pointer-events-none absolute h-0 w-0 opacity-0";
