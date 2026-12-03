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
  lib/diff.ts          Edit 卡片的 diff 构造
  lib/runtime.ts       baseurl / token / fetch 封装
  lib/i18n.tsx         极简双语（useT(中文, English)）
  lib/theme.ts         主题/字号/语言的 DOM 应用与缓存
  lib/providerForm.ts  提供商/模型元数据表单转换
  lib/providerCatalog.ts 预置第三方提供商目录（对齐 DSH 的 pi-ai catalog）
  lib/attachments.ts   附件类型/大小/读取
  lib/queue.ts         待发送（插话）队列：入队/删除/编辑/队首、何时能自动发
  lib/busyEnter.ts     「繁忙时的发送行为」偏好：Enter／发送按钮与 Ctrl/⌘+Enter 各用一档（只存本机）
  lib/shortcuts.ts     应用级快捷键（固定键位）：键位表、物理键解析、浮层/终端/输入法判定（纯函数 + 单测）
  lib/autofill.ts      全局禁用浏览器/密码管理器自动填充（App 挂载时补属性）
  lib/clipboard.ts     复制文本（Clipboard API → execCommand 回退）
  lib/password.ts      访问密码复杂度判定（与后端 authz.ValidatePassword 同一规则）
  lib/access.ts        端口访问的端口范围校验（1025–65535，与后端 settings 一致）
  lib/download.ts      带鉴权的文件下载（fetch → blob → <a download>，token 走头）
  lib/newChat.ts       「新对话」判定（按对话元数据，不是 items 是否为空）
  lib/drafts.ts        输入框草稿（按对话存 localStorage，重进前端不丢；只存正文）
  lib/askQuestion.ts   模型提问（AskUserQuestion）：解析 questions、推荐标记、提交自检、答案编码，
                        以及从 tool_result（人话或 JSON）读回答案并折成逐题问答（纯函数）
  lib/askDrafts.ts     模型提问的作答草稿（按 request_id 存 localStorage，切对话/重载不丢）
  lib/permissionModes.ts 权限档位：两套集合（跟沙箱开关走）、危险模式标记、折算与回落（唯一入口）
  lib/sessionExport.ts 会话导出 Markdown（右上角「更多」菜单）
  lib/sidebarView.ts   左侧栏视图偏好：分组/排序/归档筛选 + 手动顺序（纯函数 + localStorage）
  lib/workspaceExpand.ts 工作区展开/收起状态（模块级快照 + localStorage，两个侧栏实例共用）
  lib/fnosAuth.ts      飞牛路由授权：回调页路径判定、state、回包解析（纯函数）
  lib/dirs.ts          已授权目录页的受保护路径判定（等于/祖先/子路径，镜像后端）
  lib/ooxml.ts         OOXML 公共件：fflate 解 zip、部位路径归一、rels 解析、按本地名找元素
  lib/xlsx.ts          只读 Excel：共享字符串 / 日期格式 / 内联字符串 → 二维表（自写解析）
  lib/pptx.ts          只读 PPT：按页坐标画形状/文字/图片/表格（自写解析，含母版与版式装饰）
  lib/dragImage.ts     手动排序的拖影：自己造一块与行同宽的替身交给 setDragImage
  lib/subagents.ts     从消息流收集子代理（页头计数 / 审批归属，纯函数）
  lib/turns.ts         「轮」的切分与视口所在轮（对话区刻度跳转，纯函数）
  lib/trace.ts         执行轨迹：Item → 逐轮时间线（泳道/段/子代理/事件，纯函数）
  lib/usage.ts         用量换算：上下文/缓存命中/tok/s（只从 CLI 的 usage 派生）
  lib/workspace.ts     文件路径/porcelain 分组/unified diff 解析（纯函数）
  lib/markdownMedia.ts 正文媒体地址解析：`![](路径)` 归一化成工作区相对路径（纯函数）
  lib/highlight.ts     语法高亮（shiki + CSS 变量调色板、语言别名、懒加载语法、预算，纯函数优先）
  lib/conversations.ts 对话归属/最近对话排序（纯函数）
  lib/labels.ts        界面词汇表 / claude 指令中文说明（conversationTitle 等）
  lib/titles.ts        侧栏的消息流投影（items → 每会话一行签名，避免订阅整份 items）
  lib/mcpForm.ts       MCP 表单转换：参数/环境变量的文本互转、校验、一行摘要
  lib/skillsImport.ts  技能导入：从文件/相对路径推断技能名、文件类型判定、名字合法性（镜像后端）
  lib/plugins.ts       插件响应兜底、目录查询串、id 拆分（纯函数）
  lib/fnos.ts          飞牛宿主桥接：目录授权（authorizeUserFile）+ 回包归一化（纯函数部分可测）
  lib/mention.ts       输入框 `@` 引用语法：token 检测/格式化/替换/面包屑（纯函数，对齐 DSH grammar）
  lib/commands.ts      输入框 `/` 指令补全：查询串判定 + 前缀优先排序（纯函数）
  lib/heroDots.ts      新对话页背景人像点阵：base64 位图 → 圆点（覆盖率 8 档，纯函数）
  lib/heroDots.data.ts 点阵数据（**生成物**，由 scripts/README.md 的步骤从一张立绘转出）
  assets/claude-code.svg 品牌图标：左侧栏 / 鉴权页品牌标记 + 浏览器标签页图标（index.html 的 favicon）
  store/useAppStore.ts zustand 全局状态（只做状态搬运）
  store/useSidebarStore.ts 右侧栏数据（文件树/Git/预览，所有 fetch 收敛在这里）
  store/useSkillsStore.ts  设置页技能数据（/api/skills 的列表与正文）
  store/useMcpStore.ts     设置页 MCP 数据（/api/mcp 的列表、探测结果、停用开关）
  store/useSearchStore.ts  内置搜索数据（/api/search 的配置、测试结果、注册状态）
  store/useBrowserStore.ts 内置浏览器运行时数据（/api/browser 的安装/进度/内核可用性）
  store/usePluginStore.ts  设置页插件数据（/api/plugins 的列表/任务轮询/详情）
  store/useDirsStore.ts    设置页「目录」数据（飞牛已授权目录的列表/撤销）
  components/common/   共享 UI 原语：Dialog / SystemDialogs / Select / Menu / Button / Icons / StateDot
                       / Collapsible（折叠块）/ FileIcon（按扩展名给颜色的文件图标 + 文件夹图标）
                       / ErrorBoundary（渲染异常兜底，挂在 main.tsx 最外层）
                       / LoadingDots（首屏加载态末尾三颗依次亮起的点，见规则 11）
                       / Zoomable（ZoomBar + ZoomableImage：图片缩放条与按 zoom 撑开的图）
  components/layout/   Sidebar（工作区/对话列表）/ HoverPreview（悬浮概览外壳）/ ConversationPreview、WorkspacePreview（会话/工作区的概览内容）/ TopBar / TokenGate（访问鉴权页）/ SettingsDrawer（只留导航壳）
                       / AuthCallbackPage（飞牛授权回调页，不挂应用壳层）
                       / FeaturePage（功能区整页视图外壳 PageShell + 模型/插件/MCP/技能四页）
                       / SchedulePage（自动化任务）/ HistoryPage（历史记录）
                       / WorkspaceDialog / ModelsSettings / SkillsSettings / PluginsSettings / McpSettings / SearchSettings / BrowserSettings / DeploySettings
                       / ClaudeInstallPrompt
  components/layout/settings/  设置页分区：GeneralSettings / CliSettings（子代理限制排在最末、常驻会话数与空闲回收）/ DirsSettings（飞牛已授权目录）/ ProxySettings / AccessSettings（TCP 端口与访问密码）/ Section（共用分区标题 + SettingRow/SettingRows 行式设置项）
  components/chat/     ChatPane / MessageList / Composer / bubbles / ThinkingBlock / ModelMenu
                       / MentionMenu（@ 候选菜单）/ useMention（候选拉取、防抖与键盘仲裁）
                       / ImageLightbox（正文图片放大）
                       / UsageStats（轮数 / 总量 / 速度 + 占用环**整块一个按钮**，点开用量弹层）
                       / ResultBar / WorkspacePicker
                       / HeroDotsBackdrop（新对话页背景人像点阵：延迟→渐入→停留→渐出→移除）
  components/tools/    ToolCardHost（注册表）/ AgentCard / BashCard / EditCard / AskQuestionCard（提问回放）
                       / AskReplyBubble（已作答的提问：问题 + 我的回答渲染成用户气泡）
                       / GenericCard（兜底）
  components/permission/ PermissionPanel（按钮由 permission_suggestions 决定）
                       / AskUserQuestionPanel（模型提问：翻页 + 单选多选 + 自定义回答 + 提交自检）
  components/right/    RightSidebar（标签页）/ FilesPanel / GitPanel / TerminalView / SubagentPanel
                       / TracePanel（执行轨迹：轮次总览 + 泳道 + 步骤表）
```

**分层规则**：组件不直接调 `fetch` 或 `WebSocket`；一律经 store / transport；
协议解析一律进 `lib/`，组件只消费 `Item`。右侧栏的 fetch 在 `useSidebarStore`，
终端 WS 在 `transport/terminal.ts`（终端是唯一需要真实字节流的例外）。

## 2. 不可破坏的约定

1. **路径必须经 `runtimeBase()`**。不要写 `/api/...` 绝对路径，也不要用 `import.meta.env.BASE_URL`
   —— 前缀是运行期由后端 `<base href>` 注入的。
2. **`lib/normalize` 的「替换而非追加」不能退化**。流式增量与完整消息是两套数据，
   追加会导致每句话重复显示。
3. **工具卡片必须保留 `GenericCard` 兜底**。工具集会随 CLI 版本漂移，
   禁止硬编码工具清单；新增工具只在 `ToolCardHost` 的 registry 加一行。
4. **未知消息类型静默忽略**，不要 throw —— 协议会演进。
5. **凭据只存 localStorage**（键名 `ccweb-token`；存的是登录会话令牌或环境变量令牌，
   绝不存访问密码），并通过 `?token=` 传给 WS（浏览器限制，无法设头）。
   鉴权页必须先用 `loginAccess` 换令牌再写入：直接把输入存下再刷新，输错只会看到
   「无法连接服务」；密码本身也不能当 Bearer 用（后端只认会话令牌）。
6. **不要用 `dangerouslySetInnerHTML`**。Markdown 渲染走 React 节点（`common/Markdown.tsx`）。
   `index.html` 的启动兜底（白屏自我解释）同样只能用 `textContent`：它显示的是未捕获异常
   信息 / 资源地址，里面可能带着工作区文件名或服务端报文，拼成 HTML 就等于给了工作区内容
   一个在本应用同源里执行脚本的机会（能读走 localStorage 里的 token）。
6.1 **`index.html` 的兜底页要带诊断信息，不只是那句话**。它接住的是 React 卸载整棵树
   之后的那条错误（`ErrorBoundary` 管不到**同步抛在调度里**的异常——`Error: Minified
   React error #185` 就是这一类，症状是整页白屏 + 这张卡片，而错误本身只有一行不可读的
   文字）。所以卡片上有「复制诊断信息 / 展开诊断信息」：调用栈（截断 2400 字）、页面路径、
   **构建标识**、时间、主题 / 字号 / 语言、以及所有 `ccweb-*` 本机偏好。
   三件事不能改回去：
   - **`ccweb-token` 绝不出现在诊断里**：它能直接换到访问权，而这段内容会被截图、粘贴；
   - 构建标识来自 `%CCWEB_BUILD_TAG%`（`vite.config.ts` 的 `define` 注入，见
     `import.meta.env.CCWEB_BUILD_TAG`），回答「跑的是哪一次构建」；Vite 没替换时显示
     「未标注」而不是把占位符当版本号报出去；
   - 复制要带 `execCommand` 回退：局域网 HTTP 不是安全上下文，`navigator.clipboard` 常常
     不可用（与 `lib/clipboard.ts` 同一套）。
   为什么只能在这一层做：模块 404 时页面是白的，那时没有任何模块级代码可跑，所以这段
   脚本必须在模块加载**之前**就成立，占位符也必须走 html 替换而不是 `import.meta.env` 读取。
6.2 **偶发白屏要靠取证版定位**（`make diag`，`CCWEB_DIAG_BUILD=1`）。生产包把函数名与
   组件名都压掉了，`#185` 的栈只剩 `index-abc.js:2626:7`，只能看出「在 react-dom 里抛的」。
   取证版不压缩 + 生成 sourcemap，同一份代码抛出的栈里带 `MessageList`、`Composer` 这些
   真名字。**它绝不能当正式包发**：`dist` 从 4.4M 涨到 16M，而且 `.map` 里是完整源码、
   后端又把 `assets/*` 缓存成 immutable 一年——任何能访问前端的人都能下到它。
   拿到栈立刻 `make release` 覆盖。

7. 用户可见文案走 `useT()`：`t("中文", "English")`；默认中文，测试未挂 Provider 时也是中文。
   新增文案不要只写中文。
7.1 **自定义的 `:hover` 规则要包 `@media (hover: hover)`**（`styles.css` 的 `.side-row:hover`
    已经这么做）：触摸屏点一下之后 `:hover` 会一直挂在那一行上，背景停在「悬停」态，
    直到点别处才消——看起来像选中了。Tailwind v4 的 `hover:` 变体默认已经包了这个媒体
    查询，手写的 CSS 不会，新增时自己补。

8. 主题由 `<html data-theme="light|dark">` 决定，Tailwind 的 `dark:` 已绑定该属性；
   禁止再用 `@media (prefers-color-scheme: dark)` 覆盖设计令牌。
   **主题偏好只存浏览器**（`ccweb-theme-pref`，`lib/theme.ts` 的 `themePreference` /
   `setThemePreference`），不进 `settings.json`：设置页切主题不调后端，`applyPreferences`
   也绝不读 `settings.theme`。`index.html` 的启动脚本读同一份缓存，避免闪白。
