# 动画、设置页与移动端适配

> 从 frontend/AGENTS.md「不可破坏的约定」拆出（规则 9、10、11、12、22、23、25、26、27）。每一条都已在代码里修好——**别改回去**。

9. 强调色是陶土色 `#D97757`，统一用 `bg-brand/text-brand/border-brand`。

10. 移动端输入区必须保留底部安全区；设置页底部操作栏同样要留安全区。
    **凡是移动端落在屏幕最下沿的一条横栏都要留**：输入卡、设置页底部按钮行、侧栏底部
    操作区，以及 `TerminalView` 的终端状态底栏（它在右侧栏里，用的是
    `pb-[calc(var(--ccweb-safe-bottom)+4px)]` + `md:pb-1`，理由见 10.1）——它贴着屏幕
    下沿，不留的话 Home Indicator 直接压住「已连接 / shell / 目录」这行字（iPhone 上截图
    复现过）。`env()` 在桌面端为 0，别靠 `@supports` 猜。
    **底部横栏统一读 `var(--ccweb-safe-bottom)`，不要写 `env(safe-area-inset-bottom)`**：
    这个变量默认就是 `env(safe-area-inset-bottom, 0px)`，另外还要由两处 JS 判定改写
    ——`md` 以上右侧栏清零（见 10.1）、软键盘弹起时全站清零（见 10.2）。直接写 `env()`
    的横栏这两条都吃不到。
10.1 **右侧栏里的那份安全区读 `--ccweb-safe-bottom`，并且在 `md` 以上一律复位**
    （`FilesPanel` / `GitPanel` / `FileTabPanel` / `SubagentPanel` / 两个表格预览 /
    `TerminalKeybar` / `TerminalView` 状态栏都已经是 `pb-[calc(var(--ccweb-safe-bottom)+8px)]`
    这一族）。
    理由：那份留白的前提是「面板底边就是屏幕底边 **且** 设备真有一条压住内容的
    小横条」，平板上两条都不一定成立：
    - 停靠态（`docked`，视口 ≥ `DOCK_MIN` = 1000px）那一栏底下是应用自己的画布，
      屏幕底边在 `<aside>` 外面；
    - 平板（≥ 768px）上 `env(safe-area-inset-bottom)` 报的常常不是 Home Indicator，
      而是宿主 / WebView 自己的下边距（实测飞牛宿主里 45~50px）。浮层抽屉在平板上
      只有 460px 宽、盖在对话区上，用户看不出它跟屏幕底边对齐——那截留白就只是
      Git 底栏下面的一块空地（横屏竖屏都报过）。
    所以右侧栏的判据与**全站其它底部横栏统一成一条**：`md` 以上一律复位（左栏
    `md:pb-2`、对话区 `md:pb-4`、对话框页脚 `md:pb-3` 一直如此，右侧栏当年
    「不按断点复位」，成了唯一的例外）。落地只有两处：`RightSidebar` 在 `<aside>`
    上写 `data-right-dock`，`styles.css` 里 `@media (width >= 48rem) { [data-right-dock]
    { --ccweb-safe-bottom: 0px } }`。手机（< 768px）仍是全屏抽屉、面板底边真的贴着
    屏幕底边，那时照旧留 inset。
    **别再把判据往下发**：七个组件各自判宽度，症状是「只有一个面板还空着」。

10.2 **软键盘弹起后底部安全区必须归零**（`lib/keyboardInset.ts` + `styles.css` 的
    `:root[data-keyboard-open="true"] { --ccweb-safe-bottom: 0px }`，`main.tsx` 里安装）。
    原因：键盘弹起后 Home Indicator 已经被键盘盖住，可 WebKit 仍然把
    `env(safe-area-inset-bottom)` 报成 34px，输入框下方与键盘顶边之间就凭空多出一条
    白带（iPhone 飞牛 App / Safari 截图复现过）。`env()` 是运行期取值、覆盖不掉，只能由
    JS 判定后把变量归零。判定口径：
    - 只有可输入控件（textarea / 文本类 input / contenteditable）聚焦时才考虑键盘；
    - 视口高度比无症状基线矮 ≥ 120px 才算弹起；收起看两条：回到距基线 ≤ 60px 以内，
      或比弹起期间的最低点回升 ≥ 100px（滞回，避开浏览器工具栏伸缩；回升那一条不依赖
      基线，工具栏把闭合高度挪走几十像素也照样能收起）；高度取
      `visualViewport.height * scale` 与 `window.innerHeight` 的较小值（乘 scale 抵消
      捏合缩放，取较小值同时覆盖「视口随键盘缩小」与「宿主直接把 WebView frame 缩到键盘
      上方」两种宿主；iOS 10 起键盘不以 `window.innerHeight` 的形式反映，靠的是
      `visualViewport`）；
    - 收起不能只看 `focusout`（Android 返回键能在输入框仍聚焦时收键盘）；反过来
      `focusout` 时视口仍明显矮于基线要保留原基线（焦点在两个输入框之间切换会先失焦
      再聚焦，此刻把矮高度记成新基线就再也认不出键盘）。

    **新加落在屏幕最下沿的横栏必须读 `var(--ccweb-safe-bottom)`**，否则 10.1 和这一条
    都管不到它。

