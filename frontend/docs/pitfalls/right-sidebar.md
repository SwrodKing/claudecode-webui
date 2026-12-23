# 右侧栏：文件树 / Git / 预览

> 从 frontend/AGENTS.md「不可破坏的约定」拆出（规则 13、21、32、33、35）。每一条都已在代码里修好——**别改回去**。

13. **右侧栏是「开始页 + 标签页」**：没有标签时显示开始页——工作区文件 / Git /
    执行轨迹 / 新建终端 / 浏览器五张卡片，**不要自动打开「文件」标签**；栅格用**容器查询**（`@container` +
    `@min-[21rem]:grid-cols-2`）而不是视口断点：右侧栏宽度是拖出来的，与 viewport 无关，
    窄了排成一列，否则描述会被折成「浏览工作区文 / 件」这种断字。描述仍要短到一行放得下；
    点卡片才开标签。顶部一排标签（文件 / Git / 轨迹 / 浏览器 / 每个终端各一个），
    标签自带 × 关闭；文件、Git、轨迹与浏览器是单例，终端每次都新建（上限 8，标签名 `bash`、`bash 2`…）。
    **轨迹标签不新起数据源**：`TracePanel` 只消费 `items[activeId]`，经 `lib/trace.traceTurns`
    折成「一轮一条时间线」。三条口径别改（详见根 AGENTS 坑库 [`4.5`](../../../docs/pitfalls/sidebar-terminal.md)）：模型请求的落盘判定要把
    `tool_use` 算进去、工具耗时认 `ToolItem.doneAt`（不是 `ts`）、段间空隙**不填**。
    时间轴的分段用 `layoutLane` 排行：顺序的工具挤一行，只有真正并行的调用才另起一行。
    顶部 `+` **直接回到开始页、不弹菜单**（`active === ""` 就是开始页；开始页里自己不显示
    这颗按钮）。**它必须待在标签横向滚动区的外面**（固定动作区，与分栏 / 全屏并列）：
    终端一多标签条会滚出去，`+` 跟着滚走就再也回不到开始页了。开始页是盖在标签面板上面的一层，**标签面板照旧只隐藏不卸载**：
    终端里挂着 PTY，卸载等于杀 shell；关标签才结束进程。
    **选中的标签要自己横向滚进视野**（`revealTabInStrip` + `data-tab-id`，激活项变化时跑）：
    滚动条是藏起来的（`dsh-scroll-none`），而新标签接在最右、子代理标签从对话里打开，
    窄栏里露不全甚至整条在视野外，看起来就是「点了没反应」。只走**最小距离**（已在视野里
    就一动不动）、边距随「标签宽 vs 容器宽」收敛（几乎占满时还留边距，左右会互相顶）、
    `prefers-reduced-motion` 下直接跳不过渡。**不要跟着宽度拖动 / 每次重渲染都滚**：
    那会把用户手动翻到的位置一直拽回来。
    **标签可以拖动换顺序**（`onTabPointerDown` → `endTabPress`，纯函数在
    `lib/rightTabs.tabInsertSlot` / `moveTabTo`）。五条口径，别改：
    - **Pointer Events，不是 HTML5 DnD**：手机上没有 `dragstart`，而右侧栏在手机上
      是全屏抽屉、标签条就在最上面。与左侧栏的工作区拖拽同一套。
    - **触摸先长按 400ms**：标签条本身是 `overflow-x-auto` 的横向滚动容器，一按上就
      抢进拖拽的话，标签一多就没法横滑了。长按之前手指移出 10px 一律按「在滚动」处理。
      鼠标走 5px 阈值（不误伤「点一下切过去」）。
    - **落位只在松手那一刻**（`moveTabWithin`），拖动中只画一条绝对定位的提示线：
      中途取消 / 松手在标签条外 / 指针被系统收回都不用回滚任何东西。提示线画在
      **标签条内容坐标**上（`left = 视口x - 条左边 + scrollLeft`）——它是滚动容器，
      用视口坐标的话滚一次线就跑了。
    - **只改同一栏内的相对顺序**：跨栏拖等于把面板搬到另一栏，而文件 / Git / 子代理的
      id 带栏后缀、面板按 id 挂载，搬家会连终端 PTY 一起重挂（= SIGHUP 掉 shell）。
      跨栏换位置走「分栏 / 并回左栏」。写顺序时写的是 `tabs` 的整体顺序（本栏占用的
      那几格换成新顺序，另一栏原封不动），面板 key 不变 → 不重挂。
    - **松手后浏览器补的那次 click 要吞掉**（`tabSuppressClick`），否则拖完顺手把标签
      又切一遍；同理 `×` 上 `stopPropagation`，从关闭按钮按下去不该起拖。
      窗口兜底的 `pointerup` 照常落位，`pointercancel` / `blur` 一律不落位。
    不要再加「启动页 + 返回」式的切换。**标签状态按对话各存一份**（`lib/rightTabs.ts`，
    键 `ccweb-right-tabs:<作用域>`，作用域由 `rightTabsScope(cwd, sessionId)` 给出：
    有对话就是 `s:<id>`，新对话页按工作区分桶是 `c:<cwd>`）。这一条对齐 DSH 的
    `dsh.sidebar-right.v1.<sessionId>`，四个口径别改：
    - **切对话 / 切工作区只换显示，不关别人的标签**：`RightSidebar` 里是
      `surfaces: Record<作用域, Surface>`，**每一份面都挂在同一层里、非当前那份整块
      `hidden`**。卸载等于把里面的终端 `close()` 掉（后端随之 SIGHUP），用户切回来
      看到的是「shell 没了、命令被打断」。切走的那份连 scrollback 都还在。
    - **面的 React key 是 `Surface.uid`，不是作用域键**：`/clear` 换 id、新对话页落地
      都会让作用域键变一次，而面是同一个——拿键当 key 就是「/clear 一下终端全没」。
    - **作用域的搬 / 丢走 `lib/rightTabs` 的窄通道**（`rekeyRightTabsScope` /
      `adoptDraftRightTabsScope` / `dropRightTabsScope`，存档与内存一起动）：调用点在
      `store/useAppStore`（`session.replaced` 的 `/clear`、`materializeNewChat`、
      `deleteConversation`），订阅方是 `RightSidebar`。store 不该 import UI 组件，
      侧栏也不该自己猜 id 什么时候变了。这四类里漏一处的症状是「右栏空了、终端还在
      后台跑」。与根 AGENTS 约定 16 的「`/clear` 四处一起改名」是同一件事的第五处。
    - **换工作区不搬旧目录那一排**：一份存档记着它属于哪个 `cwd`，对不上就按没有存档
      处理（**但存档不删**——回到原目录它还该在）。文件标签是相对路径、终端 shell 也在
      那个目录里起来的，搬过去读的是另一棵树。
    刷新页面 / 移动端重进前端是整棵子树重新挂载，「关掉只隐藏不卸载」管不到那一次，
    所以每份面各自落盘。终端只恢复标签位（PTY 已随刷新结束，恢复出来是新 shell，序号
    接着存档里的最大值往下编）；子代理标签按当前对话过滤，但**当前对话还不认识时先留着**
    （刷新那一刻 bootstrap 是异步的，`activeId` 还是空串，按「没有对话」丢掉等于永远
    恢复不出来，该收的由「不属于这条对话的子代理」那条 effect 收拾）。
    存档是不可信输入：id / 标题按 `kind + pane` 重建，份数与终端数量夹在合法区间。
    Git 只拉不推（`/api/git/pull`，`pull --ff-only`），
    拉取**直接执行、不弹确认**（成功安静刷新，失败由面板顶部错误条说明原因）。
    **右上角刷新按钮会先 fetch 再读状态**（`useGitRepo.fetchAndRefresh` → `POST /api/git/fetch`）：
    底栏那颗 `↑N ↓M` 比的是本地保存的上游引用，不 fetch 的话 behind 永远是 0。
    没有上游 / 分离 HEAD 时退回纯本地刷新；**自动刷新（`active` 变化）与 `git.watch`
    轮询都不 fetch**，那是「NAS 一直对远端发请求」的来源（见坑库 sidebar-terminal）。
    fetch 之后读状态要用 `refreshGit(true)`：不带 force 会复用在途的那次旧请求，
    读到的是 fetch 之前的 behind。
    **Git 状态不自己轮询**：面板可见时 `watchGitRepo(cwd)` 在系统通道上发 `git.watch`，
    后端变了就推 `git.changed`，由 `useSidebarStore.gitChanged` 刷新状态/分支/历史；
    切走标签或卸载时 `watchGitRepo(null)` 退订（后端会跟着停掉轮询）。
    **看得见才订阅**：页面在后台（`document.hidden`）退订、回前台补订并补刷；
    功能区整页视图盖住侧栏时（侧栏只是 `display:none`）由 `App` 传 `visible={view === null}`，
    `GitPanel` 的 `active` 与它相与——否则没人看也在 NAS 上每 3 秒跑一次 git。
    **文件/目录行的「更多」菜单有「引用到对话」与「下载」**：引用只调
    `useAppStore.requestMention(绝对路径, "file"|"dir")`（带单调 `seq`；同一条点第二次
    值没变，没有 seq 就重放不了），格式化与插入由 `Composer` 负责（`mentionPath` 按会话
    cwd 折成 `@相对路径`，cwd 外保留绝对）；**引用完要走宿主 `onQuoted` 回调
    （`RightSidebar.closeOnJump`）**——移动端抽屉与桌面全屏下面板盖着对话区，不收起的话
    用户只看到面板没反应，桌面停靠态不收起；下载用 `lib/runtime.fsDownloadUrl` 拼地址，
    再按类型选 `lib/download` 的入口：**文件走 `downloadFromUrl`**，超 256MB 的文件与
    目录的 zip 走 `downloadInFrame`（隐藏 iframe）。
    **右键文件 / 目录行等同点该行的「⋯」**（`onContextMenu` → 同一个 `rowMenu`、同一份
    `entryMenuItems`，锚在整行上，并 `preventDefault` 拦掉浏览器原生菜单）——**不要把右键做成
    第二套菜单**，也不要只在「⋯」按钮上挂事件（与左侧栏会话行那条同口径，见 `frontend/AGENTS.md`）。
    搜索结果行同样挂：它们是 `FsEntry` 行，菜单项由同一份 `entryMenuItems` 给出。
    **`type === "other"`（符号链接 / 设备文件）的行不挂右键**：它本来就没有「⋯」按钮，菜单里的
    「引用 / 下载」对这类项没有意义（下载只会 400）。
    循环开合按**锚点 DOM 节点身份**判（`toggleRowMenu`）：同一行再右键一次收起；「⋯」开着时
    右键同一行会换成整行锚点（仍开着），因为锚点不同。
    **绝对不要让顶层锚点导航到下载地址**：在飞牛 App 的 WebView / 宿主 iframe 里那是一次
    页面跳转，应用页面被顶掉、WS 跟着断开重连（踩过）。`<a>` 也带不上 Authorization 头，
    token 只能放 query；blob 路径不会把大文件读进内存（超限自动退回 iframe），
    目录仍由后端打包成 zip，前端不自己遍历。
    **飞牛 App 里必须走隐藏 iframe，不是 blob**：blob + `<a download>` 在 App 的 WebView
    里不会落成 APP 的「下载到本地」（APP 的下载监听只认导航到下载地址的请求，而 blob
    地址不是一次导航）。`downloadFromUrl` / `downloadFile` 都按 `lib/fnos.isFnosApp()`
    分流：App 里直接 `downloadInFrame(url)`（查询串里带 token），其它环境仍是
    `fetch → blob → <a download>`。目录 zip 一直走 iframe，实测在 App 里能触发「下载到本地」
    ——文件与目录必须是同一条路，别只改一边。
    **浏览器标签**（`components/right/BrowserPanel` + `lib/browserUrl.ts`）：
    地址**统一过 `normalizeBrowserUrl`**（只放行 http(s)；`javascript:` / `data:` / `file:`
    一律拒绝，模型输出不可信，存档也不可信）。**没写协议时域名补 https、IP / 本机 /
    单标签主机名补 http**（局域网服务没有证书，补错就是「明明开着却打不开」），地址栏
    始终显示协议。iframe 必须带 `sandbox`，且**必须给 `allow-same-origin`**：不给时文档是
    不透明源，`localStorage` 一访问就 `SecurityError`，Next.js 那类站点整页崩成
    `Application error`。代价（同源 + 脚本可摘掉自己的 sandbox）由「**本应用自身的地址
    不许进 iframe**」挡着，入口统一过 `canFrameUrl`（三处调用方一个都不能漏）。
    它是每栏一份的**单例**——对话里再点一条链接是换页（历史在
    `BrowserPanel` 里），不是再开一个 iframe。被 `X-Frame-Options` 拒掉的站点**仍会
    派发一次 `load`**（渲染的是空错误页），所以「加载完了」不等于「看到内容了」，
    「正在打开」的收尾只能靠 12 秒超时（`BROWSER_LOAD_TIMEOUT_MS`）兜「真的挂住」；
    **判定不了**「拒绝嵌入」与「很慢」——工具条下面**不要摆常驻横幅**，只在网页区域内
    盖一条措辞「如果这里是空白」的提示（每次导航摆一次、用户点掉即收）。
    网页区域底色走 `bg-canvas`，iframe 还要显式 `color-scheme: normal`：内核的错误页
    在 `dark` 下是白底那张图，`light`/`normal` 下才是透明画布。
    **30x 由 iframe 自己跟随**，但跨域下 `contentWindow.location` 不可读，地址栏停在
    「你请求的地址」——别为了让它跟着跳去加 `fetch` 预检（每个页面会加载两次）。
    后退 / 前进只挪历史指针（`travel`），**不要复用会入栈的 `apply`**；刷新靠独立的
    `reload` 计数改 `key`（同一地址重设 `src` 浏览器会短路）。完整口径见根坑库 4.5。
