# 右侧栏 / 终端

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 右侧栏 / 终端

- **PTY 没有第三方依赖**：Linux 上直接开 `/dev/ptmx` + `TIOCSPTLCK/TIOCGPTN/TIOCSWINSZ`。
  在 agent 沙箱里跑测试会 `permission denied`（设备访问被拦），这是环境限制，不是代码错；
  完整权限下 `TestSessionEcho` 会真正跑通。
- **终端 WS 输出必须走二进制帧**：PTY 的 ANSI 序列与半截 UTF-8 不能塞进 JSON 字符串，
  否则会被替换字符破坏；上行命令才是 JSON 文本。
- **服务端先发 `error`/`exit` 再关连接时，前端不能把状态覆盖成 `closed`**：`TerminalConnection`
  记住最后一次状态，保留真正的失败原因。
- **右侧栏是「开始页 + 标签页」**（对齐 DSH）：没开标签时是开始页（工作区文件 / Git /
  执行轨迹 / 新建终端 / 浏览器五张卡片，两列网格），**不要自动开「文件」标签**；点卡片才开标签。
  顶部一排标签，文件 / Git / 轨迹 / 浏览器各是单例（已开就切过去），
  终端**每个会话各占一个标签**（`bash`、`bash 2`…），**每个文件也各占一个标签**
  （`file` 种类，标题是文件名、图标按扩展名给：从对话里点文件路径或图片灯箱的
  「在右侧栏打开」都开它，同一个文件再点只切回去。**不要退回「文件」标签里的预览态**
  ——那会把树临时换掉、第二个文件顶掉第一个，翻不回去），标签自带 × 关闭。
  顶部 `+` **不是菜单，是回到开始页**（`active === ""` 即开始页）：五个入口已经在那五张
  卡片上，再摆一份下拉菜单等于同一件事两个入口。开始页自己不显示 `+`（点了不会有变化）。
  **开始页只是盖在标签面板上面一层**，标签面板照旧只隐藏不卸载（理由同上一条：
  终端里挂着 PTY）；「关掉所有标签回开始页」与「点 `+` 回开始页」是两种状态。
  **标签切走只隐藏、不卸载**：终端现在由服务端 `terminal.Manager` 持有，卸载组件只会断开 WS 附着（再次挂载可按 `terminalId` 重连并恢复画面），但反复重挂会让画面闪断、丢掉输入焦点。**关闭标签也只是隐藏**：不发 DELETE，服务端进程继续运行；开始页有一个紧凑的「终端会话 N」下拉入口（`GET /api/terminals?conversation=`，避免会话多时把开始页撑乱），菜单里列出当前对话保留的终端，点一下按 `terminalId` 重新附着，行尾「结束」按钮（菜单内二次确认后）才发 `DELETE /api/terminals/<id>` 显式结束进程。**菜单只显示终端标题，不显示 cwd**；标题由服务端保存：用户终端创建时把标签名当 `title` 传上去（`bash` / `bash 2`），agent 终端用 `terminal_open` 的 `name`，没起名用 `shell · 短id` 兜底，保证关闭标签后菜单里的名字与标签完全一致。新终端取显示编号时同时避开当前标签与隐藏终端的标题，不会撞出两个 `bash 2`。终端标签的内部 id 仍单调递增，但显示编号（`bash` / `bash 2`…）复用已关闭标签留下的最小空位。不要改回「启动页 + 返回按钮」那种切换。
- **执行轨迹是右侧栏的一个标签**（`components/right/TracePanel` + `lib/trace.ts`，对齐 DSH
  的「轨迹」）：**不新起数据源**，全部从 `items[sid]` 派生（实时帧与转录回放同一套 Item），
  一轮一条时间线，泳道是模型请求 / 工具 / 子代理 / 事件。三条口径必须守住：
  - **模型请求 = 上一个活动结束 → 这批 assistant/thinking/tool_use 落盘的时刻**。判「请求
    落盘」时**必须把 tool_use 算进去**：工具循环里模型常常只回一个 tool_use、没有正文也没有
    思考，只按正文判的话这一整段请求会从泳道上消失（看起来像工具凭空开始跑）。
  - **工具 = `ToolItem.ts`（tool_use 到达）→ `ToolItem.doneAt`（tool_result 到达）**。
    `doneAt` 是 `applyUser` 回填结果时写进去的**新字段**，别拿 `ts` 当结束时刻——它记的是
    这次调用**开始**的时刻。后台子代理的 tool_result 只是一条启动回执，时长改用
    `task_notification.usage.duration_ms`（`ts + duration`）。
  - **段与段之间的空隙不填**：那段时间要么是 CLI 在两次请求之间调度，要么是上游还没吐字，
    画成任何实体都等于把「没测到」说成「测到了」。泳道不铺整条底色，就是同一条理由。
  - 时间有两种来源：实时帧**不带时间戳**，按到达时刻打点；历史走转录行里的 `timestamp`。
    两套口径不要混（同一张图里只能是一种）。
  - 一条 assistant 消息里的 thinking 与 text 共享同一个时间戳（实时是完整帧到达、转录是
    落盘），所以粒度只到「请求 / 工具」，**不能再往下切思考与正文**。
  - 面板里点某一步 → `store.requestScrollToItem(itemId)`，`MessageList` 收到后先展开目标
    所在的轮、必要时扩大「最近 N 条」窗口，再滚过去；目标被「仅最终回答」藏掉时退到这一轮
    的轮头。请求**不由消费方清空**（子代理标签里那份 `MessageList` 也是同一个 store 的
    消费者，谁先挂载谁清掉的话主对话就永远收不到这次跳转），只按 seq 去重。
  - **轮用量有两个来源，别只认 `result`**：实时在 `ResultItem.usage`，而回放**没有
    `result` 行**（claude 只把 result 写 stdout），整轮用量是 `attachTurnUsage` 从转录
    assistant 行推出来、贴在**本轮最后一条回答**的 `turn.usage` 上的。`trace.ts` 只读
    `result` 的表现是「同一轮的入/出实时有、刷新之后整段消失」（用户截图报过）。
    两条都读、**取先有的那条不相加**（它们是同一批 token 的两种记法）。
    显示走 `formatTokens`（1.4M / 8.2K），裸数字在轨迹里读不出量级；精确值放 `title`。