9. 强调色是陶土色 `#D97757`，统一用 `bg-brand/text-brand/border-brand`。
10. 移动端输入区必须保留 `env(safe-area-inset-bottom)`；设置页底部操作栏同样要留安全区。
    **凡是移动端落在屏幕最下沿的一条横栏都要留**：输入卡、设置页底部按钮行、侧栏底部
    操作区，以及 `TerminalView` 的终端状态底栏（`pb-[calc(env(safe-area-inset-bottom,0px)+4px)]`
    + `md:pb-1`）——它贴着屏幕下沿，不留的话 Home Indicator 直接压住「已连接 / shell / 目录」
    这行字（iPhone 上截图复现过）。`env()` 在桌面端为 0，别靠 `@supports` 猜。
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
    **`/` 补全与 `+ → 指令` 是同一份 `commands`，不能各自过滤**：菜单本身就是「这个会话
    有哪些指令」的答案，`/` 侧截断（曾经 `.slice(0, 8)`）会让人以为某条指令不存在，而
    `+` 菜单里明明有。匹配与排序在 `lib/commands.matchCommands`（前缀命中优先于子串命中，
    空查询给全部）；`↑↓` 选、`Enter` 填入、`Esc` 只关这一次，`Tab` 不拦（这里没有下钻）。
    **技能与内置指令分成两段**（`lib/commands` 的 `commandKind` + `sortSkillsFirst`，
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
    分组**只改顺序、不改集合**：前缀命中仍然优先于子串命中，每组内部保持 CLI 给的顺序，
    所以「敲 `/co` 找 compact」的行为不变；只有一段候选时**不画**分段标题（多一行标题
    只是白占高度），分段标题同时给到 `ul` 的 `aria-label`（读屏拿不到那行视觉标题）。
    高亮按**名字**记而不是下标——敲字会让列表变短，下标一挪就落到别的指令上。
    **列表只许纵向滚**：`overflow-y-auto` 单独写时另一轴会被 CSS 算成 `auto`，长
    `argumentHint`（`[...]` 那种）一超宽整块列表就横着滚，必须显式
    `overflow-x-hidden`。行内是「指令名 `shrink-0` 永不截断 + 参数提示与说明
    `min-w-0 truncate` 吃剩余宽度」，不要给说明写死 `max-w-[55%]`——两段一起超宽时
    只会把文字推出可视区。
    **桌面截图要能直接 Ctrl+V**：textarea 的 `onPaste` 用 `lib/attachments.clipboardFiles`
    取文件（优先 `items.getAsFile()`，Safari/部分 Linux 的 `files` 是空的），有文件才
    `preventDefault`——纯文本粘贴必须原样交给浏览器。读成附件的路径与「+ → 本地文件」共用
    `addFiles`（同一套类型/单文件/10MB 总量校验）；截图常常没有文件名，用
    `withPastedName` 补成 `clipboard-<时间>.png`，别让附件芯片和模型看到的附件名变成空白。
    **附件里的图片缩略图是按钮，点开走 `ImageLightbox`**（同一份 `attachmentDataUrl` 拼
    data URL；内联图片没有工作区路径，所以不挂「在右侧栏打开」）。预览状态只存附件 id，
    从 `files` 里派生：删掉这条附件、或发送后 `files` 清空，预览自动关闭，不要另存一份快照
    自己记着关。非图片附件不摆预览按钮（点了只会看到一个文件图标）。
    **发出去的图片在用户气泡里直接显示，并可点开预览**（对齐 DSH）：`store.sendPrompt`
    用 `userBubblePayload` 把附件拆成两半——图片进 `UserItem.images`，其余仍是正文里的
    「附件：名字」；`UserBubble` 画缩略图（按钮 → `ImageLightbox`），只发图片时正文为空。
    回放转录走 `lib/normalize` 的 `userImagesOf`：从 user 消息的 `image` block 取回
    同一批 base64 字节（没有文件名，补 `image-N.<ext>`），**只认 base64**——`source.type
    === "url"` 不内联（那会让界面去第三方拉图），退回一行「N 个图片/PDF」占位；认不出字节的
    image block 也必须保留这行占位，否则「只发了图」的消息回放时会整条消失。
    去重同样要认这种情况：只发图片时本地与回显的 `text` 都是空串，靠「两边都有 images」判定。
13. **右侧栏是「开始页 + 标签页」**：没有标签时显示开始页——工作区文件 / Git /
    执行轨迹 / 新建终端四张卡片，**不要自动打开「文件」标签**；栅格用**容器查询**（`@container` +
    `@min-[21rem]:grid-cols-2`）而不是视口断点：右侧栏宽度是拖出来的，与 viewport 无关，
    窄了排成一列，否则描述会被折成「浏览工作区文 / 件」这种断字。描述仍要短到一行放得下；
    点卡片才开标签。顶部一排标签（文件 / Git / 轨迹 / 每个终端各一个），
    标签自带 × 关闭；文件、Git 与轨迹是单例，终端每次都新建（上限 8，标签名 `bash`、`bash 2`…）。
    **轨迹标签不新起数据源**：`TracePanel` 只消费 `items[activeId]`，经 `lib/trace.traceTurns`
    折成「一轮一条时间线」。三条口径别改（详见根 AGENTS 4.5）：模型请求的落盘判定要把
    `tool_use` 算进去、工具耗时认 `ToolItem.doneAt`（不是 `ts`）、段间空隙**不填**。
    时间轴的分段用 `layoutLane` 排行：顺序的工具挤一行，只有真正并行的调用才另起一行。
    顶部 `+` **直接回到开始页、不弹菜单**（`active === ""` 就是开始页；开始页里自己不显示
    这颗按钮）。**它必须待在标签横向滚动区的外面**（固定动作区，与分栏 / 全屏并列）：
    终端一多标签条会滚出去，`+` 跟着滚走就再也回不到开始页了。开始页是盖在标签面板上面的一层，**标签面板照旧只隐藏不卸载**：
    终端里挂着 PTY，卸载等于杀 shell；关标签才结束进程。
    不要再加「启动页 + 返回」式的切换。**标签状态按 cwd 落盘**（`lib/rightTabs.ts`，
    `ccweb-right-tabs`）：刷新页面 / 移动端重进前端是整棵子树重新挂载，「关掉只隐藏不卸载」
    管不到那一次，不接存档的话刚开的一排标签全没了。换工作区不接旧存档；终端只恢复标签位
    （PTY 已随刷新结束，恢复出来是新 shell，序号接着存档里的最大值往下编）；子代理标签按
    当前对话过滤，但**当前对话还不认识时先留着**（刷新那一刻 bootstrap 是异步的，`activeId`
    还是空串，按「没有对话」丢掉等于永远恢复不出来，该收的由切对话那条 effect 收拾）。
    存档是不可信输入：id / 标题按 `kind + pane` 重建，份数与终端数量夹在合法区间。
    Git 只拉不推（`/api/git/pull`，`pull --ff-only`），
    拉取**直接执行、不弹确认**（成功安静刷新，失败由面板顶部错误条说明原因）。
    **Git 状态不自己轮询**：面板可见时 `watchGitRepo(cwd)` 在系统通道上发 `git.watch`，
    后端变了就推 `git.changed`，由 `useSidebarStore.gitChanged` 刷新状态/分支/历史；
    切走标签或卸载时 `watchGitRepo(null)` 退订（后端会跟着停掉轮询）。
    **看得见才订阅**：页面在后台（`document.hidden`）退订、回前台补订并补刷；
    功能区整页视图盖住侧栏时（侧栏只是 `display:none`）由 `App` 传 `visible={view === null}`，
    `GitPanel` 的 `active` 与它相与——否则没人看也在 NAS 上每 3 秒跑一次 git。
    **文件/目录行的「更多」菜单有「引用到对话」与「下载」**：引用只调
    `useAppStore.requestMention(绝对路径, "file"|"dir")`（带单调 `seq`；同一条点第二次
    值没变，没有 seq 就重放不了），格式化与插入由 `Composer` 负责（`mentionPath` 按会话
    cwd 折成 `@相对路径`，cwd 外保留绝对）；下载用 `lib/runtime.fsDownloadUrl` 拼地址，
    再按类型选 `lib/download` 的入口：**文件走 `downloadFromUrl`（fetch → blob →
    `<a download>`）**，超 256MB 的文件与目录的 zip 走 `downloadInFrame`（隐藏 iframe）。
    **绝对不要让顶层锚点导航到下载地址**：在飞牛 App 的 WebView / 宿主 iframe 里那是一次
    页面跳转，应用页面被顶掉、WS 跟着断开重连（踩过）。`<a>` 也带不上 Authorization 头，
    token 只能放 query；blob 路径不会把大文件读进内存（超限自动退回 iframe），
    目录仍由后端打包成 zip，前端不自己遍历。
14. 文件树/Git 面板的所有请求走 `useSidebarStore`；路径使用后端返回的 POSIX 相对路径，
    不要自己拼绝对路径。切换工作区由 `RightSidebar` 统一 `setCwd`，子面板不要重复调用。
15. Git 的 `MM` 文件必须同时出现在暂存与更改两组，各自用本侧行数；不要把两侧相加。
    `lib/workspace.ts` 的 `groupChanges` 是唯一分组入口。
16. **对话 id 是稳定 UUID**：新建由后端生成并同时用于 `--session-id`；打开旧对话必须
    `POST /api/session {resume:id}`，不能用 ensure/create 顶替。localStorage 的
    `ccweb-active-session` 存的就是这个 id。
17. **打开对话先回放 transcript 再连 WS**：`--resume` 不会回放历史；`openConversation`
    会读 `/api/history/transcript` 并用 `applyCLI(items,line,timestamp)` 折叠。
    **「要不要回放」只认 `hydrated`（本次页面生命周期里这个 id 回放过没有），不要看
    `items[id]` 是否为空，也不要用对话元数据（`messages` / `title`）预判**：
    - 另一台设备上正在跑的对话，本机列表可能还是旧的（`messages: 0`、`title: ""`）；
      用户点开它时 WS 的几条实时帧又能让 `items` 立刻非空。两种短路都会把**整段更早
      的历史**跳过去——界面上只剩进入之后的内容，标题也退回「新对话」（标题是从
      `items` 的首条用户消息推出来的），只有刷新整页才恢复（store 重建 → 重新回放）。
    - 合并用 `mergeReplayed(next, items[id])`（转录为主、本地更晚的条目接在后面），
      所以「重复回放会叠成两份」的前提已经不存在了；真没有转录时后端回 404，
      一次请求的代价远小于丢一段对话。
    **转录与 `POST /api/session` 并行，不等 claude 拉起**：`--resume` 要 spawn 子进程再等
    `initialize` 握手，冷启动几秒里只回放历史会让人盯着「正在启动 Claude…」看空屏；转录是
    磁盘上的 jsonl，跟进程无关（会话起不来的 catch 分支早就是这么做的）。顺序仍是
    「历史与进程并行 → 两边都落定 → 再 `connect`」，WS 连接排在后面，实时事件不会插进
    回放中间。`openConversation` 的第三个参数 `onHistory` 在历史铺好（含「本地已有 items」
    与「没有转录」两种立即返回）时触发一次——历史记录页靠它先收起自己，让用户在对话区
    看历史、子进程在后台继续握手。
    **首次连上「正在跑」的会话要重读一次转录**（`refreshHistoryAfterAttach`）：
    回放读的是 t0 的磁盘快照，`connect` 是握手之后（t1）才建立的，t0..t1 之间 CLI
    产生的内容既不在快照里、也没有水位可补（第一次连上只对齐序号）。表现就是
    「少了几条思考 / 工具」。只在 `info.state === "busy"`（或快照带 `busy`）且本次
    确实回放过（`hydrated`）时做：空闲会话的转录早就写完了，重读是浪费。
    重读窗口期间到达的实时事件先压进 `pendingLive`，读完后只放行 `seq > floor`
    的那些——`seq <= floor` 的内容已经在刚读到的转录里，再应用一遍就是重复。
    **顺序是「先冲缓冲、再合并转录」**（`settleBuffered` → `mergeReplayed`）：压着的
    那段时间正好是两边的交汇点，`mergeReplayed` 在交界处按内容去重（工具卡片比
    `tool_use_id`，助手正文/思考比「逐字相同 + 时间接近」）。反过来先合并再把缓冲冲进
    store 就没有交汇点了，`applyCLI` 只按内容块重建、不跟已有历史比——同一条回答会
    显示两遍（有回归用例）。`settle` 在这里必须是 **false**：会话还在跑，此刻的流式
    气泡是正在进行的那条消息，收掉它会让正文在完整版本顶上来之前先闪一下空白。
    **顶部那条横条只在「真的连不上」时出现，自动重连期间一条都不画**：
    自动重连（`connecting` / `reconnecting`）最多 3 次、合计不到 4 秒（`SESSION_RETRY`），
    这段时间输入框提示已经写着「正在重连…」。横幅是 `flex` 列里 `shrink-0` 的一行，
    插进去会把 `flex-1` 的消息区压短、消失时又长回来——手机切一次网络、进程重启一次，
    界面就上下抖一下，而用户并没有任何可做的事。所以只有两种结局出**红条 + 重连按钮**：
    `failed`（自动重连用尽）与 `closed`（进程结束 / 主动断开）。`closed` 立刻显示，
    `failed` 过 `CONN_BAR_DELAY` 才显示（重连成功后同一帧里收起，不闪）。
    **重连成功失败都不弹 toast**：红条已经在说同一件事，两条并列只是同一句话两遍。
    **重试次数有限**：无限退避的代价是「界面一直转、用户永远不知道它是不是真的连不上」；
    用尽之后必须停下来把结论（红条 + 重连按钮）交出去，等下一次用户动作或网络恢复
    （`retryNow` 在放弃之后会重新给满一轮预算，没放弃时不清零——否则切前台就把上限续上了）。
    **系统通道（`/ws` 不带 id）反过来不设上限**（`SYSTEM_RETRY`，退避放到 10 秒）：它跟
    对话无关，长期离线之后必须自己接上，否则更新提示与别的设备新建的对话永远收不到。
    **同一套判据要贯穿所有「还在重连吗」的旁路**：输入框提示（`Composer` 的 `connLost`）
    在 `failed` / `closed` 时改口成「点上方『重连』重试」；`waitForOpen` 见到 `failed`
    立刻返回而不再空等超时。少一处，用户就会在「连接已经不会自己好了」之后还继续
    等一句假话。
    **「没有连接」不等于「正在重连」**（`conns[sid]` 缺席 = `idle`）：有一种对话压根
    不会有连接——cwd 不在任何授权工作区里（测试期留下的会话、工作区被移除之后的历史，
    也就是侧栏「其他对话」那一组）。`POST /api/session {resume}` 对它们必然 403
    （后端 `ensureCwdAuthorizedReal`），进程没起来，于是既没有 WS 也没有红条，
    界面只剩一句永远在说的「正在重连…」，用户既等不到也点不到任何东西（截图复现过）。
    现在这条结论落在 `store.blocked[sid]`（`{cwd, text}`）：
    - **判据来自后端那句 403**（`lib/conversations.UNAUTHORIZED_CWD_MARKER` 认
      「目录未授权」），**不要自己看 `workspaceFor(conv.cwd) === ""` 推**：没有工作区
      列表的部署（老配置 / 单测装配）里后端是放行的，前端自己推会把那种部署下每一条
      对话都判成未授权。历史照旧回放（与「会话起不来 ≠ 历史读不到」同一条）。
    - 对话区出**黄条 + 「添加为工作区」**（`ChatPane` 的 blocked 分支），输入框提示
      直接用 `blocked.text`（`Composer` 的 `connHint`，它优先于 `connLost` /
      「正在重连…」两档）。**不自动登记工作区**：这是用户自己删掉或从没授权过的目录，
      点开一条旧对话就把它加回白名单等于绕过他的意图，按钮才是最清楚的问法。
    - 按钮走 `store.authorizeWorkspace`（探测可写 → 写不进去才请飞牛授权 → 登记），
      历史记录页那条「未授权目录自动添加授权」用的是**同一份**；两个入口各写一套的话，
      「什么时候会弹飞牛授权页」迟早两边不一致。成功后 `openConversation` 撤掉
      `blocked` 并照常 resume。
    **只有「当前那条 socket」的 onclose 才驱动重连**：重连之前那条迟到的 onclose 会在
    新连接已经 open 之后到达，那时再生一轮的话，`openSocket` 会把活着的 socket 覆盖掉
    （泄漏一条连接、心跳也跟着停）。