14. 文件树/Git 面板的所有请求走 `useSidebarStore`；路径使用后端返回的 POSIX 相对路径，
    不要自己拼绝对路径。切换工作区由 `RightSidebar` 统一 `setCwd`，子面板不要重复调用。
15. Git 的 `MM` 文件必须同时出现在暂存与更改两组，各自用本侧行数；不要把两侧相加。
    `lib/workspace.ts` 的 `groupChanges` 是唯一分组入口。

21. **文件图标走 `common/FileIcon`**（`FileIcon` / `FolderIcon` / `classifyFile`）：
    颜色区分语言、形状区分类别（参考 DSH 的 `FileTypeIcon` + `classifyFileType`）。
    文件树、Git 列表、预览标题都用它，不要再退回单一的 `IconFile`；图标一律 `aria-hidden`。
    **子代理用 `IconSubagent`**（两个人，一大一小）——页头触发器、子代理列表行、
    右栏的子代理标签、`Agent`/`Task` 工具行、审批面板的归属胶囊、唤醒条全用这一枚。
    以前它借用 `IconSpark`（和「模型」「分析」、新对话空态同一枚火花），于是「子代理」
    在界面上没有自己的形状。
    **这一枚最小要用到 11px**（审批面板的胶囊），所以外形只能是「两个头 + 两段肩弧」：
    加一条派生弧线那版在 11–13px 下糊成一个点（并排截图对比过）。**不要再往 24×24 的
    框里塞第三笔装饰**（弧线、箭头、星标）——小尺寸下它占的那点像素只会把两个头糊掉。
    要动这个图形时先在 11/12/13/15/22px 五档下都看一眼再定。

