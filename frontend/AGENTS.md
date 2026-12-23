# frontend/AGENTS.md — 前端规范

技术栈：**React 19 + TypeScript 7 + Vite 8 + Tailwind CSS v4 + zustand + Vitest 5（jsdom 31）**。
不引 UI 组件库（消息外壳、气泡、折叠、Markdown 都是自研），保持包体小、便于内嵌。

构建链要求 Node ≥ 22（Vite 8 的门槛）。升级依赖时按「`npx tsc --noEmit` → `npx vitest run` →
`make dev`」三步验；Vite 8 换成了 rolldown，若 `vite.config.ts` 报插件类型不兼容，先确认
vitest 没有再嵌一份旧 vite（`npm ls vite` 应该只有一个版本）。

## 1. 目录职责

```
src/
  main.tsx             挂载入口
  App.tsx              壳层：加载 / 令牌门 / 侧边栏 / 内容区
  transport/types.ts   与后端、claude 的线上协议类型（唯一真源）
  transport/client.ts  WebSocket 客户端（只管收发，不含业务）
  transport/terminal.ts 内置终端 WebSocket 客户端（二进制输出 + JSON 控制帧）
  lib/model.ts         渲染模型（Item 联合类型）
  lib/normalize/       CLI 原始消息 → Item（纯函数，最重要的可测单元；按帧类型分文件，
                       对外只有 index.ts 一个入口）
  lib/transcriptRows.ts 转录行的判定（是否提问 / 插话 / 注入行），normalize 与 usage 共用
  lib/transcript.ts    转录 → 消息流（itemsFromTranscript）：逐行归一 + 轮用量回填
                       + 子代理结算 + 截断提示（打开/重连/补读三条路径共用）
                       + prependOlderPage（分页「加载更早」：接旧页并重排 seq）
  lib/diff.ts          Edit 卡片的 diff 构造
  lib/runtime.ts       baseurl / token / fetch 封装
  lib/i18n.tsx         极简双语（useT(中文, English)）
  lib/theme.ts         主题/字号/语言的 DOM 应用与缓存
  lib/providerForm.ts  提供商/模型元数据表单转换
  lib/providerCatalog.ts 预置第三方提供商目录（对齐 DSH 的 pi-ai catalog）
  lib/attachments.ts   附件类型/读取。**选择器不设 `accept`**（无扩展名的文本文件
                       在 `accept` 里没有可写的匹配项，加了就选不到），类型判定先按
                       名字/MIME、认不出再按文件头嗅探（`sniffAttachmentType`）；
                       **不再拒收任何类型、不设大小上限**（对齐 dsh），字节走流式
                       上传通道（`POST /api/attachments/upload`），发送只带内容地址
  lib/platform.ts      平台判定（纯函数，UA 可注入）与 file input 的两件套：
                       `acceptForPlatform`（Android 只给 MIME，桌面/iOS 给扩展名 + MIME；
                       **只剩技能导入在用**，附件选择器已不设 accept）、
                       `HIDDEN_FILE_INPUT`（视觉隐藏的类名——**所有** file input 都用它，
                       不能用 `hidden`，否则移动端点不动）
  lib/imageRef.ts      转录图片的地址解析：内联 base64 与「外置内容地址」统一成 src
                       （回放时后端把图片外置，见 backend history/images.go）
  lib/draftAttachments.ts 草稿附件**清单**（按对话存 localStorage；字节在服务端，
                        与 drafts.ts 同一个键，别让两边规则漂移）
  lib/draftAttachmentStore.ts 附件字节的存取（/api/attachments；失败一律静默降级）。
                        **带进度时走 XHR**（fetch 没有上传进度事件），不带进度仍走
                        apiFetch——两条路的鉴权与错误语义必须一致
  lib/queue.ts         待发送（插话）队列：入队/删除/编辑/队首、何时能自动发
  lib/busyEnter.ts     「繁忙时的发送行为」偏好：Enter／发送按钮与 Ctrl/⌘+Enter 各用一档（只存本机）
  lib/linkOpen.ts      「对话里的链接怎么打开」偏好：右侧栏浏览器标签（默认）／浏览器新标签页
                       （只存本机；`ChatPane` 在点击那一刻读，改完立刻生效）
  lib/shortcuts.ts     应用级快捷键（固定键位）：键位表、物理键解析、浮层/终端/输入法判定（纯函数 + 单测）
  lib/autofill.ts      全局禁用浏览器/密码管理器自动填充（App 挂载时补属性）
  lib/clipboard.ts     复制文本（Clipboard API → execCommand 回退）
  lib/touchTap.ts      触屏「抬手即生效」（不等兼容 click）：move/cancel 判划动、pointer 与 touch
                       两路、挡掉穿透到下一格的那次 click。见 ../../../docs/pitfalls 的触屏条目
  lib/password.ts      访问密码复杂度判定（与后端 authz.ValidatePassword 同一规则）
  lib/access.ts        端口访问的端口范围校验（1025–65535，与后端 settings 一致）
  lib/download.ts      带鉴权的文件下载：普通浏览器先 HEAD 校验再走隐藏 iframe（收到响应头即
                      开始原生下载，不等传输完成、不整份进内存）；**飞牛 App 里直接走隐藏
                       iframe**（blob 不会被 APP 接成「下载到本地」，判定 `lib/fnos.isFnosApp`）。
                       目录走 `downloadDirectoryArchive`：创建打包任务 → 轮询扫描/压缩进度
                       （toast 汇报、超预算报错）→ iframe 拉 `archive` 流。
                       `downloadUrlFor(path, cwd)` 算一份文件的下载地址（工作区内 →
                       /api/fs/download 带 cwd + 相对路径；工作区外 → /api/fs/host-download）
  lib/newChat.ts       「新对话」判定（按对话元数据，不是 items 是否为空）
  lib/drafts.ts        输入框草稿（按对话存 localStorage，重进前端不丢；正文 + 引用块两格）
  lib/askQuestion.ts   模型提问（AskUserQuestion）：解析 questions、推荐标记、提交自检、答案编码，
                        以及从 tool_result（人话或 JSON）读回答案并折成逐题问答（纯函数）
  lib/askDrafts.ts     模型提问的作答草稿（按 request_id 存 localStorage，切对话/重载不丢）
  lib/permissionModes.ts 权限档位：两套集合（跟沙箱开关走）+ 自动审查开关、危险/确认标记、折算与回落（唯一入口）
  lib/bashPrefix.ts    免审批命令前缀的清洗与校验（镜像后端 NormalizeBashPrefixes，为让错误当场可见；两侧同步改）
  lib/sessionExport.ts 会话导出 Markdown（右上角「更多」菜单）
  lib/sidebarView.ts   左侧栏视图偏好：分组/排序/归档筛选 + 手动顺序（纯函数 + localStorage）
  lib/workspaceExpand.ts 工作区展开/收起状态（模块级快照 + localStorage，两个侧栏实例共用）
  lib/fnosAuth.ts      飞牛路由授权：回调页路径判定、state、回包解析（纯函数）
  lib/fnosRouteAuth.ts 路由授权在发起方这一侧的等待（按 state 收 postMessage、盯窗口关闭、
                       超时），见 docs/pitfalls/workspace-fnos.md 规则 20
  lib/dirs.ts          已授权目录页的受保护路径判定（等于/祖先/子路径，镜像后端）
  lib/ooxml.ts         OOXML 公共件：fflate 解 zip、部位路径归一、rels 解析、按本地名找元素
  lib/xlsx.ts          只读 Excel：共享字符串 / 日期格式 / 内联字符串 → 二维表（自写解析）
  lib/pptx.ts          只读 PPT：按页坐标画形状/文字/图片/表格（自写解析，含母版与版式装饰）
  lib/dragImage.ts     手动排序的拖影：自己造一块与行同宽的替身交给 setDragImage
  lib/subagents.ts     从消息流收集子代理（页头计数 / 审批归属，纯函数）
  lib/turns.ts         「轮」的切分与视口所在轮（对话区刻度跳转，纯函数）
  lib/turnChanges.ts   本轮文件改动汇总：文件工具调用 → 改动卡数据（逐文件增删、去重、新建判定，纯函数）
  lib/gitTurnChanges.ts 改动卡的 git 侧合并：后端「相对轮初基线的净改动」+ 仓库外的工具改动
                       （git 可用时仓库内以 git 为准、过滤重复，不可用时退回工具推导）
  lib/useGitTurnChanges.ts 上面那份的 React 接线：轮末按会话 id + 轮头 id 问一次、
                       同一轮去重、晚到的响应丢弃（见坑库 conversation-flow 规则 42）
  lib/turnDiff.ts      轮末改动卡的逐文件对比类型与校验（text hunk / binary / oversized /
                       unavailable；与 DSH 的 WorkspaceFileDiff 同构）
  lib/useTurnReview.ts 右侧栏「本轮改动」面板的数据 hook：本轮摘要 + 选中文件的轮初 ↔
                       轮末对比（同 useGitTurnChanges 的去重 / 丢弃迟到响应）
  lib/turnChangesPresence.ts 改动卡的「还在不在」过滤：轮末 stat 已删除文件并从汇总里剔掉
                       （只认 404；工作区内 /api/fs/stat、工作区外 /api/fs/host-stat，纯函数）
  lib/useTurnChangesPresent.ts 上面那份的 React 接线：只在轮结束时问、按文件清单签名去重、
                       晚到的响应丢弃（见坑库 conversation-flow 规则 42）
  lib/deliveries.ts    本轮交付文件汇总：模型声明的 present_files → 交付卡数据（去重，纯函数）
  lib/bashOutput.ts    Bash 卡输出面板的判据：有没有字节输出 / 行数（看 tool_use_result 字段，
                       不看 CLI 的文案；黑名单判据，见坑库 conversation-flow 规则 43）
  lib/trace.ts         执行轨迹：Item → 逐轮时间线（泳道/段/子代理/事件，纯函数）
  lib/usage.ts         用量消费与格式化：host 投影的上下文/缓存/tok/s + 结果帧本轮消耗
  lib/workspace.ts     文件路径/porcelain 分组/unified diff 解析（纯函数）
  lib/previewPlacement.ts 悬停预览卡的落点：优先右侧、放不下翻到左侧、纵向夹在视口内（纯函数）
  lib/terminalTouch.ts 内置终端的触摸滚动：单指纵向拖动 → scrollLines（备用屏发方向键）；
                       补的是 xterm 6 的回归，见 ../../../docs/pitfalls/sidebar-terminal.md
  lib/terminalKeypad.ts 触屏辅助键栏的键码与修饰键折算：方向键/Shift 上档序列、一次性
                       Ctrl·Alt 的字节折算（纯函数）
  lib/terminalIme.ts   中文输入：xterm 把组合提交丢成空串时补发候选字（判重按窗口内拼接），
                       组合期间让 xterm 忽略物理键盘（第三方键盘会把「、」打成 `\`）
  lib/touchLayout.ts   「这是不是触屏」：窄视口 / coarse 指针 / 触屏平台 UA+maxTouchPoints
                       三选一（**不按宽度断点摆辅助键栏**，iPad 会被判成桌面）
  lib/markdownMedia.ts 正文媒体地址解析：`![](路径)` 归一化成工作区相对路径（纯函数）
  lib/fileRef.ts       正文文件引用识别：行内代码只认本轮产出/交付且非代码的文件（精确路径 /
                       唯一 basename），显式相对链接另走 parseFileRef；再经 `/api/fs/stat`
                       确认是普通文件（对齐 DSH，纯函数 + stat 缓存）
  components/common/LinkIcon.tsx 外链平台图标：按域名映射 GitHub/YouTube/Bilibili/微信/飞书等，
                       未知域名回落地球图标（纯函数 linkPlatform + 自绘 SVG，不请求 favicon）
  lib/browserUrl.ts   右侧栏「浏览器」标签的地址归一化：只放行 http(s)、没写协议时
                      域名补 https / IP 与本机补 http、拒绝本应用同源地址（canFrameUrl）、
                      标签标题取主机名（纯函数；对话里的链接与 iframe src 都过它）
  lib/browserTools.ts 内置浏览器十个工具（`mcp__ccweb-browser__*`）的入参解析：短名与
                      工具清单（**与后端 browser_schema.go 一一对应**）、这一步的「目标」
                      （http(s) 链接 / 绝对文件路径 / 相对路径 / ref·selector 文字）、要填要执行的
                      原文、`key=value` 收尾参数、认不出的字段折成「其它参数」（纯函数）
  lib/toolArgs.ts     本项目几组 MCP 共用的入参手段：扁平字段、`false`/`0` 算没传、
                      `key=value` 调参行、`file://` 折路径、schema 之外的字段折 JSON（纯函数）
  lib/webTools.ts     联网搜索 / 网页抓取的结果解析：把后端拼的那段文本拆成「引擎 / 降级原因 /
                      逐条结果（标题·链接·站点·日期·摘要）」与「来源 / 标题 / 地址 / 正文」。
                      **认不出就 `parsed: false` 退回原文**——CLI 不转发 MCP 的结构化载荷
                      （实测 1430 条里 0 条带 structuredContent），只能解析固定文案
  lib/officeTools.ts  Office 五个 + 自动化任务三个的结果/入参解析：产物路径与类型、渲染张数、
                      env 结论、规则的句子、`schedule_list` 的 `｜` 分段清单（纯函数，同样认不出就退回原文）
  lib/highlight.ts     语法高亮（shiki + CSS 变量调色板、语言别名、懒加载语法、预算，纯函数优先）
  lib/conversations.ts 对话归属/最近对话排序（纯函数）
  lib/retention.ts     转录保留期倒计时：按**文件 mtime** + `cleanupPeriodDays` 算「还剩
                       几天过期」、15 天内过期统计、历史页三种排序（纯函数 + 单测）。
                       **判据只能是 `file_mod_time`**：claude 的 sweep 按文件 mtime 删，
                       `created_at` / `last_message_at` / `last_active` 都不是那个时刻
  lib/liveReconcile.ts 「本机以为在跑、后端其实没了」的收口判据：陈旧 running 状态
                     （`reconcileLiveStates`）与「当前这条在别处被归档/删除」
                     （`activeConversationFate`），纯函数 + 单测
  lib/sessionBuckets.ts 按会话 id 分桶的状态操作：moveKey（/clear 换 id）/ dropKey /
                       purgeSessionBuckets（删对话时清 14 个桶）。清单是「类型即清单」，
                       加新的 per-session 状态时类型检查会逼你登记
  lib/labels.ts        界面词汇表 / claude 指令中文说明与行首短名（conversationTitle 等）
  lib/titles.ts        侧栏的消息流投影（items → 每会话一行签名，避免订阅整份 items）
  lib/mcpForm.ts       MCP 表单转换：参数/环境变量的文本互转、校验、一行摘要
  lib/skillsImport.ts  技能导入：从文件/相对路径推断技能名、文件类型判定、名字合法性（镜像后端）
  lib/plugins.ts       插件响应兜底、目录查询串、id 拆分（纯函数）
  lib/fnos.ts          飞牛宿主桥接：目录授权（authorizeUserFile）+ 回包归一化（纯函数部分可测）；
                       侧栏页头「在新标签页独立打开」的判据（fnosInFrame / canOpenStandalone /
                       standaloneWebUrl = 当前 origin + baseurl，只在飞牛桌面 iframe 出现）
  lib/keyboardInset.ts 软键盘判定与底部安全区归零：可输入控件聚焦 + 视口矮过阈值 → 在
                       `<html>` 写 `data-keyboard-open`，`styles.css` 借此把
                       `--ccweb-safe-bottom` 归零（见坑库 ui-motion-settings 规则 10.2）
  lib/mention.ts       输入框 `@` 引用语法：token 检测/格式化/替换/面包屑（纯函数，对齐 DSH grammar）
  lib/selectionQuote.ts 选中正文 → 引用 chip（`> ` 摘要/全文/序列化）+ 用户消息里的引用识别（纯函数）
  lib/composerValue.ts 输入框的混排内容模型：草稿 ↔ block 序列 ↔ 发出去的 prompt（纯函数）。
                       引用**与正文混排**（行内 atom），不再是挂在输入卡顶部的独立列表
  test/composerInput.ts 输入框的测试辅助：在富文本编辑器里打字/插引用/放光标/按键。
                       走编辑器自己的命令式接口（与产品中程序化插入同一条路径），
                       因为 jsdom 走不通真实的 contentEditable 输入链路
  lib/commands.ts      输入框 `/` 指令补全：查询串判定 + 前缀优先排序 + 指令/技能分段（纯函数）
  lib/heroDots.ts      新对话页背景人像点阵：base64 位图 → 圆点（覆盖率 8 档，纯函数）
  lib/heroDots.data.ts 点阵数据（**生成物**，由 scripts/README.md 的步骤从一张立绘转出）
  assets/claude-code.svg 品牌图标：左侧栏 / 鉴权页品牌标记 + 浏览器标签页图标（index.html 的 favicon）
  store/useAppStore.ts zustand 全局状态（只做状态搬运）
  store/liveState.ts   按会话存的过程态：沉默计时 / 「CLI 在本地干活」（压缩中、hook）。
                       **不进 zustand state**——每条流式帧都会写它，进了 state 就是每条帧
                       多一轮无关渲染；读它的 TurnTimer 自己每秒 tick，模块级 Map 足够
  store/gitWatch.ts    系统通道上的 Git 订阅集合（watch/unwatch、`git.changed` 转达、
                       切前台补刷）。连接由 useAppStore 管，这里只借一条发命令的路径
  store/useSidebarStore.ts 右侧栏数据（文件树/Git/预览，所有 fetch 收敛在这里）
  store/useSkillsStore.ts  设置页技能数据（/api/skills 的列表与正文）
  store/useMcpStore.ts     设置页 MCP 数据（/api/mcp 的列表、探测结果、停用开关）
  store/useSearchStore.ts  内置搜索数据（/api/search 的配置、测试结果、停用状态）
  store/useBrowserStore.ts 内置浏览器运行时数据（/api/browser 的安装/进度/内核可用性）
  store/usePluginStore.ts  设置页插件数据（/api/plugins 的列表/任务轮询/详情）
  store/useDirsStore.ts    设置页「目录」数据（飞牛已授权目录的列表/撤销）
  store/useModelsStore.ts  设置页「模型」的两个问答：拉可用目录（全局单份）、单模型验证
  components/common/   共享 UI 原语：Dialog / SystemDialogs / Select / Menu / Button / Switch（设置页的开关，只有这一份）/ Icons / StateDot
                       / Collapsible（折叠块）/ FileIcon（按扩展名给颜色的文件图标 + 文件夹图标）
                       / ErrorBoundary（渲染异常兜底，挂在 main.tsx 最外层）
                       / LoadingDots（首屏加载态末尾三颗依次亮起的点，见 docs/pitfalls/ui-motion-settings.md 规则 11）
                       / Zoomable（ZoomBar + ZoomableImage：图片缩放条与按 zoom 撑开的图）
  components/layout/   Sidebar（工作区/对话列表）/ HoverPreview（悬浮概览外壳）/ ConversationPreview、WorkspacePreview（会话/工作区的概览内容）/ TopBar / TokenGate（访问鉴权页）/ SettingsDrawer（只留导航壳；**常加载**，不 lazy——切页签不再等 chunk，见 docs/pitfalls/ui-motion-settings.md 规则 25）
                       / AuthCallbackPage（飞牛授权回调页，不挂应用壳层）
                       / FeaturePage（功能区整页视图的外壳与分派：模型 / 插件 / MCP / 技能四页自己渲染
                       PageShell，调度页与历史页各自渲染）
                       / SchedulePage（自动化任务）/ HistoryPage（历史记录）
                       / WorkspaceDialog / ModelsSettings / SkillsSettings / PluginsSettings / McpSettings / SearchSettings / BrowserSettings / DeploySettings
                       / ClaudeInstallPrompt
  components/layout/plugins/  插件页的分块（布局对齐 DSH 的插件页：页头页签 + 两个独立视图）：
                       PluginsSettings（壳：页头动作、页签、job 状态、详情切换）/ InstalledTab（已安装，按作用域分组 + 行内开关）
                       / MarketTab（插件市场：搜索 + 市场来源按钮，来源面板就地展开）
                       / InstallDialog（点「安装」时弹：选用户级/项目级，项目级再选工作区）
                       / PluginRow（两页共用的行外壳与标签）/ PluginDetailsView（页内详情视图，不叠模态，只有改插件的动作、没有启停）
  components/layout/settings/  设置页分区：GeneralSettings / CliSettings（子代理限制排在最末、常驻会话数与空闲回收）/ DirsSettings（飞牛已授权目录）/ AccelerateSettings（「加速」页：代理 + npm 镜像源，两项都是会话启动环境变量）/ AccessSettings（TCP 端口与访问密码）/ BashPrefixDialog（免审批命令前缀的编辑弹窗：一行一项 + 标题区三颗按钮）/ Section（设置页的公共骨架与控件：SettingsPage 页头 / SettingRow·SettingRows 行式设置项 / Section 分区 / Segmented 分段 / Stepper 步进器 / SETTINGS_INPUT 输入框类名——**新增设置页先看这里有没有现成的**，别再各写一份）/ SettingsToast（弹窗内容区顶部的保存回执：useSettingsSaveToast 保存中→已保存、useSettingsNotice 一句话说明；没有宿主时自动退回全局 Toast）
  components/chat/     ChatPane / MessageList / Composer / bubbles / ThinkingBlock / ModelMenu
                       / ChangedFilesCard（**最新一轮**轮末的「已编辑 N 个文件」卡，历史轮不画；
                         数据来自 lib/turnChanges + 后端 git 基线 / 捕获兜底。为 0 的一侧不显示、
                         新建的行带「新建」标、binary/oversized 显示文字标签；有 sessionId 时
                         点行/标题经 OpenReviewContext（ChatPane 提供，先登记再打开侧栏——
                         移动端抽屉默认收起）打开右侧栏 ReviewPanel 看该文件本轮 diff）
                       / openReview.ts 改动卡打开本轮 diff 的 Context（与 ToolOpenFileContext 同形）
                       / DeliveredFilesCard（同一位置的第二张卡：「交付 N 个文件」，Office/图片/PDF
                         没有增删行，与改动卡上下排；数据来自 lib/deliveries，只认模型声明的
                         mcp__ccweb__present_files，不按扩展名猜）
                       / MentionMenu（@ 候选菜单）/ useMention（候选拉取、防抖与键盘仲裁）
                       / SelectionQuote（选中正文后浮出的「引用文本」：portal 浮层 + 选区定位，
                         只认 `data-quote-source` 里的选区；引用落到 store 的 quoteRequest）
                       / QuoteChip（那一枚引用芯片：品牌色摘要 + 悬停/点击看全文 + 删除键。
                         `inline` 变体是它作为**编辑器行内 atom** 的形态，与前后文字同排）
                       / ComposerEditor（输入框的富文本编辑器：Lexical 一个 decorator 节点
                         = 一枚引用。正文与引用**混排**，引用插在光标处。Enter 发送、
                         Shift+Enter 换行；`@`/`/` 菜单的键盘仲裁先于编辑器）
                       / QuoteNode（行内引用节点：`isInline()`、`exportJSON` 带原文、
                         `getTextContent()` 展开成 `> ` 引用块——发送路径靠它拿到正确文本）
                       / ImageLightbox（正文图片放大）
                       / UsageStats（轮数 / 总量 / 速度 + 占用环**整块一个按钮**，点开用量弹层）
                       / ResultBar / WorkspacePicker
                       / HeroDotsBackdrop（新对话页背景人像点阵：延迟→渐入→停留→渐出→移除）
                       / HistoryLoading（历史回放的占位提示：**延迟 200ms** 才出现，
                         快过阈值的回放不闪；不是骨架——历史行高度差异太大，见
                         docs/pitfalls/conversation-flow.md 规则 17）
  components/tools/    ToolCardHost（注册表）/ useFileOpener（点开文件的三条落点：右侧栏 / 就地弹窗 / 宿主；
                       `openInSidebar` 是「强制落成右侧栏文件标签」那一版，交付卡的预览按钮用它）
                       / ToolFileRow / PresentFilesCard（交付声明）/ AgentCard / BashCard / EditCard / AskQuestionCard（提问回放）
                       / BrowserCard（内置浏览器十个工具共用的卡：地址可点、截图路径可点开、脚本按代码块）
                       / WebCard（联网搜索 / 网页抓取：逐条结果可点、抓取的正文与来源）
                       / OfficeCard（Office 五个 + 自动化任务三个：路径可点、渲染图、规则与清单）
                       / McpBody（上面几张共用的正文零件：脚本块 / 调参行 / 结果块 / 其它参数，每块自带框）
                       / AskReplyBubble（已作答的提问：问题 + 我的回答渲染成用户气泡）
                       / TaskCards（TaskCreate / TaskUpdate / TaskGet / TaskList，解析在 lib/taskTools）
                       / CliCards（ScheduleWakeup / Cron* / Monitor / TaskStop / Workflow / SendMessage /
                          ReportFindings / EnterWorktree / ExitWorktree，解析在 lib/cliTools）
                       / GenericCard（兜底：入参走 lib/toolInput + permission/InputBody，不再摊 JSON）
  components/permission/ PermissionPanel（按钮由 permission_suggestions 决定）
                       / AskUserQuestionPanel（模型提问：翻页 + 单选多选 + 自定义回答 + 提交自检）
  components/right/    RightSidebar（标签页）/ FilesPanel / GitPanel / TerminalView / SubagentPanel
                       / ReviewPanel（「本轮改动」审阅标签：文件切换 + 轮初↔轮末 unified diff）
                       / TerminalKeybar（触屏辅助键栏：两页 ESC/Tab/修饰键/方向键/符号）
                       / TracePanel（执行轨迹：轮次总览 + 泳道 + 步骤表）