- **浏览器标签是 iframe，不是反向代理 / 不是无头浏览器**（`components/right/BrowserPanel`
  + `lib/browserUrl.ts`）：右侧栏第五张卡片，顶部后退 / 前进 / 刷新 + 地址栏，下面是网页。
  五条口径，别改：
  - **不引第二种内核、不加第三种监听、不做 `/api/browser/proxy`**。反向代理要剥
    `X-Frame-Options` / `frame-ancestors`、重写绝对路径与 cookie 域，还会把「服务端替
    任何人取任意 URL」做成一个必须自己防 SSRF 的入口；无头浏览器那里已经有
    `internal/browserbin`（给模型用的），而它对 NAS 是几百 MB 常驻，与坑库
    「不要改成常驻浏览器」相冲突。
  - **地址来自模型输出，统一过 `normalizeBrowserUrl`**：只放行 http(s)，`javascript:` /
    `data:` / `file:` 一律拒绝。存档（localStorage）也是不可信输入，恢复时同样归一化，
    认不出就丢掉这条标签——不要把那条串塞进 `iframe src`。
  - **没写协议时按主机补，而且 IP 与域名补的不一样**：域名补 `https`，IP / IPv6 /
    `localhost` / 单标签主机名（`nas:5000`）补 `http`。局域网设备与开发服务器几乎都没有
    证书，给它们补 https 的结果是「明明开着的服务打不开」，而错误页上完全看不出是协议
    猜错了。判据是「主机名里有没有点号」+ IPv4/IPv6 字面量，不要退回「一律 https」。
    另外 IPv4 必须**单独一条正则**：域名那条要求末段 ≥2 个字母，`192.168.1.5` 会被它
    整条拒掉（用户看到的是「输 IP 没反应」）。地址栏**始终显示协议**（只去末尾斜杠）：
    `http://` 与 `https://` 是两个结果不同的地址，那是用户唯一能看出区别的地方。
  - **iframe 必须带 `sandbox`，且必须给 `allow-same-origin`**（2026-12 修正，别改回去）：
    不给它时文档处于**不透明源**（`origin=null`），`localStorage` 与 `document.cookie`
    一访问就抛 `SecurityError`（实测 Chromium 159），而 Next.js 那类应用启动时就读
    localStorage —— 整页崩成
    「Application error: a client-side exception has occurred」，且页面里自己什么都说
    不出来。代价是同源 + `allow-scripts` 是 sandbox 的已知逃逸口（页面里的脚本能摘掉
    自己那个 iframe 的 sandbox），所以**本应用自身的地址一律不许进 iframe**：入口统一过
    `canFrameUrl`（`lib/browserUrl`），`isSameOriginAsApp` 按 `window.location.origin`
    （含端口）比。这条判定是整套安全边界的全部依据，三处调用方（`Markdown` 的
    `InlineLink`、`BrowserPanel.submit`、`RightSidebar.openBrowserTab`）一个都不能漏。
  - **30x 由 iframe 自己跟随**（浏览器行为），但**地址栏不会跟着变**：跨域下
    `contentWindow.location` 不可读（`SecurityError`），拿不到最终地址。所以地址栏的语义
    是「你请求的地址」，不是「当前渲染的地址」——别为了「跟着跳」去加 `fetch` 预检，
    那会把每个页面加载两次，还会丢掉 iframe 自己的 cookie 与 POST 语义。
  - **「正在打开」必须有收尾**：真的挂住的请求（对端不回）永远不来 `load`，只等事件
    就是一条永远转的圈（`BROWSER_LOAD_TIMEOUT_MS` 12 秒兜底）。注意**被拒绝嵌入的
    站点仍会派发一次 `load`**（实测 Chromium 159：`X-Frame-Options: DENY` 的 GitHub
    在 524ms 时给了 load，内核渲染的是一张空错误页）——所以「加载完了」不能当成
    「看到内容了」，也**判定不了**「拒绝嵌入」与「加载慢」（跨域下 `contentDocument`
    与 resource timing 一律不可读，沙箱下连 `contentWindow` 属性都拿不到）。
    界面因此**不在工具栏下面摆常驻横幅**：只在网页区域内盖一条措辞「如果这里是空白」
    的小提示，每次导航摆一次、由用户点掉。实测（2026-12）：GitHub / 知乎 / 微博 /
    百度拒绝，腾讯新闻 / 网易 / 掘金可以。
  - **网页区域的底色跟主题**：容器与 iframe 都走 `bg-canvas`，并且 iframe 要显式
    `color-scheme: normal`。实测（Chromium 159）**不设**时 iframe 继承
    `<html data-theme="dark">` 的 `color-scheme: dark`，而内核那张「拒绝嵌入」错误页
    在 dark 下是**白底**的（深色侧栏里白一块）；`light` / `normal` 下它是**透明画布**，
    空白处露出元素自己的背景 —— 正好是主题色。站点正文自己的配色改不了，别试图反色。
  - **对话里的链接落在这里**（`Markdown` 的 `InlineLink` + `store.requestOpenUrl`）：
    拦的是 http(s)，`mailto:` / 相对路径 / 修饰键点击（Ctrl/⌘/Shift）与右键仍然交给
    浏览器。**浏览器标签是单例**（每栏一份，与文件 / Git 同一套 `scopedId`）：再点一条
    链接是换页而不是再开一个 iframe。换工作区时**不收掉**它（网页与 cwd 无关）。
    **有一个本机偏好**（`lib/linkOpen`，设置 → 通用 →「链接打开方式」，默认「侧栏标签」，
    另一档「浏览器标签页」）：选后者时 `ChatPane.openLinkInBrowser` 返回 `false`，正文的
    `<a>` 按自己的 `target=_blank` 走浏览器新标签页（= 这条功能之前的行为）。
    **`InlineLink` 必须「先问有没有人接、接了才 `preventDefault`」**（`if (open(href))
    event.preventDefault()`）：顺序反过来就是「点了没反应」——处理函数返回 `false` 时
    点击已经被拦掉，又没有任何地方去开它（实测过，`Markdown.test.tsx` 的
    「处理函数返回 false 时不拦」钉着这一条）。它是**本机偏好**、
    不进 settings.json（与主题 / 过程展示 / 繁忙时的发送行为同一类），且必须让
    `ChatPane` 在**点击那一刻**读（`linkOpen()`），不能渲染期取值——否则改完设置要
    刷新页面才生效。
  - 后退 / 前进走 `travel`（只挪指针），**不能复用 `apply`**：`pushHistory` 会把「后退」
    当成一次新导航，右边的将来被截断、历史里多出一格（`a → b → a`），按一次后退前进
    立刻灰掉。刷新走独立的 `reload` 计数（改 `key` 重挂），同一地址重设 `src` 浏览器会短路。
- **收起整条右侧栏也只隐藏**（`RightSidebarDock`）：`App` 里 `rightOpen` 为 false 时渲染的是
  `<div class="hidden">`，不是不挂载。移动端关抽屉是高频动作，卸载会把顶部标签、当前选中的
  那个、文件预览与终端连接一起丢掉——用户看到的就是「关一下侧栏，标签全没了」。
  终端虽然由服务端持有、重挂可以重连，但收起侧栏不该触发无谓的断开重连与画面重建；
  看不见时把 `visible=false` 传下去，让 Git 面板退订（`git.unwatch`），别在没人看的屏幕上
  每 3 秒跑一次 git。首次打开前仍然不挂载（懒加载 chunk 不该为没开过的侧栏下载）。
  想彻底结束终端，关那个标签就行（显式关闭服务端终端）。
  **重进前端时的开合状态只在停靠态恢复**（`App.tsx` 的 `restoreRightOpen`）：
  `ccweb-right-open` 落盘的是桌面停靠偏好，但视口 `< DOCK_MIN`（1000px）时那一栏
  已经是浮层（手机全屏抽屉、平板与窄窗口的 460px 浮层），重进前端自动弹开会把
  对话区盖住——与移动端左侧栏抽屉、设置页一样应当关着。判据用 `DOCK_MIN` 而不是
  `md` 断点：手机横屏也有 800 多像素，那时仍是浮层。停靠态（≥ `DOCK_MIN`）才按
  上次的状态恢复。
- **刷新 / 重进前端之后标签要回来**（`lib/rightTabs.ts`）：上面那条「只隐藏不卸载」管的是
  同一次页面生命周期，管不到**整棵子树重新挂载**——刷新页面、从飞牛 App 重进前端、移动端
  切回前台被系统回收 WebView，标签状态只活在组件 state 里就全丢了（用户原话是「移动端
  右边栏的标签在重进前端后丢失」，直接刷新同样复现）。现在 **按对话各记一份存档**
  （键 `ccweb-right-tabs:<作用域>`，作用域由 `rightTabsScope(cwd, sessionId)` 给出：
  有对话是 `s:<id>`、新对话页按工作区分桶是 `c:<cwd>`；值仍是
  `{cwd, tabs, activeA, activeB, split}`）：
  - **切对话 / 切工作区只换显示，不关别人的标签**：`RightSidebar` 里是
    `surfaces: Record<作用域, Surface>`，每一份面都挂在同一层里、非当前那份整块 `hidden`。
    卸载会让终端断开 WS 附着并走重连（服务端进程还在，但画面与输入会闪断）。切走那份
    连着服务端终端与本地 scrollback 都还在。面的 React key 用 `Surface.uid` 而不是作用域键：
    `/clear` 换 id、新对话页落地都会让键变一次，而面是同一个。
  - **作用的搬 / 丢走 `lib/rightTabs` 的窄通道**（`rekeyRightTabsScope` /
    `adoptDraftRightTabsScope` / `dropRightTabsScope`）：调用点在 `store/useAppStore`
    （`session.replaced` 的 `/clear`、`materializeNewChat`、`deleteConversation`），
    订阅方是 `RightSidebar`。这几处漏一处，「`/clear` 之后右栏空了、终端还在后台跑」。
  - **一份存档回到别的 cwd 时不接**：文件标签是相对路径、终端 shell 也在那个目录里起来。
    对不上就按「没有存档」处理，**但存档不删**——回到原目录它还该在。
  - **终端按 `terminalId` 恢复进程**（刷新这一路）：存档里的终端标签记着服务端 `terminalId`，
    重建视图时按它重新附着并先收服务端重放的输出；目标已不存在（例如服务端重启 / 空闲回收后）
    显示「终端已不存在」与「新建终端」，**不自动创建替代进程**。内部 tab id 接着存档里的最大值往下编
    （`maxTermSeq`），新开的不会撞上恢复出来的 id；人看见的 `bash` / `bash N` 标签编号复用空位。`terminalId` 也是存档里的不可信输入，
    只接受 `[\w-]{1,128}`。
  - **子代理标签按当前对话过滤**，但**当前对话还不认识时（`null`）先留着**：刷新那一刻
    bootstrap 是异步的，`activeId` 往往还是空串，按「没有对话」丢掉等于手机上永远恢复不出
    子代理标签；真正该收掉的由「不属于这条对话的子代理」那条 effect 收拾。
  - **存档是不可信输入**：id / 标题一律按 `kind + pane` 重建（标题按当前语言给，不照抄上次
    渲染那份），份数与终端标签数都夹在合法区间（**前端** `lib/rightTabs.MAX_TERMINALS` = 8，
    与后端那个 32 不是同一个数，见下面「终端可多开」）；认不出的条目直接丢掉；分栏要两栏都有
    标签才接回来（只剩一条存档时接回来是一个空着的右栏）。
  - **接分栏要连宽度一起撑**：停靠宽度是另一个键（`ccweb-right-width`，默认 380），而
    分栏要求 ≥ `SPLIT_MIN_WIDTH`（560）。只把 `split` 置真的话，紧接着那条「放不下两栏
    就合回一栏」的 effect 会立刻并掉——「分栏之后刷新，分栏没了」。与 `splitOff` 同一条
    处理：`applyWidth(Math.max(readWidth(), SPLIT_MIN_WIDTH))`。
