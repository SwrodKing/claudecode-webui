# 样式规则

> 从 frontend/AGENTS.md 第 6 节拆出。代码块 / 滚动 / 主题令牌的每一条口径
> 都有实测理由——**别改回去**。

## 6. 样式

- Tailwind v4（`@tailwindcss/vite` + `@import "tailwindcss"`），无 `tailwind.config.js`。
- 颜色用语义令牌（`bg-canvas/panel/ink/line/brand`），强调色 `#D97757`；不要写死 slate/blue。
- 深色主题只认 `<html data-theme="dark">`；系统跟随在 `lib/theme.ts` 解析后写入。
- **对话区字号是一根轴，不是一堆 px**（`styles.css` 的 `--chat-font-size` 那一组，
  对齐 DSH 的 `--dsh-content-font-size`）：
  - **只有一个入口**：`lib/theme.ts` 的 `applyPreferences` 与 `index.html` 的启动脚本
    各写一次 `--chat-font-size`，**其余档位全部由 CSS 派生**。以前代码块字号在 JS 里
    再算一遍（`font - 2.5`），与启动脚本各算一份——改下限时漏一处就是「刷新一下字变大」。
    `theme.test.ts` 钉住「只写这一根轴，别的不写」。
  - **档位类是唯一写法**：`.chat-text`（正文/输入框）、`.chat-secondary`（工具行标题与
    摘要、折叠行、工具输出正文）、`.chat-reading`（思考正文、命令块、详细卡片头）、
    `.chat-tertiary`（工具行里的等宽路径、注入行、计时行）、`.chat-caption`（时间戳、
    用量、状态、体积与增删行）、`.chat-sub`（表格、改动卡标题、代码块语言标签）、
    `.chat-code`（代码正文）。**新增文本先选档，不要写 `text-[11.5px]`**。
    改造前这些是散在 20 多个组件里的写死 px，字号设置只对 `.chat-text` 生效。
  - **标题阶梯用「基准 px + delta」，不要 em 连乘**（`--chat-h1..6` =
    `calc(基准px + var(--chat-font-delta))`）：15px 正文时仍是 19/17/15.5/14/13/12.5
    （与改造前逐像素一致），20px 正文时 h1 是 24px。写死档位时**20px 正文配 19px h1，
    标题比正文还小**——这就是要修的那个症状。
  - **思考块靠重定义变量整条降档**（`.chat-reading` 覆盖 `--chat-h*` / `--code-font-size` /
    `--chat-font-size-sub`），不要再回到六条 `[&_h1]:text-[13px]` 任意变体：
    任意变体的特异性高于单 class 的档位类，字号一改就整片不跟。
  - **`.chat-text` 的字号带 `:not()` 排除**：`Markdown` 根节点恒带 `chat-text`，
    思考块再叠一个 `chat-reading`，两者同在 `@layer components`，靠源码先后决定谁赢
    是脆的（挪一下顺序就静默回归）。所以 `.chat-text` 只在**没有**更具体的档位类时
    才给字号，`line-height` 照旧一直给。
  - **10px 那档徽标故意不跟**（问答卡片的 header、附件体积、`CommandMenu` 的角标）：
    那是标签不是句子，跟着放大只会挤掉内容。`Menu` / `Select` / `ModelMenu` 这类
    **浮层**同理——它们跟界面字号，不跟对话字号（DSH 的 PopupSelect 也是固定档）。
  - 字号范围仍是 12–20（`settings.MinFontSize/MaxFontSize` + `lib/theme.clampFont` +
    `index.html` 的夹取），**没有**对齐 DSH 的 10–22：中文界面下 10px 正文不可读。
    各档位另有下限（次级 11、阅读 11.5、三级 10.5、注释 10、代码 10），
    正文调到 12 时不会跌到 8.5px。
- **代码块跟随主题，不写死深色**（`common/CodeBlock.tsx` + `lib/highlight.ts`，对齐 DSH 的
  `CodeBlock` 与 shiki 调色板）：
  - 底色/前景走令牌 `bg-code` / `text-code-ink` / `bg-code-banner`（`styles.css` 的
    `--c-code*`）。以前正文代码块、`BashCard` 的命令块、`TopBar` 的后台命令预览三处都写死
    `bg-[#0f1115] text-[#e5e7eb]`，浅色主题下正文里嵌着三块黑板——这就是「不要黑底白字」。
  - **语法着色用 shiki（JS 正则引擎，不加载 oniguruma WASM）+ CSS 变量主题**：shiki 只发出
    `--shiki-token-*` 变量引用，具体颜色在 `styles.css` 里按主题给两份（浅色取饱和度低一档、
    深色提亮两档）。组件本身不认识「浅色/深色」，切主题只换变量、不重渲染。
    **不要改回内联的具体颜色**：那样同一份产物在另一套主题下要么发白要么发黑。
  - **整个 shiki（引擎 + 语法）是一个独立的懒加载 chunk**：唯独 `loadHighlighter()` 里
    有 `import("shiki/core")` 等动态调用，模块顶部只有 `import type`（打包时擦除）。
    引擎 + 三套入口语法约 400KB，塞进首屏等于让「新对话页」「设置页」这些根本没有代码的
    地方也付这份钱；现在入口包只比改动前大 5KB。`main.tsx` 的 `warmUpHighlighting()`
    在入口 `setTimeout(0)` 起一次，用户打开对话时通常已经就绪；引擎没到时
    `highlightLines` **顺手踢一次加载并返回 undefined**，这一帧出纯文本，到位后由
    `subscribeGrammarLoaded` + `useSyncExternalStore` 触发重渲染。
  - **入口预载 TS / shell / JSON 三套语法**（`BOOT_LANG_IDS`），其余（Go / Python / YAML…
    各几十 KB，TypeScript 单独一份就 190KB）走 `LAZY_GRAMMARS` 的 `import()`，首次渲染
    给纯文本、语法到位后重渲染。
    `languageForPath` 按文件后缀推语法（`ReadCard` 用它给读到的文件着色），`resolveLanguage` 认围栏标记。
    **右侧栏的文件预览不做高亮**：那一处一次要渲染上千行，整份分词是主线程上几百毫秒的
    同步阻塞，而它的全部意义就是「点开就能看」。
  - **语言别名表必须是 `Map`**：围栏标记是模型写的，`constructor` / `__proto__` 命中原型链
    会让整块代码渲染崩掉（`highlight.test.tsx` 钉住这条）。
  - **认不出 / 语法没到 / 超预算一律退回纯文本**，仍然等宽、仍然用同一套前景色——高亮是
    锦上添花，不能成为「这段代码显示不出来」的原因。预算：静态 300 行 / 40k 字符，
    流式（`trailing` 在）压到 60 行 / 8k——流式每来一小段增量都整块重算，长块在手机上会拖成
    幻灯片，等这一轮写完再着色。
  - **标了语言才有那条「语言 + 复制」的工具条**（`CodeBlock` 的 `banner`）：正文里随手写的
    一行 ` ``` ` 后面跟两行示意文字，摆一条空工具条只是噪音。
    但**大块的无语言围栏也要给**（`Markdown.fenceBanner`：≥ 3 行或 ≥ 120 字符）：模型常把
    一整段「贴到别处就能用」的提示词 / 清单单开一个围栏丢出来，那种块的唯一用途就是被复制走，
    没有按钮就只能长按拖选（手机上几乎没法做）。这种块左边写「文本」、按钮叫「复制文本」
    ——对齐 dsh 的 `CodeToolbar`（`supportsHighlighting(lang) ? lang : labels.codeLabel`），
    空着一条只有右侧图标的带子看起来像渲染坏了。**判据不要退化成「无语言一律挂」**：
    那条噪音规则针对的正是两三行的示意文字。
  - **命令行用绿字，底色沿用代码块**（`--c-cmd*`，参照 dsh 的终端语义）：命令是
    「一行能拿去执行的东西」，绿字让它在卡片里一眼可辨；浅色下是**浅灰底深绿字**
    （`--c-cmd: var(--c-code)` / `#1a7f37`，对比度约 5:1），深色下是**黑底亮绿字**
    （`#0b0d10` / `#4ed17e`，约 8:1）。
    **浅色下底色不许跟着变绿**：试过带绿意的近白（`#f6fbf8`），用户的原话是「太诡异了」
    ——绿底 + 绿字看起来像另一套主题混进来。浅灰本来就是这个应用里「一段等宽文本」的
    既有语言，命令区与正文代码块的区别只该是**字色**。`--c-cmd` 在浅色下**直接引用
    `--c-code`**（不是抄一份色值：两处灰必须永远一致，抄一份的话改代码块底色时命令区
    会悄悄留在旧值上）；深色下才比代码块再深一档，因为命令区在那边的语义是「终端」。
  - **命令区的滚动条也跟着主题分两档**（`.cmd-scroll`）：浅色下就是原来那组灰
    （`--c-scroll`，与 `.code-scroll` 完全一致——绿滑块在那块浅灰上同样扎眼）；深色下
    命令区是纯黑底、灰滑块只剩一条影子，才换成 `--c-cmd-ink` 掺透明度。判据是**容器的
    明暗**而不是「命令区」这三个字：它之所以要单独一档，完全因为深色下自己的底色更深。
  - **命令块与代码块一律放行纵向滚轮**（这条来之不易，别再往回转）：它们只开
    `overflow-x`，浏览器会把 `overflow-y` 的 `visible` 算成 `auto`；纵轴没有可滚的
    内容时滚轮会沿滚动链交给对话区。代码块常常占大半屏，**鼠标停在上面滚不动对话是
    硬伤**（用户报的就是这个），所以纵轴必须交给浏览器原生处理。
    - **不要挂「纵向滚轮换算成横向」那一套**（曾经有 `lib/wheelScroll` 的
      `useWheelScrollX`，已删）：换算必然要 `preventDefault`，纵向滚动跟着一起消失。
      横向读长代码留给触控板横滑、`Shift+滚轮` 与那条滚动条，浏览器本来就认。
      **不要按「有没有横向滚动条」分档**：大块代码块两个方向都需要，分档就会把其中
      一个方向吃掉。
    - `.code-scroll` / `.cmd-scroll` 只写 **`overscroll-behavior-x: contain`**（管住
      「横向滚到头别把页面拽着左右晃」）。**绝不能写简写 `overscroll-behavior: contain`**：
      它把 y 也关掉，而 `overflow-x: auto` 已经让 y 变成 `auto`，于是滚轮落在这一块上
      既不走横向、也不链给父级——鼠标停住就彻底滚不动（实测 Chromium：简写时外层
      `scrollTop` 恒为 0，只写 x 时正常上卷）。`.dsh-scroll` 那条 `contain` 只适用于
      **真正会在纵轴上滚**的容器，别套到只开 `overflow-x` 的行上（Git 面板的仓库 chip
      行踩过，改用 `overscroll-x-contain`）。
  - `$` 提示符用 `--c-cmd-dim`（同色相淡一档），**不用主题色**——陶土色与绿字并排是
    两个互不相干的强调色（截图里就是那样）。
  - **命令名本身单独着色**（`common/CommandSource.tsx`）：命令正文同样交给 shiki 的
    **shellscript** 语法分词，行首那个词被识别成 `entity.name.function`
    （→ `--shiki-token-function`），选项与字符串各落到 `string` / `string-expression`。
    这就是 DSH 那边「`curl` 高亮」的来源——它的 `TerminalBlock` 命令行其实只是一段
    纯文本（`CommandText`，唯一的样式是 `color: label-primary`），真正上色的是同一个
    包的 `markdown/highlight`（shiki + CSS 变量主题）。**不要为此写命令名单正则**：
    手写的表认不出没收录的工具，而语法认得所有 shell，并且 `git` / `npx` / `ls`
    这些同样是行首词，一并就对了。
    整行之所以还是绿的，是因为 `.bg-cmd` 把 **`--shiki-foreground`** 指到了
    `--c-cmd-ink`（普通正文、空格、标点都走它），命令名/字符串保留调色板里的各自
    色相。**别把 token 色相也一起改绿**——那会退化成整行一个颜色，`curl` 又看不出来了。
    钩子（`useHighlighted`）在 `CommandSource` 里无条件调用、`plain` 只是传参，不能写成
    条件调用（React hooks 规则）。
  - **滚动条的标准属性与 webkit 伪元素是互斥的**（`styles.css` 的 `.dsh-scroll` /
    `.code-scroll` / `.cmd-scroll` / `.thin-scroll`）：只要写了 `scrollbar-width` 或
    `scrollbar-color`，Chrome 121+ 就**整体忽略** `::-webkit-scrollbar`，退回平台自带的
    thin 滚动条——带 ▲▼ 箭头、**压在内容上面不占位**，抓取结果右侧那条正好盖住代码块
    的右边框与复制按钮（截图复现过）。所以标准属性必须关在
    `@supports not selector(::-webkit-scrollbar)` 里（只给 Firefox），Chrome 里让
    `::-webkit-scrollbar` 的 8px 占位滚动条生效（实测：写了标准属性时 `clientWidth`
    没少、滚动条画在内容上；只留伪元素时让出 8px 槽位）。
  - **`.thin-scroll` 不给 `overscroll-behavior: contain`**：限高块（`max-h-80`）里内容
    常常很短，`contain` 会截断滚轮链（实测 Chromium：短内容上滚一下外层 `scrollTop`
    恒为 0），鼠标停在一小段 `pre` 上就滚不动对话。它只负责画那条 8px 占位滚动条，
    滚轮照旧交给浏览器。`.dsh-scroll` 是纵向滚动容器（侧栏 / 消息区），`contain` 留着。
  - 复制按钮（`CopyCodeButton`）现在**只有一种色调**：以前分 `dark` / `plain` 两档是因为代码块
    底色写死深色；跟随主题之后，固定的浅色图标在浅色底上等于看不见。
