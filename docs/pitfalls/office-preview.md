# Office 预览（引擎 / 内置解析器）

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 4.28 Office 预览：引擎优先，内置解析器兜底

**两条路，一份判定**。`lib/workspace.ts` 的 `officeRenderer(name, engineUsable)` 是
唯一入口，`OfficePane` 与 `FilePreview` 都读它：

| 情况 | 渲染器 | 界面 |
|---|---|---|
| 引擎可用，docx / pptx / doc / ppt / odt / odp | `engine` | `/api/fs/office` 转出的 PDF，由 **pdf.js 画到 canvas**（见 4.28.1.1）；底部报「完整渲染 · N 页」或「缺字体」 |
| 引擎可用，xlsx / xlsm / csv / tsv | `builtin` | 前端解析器（**表格这一轮不动引擎**） |
| 引擎不可用，docx / pptx / docm / pptm | `builtin` | 前端解析器；顶部一条「未启用引擎，这里是内置解析」 |
| 引擎不可用，doc / ppt / odt / odp | `unavailable` | 「需要引擎」+ 下载；**不硬塞一份残缺解析** |

为什么表格不走引擎：右侧栏里看表是「按列读数字、对照表头」，PDF 里的表格既不能
对齐点选、也不能复制单元格。`XlsxPreview` 的横向滚动 + 首列序号 + 列字母那一套
比一张静态图有用得多。**这一条不是「还没做」，是取舍**——要改先想清楚读表这件事。

几条不能改回去的口径：

- **回退是降级，不是错误**。`/api/fs/office` 在引擎缺席时回 **503**，前端据此
  退回内置解析器。别把它改成 500 / 400：那样界面会把「这台机器没装可选运行时」
  说成「你的文件坏了」，而装引擎是**可选动作**（260MB，很多人不会装）。
- **回退必须说出来**（`FallbackNote`）。用户上一秒看到「正在用 LibreOffice 转换」，
  下一秒换成一份排版不同的结果而不解释，看起来就是串台了。引擎坏了（5xx）与
  没装（503）要分开说：前者是 bug 味道、该去查日志；后者是没装、该去设置里装。
- **引擎渲染时不许再说「非完整渲染」**。那条提示（`data-office-partial`）说的是
  内置解析器只还原「一眼能看见什么」。引擎转出来的 PDF 与桌面打开一致，那时说
  「动画、图表与精确字体度量可能不一致」是**假话**。判定走 `officeRenderer`，
  别在 `FilePreview` 里另写一份 `kind === "docx"` 之类的条件。
- **表格也不许再说「非完整渲染」**。表格没有动画，而图表 / 形状 / 条件格式由
  `HiddenNote` 按**这份文件真的有什么**逐项说清楚（`XlsxDoc.hidden`）。在底部
  再补一句「图表可能不一致」，对一份纯数据表是假话，对一份有图表的表则是把
  「有什么」降级成「可能有什么」。`FilePreview` 里那个条件带 `kind !== "xlsx"`。
- **缺字体必须报**（`X-Office-Missing-Fonts` → `EngineNotes`）。文档本身没错，但
  用户看到的字形与同事在 Word 里看到的不同，不说就会变成「你这份文件排版错了」。
  实测这台 NAS 上 `fc-list` 只有 124 个字体、中文只有 Droid Sans Fallback，
  所以这条提示几乎每次都会出现——它是常态，不是异常。
- **先问引擎、再判类型**。`/api/fs/office` 在解析路径之前就答 503：
  「引擎没装」与「文件不在」是两件事，混在一起的错误信息会让人去检查文件。
- **`/api/fs/blob` 与 `/api/fs/office` 的白名单是两份**。前者只列浏览器能解析的
  OOXML（`.docx/.docm/.xlsx/.xlsm/.pptx/.pptm`），后者按 `officepreview.Exts`
  多出老格式与 ODF。合并成一份必然有一边拿到自己处理不了的东西。

## 4.28.1 后端（`internal/officepreview`）