32. **页头的「在飞牛打开工作区」只在宿主内出现**（`TopBar` 里右边栏按钮左侧的文件夹图标）：
   点一下用 `openFnosFileManager(path)`（宿主桥接，等同右侧栏文件菜单的「在文件夹显示」）
   在飞牛文件管理器里打开**会话所属工作区的根目录**（`workspaceFor` 最长匹配，没有会话时
   用 `currentWorkspace`）。可见性由 `lib/fnos.canRevealInFnos` 一个纯函数给出：**有路径 +
   在宿主内 + 不是 `channel === "tcp"`**。端口访问必须单独挡——那条路上页面开在普通浏览器里，
   而 `fnosHostAvailable()` 只回答「页面结构像不像宿主」，单靠它会在直连端口上摆一个点了就报
   「当前不在飞牛宿主中」的按钮。失败提示复用 store 的 `openWorkspaceInFiles`（写 `error`
   由 `App` 统一显示），不要在组件里另起一套。
   **调试通道（`channel === "debug"`）按 unix 那一档处理**：它也开在本机，飞牛桥接能力照常
   可用。判据是「排除 tcp」而不是「等于 unix」，所以这里不用改；新增同类判断时照此办理。


33. **右侧栏预览里，md / html 有「源码 ↔ 渲染」两视图**（标题栏左侧那颗按钮，`FilesPanel` 的
   `FilePreview`）：`previewKind` 给出 `markdown` / `html`，其余类型只有一种看法、不摆按钮。
   **默认都先给源码**（md 与 html 一致）：打开文件先看它到底写了什么，渲染是显式的第二下
   ——反过来会让工作区里的页面一打开就执行。html 的渲染视图用 `<iframe sandbox="" srcDoc={content}>`：
   `sandbox=""` 同时禁掉脚本与 `allow-same-origin`，页面拿到的是不透明源，读不到本页
   localStorage（token 在那儿），也发不出同源请求；**内容走已经取回的文本，不走
   `/api/fs/raw`**——那条路的后端白名单只有图片/PDF，也不该为了预览把 `text/html` 变成一个
   同源 URL。不要改用 `dangerouslySetInnerHTML`（规则 6，见 [security-rendering.md](security-rendering.md)）。源码视图复用行号渲染，
   「仅渲染前 3000 行」的提示只在真的显示源码时出现。
   **源码行的长行默认按面板宽度折行**（`whitespace-pre-wrap` + `[overflow-wrap:anywhere]`，
   容器不要 `min-w-max`）：右侧栏宽度是拖出来的，窄栏里横向滚动条基本没法用；
   只写 `break-words` 不够——无空格的长串（base64 / 长路径 / 长 URL）不会断。
   **顶栏有一颗「自动换行」开关**（`common/WrapToggle`，与 Git 面板那枚是同一个组件）：
   关掉才退回 `whitespace-pre` + 容器 `min-w-max` 的横向滚动，容器与代码行一起切。
   只有**源码视图**才摆（渲染出的 md / html、图片、PDF、Office、二进制占位摆了也不改变任何东西）。
   状态在 `lib/previewWrap.ts`（模块级 + `useSyncExternalStore`），**不放组件 state**：
   `FilePreview` 的两个调用方都按 `key={path}` 挂载，换文件就重挂一次，组件内的状态会让
   开关自己弹回默认值（「关掉换行，切到下一个文件又折行了」）。**不落盘**，与 33.1 同一条规矩。
   **进预览后文件树的页头（工作区路径 + 搜索/隐藏项/刷新）整条不渲染**：预览自己有一条
   标题栏，两条叠在一起时上面那条说的是工作区、而它的三颗按钮作用在已经被盖住的树上
   ——点了没有任何可见的反应。用 `{!selected && …}` 而不是 CSS 隐藏：树本身已经
   `hidden` 保活（展开状态不能丢），页头是纯控件，没有要保住的状态。