- 移动端优先：侧边栏在 `md` 以下变成抽屉；输入框用 `max-h` 限制高度；
  输入区、设置页底部栏都要留 `env(safe-area-inset-bottom)`。**右侧栏里的除外**：
  那几处读 `--ccweb-safe-bottom`，`md` 以上会被 `RightSidebar` 清零（见
  `ui-motion-settings.md` 的 10.1）。
- 长输出必须折叠或限高（`max-h-80 overflow-auto`），否则会毁掉滚动体验。
  **限高块一律带 `thin-scroll`**（8px 占位滚动条，见上面那条）：裸的
  `overflow-auto` 在 Chrome 里就是一条压在内容上的 overlay 滚动条，文字右边缘会被
  滑块横穿。搜索结果的列表同理，并且**整张列表包一个框、内部滚动**
  （`WebCard` 的 `SearchBody`：引擎 / 降级原因留在框头不滚，下面 `max-h-80` 滚）。
  - **嵌在带右内边距的卡片里时，滚动槽要贴到卡片右边框**：滚动容器
    （`Collapsible` 正文是 `px-3`、`PANEL_BOX` 是 `px-3`、弹窗 body 是 `px-4`）里的
    `thin-scroll` 只占**自己**的右缘，滚动条会离边框一截（截图复现过：滑块缩在
    卡片内侧 12px+）。用 `-mr-3 pr-3`（弹窗 `px-4` 那几处 `-mr-4 pr-4`）把滚动槽
    外扩到边框、内容用等量 `pr-*` 推回原位。**自带边框的**滚动块（`CodeBlock` 的
    `frame`、`ToolSourceBlock`）不加——它的槽本来就贴着自家边框。
- **长对话只渲染最近一批**（`MessageList`）：默认 80 条，顶部按钮按批展开，
  展开时用「距底部距离」锚住视口（否则会跳一下）。按钮文字恒为**「加载更多」**，
  **不写条数**：这一页翻开多少条要看窗口与后端分页——本地那一级是 `VISIBLE_STEP`，
  后端那一级是「按轮切的一页」，一轮可能 3 行也可能 300 行。写死一个数字（曾经是
  80）在第二级永远是错的，实测点了只多出一轮却写着「80 条」。每条消息是 `memo` 化的 `MessageRow`，
  流式追加只重渲染最后一条；行上带 `content-visibility: auto` + `contain-intrinsic-size`，
  离屏行不参与布局绘制。**不做自己算高度的虚拟列表**：消息高度差异太大，容易抖，
  也会破坏浏览器查找与锚点。
  **离屏跳过只给密集的单行过程行**（`OFFSCREEN_ROW`，`contain-intrinsic-size: auto 32px`）：
  它们的高度稳定在一行（~28px），32px 的占位与真实值几乎一致，滚动中不会来回回缩。
  **正文气泡与卡片不加**（原来那份 `OFFSCREEN_TEXT` / `contain-intrinsic-size: auto 120px`
  已删）：一条回答可能是 60px，也可能是一张 2000px 的代码块或表格，估算必然差很远；
  估算被真实高度替换时滚动高度会变、位置跟着跳，新进入视口的那一行还得在滚动帧里现算
  布局——表现就是「滚起来上下的消息慢半拍」。条数窗口（`VISIBLE_STEP`）已经把 DOM
  压住了，气泡这边交给浏览器自己的离屏绘制跳过。**不要为了「省一点」把正文重新加回
  离屏跳过**，也不要再按行类型编估算高度。
  **过程组内部也不做离屏跳过**（`MessageRow` 的 `offscreen={false}`）：那一整块是用户
  主动展开的，行又便宜，跳过只会让展开瞬间的高度反复回算。
- **对话区右侧有轮次刻度**（`MessageList` + `lib/turns.ts`）：每条用户消息一个刻度，
  点一下跳到那一轮（被 80 条窗口截掉时会先展开再滚），当前轮用强调色加宽；悬停变宽、
  `title` 显示该轮首行。刻度出现时（≥2 轮）隐藏原生滚动条并给内容留 `pr-9`，
  避免和右对齐的用户气泡叠在一起；刻度整体 `pointer-events-none`，只有刻度本身可点，
  底部让出 64px 给「回到底部」按钮。