- **终端可多开，且由服务端持久持有**（`internal/terminal.Manager`）：每个终端一条 WS 附着、
  一个 PTY；后端上限 32（`maxTerminals`，**包含已退出尚未关闭的终端**）。终端不再随 WS 断开
  结束：刷新 / 断线 / 切后台 / 关闭标签都只解除附着，重连按 `terminalId` 附着，先重放服务端有界输出缓冲
  （1 MiB，按 ANSI ground 边界裁剪），再接着推送实时输出。只有开始页「终端会话」下拉菜单里显式点「结束」
  （`DELETE /api/terminals/<id>`，需确认）、对话删除 / 归档、或「无人附着且确认空闲满 2 小时」
  （默认 `UnattendedTimeout`；运行中 / 有子进程 / 观察失败均不回收）才结束进程；普通 `close()` 组件清理只断开 WS。
  关闭标签后开始页的「终端会话 N」紧凑下拉入口提供重新进入/结束入口（按当前对话查询服务端保留的终端，开始页可见时刷新，菜单内部滚动）；
  Agent 终端自动开标签：停靠态（视口 ≥ `DOCK_MIN`）下侧栏收着会先展开侧栏；移动窄屏（浮层态）不自动展开（全屏抽屉会盖住对话，请求留在队列里等用户自己打开右侧栏时再消费，不弹提示）；标签数到上限时消费请求并 toast 提示，不留下会反复弹的队列。
  **切对话 / 切工作区都不结束终端**：那一份面连同终端只是被隐藏，用户切回来仍是同一个
  shell（`/clear` / 新对话落地时前端还会把终端归属同步到新对话 id，主进程据此清理）。
  多条连接附着同一终端时最新连接可写，其他连接收到 `state{writable:false}` 后只读，可发
  `takeover` 抢回输入权。
  **浏览器拿不到 WS 握手失败的响应体**（`onerror`/`onclose` 只有通用失败），所以前端在
  创建 / 附着**之前**先查 `GET /api/terminal/slots`（挂 `s.authed`），满了直接给出
  「已达上限 N，请先关闭不再使用的终端」，并且不发起那条注定被拒的连接；
  查不到（老后端 / 网络抖动）时放行，交给创建与 WS 自己报错。
  资源面：`POST /api/terminals`、`GET /api/terminals[?cwd=&conversation=]`、
  `GET/DELETE /api/terminals/{id}`、`POST /api/terminals/{id}/conversation`，全部挂
  `s.authed`，每条操作都校验终端 `cwd` 仍在授权目录内。旧入口 `GET /ws/terminal?cwd=`
  保留「连接即会话生命周期」的兼容行为。
- **持久终端的 Agent 工具（II 期）**：`terminal_enabled`（设置 → CLI → 持久终端，默认关闭）开启后由 `EnsureTerminalMCP` 注册用户级 MCP 服务 `ccweb-terminal`（`ccweb mcp-terminal`），暴露 `terminal_open / terminal_send / terminal_read / terminal_list / terminal_close` 五个工具。子命令不持有 PTY：它通过本机 unix socket 调 `/api/internal/terminals/*` 内部 RPC（只接受 unix 通道，挂 `s.authed`）；真正的终端仍是 `internal/terminal.Manager`。
  - **混合审批策略（决策 2）**：`Manager.SetToolRules` 的回调现在接收本会话的 `permissionMode`。只有 `workspaceEdit` / `readOnly` + 全局沙箱开启 + `bwrap` 可用时（`gateway.TerminalToolsPreAllowed`）才把 `terminal_*` 加进 `--allowedTools` 预放行；其他档 / 沙箱不可用时**不预放行**，由 CLI 走 `can_use_tool` 逐次审批（`readOnly` 折算的 `dontAsk` 会直接拒绝，是 fail-closed；`bypassPermissions` 本来就跳过所有审批）。不要在 `SessionToolRules` 里无条件放行终端工具。
  - **Agent 终端沙箱（决策 1A）**：`terminal_open` 按**当前存活会话启动时的权限档位**解析沙箱（`gateway.terminalSandbox`；没有存活会话才回退对话记录 / 默认档，与预放行时看到的是同一档；热切档位不会换掉预放行时的沙箱决定）。`workspaceEdit` → bwrap `workspace-write`（只读根 + 绑定对话工作目录、`/tmp`、`/dev/shm` 可写），`readOnly` → bwrap `read-only`（只读根、不挂可写目录）；两种都 `--die-with-parent --unshare-all --share-net --dev /dev --bind /dev/pts /dev/pts --proc /proc`。这两种档位要求真正套上沙箱：沙箱开关被关掉或 bwrap 不可用时**返回 409 拒绝创建**（fail-closed），绝不悄悄退回无沙箱启动。Agent 终端环境由 `terminal.AgentEnv` 构造：剔除 `CCWEB_*` / `ANTHROPIC_*` / `CLAUDE_CODE_*` / `TRIM_API_TOKEN` 等变量，固定 `PAGER`/`GIT_PAGER=cat`、`HISTFILE=/dev/null` 与 UTF-8 locale。
  - **bwrap 包装终端的空闲回收**：`sessionHasOtherProcesses` 不能把常驻的 bwrap 包装链和基础 shell 当成「有进程在忙」（否则沙箱里的空闲终端永远回收不掉）；只有它们之外的进程才阻止回收。
  - **接管 / 交还 / 释放**：前端只把真实手势（keydown / beforeinput / paste / compositionend / drop / mousedown / touchstart，250ms 窗口，排除焦点上报）后的 `onData` 标成 `typed` 发给服务端；agent 终端收到第一条 `typed` 输入时先把 `control` 从 `agent` 转成 `user` 并广播 `state` 帧。之后 `terminal_send`/`terminal_close` 返回接管错误，`terminal_read` 仍可用。侧栏对 `origin=agent && control=user && !agentReleased` 显示「交还给 Agent」，`POST /api/terminals/{id}/handback` 在前台不是 shell（`foregroundIsShell`，bwrap 包装时比较其直接子 shell 的 pgrp 与 tpgid）且未确认时返回 `needs-confirmation`；确认/前台是 shell 才把 `control` 改回 `agent`。`terminal_close` 在 Agent 控制时结束进程；人控制时只设 `agent_released`（进程继续归人），之后不再出现在 `terminal_list` 也不能交还。
  - **模型可见文本与等待**：`terminal.Manager` 额外维护有界纯文本投影（流式 ANSI 清洗、CR/LF 归一、`textBuffer` 按行保留）；`terminal_send` 从发送前 mark 起返回增量，`terminal_read` 按最新相对偏移分页（默认 500 行 / 256 KiB）。发送等待：输出静默 `promptSilenceMs`（默认 300ms）且 `foregroundIsShell` → `stdin_read`；静默 `idleSilenceMs`（3s）→ `inferred_idle`；`SendTimeout`（30s）→ `timeout`；shell 退出 → `session_exit`。`inferred_idle`/`timeout` 不证明前台命令退出。同一终端同一时间只允许一个活跃发送（`SEND_ACTIVE`）。
  - **自动开标签**：`terminal_open` 成功后主进程向该对话 topic 与系统通道广播 `terminal.open`（数据是终端 Info）；`useAppStore.applyEvent` 转成 `useSidebarStore.requestOpenTerminal`，`ChatPane` 在停靠态（视口 ≥ `DOCK_MIN`）且当前对话有请求、右侧栏收着时先展开右侧栏；移动窄屏（浮层态）不自动展开（请求留在队列里，等用户自己打开右侧栏时由 `RightSidebar` 消费，也不弹提示），`RightSidebar` 为当前对话开一个带 `terminalId` 的标签（已存在则选中；标题取 `name`）。刷新时按 `terminalId` 重新附着。
  - **改设置只对新会话生效**：MCP 注册与 `--allowedTools` 都是会话启动参数；已运行的会话需要重启。

- **触摸滚动要自己接管，DSH 也没有**（`lib/terminalTouch.ts` + `.ccweb-term` 的
  `touch-action`）。xterm **6.0.0 起**把 viewport 换成了 VS Code 的
  `ScrollableElement`（`src/browser/Viewport.ts`，PR #5096）：`.xterm-viewport` 从此只是
  一个空壳 div，**不是原生滚动容器**（`scrollHeight === clientHeight`），`scrollLines()`
  直接写 Scrollable 的内部位置。而库里唯一的触摸实现是 `vs/base/browser/touch.ts` 的
  `Gesture`（把手指拖动派发成 `-xterm-gesturechange` 自定义事件），它的注册入口
  `Gesture.addTarget()` **在整个库里没有调用方**——于是「手指拖终端」什么都不会发生，
  滚轮与拖滚动条照常。上游已确认是回归（xtermjs/xterm.js#5489），修复挂在 **7.0.0**
  里程碑（PR #5685，尚未发布）。
  **别去 DSH 里找做法**：`dsh-client-ui-sidebar-terminal` 同样锁 `^6.0.0`（0.2.2-rc.5 与
  最新的 0.2.3-alpha.4 都是），产物里一样是 `SmoothScrollableElement` + 无 `addTarget`
  调用方，移动端一样滚不动——它只是没为这件事写代码，不是另有一套。
  三条口径别改：
  - **`touch-action: pinch-zoom` 写在宿主 `.ccweb-term` 上**（不是 `.xterm-viewport`，
    也不是 `none`）。默认 `auto` 下浏览器把单指纵向拖动当自己的 pan：我们的
    `touchmove` 被 `touchcancel` 收走、整页跟着回弹，表现是「终端纹丝不动、页面在动」。
    `none` 会连双指缩放一起关掉，而这个容器在手机上常常是整屏。
  - **有 slop（8px）**：小于它的手势一律当点击，否则点终端聚焦、唤出软键盘全废。
    越过 slop 的那一段要整段算进累计量，不足一格的余量留到下一段（别每段清零，
    慢速拖动会丢一半距离）。
  - **备用屏（vim / tmux / less）发方向键，不滚 scrollback**：备用屏没有回滚缓冲，
    `scrollLines()` 是空操作；xterm 自己的滚轮在 `!buffer.hasScrollback` 时也是发
    `ESC[A` / `ESC[B`（应用光标键模式下是 SS3 的 `ESC OA` / `ESC OB`，判据是
    `modes.applicationCursorKeysMode`）。判据**必须**是
    `buffer.active.type === "alternate"`，不能照抄 `hasScrollback`——普通缓冲区里行数
    还没超过一屏时它同样是 false，照抄会在 shell 提示符上把上箭头（历史）打进去。
    **`term.input(key, false)` 的第二个参数不能省**：`input()` 默认
    `wasUserInput = true`，置真会让 xterm 当成读者在打字——`scrollOnUserInput`
    （默认 true）把视口拽回底部、`_writeBuffer.handleUserInput()` 重排写入队列。
    滚动手势不是输入，与滚轮产生的方向键同一口径。
    已知取舍：tmux 开了 mouse mode 时它期待的是滚轮鼠标报告（button 64/65），
    我们发的是方向键（与桌面端滚轮在备用屏上的表现一致）。要补这一条得自己拼
    SGR 序列，而鼠标协议状态没有公开读法；等 xterm 7 的官方修复（#5685）落地后
    整段代码都该删掉。
  - **落在滚动条上的手势不接管**（`isOnScrollbar`）：xterm 6 的滑块自己有
    `pointerdown` → `GlobalPointerMoveMonitor` 的拖拽逻辑
    （`abstractScrollbar._sliderPointerDown`），而触摸同样会产生 pointer 事件。
    不排除的话「按在滑块上拖」会被两边同时处理——滑块被拖走的同时我们又按位移发
    `scrollLines()`，两次写入抢同一个位置，表现为「一拖就跳一下」。