11. 不要加呼吸灯/无限 pulse 动画；状态点用静态圆点，流式光标也不闪烁。
    循环动画只有**三处**，都是「正在干活」的语汇，不是装饰，且都必须在
    `prefers-reduced-motion: reduce` 下停住：
    ① 对话「进行中」的进度环（`common/StateDot` 的 `ongoing`：1.5s 匀速旋转 + 弧长呼吸，
       对齐 DSH 的 StateDot），停成静态弧；
    ② 回合计时行左边的**翻书**（`common/BookLoader`：右页翻到左页上，全程 1.14s，
       之后静止 3 秒；5.2s 一个周期），停成翻开的书那一帧。
    ③ **首屏加载页「正在连接服务」末尾的三颗点**（`common/LoadingDots`：1.2s 一轮，
       每颗错开 200ms），停成静态的「…」。
    **翻书为什么不算破例**：它一页翻完有 3 秒完全静止，与「一直在动的呼吸灯」是两种东西；
    而它只能放在空间够的位置——16px 以下翻页过程辨认不出来，所以侧栏对话行与子代理列表
    那两个 9px 的位置仍然用进度环，不要把 BookLoader 塞过去（见那条规则的注释）。
    **翻页要翻到左页**（`scaleX(1) → 0 → -1`）：停在书脊就淡出等于动作永远做不完；
    落点与左页逐像素重合，落地之后才收不透明度，看不见淡出。三片页同色同透明度。
    **书脊是常驻的第三条线**（`BOOK_SPINE`，不由翻动页代替）：两页只在上下两端相接，
    不画它书脊处就是一道贯穿的缝，翻动页立起来那一帧才临时冒出竖线——看起来是
    「翻页时忽然多一根棍」（用户截图报过）。端点用圆头与两页接缝重合，静止轮廓不变。
    **三颗点必须是步进、不是渐变**（`steps(1, end)`）：渐亮渐暗的三颗连起来就是一颗在
    喘气的灯，正是这一条禁止的形态；而且它们的文案**不带省略号**——点由组件给出，
    再写「…」就成了四个点。减动效时三颗点都满不透明（停在「一颗都不亮」等于让那句话
    失去标点）。
    新增任何循环动画前先想清楚：它表达的是「正在干活」，还是好看？
    **新对话页的人像点阵不算第四处**（`components/chat/HeroDotsBackdrop`）：
    它走的是**完整生命周期**——延迟 1.2s → 渐入 1.1s → 停留 2.4s → 渐出 1.1s
    → **从 DOM 移除**（`HERO_DOTS_LIFE`）。也就是说它根本不常驻：播完页面上只剩
    标题与输入框。`prefers-reduced-motion` 下不播过渡（延迟后直接出现、随后直接消失）。
    静止页面上放循环动画就是呼吸灯，这条规则没有为它开口子。
    - **节奏只有一份真源**：时间写在上面的 JS 常量里，渐入 / 渐出的**时长**经
      CSS 变量 `--hero-fade-in` / `--hero-fade-out` 传给 `styles.css` 的
      `transition`。不要改成 keyframes——那要把「延迟 / 渐入 / 停留 / 渐出」四段
      都写死在百分比里，改一个时长就得连百分比一起算。
    - **整幅的浓度走 `.hero-dots` 的 `opacity`，单点的覆盖率走 `fill-opacity`**：
      两个不同的属性，所以逐点动画不会把覆盖率冲掉。混用同一个属性时，
      淡入会把边缘的柔化一起抹平。
    - **点阵是「一张立绘转出来的」，不是手画的几何图形**（`lib/heroDots.ts` +
      `lib/heroDots.data.ts`）：整幅图缩到 400px 宽后逐像素取「离白多远」当覆盖强度，
      按 1.9 的网格做 3×3 覆盖率采样，覆盖量量化成 8 档、每点 3 bit。
      **颜色全部丢掉**（运行时只用 `--c-brand` 画圆点），所以换主题不需要重采样。
      重新生成的步骤见 `scripts/README.md`。
    - **不能用二值 alpha**：立绘是白底、衣料是米白，两者亮度只差十几个点，
      判「不透明」会把整条裙子连同背景一起吃掉。
    - **点距必须小于最细结构的宽度**（这里是头宽 16 → 步长 1.4–1.9）：
      步长再大，头部的椭圆会被采样成方块（试过 2.5，放大看是一个矩形）。
    - **数据是一个模板字符串，不要用 `+` 拼接**：base64 里本身就有 `+`，
      按 `+` 切分会把数据切坏，而 `heroDots.test.ts` 钉住点数（2959）能立刻发现。
    - **跑完要真的移除**（`phase === "gone"` 时 `return null`）：2959 个 `<circle>`
      留在不可见的 SVG 里没有意义，而且新对话页随时会变成正常对话页。