33.1 **Git 面板的 diff 也默认折行，右上角有一颗开关**（`GitPanel` 的 `wrap` →
   `common/WrapToggle`）：同一套 `whitespace-pre-wrap` + `[overflow-wrap:anywhere]`，
   关掉才退回 `whitespace-pre` + 容器 `min-w-max` 的横向滚动——diff 逐行带行号，有人看大段
   改动时更想要「一行就是一行」。**容器与代码行必须一起切**：折行时容器不能再 `min-w-max`，
   否则整块按最长行撑开、横向滚动条一出现折行就失效（看起来开了却没生效）。
   开关状态放在 `GitPanel` 而不是 `DiffView` 里（换文件不该自己弹回去），但**不落盘**：
   它跟当前会话的阅读习惯走，不值得为它多加一个 localStorage 键。
   **按钮本身是共用的 `common/WrapToggle`**（图标 `IconWrap`、文案「自动换行」、按下的主题色
   都与预览那颗一致）：同一个人会在两个面板里接着读代码，两处各写一份就会漂移。
   **预览里不摆任何暂存动作**（`sideActions` 已删除）：预览只预览，暂存/取消暂存/丢弃
   都在左侧变更列表的行内操作与分组标题上，提交框在它下面——预览顶上再来一颗就是把
   「看改动」和「改索引」混在同一块屏幕里，还容易误点。