- **缓存键 = 路径 sha256 + 大小 + mtime 纳秒 + kit 版本 + 引擎版本**，全编进**文件名**
  （`<key>.pdf`），不另存索引。理由是「索引与 PDF 不同步」的症状（改了文件还显示
  旧内容）最难被用户说清；文件名自带指纹就不会不同步。
- **同文件的并发请求合并成一次转换**（`inflight` map）：两个标签同时打开同一份
  文件时只起一次 node + LibreOffice。
- **同时最多 2 个转换**（`maxConcurrent`）。每次转换几百 MB；用户快速连点两个文件
  时要不用排队、又别把 NAS 内存打满。
- **输出必须先落临时目录再 rename**：`dsoffice convert --output` 对已存在的目标
  直接 `EEXIST`（实测），且它不会建目录。临时目录建在缓存目录下，rename 才是同盘。
- **失败也是 JSON**（`{"code":"failed","error":…}` + 退出码 1），成功与失败都要读
  stdout；只按退出码判会丢掉原因。`input-too-large` / `unsupported-format` 两个
  code 映射成哨兵错误，其余原样带出去。
- **缓存回收有十分钟宽限**（`trimCache`）：网关拿到的只是一个路径、可能还没
  `open`。回收只动「明显已经凉了」的条目，正在看的那一份绝不能被删。
- **`missingFonts` / `pageCount` 写在响应头**（`X-Office-*`），正文是二进制 PDF。
  另开一条 JSON 接口只会多一次往返、多一个不同步的机会。
- **响应带 `CSP: sandbox`**（与 `/api/fs/raw` 同一条）。即便将来 PDF 阅读器出了
  脚本执行类漏洞，它拿到的也是不透明源。

## 4.28.1.1 PDF 由 **pdf.js 画到 canvas**，不用浏览器自带阅读器

这一条是用**真机实测**换出来的：移动端（飞牛 App 的 Android WebView）上，引擎转出来的
PDF 中文**整段空白**，有时还会触发浏览器的「下载 PDF」。

### 根因：引擎导出的 PDF 用了「简单 TrueType + 自定义单字节码」

```
/Type/Font/Subtype/TrueType/BaseFont/CAAAAA+DroidSansFallback
/FirstChar 0 /LastChar 30        ← 单字节、自定义码（不是 Unicode）
/ToUnicode 65 0 R                ← 真值只在这里
内容流: /F2 11 Tf <0506070809...> Tj
字体 cmap: U+4E2D → 字形 7109 (Unicode 才有)
```

字符码 `0x01-0x1E` 在字体的 cmap 里**没有对应字形**。各渲染器的行为：

| 渲染器 | 结果 | 为什么 |
|---|---|---|
| 引擎自带 pdfium（`dsoffice render`） | ✅ | 回退读 `/ToUnicode` |
| 桌面 Chrome / Firefox / Safari | ✅ | 回退读 `/ToUnicode` |
| pdf.js | ✅ | 回退读 `/ToUnicode` |
| **Android `PdfRenderer`** | ❌ 中文全丢 | **只按字体 cmap 查字形** |

英文恰好没事（`0x41` 在 Unicode cmap 里就是 `A`），所以症状是「中文不见了、英文还在」。
**这是上游引擎的导出缺陷，我们改不了它**（那是 LibreOfficeKit 的 PDF 导出过滤器）。

### 结论：谁读 `/ToUnicode` 用谁

`OfficePdf` 用 **pdf.js 把 PDF 画到 canvas**（`lib/pdfRender.ts`）：

- **不要再改回 iframe + 浏览器自带阅读器**。桌面浏览器没问题，Android WebView 会让
  用户看到空白，且**没有任何报错**（iframe 自己也不报）。
- **也不要再靠 `navigator.pdfViewerEnabled` 检测**：Android WebView 根本不实现这个属性
  （返回 `undefined`），上一版按「undefined 当有阅读器」放行，正好漏到空白那一支。