- **触屏要有辅助键栏**（`components/right/TerminalKeybar` + `lib/terminalKeypad` +
  `lib/touchLayout`，参考 sibling 项目 `terminal` 的 `KeypadBar.vue`）：手机 / 平板上
  只有软键盘，ESC、Tab、Ctrl、方向键一个都没有，而 shell 与 `vim` / `less` / `tmux`
  全靠它们。两页键栏（第一页 ESC/↑/Tab/Ctrl/Alt/Shift + ←↓→ 与 `/-=".`，
  第二页常见标点），只在触屏布局下渲染。几条别改回去：
  - **显隐判据是「有没有触屏」，不是视口宽度**（`lib/touchLayout.isTouchLayout`）：
    iPad 的 CSS 宽度是 768/834/1024px，全在 `md` 断点以上，按宽度收起来就是
    「大屏触屏上什么辅助键都没有」。判据三条任一成立：窄视口（<768px）、
    `(hover: none) and (pointer: coarse)`、**触屏平台 UA + `maxTouchPoints > 0`**——
    最后这条兜 iPad 接妙控键盘/触控板之后把主指针改报成 `pointer: fine` 的情况
    （真 Mac 同样是 `Macintosh` UA，但 `maxTouchPoints` 为 0）。
  - **Ctrl / Alt 是「一次性」修饰键，Shift 是「上档锁定」**：Ctrl、Alt 发出下一个
    字符后复位（`applyOneShotModifiers` 的 `consumed` **只要修饰键挂着就算用掉**，
    别改成「字符被改写了才复位」，否则 Ctrl+空格 会留下一个永远挂着的 Ctrl）；
    Shift 一直有效到再点一次，符号键与方向键一起换形态（方向键换 Home/End/PgUp/PgDn，
    序列 `CSI H`/`CSI F`/`CSI 5~`/`CSI 6~`）。**键面文字必须与发出的字节一起换**，
    只换颜色或只换文字都会让人按错。
  - **按键走 `term.input()`，不要直接拿 `connection.sendInput`**：后者会绕开 `onData`
    里那次修饰键折算，于是「软键盘打字」与「按辅助键」变成两条口径（修饰键在被绕开
    的那条路上永远不复位）。`term.input` 的第二参数用默认值（当作读者输入），
    这样 `scrollOnUserInput` 会把视口带到底部。
  - **事件只挂 `pointerdown`，并且必须 `preventDefault()`**：触屏要按下即出字节
    （等兼容 `click` 在 WebView 里可能根本不派发，与 `lib/touchTap` 同一个起因）；
    不 `preventDefault` 则焦点从 xterm 的隐藏 textarea 移到按钮上，**软键盘当场收起来**，
    点一下 ESC 就得再点一次终端才能接着打字。键盘（Enter / 空格）与脚本的 `click`
    仍然生效，靠 500ms 的时间窗吞掉同一次手势里迟到的兼容 click。
  - **只挡 `pointerdown` 不够，根节点还要挡 `touchstart`，而且必须是非 passive 的原生监听**：
    React 把 `touchstart` 挂在根容器上时是 **passive** 的，`onTouchStart={e => e.preventDefault()}`
    在那里只会打一条警告、什么都挡不住；而 iPad / iOS WKWebView 上，`preventDefault` 在
    `pointerdown` 里并不足以阻止浏览器把焦点挪到按钮上——实测用户报的就是「点一下 ESC
    键盘就收起来了」。现在组件自己在根节点上挂 `addEventListener('touchstart', …,
    { passive: false })` 挡默认行为（手势不再被转成兼容鼠标事件，焦点也不动），
    按键在 `pointerdown` 上已经发过；按钮上再补一条 `onMouseDown` 的 `preventDefault`，
    覆盖桌面与没有 Pointer Events 的内核。
  - **长按连发（方向键，100ms）的定时器在卸载时必须清掉**：切标签 / 关终端时手指
    可能正按着某颗键，不清就会一直往已销毁的终端里发键。手指滑到键外抬起时元素的
    `pointerup` 收不到，另有 window 级的 `pointerup` / `pointercancel` 兜底。
  - **两页永远不并排**：参考项目在 ≥768px 时并排显示，那是因为它的终端占满整个视口；
    这里的键栏活在右侧栏里（默认 380px，分栏后每栏约 280px），并排时每颗键只剩 23px，
    按不准。切页靠两侧的竖长条按钮，**第一页只有「›」、第二页只有「‹」**，结构上不循环。
  - **键色不要写成「基础类 + 覆盖类」**：Tailwind 的 utilities 谁在样式表里靠后就谁
    生效，实测 `bg-panel-strong` 排在 `bg-brand` 之后，两份叠在一起时品牌色一点都出不来
    （Ctrl 按下后只有字变白、底还是灰的，截图复现过）。`keyClass(tone)` 按语义各给一份
    完整类名。
  - **键栏在底栏下面（屏幕最下沿），安全区随之交给它**：两条 `env(safe-area-inset-bottom)`
    叠在一起会多出一条白缝，所以触屏时底栏退回普通内边距（`TerminalView` 里那个
    `touch ? "pb-1" : …`）。桌面端不渲染键栏，底栏仍是屏幕最下面那一行。
- **底栏（状态行）只剩「状态 + shell + 三颗按钮」**（`TerminalView`）：状态灯与目录已拿掉，
  按钮从左到右是清屏 / 粘贴 / 重启。三条口径：
  - **清屏只调 `term.clear()`，不发 `Ctrl+L`**：后者要求前台进程认这个键（`vim` / `tmux` 里
    只是重画），还会把字节写进当前行；而这个按钮要的是「把已经滚过去的输出抹掉」，
    只有终端自己能做（`term.clear()` 连 scrollback 一起清）。参考项目也是这个做法。
  - **粘贴必须走 `term.paste()`**，不要自己拼字符串再 `sendInput`：它会把换行归一成 `\r`、
    按前台程序的 bracketed paste 模式加 `ESC[200~` / `ESC[201~` 边界，与桌面端 Cmd/Ctrl+V
    （xterm 的 `handlePasteEvent`）是同一个函数，最后仍经 `onData` 发出去。自己拼的话
    多行会被糊成一行、或者被 shell 逐行执行。
  - **读不到剪贴板要说原因**：http 部署（非安全上下文，本项目的典型访问方式）里
    `navigator.clipboard` 整个缺席，被拒时 `readText()` 直接 reject。此时弹一句
    「请用系统键盘的粘贴」，并把焦点还给终端——系统键盘的粘贴只在终端有焦点时可用。
    剪贴板确实是空的（`""`）不算失败，不弹提示。