33.2 **历史里的提交分成「提交详情 / 差异」两页，差异按文件折叠**（`GitPanel` 的
   `CommitView`，对齐 DSH 的 `changes/CommitDetails.tsx` + `diff/DiffFiles.tsx`）：
   原来只有差异一处视图——提交信息里的正文（这次为什么改、影响什么）根本没地方显示，
   而补丁又长到一屏放不下，两件事抢同一块空间。现在的分工：

   - **数据一次取全**：`GET /api/git/show` 回 `gitctl.CommitDetail`（元数据 + 补丁），
     而不是只回补丁字符串。详情页要完整 hash、邮箱、父提交与 `%B` 正文，只给补丁的话
     要么再发一次请求、要么只能显示列表里那几行。后端分两条命令跑（元数据一条、补丁一条），
     补丁那条必须带 `--format=`——元数据混进 diff 文本，前端按 `diff --git` 切文件时
     它就变成一段无法归属的头部。合并提交仍取第一父。
   - **默认落在「提交详情」**（DSH 同样是首次选中落在 details），换一条提交靠 `key` 重挂载，
     页签与折叠状态一起复位。
   - **正文去掉与标题重复的首行**（`commitBody`，纯函数、有单测）：`%B` 的首行就是
     `%s`，正文从第二行开始。首行与 subject 对不上时（手写信息被 git 折过行）整份都渲染，
     宁可重复也不要静默丢一行。正文走 `Markdown`，不要包 `<pre>`。
   - **差异按文件切段**（`lib/workspace.parseDiffFiles`，纯函数、有单测）：一次提交动
     几十个文件时，平铺成一整条消息流既没处收起、也看不出改了哪些文件。每段带
     `path` / `oldPath` / `tag`（新增、删除、改名、二进制）/ 各自的增删行数。
     路径的三个坑都在解析层解决，**组件里不要再自己补**：① `---` / `+++` 只在 hunk 外
     是文件头（hunk 内 `+++ foo` 是「新增一行 ++ foo」）；② 含空格的路径在 `diff --git`
     行里要从每一个 ` b/` 处试切、取两侧同名的那一刀，`+++` 行的路径以 **TAB** 结尾，
     不去掉就带着 TAB 进标题；③ 删除的文件没有 `+++`，用 `---` 那一侧的名字。
   - **每个文件默认展开与否按「是不是源码」判**（`defaultExpandedFiles`）：源码展开，
     测试/文档/构建产物折叠，且总量有 `DEFAULT_EXPANDED_LINE_BUDGET`（2000 行）预算；
     **第一个源码文件无论如何都展开**——全折叠的面板看起来像「这次提交没有改动」。
     折叠状态是逐文件的 `Set<number>`，不是全局一个开关。
   - `DiffBody` 吃**已经解析好的行**（两处渲染路径共用一套行样式），不要再让提交那一层
     把行拼回文本、给 `DiffBody` 重新解析一遍。