- **过程展示三档 + 收起，是两条独立的轴**（`lib/viewMode.ts` + `lib/process.ts`，默认「标准」）：
  - **档位只决定「展开之后每一步怎么画」**：简洁 = 连续过程折成一行组头（人话摘要，
    点开看每一步，`ProcessGroup`）；标准 = **不分组**，每一步各自一行（工具卡片折成一行，
    点开看正文）；详细 = 每一步都是完整卡片，直接铺开。
  - **收起是轮级的**（`TurnSpan` + `TurnCollapse`，对齐 DSH）：一轮结束就把**整轮**的思考与
    工具调用收进轮首一行「已完成，用时 19 分 52 秒 >」，只留正文输出；点开那一行才按当前档位
    把过程还原回原位。**进行中的轮永远不收**，也**不挂那一行**（跑起来的时候必须看得见步骤）。
    箭头**紧跟文字**（不是推到行尾）、收起时朝右、展开后朝下：它是「点这里展开」这句话的一部分，
    `ml-auto` 会让它在宽屏上离文字半屏远。
    用户手动开合过的轮记在 `MessageList` 的 `manual` 里（键是轮首那条的 **item id**，不是数组
    下标——「加载更早」会整体平移下标），自动逻辑不再改它。
  - **收起时机两档**（`lib/viewMode.ts` 的 `collapseTiming`）：`onComplete`（默认）= 一轮结束就收；
    `onNextSend` = 最新一轮结束后仍保持展开，等用户发出下一条消息才收（那时它不再是最后一轮，
    自动落进前者）。偏好存 `ccweb-collapse-timing`。**它和档位互不影响**——别再把它写进档位说明。
  - **「这一轮结束没有」认 `result`，回放里认会话状态**（`lib/process.turnSpans`）：转录回放
    没有 result 行，只靠扫列表会把历史轮次全判成还在跑（整段历史都不收）。
    `turnSpans(items, running)` 的 `running` 必须传 store 的真实状态。同一个 `finished`
    还决定**最终回答前面那条分隔线**画不画（`replyDividerIds` 的第三个参数）：跑到一半时
    最后一段正文只是「说到哪」，按它画线会让线先挂在过渡正文上、之后又跳到结论前面。
  - **轮锚点只有两种，统一走 `model.isTurnHead`**：用户亲手发的一条（插话除外），以及
    **后台任务的唤醒通知**（`WakeItem`，渲染成 `components/chat/WakeRow`）。
    后者是踩过的坑：`<task-notification>` 曾被整条丢弃，于是「主任务先收尾等子代理」的
    那一段与后面每次唤醒被并成一整轮，界面上三个症状一起出现——等待期间就挂上「已完成」
    并收起思考、子代理回报后又重新铺开、`已完成，用时` 报的是几次唤醒的和（实测 10 分 16 秒
    vs 真实 3 分 49 秒）。CLI 自己把每次通知都算一轮（`turnPosition.turnIndex` 递增、
    `promptIndex` 不变），我们跟上它。
    **五个消费方一个都不能漏**：`turns.turnsOf`（刻度）、`process.turnSpans`（收起与耗时）、
    `hiddenReplyIds`（仅最终回答）、`normalize.turnsFromTranscript`（回放的耗时/用量）；
    host 侧的 `history.usageFold` / `isTurnStartRow` 也按同一套轮首判据折用量（漏了就是
    「本轮 87.2M tok」这种几次唤醒相加的数，或底栏会话累计虚高）；
    另外 `ChatPane` 的轮数与计时行起点也读它。各写一份 `kind === "user"` 必然漂移。
    **后端 `history.isTurnStartRow` 是同一套判据的第六个消费方**，别以为它只管分页：
    分页窗口按「轮」切（`PageTurns`），后端多数一轮就等于窗口里少装一轮真对话
    ——实测 8 轮窗口装进 7 轮、发一句话变 8、刷新又回 7（用户截图报的）。
    插话 / 本地命令回显 / 中断标记 / `stopped` 后台通知这四类在转录里都是普通
    `user` 行，两边必须同时认成「不新开一轮」，见 docs/pitfalls/persistence-replay.md。
    **它不能成为标题**：`labels` 的会话标题只认 user 条目（通知原文里有 `<task-id>`，
    当标题会变成 XML）；`SubagentPanel` 补的派发消息也只取开头的 user 条目。
    轨迹的轮 prompt 与导出用它的人话标签（`model.wakeLabel`），导出**不写通知原文**。
  - **思考正文按 Markdown 渲染，但不是斜体**（`ThinkingBlock` 用同一个 `common/Markdown`）：
    模型在推理里照样写行内代码、加粗、列表、代码块，按纯文本摊开时这些标记会原样出现在
    界面上，而思考经常就是在罗列文件与结论，恰恰是 Markdown 用得最多的那几处。
    **`italic` 不能加回来**：思考常常几十段，整片斜体在中文下几乎不可读（中文没有真正的
    斜体字形，浏览器只是把字机械倾斜，笔画糊在一起），而且 `*强调*` 本来就该是斜体，
    全篇斜体之后强调就没意义了。「这是推理不是结论」由**降一档的字号（`.chat-reading`，
    15px 正文时 12px）+ `text-muted`** 表达。
    `Markdown` 因此多了一个 `className`（字号必须写在**根节点自己**身上才盖得住
    `.chat-text`，外层套一个字号类是无效的）与 `trailing`（流式光标要挂在
    **最后一个块内部**，当兄弟节点挂进来会多占一行）。**七种块全都要落在内部**——
    段落 / 标题 / 列表项 / 引用好办，代码块要放进 **`<code>`**（放 `<pre>` 外面算兄弟），
    表格与分隔线放进块内部的一行 `span`（往最后一行塞节点等于往表格里插一个不是
    单元格的东西）。`Markdown.trailing.test.tsx` 按七种块逐一钉住这一点。
    **收起态的摘要要剥标记**
    （`Markdown.plainText`）：正文有格式、摘要原样摆 `**` 与反引号，同一句话读起来像两段。
    它与渲染侧的 `INLINE_RE` 是同一套 lookbehind 口径，两边要一起改
    （`Markdown.plainText.test.ts` 钉住「剥什么、不动什么」，也钉住一处已知取舍：
    空格包围的 `2 * 3 * 4` 在两边都会被当成强调）。
  - **纯空白的思考不能开气泡**（`lib/normalize.applyStreamEvent` + `ThinkingBlock`）：上游在
    工具调用之间会发 `" "` / `"\n"` 这样的 `thinking_delta`，开出来就是一行
    「思考过程 · 0 字」，点开只有一个空格（截图复现过）。三层都挡：空白增量在没有打开的气泡
    时直接丢弃（已有气泡时照常追加——那是思考里的换行，丢了段落会粘在一起）；完整消息里没有
    thinking 块时，补回 leftover 也要 `trim()` 过；`ThinkingBlock` 正文全空白就 `return null`。
  - **思考摘要取「最后一个已完成段落的首行」，且溢出纯靠 CSS**（对齐 DSH 的
    `ReasoningRow` / `latestCompletedParagraphFirstLine`）。两条都不能改回去：
    - 以前取「最后一行的末尾 200 字」：那一行永远在变（模型正在写），还常截在词/句中间，
      界面上每帧都跟着抖。段落是模型自己划定的语义单元，**段落首行写完就不动了**，是稳定
      的标题。**流式取最后段落首行（显示进展）、结束态退回首行（那是标题）**——与 DSH 的
      `running ? latestCompletedParagraphFirstLine(text) : firstLine(text)` 同一口径；
      还没出现空行（第一段都没写完）时退回首行，别让摘要空着。
    - 以前 `SummaryTail` 每帧 `useLayoutEffect` 里读 `scrollWidth` 再写 `scrollLeft`
      （为了「贴右显示最新」）：那是**每次流式增量一次强制同步布局**，整棵树要先算一遍
      布局，而它恰好发生在触摸滚动过程中——把 compositor 的滚动帧挤掉，手感发涩，还和
      贴底跟随抢 `scrollTop`（截图里「持续滚动的正在思考」就是它）。现在：
      非流式 `text-overflow: ellipsis`；流式 `clip` + 右侧 48px `mask-image` 渐隐
      （末尾一直在变，画省略号会跟着跳）。**不读任何几何**。
    - **渐隐要按「可能溢出」才开**（`SUMMARY_MAY_OVERFLOW_CHARS`，按字符数近似、
      CJK 算 1、ASCII 算 0.5）：`mask` 不能自己判溢出，短摘要会被固定 48px 的渐变啃掉
      末尾几个字（截图确认过），而用 `scrollWidth` 判断正是要去掉的那件事。
  - 组头（简洁档）是**人话摘要**：进行中取「正在跑的那件事」（`正在读取文件`），已结束按类别
    次数拼 `已读取文件并执行了命令`（两类用「并」、三类用逗号、超过三类加「等」），类别与拼接
    都在 `lib/process.ts`，未知工具归到「调用工具」——绝不能因为工具名没见过就不显示组头。
    - **进行中还要挂上这一步的摘要**（`正在搜索网页 · 来点新闻`，对齐 DSH 标准档的
      `label + ' · ' + runningDetail`）。简洁档把每一步都折在组里，组头是唯一能看出「此刻
      到底在干什么」的地方：只写死词等于什么都没说（截图里两步 `web_search` 的组头是
      「已调用工具」）。摘要走 `lib/tools.toolSummary`（命令的 description、搜索词、URL、
      文件路径），没有工具在跑时退回最近一段思考的首行（`reasoningPreview`）。
      `phase` 由 `MessageList` 传：`!span.finished && runningTool(group) !== undefined`——
      两个条件都要，只看前者的话，回放里永远配不上 `tool_result` 的历史轮次会一直
      「正在运行命令」。
    - **结束后不带摘要**（DSH 的 `liveProcessDetail` 也只在未收尾时生效）：收尾之后这组是
      过去时，读者要的是「做过什么」；单步摘要跟着最新那一步走，与总括并列像同一句话说了
      两遍。别「顺手」把它加到 done 档上。
    - **MCP 工具按短名归类**（`MCP_CATEGORY`）：整串 `mcp__ccweb-web__web_search` 永远查不到
      内置名表，于是 web_search / web_fetch 这类明明看得懂的步骤全落进兜底的「调用工具」。
      短名表只收语义与内置工具一一对应的那几个，查不到照旧兜底——猜错比不说更糟。
  - **收起后显示的回复也是两档**（`foldedReplies`：`all` 全部回复 / `final` 仅最终回答）：
    `final` 时**被收起的轮次**只留**最后一条有正文的** Assistant 回复（`lib/process` 的
    `hiddenReplyIds`，按用户消息切轮），阶段回复整行跳过、不缩成占位。
    **「收没收起」只认 `lib/process.collapsedTurns`**：渲染（收起行、过程整批跳过）与
    「仅最终回答」共用同一份结果，两边各算一遍就会出现「点开一轮之后过程回来了、过渡正文
    还是不在」的半展开状态（DSH 里过渡正文本来就是过程的一部分：收起时随过程一起看不见，
    展开时一起回来）。
    所以**没有过程的轮、还在跑的轮、以及「下次发送时收起」保留下来的最新一轮一条都不隐藏**
    ——过程都没收，回复先消失会像丢消息；而没有过程的轮连「已完成」那一行都没有，藏了就
    再也点不回来。`collapsed` 按下标与 `turnSpans` 的轮一一对应，渲染层拿它当 `isCollapsed`，
    `hiddenReplyIds(items, collapsed)` 拿它决定藏哪些轮。偏好存 `ccweb-folded-replies`，
    默认 `all`。
  - **复制入口只给最终回答**（`lib/process.replyCopy` + `AssistantBubble` 的 `showCopy`/`copyText`）：
    一轮里模型会写好几段过渡正文（夹在思考与工具调用之间），每段各挂一个复制按钮只是噪音，
    复制出来也只是半句话。只有**本轮最后一条有正文的回答**拿得到 `copyText`，也就只有它渲染
    复制按钮。复制的内容是**整轮的正文输出**（按顺序拼起这一轮所有 assistant 正文），不是最后
    那一段——收起态下过渡正文多半看不见，不带上就等于复制不全。**思考过程（thinking）不进
    复制内容**（那是推理不是输出），CLI 包的 API 错误消息也不算正文。收起藏的是「过程」
    （思考 + 工具调用）；过渡正文在 `all` 档照常显示，在 `final` 档随过程一起收起（见上一条）。
    **没有正常结论的轮（被中断 / 出错）这颗按钮在轮末**，见下面 4.7 的「整条动作行移到轮末」。
  - **回显去重必须往回找整轮，不能只看最后一条**（`normalize.echoAlreadyShown`）：
    `applyUser`（CLI 回显）与 `appendPromptEcho`（后端广播）原来都只在「最后一条是 user」
    时才去重。插话发生在**回合进行中**，本地气泡后面早就跟上了 thinking / tool，尾巴不是
    user，于是去重失效——回显/广播被当成新的一条用户消息插进来，那条**没有 `interjected`
    标记**，这一轮就被切成两半（前半截当成「已完成」收起、还冒出复制按钮）。
    现在的边界是**上一条 `result`**：一轮之内的本地气泡才算候选；跨过 result 就是上一轮的
    事，用户真的又说了一遍同样的话，不能吞。`hasImages` 允许两条空正文的图片消息互认。
  - **插话（`priority=now`）不切轮**（`UserItem.interjected`）：它是往正在跑的这一轮里补一句，
    不是新的一轮。所有「按用户消息切轮」的地方都必须跳过它——`lib/process.turnSpans`、
    `lib/turns.turnsOf`/`windowStart`、`lib/process.hiddenReplyIds`、`normalize.stampTurnUsage`。
    切了的话一句话就把这一轮劈成两半：前半截被当成「已完成」收进一行（还冒出复制按钮），
    后半截当新一轮重新铺开。本机发送由 `sendPrompt` 按 `priority` 标记，别的设备收到的
    `prompt.echo` 带 `interjected`（后端 `promptEchoOf` 从 `cmd.Priority` 取）。
  - **「这一轮的边界与收尾」只有一份判据：`lib/turnBounds.ts`**（`lastTurnStart` /
    `handoffResult` / `turnSettledByResult`），`normalize/task.ts`、`normalize/assistant.ts`
    的 `stampTurnUsage`、`lib/process.turnSpans` 共用。**别在任何一处再写一遍**——它曾经
    各写一遍，写得还互相矛盾：同一时刻 `turnSpans` 说「还在跑」、`currentTurnSettled` 说
    「已收尾」。两个用户可见的症状都出自这里（都截图复现过）：
    - **插话之前起的后台命令，插话之后回报时冒出灰条并把整轮切成两段**（刷新后消失）。
      两个错叠加：① 倒序扫描取 `lastActivity` 时没有 `break`，留下的是**下标最小**那条，
      `lastResult > lastActivity` 几乎恒真，所以「result 落在本轮中间、后面又跑了正文/工具」
      从没被挡住；② 往前找轮头**穿过插话气泡**（`isTurnHead` 对 `interjected` 返回 false，
      这是对的），于是插话打断本轮的**交棒 `result`** 被当成本轮收尾。而任务卡
      （`task: true`）被排除在「前台工具还挂着」之外，两条防线一起漏。
    - **插话之后冒出轮末用量与时间**（「23:42 · 本轮 10.4M tok」挂在一条中途的过渡正文下）。
      `stampTurnUsage` 不知道这条 `result` 是交棒——交棒只给被打断的那半截作个了结，
      这一轮随后在新的一段里接着跑。现在 `applyResult` 先算 `handoffResult` 再传
      `{ handoff: true }`，交棒时**一条都不贴**。
      交棒那份用量并不丢：它挂在 `ResultItem.usage` 上（`ChatPane` 在 host 投影缺席时
      仍能拿它做底栏回落；底栏会话累计本身由 host 投影负责）。
    - **同一轮里挂着两行「本轮 tok」**：插话没赶上当前回合时 CLI 先把这一轮收尾、再开
      一段跑插话，而插话不是轮头——`turnSpans` 把它们算成**同一轮**，于是两条 `result`
      各贴一条回答，界面上读起来像两个互不相干的回合。实测一段 150 秒的轮里写着
      「60s」与「90s」两行，而收起行报的是 150 秒、三处对不上。现在 `stampTurnUsage`
      把本轮已贴的那份**并进新的一份并从原处摘掉**，**一轮只挂一行**。
      合并时的口径必须分清：**消耗类**（`turnInputTokens` / `outputTokens` / `apiMs`）
      相加（与 `turnSpans` 的耗时之和同口径），**快照类**（`contextTokens` /
      `cacheHitRate` / `contextWindow`）取新的那份——相加会报出超出窗口的占用。
    - **轮末的用量与时间渲染在「最新一条过渡正文」下面**（`normalize/assistant.carryTurnUsage`）：
      `stampTurnUsage` 是在 `result` 到达**那一刻**贴的，而那一刻的最后一条回答**不一定就是
      结论**——CLI 会在同一轮里多次收尾（插话落在工具之间、后台任务收尾后接着跑），
      result 之后这一轮还在吐正文。于是当初贴的那条从「结论」变成「过渡正文」，徽标留在
      半截话下面，而后面真正的结论一条都没有（截图报过）。
      **贴是一次性的、位置却是会漂的**，所以还要一道「搬」：`carryTurnUsage` 把带用量的
      那条摘掉、并进**这一轮最后一条有正文、非 `apiError`、非流式**的回答上——
      判据与 `hiddenReplyIds` / `replyCopy` 完全一致，三处必须同一份，否则会出现
      「徽标挂的那条被当成过渡正文藏起来了」。
      它在**两处**跑：`applyResult`（贴完立刻摆正）与 `applyAssistant` 的返回处（新正文
      一落地就搬）。只在渲染层搬是不够的——消息流本身要自洽，回放/合并才不会被
      一条「位置错的徽标」带偏。
      搬运必须**幂等、且只在真的需要时造新数组**：流式输出时每一帧都会进来一次。
      **最后一条 `result` 是交棒时不搬**（`handoffResult`）：交棒那一段的用量本来就没贴
      （`applyResult` 传 `handoff`），而交棒之后吐的正文属于**新的一段**。不挡的话
      徽标会被搬到那段开场白下面——用户报的「对话还没结束，轮末用量与时间又跟着最新的
      过渡正文冒出来了」（插话、模型提问答完之后接着跑，都会触发）。
      **中途收尾**（后台任务唤醒、插话被吸收在工具之间）**不挡**：CLI 在这一段里接着跑，
      徽标本来就该走到这一轮真正的结论上，挡掉就是上面那个 bug 复发。两种 result 的判据
      只认 `lib/turnBounds.handoffResult`，别在这里另写一条。
    - **还在跑的轮不显示轮末用量**（`MessageList` 的 `turnHidden`）：
      `turnSpans` 判 `finished === false` 的那一轮，回答身上的 `turn` 一概不渲染。
      那上面的数字可能来自一次回合进行中的转录重读、或中途收尾的 result，但它是
      「到此刻为止」的累计，挂出来就是谎报收尾。数据本身**留着**（轨迹面板按轮求和
      要用），只是收尾之后才显示——与收起行「已完成」同一个判据。
    - **没有正常结论的轮，整条动作行移到轮末**（`AssistantBubble` 的 `actionsInTail` +
      `components/chat/TurnActions`）：被中断 / 出错的轮没有最终回答，最后那段正文是
      「按停止时写到哪」。复制 / 分叉 / 时间 / 用量留在它下面，读起来就是「这段半截话
      是结论，它花了 18.1K tok」（用户截图报过，先报用量、再报那两颗按钮）。
      所以这两种轮 `MessageRow` 一个动作都不画，由 `TurnRows` 在**轮末**画 `TurnActions`。
      **对齐 DSH**：它的助手正文根本没有动作行，复制 / 分叉 / 时间 / 用量都在 `turn-tail`
      那一行上（`TurnTailNodeView` 的 `MessageIconActions` + `TurnUsagePanel`），中断轮
      照样有。正常收尾的轮保持原样（挂在最后一条回答下面），别两边都画。
    - **中断轮的分叉按钮置灰，不藏**（`ForkButton` 的 `unavailable`，对齐 DSH 的
      `branchUnavailable`）：`atSeq` 指向被打断的那半句，分叉出来是一段本来就截断的
      对话，不是可续的起点。**但按钮要画出来**——藏掉的话用户只会以为「这条回答没有
      分叉入口」，不知道是这一轮的性质决定的。文案对齐 DSH：「仅可从已完成轮次的最后
      一条消息分支」。
      **不要用原生 `disabled`**：那会让按钮脱离 Tab 序列、也不派发 hover/focus，
      于是那句原因（`title` / 读屏）永远没人看得到。用 `aria-disabled` + 点击短路
      + `opacity-40`（DSH 的 `.action[data-unavailable]` 是同一套）。
      **复制在中断轮仍然可用**：它复制的是整轮正文输出（`lib/process.replyCopy`），
      被打断之前说过的话真实发生过——DSH 的 turn-tail 同样保留复制。
  - **回放的轮末用量不能按 `ts` 精确匹配「回答」**（`normalize/transcript.attachTurnUsage`）：
    `TranscriptTurn.ts` 是该轮**最后一条 `assistant` 行**的时刻，而那一行经常是 `tool_use`
    ——那条时刻落在工具卡片上，列表里没有任何 `assistant` 带这个 `ts`，于是整轮的「本轮
    tok」刷新之后凭空消失（实时有、回放没有）。现在先用 `ts` 定位**锚点条目**（可以是工具
    卡片），再从锚点往回找最后一条有正文的回答。
    **锚点必须精确命中、不要退化成「不晚于该时刻的最后一条」**：`turns` 是整份转录推的，
    而 `items` 只是分页窗口（后端默认只回尾部 8 轮），退化匹配会让窗口外的轮认到窗口末尾
    那条上，同一批用量被重复贴到好几条回答上（实测一份真实转录上冒出 6 条「本轮 37M」）。
    **会话还在跑时最后一轮整轮跳过**（`attachTurnUsage` / `itemsFromTranscript` 的
    `running`）：`turnsFromTranscript` 的 `closeTurn()` 在行扫完时**无条件**收尾，而转录
    最后那一轮经常还没结束；回合进行中任何一次转录重读（首次连上的
    `refreshHistoryAfterAttach`、换 epoch / 补不齐的 `replayTranscript`）都会把
    「到目前为止的累计」当成轮末用量盖上，刷新之后还在（用户报的正是这个）。
    `running` 由调用方从 `states[id]` / `sessions` 现取（`store` 的 `runningNow`）——
    **空闲时照旧贴**，否则「刷新之后本轮 tok 消失」的老 bug 会回来。
    **翻页（`loadOlderPage`）不传**：更早那一页按轮切、尾轮必然已经结束，跳过它等于
    让历史轮的徽标永久消失。
  - **转录回放里的插话只认宿主机记账**（`transcriptRows.interjectedPromptRows`）：
    转录里没有任何可推断的信息——实测 2.1.330，真 `priority=now` 的插话行与排队投递行
    字段集合完全相同（18/18），两者都带 `queue-operation enqueue/dequeue`、都有全新的
    `turnPosition`、都是 `origin:{kind:human}`。曾经按「一轮 = 提问 → 终止性
    `stop_reason`，中间出现的提问就是插话」来认，在本机 162 份真实转录上
    **14 条判定全部误判、真插话 0 条**。
    真正的来源是 `TranscriptPayload.interjected_uuids`：后端开 `--replay-user-messages`
    拿 CLI 的回显（带我们给的 uuid）才算得出来，落盘在 `<session>/interjections.jsonl`。
    这里只做 uuid → 行下标；名单为空（老会话）就一条都不认，插话退化成新一轮。
    **不要再加任何形状启发式**：误判会把两轮折成一整轮，耗时与用量相加（实测一段变
    43 分钟），而「仅最终回答」按合并后的轮切，会藏掉上一轮真正的结论。
    结果同时喂给两处，口径必须一致：`itemsFromTranscript`（打 `interjected`）与
    `turnsFromTranscript`（**不**按插话切轮）；后端 `history.usageFold` 只看 assistant 行、
    不需要插话名单。
  - **`isPromptRow` / `isLocalCommandEcho` / `isTaskNotification` / `isImageAnnotation` /
    `isInterruptMarker` 都在 `lib/transcriptRows.ts`**：`lib/normalize` 与 `usage.ts` 都要这份
    判定，而前者已经 import 后者，放任何一边都成环。`lib/normalize` 只是转手导出（调用方
    不用改）。`usage.ts` 原本自己写了一份、只挡 tool_result 与命令回显，`<task-notification>`
    会被当成提问把上一轮 token 结算掉——想清楚一件事要在两个文件里各看一遍，别再分叉。
  - **「这一轮结束没有」在轮级判定里还要看「是不是最后一轮」**（`turnSpans` 的 `isTail`）：
    会话正在跑的时候，前面的轮次**必然已经结束**（后面已经开了新一轮）。只看「会话在不在跑」
    一刀切的话，历史轮次会被全判成进行中，于是对话进行中整段历史的思考与工具都摊在外面。
  - **插话可能落在 `result` 之后，所以「本段里有 result」不等于这一轮结束**：插话没赶上当前
    回合时，CLI 会先把这一轮收尾（发 `result`）、再发一条 `system/init` 开新一轮把插话跑完
    （实测 2.1.328）。消息流因此是 `… result → 插话 → 新的思考/工具 → 新 result`。`turnSpans`
    的 `finished` 判据必须是「**最后一条内容之后**有 result」（`lastResult > lastActivity`），
    不是「本段里有 result」：按后者的话插话之后的思考与工具会和前半截一起收进「已完成」那一行，
    用户看到的就是「插了一句，后面的过程突然折起来了」（截图复现过）。`.durationMs` 因此是
    本段各条 `result.duration_ms` 的**和**（一段里可能有多条）。底栏轮数
    （`ChatPane` 的 `turns`）与计时行起点（`turnStartedAt`）同样跳过插话，否则底栏写着
    「2 轮」而刻度只有一格、计时还会倒回插话那一刻。
  - **紧跟在插话之后的 `result` 是「交棒」，不是收尾**（`lib/turnBounds.handoffResult`）：真实
    顺序是**本地插话气泡先落地、CLI 的 result 随后到**，那一刻 result 就是段里最后一条内容，
    上面的判据会立刻成立 → 收起行闪一下「已完成」，约 1 秒后新一轮思考到达又被推翻（截图
    复现过）。判据因此再加一条：result 往前数第一条有内容的条目若是插话（中间隔着思考/工具/
    回答都不算），这一轮按「还在跑」处理。**出错 / 被中断的 result 不算交棒**——那是真的停了。
    后端同一处也要配合：`session.handleLine` 的 `TypeResult` 分支在 `takeInterjected()` 成立
    时不把状态标回 `ready`（靠 `contentSeq`/`interjectSeq` 判断插话之后有没有产出内容），
    否则发送键、计时行、待发送队列仍会在那一秒里跳。
  - **收起行报口语时长并画一条分隔线**（`TurnCollapse`）：中文用 `formatDurationWords` 的
    「已完成，用时 3 分 15 秒」（`03:15` 要先心算，而这一行是一整轮的总括），英文沿用
    `formatDuration` 的 mm:ss。它下方必须有一条 `border-b`——这一行是「过程的总括」，正文是
    这一轮的结果，没有边界两者会糊成一团（DSH 同款）。**用主题色**（`border-brand/60`），
    与「最终回答前面那条」同一档：灰细线在正文里几乎看不见，读起来像排版失误。
  - **「结束」不等于「做完了」**（`TurnSpan.outcome` + `lib/process.isStopResult`）：
    用户按停止、上游报错、进程被结束都会让这一轮收尾，但收起行一律写「已完成，用时 …」
    等于告诉用户「这活干完了」——实测被打断的一轮就是这么显示的（截图复现过）。
    `turnSpans` 因此给每轮一个结局：`ok` / `stopped`（`result.subtype` 带
    interrupt/abort/cancel，**归一化之后中断的 result 是 `isError: false`**，所以只认
    subtype、不按 isError 猜）/ `failed`（`isError` 且不是中断）。一段里有多条 result
    时以**最后一条**为准（插话把一轮拆成几个子回合）。`TurnCollapse` 按它给三套文案，
    并且**中断/失败时不报用时**：那个数只说明「跑了多久然后被打断」，挂在「已完成」
    后面读起来就是完成耗时。文案对齐 DSH 的 `message.stopped` / `message.turnProcess.failed`。
  - **回放的轮也要有耗时**（`turnSpans` 的兜底）：实时路径的 `durationMs` 来自
    `result.duration_ms`，而转录里**没有 result 行**，刷新之后「已完成右边的用时」会全丢
    （踩过）。回放的条目带着转录里的时间戳，因此 `finished` 且没有 result 时长时，按这一段
    **首尾两条「有内容」的条目**（用户 / 回答 / 思考 / 工具，系统提示与 result 不算——截断时
    垫在前面的那条系统提示时间戳是「现在」）自己算，差值不足 1 秒就不报（多行共享时间戳
    时会出现 0，写「用时 0 秒」像 bug）。有 result 时仍以 CLI 的口径为准。
  - **底栏那行是「轮数 · 会话累计 token · tok/s」**（`UsageSummary`）：中间那个总量是
    `usage.sessionTotals` 的合计（会话累计 + 本回合已发请求的即时累计），与弹层「合计」
    同一个数；它回答「这条路花了多少」，和 tok/s 只报最近一次请求不是一回事。
    `formatTokens` 按 1024 进位、K/M/B 三档（十亿级写成 `1144.4M` 既难读又容易和 M 混淆）。
    **窄屏不折叠**：以前 `sm:hidden` 只留轮数，手机上就再也看不到会话总量与速度，
    与桌面模式对不上；左半边那句操作提示要带 `min-w-0 flex-1`，否则它按内容撑开、
    右侧用量被挤出屏幕。**进行中的那句不写「Claude 正在工作」**：在不在跑由计时行
    （少女祈祷中）与发送键形态说清楚，这行只留操作提示（Enter 排队 / Ctrl+Enter 插话）。
    **轮数同样取整份、不数已加载的 `items`**（`lib/turns.totalTurnCount`，读
    `historyPages[sid].turns`）：回放只下发尾部 8 轮，数 `items` 的话底栏永远写
    「8 轮」、要点「加载更早」才一格一格涨，而同一个界面的轨迹面板报的是整份轮数
    ——两处对不上（用户截图报过）。这条与「会话累计 token 由后端整份下发」是同一条
    规矩：能整份给的整量，就别拿这一页算。清单是上次拉转录的快照，**之后新开的轮按
    行号补上**（`items` 的 `row` 与清单的 `row` 同一坐标系，缺省或大于清单最后一轮
    的就是新的），否则聊到第 23 轮会一直停在 22。清单一行行号都没有时**不补**
    （没有可靠分界，补了就是重复计数）。整份重读的两条路径
    （`replayTranscript` / `refreshHistoryAfterAttach`）也必须顺手刷新这份清单，
    不然断线重连后轮数会退回窗口内的那几轮。
  - **页头标题右侧不挂「进行中」的状态灯**（`TopBar` 的那颗 `h-1.5 w-1.5 bg-brand` 已删）：
    在不在跑由计时行（少女祈祷中）与发送键形态说清楚，那颗点没有文案、不能点，
    与侧栏底部当年那颗连接状态绿点是同一类噪音（同 26.2）。别再挂回去。
  - **对话结束前不给复制按钮**（`replyCopy` 的 `finished` 参数）：跑到一半时「最后一条正文」
    只是半句话，挂个复制按钮既没意义，又会在过程里冒出来（表现为「思考过程下面多了一个
    复制按钮」）。轮次结束后才给，位置永远在最终回答那一行。
  - **纯空白的 thinking 块直接丢掉**（`lib/normalize` 的 `applyAssistant`）：上游在工具调用
    之间常发一个 `" "`（实测一次会话里 57 条），渲染出来是一行「思考过程 · 1 字」，点开只有个
    空格。判定用 `block.thinking.trim()`，不是真值判断（`" "` 是真值）。
  - **偏好只存 localStorage（`ccweb-process-view`）**，不进 `settings.json`；旧值
    `compact`/`grouped` 当年就是「折成一行组头」，按「简洁」读，不改写磁盘上的值。
  - **行内摘要必须 `min-w-0 truncate`，不能 `shrink-0`**：思考行的预览是一整行英文时，
    会把「思考过程」这个标题挤成 0 宽、并把整行撑出容器；组正文的 `overflow-y-auto`
    还会顺带把 x 轴变成滚动容器，于是出现一条横向滚动条。组正文的横向裁剪见下一条的
    `overflow-x-clip`。
  - **思考摘要紧跟在「思考」之后、从左往右读**（`Collapsible` 的 `summaryTail`）：摘要
    是「思考 —— 正在想什么」这句话的后半截，所以**不推到行尾、不 `ml-auto`**（靠右对齐
    会让它离标题半屏远，看起来像另一列的独立文本，截图里的观感就是那样），也**不做任何
    横向滚动/贴末尾**——文字从左往右长，最右超出宽度的那段裁掉或渐隐，读者永远从开头
    读起。已结束的块取首行（那是这段思考的标题，读开头）；`streaming` 时取最后一个已写完
    段落的首行（见上面那条）。**别指望 `justify-end` 或 `flex-row-reverse`**：
    flex 溢出的是主轴末端，LTR 下会从右边溢出去，正好裁掉最新的那几个字。也**不要改成
    横向 marquee/循环动画**：前端规范里循环动画只留给「进行中」（StateDot 的进度环、
    计时行的翻书），这一段文字不是那个语汇。
  - 组正文限高只在 `md` 以上生效（`md:max-h-[min(400px,50vh)]`）：手机上「页面里再套一个
    滚动区」很难摸到边界，展开的组直接跟页面一起滚；详细模式运行中不限高，卡片完整铺开。
    横向用 `overflow-x-clip` 而不是 `overflow-x-hidden`——后者会把元素变成滚动容器
    （另一轴被算成 auto），手机上又多一层能拦截触摸的滚动区。
  - 限高生效且那个方向还能滚时，正文边缘有 12px 渐隐（`styles.css` 的 `.process-fade-*`，
    用 `mask-image` 作用在内容上，不叠彩色层，深色主题不用另配颜色）；是否显示由
    `ProcessGroup` 里的 scroll/ResizeObserver 边缘跟踪给出，一屏放得下时不出渐隐。