- **中文输入要有补发通道**（`lib/terminalIme.attachTerminalIme`）：xterm 6 的
  `CompositionHelper` 在 `compositionend` 之后用 `setTimeout(0)` 读
  `<textarea>.value.substring(start)` 当提交文本；部分输入法（iOS 第三方键盘、部分
  Android WebView 上的 GBoard）在提交那一拍已经把 textarea 的内容删掉/换掉了，xterm
  读到空串——**中文一个字节都发不出去**，而英文/数字走 `keydown`/`keypress` 完全正常，
  于是症状正好是「终端不支持输入中文」。四条口径：
  - **提交文本优先 `compositionend.data`**：桌面端某些输入法最后一次 `compositionupdate`
    带的是拼音预编辑串（`jiayou`），拿它补发会在中文后面多一串拼音；只有 `end.data`
    为空串时才退回候选文本（iOS 第三方键盘上它常为空）。
  - **判重按「窗口内已发内容的拼接」比对**，不能逐条 `includes`：桌面端 keypress 路线会
    逐字投递（`加`、`油`），逐条比对会判成「没发过」→ 整段再发一次 → `加油加油`。
  - **补发窗口必须晚于 xterm 的 `setTimeout(0)`**（`IME_FLUSH_DELAY_MS` 50ms）。
  - **组合期间让 xterm 忽略物理键盘**（`installCompositionKeyGuard` /
    `attachCustomKeyEventHandler`）：iOS 第三方键盘输入「、」「。」会发一个非 229 的
    `keydown`（替代码如 `\`），xterm 会据此提前结束组合、把原始键码当普通键发出去，
    PTY 收到 `\` 而不是「、」。标志用自维护的 `composing`（`KeyboardEvent.isComposing`
    在那些键盘上不可靠），`compositionend` 后延一拍再放行。
- **`@xterm/addon-unicode11` 是宽度表，不是中文输入修复**：默认 Unicode 6 表下 `中`/`，`/
  `한` 本来就是 2 格、`A` 是 1 格，加 addon 后**一模一样**，只有 `😀` 从 1 格变 2 格
  （2026-12 实测，`terminal.cursorX` 逐字量出来的）。所以「中文打不进去」要去查上面那条
  补发通道与焦点，别指望换 addon。**这个 addon 依赖 proposed API**：`new Terminal({…
  allowProposedApi: true })` 不开的话 `loadAddon` 直接抛
  `You must set the allowProposedApi option to true`，加载要放在 try/catch 里（拿不到就
  退回默认表，终端照常可用）。
- **终端字体栈要带 CJK 兜底**（`TerminalView` 的 `FONT_FAMILY`）：只写拉丁等宽，
  `cat` 一个中文文件时字形可能落到某个比例字体上、或缺字体的 WebView 上直接出豆腐块。
- **终端滚动条滑块要自己收窄并靠右，加 padding 没用**（`styles.css` 的
  `.ccweb-term .xterm-scrollable-element > .scrollbar.vertical > .slider`）。默认滑块
  **14px 宽、直角、贴着文字**：xterm 6 给纵向滚动条留的是一条 14px 的槽
  （`Viewport.ts` 的 `verticalScrollbarSize`，取 `overviewRuler.width || 14`，与
  `FitAddon.proposeDimensions` 里扣掉的那个 14 是同一个数），滑块占满这 14px 的
  **左**缘。用户截图里那条灰滑块几乎黏在长路径上。
  **加 `.xterm` 的右 padding 解决不了**：FitAddon 是按
  `floor((内容宽 − padding − 14) / 格宽)` 算列数的，**取整余数（0~格宽）落在哪里是
  随机的**——实测同一套样式下，面板宽 300/360/420/480px 时文字右缘到槽左缘只有
  3px，320/380/440px 时是 7px。所以「有时候挤有时候不挤」，调 padding 永远调不稳。
  现在把滑块收成 **8px**（与全站 `.dsh-scroll` 同宽）、`right: 0`（**靠槽右缘**，
  贴左缘就是原来那副压着字的样子）、圆角；槽左缘到滑块左缘固定留 6px。实测 11 种
  面板宽（300~500px）间距都是 6 / 8 / 11px，最小值从 3px 抬到 6px。
  **`left` / `right` / `width` 三样都必须 `!important`**：滑块的几何是
  `FastDomNode` 直接写在内联 style 上的（`abstractScrollbar._createSlider` 写
  `left:0` 与 `width`，`verticalScrollbar._updateSlider` 每次滚动重写 `width`/`top`），
  不 `!important` 压不住。**`top`/`height` 不要碰**——那是滑块长度与位置，动它会算错
  滚动比例。
  滑块颜色在 `TerminalView.currentTheme()` 里接 `--c-scroll` / `--c-scroll-hover`：
  不设 `scrollbarSlider*` 时 xterm 用「前景色 20% 透明」兜底，浅色下几乎看不见、
  深色下偏白，与旁边面板的滚动条不是一组灰。
- **「在右侧栏同步渲染 claude 的 TUI」这件事不成立，别再试着做**（2026-12 调研，实测 2.1.337）：
  TUI 不是一种输出格式，它是 CLI 的**另一个前端**，与 `--print` 互斥。主会话跑的是
  `-p --input-format stream-json --output-format stream-json`（`agent/process.Args`），
  help 里那三个参数都标着 *only works with --print*；`--print` 下**没有 TUI 渲染器**，
  吐的是 NDJSON 行。所以「把主进程的输出喂给 TUI」没有输入源——真要同步只能让主会话改跑
  交互模式，那 stream-json 双向通道、`can_use_tool` 审批、插话队列、结构化工具卡片全部作废。
  在 PTY 里起一个 `claude --resume <同一 id>` 只能得到**启动那一刻的快照**：
  - 主进程之后再说一句，TUI 屏幕**一个字节都不更新**（实测 8 秒内新增 86 字节，全是 pty
    应答）；TUI 里说的话主进程也**看不见**（内存里没有）。两者是两个独立的上下文。
  - 但两边**写的是同一份 jsonl**：重启任何一方 `--resume`，模型会把两边的消息都读进来。
    实测让主进程记住「紫色大象」、TUI 里说「蓝色鲸鱼」，再重启主进程问「有几个暗号」，
    它答「两个……它们现在就在这个会话的上下文里」。**串味是不可逆的**（转录已经落盘），
    并发写本身不会撕坏行（0 坏行），所以这个坑不会有报错提示。
  - 只 `--resume` 不说话**不写盘**（147705 → 147705 字节），「打开看一眼」是安全的。
  - 另外三个会直接卡住人的点：① **workspace trust** 对话框（主会话走 `-p` 时跳过，TUI 不跳，
    ccweb 的会话目录基本都没勾过 `hasTrustDialogAccepted`）；② 每次启动弹
    **「Detected a custom API key」**，默认选中 *No (recommended)*，不答一句都跑不出来
    （根治要往用户 `.claude.json` 写 `customApiKeyResponses.approved`，与「不写用户配置」
    冲突）；③ 停靠宽度 380px ≈ 44 列，实测能跑但底部状态栏被截成
    `⏵⏵automodeon(shift+tabtocycle)·…`。`--ax-screen-reader` 能去掉边框装饰，但那是另一套观感。
  **需要 TUI 的场合走现成终端**（`HOME=$CCWEB_DATA_DIR/claude $CCWEB_DATA_DIR/claude/versions/<版本>/claude --resume <id>`，
  见 frontend/AGENTS.md 那条关于 session id 的说明）——零代码、用户自己关掉就没了。
  若以后要做成标签，范围应当是「复用 `internal/terminal` 的 PTY + 现有 WS 协议，只把
  shell 换成 claude」，**不是**新协议，也**不是**让主会话改跑交互模式；界面上必须写明
  「这里的对话会与主对话分叉，且会写进同一份转录」。
- **反过来的问题「用 TUI 渲染我们已经在渲染的同一份输出」也不成立，而且方向是退化的**
  （同日实测）：`stream-json` 才是数据源，TUI 只是它的另一个消费者。拿 TUI 去画同一份，
  等于把已结构化的 NDJSON 退化成 ANSI 字符流，信息只会变少。逐块对照过 TUI 屏幕，
  每一块在帧里都有对应字段（2.1.337 + 第三方提供商）：
  `global:deepseek-v4.1-flash · API Usage Billing` ← `system/init.model`；
  `● high · /effort` ← `init.effort`；`⏵⏵ auto mode on (shift+tab to cycle)` ←
  `init.permissionMode`；`⎿ 1 agent type available` / `⎿ 5 skills available` ←
  `init.agents` / `init.skills`；`(6s · ↓1 tokens)` ← `stream_event.usage` + 本地计时；
  `✻ Cooked for 6s · done 2:53 PM` ← `result.duration_ms`。至于 `✻ Zigzagging…` /
  `Cooked` 这类 spinner 动词是 CLI 本地随机的装饰，**不是数据**，照抄过来只是噪音。
  反向损失则一大堆：工具卡片、diff 红绿行、审批面板（`can_use_tool` 的编辑后运行）、
  图片灯箱、执行轨迹泳道、`@` 文件引用、点路径开右侧栏、复制单条回答、全文搜索——
  在 xterm 里全是不可点的字符，窄栏 44 列还要折行。
  **TUI 真正独占的只有两类，且都不是渲染问题**（在 `-p` 下实测 10 个斜杠命令）：
  - 交互式选择器（`/config` 的开关面板、`/theme` 预览）：它们是**写配置**的入口，
    不是输出；设置页已经有等价物。
  - `/login` 的 OAuth 流程：**这是真实缺口**，但当前部署走第三方提供商 + API key
    （`settings.json` 的 `auth: x-api-key` / `bearer`），不依赖 OAuth；只有要接官方订阅
    登录时才成问题，而那是「登录入口」需求。
  其余命令在 `-p` 下都能拿到正文，**不需要 TUI**：`/context`、`/config`、`/cost`、
  `/mcp`、`/agents` 直接回 markdown；`/status`、`/login`、`/theme`、`/help`、`/hooks`
  一律回 `/xxx isn't available in this environment.`（同样是可读的
  `result` 正文，不是静默失败）。`/doctor` 未探到（脚本超时），结论未经验证、不要引用。
  顺带一条旁证：`claude agents` 自己就提供 `--json`，
  CLI 的方向是往非交互给接口，不是反过来。
  **真痛点是「我们丢掉了什么」时，做法是原始帧查看器，不是 TUI**：`applyCLI` 的
  `default: return items` 会静默丢掉没接的 `system/*` 子类型（见根 AGENTS 自查那条）。
  在消息上加「看这条的原始 JSON」折叠项、或给右侧栏加个「事件流」标签，几十行、
  不碰渲染架构，才对应那个需求。