33.3 **Office 预览是三条懒加载路径**（`components/right/preview/`）：

   - `OfficePane` 是外壳：用 `store.readBytes`（→ `GET /api/fs/blob`）取字节，再渲染
     `React.lazy` 的 `DocxPreview` / `XlsxPreview` / `PptxPreview`。**三个渲染器各自一个
     chunk**，`OfficePane` 本身很轻、静态 import 到 `FilesPanel` 没问题（右侧栏整体是
     静态 import 进入口包的，见 ui-motion-settings 规则 25）。不要为了「少一个文件」把
     docx-preview 这类重库提到静态 import。
   - `FilePreview` 里**先判 Office 类型、再判 `file.binary`**：Office 文件的 binary 一定是
     true，顺序反了显示成「二进制文件，不支持文本预览」。
   - **docx 用 docx-preview**（样式还原值得体积，只解析不执行宏/不取外部关系）；它的
     wrapper 灰底、`section.docx` 宽度、页边距的收敛都在 `styles.css` 的
     `.docx-preview-host` 规则里——`section` 不给 100% 宽度时 flex 会按 max-content 撑开，
     窄栏里正文右侧被裁；页边距不夹到 28px 时 A4 的 3.17cm 会让每行只剩四五个字。
   - **xlsx / pptx 自己解**（`lib/ooxml.ts` + `lib/xlsx.ts` / `lib/pptx.ts`，zip 用 fflate）：
     不引 SheetJS（npm 停在 0.18.5，有原型污染漏洞，7.5MB）与 pptx-preview（闭源混淆包）。
     边界写死在解析层（200 行 × 50 列 / 100 页 / 单元格 300 字符），超了提示下载；
     解析不执行公式、不访问外部关系，公式没有缓存值时显示 `=B2-C2` 本身。
   - **表格的渲染与解析分开**：`lib/xlsx.ts` 只出数据（`XlsxSheet`），
     `preview/SheetTable.tsx` 负责画。拆开的理由是 **csv / tsv 也用它**——另写一份
     会立刻出现两套口径（一个修了列字母表头、另一个没修）。`CsvPreview` 从
     `/api/fs/file` 拿**文本**（后端校验过 UTF-8），不走 `/api/fs/blob`。
     数字格式走 `lib/numfmt.ts`（`0.125` + `0.0%` → `12.5%`），不套格式时退回原值。
     表格的坑（sticky 与 overflow 的冲突、冻结格要自己加背景、1904 日期、隐藏行列）
     记在 [office-preview.md 4.28.4](../../../docs/pitfalls/office-preview.md)。
   - **pptx 按每页自己的坐标画**（`lib/pptx.ts` → `PptxElement`，`PptxPreview` 渲染）：
     不再把 `txBody` 抽成一段文字流——那样位置、字号、颜色、图片框全丢，读起来跟幻灯片
     没关系。实测三份真实演示文稿（14/23/35 页）：**slide 自己的 XML 里 178 个形状只有
     1 个缺 `a:xfrm`**，坐标本来就在页面上，所以这条路不需要母版继承链也成立。
     几条不能改回去的口径：
     - **尺寸全部走 `cqw`**，页面容器必须显式 `containerType: "inline-size"`。只靠
       Tailwind 的 `@container` 工具类时 `cqw` 会静默退化成 `1vw`——380px 的侧栏按
       1440px 的屏幕算字号，正文整段被裁（截图复现过）。
     - **纵向坐标要乘纵横比**：`1cqw` 是容器**宽度**的 1%，而 `y`/`h` 是页面**高度**的
       比例；不乘的话正文比页面本身还高，下半截被裁。
     - **段落是 block，不是 flex**：run 是行内 `span`，flex 容器里每个 span 会变成
       不可断行的 flex item，一句话撑满整行且不折行。
     - **文本框不裁剪**（除非文件里写了溢出隐藏）：PowerPoint 里正文超出框时字是画到
       框外的，裁掉会让一份正常稿子少掉最后几行。
     - **`a:off` 缺省等于 0,0**（封面那种通栏色块只写 `a:ext`）；`a:xfrm` 不能直接用
       `byTag` 取——它是深度优先的，组合形状的 `grpSpPr` 里也有一个 `xfrm`（子坐标系）。
     - **rels 按 Type 末段严格匹配**，不做子串：`presentation.xml.rels` 里同时有
       `…/slide`、`…/slideLayout`、`…/slideMaster`，子串匹配时
       `"…slideMaster".includes("…slide")` 为真——开源库 pptx-viewer 的版式继承正是
       因此全部失效（实测三份文件解析出的 `slideLayouts.size` 都是 0）。
     - **主题色要应用 `lumMod`/`lumOff`/`tint`/`shade`**：实测 166/166 处 `schemeClr`
       都带修饰，不换算的话「背景压暗 5%」那种表头底色和页面背景糊成一片白。
     - **母版/版式只画非占位符形状**（logo、色块、页脚），占位符是「等页面填内容」的框；
       页面上没写坐标的占位符，用版式里同 `idx`/`type` 的位置兜底。
     - **字号必须走三级继承**（run 的 `rPr@sz` → `txBody/lstStyle` → 版式/母版那条占位符
       的 `lstStyle`，再兜到母版的 `p:txStyles`）：实测真实文件里 **77/28/2/2/1 个 run
       没有自己的 `sz`**，而这些恰好是模板化生成的主体正文。只认 `rPr@sz` 的话
       标题 60pt / 正文 24pt 一律变成默认 18pt——一页里标题比正文还小。
     - **没写颜色的 run 不能 `inherit`**：页面底色是文件自己的（通常白），而 `inherit`
       一路继承到 `body`，深色主题下那是浅灰——**白纸上看白字**（实测一份 14 页的稿子
       231 个 span 里 218 个对比度 < 1.6）。默认给 `#1A1A1A`。
     - **`a:prstClr` 要认**：`<a:prstClr val="white"/>` 是「深色色块上的白字」的标准写法，
       漏了这一档白字退回默认色，深蓝按钮上几乎看不见。
     - **`p:style` 的形状要读 `fillRef`/`lnRef`**：PowerPoint 里「从主题样式上色」的形状
       把颜色放在 `p:style` 而不是 `spPr`，只读 `spPr` 会把它画成完全透明的盒子。
     - **零宽/零高不能一律丢**：水平分隔线就是 `cy=0`，自动布局表格是 `cx=0`。只有两个
       维度都是 0 才算没东西可画。
     - **`cxnSp` 与 `sp` 同样对待**：它是连接符/箭头（流程图的线），形状规格一样，
       只是入口名字不同。漏了它整张流程图只剩文字（真实文件里一页有 16 条）。
     - **页面上自己的内容先占元素预算，装饰吃剩下的**：反过来写的话，一个塞满 200 个
       装饰形状的设计稿会把整页正文静默切掉（构造包复现过：装饰 200 个 → 正文一个字都没有）。
     - **表格的 `gridSpan` 要按 span 累加列号**：语义是「这一格占 N 列，下一格从 ci+N
       开始」。按下标算的话，第一个跨列的格之后整行左移、整表宽过 100% 溢出到框外。
     明确不还原：渐变以外的填充效果、阴影、3D、动画、图表、SmartArt、艺术字、
     `rowSpan`（纵向合并只认 `vMerge`，合并格按空行处理）。
   - **图片裁剪（`a:srcRect`）不能用 `clip-path` 加居中 `scale`**：那条路只对四边等比的
     裁剪成立，实测 126 张图里 67 张带 `srcRect`、四边比例各不相同（`l="30431" t="7050"
     r="30948"`），居中缩放会把可见区裁偏。要按「宽 ×1/(1-l-r)、高 ×1/(1-t-b)，再左/上
     各偏移 `-l·scaleX / -t·scaleY`」逐轴算。**放大后必须显式 `maxWidth/maxHeight: none`**：
     Tailwind preflight 给 `img` 设了 `max-width: 100%`，不放开的话放大被压回框宽，
     裁剪变成「整张图缩进框里」（实测只剩壁纸那两条灰边）。
   - **谁来画一份 Office 文件只有一份判定**（`lib/workspace` 的 `officeRenderer`）：
     Word / 演示文档装了内置 LibreOffice 引擎就走引擎（`/api/fs/office` 转成 PDF，
     由 pdf.js 画到 canvas），没装才退回上面这些内置解析器；**表格永远走内置解析器**
     （按列读数字，PDF 里的表格既不能对齐也点不了）。回退不是错误、必须说出来，
     且引擎渲染时**不再说**「非完整渲染」（那对 PDF 是假话）。
     完整口径见 [office-preview.md](../../../docs/pitfalls/office-preview.md)。
     引擎那一路由 **pdf.js 画 canvas**（不是 iframe + 浏览器阅读器：Android WebView
     会把引擎 PDF 的中文整段丢掉），底栏不放任何东西（页数 / 缺字体 / 下载）。
   - **三种内置解析的底部都有「非完整渲染」**（`data-office-partial`，只在
     真的用了内置解析器时出现）：三个解析器
     都只还原「一眼能看见什么」，动画/图表/阴影/精确字体度量各有缺口。放在**底部**是
     因为顶栏要留给动作（源码 / 换行 / 新窗口），而它是「看的时候心里有数」的长效说明，
     不是要点的东西；底部那条正是移动端安全区，横排一行也不会被文件名挤掉。
     它与「仅显示前 N 页/行」那类**截断提示**不是一回事（后者是内容真的少了一段）。
     **这条提示自己不加安全区留白**：`FilePreview` 有两个挂载点，`FilesPanel` 的根节点
     已经垫过一次（见 4.7 的安全区那条），`FileTabPanel` 的那次补在它自己的根节点上
     （上一版漏了，PDF/Office 会贴着屏幕底边）。
   - 解析失败要显示原因（不吞成空白）；用户还能用文件行菜单的「下载」打开。