- 顺带解决的两件事：blob URL 在部分 WebView 里会被当成下载；画到 canvas 之后没有
  任何导航。
- **代价：文字不能选中**。这是明确取舍（能看全 > 能选中）；要复制文字时下载原文件。
  别为了「能选中」把它改回 iframe——那等于把中文空白装回去。

### pdf.js 的接入口径

- **走 `pdfjs-dist/legacy/build/`，不走包根**。这不是「求稳」的偏好，是硬门槛差异：

  | 构建 | 最低浏览器 | 依据 |
  |---|---|---|
  | `build/`（包根） | Chrome / Android WebView **145**、Safari 26.2 | 直接调 `Map.prototype.getOrInsertComputed`（Baseline 2026-02），库里**不带** polyfill |
  | `legacy/build/` | Chrome / Android WebView **119**、Firefox **121**、Safari 17.4 | 自带 core-js（36 个模块），地板是 `Promise.withResolvers` |

  逐项剥离 API 实测（删一个 API 再跑一次完整链路 getDocument → render → cleanup →
  destroy）：legacy 的 core-js 会补 `getOrInsertComputed` / `fromBase64` / `toBase64` /
  `fromHex` / `toHex` / `Iterator` helpers / `Set` 集合运算 / `Promise.try`；
  **`Promise.withResolvers` 不在它的 polyfill 清单里**，剥掉就抛
  `withResolvers is not a function`——所以 119 是它的真实地板，不是推算。
  主构建在同样条件下直接抛 `getOrInsertComputed is not a function`（145 以下的
  WebView 就是这样）。

  **`structuredClone` 与 `AbortSignal.any` 也不在 legacy 的 polyfill 清单里**（上一版
  这条写错了）。它们没把地板抬高，是因为门槛本来就低：`structuredClone` 是
  Chrome 98 / Safari 15.4，`AbortSignal.any` 是 Chrome 116 / Safari 17.4——都 ≤ 119；
  而且实测同时剥掉这两个 + `getOrInsertComputed` + `fromBase64/toBase64`，
  只留 `withResolvers`，完整渲染链路仍然 OK（它们分别只在标注编辑器、打印存储、
  `RendererWorker` 的字体克隆、`TouchManager` 上用到，都不在「打开一份 PDF 并画一页」
  这条路上）。**别因为这条就以为它们是安全的**：哪天接了批注/表单/触摸手势，
  这三个就重新变成硬门槛了。

  另有一条版本差异值得记着：pdf.js **5.7 的 legacy 连 `withResolvers` 都补**（带
  `es.promise.with-resolvers` 这个 core-js 模块），6.x 的 legacy 少了这一个模块。
  所以从 5.7 升到 6 时，「换 legacy」是必须做的事，不换就等于把地板从 145 以下
  直接抬到 145。

- **库与 worker 必须同一档**：`legacy/build/pdf.mjs` 配 `legacy/build/pdf.worker.min.mjs?url`。
  混着用等于让两边对同一份 API 基线做不同假设。改一处就两处一起改。
- **体积代价**（实测产物）：入口 `assets/pdf-*.js` 500KB（gzip 153KB，主构建是
  444KB/134KB）、worker `1.33MB`（主构建 1.27MB）。
- **懒加载**：`lib/pdfRender.loadPdfjs()` 只在第一次打开 Office 文档时 import，
  worker 走 Vite 的 `?url` 打成独立文件（**不要内联**进主 chunk）。
- **字节要拷一份**：pdf.js 会把 `ArrayBuffer` **转移**给 worker，转移之后调用方手里
  那份就是空的。`openPdf` 里 `bytes.slice(0)` 就是这件事。
- **别引 cmaps / standard_fonts**：引擎的 PDF 自带字体子集，`useSystemFonts: false`
  即可，不必把 2.5MB 的 cmaps 打进产物。