- **工具卡片正文与紧凑行共用一份实现**：每个工具导出 `XxxBody`，`ToolShell` 只提供外壳
  （详细模式是带边框的卡片、紧凑模式是一行）；紧凑行展开后出现第二个标题、或两种模式
  信息量不一致，都是实现走偏了。**摘要必须兜底**（`lib/tools.toolSummary`）：未知工具回落
  第一个字符串参数，绝不能渲染成一行空白。
  - **MCP 调用的摘要默认清空，但注册项可以自己给一句**（`ToolRegistration.summary`，
    使用者是 `BrowserCard` 与 `WebCard`）：`· {"query":"…"}` 挂在行上占满宽度还读不出
    结论，所以 `ToolCardHost` 对 `mcp__` 一律置空；而**入参形状是本项目自己定**的那几组
    （内置浏览器十个、联网两条）摘要说得清——`点击元素 ref e3`、`打开网页 example.com`、
    `联网搜索 <查询串>` 比光写工具名有用。第三方 MCP 工具**不要**顺手给它写摘要：名字像
    不代表行为像（坑库 search-browser-oauth 的同一条口径）。
    **摘要与节点副标题互斥**：`ToolShell` 走节点副标题那一档时不渲染字符串摘要，所以给
    「有 `filePath` 的工具」再写一个 `summary` 是死代码（`officeSummary` 就是这么被删掉的）。
  - **工具的目标是文件却不属于文件工具时，由注册项交出路径**（`ToolRegistration.filePath`，
    同样是 `BrowserCard` 起的头）：`browser_screenshot` 存的那张图、`browser_open` 打开的
    工作区本地文件都要「相对路径 + 体积 + 点开」，与 `Read` / `Write` 完全同一条需求，
    但 `ToolCardHost` 里那张 `FILE_ROW_TOOLS` 名单是「CLI 哪个工具读写文件」的清单，
    **不要把 MCP 工具往里塞**。只交**绝对路径**：`ToolFileRow` 的「点开」按会话 cwd 解析，
    模型给的相对基准不一定是它，点过去可能是一张不相干的旧图。
  - **内置浏览器十个工具是「全名登记 + 共用一张卡」**（`tools/BrowserCard` +
    `lib/browserTools`，注册在 `ToolCardHost` 的 registry 末尾那个循环里）：不按
    `mcp__ccweb-browser__` 前缀动态判断，因为**别的服务也有同名工具**（Playwright 插件的
    `browser_click` 参数形状完全不同），按前缀匹配会把它们也认成自家的、渲染出一堆空字段。
    入参解析（哪些字段进标题行、哪些是 `key=value` 收尾、哪些落「其它参数」兜底）全在
    `lib/browserTools` 的纯函数里——字段名是 `backend/cmd/ccweb/browser_schema.go` 的契约，
    写进组件里就既测不了也对不齐。**schema 加了字段而前端没跟上时不静默丢掉**：认不出的键
    折进「其它参数」（`unknownInputJson`）。正文顺序是「脚本 → 调参 → 结果」，
    与 `Bash` 的「命令在上、输出在下」同一口径。
  - **本项目另外三组 MCP 服务同样有专属卡片**（联网 / Office / 自动化任务，共 10 个工具）：
    `WebCard` + `lib/webTools`、`OfficeCard` + `lib/officeTools`。它们的**结果是后端拼好的
    文本**，CLI 又**不转发 MCP 的结构化载荷**（实测 1430 条 MCP 结果里 0 条带
    `structuredContent` / 语义化 `toolUseResult`），所以卡片必须解析那几段固定文案。
    两条硬规则：
    - **解析失败一律退回原文**（`parsed: false` → 原样 `<pre>`）。后端改一句措辞不能让卡片
      变成空白，那是比 JSON 更难查的一类 bug；解析器的单测用的是转录里的真实原文。
    - **路径 / 地址要能点**，与内置文件工具同一套（`ToolFileRow` / 对话里那条链接的路）。
  - **这几张卡的正文零件只有一份**（`tools/McpBody`：脚本块 / 调参行 / 结果块 / 其它参数）：
    每块**自带框**（`rounded-xl border border-line bg-canvas`，与 `Collapsible`、`CodeBlock`
    的 `frame` 同一组 token）。手工卡片最初把内容裸贴在对话背景上，几段字连成一串散字
    （用户按截图要求「用个框包起来」）；后面几张卡各自抄一遍必然有一张抄漏。
    **短结果也包框、长结果进折叠块**，判据是行数不是工具名。
  - **文件类工具的标题行是「相对路径 + 体积 + 增删行」，而且能点开**（`tools/ToolFileRow`，
    对齐 DSH 的 file-mutation / read row）：`Read` / `Write` / `Edit` / `MultiEdit` /
    `NotebookEdit` 五个工具共用这一份，别在各自的卡片里各写一遍——「显示成什么、能不能点、
    点了去哪」有分支，分散开必然漂移。
    - **显示**走 `lib/filePath.relativeToWorkspace`：工作区内的绝对路径折成相对写法
      （`backend/config.go` 比 `/vol1/…/backend/config.go` 有用得多），工作区外**原样保留
      绝对路径**——那时前缀不是噪音，它是「这个文件不在这里」的唯一提示。
    - **改文件工具的路径永远打开 diff 面板（按轮次分两档）**：`ToolFileRow` 收
      `reviewable`（Edit / Write / MultiEdit / NotebookEdit 且 `diff` 非空、无 `isError`、
      有结果时传 true）与 `diffRef`（`toolUseId` / `itemId`）。
      1. **尾轮结束且后端基线可用**（`ToolReviewContext`，由 `MessageList` 只挂在尾轮
         已完成的过程子树、且 `gitTurn.available` 为真时提供）：点击走
         `openReview(sessionId, path)` → 右侧栏 `ReviewPanel`（轮初 ↔ 轮末 unified diff，
         tooltip / aria 写「查看本轮改动」）。
      2. **其余轮次**（进行中 / 历史轮 / 后端无基线 / 不在本轮摘要里）：
         `ToolEditDiffContext` → 右侧栏「编辑改动」标签（`rightTabs` 的 `edit` 种类 +
         `EditDiffPanel`）。面板按 `toolUseId` / `itemId` 从 `useAppStore.items` 现取工具
         条目、用 `toolDiffSections` 算补丁（与展开卡片正文同一份解析 + `DiffLines`
         渲染），所以实时 / 历史轮都能看，且随流式结果更新（tooltip / aria 写「查看本次
         改动」）。**不要把补丁正文存进 localStorage / store**：标签只存调用标识与路径。
      3. 两者都没有（单测 / 子代理面板没有 context）才走下面三条打开文件的路；
         Read / 截图 / 审批入参不标 `reviewable`。
      **别在轮未结束时去问 `turn-changes`**：后端首次查询就把结果冻结落盘。
    - **点开**分三条：工作区内的普通文件 → **一个文件一个独立标签**（`rightTabs` 的
      `file` 种类 + `components/right/FileTabPanel`，对齐 DSH 的 `file:` viewer；
      `ToolOpenFileContext` 那条链由 ChatPane 提供，它会顺手把侧栏打开——只登记请求的话
      侧栏收着时没人消费，点了什么都不发生）；图片 → 就地弹窗（`ImageLightbox`，工具结果里
      的字节优先，磁盘那份可能已经变了；灯箱里的「在右侧栏打开」**同样落成独立文件标签**，
      不是「文件」标签的预览态）；**工作区外的非图片同样落成独立文件标签**，只是带
      `host` 标记、走 `/api/fs/host-*` 那一组（不做工作区围栏，边界靠 `s.authed`）。
      **以前那档交给 `openFnosFile`**（宿主按扩展名挑默认应用），但飞牛文件管理器只认
      存储卷、打不开系统盘上的路径——思维链里那些 `/tmp/…` 的产物在 NAS 上等于
      「点了没反应」。
      **工作区外的图片也弹窗，不走宿主**（`ToolFileRow.loadOutsideImage`）：思维链里读的
      基本都是 `/tmp/…` 这类临时路径，宿主那边看不到，而端口访问（TCP）时页面根本不在宿主里；
      字节走 `POST /api/fs/host-file`（宿主文件读取口，**不再有类型与大小限制**，对齐 dsh），
      拿到的 data URL 按路径缓存，关掉灯箱再点不重下。
      **不要为此放宽 `/api/fs/raw` 的围栏**：那条是给工作区文件内嵌预览用的。
      灯箱这档仍只认图片扩展名（`isHostImagePath` 的五个，不含 bmp/ico）——不是后端拒收，
      而是灯箱只对图片有意义，其余类型落到右侧栏的 host 文件标签（文本 / Office / PDF 都能看）。
      **交出去的必须是折好的相对写法**：侧栏的 `/api/fs/file` 走 `fsapi.cleanRel`，
      拒绝绝对路径（`host` 那一档反过来，交的就是绝对路径）。
      **为什么不是「文件」标签的预览态**（踩过）：那个预览会把树临时换掉，点第二个文件就把
      第一个顶掉，翻不回去；用户的原话是「应该在独立标签打开，参考 dsh 那样」。现在同一个
      路径再点只切回已开着的那个标签，不同文件并排留着。文件标签与终端一样按序号续编
      （`maxFileSeq`），关掉中间那个也不重排。
    - **虚线底边只画在路径那几个字下面**（`border-b border-dashed` 在按钮自己身上），
      它和正文里的链接是同一套「这里可以点」的语汇。**不能画到整行上**：整行里还有
      展开/收起，底边一横到那边就会让人以为点哪里都是开文件。
    - **紧凑模式下路径不能压在折叠按钮里**：嵌套 `button` 是非法 HTML，点路径还会冒泡成
      「展开卡片」。`ToolShell` 的 `subtitle` 因此接受 `ReactNode`——字符串照旧一行省略，
      节点（路径行）当兄弟节点摆在折叠按钮**右边**。
    - **体积走 `GET /api/fs/stat`（只 stat，不读内容）**：文件卡片一次能出几十张，
      为了一个「1 KB」去 `/api/fs/file` 读整份文件（最大 4MB）是本末倒置。前端按
      `cwd + path` 记模块级缓存（`null` 也缓存，否则一次失败会随每次滚动重试）。
      拿不到体积就**不显示**，不写 0 或「—」——那看起来像「文件是空的」。
      **但「没跑到」与「跑过了没有」要分开**：卡片是在 `tool_use` 到达时就挂载的，
      那时 `Write` 要建的文件还不存在，请求打回去是 404。把这条 404 当结论缓存住，
      文件写完之后体积**永远**不出现——一张写卡报不出它写了多大。所以
      `ToolFileRow` 收 `settled`（= `doneAt !== undefined`）：没跑完时「没有」不落缓存，
      跑完（依赖变化触发重问）再问一次；跑完仍然没有才缓存，那才是真的找不到。
    - **`Read` 有自己的卡片**（`tools/ReadCard`）：兜底卡片那一行只有「读取文件」四个字，
      读的是哪个文件要展开参数里的 JSON 才看得到。正文仍是折叠块里的结果文本。
    - 路径从 `ToolFileRow.filePathOf` 取（`file_path` → `path` → `notebook_path`），
      只认第一个的话笔记本类工具会显示成一行没有路径的「编辑笔记本」。
  - **只认得出名字的工具要写「调用工具」前缀，子代理写「创建子智能体」**（`lib/tools.toolCallTitle`
    + `AgentCard.agentTitle`）：MCP 工具（`mcp__…`，**未收录时**只留最后一段）与 CLI 版本漂移带来的
    新工具在标题位上**只有一个裸名字**——`web_fetch` / `SomeFutureTool` 看不出这是模型调了一个
    工具，而不是它自己说了个词。收录过的工具不加前缀：它们本来就是一句人话
    （`运行命令` / `读取` / `编辑` / `联网搜索`），再叠「调用工具」是同一件事说两遍，还从后面的摘要里扣掉
    四个字的宽度。子代理那边加的是角色词（`创建子智能体 审查后端`）：只写任务描述的话，
    那一行读起来像一句自然语言，而「子智能体」在页头与右栏标签里已经是固定说法。
    **前缀只加在标题上**：`agentLabel`（按钮、`showSubagent` 的标签、右栏标签页标题）不带头，
    那里写「创建子智能体 …」既长又不像一个名字。
    - **MCP 工具另有一张短名表**（`lib/tools.MCP_TOOL_LABELS`），别往 `TOOL_LABELS` 里塞：
      后者是「CLI 内置工具」的清单（收录门槛是「确认过那一版真的存在」），MCP 工具是装上去的
      服务，名字不归我们定义。查表键是**短名**（`web_search` / `browser_click` /
      `schedule_create`），所以换服务名不影响。
      只收语义明确的：`web_search` / `web_fetch` 是内置 `WebSearch` / `WebFetch` 的替代品；
      `browser_*`（10 个，见 `backend/cmd/ccweb/mcpbrowser.go` 的常量表）与 `schedule_*`
      （3 个，见 `internal/gateway/schedules_api.go`）是本项目自己的服务，工具名与行为一一对应。
      第三方服务里名字像不代表行为像，猜错会让标题写一句假话——没收录的照旧回短名
      （`调用工具 stat`）。
    - **`lib/subagents.subagentLastAction` 那边仍只截短名**：它在 Zustand 的 selector 里算
      （拿不到 `t`），拼的是子代理那一行的「此刻在做什么」，不是主流程的步骤标题。
      两处措辞不同是刻意的，别为了「统一」把 i18n 拖进 selector。
    - **`ToolSearch` 要收录，不能让它走兜底**（用户截图报过）：它是 CLI 的内置工具
      （2.1.325 起 MCP 工具默认延迟加载，模型先 `ToolSearch` 才拿到 schema，见坑库
      search-browser-oauth），不收录时那一行是「调用工具 ToolSearch」——读起来像在调一个
      叫 ToolSearch 的外部工具，而它其实是模型在**找工具**。现在叫「查找工具」。
      收录门槛不变（「确认过那一版真的存在」）：本机转录里 32 次调用、`ToolSearch` 也是
      内建延迟加载机制本身，不是推测出来的名字。
      **摘要留空**（`rawToolSummary` 显式 `return ""`）：query 是模型自己拼的检索式
      （`select:Read,Bash,Edit,…` 常常几十个名字），挂在步骤行上会把整行占满还读不出
      结论。以前它从兜底分支漏出来（入参里只有一个字符串参数），那是巧合不是设计。
      它的 `tool_result` 是 `tool_reference` 块（没有 `text`），`textOfContent` 会把它
      JSON 化——所以有专属卡片（`ToolSearchCard`）把 `matches` 列成清单，卡片上只留清单。
    - **内置工具名单要跟着 CLI 版本补齐**（用户截图报过「调用工具 TaskStop」）：2.1.337
      的工具集里后面这些也在实际调用中出现，`TOOL_LABELS` 一次收全——`TaskStop`（后台任务
      的中止；`KillShell` / `KillBash` 是它的旧名）、`SendMessage` / `ListAgents`（多会话
      那一对）、`EnterPlanMode` / `EnterWorktree` / `ExitWorktree`、`CronCreate` /
      `CronDelete` / `CronList`、`ScheduleWakeup`、`Workflow`、`ReportFindings`、
      `Monitor`、`PushNotification`、`WaitForMcpServers`、`ListMcpResourcesTool` /
      `ReadMcpResourceTool` / `ReadMcpResourceDirTool`、`PowerShell`、`DesignSync`。
      **`Cron*` 与 `MCP_TOOL_LABELS.schedule_*` 措辞必须分开**：后者是本项目的自动化任务
      （设置页有界面、落 `schedules.json`，叫「自动化任务」），前者只活在 CLI 会话里
      （叫「定时任务」）。两件事写成一个词，用户会去设置页找一条根本不存在的任务。
      收录门槛不变：名单来自本机 `~/.claude/projects/*/*.jsonl` 的 `init` 行
      （`tools` 数组 + `ToolSearch` 的 `tool_reference` 清单），不是照着文档猜的。
      **`TaskOutput` 不要收**：2.1.337 已删（CLI 自己的提示是
      "the TaskOutput tool was removed"，读后台输出改用 `Read`），留着只会多一条没人
      会命中的名字。
      **这三条摘要也要在 `rawToolSummary` 里显式接**，别让它们走兜底——
      兜底取的是「第一个字符串参数」：`Workflow` 会吐 `script`（整份 JS 的前 160
      字符）、`CronCreate` 会吐 `cron`（`0 9 * * *`，读者要自己反推几点跑什么）、
      `SendMessage` 会吐 `to`（只有收件人，看不出发了什么）、`ReportFindings` 会先撞
      `level`（`high`）而不是 `findings.length`。三档都空时留白，不要退回兜底。
    标题带了前缀之后，**判「摘要与标题重复」要认 `title.endsWith(" " + summary)`**
    （外加完全相等的老口径），不能再只按相等比——否则摘要那一半会在标题后面再写一遍
    （`调用工具 web_fetch  web_fetch`）。前缀与摘要之间那个空格不能省：少了它，
    `运行命令` 会把摘要 `命令` 也当成重复吞掉。
    - **标题的宽度上限只在「右边真有东西」时才生效，而且两种副标题不一样**（`ToolShell`
      的 `titleWidth`）：`max-w-[45%]`（紧凑）/ `max-w-[50%]`（详细）是给**摘要**留位置
      用的，不是标题本身的规定。摘要为空时还按它卡，标题会先被截成「调用工具
      browser_screensh…」，而右侧一片空白（截图复现过）。MCP 调用（摘要被清空）与子代理行
      （摘要就是标题后半截）都会落到这一档。规则是：
      - **字符串摘要**（摘要就在折叠按钮里，按钮被 `flex-1` 撑满整行）→ 标题让位、按
        `45%` / `50%` 卡，有确定值；
      - **节点副标题**（路径行，`ToolFileRow` 那个按钮是**内容宽度** `shrink`）→ **不能带
        百分比上限**：百分比 `max-width` 的包含块宽度又由内容决定，循环了，Chromium 在这种
        循环里把百分比当 `auto`，于是标题被压到极窄——`打开网页` 截成 `打开…`、右边一片
        空白（预览截图复现）。这一档标题按内容占宽，挤不下由路径行自己 `truncate`；
      - 两者都没有 → 标题 `flex-1` 吃掉剩余宽度。
      三档都带 `truncate`，超长仍省略，只是不再提前放弃。`ToolCardHost.test` 钉住前两档，
      `BrowserCard.test` 钉住节点那一档（内置工具里两个字的名字恰好没暴露这个 bug）。
  - **兜底卡片（`tools/GenericCard`）按入参形状摊，不再整份摊 JSON**（2.1.346 实测后改）：
    以前是「参数 / 结果」两个折叠块，参数整份 `JSON.stringify` 进代码块。现在正文直接走
    审批卡那套（`lib/toolInput.describeToolInput` + `components/permission/InputBody`，
    `tone="neutral"`）：路径可点、命令走命令区、diff 走行级、其余按值形状摊。**只有两处
    不同**：`InputBody` 的配色按 `tone` 切（审批卡琥珀 / 兜底卡片中性），
    `describeToolInput` 的 `keepDescription` 在兜底卡片里传 `true`——审批卡里
    `description` 在标题下已经显示过、正文再写就是重复（`Skill` 更是一千多字的说明），
    而兜底卡片没有那个副标题，MCP / CLI 新工具常把 `description` 当普通字段带回来，
    吞掉就是丢字段。改 `describeToolInput` 时两套用法都要照顾到。
  - **CLI 内置工具（非 MCP）同样有专属卡片**：`tools/TaskCards`（TaskCreate / TaskUpdate /
    TaskGet / TaskList，解析在 `lib/taskTools`）+ `tools/CliCards`（ScheduleWakeup /
    Cron* / Monitor / TaskStop / Workflow / SendMessage / ReportFindings / EnterWorktree /
    ExitWorktree，解析在 `lib/cliTools`）。**它们的状态与结果形状都是实测的**（2.1.346 隔离 HOME 下
    `-p --input-format stream-json --output-format stream-json` 跑出来的真值，夹具照抄）：
    - 结构化优先（`tool_use_result` → `ToolItem.structured`）：
      `TaskCreate` 的 `{task:{id,subject,description}}`、`TaskUpdate` 的
      `{success,taskId,updatedFields,statusChange}`、`TaskList` 的 `{tasks:[…]}`、
      `TaskGet` 的 `{task:{…,status,blocks,blockedBy}}`、`CronCreate` 的
      `{id,humanSchedule,recurring,nextFireAt}`、`CronList` 的 `{jobs:[…]}`、
      `Monitor` 的 `{taskId,timeoutMs}`、`TaskStop` 的 `{message,task_id,task_type,command}`、
      `Workflow` 的 `{workflowName,runId,taskId,summary,scriptPath}`、
      `SendMessage` 的 `{success,message,resumedAgentId?,queuedForAgent?,pin}`、
      `Enter/ExitWorktree` 的 `{worktreePath,worktreeBranch,restoredCwd}`。
    - 文案兜底（结构化被裁时）：`Task #1 created successfully: …` / `Updated task #1 status` /
      `#1 [pending] 标题 [blocked by #1]` / `Task #1: 标题\nStatus: …\nDescription: …` /
      `Scheduled recurring job <id> (…)` / `Cancelled job <id>.` / `No tasks found`。
      **两套都认不出来时退回原文，不猜**（`TaskStop` 失败时 `structured` 是一句
      `Error: …` 字符串、`SendMessage` 失败时 `is_error` 仍是 false 而 `structured.success`
      是 false —— 这两个坑都踩过，用例钉着）。
    - **`SendMessage` 的 `subscribe` / `notify_when_idle` 等新参数由入参照常漏出**，
      不静默丢（走 `lib/toolInput` 的「其余字段」一档）。
  - **Bash 的紧凑行摘要取 `description`，不是命令首行**：`description` 是模型自己写的
    「这条命令在做什么」（本机 966 条 Bash 调用里 918 条带它）。命令常是
    `cd … && grep -rn …` 这种从开头看不出目的的长链，而标准/简洁档那一行只有几十像素，
    摆命令首行等于两档都读不出意图。没带 description 时才 `firstLine(command)` 兜底
    （老版本 / 部分中转会缺，空串按没给处理）。命令本体在展开的正文里照旧完整可见。
    详细档的卡片副标题本来就用 `description`（`BashCard`），这一改让三档口径一致。
  - **复制按钮不能浮在可横向滚动的命令块上面**（`BashCard` 的命令行 + `CopyCodeButton`）：
    绝对定位的浮层会一直压着文字，只有把命令拖到最右侧才看得见被盖住的那几个字（截图
    复现过）——给 `pre` 加 `pr-*` 也救不了，滚动时内边距跟着文字一起走。正确结构是
    「深色底由外层那一行给，里面 `flex` 出 `pre.min-w-0.flex-1.overflow-x-auto` + 按钮」，
    按钮是兄弟节点，文字滚到头只会停在它左边（`ToolCardHost.test` 有回归用例钉住
    「按钮不在 `pre` 里」）。输出那块是折叠块标题行上的 `actions`，本来就不压内容。
  - **命令块自己画滚动条 + 在文字下面留一条带子**（`.code-scroll`，`styles.css`）：
    浏览器默认的 **overlay 滚动条是画在内容上面的**，命令一横向滚动，那条滑块就横穿
    这一行命令（截图复现过）。两条一起做才稳：① 自定义 `::-webkit-scrollbar`（8px、
    半透明白滑块——底色永远是 `#0f1115`，不能跟着主题变亮）；② `pb-2.5` 在文字下面
    留 10px 带子。只靠 ① 的话 headless / 移动 WebView 仍是 overlay（实测
    `offsetHeight - clientHeight` 为 0），滑块照样压字；只靠 ② 的话浅色主题下是一条
    亮灰条。实测（Playwright）：文字底沿在 pre 顶部 18px，8–10px 滑块从 20–22px 起，
    不重叠。