35. **右侧栏的指针与持久化细节**
- **拖动分隔线要防「pointerup 丢了」**：`pointermove` 里先看 `event.buttons === 0`
  （没有按键还收到 move = 上一次拖动的 up 没到）就复位拖动状态，并补
  `onLostPointerCapture`。不复位的话之后**鼠标只是划过那条 8px**就会改宽度——
  用户根本没在拖。宽度与分栏比例两条分隔线都要。
- 拖动中只改 state（`previewWidth`），**松手才写 localStorage**：pointermove 每秒几十次，
  `localStorage.setItem` 是同步 IO。
- 可聚焦的 `role="separator"` 必须有 `aria-valuenow/valuemin/valuemax`：键盘与读屏用户
  要知道「现在多宽、能调到哪」。
- **文件树的展开状态在组件本地**，所以「搜索 → 清空」不能让树卸载：命中列表与树是并列
  的两块，各自只隐藏（`[data-fs-tree]` / `[data-fs-search-results]`）。同理，改查询后
  立刻按 Enter 时 `results` 还挂在**上一次查询**上（防抖 300ms + 请求往返），
  必须比对 `resultsQuery` 再打开，否则会跳到一条跟当前关键词无关的文件。
- **右侧栏在触屏上整体大一档，判据是 `pointer-coarse:` 变体，不是宽度断点**：
  侧栏在 `DOCK_MIN`（1000px）以下是浮层，但**窄窗口里的鼠标照样点得准**，需要更大
  命中区的只有手指；按宽度切会把「把桌面窗口拖窄」也一并放大，那是无谓的观感变化。
  用的判据与 `styles.css` 里「触屏输入框 16px 防 iOS 自动放大」同一条。
  **左侧栏与对话区不跟**：对话区有字号设置那一根独立的轴（`--chat-font-size`），
  左侧栏的会话行是另一套密度，两边一起改会让「在手机上读对话」变成另一件事。
  覆盖范围与数字口径：
  - `FilesPanel`（文件树 / 搜索）：树行 24px → 34px（`py-[3px]` → `py-2`）、
    字号 12/10/10.5 → 13/11/11.5、图标 14 → 18、页头 42 → 48、搜索行 38 → 44、
    页头按钮与每行「更多」26 → 32（`p-1.5` / `p-0.5` → `p-2`）。
    **「更多」按钮的 `p-0.5` 是桌面值**：它在桌面靠 `md-hover:group-hover` 才显形
    （`md-hover` = 宽屏 + 真有悬停指针，见 `styles.css`），
    触屏上（含平板）一直可见、是主入口之一，同样要放大。
  - `RightSidebar`（标签条 / 开始页）：条高 56 → 60（`h-14` → `pointer-coarse:h-15`，
    **必须一起改**：标签按钮 26 → 34px 之后，56px 的条会把它们裁掉）、
    （60px 而不是原来的 64px：64 摆在三栏上看着比内容厚一档，60 刚好装下 34px 的标签
    又不显得空。三栏必须同档，改一处就是一条横线错开——见 `styles.md` 的表头那条。）
    标签字号 12 → 13、标签内边距 `py-1.5` → `py-2`、关闭 × 17 → 26、
    固定动作区五颗键（`+` / 分栏 / 全屏 / 收起 / 关闭栏）26 → 32、
    开始页卡片 `py-3` → `py-4`、卡内图标块 28 → 36。
  - `FilePreview` 顶栏 42 → 48，返回 / 源码↔渲染 / 换行 / 新窗口 26 → 32。
    `WrapToggle` 是 Git 面板共用的，所以它自己也带一份（两处口径必须一致）。
  - `GitPanel`：页头 42 → 48、变更行 24 → 34、行尾暂存/丢弃 22 → 26、
    分组头 `py-1.5` → `py-2`、提交框与「提交」按钮各放大一档、历史行 `py-1` → `py-2`、
    diff 正文 11 → 12px（行号列 36 → 44px 宽）。**历史行的行高不能写死**：
    它由内容决定、泳道 SVG 按 `ResizeObserver` 实测高度画，加 padding 是安全的，
    改成固定 `h-[N]` 才会让泳道线接不上。ref 胶囊 9.5px/14px → 11px/17px 行高。
    **底栏（分支胶囊 + `↑N ↓M`）也要跟着长**：那一行是手机上切分支的唯一入口，
    胶囊 11.5px/`py-1` → 13px/`py-1.5`、右侧两个数字 10px → 11.5px、整行 `py-1.5` → `py-2`
    （行不加高的话，放大后的胶囊会被上下内边距裁住）。两者必须同档——只放大一半，
    同一条基线上就是一高一低。
  - `TracePanel`：轮次总览条 20 → 28px（`h-5` → `pointer-coarse:h-7`）、
    泳道条 10 → 14、步骤行 `py-1` → `py-2`。
  - `BrowserPanel` / `TerminalView` / `SubagentPanel` / 表格预览的顶栏控件同理，
    一律是「容器高度 + 图标 + 命中区」三件一起长。
  **图标不能只改 `size`**：`Icons.Svg` / `FileIcon` 把尺寸写进 SVG 的 `width`/`height`
  属性，`size` 必须保留桌面值，触屏靠 `pointer-coarse:h-4 pointer-coarse:w-4` 之类的
  类名压过去（属性被 CSS 覆盖，顺序上 Tailwind 把变体块排在基础工具类之后）。
  `SheetTable` 里那三枚私有图标（适应宽度 / 复制选区 / 对勾）以前不收 `className`，
  要用就得先补上——别为它们另建一份响应式 SVG。