- **`render()` 传 `canvas` 而不是 `canvasContext`**：6.x 里 `canvasContext` 只剩
  「向后兼容」的地位，而且传了它就必须把 `canvas` 显式置 null。`renderPage` 传
  `{ canvas, viewport }` 即可；自己铺白底那一步仍然要留着（`background` 默认不填）。
- **宽度量到 0 就不要画**：`renderPage` 拿 0 去算会退回 `scale = dpr`，画出一张
  35×45 的缩略图，界面看起来像「每页一条白线」（实测）。所以量不到就等下一帧再量，
  `renderPage` 自己也直接报错而不是画一张小图。

## 4.28.1.2 布局：一页一张 canvas 的三条硬约束

实测踩出来的，三条缺一条就变成「页面被压成一条白线」：

1. **每页必须 `shrink-0`**：外层是 `flex flex-col`，flex 子项默认 `flex-shrink: 1`，
   20 页会一起被压进一屏高度（实测每页剩 24px，canvas 的 470px 被挤成 45px）。
2. **页容器用 `w-full`，不要 `w-fit`**：`w-fit` 的宽度由子项（canvas 的 style 宽）决定，
   而 canvas 的宽又要按容器宽算——循环依赖，量到的是 0。
3. **外层 `FilePreview` 对引擎这一路**：既不能 `overflow-auto`（两条滚动条抢），
   也不能 `overflow-hidden`（20 页裁成一屏）。用 `flex flex-col` 把高度交下去，
   滚动由 `OfficePdf` 自己的根节点负责。

## 4.28.1.3 中文字体：不装就是整页豆腐块（装箱代码见 internal/officefonts）

**这一条是本功能最大的坑，而且引擎自己会说谎。**

### 症状

半页中文全变成 `□`，而引擎的 `missingFonts` 是**空的**。实测一份 .doc 申请表：
`dsoffice render` 出的 PNG 与 `convert` 出的 PDF 都只有 `DejaVuSans`，
一个中文字形都没有。

### 为什么 `missingFonts` 会说谎

它只检查**文档声明的字族名能否解析到某一个字体**，不检查那个字体有没有中文字形。
这份文档写的是 `宋体` / `楷体`；`fc-match 宋体` → **DejaVu Sans**（没有中文），
引擎认为「已解析」，于是 `missingFonts: []`。所以**不要拿 `missingFonts` 判断
「中文能不能显示」**——它不能回答这个问题。

### 为什么系统里没有中文字体

NAS 镜像通常只带 `Droid Sans Fallback`（实测 `fc-list :lang=zh` 就这一行），
而它是 2016 年的版本、覆盖 GB2312 量级。文档要的宋体/楷体/微软雅黑一个都没有，
LibreOffice 的替换链（`宋体→SimSun→Noto Serif CJK SC→…`）也全部落空。

### 修法：托管 Noto CJK，用 `--font-directory` 交给引擎

`internal/officefonts` 负责下载 Debian 的 `fonts-noto-cjk`（56.6MB，OFL-1.1），
抽出四款字体放进 `CCWEB_OFFICE_DIR/fonts/<版本>/`，由 `officebin` 给**每一条**
`dsoffice` 子命令追加 `--font-directory`。装完实测 79.6MB / 6.6 秒。

几条不能改回去的口径：

- **必须走 `--font-directory`，不能改宿主 fontconfig**。引擎每次调用都生成一份
  私有 `fonts.conf`，源码注释写明「不声明字体目录，宿主字体被排除」——实测
  `~/.config/fontconfig/fonts.conf` 加映射完全不生效。
- **必须把 SC face 从 TTC 里抽出来单独放**。TTC 里 5 个 face（JP/KR/SC/TC/HK）
  共享同一套 CFF，只有 cmap 不同；引擎选 TTC 时取第一个（JP），而
  `--initial-font-family` / `--font-fallbacks` / `LANG=zh_CN` **都纠正不了**
  （三种都实测过）。结果是「中文能显示，但字形是日文的」——「直」「骨」这类字
  写法不同，肉眼很难当场发现。抽成独立 OTF 之后引擎只有一个选择，实测选中
  `NotoSansCJKsc` / `NotoSerifCJKsc`。