- **分组只影响渲染**：`Item`、`seq`、id、`data-item-id` 与转录回放都不动，「最近 80 条」的窗口
  仍按原始条目算，`start` 记的是原始下标。
- **对话区右下角必须有「回到底部」按钮**（`MessageList`）：不贴底时出现，圆形、带下箭头；
  不贴底期间来了新消息时按钮上点一个强调色小圆点，`aria-label` 换成「有新内容，回到底部」。
  点击后恢复贴底跟随；`prefers-reduced-motion` 下直接跳，不做平滑滚动。
  **触屏要在 `pointerdown` 就跳、并先刹住惯性**（见上面第 39 条 `withMomentumStopped` 那条）：
  只挂 `onClick` 的话，惯性中的第一下被浏览器当刹车吃掉，用户看到的是「点了没反应」。
  **但按钮必须留到这次点击结束才卸载**（`fabHeld`）：按下即卸载的话，抬起时那次 `click`
  会落到按钮让开的那一格上，而那一格常是一条过程行——「点了回到底部，思维链却自己展开了」
  （细节与不能加 `pointer-events-none` 的理由见同一条注释）。
- **贴底跟随必须认「内容变高」，不能只认「条数变化」**（`lib/scrollFollow.ts` 的
  `useFollowGrowth`）：展开思考过程 / 工具卡片、图片加载完成、过程组展开某一步，都只是
  高度变化而不改 `items` 条数，只跟条数的话新露出来的正文留在视口外——表现是「点开没反应，
  得自己往下滚」。规则只有一条：**贴着底就跟、往上滚过就不跟，滚回底部自然恢复，界面上
  不显示任何状态**（不要加「自动滚动已暂停」之类的提示）。
  - **贴底与否只认滚动方向，不认「距底多远」**（`MessageList.onScroll`）：跟随把 `scrollTop`
    推到底之后，流式内容常在下一个 scroll 事件被处理前又长高一截，事件到达时距底已 > 100px，
    按距离判会当作「用户往上翻了」把跟随悄悄关掉——表现是「滚着滚着突然不跟了，得手动点
    一次回到底部」。现在只有 `scrollTop` 变小（往上滚）才停、滚动到底才恢复。
  - **`useFollowGrowth` 不自己按几何算贴底**：它只认调用方给的 `shouldFollow`
    （`MessageList` 传的是 `follow.following`）。在 `ResizeObserver` 回调里现算
    `scrollHeight - scrollTop - clientHeight` 必然得出「不贴底」（内容变高的瞬间
    `scrollHeight` 已经变大、`scrollTop` 还没动），于是永远不跟。
  - **滚动容器自身的高度变化也要重新贴底**（`MessageList` 的 ResizeObserver）：输入区上方的
    审批卡片、任务清单、「少女祈祷中」计时行出现/消失都会挤占它的高度。高度一变，`scrollTop`
    停在原处就不再是最底部（内容没动、视口变矮了），表现是「回到底部」按钮自己冒出来、还带个
    「有新内容」圆点，像是用户自己翻上去了。这里**不做**「已经在底部就跳过」的优化：回调的
    触发原因就是几何变了，此刻按旧的 `scrollHeight/scrollTop` 判断会跳过写入。
    判贴底仍然只认 `stick`（由 `onScroll` 的方向维护），不要在尺寸回调里现算几何。
  - **用户自己发消息时强行回到底部并恢复跟随**（`MessageList` 的 `lastUserSent`）：他往上翻着
    读历史、直接发一句话，界面却停在他读的那段——自己刚发的气泡和后面的回复全在视口外，
    看起来就是「发了没反应」。判定是「最后一条 item 是 user，且它的 id 与上一次见到的不一样」，
    写在那个 `useLayoutEffect` 里、**早于 `!stick.current && hidden > 0` 的视口还原**（顺序反过来
    会先滚到底再按旧距离还原回去，闪一帧再跳回）。**这是唯一会强行接管滚动的情况**：别人发来的
    消息（另一台设备、定时任务投递）仍然遵守「往上翻就停下，只点亮『有新内容』」。