12. 输入框 `+` 是**添加菜单**（`common/Menu` 的 `attachTo`：贴在输入卡上方、与它同宽且
    左右对齐、朝上长，不盖住输入框；高度只给通用上限的一半，命令多时面板内部滚动）：
    本地文件/图片、
    从飞牛选择、claude 指令（中文短说明见 `lib/labels.commandDescription`，未收录的回落
    CLI 原文）；
    " / " 仍由用户键入触发补全。从飞牛挑中的图片/PDF 走 `readHostFile`（`POST /api/fs/host-file`，
    后端只放行这两类）转成附件，其余类型只把路径写进消息——不要在前端读任意宿主文件。
    **没有 CLI 进程时技能用磁盘兜底**：`commands` 来自 `initialize` 回包，而进程只在
    发消息时起（`openConversation` 不 spawn），所以新对话页 / 刚打开的历史对话上 `init`
    是空的。这时 `visibleCommands` 的第三参用 `GET /api/skills` 读到的磁盘技能
    （store 的 `diskSkills[cwd]`，按 cwd 缓存，`ChatPane` 在 `init === undefined` 时拉一次）。
    判据是 `undefined`（没有回包）vs `[]`（CLI 说一条都没有：极简模式、或
    `skillOverrides` 全关）——后者不能拿磁盘补，那会列出点不动的行。
    **`/` 补全与 `+ → 指令` 是同一份 `commands`，不能各自过滤**：菜单本身就是「这个会话
    有哪些指令」的答案，`/` 侧截断（曾经 `.slice(0, 8)`）会让人以为某条指令不存在，而
    `+` 菜单里明明有。匹配与排序在 `lib/commands.matchCommands`（前缀命中优先于子串命中，
    空查询给全部）；`↑↓` 选、`Enter` 填入、`Esc` 只关这一次，`Tab` 不拦（这里没有下钻）。
    **指令与技能分成两段**（`lib/commands` 的 `commandKind` + `sortCommands`，
    两个入口共用）：判据只看 CLI 回包里的 `builtin` 字段——CLI 自己的 schema 写着
    「True when the command is Claude Code's own; absent for a command defined by a
    user, project, plugin or MCP server」，2.1.333 实测 `initialize` 里内置 52 条都带
    `true`、用户/项目技能 8 条一条都不带。**不要改按描述后缀 `(user)` / `(project)` /
    `(plugin)` 判**：那些是 CLI 拼给人看的展示文案（`A3t()` 里拼的），`builtin` 才是
    协议字段。非内置那一档实际含用户技能 / 项目技能 / 插件命令 / MCP 提示词四种来源，
    **不继续拆**：CLI 只额外给了 `plugin` 一个字段，拆一半反而更难扫，菜单上统一叫
    「技能」（= 不是 CLI 自带的）。`commands_changed` 中途换列表走的是同一个构造函数
    （`Va()` 里的 `Pu()`），字段一致，**不需要第二条判据**，`lib/commands.test.ts` 有
    用例钉住。
    **同名不是一个要处理的场景**：装一个与内置同名的技能之后，回包只给**一行**
    （描述换成技能自己的、带 `hostLineRunsOwn`、不带 `builtin`），内置那条不再出现
    （2.1.333 实测）。schema 里 "Rows can share a name" 讲的是 schema 的通用能力，
    别照着它去做去重/下标化。
    分组**只改顺序、不改集合**：指令（白名单三条）在前、技能在后（与 DSH 一致，否则技能
    名字前缀一多就把 `/compact` 挤出一屏）；前缀命中仍然优先于子串命中，每组内部保持原顺序，
    所以「敲 `/co` 找 compact」的行为不变；只有一段候选时**不画**分段标题（多一行标题
    只是白占高度），分段标题同时给到 `ul` 的 `aria-label`（读屏拿不到那行视觉标题）。
    高亮按**名字**记而不是下标——敲字会让列表变短，下标一挪就落到别的指令上。
    **行首有图标 + 中文短名**（`components/chat/commandIcons.tsx` 与 `labels.commandLabel`，
    两个入口共用）：白名单三条各有一枚图标、短名写「压缩 compact」这样（中文含义 + 实际要
    敲的名字，对齐 DSH）；技能统一一颗星、**不配短名**——名字来自磁盘、随时装删，硬编映射
    必然过期，臆造的中文只会比原名更难认。英文界面不给短名（`/compact` 本身就是英文）。
    **滚动跟随的 effect 依赖只许是 `highlight`**：`Composer` 的「候选变了回第一行」也必须
    按内容签名（`名字列表 join`）而不是数组引用——`ChatPane` 每渲染一次都现算 `visibleCommands()`，
    按引用做依赖就是「思维链每来一帧把菜单弹回顶部一次」（用户报的原现象）。
    **列表只许纵向滚**：`overflow-y-auto` 单独写时另一轴会被 CSS 算成 `auto`，长
    `argumentHint`（`[...]` 那种）一超宽整块列表就横着滚，必须显式
    `overflow-x-hidden`。行内是「指令名 `shrink-0` 永不截断 + 参数提示与说明
    `min-w-0 truncate` 吃剩余宽度」，不要给说明写死 `max-w-[55%]`——两段一起超宽时
    只会把文字推出可视区。
    **桌面截图要能直接 Ctrl+V**：textarea 的 `onPaste` 用 `lib/attachments.clipboardFiles`
    取文件（优先 `items.getAsFile()`，Safari/部分 Linux 的 `files` 是空的），有文件才
    `preventDefault`——纯文本粘贴必须原样交给浏览器。读成附件的路径与「+ → 本地文件」共用
    `addFiles`（**不再有类型或大小上限**，对齐 dsh）；截图常常没有文件名，用
    `withPastedName` 补成 `clipboard-<时间>.png`，别让附件芯片和模型看到的附件名变成空白。
    **`accept` 必须按平台给，Android 上只能写 MIME**（`lib/platform` 的
    `acceptForPlatform`）：用户报过「安卓上点『本地文件/图片』没有文件选择器，但拍照、
    录像、选图都正常」——这个组合把原因钉死在 `accept` 上。Android 把 `accept` 翻译成
    系统的 `type=` 过滤，MIME 能映射、**纯扩展名整段丢弃**；原来那份
    （`image/*` + 24 个扩展名）在 Android 上只剩 `image/*`，选择器里于是只有相册/相机、
    没有「文件」入口。iOS 与桌面的扩展名是有效的，别一起改掉。
    **但附件选择器现在整个不设 `accept`**（用户报「无扩展名的文本文件选不到」）：
    那份桌面白名单让 `manifest` / `Dockerfile` / `Makefile` / `.gitignore` 这类文件在
    选择器里根本不出现，切到「所有文件」选中之后又被「不支持的文件类型」拒掉。
    无扩展名文件在 `accept` 里**没有可写的匹配项**（补扩展名补不出来），只能整体放开；
    放开之后 Android 那条坑也顺带绕过去了——不设 `accept` 就是「全部文件」，「文件」
    入口天然存在。`acceptForPlatform` 现在只剩技能导入（只收 `.md`）在用。
    **类型判定因此不能只认扩展名**：`readAttachment` 先按名字/MIME
    （`classifyAttachment`），认不出再读前 4KB 按文件头嗅探（`sniffAttachmentType`：
    图片魔数 / `%PDF-` / 合法 UTF-8 文本），仍认不出就是 `"file"`。**不再拒收任何
    类型**（对齐 dsh：`saveFileStream` 无类型/大小上限）——压缩包、二进制、视频
    都收，`mediaType` 按扩展名猜 / `application/octet-stream`。嗅探时「控制字符」比
    「NUL 字节」更可靠：ELF 的 `e_ident` 里确实有 NUL，但 `\x7fELF\x02\x01` 这一段
    一个 NUL 都没有，只看 NUL 会把可执行文件当成文本。
    **不要再图省事给附件 input 加回 `accept` 白名单**：那正是「无扩展名文本选不到」
    的原因。技能导入的两个 `input` 同一个道理，且**Android 上不能挂 `webkitdirectory`**
    （WebView 不支持，挂上去选择器会退化成选不了东西）——那一档直接禁用按钮并给提示。
    **Android 上主动放弃「拍照」，只保证文件选择器能打开**（这是取舍，写下来是为了
    别有人再去「修」它）：相机入口在 Android 上不可靠，同一台设备三种环境三种结果
    ——系统浏览器里照片 + 文件都有、飞牛 App 的 WebView 里只有文件、别人的飞牛 App 里
    连文件都没有。`accept="image/*"`、`image/*;capture=camera`、独立 `capture` 属性
    都试过，在那台设备的 App WebView 里**一律只落到文件选择器**：`capture` 的语义被
    各家 WebView 改得面目全非，前端控制不了。
    所以只保留一个 input，**不要加 `capture`**：它救不回相机，反而可能把刚修好的
    「文件」入口挤掉（多 MIME / capture 会改变 Intent 的 type 与 EXTRA_MIME_TYPES，
    相机 provider 不匹配时文件入口也可能一起受影响）。
    用户要图片就在文件选择器里选——它本身就能选相册里的图，拍不了照不是问题。
    **file input 不能用 `hidden` / `display:none`**：元素退出可访问性树后，安卓 WebView
    与 iOS Safari 会切断 `click()` 的交互（点了没反应）。用视觉隐藏（`opacity-0` +
    零尺寸 + 绝对定位，用 `lib/platform` 的 `HIDDEN_FILE_INPUT`——**所有** file input
    都走它，分散定义迟早漏一个（输入框附件与技能导入各有一处，漏掉的那处就是
    「点了没反应」）。
    **附件里的图片缩略图是按钮，点开走 `ImageLightbox`**（同一份 `attachmentDataUrl` 拼
    data URL；内联图片没有工作区路径，所以不挂「在右侧栏打开」）。预览状态只存附件 id，
    从 `files` 里派生：删掉这条附件、或发送后 `files` 清空，预览自动关闭，不要另存一份快照
    自己记着关。非图片附件不摆预览按钮（点了只会看到一个文件图标）。
    **「设置 → 附件」的列表也吃同一份灯箱**（`AttachmentsSettings` 引 `chat/ImageLightbox`）：
    图片行的**图标 + 文件名是同一个按钮**（不是两个——同一行两个做同一件事的按钮，
    读屏要念两遍，点击目标也只有 13px 那点大），非图片行不摆。**字节按需取**——那条列表接口
    只回元数据（一页 25 张图各带 base64 就是几十 MB），点开时才 `GET /api/attachments?id=`
    拉一次、按 id 缓存；取不回来（404）时**不开空灯箱**，把原因摆到列表上方（与删除失败
    同一个位置），并且删除成功后要把该 id 的缓存清掉，否则再点开画的是那张已经删掉的图。
    别为这一页另抄一份预览弹窗：缩放步进、Esc、移动端居中会漂成两种手感。
    **发出去的图片在用户气泡里直接显示，并可点开预览**（对齐 DSH）：`store.sendPrompt`
    用 `userBubblePayload` 把附件拆成两半——图片进 `UserItem.images`，其余仍是正文里的
    「附件：名字」；`UserBubble` 画缩略图（按钮 → `ImageLightbox`），只发图片时正文为空。
    回放转录走 `lib/normalize` 的 `userImagesOf`：从 user 消息的 `image` block 取回
    同一批 base64 字节（没有文件名，补 `image-N.<ext>`），**只认 base64**——`source.type
    === "url"` 不内联（那会让界面去第三方拉图），退回一行「N 个图片/PDF」占位；认不出字节的
    image block 也必须保留这行占位，否则「只发了图」的消息回放时会整条消失。
    去重同样要认这种情况：只发图片时本地与回显的 `text` 都是空串，靠「两边都有 images」判定。