18. **列表标题**走 `conversationTitle(自定义标题, items, locale)`：自定义 > 首条用户消息 >
    “新对话”。不要用目录名当空对话标题。
    **但标题的权威来源在列表接口里，不在本机的 `items`**：`/api/conversations` 的 `title`
    由后端 `history.List` 现算（转录里的 CLI 标题行 > 首条 user 消息 > 文件名），所以
    另一台设备即使从没打开过这条对话，侧栏也能显示标题。前端只在 `c.title` 为空时才
    看 `items`。
    后端在**首条消息落盘**时就会广播一次 `conversations.changed`（`watchFirstTranscript`
    的探针），不等回合结束——长任务跑几分钟，那期间别的设备不能一直停在「新对话」；
    回合结束那次（`pendingTurn`）只是兜底。
19. **归档/删除后**要刷新对话列表；删除是不可撤销的（后端会结束进程并删掉磁盘上的转录），
    确认框必须写清这一点。归档相反：它不动转录。
    **历史记录页支持多选删除，但刻意没有「全选」**（`HistoryPage` 的 `selecting`/`selected`）：
    每一条都是磁盘上一份不可恢复的转录，「全选」会把「清理几条」变成一次手滑删掉整个
    工作区的历史。要批量删就一条条勾，页头按钮上写的数字必须等于眼睛看到的勾——
    所以**搜索筛掉的条目要从选择里摘掉**（否则用户会删掉此刻根本看不见的对话）。
    多选态下行内那两颗固定按钮（归档 / 删除）整组隐藏，右键菜单也不弹：删除已经在页头，
    同时可点只会误触。走 `store.deleteConversations(ids)`：**逐条串行**复用
    `deleteConversation`（每条都要等后端 `Manager.Close`，并发没有收益），而且**落点只算一次**
    ——先切到名单外的下一条再逐条删，否则每条都会各自挑一次「下一条」，挑出来的可能也在
    名单里，等于白起一个进程再删掉。有失败就**停在多选态**，不谎报全部删掉。
    历史记录页底部那块「残留转录」（`OrphanTranscripts`）是**升级兜底**，不是常驻功能：
    老版本的删除只写墓碑不删 jsonl，那些残骸没有任何入口能清掉。**一条都没有时整块
    不渲染**；它是历史页里唯一会自己发起请求的块（`/api/conversations/orphans`），
    拉不到就当作没有（不为它弹红条——兜底入口报错比不显示更像故障）。
    当前对话被归档时**回到「新对话」页**（`setActive(null)`，localStorage 的
    `ccweb-active-session` 一并清掉），**不要**自动打开同工作区的下一条：那个「下一条」只是
    按最近活跃猜的，用户归档完想停下时却被拉进另一个对话、又起一个 claude 进程。
    删除当前对话仍打开该工作区的下一条（没有就空态）——删除的意图是「继续干活」。
    **已归档的对话禁止点进去**（对齐 DSH：归档 = 从当前视图收起）：侧栏行与历史记录行
    都先看一眼 `c.archived`，命中就 `showToast(「需要先取消归档」)` 并 return，**不要**打开
    对话（历史记录页在「全部 / 仅已归档」下会列出这些行，正是误点的来源）。
    行尾那颗「取消归档」按钮不受影响——它就是用户该走的那条路。
    **归档/取消归档是乐观更新**（`archiveConversation`）：先就地改那一行的 `archived`、
    归档当前对话时立刻 `setActive(null)`，PATCH 在后台发——回包后面那次
    `refreshConversations()` 是全量重建（旧实现要重扫每份转录，NAS 上秒级），等它等于让
    一次勾选卡住一屏。所以列表重建改成 `void`（不挡交互），失败时**只回滚那一行**并报错；
    归档当前对话失败时还要把 `activeId` 放回它（只在没人抢先切走时），否则用户停在一个
    空的「新对话」页上、原来那段对话不见了。删除同理但不需要回滚：它清掉的是整条对话。
    **归档一条还有活在跑的对话要先问一句**（对齐 DSH 的 `archive.confirm`）：
    归档在后端等价于 `Manager.Close`——进程被杀，这一轮连同工具、子代理、后台命令一起
    作废，而且**不会自动继续**。确认框在 **store** 里（`archiveConversation`），不在三个入
    口各写一份：① 本机状态判得出来（`lib/conversations.localArchiveBlockers`：`state ===
    "busy"`、挂起审批条数、`liveTasks`）就当场 `askConfirm`，确认后带 `force` 发——
    不必先发一次注定被拒的请求，`Manager.Close` 要等进程真正退出，那个往返不便宜；
    ② 本机判不出来（那一轮挂在别的设备上、状态还没同步）时照常发，后端回
    **409 + `code: "conversation/active"` + `activity[]`** 兜底，这时先回滚那次乐观更新、
    再把清单问给用户。`ApiError` 带着 `status`/`body` 就是为这条路径加的——只凭
    `message` 分辨不出「要确认」与「真失败」，前者不该报红字。
    判据**不包含 `starting`**：那一轮还没开始，手里没有东西可丢（后端同一档）。
    文案由 `archiveWarning` 从清单生成，**必须写明「被停掉的工作不会自动继续」**——
    用户以为取消归档就能接着跑的话，回来看到的是一轮没有 result 的半截对话。
    空闲对话静默归档（它就是「从当前视图收起」，问一句纯属挡路）。
    **归档还要丢掉这条对话的待发送队列**（`dropArchiveQueue`）：进程都没了，自动发送
    只由「本轮正常结束的 result」触发，那几条再也不会发出去——留着的话取消归档重开时
    会看见一屏从没发出去的旧消息。丢掉时 `showToast` 说一声，不能静默消失。
20. **添加授权目录：能读写就不申请授权**。应用以独立应用用户运行，用户能浏览不代表
    claude 能读写，所以提交前先 `probeDir(target)` → `POST /api/fs/access`：`writable`
    就直接登记（应用自己的数据目录、已授权共享、刚建的空文件夹都是这种），不再弹飞牛
    确认页。`writable=false` 才走飞牛 `authorizeUserFile(path)` 补 ACL（前端宿主桥接，
    后端 `trim.file.*` 只能查/删，不能授权），授权被取消/报错就不许登记工作区；探测
    本身失败按未授权处理，拿不到宿主（直连端口、`make dev`）才降级放行。
    不做版本分流：不按飞牛 App / 系统版本换通路。
    「选择飞牛目录」是 `pickUserFile`（挑选即授权）：挑完只在弹窗里进入该目录，
    不自动登记 / 关弹窗 / 进新对话，登记仍由用户点「添加」；「新建文件夹」
    走 `mkdirDir` → `POST /api/fs/mkdir`。工作区行的「更多」菜单只有重命名 / 在文件夹显示 /
    删除工作区三项（外加按工作区分组时的上移 / 下移，见规则 23），别把会话菜单的
    归档/结束进程混进去。
    **弹窗里的「已授权目录」是唯一入口**：打开时现查一次飞牛授权列表（`useDirsStore.load` →
    `GET /api/dirs`），把旧「快捷入口」并进来——芯片 = 飞牛授权目录 ∪ 已登记工作区（按路径去重），
    点一下就是进入该目录。**不要再单独摆一行「快捷入口」**：同一目录会出现两块芯片，
    用户分不清哪个才是「已授权」。
    **这一栏只做跳转，没有任何删除入口**：撤销授权是「设置 → 目录」的事；应用自己的安装目录
    （ClaudeCode）也在列表里，在这里顺手删掉等于自断手脚。移除工作区仍然走侧栏工作区行的菜单。
    当前路径只认顶部输入框，**底部那行只读路径、以及「上一级」行右侧的父路径都删掉了**
    （重复信息，完整路径留在 `title` 里悬浮可见）。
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
22. **危险权限模式必须标红 + 二次确认**：`dontAsk`（不询问）与 `bypassPermissions`（跳过权限）
    会让命令不经审批直接执行，误点一次就已经跑完了。`lib/permissionModes.ts` 是唯一判定入口，
    下拉选项带 `danger`（触发器与菜单项都变红），切换前用 `askConfirm` 弹一句人话说明。
    新增设置权限模式的入口也必须走同一套。
    **权限模式菜单没有「空模式」**：`""` 与 `default` 在 CLI 侧等价（不传参数就是 default），
    以前并排列出「标准模式 / 默认模式」两项，既重复、选中空值还会让后端报「mode 为空」。
    **列哪些档位由沙箱开关决定**（`permissionModesFor` / `sandboxModesUsable`，见根 AGENTS
    4.27）：沙箱开着时是「仅查看 / 工作区内修改 / 计划 / 完全权限」，关掉退回原生那五档。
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
    没有活着的进程（新对话 / 会话已结束）时，切换既写进 `settings.permission_mode`
    （「设置 → CLI」的「默认权限」，建会话时生效）、也 `PATCH /api/conversations
    {permission_mode}` 落这条对话的记录（让它按这一档重开）；只写前者等于把这一页的
    选择变成全局默认。**那一行在「设置 → CLI」页、紧挨着命令沙箱**（档位集合由沙箱
    开关决定，两行分开摆会让人在一个页签里找不到另一半），不在「通用」页。
    **切换动到沙箱时要重开当前这条会话**（`sandboxProfile` 指纹变了才算）：沙箱是进程
    启动参数，只发控制请求的话界面写着「仅查看」而进程仍能写。重开前要等那个 PATCH
    的回包，否则后端按**旧记录**把进程拉起来。
    **设置页那颗「命令沙箱」开关同理，但它动的是全部存活会话**（
    `store.applySandbox` → `POST /api/sandbox/config`，后端 `restartAllSessions`）：
    一个设置页开关写得比对话里那一档更"轻"没有道理——`saveSettings` 只写盘的话，
    界面写着「关闭」而正在跑的那几条照样免审批跑命令，而且权限菜单已经掉回原生那套，
    屏幕与进程说的相反。`CliSettings.changeSandbox` 先 `askConfirm`（说清重开几个、
    这一轮会中断），一条会话都没在跑时不问；部署页「安装」成功后也走它（有会话时同样
    先问，取消就只留着依赖装好、沙箱仍关着）。见根 AGENTS 4.27。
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
24. **回合进行中的消息走「待发送」队列，不许直接写 stdin 之外的地方**（`lib/queue.ts` +
    `store.queued`）：插话要带 **`priority: "now"`**（`sendPrompt` 的第 4 个参数）——只写裸
    user 帧的话 CLI 按默认的 next 处理，要等本轮工具收尾，看起来跟排队一样（「插话没生效」
    就是这么来的）。**忙时 Enter / 发送按钮投递哪一档由「繁忙时的发送行为」决定**
    （`lib/busyEnter.resolveBusySubmit`，设置 → 通用里那一行，对齐 DSH 的 composer-enter）：
    Enter 与右下角发送按钮**共用偏好那一档**，`Ctrl/⌘+Enter` 永远用**另一档**。默认
    「排队发送」＝按 Enter 只调 `onQueue`（草稿清空，消息进输入框**上方**的待发送面板）、
    `Ctrl/⌘+Enter` 才是 `onSend`（立刻插话）；切到「插话发送」后两个手势互换。偏好只存本机
    （`ccweb-busy-enter`，`lib/busyEnter.ts`）＋跨标签页同步，不进 `settings.json`。空闲时按
    Enter / 发送按钮就是「立刻发」，只有队列里还压着暂停的消息时才排在队尾（否则新消息会
    插到前面那条之前；`enqueuePrompt` 在主手势入队后马上发队首，顺序不变），`Ctrl/⌘+Enter`
    永远**越过队列**直接发。面板每条**点正文就地展开
    编辑框**（Enter 保存 / Shift+Enter 换行 / Esc 取消，`lib/queue.updatePrompt` 保持位置；正文与
    附件都清空等于删掉，附件可逐个移除）、右侧垃圾桶直接删（编辑态里也有「删除」）、可用右侧箭头立即发。编辑态要调
    `onEditingQueued(qid|null)`：store 会**按住自动发送**（`editingQueuedId`），编辑结束后补发——
    不按住的话这一轮结束时会把改到一半的旧文本发出去。
    **进行中且有草稿（`hasDraft` = 正文或附件非空）时，右下角主按钮必须是「发送」，中断缩成
    旁边的 28px 小圆钮**：手机键盘的回车是换行，只给中断就等于没法插话；草稿清空后再换回单一中断。
    主按钮的 `aria-label` / 悬停说明跟着偏好走（「发送并排队」/「发送并插话」），点它等同于
    按 Enter——两处走同一个 `resolveBusySubmit`，不要各判一套。ChatPane 底栏那行操作提示同理。
    **触屏上提交成功之后要收起软键盘**（`Composer.submit` 清完草稿后 `el.blur()`）：
    消息已经交出去了（直接发或进待发送队列），键盘还占着半屏，挡住的正是刚发出去那条与
    随后的回复；桌面上不能 blur——按 Enter 之后接着打下一句是常态，收掉焦点还得再点一次
    输入框。判据是**指针精度**（`lib/pointer.hasTouchPointer`，`(pointer: fine)` 的反面）
    而不是宽度断点：平板横屏够宽，但仍然是触屏、一样是软键盘。
    **发送失败（草稿保留）与 sendBlocked 时不动焦点**：那是「还没发出去」，收键盘等于
    让人重新点一次才能改。编辑待发送那一条的编辑框不在此列——它按 Enter 是保存，不是发送。
    投递时机由 store 决定：**只有「本轮正常结束的 `result`」发队首**（判定在
    `lib/queue.shouldFlushAfter`），被中断/出错时留在队列里；`session.state ready`、切对话、
    重连都**不**触发——那会在用户按 Esc 之后偷偷把消息发出去。队列跟着对话走（`queued[sid]`），
    上限 `MAX_QUEUED`（8 条，附件是 base64 常驻内存），只在内存里、刷新即丢。
    **输入框草稿相反**：正文按对话存 localStorage（见规则 30），重进前端还在。