- **刻度高亮在贴底时直接取最后一轮**（`lib/turns.activeTurnIndex` 的 `atBottom`）：
  贴底那一刻视口顶部通常还停在最后一条回答的开头（一轮的末尾可能就是整屏），按
  「视口顶部落在哪一轮」算会一直亮着倒数第二轮，看起来「滚到底了刻度却没走到最后一个」。
- **三栏表头统一 `h-14`（56px）**：左侧栏品牌行、对话 TopBar、右侧栏标签行在同一个 flex 行里，
  高度不一致时分隔线会错开 4px（截图里一眼能看出来）。新增表头不要再写
  `h-[58px]` / `h-[52px]` 这类魔法数字。**只有对话和右侧栏画 `border-b`**：
  左侧栏品牌区和工作区之间不画线（留白够了，画线反而把侧栏切成两截）。
  **触屏上三处一起长到 60px**（`pointer-coarse:h-15`），仍然是一条线：四个位置
  必须同时改——`Sidebar` 的品牌行、`TopBar`、`RightSidebar` 的标签条、以及
  `PageShell`（功能区整页视图的外壳，它自己声明「与对话区共用表头高度」）。
  漏掉任何一处，那个页面上就会有一条横线错开 8px。
  **水平内边距不跟着触屏放大**（`px-3 md:px-4` 保持不变）：它对齐的是标题与左右两栏的
  **左右沿**，跟着放大等于把标题对齐到另一条竖线。
- **左侧栏的行高只改一处：`styles.css` 的 `.side-row`**（触屏 `padding-top/bottom: 8px`，
  24 → 34px）。它是左侧栏所有行的共同壳（工作区 / 会话 / 功能区 / 「展开其余」/ 底部
  设置），逐行加 `pointer-coarse:py-*` 时漏掉边缘那几行，同一列里就会有两种行高。
  右侧栏没有这样的共同壳，那边是逐处 Tailwind 类，判据一致。