- **Git 支持工作区内的多个仓库与嵌套仓库**：`GET /api/git/repos` 分两遍扫（对齐
  dsh-better-sidebar 的 `repoRoots`）：先按深度 3 从**授权的工作区**往下找仓库（命中即停），
  再对每个仓库浅扫 3 层，把子模块 / 独立检出这类**仓库里的仓库**单独列出来（`nested`）。
  两遍各自记账目录预算，一棵大仓库吃不掉兄弟仓库的名额；都跳过隐藏目录与
  `node_modules`、不跟随软链。扫描根**不是会话目录**（`workspace.Store.Containing` 找
  最深的工作区）：会话常开在某个仓库的子目录里，只扫 cwd 会把旁边的兄弟仓库和 cwd 所在
  仓库内部的嵌套仓库全漏掉，界面上只剩「已经进入的那一个仓库」。cwd 所在仓库永远排第一
  并默认选中（`pickRepo` 按 cwd 归属选），它若在工作区外（只授权了仓库下面一层）不会
  被列出来，但响应里的 `cwd_repo` 会让前端**不**去乱选列表里的另一个仓库。
  前端把选中的仓库绝对路径直接当 `/api/git/*` 的 `cwd`（子目录本来就能过
  `authorizedCwd`，不必为它加新参数）；chip 文案由 `lib/workspace.repoLabels` 给，
  重名仓库（`a/service` 与 `b/service`）显示相对路径，嵌套仓库带 `└` 前缀。
- **历史页是「分页 + 提交图」，不是「最近 N 条」**（`lib/gitGraph.ts` 移植自
  dsh-better-sidebar 的 `changes/graph-layout.ts`，MIT）。五条约束，动之前先读：
  - **每页 60 条，游标是「已拿到的条数」而不是页号**：`has_more` 由后端 `-n count+1`
    多取一条判定（最后一条恰好排满一页时，按页号判断会永远挂一颗「加载更多」）。
    追加时按 `hash_full` 去重——翻页期间仓库里新落一笔提交，`skip` 会往前错一格，
    上一页的最后一条会再来一次。翻页游标封顶 10000 条，面板不是历史浏览器。
  - **布局必须在「整个已加载前缀」上重算**：`layoutGraph` 只往下扫一遍、不回头看，
    所以要求 `git log --topo-order`（**不是**默认日期序，rebase / 时区混乱时会连错），
    且前缀每一行都要逐字节稳定。**按「父提交已加载」裁掉悬空线段是错的**：下一页一合并，
    整张图重排，用户眼前已有的线会跳；悬空的父提交要一直占着泳道。
  - **颜色归属只有两条**：新开一条线的边穿**新线**的颜色；汇入一条已占用的线，那段边穿
    **正在结束的那条线**（本行节点）的颜色。反过来会在分叉处把一截线涂成主线的颜色。
    还有一条更隐蔽的：新开的线**不能落在本行节点刚让开的那条泳道上**——那条道看起来空了，
    但这一行还要在上面画它自己的出边与圆点。
  - **行高由内容决定，泳道图去适配它**（`HistoryRow`）：泳道的纵向坐标是「这一行的
    0 / 0.5 / 1」，所以**每行 SVG 的 height 必须等于这一行按钮最终渲染的 height**。
    行高不是常量——ref 胶囊一行放不下就折行（4 颗长标签在 300px 面板里占两行，
    实测 9 颗能折到 144px），钉死高度就会把它们裁掉。两件事靠同一个机制保证：
    ① 行按钮的高度由**内容**决定（`minHeight: 36` 只兜底下限）；
    ② SVG **绝对定位**（`absolute left-0 top-0`）、按 `ResizeObserver` 实测的行高画。
    **② 是关键**：SVG 若留在 flex 流里，它的 height 会反过来撑高行、实测值又变、
    又撑高……量出来永远对不上（表现为线接不上或越滚越高）。绝对定位把它从布局里摘出去，
    这个回环就断了。行高变了**不影响 `layoutGraph` 的前缀稳定性**：它只输出泳道与线段、
    不碰像素高度。列宽按最大 `laneCount` 算但封顶 10 条泳道，不然一个八爪鱼合并会把整列
    撑到面板一半宽。
  - **ref 胶囊一律主题色**，本地 / 远程 / 标签 / 当前分支**不再分档配色**（旧版灰阶四档
    在浅色下几乎看不出边界，还像四种不同语义）；当前那颗靠前面的对勾区分。
    样式与结构写在 `RefBadge` 一处，行内与悬停卡片共用。
  - **胶囊名字永远完整，压不短**（踩过两次，别再改回去）：
    ① 胶囊**不能与标题抢收缩**——两者都是默认 `flex-shrink:1` 时，标题一长就从两边
    按比例同时收，`master` 直接变成 `mas…`（用户截图报过）。现在胶囊 `shrink-0`，
    收缩全部交给标题那一侧（`flex-1` + `truncate`）。
    ② 多颗时不截断、不按比例收，而是**折行**（外层 `flex-wrap`，行高自己长）；
    若强行收，5 颗以上会平均压成 `v…`／`release…`，同样读不出是哪条分支。
    唯一的例外是**单个名字比整行还宽**（`origin/…-2026` 这种几十字符的分支）：
    `max-w-full` 把它收到行宽、内部 `truncate` 兜底，否则整行横向溢出、把滚动条挤出来
    ——那种名字的完整写法在悬停卡片里（卡片里那颗用 `RefBadge` 的 `wide` 档，
    宽度上限放到 `100vw` 而不是行宽）。**不要再用 `+N` 折叠**：它的前提是「颗数封顶」，
    与「一颗都不许省」直接冲突。
  - **历史行的悬停提示是一张侧边预览卡，不是原生 `title`**：`title` 弹在鼠标正下方、
    盖住下面几条提交，也装不下完整分支名与完整 hash。卡片走
    `lib/previewPlacement.placePreview`（纯函数、有单测）：**优先放锚点右侧，右侧放不下
    翻到左侧**，两侧都放不下就按视口收窄宽度（宁可窄，也不能整张卡跑到视口外＝悬停了
    什么都没弹）；面板宽度变化时重新定位，**列表一滚就直接收卡片**（不跟随滚动：卡片
    停在别的行上比没有卡片更让人困惑，与左侧栏概览同一口径）。**行上不挂 `title`**，
    `aria-label` 保留（`${hash} ${subject}`）——读屏和找不到卡片的场景仍有兜底。
    与左侧栏的 `layout/HoverPreview` **不是同一个外壳**：那个从 `aside` 右沿算起、永远
    往对话区弹；右侧栏自己的预览要往面板里面翻，方向相反。
  - **泳道配色的类名必须是字面量数组**（`LANE_STROKE` / `LANE_FILL` 两个常量）：Tailwind
    只扫源码里的完整 token，`stroke-lane-${n}` 拼出来的一个都不会生成，界面上就是一张灰线。
    颜色令牌在 `styles.css` 的 `--c-lane-0..4`（浅深各一套，不靠透明度叠）。
  - **续页有两个入口**：底部哨兵 `IntersectionObserver` 自动追加 + 一颗「加载更多」按钮
    （jsdom / 老 WebView 没有观察者，按钮是唯一入口）。观察者的依赖里**必须带
    `entries.length`**：一页还没把屏幕填满时哨兵一直在视口里，不重挂就再也不会触发。
- **「查看分支」只换视图，不是切分支**：`GET /api/git/log?branch=<完整 refname>` 的
  `branch` 是 `refs/heads/*` / `refs/remotes/*`，由 `gitctl.knownBranchRef` 对着
  `for-each-ref` 的结果做白名单核对（形状 + 存在都要；前缀白名单同时挡住「以 `-` 开头
  被当成选项」）。底栏那颗「切换分支」胶囊仍然只认 `BranchList.Names`（**本地分支**）：
  把 `origin/xxx` 摆进 checkout 下拉等于给「切到分离 HEAD」开一个入口。
  `%D` 拆 ref 胶囊时远程/本地要按分支清单判，**不能按有没有斜杠猜**（本地分支也能叫 `a/b`）。
- **文件面板的「显示隐藏文件」是全部隐藏项、不排除 `.git`**：那个开关的字面意思就是
  「把点开头的都露出来」，仓库在自己工作区里却看不见只会让人以为面板读错了目录。
  浏览本身是惰性的（每层只列直接子项 + 单层 2000 条上限），不会一次翻出整个对象库；
  `/api/fs/tree` 的 `hidden=false` 仍然一条都不给。`@` 补全（`fsapi.Complete`）与
  目录下载的 `.git` 跳过是两条**独立**的规则，不随这个开关变：补全要按相关性排序、
  zip 打包对象库纯属浪费。
