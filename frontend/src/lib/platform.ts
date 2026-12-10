// 运行平台的判定（纯函数，UA 可注入，单测直接喂字符串）。
//
// 目前只有一个用途：**决定 `<input type="file">` 的 `accept` 该写什么**。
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
// Android 上改用**只含 MIME 的 accept**（`image/*,application/pdf,text/*`）：
// 每一项都能映射到系统 MIME，系统于是把「文件」入口放回来，同时仍然过滤掉
// 视频 / 压缩包 / 安装包这些后端不收的类型。扩展名过滤在 Android 上既然会被丢弃，
// 写上去只是噪音，不写反而少一处误导。
//
// **不要改成「全部文件」（星号斜杠星号）**：那会让选择器列出所有文件，用户能选中
// .zip/.apk，选完才被 `classifyAttachment` 拒掉——多一步白点，且「能选却不能传」
// 比「看不见」更让人困惑。
//
// **拍照不在这个模块的职责里**：Android 的相机入口在各家 WebView 上行为不一致
// （同一台设备：系统浏览器有、飞牛 App 只有文件、别人的 App 连文件都没有），
// 试过 `capture` 的各种写法都救不回来，已主动放弃——只保证文件选择器能打开。
// 详见 `lib/attachments` 的 `ATTACHMENT_ACCEPT_ANDROID`。
//
// **也不要指望扩展名在 Android 上生效**：部分厂商 ROM（华为 EMUI、小米 MIUI）会
// 完全忽略 `accept`，那时列表是全量的；所以**选完之后的校验必须照旧做**
// （`classifyAttachment` 按扩展名 + MIME 双判，后端 `DetectContentType` 再复核）。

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
 * `mime` / `desktop` 由调用方传入（`lib/attachments` 与 `lib/skillsImport` 各有一套
 * 支持的类型），这样这个函数不依赖任何一个业务模块。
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