22. **危险权限模式必须标红 + 二次确认**：`dontAsk`（不询问）与 `bypassPermissions`（沙箱生效时
    叫「完全权限」，没生效时叫「跳过权限」，见下）会让命令不经审批直接执行，误点一次就已经跑完了。
    `lib/permissionModes.ts` 是唯一判定入口，下拉选项带 `danger`（触发器与菜单项都变红），
    切换前用 `askConfirm` 弹一句人话说明。新增设置权限模式的入口也必须走同一套。
    **`bypassPermissions` 有一档两名**：这档的名字取决于这台会话有没有沙箱。有沙箱时它确实
    「跳出沙箱」，叫「完全权限」名副其实；没沙箱时叫「跳过权限」——那时它给的只是「不再过审批」，
    名字若还写着「完全权限」，就是在说一件进程做不到的事。名字走
    `permissionLabel(mode, locale, sandboxEnabled)`，说明走
    `permissionModeHint(mode, locale, sandboxEnabled)`，确认框走
    `permissionModeWarning(mode, locale, sandboxEnabled)`：**三处都要收那个参数**，
    漏一处就是同一个菜单里两个名字并排。`sandboxEnabled` 取 `sandboxModesUsable` 的结果
    （开关开 **且** 依赖真的装上），与档位集合同一套判据。
    **权限模式菜单没有「空模式」**：`""` 与 `default` 在 CLI 侧等价（不传参数就是 default），
    以前并排列出「标准模式 / 默认模式」两项，既重复、选中空值还会让后端报「mode 为空」。
    **列哪些档位由沙箱开关决定**（`permissionModesFor` / `sandboxModesUsable`，见根 AGENTS 坑库
    [`4.27`](../../../docs/pitfalls/sandbox.md)）：沙箱开着时是「仅查看 / 工作区内修改 / 完全权限」，
    关掉退回原生那四档（默认 / 接受编辑 / 不询问 / 跳过权限）。
    **「自动审查」（`auto`）由「设置 → CLI」的 `auto_mode_enabled` 开关单独控制（默认关闭）**：
    开启后只加进**会话**权限菜单（`permissionModesFor(sandbox, autoEnabled)`），切换前弹确认
    （`requiresPermissionModeConfirm` / `permissionModeWarning("auto", …)`，它不使用沙箱）；
    **绝不能进设置页的默认权限菜单**，也不能成为新建会话默认值——默认权限走
    `defaultPermissionModesFor` / `defaultPermissionModeOptionsFor` / `resolveDefaultPermissionMode`
    （后端 `IsValidDefaultPermissionMode` 同时拒绝把 `auto` 写进默认权限）。开关关掉后，
    已选过 auto 的当前对话要如实显示它（与 `plan` 同一套「当前值补进选项」逻辑）。
    **「计划」两套菜单里都没有**（撤档的理由见 4.27）：它承诺的强制只读进程层面做不到。
    但 `resolvePermissionMode` / `permissionModeOptionsFor` 仍要认得 `plan`——老记录里可能
    还躺着它、CLI 也会自己报它，那时下拉要把它补进选项，否则 `Select` 拿不到选中项。
    当前值一律走 `resolvePermissionMode` 回落到**当前那一套**集合里——沙箱开关一变，
    老记录里的组合档就不在菜单里了，`Select` 拿到列表外的 value 会一个选中项都不显示。
    **每个选项带一句 `hint`**（`permissionModeHint`）：这几档单看名字分不清差别
    （「仅查看」与「工作区内修改」只在越界怎么处置上不同）。`Select` 的菜单高度估算
    因此要按「带 hint 的行更高」算（`ITEM_HEIGHT_WITH_HINT`），按单行算会让菜单朝下
    展开却装不下、末项被截进滚动区。
    **但 `hint` 只给「设置 → CLI」那一份**：输入框工具条上的权限菜单**一个说明行都不写**
    （对齐 DSH 的权限菜单），靠图标 + 名字表达。它每一轮都要打开一次，四个两行选项会把
    菜单撑成一屏；设置页那份是低频的、一次读完的，说明留在那里。
    **图标两个入口都有**（`common/PermissionModeIcon`，跟 `currentColor` 走、危险档位的
    红色由 `danger` 统一给），而且**是同一套映射**：两个入口里同一档必须是同一个形状，
    否则「仅查看」在两处看起来像两件不同的事。触发器那枚也跟着当前档位换（`leading`），
    不是写死一枚盾牌——窄屏折掉文本之后它是唯一的可见线索。
    `Select` 的 `option.icon` 因此是可选字段，`hint` 不在时菜单项就是单行。
    **两个入口都不写空模式那一条**（见上），**图标认不出的档位回落盾牌**：菜单里少一颗
    图标会让人以为那一行与别的不属于同一类。
    **模式是会话级实时切换，不是「新会话生效」**：claude 的控制协议有 `set_permission_mode`
    （实测 2.1.325 连进行中的回合也接受，从下一次工具判定起生效），所以菜单直接发
    `{kind:"permission_mode"}`。界面显示的当前模式**只认 CLI 上报的值**（`store.modes`：
    `session.state` 带来的 `system/status`，加上重连快照的 `info.mode`）——模型自己
    `ExitPlanMode`、回包被拒、进程重启换回默认模式，都只有 CLI 知道，界面自己记一份必然飘。
    但**要过 `foldReportedMode`**：CLI 只会报它认识的原生值（切到「仅查看」是 `dontAsk`），
    而那一档不在沙箱那套集合里；`wanted` 必须取这条对话自己的 `permission_mode`，
    不是全局默认（两者本来就允许不同）。
    没有活着的进程（会话已结束）时，切换只 `PATCH /api/conversations
    {permission_mode}` 落**这条对话**的记录（让它按这一档重开）。**绝不写
    `settings.permission_mode`**：那是「新建对话时默认用哪一档」，只有设置页
    「默认权限」那一行能动它——顺手写它会让「在一条对话里切一次档」变成「以后所有
    新对话都用这一档」（用户报的正是这个）。两处本来就允许不同。
    **草稿态新对话页 / 还没落元数据的空壳**既没有记录可 PATCH，也不写设置：那一次
    选择只作用于**这一次新建**，记在 `store.newChatPermission`，由
    `materializeNewChat` / `startSession` / `restartSession` 在起进程时作为
    `permission_mode` 带给后端（后端只在没有记录时采用）。判据用 `isNewChat`
    （空壳在列表里是有 id 的）；四个复位点都要跟 `newChatMode` 一起清回 `null`。
    **那一行在「设置 → CLI」页、紧挨着命令沙箱**（档位集合由沙箱开关决定，两行分开
    摆会让人在一个页签里找不到另一半），不在「通用」页。它改的是**当前开关对应
    那一份**：`permission_mode`（沙箱开）/ `permission_mode_no_sandbox`（沙箱关）
    两份各存各的，切开关不动任何一份（见根 AGENTS 坑库
    [`4.27`](../../../docs/pitfalls/sandbox.md)）。
    **切换动到沙箱时要重开当前这条会话**（`sandboxProfile` 指纹变了才算）：沙箱是进程
    启动参数，只发控制请求的话界面写着「仅查看」而进程仍能写。重开前要等那个 PATCH
    的回包，否则后端按**旧记录**把进程拉起来。
    **设置页那颗「命令沙箱」开关同理，但它动的是全部存活会话**（
    `store.applySandbox` → `POST /api/sandbox/config`，后端 `restartAllSessions`）：
    一个设置页开关写得比对话里那一档更"轻"没有道理——`saveSettings` 只写盘的话，
    界面写着「关闭」而正在跑的那几条照样免审批跑命令，而且权限菜单已经掉回原生那套，
    屏幕与进程说的相反。`CliSettings.changeSandbox` 先 `askConfirm`（说清重开几个、
    这一轮会中断），一条会话都没在跑时不问；部署页「安装」成功后也走它（有会话时同样
    先问，取消就只留着依赖装好、沙箱仍关着）。见根 AGENTS 坑库 [`4.27`](../../../docs/pitfalls/sandbox.md)。
    **「跳过权限」要求会话启动时带 `--allow-dangerously-skip-permissions`**
    （`process.Args` 里按版本探测后一直带；它只开能力、不会以 bypass 启动），
    没带的会话切过去会被 CLI 拒绝——后端现在已经等回包，错误会原样显示在对话里。
    **工具条窄了先折权限模式的文本**（对齐 DSH）：输入框工具条是 `@container` 容器，
    权限模式触发器在 `@max-[460px]` 下只留当前档位的图标 + 箭头（`Select` 的
    `labelClassName`，文本 `display:none`）。图标本身也按档位换
    （`permissionModeIcon(shownMode)`，不是写死一枚盾牌）——文本折掉之后，它是
    「现在是哪一档」唯一的可见线索。用**容器查询而不是视口断点**：工具条宽度由侧栏
    拖动/分屏决定，视口再宽也可能只有 360px。文本没了就得让 `aria-label` 带上当前模式
    （`权限模式 接受编辑`），否则读屏只剩「权限模式」三个字。