25. **首屏只留壳层，重的面板按需加载**：`App.tsx` 对 SettingsDrawer / RightSidebar /
    WorkspaceDialog / FeaturePage 一律 `lazy()` + `Suspense`，不要改回静态 import——
    这几块占了首屏包体的一半（实测主 chunk 604 KB → 382 KB，gzip 173 KB → 118 KB）。
    模态用 `useLazyMount`：**首次打开才挂载，之后保持挂载**，关闭再打开不会丢表单状态。
    **所有 hook 必须在 `if (!open) return null` 之前**：关闭时组件仍挂载、只是早返回 null，
    少渲染一条 hook 就是 React #300（「Rendered fewer hooks than expected」），
    用户看到的是整屏「界面出错了」。`WorkspaceDialog` 踩过一次，有回归用例钉住。
26. **设置页的导航在移动端是横向滚动条**（桌面是竖列）：七项在 360px 宽里放不下，
    切页签后把当前项 `scrollIntoView({ block: "nearest", inline: "nearest" })` 滚进视野
    （对齐 DSH 的 navCell）——从侧栏「有更新」直接落到「部署 / 访问 / 关于」时，
    选中项可能整颗在屏幕外，用户看不到「现在在哪一页」。调用前判一下 `scrollIntoView`
    是否存在（jsdom / 老 WebView 没有）。
    **设置页按页签懒加载**：`SettingsDrawer` 只剩导航壳（外壳是
    `settings/SettingsSurface.tsx` 的 `SettingsSurface` + `SettingsPane`），每页在自己首次
    被访问时挂载（`visited` 集合）并动态 import。各页 `useEffect` 一挂载就发请求，全部常驻
    会让「打开设置」变成一次并发拉取。
    新增页签照这个模式加，不要写成「全部渲染 + hidden」。
    `Section`（分区标题 + 说明）统一在 `settings/Section.tsx`，不要再在页面里各写一份。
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
    - **不要再改回「居中弹窗 + 复用设置几何」**：弹窗会盖住对话区，还要先关掉才能接着干活。
    - **滚动归谁必须交代清楚**：`PageShell` 默认的 body 自己滚；自己管布局的页
      （`bodyClassName={SETTINGS_PANE_FLEX}`：模型 / MCP / 技能）拿到的是**不带滚动**的
      满高 flex，页面必须自己指定一个滚动容器（模型页与 MCP 页是正文那一层
      `dsh-scroll min-h-0 flex-1 overflow-y-auto`）。
      技能页是两栏：桌面让左栏与 textarea 各滚；**移动端是单列**，列表长过一屏、
      编辑区又在它下面，所以滚动落在页根节点（`overflow-y-auto` + `md:overflow-hidden`）。
      以前根节点不滚、列表那层又是 `shrink-0`（高度等于内容、永远没有溢出），
      结果是**手机上划整页一点反应都没有**（截图复现过）。
      新增这类页面时先问：手机竖屏上手指划在哪一层？那一层必须真的能滚。
      **滚动容器自己留 `pr-2`**（MCP 页与模型页早就这么写）：移动端画的是浮在内容上的
      overlay 滚动条，它压在右侧 8px 上，正好盖住工具条最右那颗按钮与说明文字的结尾。
      桌面端 `md:overflow-hidden` 不滚，留着也无害。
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
28. **会话起不来 ≠ 历史读不到**：`openConversation` 在 `POST /api/session` 失败
    （claude 未安装 / 版本被删 / 409 并发冲突）时仍然要 `loadTranscript()` 回放转录，
    然后再报错。少了这一步，界面会显示「开始新的对话」，看起来像整段对话被弄丢。
29. **正文图片走 `![]()` → `/api/fs/raw`，不做「裸路径自动变链接」**：`lib/markdownMedia.ts`
    是唯一解析入口。相对路径按**会话 cwd** 解析（实测：模型在 cwd 等于工作区时写
    `probe/x.png`，cwd 在工作区外时写绝对路径），绝对路径必须先确认落在 cwd 内、再换算成
    相对写法（后端 `fsapi.cleanRel` 明确拒绝绝对路径）。只内联位图：SVG 的 data URI 一律
    拒绝（同源页面里 SVG 能带脚本），http(s) 图片不自动加载（会向第三方暴露「这条消息被
    看了」），降级成链接；加载失败退回字面语法，宁可显示原文也不要破图。
    **不做裸路径识别**：正文里「我改了 `README.md`」和「点开 README.md」长得一模一样，
    自动 linkify 会把每一处文件提及都变成按钮。图片语法是明确意图，裸路径不是。
    `MarkdownMediaContext` 只在 `ChatPane` 提供；`FilesPanel` 的 md 预览不提供，退回旧行为
    （图片语法显示成字面文本）——那里的相对基准是文件所在目录而不是工作区根，
    要支持得先给 `resolveMedia` 加 base 前缀。
    **放大弹窗顶部的「在右侧栏打开」**（`ImageLightbox` 自绘的顶部栏）走
    `useSidebarStore.openRequest`，请求里带**单调递增的 `seq`**（只存路径的话，同一张图
    点第二次值没变，effect 不会重跑）。
    **消费者只能有一个**：`RightSidebar` 读 store → `openTab("files")` + 把请求存进自己的
    state → 作为 `pending` prop 透传给 `FilesPanel`（后者按 `seq` 去重并调 `openPath`）。
    曾经让两个组件各自订阅 store，结果是「先开标签、面板才挂载」，先挂载的那个把 seq 用掉、
    后挂载的永远看不到请求——首次进入前端时只开了「文件」标签、不进预览。
    `FilesPanel` 在 `cwd` 为空时**必须不消费**（留着等下一轮），否则 `readFile` 抛
    「未选择工作区」，这次点击照样白丢。data URI 的内联图片没有相对路径，因此不显示这个按钮。
    **请求是一次性的，由 store 记「已消费」**：`RightSidebar` 处理完必须
    `consumeOpenFile()`（子代理那条是 `clearSubagentView()`）。右侧栏「关掉就卸载」，
    只靠组件内的 `useRef(0)` 记已处理，重新挂载时 ref 归零，同一请求会被重放——
    用户只是收了侧栏，再打开却又被拉进一张早就看完的图 / 一个子代理标签。
    同理，「文件」标签关掉时要清掉透传给 `FilesPanel` 的 `pending`（面板重新挂载后
    它的去重 ref 也归零）。子代理请求的 `nonce` 因此走**模块级计数器**：请求清空后
    若从 state 里读上次的 nonce，同一个子代理点第二次会拿到重复序号而被丢掉。
    **灯箱自身是三段布局**（顶部栏 / `flex-1 min-h-0` 的图片区 / 缩放栏），移动端走
    `Dialog` 的 `centered`（视口居中 + 四角圆角），不要退回底部 sheet：贴底会把图片压在
    屏幕下沿，`76dvh` 的图加上下两条栏还会顶出 `max-h`。`key={src}` 让换图时缩放复位——
    `src` 为空时组件只是 return null，state 还留着。
    **缩放控件只有一份**（`common/Zoomable.tsx`：`ZoomBar` + `ZoomableImage` + `stepZoom`），
    正文灯箱与右侧栏文件预览共用；缩放状态由调用方持有，因为复位时机不同——
    灯箱按 `src`（`key={src}`），侧栏按选中的路径（`<FilePreview key={path}>`）。
    只有图片给缩放条：PDF 走 `<iframe>` 自带控件，文本/markdown 没有缩放的概念。
    **显示尺寸由 `fitSize()` 算，不是纯 CSS**：基准是 `min(原始像素, 适应窗口)`
    ——小图按原样显示（放大只会糊），大图按长边缩进窗口；`zoom` 再在这个基准上等比放大。
    `object-fit: scale-down` 看着像，但它在 zoom>1 时会把尺寸锁死在原始像素，缩放直接失效；
    `h-full w-full object-contain` 又会把小图拉到窗口大小。所以 `ZoomableImage` 用
    `ResizeObserver` 量窗口、用 `onLoad` 量原图，把结果写进 img 的 `width/height`。
    **两种取景方式，由 `pannable` 分**：默认（根节点 `h-full w-full` 供测量）把滚动交给
    调用方的 `overflow-auto`；`pannable` 自己接管取景、不再有滚动条。**两处都开 `pannable`**：
    - 灯箱：图片区自己 `overflow-hidden`，图片靠 `transform: translate(calc(-50% + Npx))`
      平移（`left-1/2 top-1/2` 定位），**不再有滚动条**——放大后两个轴都可能溢出，
      滚动条那套得分别去抠两个角落的滑块，拖动才是这个场景的手势。
    - 侧栏文件预览**也开**（2026-11 起）：理由同上，窄侧栏里两条滚动条几乎没法用。
      所以 `FilePreview` 在图片分支把外层从 `dsh-scroll overflow-auto` 换成
      `overflow-hidden p-2`——**外层不能再是滚动容器**，否则放大后还会多出一条横向
      滚动条，而 `pannable` 那层本来就不滚动。文本 / markdown / Office / PDF 分支
      仍然走外层滚动，别把那层一起改掉；缩放条的显示条件与这个类名判断共用同一个
      `imageView`，两处各写一遍条件迟早会漏一处。
    `pannable` 的手势细节（两处共用，改一处两边一起变）：
      **滚轮缩放必须用原生 `wheel` 监听 + `{ passive: false }`**：React 17 起 root 上的
      wheel 是 passive 的，`preventDefault()` 会被忽略，页面会在背后一起滚。
      倍数用**乘法**（`WHEEL_ZOOM_FACTOR` ≈ 1.1）：触控板一次滑动就是几十个小事件，
      加法会瞬间冲到上下限。缩放以**光标为锚点**（锚点下的像素缩放前后停在原处），
      否则想放大看角落时每次都要重新拖回来。`Ctrl`/`⌘ + 滚轮` 仍放行给浏览器/系统
      （那是捏合缩放）。
      **平移量由 `clampPan()` 夹在「图片边缘不离开容器边缘」**，图比容器小时两个上限都是 0、
      自动居中——松手后小图歪在角落里会像是被甩飞了。`clampPan` 里的 `+ 0` 是把 `-0`
      归一成 `0`，别删。
      拖动走 pointer 事件 + `setPointerCapture`（拖出面板也不断），`touchAction: "pinch-zoom"`
      （关掉单指平移这个「滚页面」语义，但保住两指捏合缩放）；图没超出窗口时**不接管
      pointerdown**，否则会顺手吃掉文字选中与点击。
    **「仅预览前 1MB」只对文本成立**：`file.truncated` 说的是「读出来的 `content` 被截到
    1MB」，而图片 / PDF 走 `/api/fs/raw`、Office 走 `/api/fs/blob`，三者都不看 `content`。
    在那些分支挂这条提示是假的，图片那条还会被 `overflow-hidden` 裁成半句。条件写成
    `file.truncated && !file.binary && textLike`。
    **灯箱的图片区铺满面板，不再是固定 1:1 的正方形**：正方形在宽图上上下留一大片黑、
    竖图上左右留一大片黑，而面板本身够宽，撑满才像个查看器。因此 `panelClassName`
    仍然要把高度定下来（移动 `h-full` 吃 Dialog 的 `max-h-[85dvh]`，桌面 `md:h-[82vh]`），
    但图片区**不再需要 `container-type: size`**——那个只为算正方形短边而存在。
    桌面尺寸与「设置」弹窗对齐（`md:h-[82vh] md:max-w-[900px]`）。