- **TTC 头只有三样**：`ttcf` + version + numFonts(偏移 8)，**偏移数组从第 16
  字节开始**。按 `12+4*numFaces` 算起点会跳到偏移表中间，抽出来的是别的 face
  （实测 face 2 抽成了 TC）。抽取只重排表目录、不重算 `head` 的
  checksumAdjustment——FreeType/fontconfig/LibreOffice 都不校验它。
- **装完要核对字族名**（`verifyFamilies`）：face 下标写错或上游换了顺序时，
  引擎会静默用日文变体，而这一步是唯一能挡住它的。
- **四款都要**（Serif/Sans × Regular/Bold）：缺 Bold 时 LibreOffice 会合成伪粗体
  （笔画发胖、字形变形），比缺字体更像「排版坏了」。
- **字体安装失败不让引擎安装失败**：引擎本身是好的（英文文档、转格式都能用）。
  字体状态单独报（`OfficeStatus.fonts`），设置页据此给「补装」的提示。
- **npm 上的字体包不能用**：`noto-serif-sc` 是 707 个 woff2 切片，LibreOffice
  不认。Debian 的 `fonts-noto-cjk` 才是 OTC 合集。

### 踩过的回归：字体参数不能给 `capabilities`

第一版把 `--font-directory` 统一追加到**每条** `dsoffice` 命令，结果整个 Office 功能
当场不可用：界面显示「运行时文件都在，但引擎启动失败——这台机器缺它依赖的系统库」，
而引擎本身好好的。

原因是 `capabilities` 的参数校验是严格的：

```
$ dsoffice capabilities --json --font-directory /path
{"code":"failed","error":"capabilities accepts only --json."}
```

而**自检（`selfTest`）走的正是 `capabilities`**，它一失败就把 `backend` 置成
`"unavailable"`，`Ready()` 跟着变假——于是 `/api/fs/office` 回 503、设置页红条，
看起来像「引擎坏了」。

所以 `fontArgs(subcommand)` **只对 `render` / `convert` / `recalculate` 生效**，
其余子命令（含 `capabilities`）一律不加。`officebin_test.go` 的
`TestFontArgsOnlyForLayoutSubcommands` 钉住这条——改回去会立刻红。

判据：**新加任何全局 CLI 参数，先确认 `capabilities` 接不接受**。它的错误文案会
把「参数不对」说成 `code: failed`，而调用方（自检）只看到「引擎起不来」。

### 踩过的回归二：缓存键少了字体版本

字体装好、自检也恢复了，**界面上还是豆腐块**，而命令行直接跑引擎是好的。

原因：缓存键只含「文件内容指纹 + kit 版本 + 引擎版本」，**不含字体**。字体装上之前
转出来的那份 PDF（只有 DejaVuSans）已经落在 `office_preview` 缓存目录里，装上字体
之后同一个文件仍然命中它，于是永远显示旧结果。

```
旧键: <路径sha>-<大小>-<mtime>-0.2.5-0.2.4        ← 豆腐块
新键: <路径sha>-<大小>-<mtime>-0.2.5-0.2.4-20240730+repack1-1
```

**加了字体版本**（`FontProvider.Key()`：装了就返回 `PackageVersion`，没装返回空 →
记 `nofont`）。

判据：**凡是「输入之外还能改变产物」的东西，都必须进缓存键**。目前有四个：文件内容
指纹、kit 版本、引擎版本、字体版本。以后再引入影响渲染的东西（例如自定义样式模板、
不同的 dpi 档位），同样要进键——否则症状就是「代码明明修好了，界面上还是老样子」，
而这种症状最难归因。

`officepreview_test.go` 的 `TestCacheKeyIncludesFontVersion` 与
`TestConvertBypassesStaleFontCache` 钉住这条。

### 遗留（已知未做）