23. **左侧栏的「分组 / 排序 / 筛选」走 `lib/sidebarView.ts`**：分组（按工作区 / 按工作区树 /
    单列表）、排序（手动 / 最近更新）、筛选（隐藏已归档 / 全部 / 仅已归档）三种偏好存在
    localStorage（`ccweb-sidebar-view`），手动顺序存在 `ccweb-session-order`
    （按工作区路径分键，单列表用 `__flat__`）。手动排序的入口有两个：桌面拖拽 +
    会话「更多」菜单里的上移/下移（触屏没有拖拽）。视图偏好是**每台设备**的，不进后端。
    **搜索在工具条里就地展开**（对齐 DSH 的 section 头）：点搜索按钮后标题「工作区」与
    筛选 / 加号一起收起，输入框占满工具条，`Esc` 或「取消」关闭并清空查询。**不要另起
    一行放输入框**——展开的瞬间列表会整体下移，正在读的那一行跟着跳。工具条固定
    `h-9`（36px，DSH 的 `--workspace-toolbar-height`），展开与收起都不改变列表的起点；
    有查询词时 `wsReorderable` 为 false（列表被过滤，拖拽没有落点）。
    **整个侧栏（功能区 + 工作区区块）走同一个滚动视口**（对齐 DSH 的两段滚动行为）：
    滚轮/触摸先把功能区整体滚走，工作区工具条到达顶部后 `sticky top-0` 吸附，下面的
    列表继续滚。这是**单滚动容器**方案——不引入 DSH 的内层列表滚动 + `scroll-state`
    容器查询 + 滚轮接力（老 WebView 不一定支持 `scroll-state`，而单滚动链的手势天然
    连续）。五条别改回去：① 工具条要带**不透明** `bg-panel`，否则滚过去的行会从下面
    透出来；② 工具条右沿用 `mr-2` 让开 8px 滚动条槽（移动端是 overlay 滚动条，铺满
    整宽的 `z-10` 背景会把滚动条段整截盖住；`pr-1` 补回原 `px-3` 的右侧 12px 留白）；
    ③ 工具条自身**不能带上下 margin**（间距放在区块上），否则吸附时留缝；④ 搜索
    展开时工作区区块 `min-h-[100cqh]`（外层带 `[container-type:size]`），结果很少
    也不塌缩、把功能区重新拉回工具条上方；⑤ 列表不再是独立滚动容器，`wsListRef` 指
    外层视口（拖拽自动滚动与落点都只认这一个），落点按工具条底边起算，避免命中被
    吸附栏盖住的行。
    **拖拽的落点由行的上/下半决定**（`dropHalf`：上半插到它前面、下半插到它后面，
    `moveTo` 的落点就是提示线画的地方）：拖到哪一行，就在那一行的上沿或下沿画一条
    2px 强调色提示线 + 左端圆点（`styles.css` 的 `.side-drop-line`，对齐 DSH 的
    `dropBefore`/`dropAfter`）。三条边界：
    - **线只在真能落下去的行上画**（`canDrop`：同组、不是自己、置顶状态一致）。
      跨工作区、拖到自己、在置顶项与非置顶项之间都不给线——`pinnedFirst` 是最后一道排序，
      允许落位会变成「画了线却被拉回去」。
    - **落位只认真正的 `drop`**：拖到列表外松手或按 Esc 取消都不改顺序，
      提示线是预告而不是「已经插进去」。
    - **拖影自己造**（`lib/dragImage.ts`，对齐 DSH 的 `useRowDragPreview`）：浏览器默认那张
      截图在手机上会被缩小，看起来像把被拖的那行压扁了。我们在视口外挂一块与行同宽的
      不透明替身交给 `setDragImage`，`dragend` 时摘掉；拿不到 `setDragImage` 的 WebView
      静默回落到默认拖影。
    - **工作区行也能上下拖动排序**（本规则的后半段就是它的全部约定）：顺序存
      `ccweb-workspace-order`（每台设备，按 `path`），只在「按工作区分组」下生效——
      树模式的层级由目录路径决定，拖了也没处放；**有查询词**时列表被过滤，同样不启用
      （只是点开了搜索框、还没输入时列表没变，显示顺序与拖拽都照旧）。
    - **工作区拖拽不能用 HTML5 DnD**：iOS/Android 上 `dragstart` 根本不触发，而触屏
      上「拖动排序」是刚需。这里走 Pointer Events：鼠标按下后移动超过 6px 开始拖；
      **触摸必须先长按 800ms**（`WS_LONG_PRESS_MS`），长按前手指移动超过 10px 一律按
      「在滚动」处理，否则侧栏就没法划了。长按成功后给行 `setPointerCapture`，
      并在 document 上挂 `{ passive: false }` 的 `touchmove` 阻止滚动（React 的 touch
      监听是 passive 的，拦不住）。手写笔按鼠标处理（`pointerType !== "touch"`）——
      它在触屏上没法「按住不动」。
      **阈值不能压回 300ms**：「按住 → 想一想 → 再滑」是手机上最常见的滚动姿势，
      而长按一旦激活，那条 `touchmove` 的 `preventDefault` 就把整段手势吃掉了——
      表现是刚展开一组、手指还按在行上时，忽然怎么划都滚不动，直到松手再来。
      300ms 比这个停顿还短，所以这个 bug 是天天能撞上的；真正想拖动排序的人不差这半秒。
    - **`pointerup` 丢了必须能复位**（与右侧栏分隔线同一条规则）：`pointermove` 里
      非活跃状态遇到 `buttons === 0` 就丢掉 press——鼠标的 `pointerId` 是恒定的，
      残留的 press 会让之后**只是划过**行的鼠标被当成拖拽（行半透明 + document 上那条
      挡 `touchmove` 的监听还挂着 → 触摸屏笔记本上整页划不动）。行上再加
      `onLostPointerCapture`，window 上挂 `pointerup`/`pointercancel`/`blur` 兜底：
      `setPointerCapture` 失败的老 WebView 根本收不到行上的 up。
    - **长按到点但没挪就松手 = 一次点击**：`moved` 按与按下点的位移判（>6px），
      没动过就不置 `wsSuppressClick`，这一组照常展开。否则用户点一下工作区行
      （尤其那颗只在悬停才露出的 ⋯）会毫无反应。
    - **拖到列表上下沿要自动滚**：一次手势只能在一屏内换位，工作区一多，远处两个之间
      根本换不了；而且指针停在容器下沿时 `wsOverAt` 会命中视口外那一行，提示线画在
      用户看不到的地方。滚动循环按「在不在拖」这一个布尔做依赖——`wsDrag` 每帧都会
      换引用，按对象依赖等于每帧重建一次。
    - **落点复用会话那一套**：`dropHalf` 判上/下半（别在组件里再写一遍中线）、
      `.side-drop-line` 画提示线、`movePath` 算新顺序；被拖行半透明 + `cursor-grabbing`。
      落点只在本侧栏容器里量（移动端抽屉与桌面侧栏会同时挂载，按 document 查会量到
      隐藏那一份）。**算出来的顺序与现在一样就什么都不写**（`commitWsOrder`）：拖到相邻
      行的等价位置会得到同一个数组，写进去只是白重渲染 + 把后端原始顺序永久钉死。
    - **触屏与键盘还有第二条入口**：工作区「更多」菜单里的「上移 / 下移」（首/末行置灰），
      与会话排序同一形态——长按拖拽对触屏是负担，键盘用户根本拿不到落点。
    - **松手后补发的那次 click 要吞掉**（行的 `onClickCapture`，`wsSuppressClick`）：
      不吞的话拖完会把这一组展开/收起，或者弹出「工作区操作」菜单；新的一次
      `pointerdown` 会复位它，不靠超时精确到毫秒。