- **文件面板行菜单有「引用到对话」和「下载」**：右键文件/目录行等同点该行的「⋯」
  （`onContextMenu` → 同一个 `rowMenu` / 同一份 `entryMenuItems`，锚在整行上并拦掉原生菜单；
  别做成第二套菜单）。引用只把**绝对路径**交给
  `useAppStore.requestMention`（带单调递增 `seq`，Composer 消费一次后清空），由 Composer 用
  `lib/mention.mentionPath` 折算成 `@相对路径` 插进光标处（cwd 之外保留绝对写法）——格式化
  逻辑不要放到侧栏里；引用完要通知宿主 `onQuoted`（`RightSidebar.closeOnJump`），
  移动端抽屉 / 桌面全屏下收起面板，桌面停靠态不动。下载走 `GET /api/fs/download`：**必须 `Content-Disposition: attachment`**，
  与 `/api/fs/raw` 的 inline 白名单是两条路（下载不设类型白名单、不整份读进内存；目录用
  `fsapi.PlanArchive` + `WriteTo` 打包，不跟随软链、跳过 `.git`、20000 条目 / 2GiB 预算）。
- **下载不能做顶层导航**（踩过）：直接点一个指向下载地址的 `<a>`，在飞牛 App 的 WebView /
  宿主 iframe 里会被当成一次页面跳转——应用页面被换掉，**WS 随之断开再重连**（表现是
  「下载时闪一下断线」）。现在**所有文件下载都走隐藏 iframe**（飞牛 App 内 `isFnosApp()`
  分流直接 iframe，导航只发生在子框架里、**能被 APP 接成「下载到本地」**；普通浏览器先
  `HEAD` 校验能否下载，再交隐藏 iframe），浏览器拿到响应头即开始原生下载，不等整份
  传输完成、也不把文件读进页面内存。文件名由后端的 `Content-Disposition` 给。会话日志
  导出（`downloadFile`）仍保留 `fetch → blob → <a download>`。不要改回「顶层锚点直链下载」，
  也不要把 App 里那条 iframe 改回 blob。
- **目录打包是异步任务**：`POST /api/fs/download/job` 创建扫描任务 → 轮询
  `GET /api/fs/download/job?id=` 看扫描 / 压缩进度（前端 toast 显示）→ 扫描完成后再用隐藏
  iframe 拉 `GET /api/fs/download/archive?id=`。扫描阶段在写任何字节前核预算，超预算直接
  进入 `error`（`code: too_large`）并弹 toast，不会产生坏 zip；压缩进度靠轮询继续汇报。
  `POST` / `status` 走正常鉴权头，`archive` 给 iframe 用所以 token 放 query。
- **Office 文档能就地预览，但走的是另一条字节通道**：`previewKind` 把
  docx/docm/xlsx/xlsm/pptx/pptm 分成三类，`FilePreview` 交给
  `components/right/preview/OfficePane`，它用 `GET /api/fs/blob` 取原始字节再渲染。
  **不要让这条接口变成通用读文件口**：后端白名单只认这六个扩展名、上限 32MB
  （字节会整份进浏览器内存），响应固定 `application/octet-stream` + nosniff（浏览器
  永远不会把它当页面执行）；也不用 `/api/fs/raw` 那条 inline 通道——它的 CSP/白名单
  是给图片与 PDF 的。老格式（.doc/.xls/.ppt）是 OLE 复合文档，没有可信的前端解析器，
  继续走「二进制占位 + 下载」，**不要拿 .docx 的解析器去硬解**。
  `FilesPanel` **先判类型再判 `file.binary`**：Office 文件的 binary 一定是 true，
  顺序反了会渲染成「不支持文本预览」。
  **解压要另算预算**：32MB 的请求上限管不到解压后的体积（zip 能到 1000:1，一个
  32MB 的 xlsx 可以解出几十 GB XML）。`lib/ooxml.unzipParts` 在解压前按条目的
  `originalSize` 计价，单条 >48MB 或总量 >128MB 抛 `OoxmlTooLargeError`，界面给
  「解压后体积过大，请下载」而不是白屏/OOM；pptx 的 `ppt/media/*` 只解压位图
  （`isPptxPreviewPart`），视频/音频/EMF 在解压前就挡掉。
  `OfficePane` 用**面板传下来的 `cwd`**（不是 store 的全局当前工作区）取字节：
  切工作区的一瞬间两者可能不一致，预览会去读另一个目录里的同名相对路径。
- **三个解析器各自是一个懒加载 chunk**（`components/right/preview/` 的
  `DocxPreview` / `XlsxPreview` / `PptxPreview`）：docx-preview（含 jszip）约 50KB gz，
  首屏不该为多数会话根本不会打开的文档买单。`OfficePane` 自身很轻，静态 import 没问题。
  - **docx 用 docx-preview**：排版还原值得这份体积，它只解析 + 建 DOM，不执行宏、
    不取外部关系。注入的 wrapper 灰底与页边距在 `styles.css` 的 `.docx-preview-host`
    规则里抹平（`section.docx` 要吃满容器宽度，否则 flex 子项按 max-content 撑开、
    右侧正文被裁）。
  - **xlsx / pptx 自己解**（`lib/xlsx.ts`、`lib/pptx.ts` + `lib/ooxml.ts` 的 zip/XML
    公共件，zip 用 fflate）。不引 SheetJS：npm 上停在 0.18.5（0.19.3 才修的原型污染
    漏洞）、7.5MB，而我们要的只是「把值读出来」；不引 pptx-preview：它是闭源混淆包。
    边界写死：xlsx 200 行 × 50 列、pptx 100 页、单元格 300 字符，超了显示提示让用户下载。
    **pptx 按每页自己的坐标画**（形状/文字/图片/表格 + 母版装饰），不再是「抽一段文字流」。
    实测三份真实演示文稿里 slide 自己的 XML 中 178 个形状只有 1 个缺 `a:xfrm`，所以这条
    路不需要版式继承链也成立；反过来，开源库 pptx-viewer 的 rels 用子串匹配
    （`"…slideMaster".includes("…slide")` 为真），版式/母版实测全部解析成 0 份——这是
    「自己写」而不是「引一个库再打补丁」的直接理由。细节与不能改回去的口径（`cqw` 容器、
    纵向乘纵横比、段落不是 flex、文本框不裁剪、主题亮度修饰）见 frontend/AGENTS.md 33.3。
    仍不还原：阴影、动画、渐变以外的填充效果、图表、SmartArt、艺术字。
  - **公式没有缓存值就显示公式本身**（`=B2-C2`）：openpyxl 与未重算的文件只有 `<f>`
    没有 `<v>`，显示空格子会让人以为原来就没内容。
  - 解析失败一律显示原因（不吞成空白），用户还能用行菜单下载。
- **桌面全屏与分栏**（对齐 DSH 的 panel chrome）：全屏让侧栏 `fixed inset-0 w-full`
  盖住对话区（对话区只 hidden 不卸载），再点一次恢复停靠宽度；偏好存
  `ccweb-right-fullscreen`（每台设备各看各的）。分栏把面板分成左右两栏，两栏各自
  一排标签、各自一个开始页，中间一条分隔线可拖动（键盘 ←/→ 微调，比例夹在
  25%–75%）与浮出的一排切分线在**同一层**里按 `--split` 定位，改的只是元素的位置，
  **组件本身不搬家**——这样把标签在栏之间移动、或者关掉右栏把它的标签并回左栏，
  都不会重挂终端（重挂会断开 WS 并触发重连，滚动缓冲与画面都会闪一下）。
  - **分栏需要宽度**：两栏各 280px（`SPLIT_MIN_WIDTH`）。面板比这窄时点「分栏」先把
    面板撑到 560；视口也放不下（`clampWidth` 收不出来）时按钮直接不出现。停靠宽度
    被拖到 560 以下、或窗口缩到不再停靠，两栏自动并回一栏（不会留下一条看不见的
    B 栏让标签与激活项对不上）。
  - 文件 / Git / 子代理标签是**每栏各一份**（id 带 `-a`/`-b` 后缀）：两栏可以同时打开
    文件 + Git，也可以各开一份文件（左浏览、右预览）。**不把另一栏的标签搬过来**——
    搬走会让那一栏突然空掉，用户看到的就是「分栏后还是只能同时看一个面板」。
    并栏时 B 栏的同类副本丢掉（一栏只留一份），其余改回 `-a`；终端 id 不变、只改归属，
    元素不搬家，终端不会被断开重连。
  - **Git 面板的状态按实例隔离**（`useGitRepo`）：仓库选择、状态、分支、历史都在
    面板自己手里，两栏可以各看一个仓库、互不跟随；`useSidebarStore` 只留
    「工作区里扫到哪些仓库」这份共享只读列表（`repos` / `cwdRepo`）。早先这些放在
    共享 store 里，两栏永远同步显示同一个仓库。
  - 每个可见面板各自 `acquireGitWatch(repo || cwd)`：订阅是一个**集合**（按 cwd 引用
    计数），两栏看两个仓库时后端同时盯两个，退掉一个不影响另一个（`git.unwatch`
    带 cwd 只退那一个，不带才是全局清理）。
  - 全屏与「收起侧栏」放在最右那一栏标签条的末尾（整块面板的操作），分栏按钮在
    左栏；关掉右栏用「并回左栏」图标，不再用第二个 ×。
  - 标签条的横向溢出靠浏览器原生的触控板横滑 / `Shift+滚轮`，**不劫持纵向滚轮**：
    那一排只是侧栏里的窄条，读者真正要滚的是下面的面板内容。但**激活项变化时自己
    做一次最小距离的横向滚动**（`revealTabInStrip`）：滚动条藏起来了，新标签又接在
    最右，不滚的话选中项露不全、看着像「点了没反应」。反过来也不行——不要按滚轮
    或按重渲染无脑拽，那会把用户手动翻到的位置抢走。