- 生僻字：Noto CJK 覆盖 GB18030 主体，极少数人名用字仍可能缺。判断「还剩不缺」
  不能信 `missingFonts`，得自己比字形覆盖——目前没做，遇到时下载原文件。
- 模型自己装字体（MCP 写接口）：**没有做**。预置之后剩余场景极少，而多一个可写
  工具就多一条攻击面、还要审字体许可。

## 4.28.1.4 缓存回收：三条规则缺一条就会「永远不清」

预览缓存（`CCWEB_OFFICE_PREVIEW_DIR`，与运行时目录**分开**）的回收有三条独立规则：

| 规则 | 触发 | 口径 |
|---|---|---|
| 年龄 | **启动时** + 每次转换成功后 | 30 天没被访问的条目直接删（`cacheMaxAge`） |
| 总量 | 每次转换成功后 | > 256MB 时按 mtime 从旧到新削到 192MB |
| 卸载 | 设置页「删除运行时」 | 清空整个缓存（`Clear()`） |

**三条缺一条就会出问题**，都是实测撞到的：

- **只有「总量」不够**：它只在「又转了一次」时才跑。用户看完一份文档、之后再也没开过
  Office 文件的那台机器上，缓存**永远不清**；而失效条目（文件被删/改名、引擎或字体
  升级后的旧键）恰恰产生于「之后不再使用」——它们再也不会被命中，也没人删。
  所以加了启动时的 `Trim()` 与年龄维度。
- **年龄不受总量影响**：过期就该走，哪怕目录还很空。反过来（只在超总量时才看年龄）
  等于什么都没做。
- **卸载必须清**：缓存目录是 `CCWEB_OFFICE_PREVIEW_DIR`，**不在 `CCWEB_OFFICE_DIR` 下**，
  `officebin.Remove()` 删不到它。引擎没了之后那些 PDF 只剩占地方——用户会疑惑
  「我都卸载了，怎么还占着几个 G」。

其他口径：

- **十分钟宽限优先于年龄**（`recentCutoff`）：网关拿到的只是一个路径，可能还没 `open`。
  刚写进去的条目一律不动。
- **`keep`（本次写入的键）永不删**：它可能是全新的，访问时间回拨不了。
- **只碰 `.pdf` / `.json` / `job-*`**：用户手工放进缓存目录的别的东西不替人删。
- 残留的 `job-*` 目录（崩溃 / 取消留下的）在每次 `Trim` / `trimCache` 里顺手收掉。

## 4.28.1.5 MCP 工具的临时产物：目录名不能落在「版本目录」那一层

`mcp-office` 的 render / convert / recalculate 都要一个临时父目录（`mcpoffice.go`
的 `tempRoot`）。老版本把它建在 `<OfficeDir>/office/tmp`，而
`officebin.staleVersions()` 的口径是「`office/` 下所有名字不等于当前版本号的目录
都是升级留下的旧运行时」——于是：

- 设置页 MCP 卡里冒出一句 **「旧版本 tmp 的运行时仍占着磁盘」**；
- 模型每生成一份文档（`office_create` 之后必然跟一次 `office_render`）就复现一次；
- 「清理旧版本」按钮上写着 `tmp`，点下去还会把模型刚渲染出来的图删掉。

根因是**两个不相干的东西共用了一层目录**：`office/<版本>/` 是「装了什么引擎」，
而临时产物跟版本无关。修法两条，缺一条都不算修好：

| 动作 | 口径 |
|---|---|
| 换位置 | 临时父目录改成 `office/.tmp`（`ScratchDir()`）。**带点是判据**：`staleVersions` 跳过点开头的名字 |
| 加回收 | `PruneScratch(24h)`，在 `runMCPOffice` 启动时调一次 |

**回收不能做成「用完就删」**：`convert` / `recalculate` 的输出是**要交给模型的
临时文件**——它得用 shell `cp` 到目标位置，而我们看不到那次 cp。所以按年龄删，
阈值一天（模型可能几轮对话之后才回来取那份 PDF）。