30. **输入框草稿按对话存浏览器本地（`lib/drafts.ts`）**：APP 被杀 / webview 被回收 / 页面
    重载都会把 React 状态清掉，打了半天的提示词不能就这么没了。`Composer` 的 `draftKey`
    由 `draftKeyFor(activeId, currentWorkspace)` 给出（有会话用会话 id，还没有会话就按
    工作区分桶），**每次改动立刻落盘、不做防抖**：localStorage 同步写，几 KB 的 JSON 可以
    忽略，而防抖会在 webview 被直接杀掉时丢掉最后几个字。三条边界：
    - **只存正文**。附件是 `File` / blob，序列化不了；把 base64 塞进 localStorage 既顶满配额、
      又会让整张草稿表写失败。附件与待发送队列仍然只在内存里。
    - **键换了不能把字弄丢**：会话一建好就把「新对话页」那份（`ws:<工作区>`）用 `moveDraft`
      迁到新 id 下（`createSession` 与 `restartSession` 的空对话分支里做），否则切键的一瞬间
      输入框会被新 id 的空草稿顶掉；删对话时 `dropDraft(id)` 一并清掉。
    - **已经发出去的那一条不能再搬回来**（踩过）：在新对话页直接发首条消息时，`onSend`
      里才新建会话，`moveDraft` 会把「正在发送」的正文搬到新 id 下，Composer 换键重读草稿
      就把刚发出去的一串原样放回输入框。`submit` 成功后会核对「发送那一格的草稿已被搬走
      （为空）+ 新一格草稿逐字等于本次正文」，命中就连新格一起清掉；判据不能只看键变了，
      否则会抹掉用户在这期间切过去、自己新打的草稿。
    - **有界**：单条 ≤ `MAX_DRAFT_CHARS`（超长不落盘，别连累别人；但**只跳过写入，
      不删已存的那一版**——粘贴一大段日志就把草稿抹成空白，等于刷新后什么都没了）、最多
      `MAX_DRAFT_ENTRIES` 条、30 天没动过的自动淘汰；读不出来（隐私模式 / 坏 JSON / 配额满）
      就当没有草稿，绝不能让输入框报错。
    - **正文以外的输入框状态不属于草稿，切键时要一起清**（踩过）：`draftKey` 变化的那个
      effect 除了重读正文，还必须 `setFiles([])` / `setFileError(null)` / `setPreviewId(null)`。
      草稿只存正文，留在内存里的附件如果跟着走，在 A 里粘贴的一张截图就会出现在 B 的输入框，
      点发送就发到一个完全不相干的对话里（用户报的「粘贴的图片草稿在切换任意对话时都在
      输入框」）。也**不要**改成「按对话存附件」：`File`/base64 落盘会顶满配额，而「切回来
      附件还在」没人指望。

31. **飞牛「设置 → 目录」只在两端做**：**列表与撤销**走后端（`/api/dirs`、`/api/dirs/remove`，
   uid 只认网关注入的 `X-Trim-Userid`，见根 AGENTS.md 坑库 [`4.6.2`](../docs/pitfalls/fnos-acl.md)）；**授权（添加）只能在前端**做——
   宿主内 `pickUserFile({directory:true})`，独立浏览器 `openAppAuth("pickUserFile", …)`。
   **宿主外的回包必须由回调页接住**：`redirectUri = <baseurl>/callback`，`main.tsx` 用
   `isAuthCallbackPath` 把它从 `App` 分流成 `AuthCallbackPage`（不经过令牌门、不建 WS），
   回调页只解析 + postMessage，**state 的比对在发起方**（`authSucceeded`）。
   直连端口访问（没有 `/app/` 前缀）打不开 `/app-auth`，只给一句人话，不要跳 404。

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
   同源 URL。不要改用 `dangerouslySetInnerHTML`（规则 6）。源码视图复用行号渲染，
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
     chunk**，`OfficePane` 本身很轻、静态 import 到 `FilesPanel` 没问题（FilesPanel 在
     右侧栏 chunk 里）。不要为了「少一个文件」把 docx-preview 这类重库提到静态 import。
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
   - **三种 Office 预览的底部都有「非完整渲染」**（`data-office-partial`）：三个解析器
     都只还原「一眼能看见什么」，动画/图表/阴影/精确字体度量各有缺口。放在**底部**是
     因为顶栏要留给动作（源码 / 换行 / 新窗口），而它是「看的时候心里有数」的长效说明，
     不是要点的东西；底部那条正是移动端安全区，横排一行也不会被文件名挤掉。
     它与「仅显示前 N 页/行」那类**截断提示**不是一回事（后者是内容真的少了一段）。
     **这条提示自己不加安全区留白**：`FilePreview` 有两个挂载点，`FilesPanel` 的根节点
     已经垫过一次（见 4.7 的安全区那条），`FileTabPanel` 的那次补在它自己的根节点上
     （上一版漏了，PDF/Office 会贴着屏幕底边）。
   - 解析失败要显示原因（不吞成空白）；用户还能用文件行菜单的「下载」打开。

34. **输入框 `@` 是工作区文件引用**（`lib/mention.ts` + `components/chat/useMention.ts` +
   `MentionMenu.tsx`，对齐 DSH 的 `dsh-client-ui-input-trigger` + `dsh-client-ui-reference`）：
   语法、格式化、替换、面包屑全在 `lib/mention.ts`（纯函数、有单测），组件里不要再写一套正则。
   `@` 只在**行首或空白之后**触发（`user@example.com` 不弹菜单），含空格的路径用 `@"…"`，
   目录引用以 `/` 结尾且**引号保持打开**（`@"my dir/`）——这是 Tab 能继续下钻的前提。
   四条交互边界：
   - **键盘先交给菜单仲裁**（`mention.handleKey(e)` 在 `onKeyDown` 最前面）：`Tab` 进目录、
     `Enter` 引用、`↑↓` 选候选、`Esc` 关闭；菜单开着时这几个键都要 `preventDefault`，
     否则 Tab 把焦点移走、Enter 会把半截 `@查询` 发出去。选中后插入的是正文 `@相对路径`，
     文件内容仍由模型自己用 Read 读，不要改成附件。
   - **光标是唯一输入**：`mentionAt(text, caret)` 从光标往前扫，所以 textarea 的
     `onChange`（带 `selectionStart`）、`onSelect`、`onClick`、`onKeyUp` 都要同步 caret；
     换对话（`draftKey` 变了）时 caret 要归零，否则会在新草稿里命中一个假 token。
   - **候选还在路上时不许插入旧行**：`loading` 期间 `pick`/`drill` 直接返回、Enter 被吞掉
     （唯一例外是与查询无关的「从飞牛选择」行——它只在飞牛宿主里出现）。请求经 store 的
     `completePaths(cwd, query, signal)`，防抖 120ms 并在下一次按键时 abort；组件不直接 fetch。
   - **飞牛行只在飞牛宿主里出现**：可见性由 `lib/fnos.canPickFnos({channel, inHost})` 决定
     （宿主内且 `channel !== "tcp"`，与页头「在飞牛打开工作区」同一条规则）——TCP 直连端口
     或独立浏览器里不摆这一行，点了必然报「当前不在飞牛宿主中」。它仍与 `+` 菜单同一个
     选择器：图片/PDF 走 `readHostFile` 成附件，其余类型写成 `@绝对路径` 并顶掉敲下的
     `@查询`（`pickFromFnos(mention)` 的那条分支）。
   `cwd` 由 `ChatPane` 传（会话 cwd，新对话时是当前工作区）；空串时菜单只剩飞牛行（若在宿主内）。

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
- **`Toast` 的活区常驻**：`role="status" aria-live="polite"` 的容器必须一直在 DOM 里，
  只替换里面的文字。读屏软件通常不朗读「和容器一起插入」的内容——原来
  `if (!toast) return null` 会让每条提示都不播报。
- 聊天区顶部那条红条的 `connBarArmed` 是**跨对话共享**的 state，切对话时要用
  `useLayoutEffect` 在绘制前重置：用 `useEffect` 的话首帧仍带着上一条对话的值（比如它
  刚 closed），红条闪一下、`flex-1` 的消息区被顶一顶。
- 设置页的档位 ± 要**串行保存**（`queueSave` + 单调 seq）：连点两次会各发一个 PATCH，
  落库顺序与点击顺序无关的话，最后生效的可能是先点的那个档位；也只有最后一次点击的
  回包才能清掉本地草稿。
- 登录有效期的界面值按 12 的档位**显示**，但后端允许任意 12–72（手改配置写 30 也有效）：
  `dirty` 要按**原始值**判漂移，否则界面显示 36、保存永远不纠正。

36. **速度计只报「此刻」的速度**
- `throughput(snap, now)` **按 TTL（30 分钟）过滤样本**，窗口里一个新鲜样本都不剩时返回
  `undefined`，不退回 `genMs/genTokens`（老快照没有 `speedSamples` 时才退）。
  TTL 只在 `pushSpeedSample` 里生效是不够的：那只覆盖「一直在跑」的会话，关掉对话
  放一晚上、隔天重开（快照从 `conversations.json` 读回来）会一直显示昨天的速度。
  测试要用假时钟时显式传 `now`（默认 `Date.now()`）。
- 样本合并走 `mergeSpeedSamples`（按 `at:ms:tokens` 去重、按时刻排序、只留窗口内最后几条），
  `mergeUsage` 用它而不是「谁优先」：`session.resync` 用磁盘那份整份覆盖会把本回合刚量到
  的样本抹掉，速度计退回上一轮。
- 进程没有 `result` 就结束（被杀 / 崩溃）时走 `settleTurnUsage` 清掉本回合的
  `turnGenMs/turnGenTokens`（窗口样本保留）：不清的话下一轮「本回合速度」会把上一轮那半截
  一起算进分子分母。

37. **轨迹跳转的锚点**
- `MessageList` 的 `data-item-id` 以前只给「非过程行」，而轨迹面板绝大多数步骤
  （工具、思考）都在过程里：点一行永远找不到目标，两次重试后按 `pendingJump.fallback`
  退到**轮头**，用户看到的就是「点了跳到这一轮开头」。
- 现在三处都有锚点：过程组里的**每一行**带 `data-item-id`；过程组的**组根**带
  `data-item-ids="a b c"`（组收起时子行没有 DOM，至少落在组头上——「这一步在这里面」，
  比退到轮头诚实）；连续的思考块合并渲染，也带 `data-item-ids`。
  `scrollToItem` 两种属性都查（`[data-item-ids~="id"]` 按空白分词）。
- 固定文案（「模型请求」「系统事件」「用户中断」…）由 `lib/trace` 只给 `labelKey`，
  文字在 `TracePanel` 里 `t()` 出：`label` 是数据自带的名字（工具名 / 模型名 / CLI 写的
  人话），不能把界面文案塞进去，否则英文界面里混进中文。
- `TracePanel` 只在 `active` 时订阅 `items[sid]`（否则返回同一个 `EMPTY` 引用）：
  标签只是 `hidden` 不卸载，不这么做的话没在看的轨迹也会对**每一条流式帧**把整轮
  `traceTurns` 重算一遍。
- **点一步之后要把挡路的侧栏收掉**（`TracePanel` 的 `onJump` → `RightSidebar.closeOnJump`）：
  对话区在背后已经滚过去了，但移动端是抽屉、桌面可以全屏，两者都整块盖在对话上面——
  不收的话用户看到的就是「点了模型请求/工具/步骤，什么都没发生」（截图复现过）。
  只有 `!docked || fullActive` 才真的 `onClose()`：停靠模式下侧栏本来就不遮挡对话区，
  这时收起来反而把用户正在看的那一页轨迹藏掉。
  **没有 `itemId` 的段（还在跑的请求、纯系统事件）也要通知**：它本来就不会滚，
  但手势一样是「回对话区」，什么都不做同样读成点空了。
  切轮次、子代理的「对话」入口**不触发**——那两个动作不离开这一页。

38. **`starting` 与 `openSeq`：意图序号，不是布尔标记**
- **`starting` 由计数派生**（`startingCount`，store 模块级）：新建与打开可能同时进行，
  布尔值会互相覆盖——一方结束就把另一方的「启动中」也关掉，或者反过来**永久卡在 true**
  （同一条对话被并发打开时最容易复现：第二次走「已经在起」的分支，它从不写 `starting:false`，
  而第一次的 finally 又因为序号变了跳过清理）。输入框与「新对话」按钮一起禁用，只能靠
  再打开另一条对话自愈。
- **改 `activeId` 的动作都要参与同一个 `openSeq`**：`openConversation`、`createSession`、
  `archiveConversation`、`deleteConversation`。只有 open 参与的话，冷启动 `--resume`
  期间点「新对话」或归档当前对话，迟到的回包会把用户抢回旧对话，甚至 `connect` 上一条
  刚归档的会话（`recoverSession` 会按 `--resume` 把进程重新拉起来）。
  `connect` 与 `set({error})` 同样要过这个序号：迟到的失败不该盖在当前对话上。
- **「已归档不能打开」的闸门在 store**（`openConversation` 里的 `conv.archived`），
  不只侧栏与历史记录页那两个入口：定时任务页、断线重试都能走到这条路上。
  文案只留一份（`lib/conversations.ARCHIVED_NOTICE_*`），两个页面留早退只是为了
  别先做一堆准备工作（目录授权、刷新列表）再被拦下。
- **乐观更新要作废在途的列表刷新**（`conversationsSeq += 1`）：归档请求发出之前发出、
  之后才回来的那份列表会把 `archived:false` 写回来，「隐藏已归档」下那一行重新冒出来。
  归档还要顺手把 `live` 改掉（后端会结束进程），否则那一行会按 `conversationStatus`
  继续画「进行中」绿点，直到后台刷新回来。

39. **对话区的滚动与底部跟随：归因，不是方向**
- 跟随意图在 `lib/scrollFollow.ts` 的 `ScrollFollow` 里（`MessageList` 持有一个实例）。
  判据是「相对**上一次确认过的位置**有没有动」：
  `movedByReader = |top - min(observed, floor)| > 0.5`。那个 `min(observed, floor)` 不能删：
  内容变短（收起一轮的过程、折叠卡片、图片换成真实尺寸）时浏览器把 `scrollTop` 夹到
  新的底部，`min` 让差值为 0，于是不会把这次 clamp 读成「读者往上滚」。**不要退回
  「top 比上一次小就是上滚」**——踩过，表现是「一轮跑完过程一收起，右下角突然冒出
  『回到底部』，之后的回复再也不跟」。