- **`Toast` 的活区常驻**：`role="status" aria-live="polite"` 的容器必须一直在 DOM 里，
  只替换里面的文字。读屏软件通常不朗读「和容器一起插入」的内容——原来
  `if (!toast) return null` 会让每条提示都不播报。
- 聊天区顶部那条红条的 `connBarArmed` 是**跨对话共享**的 state，切对话时要用
  `useLayoutEffect` 在绘制前重置：用 `useEffect` 的话首帧仍带着上一条对话的值（比如它
  刚 closed），红条闪一下、`flex-1` 的消息区被顶一顶。
- **Git 面板进详情之前要记下列表的 `scrollTop`，返回时写回**（`GitPanel` 的
  `listRef` / `savedScroll` / `pendingScroll`）：列表（变更 / 历史）与详情（diff 预览 /
  提交详情）是**互斥渲染的两棵子树**，点开某条时列表整块卸载、`scrollTop` 跟着节点一起
  没掉，返回时是新节点从 0 开始——「滚到第 30 条提交看一眼再回来」就回到顶部了。
  四条口径别改：
  - **在点开的那一刻读**（`rememberListScroll`，那时容器还在），不要放在某个 effect 里
    事后读——那时节点已经没了，读到的永远是 0。
  - **写回要在 layout 阶段**（`useLayoutEffect`）：`useEffect` 是绘制后，会先闪一帧顶部
    再跳下去；而且要**只落位一次**（落完把 `pendingScroll` 置回 `null`），之后用户自己滚。
  - **「回原处」与「回顶部」走同一个落位通道**（`pendingScroll: number | null`）。
    分成两个标记（一个「要不要恢复」+ 一个位置）就会漏掉第三条：
  - **换页签 / 换仓库必须显式把位置写成 0，不能只清恢复标记**（`resetListScroll`）：
    列表是**复用的同一个滚动容器**（点页签不换节点、没有 key），清了标记位置也还在节点上，
    变更页滚到 500、点「历史」，新的一屏就从 500 开始（列表短的时候直接是空的，看起来像
    「历史没加载出来」）。实测过：只清标记时 `scrollTop` 照样是 500。
  回归路径：`GitPanel.test.tsx` 的「打开详情再返回时记住列表位置」四条（历史页 / 变更页 /
  换页签从顶部开始 / 在详情里换页签）。
- 设置页的档位 ± 要**串行保存**（`queueSave` + 单调 seq）：连点两次会各发一个 PATCH，
  落库顺序与点击顺序无关的话，最后生效的可能是先点的那个档位；也只有最后一次点击的
  回包才能清掉本地草稿。
- 登录有效期的界面值按 12 的档位**显示**，但后端允许任意 12–72（手改配置写 30 也有效）：
  `dirty` 要按**原始值**判漂移，否则界面显示 36、保存永远不纠正。