**回收也不能放进 `officebin.Open`**：主进程也调 `Open`，在那里清理会删掉某个
正在跑的 `mcp-office` 进程刚写好的目录。放在每个 `mcp-office` 进程启动时刚好
——每次 claude 会话拉起一个，频率合适，也不用单开定时器；年龄阈值保证并发的
多个进程之间不会互删。

`officebin_test.go` 的 `TestLegacyScratchDirIsNotAVersion`（tmp 不算版本、
`PruneStale` 不删它）与 `TestPruneScratchKeepsFreshDirs`（新鲜的必须留着）
钉住这两条。

## 4.28.2 前端要点

- **PDF 用 blob URL，不用 `?token=` 当 iframe src**：那条接口要读响应头，而 token
  挂在 iframe 地址上会留在历史与 `Referer` 里。blob 地址只活在那个组件的生命周期内
  （`urlRef` 里存，换文件/卸载时 `revokeObjectURL`）。
- **`/api/fs/office` 的探测只做一次**（`useOfficeEngineStore.probe` 的幂等）。
  `backend` 为空（自检还没跑完）时**当作可用**：让第一次转换去试，比在这里猜
  「可能不行」更准——猜错的代价是用户被迫看一份残缺的内置解析结果。
- **`OfficePdf` 是 `lazy` 的**：它很小，但和三个解析器同一套懒加载纪律（右侧栏的
  内容不该进首屏包）。
- **不要用 `vi.stubGlobal("URL", {...})` 打桩**：vite 的模块加载器自己也用
  `new URL(...)`，整个换掉之后每一个动态 import 都炸成 `URL is not a constructor`。
  只 `vi.spyOn(URL, "createObjectURL")`。
- **引擎可用时不要再走 `/api/fs/blob`**：那条路会把整份 zip 读进内存（32MB 上限），
  而引擎那一路的字节在服务端就变成了 PDF（一份 30 页的演示文稿 30KB）。
- **引擎渲染的底栏一律不放**（页数、「完整渲染」、缺字体、下载）：页数在画出来的
  页面里一眼就有，缺字体不影响能否阅读（PDF 内嵌了字体子集——实测字形是对的，
  只是字形与 Word 里的不同），下载在文件树菜单与顶栏本来就有。底部那条窄带占的是
  正文的行数。**别再把它加回来**。

## 4.28.4 表格预览（`lib/xlsx.ts` + `preview/SheetTable.tsx`）

表格是唯一「必须能在侧栏里当表读」的格式，所以它的口径与另外两类不同：不追还原
版式，追**读数不出错**。这一节记的都是「看起来没问题、实际读错」的坑。

### 解析层

- **1904 日期系统必须读**（`workbookPr@date1904`）。Mac 版 Excel 的老默认把序列号
  基准挪到 1904-01-01；漏读的症状是这类文件里**每个日期都偏 4 年 1 天**，且不报错。
  `formatExcelDate(serial, date1904)` 的第二个参数就是它。
- **数字格式代码要真的求值**（`lib/numfmt.ts`）。只判「是不是日期」、其余 `String(num)`
  的话，`¥1,234.50` 会显示成 `1234.5`、`12.5%` 会显示成 `0.125`——**金额与百分比列
  的量级整个读错**，而表格看起来完全正常。内置编号表（`BUILTIN_NUM_FORMATS`）与
  自定义 `<numFmt>` 都要读，`General` 与空串是同一件事。
- **隐藏行列不画，但合并区域/图片盖住的要留**。隐藏是「作者在 Excel 里折叠起来了」，
  合并与图片是「这块地方有内容」——只按 `hidden` 剔，一张合并了隐藏行的表会把标题
  整条弄丢。`keptColumns` / `keptRowIndexes` 里那份 `pinned` 集合就是这条。
- **列号映射不能丢**（`XlsxSheet.colNumbers`）。空列被剔掉之后网格下标 ≠ Excel 列号，
  列字母表头与「C12」这种坐标必须按 `colNumbers` 报，拿下标 +1 会报错列名。