- **文件页顶部是完整路径 + 搜索**：路径用 `.path-start-ellipsis`（RTL 容器 + 内层
  LTR span，宽度不够时省略号落在**开头**，保留最后几级目录）；搜索走
  `GET /api/fs/search`（`fsapi.Search`）：
  - 有界遍历（8000 条目预算、2000 条匹配上限），只做大小写不敏感的**子串**匹配
    （名字完全命中 > 前缀 > 名字包含 > 路径包含），不做子序列模糊——那是 `@` 补全的
    口径，放进显式搜索只会把无关文件摊在结果里。
  - 永远跳过 `.git`、依赖/构建目录与符号链接；点开头的条目跟随文件树的「显示隐藏
    文件」开关（同一个 `hidden` 参数）。
  - 前端 300ms 防抖 + `AbortController` 取消上一次请求；结果行显示相对目录与文件体积，
    点文件进预览、点目录清空查询并把它的祖先逐层展开、滚到那一行（`TreeNode.reveal`）。
  **这一条页头只在文件树上存在**：进了预览就整条不渲染（`{!selected && …}`），预览自己
  有一条标题栏（文件名 / 目录 / 体积 / 源码↔渲染 / 自动换行 / 返回）。两条叠在一起时，
  上面那条说的是工作区、它的搜索/隐藏项/刷新此刻全作用在已被盖住的树上，点了没有任何
  可见反应。源码预览默认折行，顶栏那颗开关可关（`lib/previewWrap.ts`，模块级状态——
  换文件会重挂，组件 state 会让它弹回默认；与 Git diff 那颗共用 `common/WrapToggle`）。
- **Git 只拉不推**：`POST /api/git/pull` 只做 `pull --ff-only`（`gitctl.Push` 已删除）。
  推送是对外动作，不该由侧栏一个图标顺手完成；需要时用户自己开终端 `git push`。
  拉取**没有二次确认**：它就是那颗拉取图标（`IconGitPull`：向下箭头落进托盘）的本意，
  成功安静刷新（状态 / 分支 / 历史一起刷），失败由面板顶部的错误条给原因。别把确认框
  加回来。那颗图标**别换回 `IconSync` 那种循环箭头**——它右边就是刷新（圆弧箭头），
  两颗并排时 14px 下分不出谁是谁。
- **`behind` 不 fetch 就永远是 0**：底栏那颗 `↑N ↓M` 读的是 `git status --porcelain=v2
  --branch` 的 `branch.ab`，而它比的是 HEAD 与**本地保存的** `refs/remotes/<remote>/<branch>`
  ——那个引用只在 `fetch` / `pull` 时更新。所以只渲染数字是不够的：别人往远端推了东西，
  不 fetch 的话界面一直显示「与远端齐平」。现在的口径是：
  - **右上角刷新按钮 = `fetchAndRefresh`**（`POST /api/git/fetch` → 再读状态，顺序不能反：
    先读状态读到的是 fetch 之前的旧值）。`gitctl.Fetch` 只跑 `git fetch --no-tags`，
    **不加 `--prune`**——prune 会删远端已不存在的追踪分支，那是写操作，而这里只是
    「问一句远端有什么新东西」。fetch 失败时**仍然重读一次本地状态**（本地那份是真数据），
    失败原因走 `actionError`（可关的动作错误），不占 `gitError`。
  - **fetch 之后那次状态必须 `refreshGit(true)`（force）**。`refreshGit` 有一层
    「同键复用在途请求」的去重，而 fetch 之前发出的 status 与 fetch 之后的 epoch 相同：
    直接复用的话读到的是旧上游引用（behind 还是 0），而且旧请求后回来还会把新值盖回去。
    所以 `refreshGit` 多一颗 `statusSeq`，每次真的发请求就递增，回来对不上就丢
    （只有 epoch 挡不住——同一仓库上两代 status 的 epoch 是一样的）。
    回归路径：`GitPanel.test.tsx` 的「fetch 之前发出的旧状态请求晚回来时不覆盖新值」
    （去掉 `statusSeq` 守卫后这条会红）。
  - **fetch 只允许由用户主动触发**。`gitctl.WatchSet` 的 3 秒轮询与「切回面板」的自动
    刷新（`GitPanel` 的 `active` effect）都只读本地，**绝不能接上 fetch**——否则 NAS 会
    一直对远端发请求。同理，没有上游 / 分离 HEAD 时刷新退回纯本地，不发 fetch
    （那种仓库上 fetch 只会弹一条没用的红条）。
  - 显示口径：**有上游才显示这两个数**（没有上游时 ahead/behind 恒为 0，摆一个 `↑0 ↓0`
    会让人以为「与远端齐平」，而真相是「根本没有远端可比」）；**为 0 的一侧照样显示**
    （`↓0` 有信息量：它说明 fetch 过了、确实没落后）。这一条与「增删行数为 0 的一侧
    不显示」不冲突，那是同一侧的两种状态。
  - 回归路径：`gitctl.TestFetchUpdatesBehind`（本地 bare 仓库当远端，钉住「fetch 前 0、
    fetch 后 2、且工作区不多出文件」）、`GitPanel.test.tsx` 的「与上游的差距」一组
    （含「点刷新先 fetch 再重读状态」的顺序断言）。
- **Git 状态靠推送，不靠前端轮询**：面板可见时前端在系统通道（`/ws`，不带 id）上发
  `git.watch {cwd}`，后端用 `gitctl.WatchSet` 每 3 秒顺序读一次每个被盯仓库的完整快照
  （`ReadStatus` 的输出，含两侧 numstat），变了就推 `git.changed {cwd}`；面板切走 /
  连接断开即取消订阅（带 cwd 的 `git.unwatch` / defer 里的 `clearWatches`，不取消的话
  NAS 上会一直空跑 git）。**不要退回前端 setInterval 轮询**：那是「拉取成功后历史不刷新、
  源码变了面板半天不动」的来源。
  `cwd` 与 `/api/git/*` 走同一条 `authorizedCwd` 围栏；订阅是**按连接**的，但一条连接
  可以同时盯多个仓库（分栏后两栏各一个 Git 面板），所以 `wsClient` 存的是仓库集合、
  只跑一个监督协程——每个仓库一个协程会并发跑多条 git status、退订时也容易互相干扰。
  **快照键 = 完整 `Snapshot`（含 `Head`）**：同一文件改成「行数相同」的另一段内容不会
  推送，这是既定取舍（要抓内容变化得付出整树 diff 的代价）。
  **但 `Head`（`branch.oid`）必须在里面**：一次 commit 之后工作区干净、`status` 的输出
  一个字节都不变（文件已经进 HEAD），键不变 → 不推送 → 历史页永远停在旧的一页上。
  用户报的就是「模型提交了修改，等了一会儿历史页没刷新」。回归用例
  `gitctl.TestWatchSetPushesOnCommit`（用 `--allow-empty` 提交，只动 HEAD 不动 status，
  去掉 `Snapshot.Head` 后这条会红）。
  **`Head` 只用于快照键，不进界面**：面板要的是分支名；`branch.oid` 原来被
  `parseHeader` 整个丢掉了（只判了 `(initial)`），现在记进 `Snapshot.Head`
  （`json:"head,omitempty"`，前端类型不声明它）。
  **看得见才订阅**：页面在后台（`document.hidden`，手机锁屏 / 切走 App）不订阅，切回前台
  补订阅并补刷一次；功能区整页视图盖住右侧栏时（`App` 的 `view`，侧栏只是 `display:none`）
  也按不可见处理（`RightSidebar` 的 `visible` → `GitPanel.active`）。否则没人看的屏幕上
  NAS 会一直每 3 秒跑一次 git。
- **Git 状态用 `--porcelain=v2 -z`**，并用 `--untracked-files=all` 列出未跟踪文件
  （`normal` 只给目录，点开无法 diff）。解析按 NUL 字段走，不能按空格 split，
  否则带空格的路径会被截断。
- **git 的报错不能原样摆进面板**：那段 stderr 是给在终端里跑它的人看的——英文、带完整
  路径、常有一句「去执行某条命令」。读中文界面的人要先翻译一遍，而 `dubious ownership`
  （飞牛上应用以独立用户跑、工作区目录属于飞牛用户，**必然触发**）恰好是可操作的，关键
  那句却埋在中间。分层是：**`gitctl.ClassifyError` 认种类**（dubious / not_repo /
  index_lock，认不出返回 nil）→ `writeGitError` 把 `issue` 与原文一起回 → 前端
  `lib/gitIssue.ts` 给一句人话 + 可复制的命令（dubious 的 `safe.directory`）→
  `GitErrorBar` 把原文收进「原始输出」折叠里。
  - **认不出时照旧显示原文**，不要糊成一句「操作失败」——`fatal: …` 至少可搜索，
    通用文案等于把真正的原因吞掉。原文也**永远**随响应发回去，分类不能替代它。
  - **`dubious` 的路径摘不出时用 `*` 通配**（git 的 `safe.directory` 支持它）：
    指错一个目录比放宽范围更糟。命令里的路径**要过 shell 引号**（带空格的路径不引
    的话，用户复制去执行会被拆成两段，而报错完全指不到这里）。
  - **「不是仓库」不往上抛成面板错误**（`useGitRepo.loadLog`）：正文已经整块写着
    「不是 Git 仓库」，再顶一条 `fatal: not a git repository …` 是同一件事说两遍，
    第二遍还是英文原文（用户截图里就是这条）。空态负责这句话，红条只管其余失败。