25. **首屏只留壳层，重且低频的面板按需加载**：`App.tsx` 对 WorkspaceDialog /
    FeaturePage 一律 `lazy()` + `Suspense`，不要改回静态 import——功能区那四页
    （模型 / 插件 / MCP / 技能）加起来 150 KB+，而打开对话一次都不需要。
    **有两处静态 import 的例外，都是「高频 + 轻」**：
    - **右侧栏**（`App.tsx` 文件头）：对话区旁边的常驻停靠区，开着侧栏工作时每次冷启动
      都要用，95 KB（gzip 28 KB）那趟 chunk 往返换不来首屏收益，反而让「打开侧栏」
      多一次等白。**只有里面的 `TerminalView` 仍 `lazy()`**（xterm 339 KB，真的开终端
      才下）；三个 Office 渲染器同理各自一个 chunk。改这条时别顺手把 `TerminalView`
      也提到静态 import。
    - **设置抽屉**（`SettingsDrawer` 连同七个页面）：点「设置」是打开应用后最先做的事
      之一。以前它是 `lazy`、七个页面又各自 `lazy` 且 `SettingsPane` 的 fallback 是
      `null`，于是**第一次点开要串行等两趟 chunk（界面上什么都不发生），之后每切一次
      页签还要空一帧**。合并进入口包实测 +19 KB（gzip 227 → 246 KB），换掉的是这两处
      割裂——比它省下的那份流量显眼得多。**不要改回 lazy**。
      它挡请求靠的仍是 `settingsMounted` + `visited`（见下），不是靠 chunk。
    模态用 `useLazyMount`：**首次打开才挂载，之后保持挂载**，关闭再打开不会丢表单状态。
    **`lazy()` 只推迟到「第一次渲染」，不推迟到「第一次可见」**：光包一层 `Suspense`
    而不门住，模块照样在首屏下载并求值——组件自己 `if (!open) return null` 挡不了这一步。
    `RightSidebarDock` 踩过：它自己 `mounted=false` 就返回 null，于是「首次打开才拉取」
    只写在注释里，实测 95 KB 的 chunk（文件 / Git / 子代理面板）跟着每一次冷启动一起下。
    三个按需面板一律 `{mounted && <X/>}`（`settingsMounted` / `workspaceMounted` /
    `viewMounted`）。**`settingsMounted` 在抽屉常加载之后仍然要留**：模块进包不等于
    子树该渲染——各页 `useEffect` 一挂载就发请求（目录列表、claude 状态、沙箱状态）。
    **右侧栏的 `rightMounted` 同理，它门的是「子树」不是「代码」**：
    `FilesPanel` 一挂载就拉根目录、`GitPanel` 一挂载就起仓库状态与 3 秒轮询，
    侧栏没打开就发这些请求等于每次冷启动白拉一趟文件树。
    **所有 hook 必须在 `if (!open) return null` 之前**：关闭时组件仍挂载、只是早返回 null，
    少渲染一条 hook 就是 React #300（「Rendered fewer hooks than expected」），
    用户看到的是整屏「界面出错了」。`WorkspaceDialog` 踩过一次，有回归用例钉住。
    **语法高亮的预热同理，跟着「有没有对话」走**：入口无条件 `warmUpHighlighting()` 会让
    新对话页也下一份 396 KB（gzip 77 KB）的引擎与语法。现在挂在 `App` 的 `activeId`
    上（`App.tsx`），代码块本身仍按需触发。