- **边框要按文件画**。一律画同一条细线等于把分区抹平：「表头下面一条粗线」是结构
  信息，不是装饰。`BORDER_WIDTH` 把 OOXML 的 13 种线型折成 1/2/3 三档。
- **图表 / 形状 / 条件格式要报**（`XlsxDoc.hidden`）。静默丢弃等于骗人：用户在 Excel
  里看到一片标红，这里只有素净的格子，不说一声就会以为「表就长这样」。判定按**关系
  文件真的指向什么**（`xl/charts/` / drawing 里的 `chart` / `sp`），不能只看有没有
  `<drawing>`——只放了一张截图的工作簿会被误报成「有图表」。
- **尾部空值要按行裁**。剔完列之后 `rows` / `kinds` / `styles` 三个数组必须按**同一个
  长度**切（`widths` 取三者共用），否则样式会整体错位一格——错位不报错，只是配色
  全跑到隔壁列。

### 渲染层

- **sticky 只对真正的滚动祖先生效**。`SheetTable` 那层**不能**带任何 `overflow`：
  CSS 里给一个轴设 `auto` 会让另一个轴从 `visible` 变成 `auto`，于是中间这层成了
  「纵向滚动容器」——但它自己不滚（高度由内容决定），表头**完全不钉**（实测滚 400px
  后表头跑到视口外 301px 处）。滚动交给 `FilePreview` 的 `dsh-scroll overflow-auto`。
- **冻结的行必须给数据格也加 sticky**，不能只加在行号 `<th>` 上：行号钉住了、数据格
  照旧滚走，看起来是「行号停在那儿、内容全跑了」（实测）。
- **冻结格要自带不透明背景**：`sticky` 只是换个位置，不会自带背景，下面的内容会透上来。
- **表头高度必须锁死并与 `HEAD_ROW_HEIGHT` 一致**。表头是 `text-[10px]` + `py-0`，
  自然高度 15px；冻结行的 `top` 是拿常量算的，差 3px 就是「冻结的第一行被表头压掉
  半截」，看起来像渲染 bug。所以表头 `style` 里显式写了 `height`。
- **`#.##` 的整数 `#` 是「有才显示」**：0.5 显示成 `.5` 而不是 `0.5`。这是 Excel 的
  行为，但和 `0.00` 的直觉相反，`numfmt.test.ts` 钉住了它。

### csv / tsv

- **走 `/api/fs/file` 的文本，不走 `/api/fs/blob`**。后端那边已经做过 UTF-8 校验与
  1MB 截断；非 UTF-8 的 CSV 会被标成二进制，界面如实说「这是二进制文件」。把乱码
  摊进表格是最难解释的症状——看起来像「文件坏了」，实际只是编码不对。
- **不做类型推断**：`007` 是编号不是数字，`1-2` 是区间不是日期。`classify` 只决定
  **对齐**，从不改值；带前导零的一律当文本。
- **与 xlsx 共用 `SheetTable`**。另写一份渲染会立刻出现两套口径（一个修了列字母
  表头、另一个没修），而「读表」这个动作在两种格式上是同一件事。

## 4.28.3 排障

- 「明明装了引擎，预览还是内置解析」：看 `/api/office` 的 `backend`。
  `unavailable` = 自检起不来（多半是缺系统库），`""` = 自检还没跑完。
  自检每次进程启动重跑一次（不落盘：读一份可能是别的机器写的结论更不可信）。
- 「提示缺字体」：看一眼 `fc-list :lang=zh`。引擎用系统字体，容器里只有
  Droid Sans Fallback 时中文能出来、字形与 Windows/Mac 上不同。
- 「转换很慢」：实测冷启动约 1 秒、20 页 docx 约 4.6 秒、30 页 pptx 约 5.9 秒。
  第一次打开总要有这一次；之后命中缓存是几十毫秒。网关超时 2 分钟。