- **程序化写入一律走 `follow.pin` / `follow.jump`**：它们会把落点登记成归因基准。
  裸写 `el.scrollTop = …` 会让下一次 scroll 事件拿旧基准去比，位移被算成读者移动。
- **消息滚动区必须 `overflow-anchor: none`**（`.dsh-chat-scroll`）：浏览器自带的 scroll
  anchoring 会在内容变化时偷偷改 `scrollTop`，而我们的贴底跟随也在写同一个值——两个写者
  抢一个位置，流式内容每帧长高时就是抖动。DSH 的 `ChatView.module.css` 同样这么设。
  **只加在消息区**，不要加到 `.dsh-scroll`：代码块与侧栏是纯内容滚动容器，
  它们正需要浏览器锚定来保位。
- **贴底的写入都在 layout 阶段**：首次挂载、切对话（`resetKey`）在绘制前就 `pin`；
  每次 commit 的「跟随 / 保位」也在 `useLayoutEffect`。用 `useEffect + rAF` 会先画出
  中段再跳到底（长对话闪一帧），流式输出也慢一帧。
- **不贴底时按语义锚点保位**：`anchor` 记「视口顶部第一行 `data-item-id` + 它的偏移」，
  在「内容变短」和「加载更早」之后按它还原。不要用「距底部距离」——它把上方变高与
  下方变短混成一个数，历史里有图片/代码块延迟撑高时会漂。
  `captureAnchor` 用二分读 rect（行按文档序、底边单调），只在结构变化或内容变短时刷新；
  流式纯内容增长不刷新（否则每帧一次全树查询 + 二分读几何）。
- **「加载更早」是「我要往上读」**：展开后 `follow.release()` + 按锚点还原，不能钉到底部
  （刚展开的内容全在视口上方）。判据是 `limit` 变大，不是 `hidden` 变大——`hidden`
  是「被截掉的条数」，加载更早会让它变小。
- **按住滚动区期间暂停跟随**（`press`）：长按选文本时内容还在流式增长，推着走会让选中
  跑掉。松手时手指没动过就恢复跟随并贴底（轻点一下不该从此不跟随），动过就按落点重新
  判断。滚轮往上滚立即 `release()`，但**嵌套滚动区**（`pre` / `.code-scroll` /
  `.dsh-scroll`）里的滚轮不算——那里滚的是卡片自己。
- **触屏手势必须活到 `touchend`，`pointercancel` 不是松手**：触摸滚动一开始（滚动交给
  compositor 之后）、以及长按选择手势，浏览器都会发 `pointercancel` 且**不再补
  `pointerup`**。`press` 是三条贴底写入（items 的 layout effect、内容 ResizeObserver、
  容器 ResizeObserver）**唯一的守卫**；一旦在这一刻被清空，整段滚动过程中流式内容每长高
  一帧就把 `scrollTop` 写回底部——手指每滑几像素被吃掉，`onScroll` 的归因又因为落点落在
  24px 容差内把 `following` 判回 true，越滚越回底。手机上表现就是**消息一直往底部撤回、
  抖动**，只有一帧滑过 `BOTTOM_SLOP` 才滚得动（「使劲滚还是能滚，不是彻底阻塞」）；
  鼠标看不出来是因为滚轮走 `onWheel` 直接 release、一滚就是几十像素。
  所以 window 监听分两套：`pointerup` / `blur` 结算**鼠标与笔**，`touchend` /
  `touchcancel` 结算**触屏**（`press.touch` 由 `pointerdown` 的 `pointerType` 决定）。
  `touchend` 万一没来（WebView 吞事件）由 `pressTimer`（10s）兜底，否则跟随永久暂停。
- **松手结算只有真到底（≤2px）才恢复贴底**，不套 `BOTTOM_SLOP`：那个容差是给「程序化
  写入被 clamp」留的余地，用在松手上就变成「轻滑十几像素松手又被拽回底部」。不恢复时
  `follow.release()` + `follow.reset(top)`（登记落点，别让下次 scroll 把这段位移再算成
  读者移动），右下角出现「回到底部」；读者自己滚回底部由 `onScroll` 的归因恢复。
- **阅读手势要覆盖没有 pointer 事件的来源**（`MessageList` 挂到滚动区上的 `keydown` /
  `beforematch`，对齐 DSH `use-chat-viewport.ts` 的 `READING_INTENTS`）：
  - **`keydown` 只认滚动键**（`SCROLL_KEYS`：方向键 / PageUp / PageDown / Home / End /
    空格）。键盘翻页完全不走 pointer，只看 `pointerdown`/`wheel` 的话读者按 PageUp 翻上去、
    流式内容照样把他拽回底部。**焦点在 `input`/`textarea`/`contenteditable` 里时跳过**
    ——那里按方向键是在移动光标，不是阅读。
  - **`beforematch`**：浏览器 Ctrl+F 页内查找命中会自己滚动过去，它改视口却没有任何用户
    手势，不接的话贴底跟随会跟它抢位置。
  - **`touchstart` 不用单独接**：触屏按下一定先有 `pointerdown`，DSH 那五路里它是冗余的。
- **滚动收尾用原生 `scrollend`，没有才退回 150ms 定时器**（`supportsScrollEnd()`）：
  长惯性滚动超过 150ms 时定时器会在还没停时就"补"一次，把还在动的时刻当成停手去刷锚点。
  支持情况（2026-11）：Chrome/Edge 114+、Firefox 109+、**Android System WebView 114+**
  （Play 独立更新，实际设备都远超）；**Safari/iOS 要到 26.2**，而 iOS 的 WKWebView 版本
  锁死在系统版本上——所以退化路径必须留着。
  `supportsScrollEnd()` **每次现问、不缓存成模块级常量**：**jsdom 声称支持却从不派发**，
  测试要在加载之后把它抹掉（`test-setup.ts` 的 `__ccwebNoScrollEnd`），缓存的话 import
  那一刻就定死了。踩过：一个「收起后保位」的用例因为收尾永远不发生而挂。
- **跳转（轨迹 / 刻度）后解除跟随**：落点离底部超过容差就 `release()`，否则下一帧
  流式内容会把视口拽回底部（「点了闪一下又弹回最新」）。
- 「回到底部」用即时定位（`pin`），不写 `smooth`：它可能跨几百条消息，动画期间跟随会
  直接改写 `scrollTop`，打断成瞬移。
- **触屏的「回到底部」与跳转必须过 `withMomentumStopped`，而且按钮要在
  `pointerdown` 就跳**（`lib/scrollFollow`）：触屏甩一下之后惯性跑在**合成器线程**上，
  这期间 JS 写的 `scrollTop` / `scrollTo` 会被丢弃或被随后几帧覆盖（iOS WKWebView
  的明确行为，Android WebView 同理）；而惯性中的**第一次点按**又常被浏览器当成
  「刹车」先吃掉，`click` 根本不派发。两个症状合起来就是「点回到底部没反应、得点
  第二下」，或者「跳到底又被惯性拖回去、按钮重新冒出来」。
  `withMomentumStopped(el, write)` 把 `overflow-y` 摘成 `hidden`、强制一次布局、
  **在 hidden 期间执行写入**、再放回原值——容器在那一瞬间不是滚动容器，惯性随之
  终止，`scrollTop` 不受影响。顺序不能反：先恢复再写，那一帧在合成器眼里又是「可以
  惯性」的。**要发起新的 `smooth` 滚动时反过来：不传 `write`、只刹惯性**（滚动性在
  hidden 期间被摘掉，动画还没起步就被取消，「点了刻度条没反应」）。`pointerdown`
  提前跳只给 `touch`/`pen`，鼠标仍走 `click`（拖走取消的语义要留着）；触屏这一路
  不会和 `click` 重复执行——但**按钮不能在按下当场卸载**（`fabHeld`）。
  原地卸载的话，手指抬起时那次 `click` 会按指尖位置重新做命中判定，落到按钮已经
  让开的那一格上；往上翻着读历史时那一格往往正好是一条过程行（「已完成」收起行、
  一条思考），于是它的 `onClick` 被触发——**「点了回到底部，思维链却自己展开了」**，
  手机上必现。原先这里写着「按下时目标被移除后浏览器不派发 click」，那只是部分引擎
  的行为，WebView 不保证。
  保留的是**同一个元素**（不是另插一层挡板）：触摸时指针隐式捕获在按下那一刻的目标
  上，`click` 派发回同一个元素，既不会穿透到下面的正文，也不依赖「挡板有没有在
  `pointerup` 之前渲染出来」。它只变透明、出无障碍树与 Tab 序列，**但不能加
  `pointer-events-none`**——那正是把点击放回正文里。`click` 到达就卸载；`click` 真不来
  时由**松手之后**那条 0ms 兜底收掉（**不能按下就起算**：按住超过兜底时间按钮会先卸载，
  抬起时那次 `click` 又落回下面那一行，同一个 bug 换个路径复现）。
  **对照 DSH（`@deepseek-ai/dsh-client-ui-chat` 0.2.3-alpha.3）**：它的
  `ChatView.tsx` 那颗 `toBottom` 只挂 `onClick`，`use-scroll-follow.toBottom` 就是
  `scrollTop = floor`，**完全没有处理惯性**——同一个坑它也在。真正值得抄的是它的
  `jump`：浏览器发起的平滑动画进行中，赋 `scrollTop` 会被那个动画覆盖，必须
  `scrollTo({behavior:'instant'})` 才中断得掉。
- 新增任何滚动写入前先回答三件事：这次位移是谁造成的？程序化写入登记基准了吗？
  它在 layout 阶段还是 effect 阶段？

40. **订阅粒度决定流式成本**（三处踩过的地方，改回去就是「边输出边滚有点黏」）
- **侧栏不订阅 `s.items`**。它不渲染消息，只用消息流回答两件事：这一行叫什么
  （首条用户消息前 48 字）、这条是不是还没发过消息的空对话。直接订阅整份 Record 的话，
  任何会话的任何一帧增量都会换掉外层引用，整个侧栏跟着重渲染（60 条对话实测
  **6.6ms/帧**，与消息区那份 5.6ms 叠加正好吃掉 16.7ms 的帧预算）。
  现在走 `lib/titles.conversationSignatures` 投影成 `Record<sid, string>`，配
  `useShallow` 按字符串比较——流式期间一个字节都不变，实测降到 **0.28ms/帧**。
  **投影的值必须是字符串**：`useShallow` 只做一层浅比较，selector 现造 `{...}` 每个值
  都是新引用，等于没做（同 `TopBar.EMPTY_ACTIONS` 那条）。
  **`items.length` 要编进签名**：`isNewChat` 用它判断「首条消息发出去没有」，漏了的话
  新对话发出第一条消息后，侧栏那一行还写着「新对话」。
- **组件只订阅自己那条会话的数组**：`ChatPane` / `PermissionPanel` 用
  `s.items[activeId] ?? EMPTY_ITEMS`，`EMPTY_ITEMS` 是**模块级常量**（selector 现造
  `[]` 会让「没有消息」每次都是新引用，`useMemo` 与 zustand 的相等判定双双失效）。
- **流式增量按帧合并**（store 的 `streamQueue`）：`--include-partial-messages` 下每个
  token 一帧，而浏览器一帧只画一次。只有 `content_block_delta` 能进队列，
  **其余帧先 flush 再同步应用**——`assistant` 到达时会「摘掉流式气泡按块重建」，
  抢在一批增量前面落地会把它们补到错误的位置；`result` 要立刻收光标；审批晚一帧
  就是「点了没反应」。去重与水位**逐条登记**（在 flush 那一刻），只登记最后一条的话
  重连补发会把整批当成「已处理」跳过。`flushStreamQueue` 内部要置 `flushingStream`，
  否则逐条调回 `applyEvent` 时又命中入队分支，自己排自己永远落不了地。

41. **高亮是纯加速，时机在空闲**
- `highlightLines` 有 LRU 缓存（`HIGHLIGHT_CACHE_MAX` 条，键是 `语言 + 原文`）：
  同一段代码会被反复分词（展开/收起、滚出再滚回、切档位、正文与工具卡片各一份），
  热身后约 0.2ms/行，200 行就是 40ms。**流式块不进缓存**：它每帧都在长，键跟着变，
  只会把有价值的条目挤出去。
- `warmUpHighlighting` 走 `requestIdleCallback`（3 秒兜底，没有这个 API 时 1200ms）：
  shiki 那块 400KB 比入口包的一半还大，`setTimeout(0)` 等于在首屏刚画完那一帧抢带宽。
  代价是「用户恰在这几秒里打开一段代码」会先看到纯文本——这是刻意取舍，语法到位后
  由 `subscribeGrammarLoaded` 重渲染。
- **`measureTurns` 的轮次签名不要拼字符串**：`turns.map(id).join("|")` 每帧分配几百个
  临时字符串，只为得出「和上次一样」。存一份 id 数组副本逐项早退，零分配。

## 3. 状态管理（zustand）

- 每个会话的消息独立存 `items[sid]`，切换会话不重新拉取；
- WebSocket 实例放在**模块级 `Map`**，不进 store（避免被当成可序列化数据）；
- store 的 action 只做三件事：调 API、转发命令、把事件交给纯函数；
- **轻提示走 `showToast`**（`store.toast` + `components/common/Toast`，挂在 `App` 里）：
  一句话的反馈（「已归档的对话需要先取消归档」这类），几秒后自己消失、整块
  `pointer-events-none` 不挡点按。**不要用它报错误**——错误走 `error` 那条（要用户处理、
  带关闭键、不自动收）；也不要为一句提示去弹 `Dialog`。
  再次 `showToast` 会覆盖上一条并重新计时（`seq` 区分，旧计时器不会收掉新的）。
- **对话列表**存 `conversations`（后端合并转录+元数据+live），`openConversation(id)` 负责
  `--resume`、切换工作区、回放 transcript、连接 WS；组件不要自己调 `/api/session`。