26. **设置页的导航在移动端是横向滚动条**（桌面是竖列）：七项在 360px 宽里放不下，
    切页签后把当前项 `scrollIntoView({ block: "nearest", inline: "nearest" })` 滚进视野
    （对齐 DSH 的 navCell）——从侧栏「有更新」直接落到「部署 / 访问 / 关于」时，
    选中项可能整颗在屏幕外，用户看不到「现在在哪一页」。调用前判一下 `scrollIntoView`
    是否存在（jsdom / 老 WebView 没有）。
    **设置页的代码常加载、挂载仍按页签**：`SettingsDrawer` 只剩导航壳（外壳是
    `settings/SettingsSurface.tsx` 的 `SettingsSurface` + `SettingsPane`），七个页面
    都是静态 import；每页仍在**首次被访问时**才挂载（`visited` 集合）。两件事分开：
    代码进包（切页签不再等 chunk、不再闪白），子树按需（各页 `useEffect` 一挂载就发请求，
    全部常驻会让「打开设置」变成一次并发拉取）。
    新增页签照这个模式加，不要写成「全部渲染 + hidden」，也不要改回 `lazy()`。
    `Section`（分区标题 + 说明）统一在 `settings/Section.tsx`，不要再在页面里各写一份。
    **导航列与内容区要能一眼分开**：左列铺一层极淡的底（`bg-panel/50`），选中项是
    「抬起的白块」（`bg-canvas shadow-sm` + 品牌色图标），未选中项透明。整块面板同色时，
    导航看起来只是「一列靠左的文字」，分组感全靠那条竖线撑；而选中项只换文字颜色时，
    深色主题下几乎分不出选中与未选中（这是 `Segmented` 同样要避免的形态）。
    **设置项优先用 `SettingRow` 排成一行一项**（对齐 DSH 的 Setting-Cell）：左边标题 + 说明、
    右边控件，分隔线画在行上（`py-4`，约 73px 一行）；不要把一个设置竖着摞成
    「标题 / 说明 / 控件」三层——那正是「密度太低」的来源。枚举项用 `Select variant="pill"`
    （宽度跟着当前值走），两三项用分段控件；说明可以直接跟着当前值变，
    不要再在控件下面另挂一行解释。

26.0 **「部署」页的三条形态约定**（`components/layout/DeploySettings.tsx`，它是这一套里
    唯一同时管「装了什么」与「怎么装」的页，最容易堆成一份清单 + 一排按钮）：

    - **顶部只在「需要动手」时出现提示块**，共两态：**没装任何版本**（warn 底色，
      说明会话起不来、去哪装）与**有更新**（brand 底色，一句话 + 一颗「更新到 X」）。
      **已安装且已是最新时那块什么都不画**：那种情况下这一页唯一的信息是「跑的是哪个
      版本」，而清单第一行（带「使用中」徽章）已经说了；再摆一张状态卡就是同一句话在
      同一屏出现两次。所以不要写成「未安装 / 已安装 / 有更新」三态并列——中间那一态是
      空的。
    - **不给「已完成」的动作摆按钮**。以前「选中已安装的版本」时画一颗 `disabled` 的
      `primary` 按钮写着「已安装」，`opacity-40` 只是让它淡一点，读起来仍然是「能点、
      只是暂时不让你点」，而事实是这件事做完了。同理生效版本那一行的「当前」：**那一行
      根本没有按钮**，状态由徽章给。要表达「已经完成」就用徽章，不要用禁用按钮。
    - **状态胶囊只走主题令牌**（`StatusPill` 的 `ok` / `warn` / `muted`，底层是
      `bg-ok/10 text-ok` 这类）。以前沙箱那一颗单独写 `bg-emerald-50 dark:bg-emerald-950/40`，
      同一页里两处「已安装」用两套色值，切主题时必然有一处漂移。
    - **不显示安装路径**（claude 版本目录、bwrap 的绝对路径都不显示）。这一页回答的是
      「装没装、用的哪个版本、能不能升」，路径既不是用户能改的选项，又必然在窄屏上截成
      半行看不懂的东西；排障要看路径时去 `_debug` 或数据目录。要报「装在哪」就报
      **来源**（`由本应用托管` / `来自系统`），那才是用户需要区分的差别。
    - **行内按钮的可见文字压到两个字**（「切换」），完整说法进 `aria-label`：四字标签在
      320px 宽里会把版本号挤成省略号。清单行是 `flex-wrap`，窄到极限时右侧那组（体积 +
      按钮）整体换行，不要让它去挤版本号与徽章。
    - **下载源与「要安装的版本」是同一块里的两行**（`SettingRows`）：源只影响下载，
      中间隔一条分隔线会让它们读起来像两个互不相关的设置。进度块紧跟操作行，它就是那颗
      按钮的反馈。
    - **「检查更新」属于「安装与更新」这一块，不是页头动作**（`Section` 的 `actions`）：
      它查的是「registry 有什么可装、可升级」，作用对象就是下面那两行（下载源 / 要安装的
      版本）。以前钉在页头右上角时，它离这两行隔着整份已安装清单，读起来像整页的全局
      动作；而页头在这个设置面板里本来就是「这一页叫什么」的位置。没装任何版本时也不
      受影响：那一块自己给得出「检查更新」，顶部 warn 提示块负责说「会话起不来、去哪装」。
    - **下载记录可以自己清掉**（`POST /api/claude/job/clear`）：安装完的那一行状态会一直
      挂在页面上，「已完成」本身没有任何操作入口，留着就是一块清不掉的残影。**只在终态
      给这颗按钮**——任务还在跑时那条进度是「取消安装」的承载体，清掉它等于让一次仍在
      进行的下载从界面上消失（后端 `Manager.ClearJob` 对进行中的任务回 `ErrBusy` → 409，
      前端如实报错）。清除**不弹确认**：它只抹一行状态，装好的版本与磁盘上的东西一个都
      不动（删版本才需要二次确认，那个会真的删目录、结束对话）。