- **右侧栏停靠要看视口**：`clampWidth` 除了用户拖动值与 70% 视口上限，还要给对话区留
  `MIN_CHAT_WIDTH`（420px）；视口小于 `280 + 420 + 300 = 1000px` 时改成浮层（`fixed` + 遮罩），
  不再和对话抢横向空间。不要再写死 `md:relative` 那一套。
  **宽度必须由「用户偏好 + 当前视口」派生**（`preferredWidth` 存偏好、`useViewportWidth()`
  跟踪 resize、渲染时 `clampWidth(preferredWidth, viewport)`）：只在拖动时 clamp 的话，
  窗口缩小后右侧栏不会自己变窄，会一直把对话挤成一条缝，直到用户拖一下才被纠正。
- 设置页是居中模态（移动端全屏），左导航分「通用 / 目录 / 代理 / 部署 / 访问 / 关于」
  ——模型 / 技能 / 插件 / MCP 四页已移到左侧栏功能区（整页视图，见规则 26.1，docs/pitfalls/ui-motion-settings.md），
  **模型页排功能区第一位**（整页版 `settings/ModelsSettings`，它自己渲染 `PageShell`：
  标题只由页头给一份；**保存键在页头右侧**、文案就是「保存」，正文底部那条
  `border-t` + 保存行已删掉——整页视图没有页脚，把唯一的动作钉在屏幕最下方既够不着，
  又白白多切一条分隔线）；
  「目录」页只列飞牛已授权目录并提供添加/撤销（`DirsSettings` + `useDirsStore`）：
  **不打开目录、不标目录徽章、不写说明**，列表 `w-full` + 路径 `truncate`（完整值进 `title`），
  撤销前 `askConfirm`。后端给 `error` 时说原因（不在统一网关下 / 缺 token / scope 未声明），
  不能当成「还没有授权目录」；**`protected` 里的路径（应用自己的安装目录 / 数据目录）不给撤销按钮**
  ——后端也会拒绝，见根 AGENTS.md 坑库 [`4.6.2`](../../../docs/pitfalls/fnos-acl.md)；
  「访问」页管**端口访问开关（默认关闭）**、TCP 端口（默认 3141，保存后立即换监听）、
  访问密码与**登录有效期**：
  开启后经 TCP 访问必须用密码登录（单密码、无用户名），unix socket 入口免密；
  密码有基础复杂度（`lib/password.ts`：≥8 位、含字母与数字），只以摘要落在服务端；
  端口范围 1025–65535（`lib/access.ts`），越界时保存按钮置灰；
  登录有效期 12–72 小时、步进 12、默认 24（`lib/access.ts` 的 `clampLoginTTL`，与后端
  `settings.Min/Max/StepLoginTTLHours` 对齐）：登录态存在服务端，重启进程/升级应用不会掉，
  有效期是它唯一的过期边界；只有值真的变了才把 `login_ttl_hours` 写进补丁；
  端口冲突等保存失败要把后端原因就地显示（不只靠全局错误条）。
  改密码后若当前通道是 `tcp`，要用新密码重新登录换会话令牌，
  否则下一个请求就 401；unix 通道绝不覆盖环境变量令牌。
  「关于」页只放：一句话特性、版本号（`/api/info` 的 version）、致谢
  （DeepSeek / DeepSeek Harness / dsh-better-sidebar），以及**标题右侧的 GitHub 图标**
  （只有图标不带文字，`aria-label` 说明是仓库链接，`https://github.com/shuangji66/claudecode-webui`，
  `target=_blank` + `rel=noreferrer`）。不要再加「源码」区块或运行形态说明。
  不要把设置项塞进这一页。通用设置即时保存，
  模型配置（功能区那一页）在页头右侧那颗「保存」统一提交，代理保存后重启所有 claude 会话。
  **「通用」最底部那行「自定义」换的是计时行那句「少女祈祷中」**（`lib/waitLabel.ts`，
  只存本机 `ccweb-wait-label`，与主题 / 过程展示同一类；空串 = 用内置文案）。三条：
  ① **说明只有一句**（`SettingRow` 的 `desc`：换的是哪句话 + 长度口径），输入框的
  `placeholder` 就是内置文案；别再往下叠第二行解释；
  ② 口径是**显示宽度 6–12**：汉字（及全角 / 假名 / emoji 这类宽字符）算 2，其余算 1，
  所以**中英混写没有额外限制**（`waitLabelWidth`：`祈祷中ab` = 8、`少女` = 4 不合法）。
  别再退回「纯汉字或纯字母数字二选一」那种按字数判的口径——「等待中ab」是一句正常文案。
  不合法时输入框标红 + 失焦后回退到上次生效的值，`setWaitLabel` 对不合法值是 **no-op**
  （别改成「清空」，那会让时钟行突然变回内置文案）。输入框右端还有一个**宽度计数器**
  （`{width}/12`，`pointer-events-none` 绝对定位，不改行高）：说明里那句「汉字算 2」
  要靠它才对得上号——中英混写时光数字数看不出宽度；
  ③ `TurnTimer` **整行**（自定义文案 / 秒数 / 沉默提示）都用 `text-brand`：它说明「这一轮
  还在跑」，灰细字在深色底上几乎看不见，三种灰度叠一行还会像三块不同的信息。
  「部署」页管 claude 版本（下载源 / 安装进度 / 切换生效版本），切换只影响之后新建的会话。
  「技能」页有「导入」（`SkillImportDialog.tsx` + `store.importEntries / importFromPaths`）：
  一次多条，来源是本地文件/文件夹（内容在浏览器里，逐条 `PUT /api/skills/doc`）或飞牛选择器
  挑的 NAS 路径（交给后端 `POST /api/skills/import`，只认 SKILL.md）。飞牛选择器带
  `accept: [".md", ".markdown"]`（`pickFnosFiles` 的参数）——那只是选择器的门帘，
  前端 `isSkillFile` 与后端 `readSkillSource` 各自仍要挡一次。目标作用域与工作区
  在弹窗里选，与页面上的工作区下拉是同一个状态；同名标「覆盖」。**点「导入」后弹窗
  自己关掉**，逐条结果（成功数 + 每条失败原因）交给页面上的提示条（`SkillsSettings` 的
  `importNotice`，可手动关闭）——不要在弹窗里再摆一个「关闭」按钮：右上角 × 与 Esc
  已经能取消，两个按钮干同一件事只会让人以为有什么没做完。名字推断与合法性判定在
  `lib/skillsImport.ts`（纯函数、有单测），不要在组件里再写一份。**失败不许静默**：
  读不出来的文件要说出文件名与原因（成功的照常入清单），名字还空着的条目直接拦住导入
  ——按钮上写着「导入 N 个」，少导一个却不说，用户只会以为功能坏了。
  「技能」页读写 SKILL.md（`store/useSkillsStore.ts` 收敛请求）：个人技能对所有会话生效，
  项目技能跟着**页面上选中的工作区**走（`lib/workspaceTarget.ts`，与 MCP 页同一套；
  新建表单里也能直接选作用域与目标工作区，不跟活动对话）；claude.ai 同步来的只读。
  改完 claude 会在当前会话内热加载，不要提示用户重启。这一页是满高 flex，
  **底部按钮行必须留 `pb` + 安全区**，否则「创建/取消」会贴着弹窗下沿。
  「插件」页驱动 `claude plugin`（`store/usePluginStore.ts`）：已安装列表、marketplace 增删改、
  可用插件浏览、详情（组件清单 + token 成本）。**变更动作是后台任务**：发出请求后轮询
  `/api/plugins` 的 `job.phase`，期间按钮置灰；装/停用/更新后要重开会话生效。
  **轮询失败必须把 `pollTimer` 置空**：`load()` 用 `!pollTimer` 判断「要不要接着轮询」，
  定时器触发后句柄不会自己消失——不清的话一次网络抖动就让「正在安装」永久卡住，
  只能刷新页面才恢复。
  「详情」对已安装插件用 `plugin details`，未安装的只有清单文件里的信息（`inspect`）——
  文案要区分这两种来源，不要把小标题当成完整清单。
  **详情是页内视图（列表 ↔ 详情，带「返回」），不要再叠一层 Dialog**：手机上
  「设置模态 + 底部 sheet」互相盖，清单根本翻不动；页内视图还能整页滚动、直接操作
  （安装/停用/更新/卸载）。CLI 原文用 `pre` + `whitespace-pre-wrap` 自动换行，
  不要横向滚动——右侧被切掉会被当成「显示不全」。
  **「可安装」不能整段铺开**（官方市场实测 3743 条、全量 JSON 1.27 MB）：
  过滤与分页都在**服务端**（`GET /api/plugins/available`，见 `lib/plugins.ts` 的
  `availableQuery`），前端只拿一页（`AVAILABLE_PAGE_SIZE` = 20），底部「显示更多」按
  offset 追加。顶部给搜索框（250ms 防抖，别每敲一个字发一次）、市场筛选下拉、
  「只看未安装」；计数在过滤时显示「命中 / 总数」。目录缓存由后端落盘，重进设置页
  直接读缓存——不要在前端再存一份全量列表。
  插件能声明 hooks / 自带 MCP server（等于执行第三方代码），有条件时必须标红提示。
- 「MCP」页读写 claude 的两份配置文件（`store/useMcpStore.ts`）：用户级 `.claude.json`
  与项目级 `.mcp.json`，可增删改、停用/启用、探测连通性。**必须提示「重开会话才生效」**
  （MCP server 在会话启动时连接），停用项要标出来并说明「配置已摘到本应用暂存」。
  表单转换在 `lib/mcpForm.ts`（参数一行一个、环境变量 KEY=VALUE），不要塞进组件。
  「MCP」页顶部还有**内置搜索**（`SearchSettings` + `useSearchStore`）：基地址/密钥/条数、
  测试连接。**这一块没有「注册 / 移除」按钮**：`ccweb-web` 与另两条内置服务一样由后端维护
  （`EnsureSearchMCP`，保存配置即同步），这里只显示「已注册 / 未注册」与一句
  「去下面的用户级列表里停用」——同一份配置两个入口，删掉之后设置里还写着已启用、
  工具却没了。密钥框永远留空回填、空输入=不改，**界面上也不显示脱敏串**
  （连密钥尾巴都会在截图/录屏里流出去）：已设置只体现在 placeholder「已设置（留空不修改）」
  与「清除密钥 / 清除」按钮上。模型页的 API 密钥同理。
- 模型页提供商只有一个时默认展开，多个时默认折叠；新建提供商可以选预置（自动填
  ID / Base URL，**不填模型**）或选「自定义」手填 ID；显示名留空跟随 ID。
  模型走「获取可用模型」弹窗逐条勾选（对齐 DSH）：**缺 API 地址或密钥时**改为读
  `lib/providerCatalog.ts` 的本地预置清单（端点在那种状态下只会回 401 / 地址不合法），
  弹窗要说明这一屏不是端点回答的。
  **密钥只有一个输入框**，放哪个请求头由「高级设置 → 认证方式」决定（`x-api-key` →
  `ANTHROPIC_API_KEY`，`bearer` → `ANTHROPIC_AUTH_TOKEN`）：对话请求由 CLI 发出、
  无法在 401 之后换头重试，所以这是个必须在起进程前定下来的配置，不是两个密钥。
  预置按端点带默认值（`ProviderPreset.auth`，没标的 x-api-key），自定义中转默认
  x-api-key；探测（`ProbeResult.auth_switched_to` / `ModelsResult.auth.switched_to`）
  发现换个头才成功时，卡片把它写回表单并提示保存。
  **「获取可用模型」有前置条件**（`canFetch`，禁用时用 `title` 说原因）：自定义中转
  没填地址就没有可问的端点，按钮禁用，但**密钥不拦**（本机匿名中转合法）；预置端点缺
  密钥时仍可用——它那时读的是本地预置目录。
  **没有「测试连接」按钮**：它与「获取可用模型」发的是同一个 `GET /v1/models`，
  正常路径上结论完全一样（都过 `doAuth` 与换头重试）。对话层的验证下沉到**模型行**的
  ✓ 按钮（`verifyModelFor` → `POST /api/settings/verify` → `settings.VerifyModel`）：
  只发一次 `max_tokens: 1` 的对话请求，模型名就是那一行的 id——能发现「列表里有但没
  开通 / 名字已下线 / 该端点不支持 messages」这类列表看不出来的问题。失败原因直接写在
  行内，成功只标绿勾。每点一次是一次真实请求（计少量费用），不要做成自动全量验证。
  预置里 `needsBaseUrl` 的（Cloudflare AI Gateway / OpenCode 这类）没有固定地址，
  要用户填自己的完整 Base URL；每个模型可填上下文窗口 / 最大输出（`128K` / `1M` 写法），
  从网关拉取时用 `context_length` / `max_output_tokens` 预填。