- 新建对话用 `createSession`；空对话等首条 prompt 才由后端落元数据，前端不要提前 touch。
  **`createSession` 先摆「新对话页」再等 id**：`POST /api/session` 要 spawn 子进程再等
  `initialize` 握手，这几秒里如果还停在旧对话上，用户会以为点了没反应。所以进函数就
  `setActive(null)`——那正是「还没开始的新对话」（`lib/newChat.isNewChat(null, 0)`）：
  居中布局与工作区选择器都在，与 id 到手之后的空对话**完全一样**，id 到达时不重排、不闪。
  草稿跟着换桶（`draftKeyFor(null, 目录)`），拿到 id 后由 `moveDraft` 迁过去。
  建不起来时 `catch` 里把 `activeId` 放回原来那条（且只在没人抢先切走时），
  否则用户会被留在一个空的新对话页上、原来那段对话被藏起来。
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
  - `stale`：其它工作区的空壳，以及本工作区多出来的堆叠 → **新建/复用成功之后逐个
    `closeSession` 掉**。它们没有转录、没有标题，结束后后端列表连展示都不展示
    （`handleListConversations` 跳过「无转录 + 无标题 + 没在跑」），等于彻底消失。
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
  走这条「进去」的路径要和新建那条**同样先摆「新对话页」再等后端**（`setActive(null)` +
  失败回滚到原来那条）：`openConversation` 也可能要冷启动握手，停在旧对话上用户会以为
  点击没生效。
  以前只判「当前打开的那条正好是空对话」，于是从一条有内容的对话上连点几次「新对话」/
  工作区行尾的「+」就会堆出一串同名空对话（截图复现过），每一条都占一个常驻会话槽位。
  两个边界不能省：① **只在成功之后收**——放在 `POST /api/session` 之前，失败回滚过去
  就是一条已被关掉的会话；② **stale 只能来自扫出来的空对话**，不要顺手用
  `isNewChat(undefined, 0)` 去判一个查不到的 id——那是 true（「刚创建、还没落元数据」），
  会把一条有内容的对话关掉。
  有内容的对话任何情况下都不自动关（这条一直没变）。
- **新建对话页居中**（参照 DSH）：只要当前对话还没开始（`lib/newChat.ts` 的 `isNewChat`：
  没有 activeId，或对话 `messages === 0 && !title` 且 items 为空）`ChatPane` 就把品牌 / 工作区选择器 /
  `Composer` 一起垂直居中（`flex-1` + `my-auto`，内容过高时回落成可滚动，不会裁掉顶部），
  已经有消息时才回到贴底布局。**判定要看对话元数据，不能只看 items 是否为空**：
  打开旧对话时转录是异步拉回来的，只看 items 会让每次点开历史对话先闪一下新对话页。
  上方 `WorkspacePicker` 选中工作区走既有的 `startConversationIn`（切当前工作区 +
  在该目录新建对话）：只切不建会让首条消息落到 `ensureSession` 的「恢复最近对话」上，
  用户明明选了工作区却进了旧对话。
- **右侧栏桌面全屏与分栏**：`RightSidebar` 的 `fullscreen` 只存浏览器
  （`ccweb-right-fullscreen`），只在停靠（`docked`）时生效；全屏用 `fixed inset-0 w-full`
  盖住对话区，对话区只 hidden 不卸载。分栏状态是 `tabs[].pane` + `activeA/activeB`，
  两栏各自一排标签、各自开始页；**标签内容层是平的**，按 `--split` 定位与显隐，
  跨栏移动/并栏只改 class → 终端不会重挂（否则 PTY 被杀）。`SPLIT_MIN_WIDTH=560`：
  点分栏先把面板撑到 560，视口放不下就不显示入口；宽度掉到 560 以下或离开停靠自动并栏。
  文件/Git/子代理标签**每栏各一份**（id 带 `-a`/`-b`）：两栏可以同时开文件 + Git，
  也能各开一份文件；在另一栏点同一入口是**新建那一栏的副本**，不是把原标签搬走。
  并栏时 B 栏的同类副本丢掉、其余改回 `-a`；终端 id 不变只改归属（不重挂 PTY）。
  **切对话时关掉别的对话的子代理标签**（`activeSession` 变化 → 过滤
  `tab.sessionId !== activeSession`）：子代理标签带着打开时的 sessionId，切走之后那个
  面板读的还是上一段对话的转录，右边挂着一份与眼前这一轮毫无关系的内容。文件 / Git /
  终端**不动**（它们跟着工作区走，终端更不能因为切对话被 SIGHUP）。落点与 `closeTab`
  一致：被关的正好是这一栏的激活标签时退到剩下最后一个，没有就回开始页；**不要在
  `setTabs` 的 updater 里调 `setActiveA/B`**（updater 要是纯函数，严格模式跑两次）。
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
- **会话行的两套显示（对齐 DSH）**：桌面（`md` 以上）不悬停只显示相对时间，
  悬停 / 键盘聚焦 / 该行菜单打开时换成操作组「归档 · 置顶 · ⋯」；触屏没有 hover，
  只有时间与「⋯」常驻（归档 / 置顶在菜单里也能点，那是触屏唯一的入口）。
  操作组用 `md:hidden` ↔ `md:group-hover/session:flex` 切换（`display` 而不是 `opacity`）：
  三颗按钮必须真的把时间和标题挤掉，用透明度叠在时间槽上会盖住长标题。
  **「键盘聚焦」那一档必须是 `md:group-has-focus-visible/session:`，不能是
  `md:group-focus-within/session:`**：点工作区行/会话行之后焦点会留在那个
  `<button>` 上，用 `:focus-within` 的话鼠标早就移开了、那一行却永远停在悬停态
  （工作区图标一直画成展开箭头、操作组一直露着），要随便点一下别处才刷新——
  截图复现过。`:has(:focus-visible)` 只认键盘导航，鼠标点击不触发，Tab 仍然能到。
  同一规则适用于工作区行的图标切换、`GitPanel` / `FilesPanel` 的行内操作组；
  说明写在 `styles.css` 那条注释里，别再写回去。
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
  置顶的永远在同一组最前，组内顺序保持原样；它不进 `LastFor`，不影响「默认恢复哪一条」，
  也不结束进程。行上常驻一颗小图钉表示置顶状态，取消置顶从行内按钮或菜单点。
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
  标题**必须**由调用方带上「原名（分叉）」后缀：fork 出来的转录首条消息与原会话一模一样，
  不加工列表里就是两条同名对话。复制的是上下文不是权限——新进程要重新审批。
  返回值**必须**是 `openConversation` 的结果（拿不到 `res.id` 直接算失败并写 error）：
  后端没给 id、或新对话打不开（cwd 未授权 / 会话起不来）都算分叉没成，
  报成功只会在界面上留下一条打不开的对话。
- **重启进程**：会话「更多 / 右键」菜单里，**只在 `live` 时出现**（没有进程时「重开」
  等于新建，是另一件事），排在「结束进程」之上。**重启与结束这两项都用主题色**
  （`MenuItem.brand`，图标 `text-brand`）：它们动的是正在跑的进程，跟上面一堆改列表属性的
  灰条目不是一类。走 `store.restartSession(id)`：按同一 id
  `close → POST /api/session {resume:id}`，转录与上下文都不丢；还没发过消息的空对话走新建
  分支（`restartSession` 自己判断；换 id 时不抢焦点，见下）。**必须 `askConfirm` 二次确认**，文案写明「正在进行的一轮
  会被中断」——这里和切推理等级不同：那条会等这一轮 `result` 再重开（不在 busy 时杀进程），
  这里是用户主动叫的重启，确认就立刻动手。空对话重开必然换 id，`setActive`/`connect` 只在
  `activeId === id` 时才做：从侧栏重启一条**后台**的空对话，不该把正在看的那条顶掉。
- **侧栏状态标记**（`lib/conversations.conversationStatus`，优先级从高到低）：待审批 →
  强调色圆点；进程 `busy`/`starting` → 进度环；完成但没看过 → 绿点；活跃但空闲 → 不画点；
  没有常驻进程 → 灰点。「完成未看」由 `applyEvent` 在 `result` 到达且该对话不是当前打开的
  那条时置位（`doneIds`），`setActive` 打开即清除——不清就会永远挂着绿点。
- **用量统计只认 CLI 给的数字**（`lib/usage.ts` + `store.usage`）：`stream_event` 的
  message_start/message_delta 提供上下文与输出，`result.modelUsage.<model>.contextWindow`
  才是模型窗口（init 里没有）。**上下文只能取单次请求的数**：`result.usage` /
  `result.modelUsage` 是**整轮累计**（SDK 类型：usage 是主循环的 per-turn 汇总、modelUsage
  跨轮累计，与 `duration_api_ms` 同口径），长任务一轮几十上百次请求会把 cache_read 累加到
  几百万——当上下文用就会显示「已用 9.1M / 窗口 976.6K」、进度环顶满（踩过一次）。
  `result` 只补窗口 / 整轮输出 / 整轮输入（`turnInputTokens`）/ API 耗时，`plausibleContext`
  再把超过窗口的存量值判废。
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
  **不报 tok/s**：那是估算值，
  工具循环里同一个回合会上下跳（`lib/usage.throughput` 的窗口加权就是为此而设），
  摆在结论下面读起来却像个精确指标。要看速度去底栏那个用量弹层，那里有它的完整口径。
  **tok/s 用最近一次请求的口径**（`genMs` / `genTokens` = `message_start` → `message_delta`
  的到达间隔与那一次的输出）：整轮输出 ÷ `duration_api_ms` 会把每次请求的首字延迟摊进分母，
  实测 200 tok/s 被读成 70，看上去像模型很慢；上游把整段回复合并下发（算出来超过
  `MAX_GENERATION_TPS`）时不显示速度，别编。
  CLI **不提供**
  「步骤数」「实时 tok/s」「官方上下文百分比」——步数用工具调用次数、tok/s 用上面那对原始
  数据换算、上下文用 (input+cache_read+cache_creation) ÷ contextWindow，都是同一套数据的
  换算，不要在界面上编造。
  **只有一个入口：底栏右侧的圆环 + 百分比**（`UsageStats.tsx` 的 `UsageStats`，≥70% 转琥珀、
  ≥85% 转红），点开的**同一个弹层**里依次是：已用 / 窗口，然后是**一块合并的整体**——
  会话累计的合计 / 输入 / 输出（输入、输出各占一行，不写「会话累计消耗」这种分组标题）
  紧接最近一次请求的未命中缓存 / 缓存读取 / 缓存写入 / 缓存命中（「未命中缓存」就是
  `input_tokens`，即这次没吃到缓存也没写进缓存的那部分，别叫「新输入」，容易读成
  「本轮新加的内容」），最后是生成速度与「累计 = N 轮 · M 次工具 · K 条事件」。**弹层不报本轮消耗**（它在回答下面那行小字里），也不写解释性小字——只摆数字。
  那三行取的是 `usage.sessionTotals`（会话累计 + 本回合已发请求的即时累计），不是裸的
  `sessionInputTokens`：会话累计只在 `result` 到达时才有权威值，首轮跑完之前拿裸值会整块
  不显示（手机上整轮只剩一根占用条）。即时累计见 `applyUsageMessage` 的 `turnCounted*Tokens`。
  曾经把 token 详情拆成输入框下方一颗居中胶囊（`TokenUsage`，图标 + 总量），试过之后又并回来了：
  两个入口的内容互相重复，用户要点两次才能看全一遍。不要再加第二颗按钮。
  `UsageSummary` 只是那行文字（轮数 / 会话累计 / tok/s），不要往它上面挂交互。
- **用量要跟着对话持久化**：每回合结束（`result`）把快照 `PATCH /api/conversations {id, usage}`
  存进 `conversations.json`（内容没变就不发）。重开对话时：转录里的 `assistant.message.usage`
  给出最新的 token 数（更准），持久化那份补上转录里没有的 `apiMs` / `contextWindow`
  （`mergeUsage`）；实时 WS 快照优先，不覆盖。窗口再兜底用设置里的模型窗口。
  只存快照、不存派生指标——tok/s 与百分比都是算出来的。
- 新增事件类型：先改 `transport/types.ts` → 再在 `applyEvent` 里分支 → 最后补测试。
- **退出登录只在需要鉴权时出现**：`info.auth_required` 为真时，侧栏底部在「设置」上方
  显示「退出登录」（收起状态是一个图标按钮）。点击调 `store.logout()`：吊销后端会话、
  清本地令牌、整页重载回到鉴权页；后端不可达也要清本地凭据。unix socket 且未配令牌时
  不显示。
- **系统通道**：`bootstrap` 里 `openSystemChannel()` 打开一条 **不带 id** 的 `/ws`
  （`wsUrl("", token)`），只收应用级事件（`claude.update` / `conversations.changed` /
  `git.changed`）。它与会话连接分开：会话连接随对话开关（关对话、换工作区、删对话都会断），
  更新提示与 Git 订阅跟对话无关，没有打开任何对话时也要收到。系统通道的 `onEvent` 只放行
  这三类再交给 `applyEvent("", ev)`——别的 kind 带着空 sid 会写进各会话的桶里。
  重连成功后补拉一次 `/api/claude/status`（断线期间可能发布了新版）；**Git 订阅要重发**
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

- 总有「仅此次允许」`{allow:true}`、或「拒绝」`{allow:false,message}`；
- 有 `addRules` → 显示「始终允许 xxx」，回包带 `updatedPermissions`；
- 有 `setMode` 且无 `addRules` → 显示「切到 xxx 模式」，同时发一条 `permission_mode`；
- 「编辑后运行」：把 `input` 当 JSON 编辑，回包带 `updatedInput`（后端会透传给 CLI）。

不要把它做成简单的「是/否」——那会丢掉本项目相对 TUI 的增强点。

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
分流）。它**不是审批**：官方工具表里这个工具的 Permission required 是 No，所以不给「始终允许 /
切到某模式」，标题写「模型提问」。三条不能改的：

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

## 6. 样式