26.1 **侧栏功能区是整页视图，不是弹窗**（对齐 DSH）：模型 / 插件 / MCP / 技能中心 / 自动化任务 /
    历史记录这六项从左侧栏「新对话」下面那排入口打开（**模型排第一**），**接管左侧栏以外的剩余区域**
    （`App.tsx` 里与 `ChatPane` 二选一，移动端铺满视口），不再用 `Dialog`：
    - **对话区只是 hidden、不卸载**：输入框草稿、滚动位置与 WS 连接都要留着；
      右侧栏同样是 `hidden`（卸载等于 SIGHUP 掉里面的终端 shell）。
    - **入口原地高亮**（`activeFeature`，`aria-current="page"`），再点一次回到对话；
      点某条对话或「新对话」也会切回来（`App` 里按 `activeId` 复位）。
    - **页头**是 `PageShell`：`safe-top` + `h-14`（与对话/右侧栏表头对齐）、标题、
      页面自己的动作、右侧一颗「回到对话」；移动端再给一颗抽屉入口（那时左侧栏是抽屉）。
    - **懒加载**：`FeaturePage` 自己 `lazy()`，六个页面各自一个 chunk；页面按
      「挂载即进入、关闭即卸载」组织，不要再套 `open` prop。
    - **模型页是整页，不是弹窗**：`settings/ModelsSettings` 从设置页签搬过来，
      页面自己渲染 `PageShell`（所以 `FeaturePage` 的 `models` 分支直接早返回，不再外套一层），
      标题只由页头给一份，保存键在页头右侧（与「自动化任务」的「新建」同一种摆法）。
      `PageShell.onClose` 因此改成可选：不传就不画右上角那颗关闭键。
    - **自己渲染 `PageShell` 的页就是三种动作的落脚处**：模型（保存）、MCP（添加）、
      技能（刷新 / 导入 / 新建）都**早返回**，`FeaturePage` 不再给它们外套外壳——
      套两层会出现两个标题、两倍内边距。技能页原先在正文里画「技能 + 数量 + 三颗按钮 +
      一句 SKILL.md 说明」，页头已经写着「技能中心」，说明又把两栏往下压了一截；
      现在动作全在页头右侧（次要动作描边、新建主题色，尺寸与图标统一走 `Button`），
      正文从两栏直接开始。新增整体动作时摆页头，别在正文顶部再造一条工具条。
    - **不要再改回「居中弹窗 + 复用设置几何」**：弹窗会盖住对话区，还要先关掉才能接着干活。
    - **滚动归谁必须交代清楚**：`PageShell` 默认的 body 自己滚；自己管布局的页
      （`bodyClassName={SETTINGS_PANE_FLEX}`：模型 / MCP / 技能）拿到的是**不带滚动**的
      满高 flex，页面必须自己指定一个滚动容器（模型页与 MCP 页是正文那一层
      `dsh-scroll min-h-0 flex-1 overflow-y-auto`）。
      技能页是两栏：桌面让左栏与 textarea 各滚；**移动端是单列**，列表长过一屏、
      编辑区又在它下面，所以滚动落在那一页自己的滚动容器上（`overflow-y-auto` +
      `md:overflow-hidden`，`data-testid="skills-scroll"` 便于测试断言）。
      以前那一层不滚、列表那层又是 `shrink-0`（高度等于内容、永远没有溢出），
      结果是**手机上划整页一点反应都没有**（截图复现过）。
      新增这类页面时先问：手机竖屏上手指划在哪一层？那一层必须真的能滚。
      **右内边距必须给在滚动容器自己身上，不能留在 `SETTINGS_PANE_FLEX`**：那一层
      在滚动容器的**外面**，`px-4 md:px-8` 会把滚动容器左右各让进 16/32px，滚动条于是
      停在离面板右沿还有一段空白的位置 —— 看上去就是「内容右边多画了一条空带」
      （截图复现过，技能中心 / MCP / 模型三页都中）。`SETTINGS_PANE_FLEX` 因此只给
      `pl-4 md:pl-8`，右内边距由各页的滚动容器自己写 `pr-4 md:pr-6`（桌面 24 + 8px
      占位滚动条 = 32 = `md:pl-8`，正文左右才真的对称）。
      技能页那张是特例：桌面那层 `md:overflow-hidden` 不滚（两栏各自滚），没有滚动条，
      所以是 `md:pr-8`。
      移动端是 overlay 滚动条（压在内容上 8px），16px 的右内边距正好容下它，文字不会被压。
      自动化任务 / 历史记录 / 插件页不受这条影响：它们的滚动容器**就是**带内边距那一层
      （`SETTINGS_PANE_SCROLL` / 各自手写的 `px-4`），滚动条本来就贴边。
26.2 **功能区的固定 / 取消固定只缓存浏览器**（`lib/sidebarFeatures.ts`，键
    `ccweb-sidebar-feature-hidden`）：入口清单与顺序在 `FEATURE_KEYS`，存的是**隐藏名单**
    （新入口默认出现），未知 id 一律忽略。
    - **图钉就在功能行的右侧**（对齐 DSH）：点它取消固定，该入口从主列表移到「更多」；
      「更多」不是固定管理面板，它就是被取消固定的入口的落脚处，**点条目照样进入**，
      条目行尾的图钉把它固定回主列表（`MenuItem.trailing`，不触发进入、也不关菜单）。
    - 没有任何入口被取消固定时**不渲染「更多」**；展开态与收起态（图示栏）同一套规则。
    - 行是容器而不是按钮：`side-row` 的外层是 `div.group/feature`，里面才是进入按钮 +
      图钉按钮（按钮不能嵌套）。图钉在桌面悬停才露出，触屏常显。
    - **触发元素的 `currentTarget` 要先取出来再 setState**：放进更新函数里等它执行时
      已经是 `null`，菜单会「点了没反应」。
    - 设置（`openSettings`）不在这份清单里：它是应用本身的入口，始终留在侧栏底部。
    - **侧栏底部不显示对话连接状态**（曾经是「设置」行右端的一颗绿点 / 一行小字）：
      它既不能点、也不改变任何行为，正常连接时只是一颗纯噪音的圆点。会话进行中 /
      待审批 / 完成未看已经由会话行的 `StateDot` 表达，底部不必再报一次；
      断线的提示由对话区顶部的横幅负责。

27. **键盘焦点必须可见**：全局 `:focus-visible` 兜底在 `styles.css` 末尾（无 layer，
    优先于 utilities），所以页面上那 30 多个 `outline-none` 只影响鼠标。新增输入控件
    不需要自己写 focus 样式，也不要用 `!important` 去盖掉那条规则。
    **反过来，「悬停才露出的东西」也必须用 `:focus-visible` 判定**（`group-has-focus-visible:*`，
    不要用 `group-focus-within:*` 或 `md:focus:opacity-100`）：鼠标点过的按钮会留下焦点，
    行会永远停在悬停态，鼠标移开也不复原，要随便点一下别处才刷新。