```

**分层规则**：组件不直接调 `fetch` 或 `WebSocket`；一律经 store / transport；
协议解析一律进 `lib/`，组件只消费 `Item`。右侧栏的 fetch 在 `useSidebarStore`，
终端 WS 在 `transport/terminal.ts`（终端是唯一需要真实字节流的例外）。

## 2. 不可破坏的约定

42 条规则按主题拆在 [`docs/pitfalls/`](docs/pitfalls/)（每条都已在代码里修好——**别改回去**）。
改到哪个域先读哪份；编号沿用拆分前的规则号，git blame 仍可对照。

| 文件 | 覆盖域（原规则号） |
|---|---|
| [security-rendering.md](docs/pitfalls/security-rendering.md) | 路径运行期解析 1 · GenericCard 兜底 3 · 未知类型忽略 4 · XSS 与白屏诊断兜底 6 |
| [global-prefs.md](docs/pitfalls/global-prefs.md) | 凭据只存 localStorage 5 · 文案走 useT() 与 hover 媒体查询 7（7.2 悬停显形按钮用 `md-hover`）· 主题与强调色 8 |
| [conversation-flow.md](docs/pitfalls/conversation-flow.md) | 替换而非追加 2 · 对话 id 稳定 16 · 先回放再连 WS 17 · 列表标题 18 · 归档刷新 19 · 待发送队列 24 · 会话起不来≠历史丢 28 · 正文图片 29 · 草稿 30 · @ 文件引用 34 · 轮末两张卡 42 · Bash 卡空输出判据 43 |
| [workspace-fnos.md](docs/pitfalls/workspace-fnos.md) | 添加授权目录 20 · 飞牛「设置 → 目录」31 · 侧栏「新标签独立打开」44 |
| [right-sidebar.md](docs/pitfalls/right-sidebar.md) | 开始页+标签页 13（含每对话一份标签面、请求走 store 14、MM 分组 15）· 文件图标 21 · 飞牛打开工作区 32 · 源码↔渲染预览 33 · 指针与持久化 35 |
| [ui-motion-settings.md](docs/pitfalls/ui-motion-settings.md) | 强调色 9 · 安全区 10 · 动画三处 11 · 添加菜单 12 · 危险权限标红 22 · 侧栏分组排序 23 · 按需加载 25 · 设置页导航 26 · 键盘焦点 27 |
| [scroll-streaming.md](docs/pitfalls/scroll-streaming.md) | 速度计 36 · 轨迹跳转 37 · starting/openSeq 38 · 滚动跟随 39 · 订阅粒度 40 · 高亮时机 41 · 打开对话时接不接实时流 42 |
| [styles.md](docs/pitfalls/styles.md) | 样式（原第 6 节整节）：代码块 / 滚动 / 主题令牌 |

几条横切的高频规则（在任何域都可能碰到）：

- **流式增量与完整消息是两套数据，「替换而非追加」不能退化**（规则 2）。
- **工具卡片必须保留 `GenericCard` 兜底**，禁止硬编码工具清单（规则 3）。
- **凭据只存 localStorage 的会话令牌，密码绝不落盘、绝不当 Bearer**（规则 5）。
- **不要用 `dangerouslySetInnerHTML`**，白屏兜底页也只能 `textContent`（规则 6）。
- **用户可见文案走 `useT()`**，不要硬编码单语（规则 7）。
- **强调色只用语义令牌 `bg-brand` 等陶土色系**，不要写死 slate/blue（规则 8、9）。
- **移动端屏幕最下沿的横栏都要留底部安全区，统一读 `var(--ccweb-safe-bottom)`**
  （不要写 `env(safe-area-inset-bottom)`，规则 10）；这个变量还会被两处清零：
  **右侧栏在 `md` 以上**（`RightSidebar` 那一栏的底边不再等于屏幕底边，规则 10.1）
  与**软键盘弹起时全站**（Home Indicator 被键盘盖住，`lib/keyboardInset.ts` 写
  `data-keyboard-open`，规则 10.2）。
- **循环动画只有三处、都是「正在干活」的语汇**，`prefers-reduced-motion` 下静止；呼吸灯/pulse 禁止（规则 11）。

## 3. 状态管理（zustand）

- 每个会话的消息独立存 `items[sid]`，切换会话不重新拉取；
- WebSocket 实例放在**模块级 `Map`**，不进 store（避免被当成可序列化数据）；
- store 的 action 只做三件事：调 API、转发命令、把事件交给纯函数；
- **轻提示走 `showToast`**（`store.toast` + `components/common/Toast`，挂在 `App` 里）：
  一句话的反馈（「已归档的对话需要先取消归档」这类），几秒后自己消失、整块
  `pointer-events-none` 不挡点按。**不要用它报错误**——错误走 `error` 那条（要用户处理、
  带关闭键、不自动收）；也不要为一句提示去弹 `Dialog`。
  再次 `showToast` 会覆盖上一条并重新计时（`seq` 区分，旧计时器不会收掉新的）。
- **对话列表**存 `conversations`（后端合并转录+元数据+live）。**打开对话只回放历史，
  不起进程**：`openConversation(id)` 拉 `/api/history/transcript`、切工作区，**不发
  `POST /api/session`**——打开是「看」不是「跑」，以前每点开一条历史对话就 spawn 一个
  约 176MB 的常驻进程（切十次就是十个，全占常驻槽位）。进程只在**发消息**时起
  （`sendPrompt` → `store.startSession`，幂等）与侧栏菜单显式的「重开」。
  例外：进程已经在跑（`sessions` 里有它）时 `openConversation` 接上 WS，实时流才看得到。
  组件不要自己调 `/api/session`。
  **顶部没有连接横幅**：`closed` 是「这条对话的进程没在跑」，那是正常状态不是错误；
  红条 + 「重连」按钮已删（`CONN_BAR_DELAY` 一并删）。`sendBlocked` 只认「目录未授权」，
  不认连接状态——`conns[sid]` 缺席是常态，按它禁用等于永远发不出第一条消息。
  **重连不设次数上限**（两条通道都是，退避顶到 10 秒），且 `retryNow` 对 OPEN 的 socket
  也要探活——锁屏回来常见的是半开连接（`OPEN` 但没字节、也不触发 `onclose`）。
  **但界面状态不靠 WS**：`store.reconcileLive` 用 `/api/sessions` 核对「本机以为在跑的
  那些后端还认不认」，触发点是 WS 重连成功、**页面重新可见 / 网络恢复**
  （`bindLiveReconcile`）、`conversations.changed`。判据与豁免见
  [docs/pitfalls/conversation-flow.md](docs/pitfalls/conversation-flow.md)。
- 新建对话用 `createSession`；空对话等首条 prompt 才由后端落元数据，前端不要提前 touch。
  **`createSession` 只摆「草稿态新对话页」，不 spawn、不生成 id**：进函数就
  `openNewChatDraft()`（`activeId = null` + 写 `ccweb-new-chat` 标记）。claude 进程与
  对话 id 都要等**首条消息**（`materializeNewChat`）。为什么：
  ① 每按一次「+」就 spawn 一个约 176MB 的常驻进程、占一格常驻槽位，关标签页后变成
  没人管的空壳（实测攒下 6 条无转录/无标题/无消息时间的记录）；
  ② 起进程就得定下模型/提供商/推理档位/权限档位/会话模式五个启动参数，于是在这张页上
  每改一次选择器都要 `restartSession`（先关进程再重启，几秒白等）；
  ③ 一旦拿到 id，权限档位那类 PATCH 就会把空对话写成 `--resume` 不起来的幽灵记录。
  零 id 期间**四个选择器天然免费**：`selectModel` / `setPermissionMode` 本来就有
  「没有活跃会话就只写 settings」的分支，后端 `createWith` 在没有 `ref.Set` 时正是从
  `settings` 取这几项——所以请求体不需要多带字段，`newChatMode` 走 `mode` 字段。
  **侧栏要有一条虚拟的「新对话」行**（`Sidebar.renderDraftRow`，由 `store.newChatDraft`
  驱动）：草稿态在**后端列表里根本不存在**（没有进程、没有 id），不补这一行的话用户点完
  「+」看到侧栏毫无变化、像没生效。它钉在**当前工作区**那组最前（落地用的就是该 cwd），
  不可拖拽、没有管理菜单、不参与「最近更新」排序；搜索时不摆。
  **不要造一条假的 `ConversationInfo` 塞进 `conversations`**：它会流进排序、拖拽、菜单、
  归档/置顶那些都需要真实对话 id 的路径，漏一处就是一次 404。
  `newChatDraft` 与 localStorage 的 `ccweb-new-chat` 是**同一个事实的两份表示**（前者给
  本次渲染、后者给刷新），只在 `openNewChatDraft` / `setActive` 两处写，别另起写入点。
  **`bootstrap` 只恢复「上次打开的那条」**（`ccweb-active-session`，且必须未归档），
  **没有「回落到当前工作区最近一条」这一步**：那条回落会把「记忆里的对话已经不存在 /
  被归档 / 被删」变成「悄悄站进另一条旧对话」，用户接着说的时候上下文是别人的。
  恢复不出来就摆新对话页（`openNewChatDraft`，刷新后还停在这儿）。
  `bootstrap` 同时必须认 `ccweb-new-chat` 标记，且**先判它**：`activeId === null`
  分不清「用户要新对话」与「什么都没有」，不认的话刷新一次就换了落点。
  这个标记与 `ccweb-active-session` **互斥写入**：`setActive(id)` 清掉它。
  旧版本留下的空壳仍然复用（否则用户会同时看到两条「新对话」），那条路径会随空壳消亡。
  `ensureSession` 只服务 `addWorkspace` / `removeWorkspace` 的「切工作区顺手接上上次那条」
  ——「打开该目录最近一条」只在这里成立；**不要在「新对话页上发消息」时用它**。
- **`/` 指令只显示本部署白名单 + 技能**（`lib/commands.visibleCommands`）：
  CLI 的 `initialize` 会报几十条内置命令（2.1.337 实测 52 条），绝大多数对这个部署没意义
  （cloud 会话 / design / plugin 作者工具 / workflow），而且**清单随版本漂移**。白名单是
  `compact` / `context` / `usage` / `goal`。前三条实测是 CLI 本地处理（不花模型、不写盘、
  不换会话 id、不改 manager meta），界面上没有等价入口；`goal` 是唯一例外——会话级
  Stop hook，每轮真的发请求花 token，收它只因为界面上没有等价入口，且**必须同时有
  `GoalRow` 那份 `attachment/goal_status` 渲染**（否则按下去之后状态永远看不见）。
  **明确排除**：`clear`（换会话 id，走
  `session.replaced` 长链路）、`init`（生成 `CLAUDE.md`，而 CLI 只在**项目没有
  CLAUDE.md 时**才把 `AGENTS.md` 当项目指令加载——本仓库正是这种布局）、`model`/`effort`
  （有胶囊；且 `/model` 只改 CLI 进程，manager 的 `metas[id].Model` 不跟着变）、
  `rename`（自动标题接管）、`config`/`mcp`/`doctor`（有设置页）。
  **技能必须继续从 CLI 回包读非 builtin 项**：它们来自磁盘、会随用户装删变，静态化必然过期。
  极简模式（`--bare`）下一律为空（CLI 本身就不给命令，技能也不加载）。
- **工作区行本身就是展开/收起开关**，不要再放单独的箭头按钮；点击**只展开/收起**，
  不切当前工作区、更不替用户打开那个目录的最近一条对话（点一下想看列表却进了旧对话）。
  换工作区只有两条路：点具体对话（`openConversation` 自己会切）或点行尾「+」新建。
  **工作区行没有常亮底色**（对齐 DSH）：当前工作区只靠文字色（`text-ink` / `text-ink-2`）
  区分，悬停才整行高亮——`data-active` 挂在行上会让人以为它是「已选中的导航项」。
- **侧栏行一律禁用文本选中**（`.side-row` 上的 `user-select: none` +
  `-webkit-touch-callout: none`，**前缀那个不能省**，老 iOS Safari 只认它）：这些行
  全是导航项（工作区 / 会话 / 功能区 / 历史记录 / 目录选择），没有一处需要拖选文字。
  不禁用的话，移动端长按会先被浏览器当成「选中这段文字」——iOS 在按下约 500ms 后
  把整行涂蓝并弹出「拷贝 / 查询 / 共享」，手指一动是拖选而不是滚动，工作区的长按
  拖动排序永远轮不到。`touch-callout` 挡的是长按链接/图片的系统菜单（行里现在没有
  链接，但以后放附件预览就会冒出来）。重命名走弹窗里的输入框，那里照常能选。
  **新加侧栏行要复用 `.side-row`**，不要再写一遍这几条（`Sidebar.test` 锁住「工作区行
  与会话行都带这个类」）。
- **展开状态是模块级偏好，不是组件 state**（`lib/workspaceExpand.ts`，key
  `ccweb-workspace-expanded`，存**展开**的路径数组，只存本机、跨标签页同步）：
  移动端抽屉是 `{sidebarOpen && <Sidebar/>}`，关一次整个卸载，`useState` 里的展开集合
  随之归零——下次打开只剩「当前对话那一组」，用户刚展开的另一组一次次消失；桌面常驻
  实例与抽屉实例同时挂载，各持一份还会互相画不同的文件夹图。三条判定在
  `syncCurrentWorkspace` 里，**缺一条都是 bug**：
  - 第一次打开（盘上还没有这份偏好）→ 播种成「只展开当前对话那一组」；
  - 盘上已有偏好（哪怕是被用户收空的 `[]`）→ 不再自动撑开任何东西。只看「集合空不空」
    的话，收起变成一个关不掉的开关；
  - 会话中换了工作区 → 展开新那一组（点开另一组的对话却看不见它在哪，比收起更让人
    迷惑）。原来那一组不动。「上一次看见的当前工作区」记在**模块级**而不是组件 ref：
    抽屉卸载后 ref 就没了。
- **全局只有一条空对话**（`lib/newChat.blankConversations`）：`createSession` 一进来先找
  「新建了但一条消息都没发」的对话，分成两份：
  - `reusable`：cwd **就是**目标工作区的那条 → 直接进去（`openConversation`）、不再新建；
    正站在这条空对话上再点一次才是 no-op（先关连接再重连会让界面闪一下）。
  - `stale`：其它工作区的空壳，以及本工作区多出来的堆叠 → **进入新对话页时逐个
    `closeSession` 掉**（**只关 `live` 的那些**：`DELETE /api/session` 只能结束进程，
    对没有进程的空壳发它必定 404，而且列表里那一行由转录/元数据决定、根本关不掉，
    于是同一个 id 每次点「新对话」都被点名一次、报一次 `manager: 会话 … 不存在`）。
    它们没有转录、没有标题，结束后后端列表连展示都不展示
    （`handleListConversations` 跳过「无转录 + 无标题 + 没在跑」），等于彻底消失。
    （新版本不再产生空壳，这条只服务旧版本留下的那些。）
    `closeSession` 自己按**幂等**处理 404：结束一个不在跑的进程就是成功，
    只有真失败才报红条（与 `restartSession` 里 DELETE 那段同一口径）。
    注意 `isNewChat` 的判据是「`messages === 0` 且没有标题」，所以**只跑过本地斜杠命令**
    （`/goal`、`/model`、`/context`…）的对话也会落进 `stale`——它的转录里全是
    `<command-name>` 回显与 `system/local_command`，被两边一起过滤掉。这类对话
    `live` 为假时现在会被跳过（不再反复 404），但关掉一个还活着的这种对话仍是
    可能发生的（转录不受影响）。
  **空壳不能跨工作区复用**：它的 cwd 是创建时那个目录，拿它去接另一个目录的活会让 claude
  在错的地方跑（后端 `handleCreateSession` 对 cwd 与记录不符的 resume 直接回 409）。所以
  「全局唯一」是靠**收掉别处的**达成的，不是靠复用别处的。
  判定复用的就是侧栏 blank 行与对话区居中布局那一套（元数据 `messages === 0` 且没有标题，
  再叠加本机有没有消息流），所以「看起来是同一条新对话」与「点进来是不是它」永远一致。
  **cwd 按工作区精确匹配、不走 `belongs`**（`lib/conversations.samePath`）：子目录里的
  对话被复用过来会让新对话的 cwd 悄悄换个目录。`samePath` 里**空路径不算相同**——
  「两边都没有 cwd」是「无从比较」，拿它当「就是这里」会复用错对话。
  `openConversation` 会自动切当前工作区，所以工作区行尾「+」那条入口也不必自己再判一次
  （它已经先切了）。
  走这条「进去」的路径要和新建那条**同样先摆「新对话页」再等后端**（`openNewChatDraft()`
  + 失败回滚到原来那条）：`openConversation` 也可能要冷启动握手，停在旧对话上用户会以为
  点击没生效。**不要用 `setActive(null)` 代替 `openNewChatDraft()`**：前者不会写
  `ccweb-new-chat` 标记，刷新后会被 `bootstrap` 按「记忆」换成另一条落点。
  以前只判「当前打开的那条正好是空对话」，于是从一条有内容的对话上连点几次「新对话」/
  工作区行尾的「+」就会堆出一串同名空对话（截图复现过），每一条都占一个常驻会话槽位。
  两个边界不能省：① **只在成功之后收**——放在 `POST /api/session` 之前，失败回滚过去
  就是一条已被关掉的会话；② **stale 只能来自扫出来的空对话**，不要顺手用
  `isNewChat(undefined, 0)` 去判一个查不到的 id——那是 true（「刚创建、还没落元数据」），
  会把一条有内容的对话关掉。
  有内容的对话任何情况下都不自动关（这条一直没变）。
- **历史回放期间不下「这是新对话」的结论**（`ChatPane` 的 `settling`，对齐 DSH 的
  `ConversationMainPanel` 同名字段）：`openConversation` 的转录是异步拉的，回来之前
  `itemList` 是空的，`isNewChat` 会把**有内容的旧对话**误判成空对话——界面先闪一下
  居中 hero、再「啪」地跳回贴底布局。标记由 `store.replayingHistory` 维护，
  **对已证明是空对话的豁免**（`messages === 0` 且无标题、本机也无消息流）：那种对话
  只可能落在新对话页上，压住只会白等一次往返（DSH 的 `summaryBlank === true` 同理）。
  settling 期间**两个分支都不渲染**：居中 hero 是错的结论，`MessageList` 会显示
  「开始新的对话」这句同样错的话——空那么一下比「闪一下再跳」诚实。
  **settling 用贴底外壳，`centered` 只认 `newChat`**：居中外壳把输入框摆在页面正中，
  回放一结束就切到贴底——打开一条旧对话时输入框先出现在最上面、再「啪」地掉到最下面
  （用户截图报过）。回放通常只有几十到一两百毫秒，那一跳比「先闪一下新对话页」刺眼。
  与 `starting` 分开：后者是「进程在起」（输入框禁用），这里是「内容还没到」。
- **新对话页用胶囊换工作区时草稿跟着走**（`startConversationIn(path, { carryDraft: true })`，
  对齐 DSH 的 `selectWorkspace`）：正文/引用用 `carryDraft` 搬到目标工作区（源非空就
  **覆盖目标**那份并清空源，源空则目标不动），附件用 `moveDraftAttachments` **合并**
  （目标原有的留着、源的接在后面，同内容地址去重）+ `rebindDraftAttachments` 搬服务端
  引用账。只在**站在新对话页**（`activeId === null`）时搬——新对话页没有进程、没有在途
  提交；侧栏工作区行的「+」不传 `carryDraft`，保持按工作区分桶（A 的字留在 A）。
  搬迁必须和 `set({ currentWorkspace })` 同一个同步段、且排在它前面：Composer 的
  `draftKey` 一变就重读草稿，先 set 再搬界面就读不到刚搬过去的那份。
  拿到 id 之后那次 `moveDraft(draftKeyFor(null, dir) → id)` 是另一件事（同一目录内
  键的迁移），那条要保留。
- **新建对话页居中**（参照 DSH）：只要当前对话还没开始（`lib/newChat.ts` 的 `isNewChat`：
  没有 activeId，或对话 `messages === 0 && !title` 且 items 为空）`ChatPane` 就把品牌 / 工作区选择器 /
  `Composer` 一起垂直居中（`flex-1` + `my-auto`，内容过高时回落成可滚动，不会裁掉顶部），
  已经有消息时才回到贴底布局。**判定要看对话元数据，不能只看 items 是否为空**：
  打开旧对话时转录是异步拉回来的，只看 items 会让每次点开历史对话先闪一下新对话页。
  **口号那一行居中看的是标题自己**（`HERO_MARK_SIZE` 那颗品牌图标贴在它左侧，右侧
  留一块 `brandMarkWidth` 的等宽空位）：只让「图标 + 标题」整体居中的话，标题会被
  图标推右半个图标宽，与下面的输入框、工作区选择器不在同一条中轴上。
  **历史回放期间（`settling`）用贴底，不居中**：居中外壳会在回放结束时把输入框从页面
  正中甩到最下面（见上面那条）。
  上方 `WorkspacePicker` 选中工作区走既有的 `startConversationIn`（切当前工作区 +
  在该目录新建对话）：只切不建会让首条消息落到旧对话里，用户明明选了工作区却进了旧对话。
  **新对话页上 `sendPrompt` 也必须走 `createSession`**（不是 `ensureSession`）：后者的
  语义是「打开这个目录最近一条对话」，归档当前对话（activeId 被置空、摆出新对话页）之后
  输入的第一句话会因此被投进工作区里最近的那条旧对话。`ensureSession` 只留给
  `addWorkspace` / `removeWorkspace` 那两处「切工作区时顺手接上它上次那条」。
- **右侧栏桌面全屏与分栏**：`RightSidebar` 的 `fullscreen` 只存浏览器
  （`ccweb-right-fullscreen`），只在停靠（`docked`）时生效；全屏用 `fixed inset-0 w-full`
  盖住对话区，对话区只 hidden 不卸载。分栏状态是 `tabs[].pane` + `activeA/activeB`，
  两栏各自一排标签、各自开始页；**标签内容层是平的**，按 `--split` 定位与显隐，
  跨栏移动/并栏只改 class → 终端不会重挂（否则 PTY 被杀）。`SPLIT_MIN_WIDTH=560`：
  点分栏先把面板撑到 560，视口放不下就不显示入口；宽度掉到 560 以下或离开停靠自动并栏。
  文件/Git/子代理标签**每栏各一份**（id 带 `-a`/`-b`）：两栏可以同时开文件 + Git，
  也能各开一份文件；在另一栏点同一入口是**新建那一栏的副本**，不是把原标签搬走。
  并栏时 B 栏的同类副本丢掉、其余改回 `-a`；终端 id 不变只改归属（不重挂 PTY）。
  **模型打开的 Agent 终端自动开标签**：会话通道与系统通道的 `terminal.open` 事件 → `useSidebarStore.requestOpenTerminal`（按会话 + 终端 id 去重排队）→ `ChatPane` 在**停靠态**（视口 ≥ `DOCK_MIN`）且当前对话有请求、右侧栏收着时先展开右侧栏；**移动窄屏（浮层态）不自动展开**（全屏抽屉会盖住对话，请求留在队列里等用户自己打开右侧栏时由 `RightSidebar` 消费，也不弹提示）；`RightSidebar` 开绑定 `terminalId` 的标签（按对话排队，切过去补开；超过 `MAX_TERMINALS` 时消费请求并 toast）；`TerminalView` 只把真实手势后的输入标 `typed`（250ms 窗口，排除焦点上报），用于 Agent 终端的首次键入接管；接管后显示「交还给 Agent」。
  **关闭终端标签只隐藏、不杀进程**（与切走/收起侧栏同一口径）：关标签只从当前面摘掉标签，服务端终端继续运行；开始页的紧凑下拉入口「终端会话 N」（`listTerminals`，按当前对话查询，菜单内部滚动）可重新附着已有 `terminalId`，菜单只显示服务端保存的终端标题（用户终端创建时把标签名作为 `title` 传入；不显示 cwd），菜单行尾「结束终端」（行内二次确认后 `deleteTerminal`）才显式终止进程并移除绑定标签。新终端标签的显示编号（`bash`/`bash 2`…）复用空位且避开隐藏终端标题，内部 tab id 仍单调递增。
  **每个对话一份标签面**（对齐 DSH 的 retained Session views，`lib/rightTabs.rightTabsScope`）：
  `surfaces: Record<作用域, Surface>`，作用域 = `s:<对话 id>`（新对话页按工作区分桶为
  `c:<cwd>`）。切对话 / 切工作区**只换显示**：非当前那份整块 `hidden`，面板照旧挂着
  ——卸载会让终端断开 WS 重连（服务端终端还在，但画面会闪断）。面的 React key 是 `Surface.uid`（**不是**
  作用域键：`/clear` 换 id 时键会变、面不变）。搬 / 丢走 `lib/rightTabs` 的三条窄通道
  （`rekeyRightTabsScope` / `adoptDraftRightTabsScope` / `dropRightTabsScope`），调用点在
  `store/useAppStore`（`session.replaced` / `materializeNewChat` / `deleteConversation`），
  订阅方是 `RightSidebar`。**子代理标签只属于它那条对话**（`tab.sessionId` 对不上就收掉，
  见 `restoreTabs` 与「不属于这条对话的子代理」那条 effect）。落点与 `closeTab` 一致：
  被关的正好是这一栏的激活标签时退到剩下最后一个，没有就回开始页。
  两个 Git 面板的 `git.watch` 用 `acquireGitWatch` 引用计数，切走一个不影响另一个。
  全屏/收起侧栏的按钮在**最右那一栏**标签条末尾（整块面板的操作），分栏按钮在左栏。
  标签条的横向溢出靠**触控板横滑 / `Shift+滚轮`**（浏览器原生），**不劫持纵向滚轮**：
  那一排是侧栏里的窄条，读者真正要滚的是下面的面板内容（见第 6 节里代码块那条）。
- **文件页顶部路径与搜索**：路径是完整 `cwd`，`.path-start-ellipsis`（RTL 容器 + 内层
  LTR span）在宽度不够时从开头省略；搜索按钮展开输入行，300ms 防抖 +
  `AbortController` 取消上一次 `/api/fs/search`（store 的 `searchFiles`）。结果行点文件
  进预览、点目录清空查询并经 `TreeNode.reveal` 逐层展开祖先并滚动到那一行。
- **Git 多仓库 / 嵌套仓库 / 分栏各看各的**：`loadRepos()` 拉 `/api/git/repos`（后端从
  **授权工作区**扫，含仓库内部的嵌套仓库），把 `repos` 与 `cwd_repo` 放进 store（共享
  只读列表）。**仓库选择与状态数据在 `store/useGitRepo.ts`（每个面板一个实例）**：
  两栏各一个 Git 面板时互不跟随，各自看各自的仓库。`pickRepo()` 决定各面板的默认选中：
  保持当前 > **cwd 所在的那个仓库** > 工作区根 > 第一个；`cwd_repo` 在列表外时返回
  空串，让面板照旧按 cwd 读状态，别乱选别的仓库。
  所有 git 请求的 cwd 都用实例的 `repo || cwd`，文件树仍用工作区 `cwd`。
  chip 文案走 `repoLabels()`：重名仓库显示相对路径（`a/service` / `b/service`），
  嵌套仓库前面带 `└`，`title` 给完整相对路径。
  `git.changed` 由 `subscribeGitChanged` 分发给每个面板，面板只处理自己那个 cwd；
  `acquireGitWatch` 按 cwd 计数，订阅集合按连接下发（`git.watch` / 带 cwd 的 `git.unwatch`）。
- **悬浮概览（工作区与会话共用外壳 `HoverPreview`）**：鼠标在行上停 220ms 弹出，
  离开/滚动/点击即收；触屏没有 hover 不显示；`pointer-events-none`，不挡点击。
  **定位从侧栏右沿（`aside`）算起**：卡片整个落在对话区域里、纵向跟着悬停的那一行；
  用行的右沿加距离会压在分隔线上（行在侧栏里还留着列表 padding），看起来像盖住了左边栏。
  抽屉模式（`md` 以下）没有并排的对话区域，不弹；对话区域窄于 200px 也不弹。
  - 会话卡（`ConversationPreview`）：标题 + 完整 cwd + 时间/条数 + **会话状态**。
    **不显示最近一问一答**（对齐 DSH：概览只回答「哪条、在哪、什么状态」），因此也不再请求
    `/api/history/preview`。**状态只在卡片里报一次**：行上不挂原生 `title`（它会把 cwd + 状态
    再弹一次）；文案走 `lib/labels.conversationStatusLabel`，与行上的 `StateDot` 同一口径。
  - 工作区卡（`WorkspacePreview`）：显示名 + 完整 path + 对话数/最近使用。
    `workspaces.json` 只有 `last_used`、没有创建时间——**别拿 last_used 冒充「创建于」**。
- **会话行的两套显示（对齐 DSH）**：宽屏 **且有鼠标**（`md-hover:`）不悬停只显示相对时间，
  悬停 / 键盘聚焦 / 该行菜单打开时换成操作组「⋯」；**触屏（含平板、也含「有触屏的
  笔记本」）只留「时间 + ⋯」常驻**。**判据不能只写 `md:`**：平板横屏 1024px 早过了
  宽度断点，但手指没有 hover，`md:` 会让「⋯」在平板上永远不出现（用户报的就是这条）；
  也不能把整组（含归档/置顶）都露出来——那会把标题挤成一截。
  **标题过长时悬停这一行会匀速滚到尾部**（`lib/titleMarquee` 的 `startTitleScroll`）：
  标题来自首条用户消息、被截到一行，而能区分两条对话的信息常在尾部（分叉的编号、
  一个问题的限定条件）。几条不能改的：
  - **不要用 `scroll-behavior: smooth`**：它的时长由浏览器定（实测与距离无关，几百毫秒
    就甩到底），长标题看不清滚过了什么——用户报过「滚太快」。速度按距离算
    （`TITLE_SCROLL_PX_PER_MS`，并且**按还要走多远**计时，不是整段距离）；
  - **`text-overflow: clip` 必须用内联样式改**：`truncate` 的 `ellipsis` 在 Tailwind 的
    utilities 层，`styles.css` 里写在 components 层的规则会被它盖掉，滚到底时最后一两个
    字一直被省略号压着（用户报过「滚到头也没完整显示」）；
  - 溢出 ≤ 8px 不滚（那叫抖动）；离开时**立刻**归零（平滑回滚看起来像整行在往回抽）；
    `prefers-reduced-motion` 直接跳尾；触屏不滚（点一下之后没有「离开」，
    滚过去的标题会永久停在尾部，那一条就再也读不到开头）。
  - 逐帧用 rAF 而不是 CSS 动画：位移量取决于「标题宽度 − 容器宽度」，容器宽度是响应式的
    （侧栏可收起、可拖动、右侧栏会挤），CSS 拿不到它。
  操作组用 `md-hover:hidden` ↔ `md-hover:group-hover/session:flex` 切换（`display` 而不是 `opacity`）：
  三颗按钮必须真的把时间和标题挤掉，用透明度叠在时间槽上会盖住长标题。
  **「键盘聚焦」那一档必须是 `md-hover:group-has-focus-visible/session:`，不能是
  `md-hover:group-focus-within/session:`**：点工作区行/会话行之后焦点会留在那个
  `<button>` 上，用 `:focus-within` 的话鼠标早就移开了、那一行却永远停在悬停态
  （工作区图标一直画成展开箭头、操作组一直露着），要随便点一下别处才刷新——
  截图复现过。`:has(:focus-visible)` 只认键盘导航，鼠标点击不触发，Tab 仍然能到。
  同一规则适用于工作区行的图标切换、`GitPanel` / `FilesPanel` 的行内操作组；
  说明写在 `styles.css` 那条注释里，别再写回去。
  **`md-hover` 是「宽屏 + 真有悬停指针 + 没有任何粗指针」三条合取**（定义在
  `styles.css`）：最后一条是为了 iPad 接妙控键盘/触控板后 WebKit 把主指针改报成
  `(pointer: fine)` 的情况——按钮不能因为插了个键盘就消失，手指还在屏幕上。
  **「归档 · 置顶」两颗跟着同一份 `md-hover`**：宽屏触屏上那一行只有「时间 + ⋯」
  （与手机一致），归档/置顶从「⋯」菜单里点。不要为了「都露出来」把它们改成
  `md:`——一排塞三颗会把标题挤成一截，而平板的屏幕本来也没宽到能富余一份。
  **右键会话行等同点「⋯」**（`onContextMenu` → 同一个菜单，锚在整行上，并顺手收掉悬浮预览）
  ——不要把右键做成第二套菜单，也不要只在按钮上挂事件。
  **新建的空对话只有标题 +「⋯」**（对齐 DSH 的 blank 行）：`isNewChat` 命中（`messages === 0`
  且没有标题、本机 items 也为空）时，行上**不渲染「归档 · 置顶」两颗按钮**，时间也不再为
  它们让位——归档、置顶、重命名、分叉对一条还没有第一条消息的对话都没有对象。首条消息一发
  出 items 立刻非空，行自动恢复成普通行；不要为此另存一个「是否首次打开」的本地状态。
  **「⋯」与右键菜单保留，且菜单里只有「删除」一项**：空壳是真会被留下的——直接关标签页 /
  浏览器崩掉 / 断网都不会走 `DELETE /api/session`，而它占着「常驻会话数」的槽位，攒到上限
  之后用户既新建不了对话、界面上也没有任何地方能删掉它们（`createWith` 回 409，
  空对话行又没有管理入口）。所以删除入口必须留着，只是砍到最小：重命名 / 置顶 / 归档 /
  分叉都还没有对象，「重启进程 / 结束进程」与删除语义重叠（没有转录、没有标题，结束之后
  它照样不在列表里），三条一起摆只会让人分不清点哪条。
  删除之后的落点与普通对话**一致**（`store.deleteConversation`：打开同工作区的下一条，
  没有就空态）——不因为它「本来就是空的」就特殊化成回「新对话」页：那条路径已经在
  `deleteConversation` 里写好了，多一个分支只会让「删了之后我在哪」变成两套答案。
  **不要在这一行补「关闭进程」入口**：断开它等于把用户可能正看着的页面弄死，
  别人看这条对话时的进程由后端的空闲回收处理——有人连着就不收，没人看时超过宽限
  （`session.blankIdleGrace`）自己走掉。
- **置顶（`pinned`）只是排序偏好**（`lib/conversations.pinnedFirst`）：两种排序模式都先过它，
  置顶的永远在同一组最前，组内顺序保持原样；它不碰任何一条时间轴
  （`created_at` / `last_message_at` / `last_active`），也不结束进程。行上常驻一颗小图钉
  表示置顶状态，取消置顶从行内按钮或菜单点。
  **置顶项与非置顶项之间拖不出落点**（`sidebarView.canDrop`）：`pinnedFirst` 是最后一道排序，
  允许落位就成了「提示线画在最上面、松手却被拉回置顶项之后」。拖拽只改组内相对顺序；
  要换位置就先取消置顶，不要为此去掉这层排序。
- **「复制 Session ID」已暂时下线**（`Sidebar.tsx` 的 `SHOW_COPY_SESSION_ID = false`）：
  菜单项藏起来了，但 `copySessionId`、剪贴板失败回落与实现都**没删**，恢复时改回 `true`
  并恢复它的组件测试。下线的理由：这个 id 只服务 `--resume` / 排查，粘进对话不会让模型
  回看别的会话，容易让人误以为它是跨会话寻址。
- **关于这个 id 的事实**：它就是 `--resume`、转录文件名、`conversations.json`、
  前端 `activeId` 的同一个值；在**右侧栏终端**里接管要显式换 HOME，否则 claude 找的是
  应用用户的 `~/.claude/projects`、必然报 "No conversation found"：
  `HOME=$CCWEB_DATA_DIR/claude $CCWEB_DATA_DIR/claude/versions/<版本>/claude --resume <id>`
  （ccweb 给子进程的 HOME 是 `CCWEB_CLAUDE_HOME`，默认就是 `<数据目录>/claude`；
  `HOME=$CCWEB_DATA_DIR/claude <版本>/claude` 少了一层 `versions/`，路径根本不成立）。
  另外这个 id 只属于 `--resume` /
  转录这一套：claude 自己的多会话（`ListAgents` / `SendMessage`、Remote Control）用的是
  「自动生成的会话名 + 6 位 ref」（如 `claudecode-5c [11a448]`），与 UUID 无法互转
  （实测不是它的哈希；claude 用 `-n/--name` 设显示名、`--remote-control-session-name-prefix`
  设名字前缀）。菜单项把完整
  id 写进剪贴板、`hint` 给前 8 位（让人确认复制的是哪条）；剪贴板被拒（局域网 http / 非安全
  上下文）时回落 `askPrompt` 让用户手抄，不要做成「点了没反应」。
- **分叉会话**：菜单项 → `store.forkConversation(id, title)`（`POST /api/conversations/fork`），
  后端建好新会话并返回 id，前端 `refreshConversations()` 后直接 `openConversation(newId)`。
  标题**必须**由调用方给成「原名（N）」（`lib/forkTitle` 的 `forkTitle`）：fork 出来的转录
  首条消息与原会话一模一样，不加工列表里就是两条同名对话。**不要写成「（分叉）」**——
  四个字的后缀在单行 `truncate` 上基本看不见（标题长一点就整段没了），而且同一个源分叉
  两次会堆成「（分叉）（分叉）」；编号占三个字符、会自增、撞名自动让位（与 DSH 的
  `incrementedTitle` 同规则）。来源关系记在 `Record.ForkedFrom`（列表带回 `forked_from`），
  由悬浮概览显示「分叉自：原名」——**行上不再挂图标**（那个位置是状态点，见 DSH 的
  `sidebar.session.row.leading` 契约：状态优先、二者不并存）。
  复制的是上下文不是权限——新进程要重新审批。
  返回值**必须**是 `openConversation` 的结果（拿不到 `res.id` 直接算失败并写 error）：
  后端没给 id、或新对话打不开（cwd 未授权 / 会话起不来）都算分叉没成，
  报成功只会在界面上留下一条打不开的对话。
- **从某条回答处分叉**：最终回答的复制按钮**右侧**（`ForkButton`）→
  `store.forkConversation(id, title, atSeq)`，`atSeq` 是**转录行号 + 1**（后端按
  「复制前 N 行」截断）。行号来自 `Item.row`——只有转录回放出来的条目有，实时帧没有
  （那时还没落盘），所以**流式中 / 没行号时不渲染这颗按钮**（`forkPointOf`）：
  给一个算不出精确分叉点的按钮，点下去只能截到转录最后一条完整行，与整份复制没区别。
  **不能用 `Item.id` 或 `Item.seq` 定位**：`id` 是纯前端自增（`normalize/raw.ts` 的
  `nextId`），`seq` 在合并回放时会被重排（`normalize/transcript.ts` 的 `mergeReplayed`），
  两者都与磁盘位置无关。**也不能用 `lines` 的下标**：后端已经滤掉 sidechain / meta /
  非白名单类型，实测一条 3427 行的转录只回放 1443 条，同一位置两套坐标差 2 倍多
  （同一条消息：回放下标 271、物理行号 568）——用下标当 `at_seq` 会分叉出文件开头
  那一段（用户截图报过）。行号取 `TranscriptPayload.rows[i]`，由后端按**所有**行计数。
  **实时条目的行号要在回合结束后补**（`store/rowLocate`）：回答刚输出完时它还没有
  行号，那颗按钮会不出现、要刷新才出现（用户报过）。补法是拿 `Item.rowKey`（= 这一行
  的 `uuid`，实时帧与转录里是同一个值）走 `GET /api/history/rows` 换行号，**不要**
  重读整份转录——那要重排顺序 / 时间戳 / 用量，是最容易出错的一段。`applyRows` 没有
  实际变化时必须返回原数组，否则一轮跑一次就会让整条消息流重渲染。
  只在**主对话区**出现：`MessageList` 的 `forkable`（默认 true），子代理面板传 `false`
  ——子代理没有自己的转录文件可截断。
  截断处的半截工具调用由后端 `closeOpenToolCalls` 补一条合成结果（否则模型看到
  「调了工具没有返回」，工具调用协议也不完整）。
- **重启进程**：会话「更多 / 右键」菜单里，**只在 `live` 时出现**（没有进程时「重开」
  等于新建，是另一件事），排在「结束进程」之上。**重启与结束这两项都用主题色**
  （`MenuItem.brand`，图标 `text-brand`）：它们动的是正在跑的进程，跟上面一堆改列表属性的
  灰条目不是一类。走 `store.restartSession(id)`：按同一 id
  `close → POST /api/session {resume:id}`，转录与上下文都不丢；还没发过消息的空对话走新建
  分支（`restartSession` 自己判断；换 id 时不抢焦点，见下）。**必须 `askConfirm` 二次确认**，文案写明「正在进行的一轮
  会被中断」。切推理等级也一样：那条在改了档位之后**立刻**按同一 id 重开（只有
  `none` / `restart` 两种判定，**没有「等这一轮结束再重开」这一档**，见
  `lib/providerForm.effortApply` 与 `frontend/docs/pitfalls/styles.md`）——
  延迟重开是逐会话状态，和逐对话的档位一叠加就会让别的对话挂上一条假提示。
  空对话重开必然换 id，`setActive`/`connect` 只在
  `activeId === id` 时才做：从侧栏重启一条**后台**的空对话，不该把正在看的那条顶掉。
- **启动进程**：同一个菜单里，**只在 `!live` 且未归档时出现**（与「重启 / 结束」互斥：
  进程在跑就没有东西可启动；归档等价于杀进程、归档后的对话也点不进去，给它起一个
  发不了消息的进程只是白占常驻槽位）。走 `store.startSession(id)`——**就是发送消息时
  那一刻的 spawn**，不另写一套起进程逻辑：启动参数由后端按 `conversations.json` 里那条
  记录决定（provider / model / effort / permission_mode / mode），记录里没有的才回落请求
  与全局默认（见 `handleCreateSession` 的优先级注释）。**不弹二次确认**：它不打断任何
  东西，起错了随时「结束进程」。同样用主题色（`MenuItem.brand`，图标 `text-brand`），
  排在「删除」之上、「重启 / 结束」原来的位置。**别改成 `restartSession`**：那条会先
  `DELETE` 再 `POST`，对一条本来没进程的对话只是白跑一次请求，而且它的 `connecting`
  中间态会让侧栏闪一下。**失败要说得出口**：目录未授权时 store 只写 `blocked`，而黄条
  画在对话区、只对当前打开的那条生效——从侧栏点一条**后台**对话的启动必须补一条 toast，
  否则就是「点了没反应」（其余失败由 `startSession` 写全局错误条，别重复弹）。
- **侧栏状态标记**（`lib/conversations.conversationStatus`，优先级从高到低）：待审批 →
  强调色圆点；进程 `busy`/`starting` → 进度环；完成但没看过 → 绿点；活跃但空闲 → 不画点；
  没有常驻进程 → 灰点。「完成未看」由 `applyEvent` 在 `result` 到达且该对话不是当前打开的
  那条时置位（`doneIds`），`setActive` 打开即清除——不清就会永远挂着绿点。
- **用量统计由 host 结算**（对齐 DSH 的投影：`backend/internal/gateway/usage_state.go` +
  `backend/internal/history/usage.go`；前端 `lib/usage.ts` 只做格式化与消费）：只认**已结算**
  的请求——把一条流里的 `message_start` + `message_delta` usage 按字段合并、到 `message_stop`
  才结算一次；`message_start` 的估算值（agent2api 会把 base64 图片按字符数估成几十万 token）
  绝不进上下文占用或即时累计。上下文占用 = 最近一次已结算请求的输入侧（input + cache_read
  + cache_creation）；会话累计按请求累加并落盘；`system/compact_boundary` 的 `post_tokens`
  直接改写占用；`result.modelUsage.<model>.contextWindow` 补窗口。`result.usage` 是**整轮
  累计**，只用来算回答下面那行的本轮消耗（`turnInputTokens` + `outputTokens`，见
  `usageFromResult`）、API 耗时与思考 token，不能当上下文占用。
  **占用与消耗是两个数，别互相覆盖**：占用 = 最近一次请求的输入侧（窗口还剩多少）；
  消耗 = 这一轮/这个会话所有请求之和（`turnInputTokens` / `session*Tokens`，含缓存）。
  界面上它们是同一个弹层的两段（见下），不是两个入口。
  回答下面那行小字报「**这条回答产生的时刻** · 本轮消耗」（输入含缓存 + 输出），不是
  「输出 tok」——工具回合里输入侧占绝大多数，只报输出会让人以为没花钱。
  **不报本轮耗时**：那是过程的信息，收起来的过程行（`TurnCollapse` 的「已完成，用时
  3 分 15 秒」）已经说了；在结论下面再报一遍，读者得先分辨「04:53」是几点还是多久。
  时刻走 `labels.clockTime`（**固定 24 小时制**、时区跟随浏览器，四条约定见那个函数的注释：
  `hour12: false` 不能省——`en-US` 默认 12 小时制，漏了它中文界面 14:23、英文界面
  02:23 PM；也**不要**用 `hourCycle: "h24"`，它把午夜渲染成 24:05）。
  **不是当天要带月日**（中文「1月2日 14:23」、英文缩写「Jan 2 14:23」），**不是当年才带
  年份**：历史对话里隔夜甚至隔年的消息只写「14:23」会读成今天发的，而当天再挂一段日期
  只是噪音。「当天/当年」都按**浏览器本地时间**判，与时刻本身同一口径。
  用户消息、回答、唤醒条、问答气泡共用这一个函数，别在组件里另写一套 `<time>` 格式。
  **不报 tok/s**：那是整会话平均的估算，同一个回合在工具循环里会上下跳，摆在结论下面却
  像个精确指标。要看速度去底栏那个用量弹层，那里有它的完整口径。
  **tok/s 是整会话 decode 吞吐**（对齐 DSH 的 `sessionStats`：`decodeTokens ÷ decodeMs`，
  整会话累计、持久化、不设 TTL）：分母只算 decode（第一个非空增量 → `message_delta`，
  不含首字延迟）；整轮输出 ÷ `duration_api_ms` 会把每次请求的首字延迟摊进分母，实测
  200 tok/s 被读成 70；上游把整段回复合并下发（算出来超过 `MAX_GENERATION_TPS`）时不计入，
  别编。后端在实时 `stream_event` 帧上量并落盘 `session_stats`，与用量投影合成后下发
  （见坑库 scroll-streaming 规则 36）。CLI **不提供**「步骤数」「实时 tok/s」「官方上下文
  百分比」——步数用工具调用次数、tok/s 用上面那对原始数据换算、上下文用
  (input+cache_read+cache_creation) ÷ contextWindow，都是同一套数据的换算，不要在界面上编造。
  **只有一个入口：底栏右侧的圆环 + 百分比**（`UsageStats.tsx` 的 `UsageStats`，≥70% 转琥珀、
  ≥85% 转红），点开的**同一个弹层**里依次是：已用 / 窗口，然后是**一块合并的整体**——
  会话累计的合计 / 输入 / 输出（输入、输出各占一行，不写「会话累计消耗」这种分组标题）
  紧接最近一次请求的未命中缓存 / 缓存读取 / 缓存写入 / 缓存命中（「未命中缓存」就是
  `input_tokens`，即这次没吃到缓存也没写进缓存的那部分，别叫「新输入」，容易读成
  「本轮新加的内容」），最后是生成速度与「累计 = N 轮 · M 次工具 · K 条事件」。**弹层不报本轮消耗**（它在回答下面那行小字里），也不写解释性小字——只摆数字。
  那三行取 `usage.sessionTotals(snap)`（只读 host fold 出来的 `sessionInputTokens` /
  `sessionOutputTokens`）：host 在每条已结算请求后推进，首轮进行中也能看到累计，不需要
  前端即时累计。曾经把 token 详情拆成输入框下方一颗居中胶囊（`TokenUsage`，图标 + 总量），
  试过之后又并回来了：两个入口的内容互相重复，用户要点两次才能看全一遍。不要再加第二颗按钮。
  `UsageSummary` 只是那行文字（轮数 / 会话累计 / tok/s），不要往它上面挂交互。
- **用量投影的持久化与读取**：host 把投影写进 `conversations.json` 的 `usage` 字段（每条
  已结算请求 / 压缩边界 / 窗口变化时），并经系统通道推 `conversation.usage`（`{id, usage}`，
  带 `updatedAt` 防迟到旧快照覆盖）；`session.snapshot`、`GET /api/history/transcript`、
  `GET /api/conversations` 都带同一份投影（`decodeMs/decodeTokens` 由 host 的
  `session_stats` 合成进去）。前端 `store.usage` 只被这三处覆盖（`newerUsage` 比
  `updatedAt`），不从 `cli` 帧自己算；`/clear` 时清空（`session.replaced` 掉 key）。
  窗口再兜底用设置里的模型窗口（`ChatPane.windowFromSettings`，CLI 报的作兜底）。
  只存原料（token、耗时、decode 累计），tok/s 与百分比都是算出来的。
- 新增事件类型：先改 `transport/types.ts` → 再在 `applyEvent` 里分支 → 最后补测试。
- **退出登录只在需要鉴权时出现**：`info.auth_required` 为真时，侧栏底部在「设置」上方
  显示「退出登录」（收起状态是一个图标按钮）。**点击先 `askConfirm` 二次确认**（收起的
  那颗图标按钮也是同一条 `askLogout`）：这一步没有撤销入口，误触就得重新输一次访问密码。
  确认后才调 `store.logout()`：吊销后端会话、清本地令牌、整页重载回到鉴权页；后端不可达
  也要清本地凭据。unix socket 且未配令牌时不显示。
- **系统通道**：`bootstrap` 里 `openSystemChannel()` 打开一条 **不带 id** 的 `/ws`
  （`wsUrl("", token)`），只收应用级事件（`claude.update` / `conversations.changed` /
  `conversation.state` / `conversation.title` / `conversation.agents` / `git.changed` /
  `session.attention` / `settings.changed` / `schedules.changed` / `terminal.open`）。它与会话连接分开：
  会话连接随对话开关（关对话、换工作区、删对话都会断），更新提示与 Git 订阅跟对话无关，
  没有打开任何对话时也要收到。系统通道的 `onEvent` **只放行白名单里那几类**再交给
  `applyEvent("", ev)`——别的 kind 带着空 sid 会写进各会话的桶里。新增一条系统事件时
  三处都要改：`transport/types.ts` 的 `WireEventKind` → 这个白名单 → `applyEvent` 的分支。
  重连成功后补拉一次 `/api/claude/status`、`/api/conversations`、`/api/settings` 与
  `/api/schedules`（断线期间的推送不补发）；**Git 订阅要重发**
  （服务端的观察者跟着连接走，`watchGitRepo` 记的 `gitWatchCwd` 在 `onStatus("open")`
  时补一次，并顺手刷新那次断线期间错过的变化）。

## 4. 消息模型（Item）

| kind | 来源 | 渲染 |
|---|---|---|
| `user` | 本地插入 / CLI 回显去重；转录回放从 `image` block 取回图片 | 右对齐浅色气泡 + 图片缩略图（点开 `ImageLightbox`） |
| `assistant` | `assistant.content[].text`（一条消息可有多个 text 块，各自成段）或 `stream_event` 增量 | 左对齐气泡 + Markdown（标题/列表/表格/引用/链接/代码块），`streaming` 时显示光标 |
| `thinking` | `assistant.content[].thinking` | 折叠块 |
| `tool` | `assistant.content[].tool_use` + `user.content[].tool_result` | 按工具名分派卡片（Agent/Task 用 `AgentCard`，带子代理状态与「查看对话」） |
| `result` | `result` 消息 | **成功回合不渲染**（耗时/token 已经在回答下面那一行）；出错时显示原因、subtype 与被拒次数，不显示费用 |
| `system` | `system`（非 init/status） | 等宽小字，需清洗 ANSI |
| `error` | 后端 `error` 事件 / 连接关闭 | 红色提示 |

`tool_use` 与 `tool_result` 靠 `tool_use_id` 配对，卡片在结果到达前显示「运行中…」。

## 5. 审批面板

`PermissionPanel` 的按钮**由后端的 `permission_suggestions` 决定**，不要凭空生成：

- 总有「允许」`{allow:true}`、或「拒绝」`{allow:false,message}`；
- 有 `setMode` → 显示「切到 xxx 模式」，同时发一条 `permission_mode`；
- 「编辑后运行」：把 `input` 当 JSON 编辑，回包带 `updatedInput`（后端会透传给 CLI）。
- **`addRules`（「始终允许」）不渲染**，尽管后端仍会给这条建议。它写回的是
  `Bash(<这条命令>:*)` 这类规则，命令一改就又是另一条规则、照样弹审批——实际没人点，
  却给每张卡片多一个要判断的按钮。少弹审批的路径是权限档位 / 沙箱 / 设置里的
  Bash 前缀豁免（`settings.BashPrefixes`），那些都是显式配置、可预期。**别加回来**。

不要把它做成简单的「是/否」——那会丢掉本项目相对 TUI 的增强点。

**正文按「入参形状」渲染，不按工具名**（`lib/toolInput.describeToolInput` 出纯数据，
`components/permission/InputBody` 画）。按工具名写 `switch` 的结果是「来一个工具补一个
分支」，漏掉的那个在卡片上只剩一块 JSON——`Read` 的审批就曾是这样：一个折成三行的
绝对路径夹在引号里。现在只认形状：`plan` → Markdown、`skill`(+`args`) → 技能名、
`command` → 命令区、`*_path` → 可点的文件行、`old_string`/`content`/`edits` →
行级 diff，其余字段按**值的形状**摊（布尔 → 胶囊、数字 → 带单位的一句话、长文本 →
代码块、标量数组 → 一组胶囊、嵌套结构 → 折叠 JSON）。**认不出的字段一个都不丢**。
新增工具不需要动这里；要加的是「形状规则」，不是工具名分支。

**审批卡里的文件路径要能点**：浮层挂在 `MessageList` 之外，所以 `ChatPane` 的审批浮层
必须自己提供 `ToolCwdContext` + `ToolOpenFileContext`（否则路径折不成相对形式、
点了也没反应）。

**卡片只认 `store.perms`**：本机点「允许/拒绝」是乐观删除（`replyPermission`），
在其他设备/标签上做掉的那次由后端广播的 `permission.resolved{request_id}` 触发删除——
两条路都不能省。事件缺失的表现不是报错，而是**卡片一直挂着、一轮里越攒越多**；
`closed` 时整桶清空（进程没了，挂起的审批永远不可能被批准）。

**卡片浮在输入框上方、覆盖对话区**（`ChatPane` 输入区外层 `relative` + 卡片层
`absolute inset-x-0 bottom-full`）：待审批/提问**不参与布局**。占布局高度时，卡片一出现就把
消息区顶上去、正在读的位置跳一下，长卡片（模型提问最多 4 题）还会把输入框挤出屏幕。
四条细节：
- **卡片背景必须不透明**（`PermissionPanel` 用 `bg-amber-50` / `dark:bg-amber-950`，
  卡片内的 JSON 块用 `bg-white` / `dark:bg-black/40`）：它盖在对话之上，`/80`、`/20` 这类
  透明度会让下面的消息透上来，和审批的命令糊成一片（截图复现过：标题与工具输出叠在一起）。
  这条**只约束这块浮层**——对话区里那些贴在自己背景上的浅色块不在此列。
- 卡片层外层 `pointer-events-none`、卡片容器 `pointer-events-auto`：空白处的点击照常落到
  下面的消息上，滚轮在卡片上照样能滚（卡片层自己 `max-h-[64dvh]` + `overflow-y-auto`，
  只为「同时挂着多张卡」兜底）。
- **待审批期间不渲染 `TurnTimer`**（「少女祈祷中 31s」那一行）：卡片会盖住它，露一半更难看；
  而且「有待审批」本身就说明这一轮没结束，那行没有新信息。
- 提问卡片**自己**定高、内部滚动（见下），所以它的边框不会跟着内容滚走；
  卡片层的滚动只为「同时挂着多张卡」兜底。
- 别把它改回「消息区末尾的流内块」：那样底栏要么被容器裁掉、要么把输入框顶走。

**模型提问走另一张卡片**（`AskUserQuestionPanel`，`ChatPane` 按 `tool_name === "AskUserQuestion"`
分流）。它**不是审批**：官方工具表里这个工具的 Permission required 是 No，所以不给「切到某模式」
这颗按钮，标题写「模型提问」。三条不能改的：

- **答案在 `updatedInput` 里**：`{questions: <原样回传>, answers: { [问题原文]: label | label[] }}`
  （`lib/askQuestion.askUpdatedInput`）。只回 `{behavior:"allow"}` 等于没答——模型拿不到任何选择。
  `response` 是整卡级自由回复，带上它 CLI 会替换掉整份 answers，逐题作答时不要用它。
- **逐题拒绝**：`AskDraft.refused` 是每题独立的开关，提交时换成一句占位文本
  （`ASK_SKIP_ZH` / `ASK_SKIP_EN`，按界面语言给）。claude 的 answers 没有空值语义，只能这么
  表达「这题不答」；`allow:false` 的整批拒绝**已删除**——它让人以为只跳过了当前这题（踩过）。
  整批放弃走输入框的「停止」。跳过之后再选选项/写文本会清掉 `refused`（和 DSH 一样）。
- **提交前自检**：每题必须选一项、写非空文本、或明确跳过，否则 `firstUnanswered` 跳回第一道
  未处理的题并内联提示，不发回包；「下一页」只是浏览，不校验。
- **推荐项只加徽章、不预选**：`(Recommended)` / `（推荐）` 去后缀只用于展示，回给模型的仍是
  原始 label；本地预选 CLI 拿不到（它的 idle 超时只提交对话框里已选中的），预选只会误导。

**卡片自己就是「定高 + 内部滚动」的盒子**：`flex max-h-[60dvh] flex-col overflow-hidden`，
头部（含 `1/4` 进度）与底栏 `shrink-0`，中间「题干 + 选项 + 输入框」一个
`dsh-scroll min-h-0 flex-1 overflow-y-auto`。两条约束：
- **单张卡片必须比外层浮层的上限小**（卡片 60dvh / 浮层 64dvh）。卡片如果是被浮层滚走的，
  它的**边框会跟着内容一起滚**，上下边就被裁掉、看起来像「边框被盖住」——踩过两次：
  先做成浮层里的流内块（底栏被裁），再做成 `sticky` 底栏（边框跟着滚）。
- 底栏**不要**再加 `sticky`：卡片内部滚的是中间那块，底栏是 flex 子项，本来就是固定的；
  加了只会和 `overflow-hidden` 打架。
- 「不回答 / 下一题 / 提交」必须永远看得见，所以底栏不能进滚动区；
  题干太长时让它跟着选项一起滚（对齐 DSH 的「问题正文、超长详情和选项共享内部滚动区」）。
- **卡片能收起成一行标题**（`collapsed`，头部右侧的箭头）：收起时只剩「模型提问 +
  题目标签 + `1/N` 页码 + 展开按钮」，题干 / 选项 / 输入框 / 底栏整块不渲染——用户要先
  翻上面的对话再回来答，长卡（4 题）挡着对话没法读。收起**只是渲染**：`progress`
  不动，页码、已选答案、自定义回答展开后原样还在；`max-h` 也跟着失效（收起只剩一行）。

其他要点：单选点一下即自动翻页、「这题不答」也会翻页（回来还能取消）、最后一题停在原地等
「提交」；`Enter` 继续 / `Shift+Enter` 换行，IME 组合期不拦（`nativeEvent.isComposing`）。草稿按 `request_id` 存 localStorage
（`lib/askDrafts`），切对话 / 重载回来还在；提交成功、`permission.resolved`、中断、进程结束
都要清掉。用户配了 `askUserQuestionTimeout` 时卡片顶部提示一句（值来自 `/api/info` 的
`ask_question_timeout`）——**ccweb 不改用户设置**。历史回放交给 `AskQuestionCard`：从 result
的 JSON 里认 `answers`，认不出就折叠显示原文。

## 6. 测试

```bash
cd frontend && npx vitest run      # 全部
npx vitest run src/lib             # 只跑纯函数
npx tsc --noEmit                   # 类型检查（构建也依赖它）
```

要求：

- **`lib/` 下的纯函数必须有单测**：`normalize`（流式去重、tool 配对、ANSI 清洗、
  未知类型忽略）、`diff`（结构化补丁 / old-new 兜底 / null 降级）、`runtime`（base、wsUrl、token）、
  `providerForm`（模型元数据/补丁/强度回落）、`theme`（system 解析/字号夹取）、`labels`（中英）、
  `attachments`（类型/大小/格式化）、`sessionExport`（Markdown 导出）、`newChat`（按元数据判定）、
  `permissionModes`（危险模式标记）、`sidebarView`（偏好合并/手动顺序）、`clipboard`（回退路径）、
  `queue`（入队/上限/删除/编辑保序/中断或出错不自动发）、
  `autofill`、`providerCatalog`、`subagents`、`usage`、`turnChanges`（按轮汇总文件改动：
  同一文件合并、失败/未返回的调用不算、工作区外原样显示）、
  `fnos`（宿主判定三条件/回包归一化）、
  `fnosAuth`（回调页路径 / state 比对 / 回包解析）、`dragImage`（拖影替身）、
  `password`（访问密码复杂度：长度/字母/数字/控制字符）、
  `access`（端口范围 1025–65535）、
  `drafts`（按键存取 / 空正文即删除 / 超长不落盘 / 过期与溢出淘汰 / 搬迁与删除 / 坏 JSON 不抛错）、
  `draftAttachments`（清单按对话存 / 键与 drafts 一致 / 上限截断 / 合并搬迁去重 / 过期）、
  `draftAttachmentStore`（上传/取回/释放/搬迁/丢弃，失败一律不抛错；带进度时走 XHR
  与不带进度时走 apiFetch 两条路语义一致）、
  `AttachmentsSettings`（设置 → 附件：分页 / 搜索 / 单个与批量删除 / 时间与页数纯函数）。
- 右侧栏纯函数（`workspace`）覆盖 statusOfXY、MM 双分组、unified diff 行号、预览类型、
  `pickRepo` 默认选中。
- 对话纯函数（`conversations`）覆盖工作区归属/最长匹配/归档跳过；`labels` 覆盖
  `conversationTitle` 的三级回落；`normalize` 覆盖 transcript 时间戳保留。
- **组件用 Testing Library**，断言用户可见的结果（文本、按钮），不要断言内部 state。
- 改 `normalize` 时先写一个会失败的用例，再改实现。
- 不要写依赖 `Date.now()` 精确值的断言。

### 已知的偶发失败（看到别查，直接重跑）

**`Composer.test.tsx` 的 `@` 文件引用用例大约 12 次跑挂 1 次**，挂的是这两条之一：

- `「从飞牛选择」排在第一行，但默认高亮仍是第一个工作区候选`
- `Tab 进入目录：查询串换成这一层，菜单继续列内容`

症状固定：断言 `inputText()` 得到 `"@"`，期望 `"@src/ "` / `"@src/"`——也就是
**Tab / Enter 那一下落在了「候选还没回来」的空窗里**。

**已经验证过，与业务代码无关**：同一台机器、同一份 `node_modules`，把工作区
`git stash` 之后连跑 12 次**同样是 12 挂 1**（改动版也是 12 挂 1）。所以看到这两条
失败时**不要再去二分定位**——那是白花时间。

根因在 `useMention` 的候选加载（`src/components/chat/useMention.ts`）：
`DEBOUNCE_MS = 120` 的 `setTimeout` + `completePaths` 的 promise，两个异步层叠在
一起；`handleKey` 的 `Tab` 分支在 `rows` 为空时只吞掉事件（`if (!row) return true`），
于是候选恰好没到时 Tab 什么也不做，而测试已经断言完了。用例用
`await screen.findByText("src/")` 等到**菜单有行**，但「有行」不等于「highlight 已落定」
——`setHighlight(initialHighlight(...))` 是同一批状态里的另一个 setState。

**要根治就改测试，不是改实现**：等菜单稳定后再按键（`await waitFor` 断言
`rows[0]` 存在且高亮在 0），或者把 `DEBOUNCE_MS` 在测试环境里调成 0。**别为了让
测试变绿去改 `useMention` 的防抖或 `handleKey` 的吞键逻辑**——那两条都是用户报过
的坑（见 `docs/pitfalls/ui-motion-settings.md` 规则 12 与
`docs/pitfalls/mention-tasks.md`）。

## 7. 常见错误对照

| 现象 | 原因 |
|---|---|
| 每句话显示两遍 | 流式增量与完整消息都被追加了 |
| 工具卡片永远「运行中…」 | `tool_use_id` 没对上，或结果消息被当成纯文本 |
| 新工具显示空白 | 忘了 `GenericCard` 兜底 / 没注册 |
| 部署到子路径后资源 404 | 用了绝对路径，没走 `runtimeBase()` |
| 审批按钮点了没反应 | WS 未连接（`conn !== "open"`），或 `request_id` 传丢 |
| 类型检查报 CSS 导入 | 缺 `src/vite-env.d.ts` |
| 弹窗/下拉在深色主题下跟页面脱节 | 用了 `window.confirm` / `<select>` 等原生控件 |
| 关闭弹窗时整屏「界面出错了」（React #300） | 有 hook 排在 `if (!open) return null` 之后 |