- Tailwind v4（`@tailwindcss/vite` + `@import "tailwindcss"`），无 `tailwind.config.js`。
- 颜色用语义令牌（`bg-canvas/panel/ink/line/brand`），强调色 `#D97757`；不要写死 slate/blue。
- 深色主题只认 `<html data-theme="dark">`；系统跟随在 `lib/theme.ts` 解析后写入。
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
  - 复制按钮（`CopyCodeButton`）现在**只有一种色调**：以前分 `dark` / `plain` 两档是因为代码块
    底色写死深色；跟随主题之后，固定的浅色图标在浅色底上等于看不见。
- 移动端优先：侧边栏在 `md` 以下变成抽屉；输入框用 `max-h` 限制高度；
  输入区、设置页底部栏都要留 `env(safe-area-inset-bottom)`。
- 长输出必须折叠或限高（`max-h-80 overflow-auto`），否则会毁掉滚动体验。
- **长对话只渲染最近一批**（`MessageList`）：默认 80 条，顶部「加载更早的 N 条」按批展开，
  展开时用「距底部距离」锚住视口（否则会跳一下）。每条消息是 `memo` 化的 `MessageRow`，
  流式追加只重渲染最后一条；行上带 `content-visibility: auto` + `contain-intrinsic-size`，
  离屏行不参与布局绘制。**不做自己算高度的虚拟列表**：消息高度差异太大，容易抖，
  也会破坏浏览器查找与锚点。
  **估算高度必须按行类型给**（`OFFSCREEN_TEXT` 120px / `OFFSCREEN_ROW` 32px）：统一用
  120px 估一行 28px 的紧凑行时，展开一组 80 行会让滚动高度虚高 2000+px，随着行真正渲染
  一路回缩——手机上表现就是「内容加载不过来 + 位置乱跳」。**过程组内部不做离屏跳过**
  （`MessageRow` 的 `offscreen={false}`）：那一整块是用户主动展开的，行又便宜，
  跳过只会让展开瞬间的高度反复回算。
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
    `hiddenReplyIds`（仅最终回答）、`normalize.turnsFromTranscript`（回放的耗时/用量）、
    `usage.usageFromTranscript`（本轮消耗，漏了就是「本轮 87.2M tok」这种几次唤醒相加的数）；
    另外 `ChatPane` 的轮数与计时行起点也读它。各写一份 `kind === "user"` 必然漂移。
    **它不能成为标题**：`labels` 的会话标题只认 user 条目（通知原文里有 `<task-id>`，
    当标题会变成 XML）；`SubagentPanel` 补的派发消息也只取开头的 user 条目。
    轨迹的轮 prompt 与导出用它的人话标签（`model.wakeLabel`），导出**不写通知原文**。
  - **思考正文按 Markdown 渲染，但不是斜体**（`ThinkingBlock` 用同一个 `common/Markdown`）：
    模型在推理里照样写行内代码、加粗、列表、代码块，按纯文本摊开时这些标记会原样出现在
    界面上，而思考经常就是在罗列文件与结论，恰恰是 Markdown 用得最多的那几处。
    **`italic` 不能加回来**：思考常常几十段，整片斜体在中文下几乎不可读（中文没有真正的
    斜体字形，浏览器只是把字机械倾斜，笔画糊在一起），而且 `*强调*` 本来就该是斜体，
    全篇斜体之后强调就没意义了。「这是推理不是结论」由**字号（12px）+ `text-muted`** 表达。
    `Markdown` 因此多了一个 `className`（字号必须写在**根节点自己**身上才盖得住
    `.chat-text`，外层套一个 `text-[12px]` 是无效的）与 `trailing`（流式光标要挂在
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
    结果同时喂给三处，口径必须一致：`itemsFromTranscript`（打 `interjected`）、
    `turnsFromTranscript` 与 `usage.usageFromTranscript`（都**不**按插话切轮）。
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
  - **紧跟在插话之后的 `result` 是「交棒」，不是收尾**（`lib/process.handoffResult`）：真实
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
  - **文件类工具的标题行是「相对路径 + 体积 + 增删行」，而且能点开**（`tools/ToolFileRow`，
    对齐 DSH 的 file-mutation / read row）：`Read` / `Write` / `Edit` / `MultiEdit` /
    `NotebookEdit` 五个工具共用这一份，别在各自的卡片里各写一遍——「显示成什么、能不能点、
    点了去哪」有分支，分散开必然漂移。
    - **显示**走 `lib/filePath.relativeToWorkspace`：工作区内的绝对路径折成相对写法
      （`backend/config.go` 比 `/vol1/…/backend/config.go` 有用得多），工作区外**原样保留
      绝对路径**——那时前缀不是噪音，它是「这个文件不在这里」的唯一提示。
    - **点开**分三条：工作区内的普通文件 → **一个文件一个独立标签**（`rightTabs` 的
      `file` 种类 + `components/right/FileTabPanel`，对齐 DSH 的 `file:` viewer；
      `ToolOpenFileContext` 那条链由 ChatPane 提供，它会顺手把侧栏打开——只登记请求的话
      侧栏收着时没人消费，点了什么都不发生）；图片 → 就地弹窗（`ImageLightbox`，工具结果里
      的字节优先，磁盘那份可能已经变了；灯箱里的「在右侧栏打开」**同样落成独立文件标签**，
      不是「文件」标签的预览态）；工作区外的非图片 → `openFnosFile` 交给飞牛按扩展名挑默认应用
      （宿主不支持时它自己退成「在文件夹里显示」，调用方不再为 fallback 多弹一次提示）。
      **工作区外的图片也弹窗，不走宿主**（`ToolFileRow.loadOutsideImage`）：思维链里读的
      基本都是 `/tmp/…` 这类临时路径，宿主那边看不到，而端口访问（TCP）时页面根本不在宿主里；
      字节走 `POST /api/fs/host-file`（唯一一条不受工作区围栏约束的图片/PDF 读取口，
      扩展名 + 内容嗅探双重复核、≤8MB），拿到的 data URL 按路径缓存，关掉灯箱再点不重下。
      **不要为此放宽 `/api/fs/raw` 的围栏**：那条是给工作区文件内嵌预览用的。
      能走这条路的扩展名只限后端 `hostFileTypes` 那五个（`isHostImagePath`，不含 bmp/ico）。
      **交出去的必须是折好的相对写法**：侧栏的 `/api/fs/file` 走 `fsapi.cleanRel`，
      拒绝绝对路径。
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
    + `AgentCard.agentTitle`）：MCP 工具（`mcp__…`，显示时只留最后一段）与 CLI 版本漂移带来的
    新工具在标题位上**只有一个裸名字**——`web_fetch` / `SomeFutureTool` 看不出这是模型调了一个
    工具，而不是它自己说了个词。收录过的工具（`TOOL_LABELS`）不加：它们本来就是一句人话
    （`运行命令` / `读取` / `编辑`），再叠「调用工具」是同一件事说两遍，还从后面的摘要里扣掉
    四个字的宽度。子代理那边加的是角色词（`创建子智能体 审查后端`）：只写任务描述的话，
    那一行读起来像一句自然语言，而「子智能体」在页头与右栏标签里已经是固定说法。
    **前缀只加在标题上**：`agentLabel`（按钮、`showSubagent` 的标签、右栏标签页标题）不带头，
    那里写「创建子智能体 …」既长又不像一个名字。
    标题带了前缀之后，**判「摘要与标题重复」要认 `title.endsWith(" " + summary)`**
    （外加完全相等的老口径），不能再只按相等比——否则摘要那一半会在标题后面再写一遍
    （`调用工具 web_fetch  web_fetch`）。前缀与摘要之间那个空格不能省：少了它，
    `运行命令` 会把摘要 `命令` 也当成重复吞掉。
    - **标题的宽度上限只在「右边真有东西」时才生效**（`ToolShell` 的 `titleSharesRow`）：
      `max-w-[45%]`（紧凑）/ `max-w-[50%]`（详细）是给**摘要**留位置用的，不是标题本身的
      规定。摘要为空时还按它卡，标题会先被截成「调用工具 browser_screensh…」，而右侧一片
      空白（截图复现过）。MCP 调用（摘要被清空）与子代理行（摘要就是标题后半截）都会落到
      这一档。规则是**有摘要或路径行才让位，否则标题 `flex-1` 吃掉剩余宽度**，两者都带
      `truncate`——超长仍省略，只是不再提前放弃。`ToolCardHost.test` 两条用例分别钉住两档。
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
    （`MessageList` 传 `stick`、`ProcessGroup` 传自己的 `bodyStick`）。在
    `ResizeObserver` 回调里现算 `scrollHeight - scrollTop - clientHeight` 必然得出
    「不贴底」（内容变高的瞬间 `scrollHeight` 已经变大、`scrollTop` 还没动），于是永远不跟。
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
- **右侧栏停靠要看视口**：`clampWidth` 除了用户拖动值与 70% 视口上限，还要给对话区留
  `MIN_CHAT_WIDTH`（420px）；视口小于 `280 + 420 + 300 = 1000px` 时改成浮层（`fixed` + 遮罩），
  不再和对话抢横向空间。不要再写死 `md:relative` 那一套。
  **宽度必须由「用户偏好 + 当前视口」派生**（`preferredWidth` 存偏好、`useViewportWidth()`
  跟踪 resize、渲染时 `clampWidth(preferredWidth, viewport)`）：只在拖动时 clamp 的话，
  窗口缩小后右侧栏不会自己变窄，会一直把对话挤成一条缝，直到用户拖一下才被纠正。
- 设置页是居中模态（移动端全屏），左导航分「通用 / 目录 / 代理 / 部署 / 访问 / 关于」
  ——模型 / 技能 / 插件 / MCP 四页已移到左侧栏功能区（整页视图，见规则 26.1），
  **模型页排功能区第一位**（整页版 `settings/ModelsSettings`，它自己渲染 `PageShell`：
  标题只由页头给一份；**保存键在页头右侧**、文案就是「保存」，正文底部那条
  `border-t` + 保存行已删掉——整页视图没有页脚，把唯一的动作钉在屏幕最下方既够不着，
  又白白多切一条分隔线）；
  「目录」页只列飞牛已授权目录并提供添加/撤销（`DirsSettings` + `useDirsStore`）：
  **不打开目录、不标目录徽章、不写说明**，列表 `w-full` + 路径 `truncate`（完整值进 `title`），
  撤销前 `askConfirm`。后端给 `error` 时说原因（不在统一网关下 / 缺 token / scope 未声明），
  不能当成「还没有授权目录」；**`protected` 里的路径（应用自己的安装目录 / 数据目录）不给撤销按钮**
  ——后端也会拒绝，见根 AGENTS.md 坑库 [`4.6.2`](../docs/pitfalls/fnos-acl.md)；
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
  （改代理重启、定时投递、启动预热、分叉、MCP 回调）现在都走同一份记录。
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
- **不许用浏览器原生控件承载 UI**：
  - 模态统一 `components/common/Dialog.tsx`（遮罩、标题区、滚动体、底部栏、Esc/遮罩关闭、
    背景滚动锁、移动端底部安全区都在里面）。不要再手写 `fixed inset-0 … rounded-t-2xl`。
    **它必须 `createPortal` 到 body，不要改成就地渲染**：`position: fixed` 相对最近的
    包含块定位，而消息行的 `content-visibility: auto`（隐含 `contain: paint`）就会造出
    一个——浮层被关进那一条消息（小方块遮罩 + 关闭按钮被裁掉 + 桌面上关不掉，图片灯箱
    踩过）。`Dialog.test.tsx` 的「挂载位置」用例钉住这条。
    默认移动端是底部 sheet（表单类）；纯展示类（图片灯箱）传 `centered` 改成视口居中 +
    四角圆角，此时 `max-h` 用 85dvh——留出的上下空间同时兜住刘海与 Home Indicator。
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
  - 确认 / 输入走 `askConfirm` / `askPrompt`（`SystemDialogs` 在 `App` 挂一次），
    **禁止 `window.confirm` / `window.prompt` / `window.alert`**。
  - 按钮统一 `components/common/Button.tsx`（primary/secondary/ghost/danger + sm/md），
    新代码不要再复制 `bg-brand px-4 py-2 …` 这类串。
- `document.title` 默认 `Claude Code`，有活动会话时跟随会话名；结果条不显示费用。
- **右上角「更多」只有「复制会话为 Markdown / 下载 Session 日志」**：设置入口只在侧栏底部，
  不要再往这个菜单里加设置（曾经重复过一次）。下载走 `lib/download.ts`（token 放头里），
  后端是 `GET /api/history/export`，返回的 zip 里是 claude 原始转录，不经二次加工。
- **应用级快捷键是固定键位，不可自定义**（`lib/shortcuts.ts` + `components/layout/ShortcutsDialog`，
  理由与拒绝规则见根 AGENTS.md 坑库 [`4.26`](../docs/pitfalls/shortcuts.md)）：速查面板同时是**唯一**的键位说明处，新增全局键位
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

## 7. 测试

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
  `autofill`、`providerCatalog`、`subagents`、`usage`、`fnos`（宿主判定三条件/回包归一化）、
  `fnosAuth`（回调页路径 / state 比对 / 回包解析）、`dragImage`（拖影替身）、
  `password`（访问密码复杂度：长度/字母/数字/控制字符）、
  `access`（端口范围 1025–65535）、
  `drafts`（按键存取 / 空正文即删除 / 超长不落盘 / 过期与溢出淘汰 / 搬迁与删除 / 坏 JSON 不抛错）。
- 右侧栏纯函数（`workspace`）覆盖 statusOfXY、MM 双分组、unified diff 行号、预览类型、
  `pickRepo` 默认选中。
- 对话纯函数（`conversations`）覆盖工作区归属/最长匹配/归档跳过；`labels` 覆盖
  `conversationTitle` 的三级回落；`normalize` 覆盖 transcript 时间戳保留。
- **组件用 Testing Library**，断言用户可见的结果（文本、按钮），不要断言内部 state。
- 改 `normalize` 时先写一个会失败的用例，再改实现。
- 不要写依赖 `Date.now()` 精确值的断言。

## 8. 常见错误对照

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