- 聊天页的模型与推理等级是 `components/chat/ModelMenu.tsx` 的两级菜单（参照 DSH）：
  一级「模型 / 推理等级」，模型页按提供商分组；菜单里不展示图片能力标记。
  档位列表由 `providerForm.effortChoices` 给出：**默认（`""`，不声明推理等级）** +
  模型声明的档位；没有声明档位的模型不出现这一行。`effortFor` 遇到无效值一律回落到「默认」，
  别再回落到「模型的第一个档位」——那等于替用户向 API 声明了一个推理等级。
  **改档位不是热切换**：CLI 没有 `set_effort`，`--effort` 只在进程启动时固定，
  `selectModel` 保存后调 `applyEffortChange`（判定在 `providerForm.effortApply`），
  它只回答「要不要重开」（`none` / `restart`），重开一律 `close → POST /api/session
  {resume:id}` 按同一 id 来（上下文在转录里）。**没有「等这一轮结束再重开」这一档**：
  延迟重开是逐会话状态，和逐对话的档位一叠加，在 A 里改完档位之后 B 的底栏也会挂上
  「推理等级将在重开会话后生效」——而 B 的进程根本不是在那个档位下起的，那条提示对它是
  假的（截图复现过）。所以 `ChatPane` 的 `onSelectEffort` 在真正改之前 `askConfirm`
  （重启会中断正在进行的一轮），确认就立刻重开，取消则什么都不改；档位没变、或没有活着的
  进程时不弹框（后者下次打开自然按新档位起）。
  **模型 / 提供商 / 档位都是逐对话的**：输入框显示与选择读的是**这条对话自己那份**
  （进程 → `conversation.provider/model/effort`），不是全局 `settings.selected`。在已有
  对话里选模型时 `selectModel` 先 `PATCH /api/conversations {provider,model,effort}`
  落进记录，再决定热切换 / 重开，并顺手把全局 `selected` 更新成这一份——那是「新建对话
  用哪一档」，**不会回头改别的已有对话**（它们各读自己的记录）。旧行为是重开时读全局，
  于是列表里每一条对话的输入框都跟着显示新模型（用户报的「切换模型时所有对话的模型都
  同步切换」）。没有存活进程时不重启进程，记录写好等下次打开。
  **跨提供商切模型也不是热切换**：`ANTHROPIC_BASE_URL` / 密钥是进程启动时的环境变量，
  CLI 没有改它们的控制请求。`selectModel` 遇到 `sess.provider !== provider` 调
  `restartSession`（同一 id `--resume`，**不新建对话**）；`ChatPane` 在调用前用
  `askConfirm` 二次确认（重启会中断正在进行的一轮）。`restartSession` 一律发
  `{cwd, resume:id}`：还没发过消息的空对话没有转录，后端会改用 `StartFresh` 用同一个
  UUID `--session-id` 新建——前端**不要**自己换成新 id（那会在侧栏堆出「新对话」并丢上下文）。
  后端 `handleCreateSession` 的 resume 分支读 `conversations.json` 里那份
  `provider/model/effort`（`manager.ModelRef`），**不读全局 `selected`**：所以重开一条
  已有对话不会把它的模型换成别处刚选的那一个。涉及「按同一 id 重新拉起」的后端路径
  （改代理重启、定时投递、分叉、MCP 回调）现在都走同一份记录。
  它还有三条必须守住的性质：① **同一 id 只跑一份**（`restartPromises`，连点两次模型菜单
  时两次 DELETE+POST 会互相关掉对方刚起的进程）；② **DELETE 的 404 不算失败**（进程可能
  已被空闲回收或别的设备关掉，照样要按同一 id 拉起来）；③ **起不来要把状态放回 `closed`**
  （`starting` 只由新的 `connect` 收掉，不放下来输入框会一直禁用、连接横幅一直转）。
  动手前顺手 `forgetSilence(id)`：沉默计时不清的话，新进程一上来就报「上游 Ns 没有响应」。
- 右上角「更多」是下拉菜单（复制会话为 Markdown / 下载 Session 日志），不要直接打开设置。
- **全局禁用浏览器自动填充**：`lib/autofill.ts` 在 `App` 挂载时给所有
  `input/textarea` 补 `autocomplete=off`（密码框用 `new-password`）与主流密码管理器的
  ignore 标记；新增普通输入框不用再逐个手写。
  **凭证类输入框（API 地址 / 密钥 / 访问令牌）必须静态写 `{...NO_AUTOFILL}`**：
  密码管理器在元素插入时就扫描，MutationObserver 的回调是微任务，晚一步 1Password
  就会弹「填充密码」浮层（截图里出现在 API 地址框上）。
- **凭据输入框一律明文显示（`type="text"`），不遮成圆点、不配小眼睛**：设置 → 访问的
  访问密码、搜索密钥、访问令牌、模型 API 密钥、机器人 secret、连接器 token ——
  填的人要能自己核对输入 / 粘贴结果。它们都不是密码表单：「已设置」只体现在 placeholder
  上、绝不回显已存值，自动填充由 `NO_AUTOFILL` 挡掉。
  **唯一的例外是端口访问鉴权页 `TokenGate`**：那是真的登录门，默认隐藏、留小眼睛切换
  （`type={show ? "text" : "password"}` + `autoComplete="current-password"`）——别顺手改成明文。
  新增凭据输入框沿用前一条，别再写 `type="password"` + 眼睛切换。
- **不许用浏览器原生控件承载 UI**：
  - 模态统一 `components/common/Dialog.tsx`（遮罩、标题区、滚动体、底部栏、Esc/遮罩关闭、
    背景滚动锁、移动端底部安全区都在里面）。不要再手写 `fixed inset-0 … rounded-t-2xl`。
    **它必须 `createPortal` 到 body，不要改成就地渲染**：`position: fixed` 相对最近的
    包含块定位，而消息行的 `content-visibility: auto`（隐含 `contain: paint`）就会造出
    一个——浮层被关进那一条消息（小方块遮罩 + 关闭按钮被裁掉 + 桌面上关不掉，图片灯箱
    踩过）。`Dialog.test.tsx` 的「挂载位置」用例钉住这条。
    默认移动端是底部 sheet（表单类）；纯展示类（图片灯箱）传 `centered` 改成视口居中 +
    四角圆角，此时 `max-h` 用 85dvh——留出的上下空间同时兜住刘海与 Home Indicator。
    **嵌套时要按「遮罩自己」判点击，不能只看 `panelRef.contains`**：内层面板同样是
    挂在 body 上的 Portal，不在外层面板的 DOM 里，而 React 事件仍沿组件树冒泡到外层
    遮罩。只看包含关系时，点内层弹窗的任何一个像素都会被当成「点在外面」，外层跟着
    关掉——设置抽屉里开编辑弹窗，整个设置页会当着用户的面消失（截图复现过）。
    现在判的是「落在我的遮罩内、又不在我的面板内」（`overlayRef` + `panelRef`），
    内层遮罩在 body 上、自然不满足。`Dialog.test.tsx` 的「嵌套」两条钉住它。
  - 下拉统一 `components/common/Select.tsx`（自绘 listbox + 键盘 ↑↓/Enter/Esc），
    **禁止 `<select>`**——原生展开面板由系统绘制，深浅色/字号/圆角都不受主题控制。
  - 弹出菜单统一 `components/common/Menu.tsx`（Portal + 视口夹取 + 下方放不下时向上翻 +
    点外部/Esc 关闭），不要在组件里各写一套 document 监听。**向上翻要用 `bottom` 锚定
    底边**（`anchoredPosition` 已这么做）：按估算高度算 `top` 会让高菜单飘到视口顶端、
    和触发器脱节。菜单高度上限由定位层给出（`panelMaxHeight()`），内部滚动。
    **估算高度必须把分组标题算进去**（`menuHeight()`）：漏算时估算比内容矮，明明下方
    空间够也会被裁出一条滚动条（侧栏「分组 / 排序 / 筛选」菜单就是这么踩的）。
    **有可展开的详情（`MenuItem.detail`）时不能按折叠态的估算封顶**：那块内容的真实
    高度只有渲染后才知道（后台操作默认展开态 30px/行，命令原文能有两三行），按估算
    （再被 `MIN_PANEL_HEIGHT` 抬到 120px）封顶会让「就地展开」变成在一条缝里滚动。
    面板自身没有固定高度，放宽到 `panelMaxHeight()` 不会留下空白。
    `panelMaxHeight()` 取 80vh / 560px：60vh 在手机竖屏只有 274px，够不着普通菜单。
  - **触发器必须是循环开合**：菜单开着时再点同一颗按钮要**收起**，不能只是「再开一次」。
    写成 `setAnchor(e.currentTarget)` 只有「开」这一下——点外部能关、点自己反而不行，
    读起来就是按钮坏了（用户逐条报过：页头「更多」、侧栏「⋯」、文件树行尾「⋯」）。
    统一走 `Menu.tsx` 的 `toggleAnchor(prev, anchor)`，别各写一份 `prev ? null : anchor`
    （那种写法还不是**同一颗**按钮才算切换：换一行触发时应该换锚点、保持开着）。
    **`e.currentTarget` 必须先同步取出来再进更新函数**：
    `setAnchor((prev) => toggleAnchor(prev, e.currentTarget))` 会静默失效——更新函数不是
    在这一行执行的，等它真跑时 React 已回收事件对象，`currentTarget` 读出 `null`，
    于是「再点一下」被当成「换锚点」，菜单原地不动。`Sidebar.toggleMore` 的注释里记过
    同一个坑，这次在 `TopBar` 又踩了一遍（同一份代码有两种写法就是这么来的）。
  - 确认 / 输入走 `askConfirm` / `askPrompt`（`SystemDialogs` 在 `App` 挂一次），
    **禁止 `window.confirm` / `window.prompt` / `window.alert`**。
  - 按钮统一 `components/common/Button.tsx`（primary/secondary/ghost/danger + sm/md），
    新代码不要再复制 `bg-brand px-4 py-2 …` 这类串。
  - **设置页的骨架与控件只有一份**（`components/layout/settings/Section.tsx`）：
    `SettingsPage`（页头：标题 15px 半粗 + 一句说明 + 右侧状态位）、`Section` /
    `SettingRow` / `SettingRows`（分区与行）、`Segmented`（两三项并排选）、
    `Stepper`（`− 值 +`）、`SETTINGS_INPUT`（输入框类名）。
    **保存状态不在页头**：以前页头右端那颗 `SaveStatus` 会被内容列挤到边角上、面板窄时
    看不见，现在走弹窗内容区顶部那条 toast（`settings/SettingsToast` 的
    `useSettingsSaveToast`）。回执**只在弹窗里**——全局 `Toast` 是 `z-[46]`、`Dialog` 是
    `z-50`，抽屉打开时它整条压在弹窗底下。
    **新增设置页先看这里有没有现成的**：这一轮之前，字号 / 常驻会话数 / 空闲回收 /
    登录有效期各写了一份步进器（圆角 8 与 10、边框有无、禁用态 hover 各不相同），
    输入框也是每页一串手写的 `rounded-lg border border-line-strong bg-canvas …`，
    同一页里并排两个控件就能看出不是一套东西。
  - **设置页的页头必须有那句说明**（`SettingsPage` 的 `desc`）：dsh 的每个设置页都有一句
    「这一页在管什么」，缺了它读者得先扫完所有行才知道自己在哪一页。文案只写**范围**，
    不重复行说明里的细节（行说明已经写在那儿了）。
    **唯一的例外是「附件」页**：它连页头整块都不画（`SettingsPage` 不传 `title`/`desc`
    时不渲染 `header`）。那一页的正文第一块就是「占用 · 共 N 份，合计 X」+ 刷新 + 搜索 +
    列表，导航那行也写着「附件」——顶上再摆一遍标题与「上传的附件保存在这个目录…」是
    纯重复，手机上要多占两行。**别因为这一处就把别的页的 `desc` 也删掉**：其余页确实需要
    那句范围说明（通用/CLI 的设置在正文里是逐行罗列的）。
  - **`Stepper` 在档位上算，不是 `值 ± 步长`**：配置文件被手改成 7（步长 5）时，
    加一次要落到 10 而不是 12。单位一般摆在控件外面（`px` / `个` / `分钟`）；
    只有单位必须与数值连读的那一档（登录有效期的「24 小时」）用 `format`，
    让它们成为同一个文本节点——分成两个 span 时 `getByText("24 小时")` 找不到，
    读屏也会念成「24 小时」两段。
- `document.title` 与页头 `h1` 都直接用 `ChatPane` 算出的那个 `title`（`conversationTitle`），
  **不再按「有没有进程」分别回落品牌名**：新对话页没有进程，回落写成「Claude Code」时
  页头与标签页写着产品名、居中页面写着「新对话」，同一页两个名字。`index.html` 里那份
  `<title>Claude Code</title>` 只是首帧兜底，挂载后立刻被覆盖。结果条不显示费用。
- **右上角「更多」只有「复制会话为 Markdown / 下载 Session 日志」**：设置入口只在侧栏底部，
  不要再往这个菜单里加设置（曾经重复过一次）。下载走 `lib/download.ts`（token 放头里），
  后端是 `GET /api/history/export`，返回的 zip 里是 claude 原始转录，不经二次加工。
- **应用级快捷键是固定键位，不可自定义**（`lib/shortcuts.ts` + `components/layout/ShortcutsDialog`，
  理由与拒绝规则见根 AGENTS.md 坑库 [`4.26`](../../../docs/pitfalls/shortcuts.md)）：速查面板同时是**唯一**的键位说明处，新增全局键位
  必须两处一起改（表 + 面板的分组行），否则就是「有这个键、但没人查得到」。
  - **键位一律 `Mod+Alt+字母`**（`Mod`：macOS ⌘，其余 Ctrl），速查自己用 `Mod+/`：
    `Mod+字母` / `Mod+数字` / `Mod+Shift+字母` 在浏览器与飞牛宿主里被占掉太多。
  - **`role="listbox"` 是快捷键判据的一部分**：`MentionMenu` / `CommandMenu` 都挂了它，
    分发器据此认为「有浮层挡着」。删掉它，`@` 候选开着时按 `Mod+Alt+N` 就会在背后新建对话。
  - **终端里（`.ccweb-term` 内）一律不接管**；`AltGraph` 与 `isComposing` 同样拒绝
    ——Windows 上 AltGr 就是 `Ctrl+Alt`，正是这一族键位。
  - 「聚焦输入框」走 `store.focusRequest` + `requestFocusComposer`，**消费方不清空、只按 seq
    去重**（与 `scrollRequest` 同一条规矩）：对话区被功能区盖住时那次 focus 会失败，
    留着请求下一次切回来还能接上。
  - 面板**不做搜索框**（不到二十行），且列表右侧要给覆盖式滚动条留槽位（`pr-2`）——
    不留的话它正好压在行尾的 `Alt` 键帽上。

