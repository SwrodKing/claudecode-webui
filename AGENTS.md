# AGENTS.md — 项目总览

本文件面向参与开发的 agent / 人类协作者：项目结构、不可破坏的约定、以及踩过的坑。
子目录各有一份更细的规范：`backend/AGENTS.md`、`frontend/AGENTS.md`。

---

## 1. 这是什么

把本地 `claude` CLI 包装成可视化 Web 控制台：

- **单 Go 二进制**，前端产物用 `go:embed` 打进去；
- **两条入口**：unix socket（前置网关注入 baseurl 前缀反代，本机可信）与直连 TCP 端口
  （默认**关闭**，开启后端口 3141、挂在根路径、不需要 baseurl，必须用访问密码登录）。
  开关/端口/密码在「设置 → 访问」里配，密码只存 PBKDF2 摘要；unix socket 入口不校验该密码；
- 后端**常驻 claude 子进程**，通过 `--input-format stream-json --output-format stream-json`
  双向 NDJSON 通信；
- 主对话区**不做终端模拟**，全部结构化渲染：消息流、thinking、工具卡片、diff、审批面板；
  一轮里的**最终回答前面有一条分隔线**（`lib/process.replyDividerIds`）：
  模型常先说「我先看一下这个文件」、跑完思考与工具后再说真正的结论，两者之间
  没有任何边界时读起来像同一段话被截成两截，也看不出后半截才是结论。
  **只给最后一段画、而且只画一条**——过程收起之后，一轮里的过渡正文全部连在一起
  （思考与工具被折成了上面那一行「已完成」），逐段加线就是满屏横线，那是噪音不是
  分界。只有一段正文时不画（纯问答不需要边界）；最后一段之前没跨过过程（思考或
  工具）时也不画（上游把一条回复拆成多个 text 块很常见，凭空多一道线会显得像另起
  了一轮）。被「仅最终回答」藏掉的回复不参与判断——那一档下过渡正文随过程一起收起，
  所以收起态只剩一段正文、一条线都不画；**点开收起行之后过渡正文跟着回来**，那时才重新
  按同一套规则算出那一条（「收没收起」必须只有一份判据，见 `lib/process.collapsedTurns`，
  渲染与隐藏共用它，两边各算一遍就会点开之后只剩过程、过渡正文仍不出现）；
  **这一轮还没结束就一条都不画**（`TurnSpan.finished` → `replyDividerIds` 的第三个参数）：
  跑到一半时最后一段正文只是「此刻说到哪」，模型还会接着说下去，按它画线的话线先挂在
  过渡正文上（截图里那道压在思考过程上方的横线），等真正的结论来了又跳下去。最终回答
  只在轮次收尾之后才成立；
  **它和「已完成」下面那条线都用主题色**（`border-brand/60`）：两条线是同一类边界
  （过程与结论的分界），灰细线在正文里几乎看不见，读起来像排版失误；
- 右侧栏（桌面停靠 / 移动端全屏）是标签页：文件、Git、**执行轨迹**、以及每个终端各占一个标签，
  `+` 回到开始页；桌面还能**全屏**（铺满视口）与**分两栏**（两栏各自一排标签，
  对齐 DSH 的 Split / Fullscreen），移动端抽屉不提供这两项。文件页顶部显示**完整
  工作区路径**（宽度不够从开头省略），并带一个工作区范围的名称/路径搜索
  （300ms 防抖，目录命中会在树里展开定位）。终端是真正跑在 Linux PTY 上的 bash，
  `xterm.js` 只做渲染；
- **授权目录 = 工作区**，持久化在 `workspaces.json`；对话列表来自 claude 转录 +
  `conversations.json` 元数据，启动时恢复上次对话（`--resume`）而不是新建；
- 左侧栏的工作区行（对齐 DSH）**只有图标 + 名字**，不显示对话计数：平时是文件夹，
  收起与展开用**两张不同的文件夹图**（`IconFolder` / `IconFolderOpen`），悬停/聚焦时
  同一图标位换成展开方向箭头（触屏没有 hover，开没开着只能靠那两张图）；
  组里有当前对话时图标带主题色。一个工作区的会话超过 5 条只露最近更新的那 5 条，
  其余折成一行「展开其余 N 个会话」（`sidebarView.SESSION_GROUP_LIMIT`，收起工作区时
  复位；搜索时全露）。折叠的是**排好序之后的尾部**，所以「最近更新」在收起状态下也成立；
- 设置页分「通用 / CLI / 目录 / 代理 / 部署 / 访问 / 关于」：通用放主题、
  语言、字号、过程展示、**繁忙时的发送行为**（排队发送 / 插话发送，Enter 与发送按钮共用
  一档、Ctrl/⌘+Enter 用另一档，只存本机），以及最底部的「自定义」（计时行那一句文案，
  显示宽度 6–12、汉字算 2，只存本机，见 frontend/AGENTS.md 规则 24、26）；CLI 页（第二页）
  自上而下是：默认会话模式 → **默认权限**（新建会话用哪一档）与**命令沙箱开关**（见 4.27）
  这两行**紧挨着**（档位集合由沙箱开关决定，分开放会让人在一个页签里找不到另一半）→
  常驻会话数（默认 8，范围 6–12，步进 2，`manager` 新建时现读）→ 空闲回收（分钟）→
  **最末两项才是子代理限制**（并发上限默认 10、递归深度默认 1 = 关闭嵌套）。
  子代理那两项排在最末：它们只是交给 claude 子进程的环境变量（`settings.Env()` 注入
  `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` / `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`，
  只在会话启动时生效），与「这条对话现在怎么跑」无关，日常最少动。
  **页头那句说明别简化成「只有子代理要新建会话」**：默认会话模式（`--bare` 启动参数）
  与默认权限（建会话时那一档）同样只作用于新建的会话，只是它们的位置被「默认权限紧挨着
  命令沙箱」那条约束钉住了，不能一起挪到底部；
  其余是代理、claude 版本的下载源/安装/切换，
  以及飞牛已授权目录的查看/添加/撤销、端口访问开关、TCP 端口、访问密码（单密码，无用户名）
  与**登录有效期**（12–72 小时、步进 12、默认 24；会话落盘，重启进程不掉登录，见 4.15）；
  **模型页不在这里**（见下面那条功能区）；
- 左侧栏功能区（对齐 DSH）是**整页视图**，不是弹窗：模型 / 插件 / MCP / 技能中心 / 自动化任务 /
  历史记录打开后接管「左侧栏以外的剩余区域」（移动端铺满视口），入口在原地高亮，再点一次
  回到对话；每一行右侧的图钉可取消固定，被取消的入口移入「更多」（点条目照样进入，
  行尾图钉可固定回来），固定状态只缓存浏览器（`ccweb-sidebar-feature-hidden`），
  不进 `settings.json`；模型页（每个提供商的推理强度/图片能力/上下文窗口/最大输出/子代理模型）排第一，
  原来在设置页签里的「模型」已整页搬过来，设置抽屉里不再有它；
- 侧栏底部只有「设置」（需要时再加更新提示 / 退出登录）：**对话连接状态不显示**，
  它既不能点也不改变任何行为，那颗绿点只是噪音（进行中 / 待审批已经由会话行的 `StateDot` 表达）；
- **会话模式（标准 / 极简）是进程启动参数，对话一开始就固定**：新对话页在工作区选择器
  右侧有一枚模式胶囊（`WorkspacePicker.tsx` 的 `ModePicker`），选中的档位随
  `POST /api/session {mode}` 发给后端，落进 `conversations.json` 的 `mode`；设置 → CLI 页
  顶部是**默认档位**，只存本机（`ccweb-session-mode`，与主题同一类，不进 `settings.json`）。
  **胶囊只改「这一次新建」**（`store.newChatMode`，`null` = 没选过、用默认档；
  新建结束复位回 `null`），绝不写回本机偏好——那是设置页的事，在胶囊上随手选一次
  不等于改了全局默认。存 `null` 而不是把偏好抄一份，设置页改完默认档之后正开着的
  新对话页才会立刻跟上。
  极简模式 = `--bare`（见 4.24），不是 `CLAUDE_CODE_SIMPLE` 环境变量（理由也在 4.24）。
  **恢复 / 重启一律沿用记录里的模式**，不认请求里带的（`Server.conversationMode`）：
  按请求来的话，换个页面重开对话、改代理重启、定时任务投递都会把极简悄悄换回标准。
  复用同工作区的空壳时若模式与当前选择不一致，**不收那条空壳当新对话**——照「换工作区」
  那条逻辑把它收掉、在目标目录新建，否则用户在新对话页选的档位会被静默忽略；
- 输入框 `+` 是添加菜单（对齐 DSH）：本地文件/图片、从飞牛选择、以及 claude 的 `/` 指令；
  输入 `@` 打开工作区文件引用（Tab 进目录、Enter 引用，菜单里也能调起飞牛选择器，见 4.16）；
  附件随 prompt 发送，其中图片在用户气泡里直接显示并可点开大图（粘贴截图也走这条路）。模型与推理等级是 DSH 风格的两级菜单（按提供商分组，不显示图片标记；
  档位是「默认（不向 API 声明）+ 模型声明的档位」，默认选中「默认」；**切换档位要重启进程，
  确认即重开**（`--effort` 只在启动时固定，CLI 没有 `set_effort`）——不要做成「等这一轮
  结束再自动重开」：延迟重开是逐会话状态，而档位是逐对话的设置，两者一叠加，在 A 里改完
  档位之后 B 的底栏也会挂上一条「将在重开会话后生效」，而那条对话的进程根本不是在那个档位
  下起的。所以和跨提供商一样先 `askConfirm`（重启会中断正在进行的一轮），不确认就什么都不改；
  **模型 / 提供商 / 推理档位都是逐对话的**：设置里的 `selected` 只是**新建对话的默认值**，
  在一条已有对话里选模型只改这一条（先 `PATCH /api/conversations {provider,model,effort}`
  落进记录，再热切换或重开），并顺手把 `selected` 更新成这一份——那是「下一张新对话页
  默认用哪一档」，**不会回头改别的已有对话**（它们各读自己的记录）。旧行为是重开任何
  对话都读全局，于是列表里每一条都跟着换（用户报的「切换模型时所有对话的模型都同步
  切换」）。重开任何已有对话（resume / 空闲回收 / 改代理 / 定时投递 / 预热 / 分叉）都必须读
  `conversations.json` 里记的那份（`manager.ModelRef`），不能回落到全局 `selected`；
  只有新建会话与「记录里还没有模型」的老对话才用全局。**跨提供商切换模型要重启进程、但不新建对话**：地址与密钥是进程启动时的
  环境变量，CLI 没有能改它们的控制请求；所以按同一 id `close` → `POST /api/session {resume}`
  （空对话由后端 `StartFresh` 同 id 新建），界面先 `askConfirm`——重启会中断正在进行的一轮。
  **不要 close + create 新对话**：那会丢掉当前上下文，并在侧栏堆出一串「新对话」；
- 左侧栏品牌图标使用 `frontend/src/assets/claude-code.svg`；鉴权页（TokenGate）复用同一个
  `BrandMark`（不套色块：logo 本身就是陶土色）；浏览器标签页图标（`index.html` 的
  `<link rel="icon">`）也指向这一份 SVG，不要另放一份 favicon 让两处图标各自漂移；
  前端不允许呼吸灯/无限 pulse 动画。

部署约定：**只部署 `ccweb` 本身**。`claude` 不随包分发、也不回退 PATH、也不接受环境变量覆盖：
只能由「设置 → 部署」从 npm 平台包按版本下载到
`CCWEB_DATA_DIR/claude/versions/<版本>/claude`，面板里切换生效版本。

## 2. 架构

```
浏览器 (React)
   │  WebSocket /ws?id=<session>
   ▼
gateway（unix socket，网关前缀 baseurl；TCP 端口 3141，根路径）
   │  订阅/广播
   ▼
hub ── manager ── session ── process ── claude (NDJSON)
                                         │
                     history ← ~/.claude/projects/**/*.jsonl

右侧栏：gateway ── fsapi（文件树/预览）
                 ── gitctl（系统 git CLI）
                 ── terminal（PTY + /ws/terminal）

对话：gateway ── conversation（conversations.json）
              ── history（claude jsonl 摘要 + transcript 回放）
              ── manager.Resume（--resume <uuid>）
```

分层职责（**不要跨层调用**）：

| 层 | 可以依赖 | 禁止 |
|---|---|---|
| `gateway` | manager 接口、history、project、workspace、authz、hub、fsapi、gitctl、terminal | 直接操作 `exec.Cmd`、直接读 claude 输出 |
| `fsapi` | 标准库 | HTTP / 鉴权（由 gateway 负责） |
| `gitctl` | 标准库、系统 `git`、`netproxy`（只拿代理环境变量） | shell 拼接、HTTP |
| `terminal` | 标准库、Linux PTY ioctl | HTTP / WS 帧（由 gateway 负责） |
| `conversation` | 标准库 | claude 转录解析（由 history 负责） |
| `agent/manager` | `agent/session`、`agent/process`、config、settings | 处理 HTTP / WS |
| `agent/session` | `agent/protocol` | 知道文件系统布局、知道前端协议 |
| `agent/process` | 标准库 | 启动会话、解析 NDJSON |
| `claudebin` | 标准库 | 启动 claude、决定会话参数 |
| `trimapi` | 标准库 | 知道 HTTP 路由 / 前端协议（只经飞牛 apiscope socket 出站） |
| `schedule` | 标准库 | 起会话 / 发消息 / 建对话（只算时间、存任务、调 deliver 回调） |
| `agent/protocol` | 标准库 | I/O、状态机 |

`gateway` 对 manager 只依赖 `SessionManager` 接口（见 `gateway.go`），
这样网关可以在没有 claude 二进制的机器上跑单测。

## 3. 不可破坏的约定

1. **入口只有两条：unix socket 与一个 TCP 端口**。不要再加第三个监听端口或让 TCP 也挂 baseurl：
   TCP 通道固定根路径、无前缀；unix 通道固定 `CCWEB_BASEURL`。两条通道的凭据规则见
   `internal/authz`（TCP 必须用访问密码登录换会话令牌，unix 免密）。
   **唯一的例外是调试通道**（`--debug` / `CCWEB_DEBUG_ADDR`，见 4.25）：它是**排障用**的
   第三条监听，不参与设置页、不随端口开关变动，三条约束缺一不可——**只绑回环**
   （`config.NormalizeDebugAddr` 把任何非回环地址改写成 `127.0.0.1`，`gateway.ListenDebug`
   再拒收一次）、**只在显式开启时存在**、**免访问密码但仍校验 `CCWEB_AUTH_TOKEN`**。
   不要把它做成「第二个可配置端口」：那会让「局域网免密入口」变成一次配置失误的事。
2. **路径全部来自环境变量**（`CCWEB_*`）。禁止硬编码 `/tmp`、`/var/apps` 之类。
3. **baseurl 在运行期决定**。前端资源用相对路径，`index.html` 由后端注入 `<base href>`；
   前端任何请求必须走 `runtimeBase()` / `apiUrl()` / `wsUrl()`。
   **TCP 通道（前缀为空）也要注入 `<base href="/">`**：资源是 `./assets/…` 这种相对
   路径，而 SPA 路由可能不止一级（`/oauth/mcp/callback`）。没有 `<base>` 时浏览器按
   **文档地址**解析相对路径，会去找 `/oauth/mcp/assets/index-xxx.js` —— 全部 404、
   整页白屏，而且报错只在网络面板里。以前只有根路由，「空前缀原样返回」看不出问题。
4. **`--permission-prompt-tool stdio` 不能删**（`process.Args`）。删了之后需要审批的工具
   会被 fail-closed 静默拒绝，前端永远收不到 `can_use_tool`。
5. **`initialize` 必须由客户端先发**，且要在进程启动后立刻发。顺序错了会死锁。
6. **控制响应不得阻塞读循环**。`session.handleLine` 里的写操作一律走 `writeAsync`：
   入队就返回，不等 ack（队列满直接 `Close`，绝不把读 stdin 卡死在写不进去上）。
   串行化由独立的 `writeLoop` 保证（`writeNow` 里 `wmu` 加锁）。`writeLine` 是
   「要拿到写入结果」的版本，只能用在读循环**之外**的地方。
   **写本身有 10 秒超时**（`session.WriteTimeout`）：`tr.Write` 在管道写满时会一直阻塞，
   而 `writeLine` 的调用方是 HTTP 处理器（prompt / 审批回包 / 切模式），没有超时就是
   「点发送之后请求永远不返回」。Linux 的 pipe 不支持 `SetWriteDeadline`，所以在
   goroutine 里写、主流程等结果或超时；超时按「会话不可用」处理。
7. **未实现的控制请求子类型必须回 `unsupported_request`**，不能让 CLI 干等。
8. **鉴权按通道区分，且端口访问默认关闭**。新增 HTTP 路由要挂 `s.authed`；WS 必须校验 token。
   环境变量 `CCWEB_AUTH_TOKEN` 两条通道都校验；端口访问开启后，TCP 通道必须登录
   （`POST /api/auth/login` 用访问密码换会话令牌，unix socket 是本机可信入口、免密）。
   密码只存 PBKDF2 摘要，**任何接口都不得回传密码、摘要或把密码当令牌**。
   `/api/info` 的 `auth_required`/`auth_mode`/`channel` 必须按本次请求的通道回答，不能给全局答案。
9. **日志只在异常/失败时输出**。不要加启动横幅、例行生命周期日志。
10. **不提交构建产物**：`bin/`、`frontend/dist/`、`embed/assets/`、`.gocache/` 等见 `.gitignore`。
11. **会话 cwd 必须在授权目录内**。`POST /api/session` / `/api/session/ensure` 都要过
    `workspace.Allows`；`CCWEB_PROJECTS_ROOT` 是默认授权目录，不是任意路径的通行证。
12. **恢复对话用 `manager.Resume`**（同一 id 去重），不要用 `Ensure`/`Create` 造新会话；
    `Ensure` 只保留给旧客户端按目录兜底。后端预热与前端同时恢复时必须靠 createMu 去重。
    唯一的例外是**新建后还没发过消息、claude 那边没有转录**的对话：它走
    `manager.StartFresh`（同一个 UUID 作 `--session-id`），id 不变、`--resume` 不参与。
13. **右侧栏的所有路径都必须过授权**。`/api/fs/*`、`/api/git/*`、`/ws/terminal` 都先校验
    `cwd` 在授权目录内；相对路径解析符号链接后仍要留在工作区内。原始字节预览只放行
    图片/PDF 白名单，并带 `CSP: sandbox`——不要让工作区的 HTML/SVG 以同源页面执行脚本。
14. **Git 只调 CLI、不经 shell**。路径参数前加 `--literal-pathspecs`，rev/hash/分支前加
    `--end-of-options`；提交沿用用户全局身份，禁止设置 `user.name/email`。
15. **claude 二进制只能来自托管版本**。不要加 PATH / 程序同目录 / 环境变量回退：
    NAS 上经常同时存在几份 claude，"跑的是哪个版本"必须能在界面上看到、且只能由面板切换。
16. **对话 id 必须稳定**。新建会话用 UUID 作为 `--session-id`，恢复用同一个 UUID `--resume`；
    `Info.ID`、转录文件名、`conversations.json`、前端 active id 必须是同一个值。
    不要用「按 cwd ensure 一个新的」来恢复旧对话——那会造出新对话、丢掉上下文。
    **唯一的例外是 `/clear`**（见 4.7 的 `conversation_reset`）：claude 自己换了会话 id
    并把后续轮次写进新转录，我们跟着它走——否则重开对话会按旧 id `--resume`，
    把用户**刚刚清掉**的上下文又读回来。这条路径是 `session.KindSessionReplaced`
    → `conversation.Rekey`，只迁应用元数据、不动转录，旧 id 留一份 `superseded_by`
    墓碑（列表不列、历史记录仍可翻）。它稳住的正是本条规则的用意，不是绕开它。
17. **禁止模型回退**。`settings.Env()` 固定注入 `CLAUDE_CODE_NO_MODEL_FALLBACK=1`。
    CLI 会在好几条路径上悄悄换模型：可用性回退链（主模型不可达时换 tier 默认值）、
    积分 consent gate 的替换、**拒答回退**（换个模型绕过 `stop_reason=refusal`）。
    界面上写着「当前模型」就必须真的是那个模型。别靠「`ANTHROPIC_DEFAULT_*` 恰好都指向
    同一个模型」来保证——那只是让回退链被 CLI 的「不得回退到自身」过滤掉，
    一旦用户配了第二个模型就会重新长出回退。
    副作用只有一个（可接受）：上下文压缩本来会**换模型**生成摘要，现在压缩失败会明确
    报 `model substitution is disabled`，而不是静默换一个模型去做。
18. **本地 AI 开发禁止开分支提交**。所有改动直接提交到当前分支（`master`），
    不要 `git checkout -b` / `git switch -c`、不要建 worktree、不要开 PR 走分支流程。
    这是单人本地开发：分支只会让「刚才改的那份代码在哪」变模糊，而项目没有需要隔离的
    并行协作方。注意这与「AI 默认先开分支」的通用习惯相反——那条习惯**不适用于本仓库**。

## 4. 踩过的坑（都已在代码里修好，别改回去）

### 4.1 协议时序

- **先发 `initialize` 才有输出。** 反过来等输出再发 initialize 会死锁到超时。
- **`request_id` 的位置不对称**：`control_request` 在顶层，`control_response` 在
  `response.request_id`。`protocol.Decode` 已处理，改解析逻辑时注意保持。
- **`stdin` 不能关。** 关闭等于结束会话；常驻会话必须用管道逐行写。

### 4.2 审批链路

- 不带 `--permission-prompt-tool stdio` → 无 `can_use_tool` 事件；
- 工作目录内的安全命令（如 `echo`）会被**自动放行**，拿它测审批会误判。用
  `rm -rf <工作目录外的路径>` 之类才会触发。
- **「跳过权限」不是普通模式**：`set_permission_mode bypassPermissions` 只在「启动时带了
  `--allow-dangerously-skip-permissions`」的会话里被接受，否则 CLI 回
  `Cannot set permission mode to bypassPermissions because the session was not launched
  with --dangerously-skip-permissions`（实测 2.1.325）。所以 `process.Args` 一直带这个
  **能力开关**（按 `supportsFlag` 探测）：它不会让会话以 bypass 启动——带上它 +
  `--permission-mode default` 时第一轮照常弹审批，切过去之后才自动放行。
- 审批挂起期间进程和内存（约 176 MB）一直占着。长时间等人工的场景应改用
  PreToolUse hook 的 `defer`（会以 `tool_deferred` 退出，决策状态落库），
  当前版本尚未实现。
- **审批是会话级状态，不是浏览器本地状态**：`can_use_tool` 会群发给该会话的所有
  连接（多台设备 / 多个标签拿到同一个 `request_id`），而 CLI 只认第一份回包，之后
  不会再发任何东西暗示「这条已经处理完」。所以 `session.forgetPermission` 必须广播
  `permission.resolved{request_id}`，前端据此撤卡片；中断（`Interrupt`）同理，整轮
  审批作废时后端 `clearPermissions` 逐条广播。少了这条事件，别的设备上的卡片会
  永远挂着、一轮里越攒越多（曾经的 bug）。回包之后前端**仍然**本地乐观删除一次，
  事件是给其他连接的。

### 4.2.1 模型提问（`AskUserQuestion`）

- **它走 `can_use_tool`，但不是审批**：官方工具表里 `AskUserQuestion` 的 Permission required 是 **No**。
  前端按 `tool_name` 分流到 `AskUserQuestionPanel`，标题写「模型提问」，不给「始终允许 /
  切到某模式」——那两颗按钮对提问没有语义（`permission_suggestions` 一般是空的）。
- **答案必须放在 `updatedInput` 里**：`{questions: <原样回传>, answers: { [问题原文]: label | label[] }}`。
  只回 `{behavior:"allow"}` 不带 `updatedInput`，模型拿不到任何选择（等于没答）。`response`
  是整卡级的自由回复，带上它 CLI 会用「The user responded: …」替换整份答案——逐题作答时别用。
- **逐题拒绝，不整批作废**：claude 的 answers 是 `{问题原文: label|label[]}`，没有 DSH 那种
  空 `selected: []` 的合法值，所以「这题不答」以**一句占位文本**回给模型
  （`（用户跳过此题，按你的最佳判断继续）`，`lib/askQuestion.ASK_SKIP_*`，按界面语言给），
  模型读得懂、也不用改系统提示词解释「空值是什么意思」。**每题独立**：跳过某一题不影响
  其他题，全跳过也能提交；别把「不回答」做成 `allow:false` 的整批拒绝——那会让人以为只跳过了
  当前这题（踩过）。整批放弃走输入框的「停止」（中断整轮）。
- **提交前自检**：每题必须选一项、写一段非空文本、或明确跳过，否则
  `firstUnanswered` 跳回第一道未处理的题并内联提示，不发回包。
- **推荐项只加徽章、不预选**：`(Recommended)` / `（推荐）` 只是标签，CLI 的 idle 超时只会提交
  「对话框里已选中的」，我们本地的预选它根本拿不到；预选只会让人以为「已经答了」。
- **`askUserQuestionTimeout` 只提示、不改**：默认 `never`（v2.1.200 起，2.1.198/199 曾短暂默认 60s），
  取值 `60s` / `5m` / `10m`，**只在用户级 settings 生效**。后端读
  `$CCWEB_CLAUDE_HOME/.claude/settings.json` 的同名顶层键，经 `/api/info` 的
  `ask_question_timeout` 给前端，卡片上提示「不回答的话 CLI 到点会自己收尾」；ccweb 不替用户改设置。
  它在 stream-json 路径上到底会不会触发、超时用什么答案结算**都未实测**，别当已知行为用。
- **子代理不能提问**（官方限制），卡片因此不处理 agent 归属；`dontAsk`（不询问）模式下
  `canUseTool` 不被调用，提问到不了前端，模型会自己往下走。
- 作答草稿按 `request_id` 存浏览器本地（`lib/askDrafts.ts`）：切对话 / 重载回来还在；
  提交成功、`permission.resolved`、进程结束、中断时清掉，避免下次同 id 的卡片带着过期答案回填。
- **答完之后两层都画**（对齐 DSH 的 `QuestionToolRow` + `question-reply`）：
  ① **过程里留一步**——`AskUserQuestion` 照旧是过程（`isProcessItem` 返回 true），
  简洁档折进组头（组头给「执行了命令并向你提出了问题」，见 `toolCategory` 的 `ask` 类），
  标准/详细档是「提问 · 已回答」这一行，点开是完整的选项卡片（`AskQuestionCard`）；
  ② **正文流里再挂一枚气泡**（`components/tools/AskReplyBubble`）：右对齐 `bg-bubble`，
  题目 + header + 用户给的答案，右下角时间与复制。
  **气泡不是过程，所以它挂在过程块之外**（`MessageList` 的 `repliedAsks`）：整轮收起、
  或者简洁档把组折起来时，步骤跟着藏，气泡照样看得见——那是用户说的话，不是过程。
  **别把这条判成「不是过程」来实现气泡**：那样步骤（以及点开就能看的选项卡片）就没了，
  一轮里相邻的工具调用还会被它劈成两组。**还在等回答 / 被拒 / 结果读不出答案**的那几条
  只有卡片、没有气泡：没有可展示的答案，凭空造一枚气泡等于把结果原文吞掉。
- **`tool_result` 是人话，不是 JSON**（实测 2.1.325 的 `mapToolResultToToolResultBlockParam`）：
  `Your questions have been answered: "问题"="答案", … You can now continue with these answers in mind.`
  有自定义回答时前缀换成 `The user answered: … Read the answers carefully …`，
  一道没选的题写成 `"问题"=(no option selected)`（CLI 的 `JLn="(notes only)"` 是同一场景的另一半）。
  多选是数组被模板插值，于是变成 `A,B`（逗号后没有空格）。`lib/askQuestion.answersFromResult`
  JSON 与人话两种都认，`answersOfQuestions` 再按已知 label 把多选拆回数组。
  **别只留 JSON 那条**：真机数据走人话，只认 JSON 时卡片上所有选项都是未选、答案一个字都不显示。
  **人话解析必须按已知题目锚定**（`"<题目原文>"=`），不能按形状切：CLI 不转义引号，题干
  自带一个 `"` 就会切出伪键（`"Why foo="bar"?"="A"` → 键 ` bar?"`），结果「一道题都没配上」
  却返回非空 map——气泡显示「没有记录到答案」，真正的 `tool_result` 被吞掉。
  锚定后切片的终点是**下一道题的锚点**，答案里带引号也不会连收尾句一起吞。
  `(no option selected)` 与 `(notes only)` 是同一件事（这题没选），都归成 `ASK_NO_SELECTION`；
  一条都配不上就返回 `null`，交回工具卡片原样展示结果。

### 4.2.2 CLI 撤回审批（`control_cancel_request`）

- 除了「用户按停止」（走 `Interrupt` → `clearPermissions`），CLI 还会**自己**撤回一张
  `can_use_tool`：另一台设备已经作答、remote worker 接手、或者上游判定这张卡不必再问。
  撤回走的是**另一种帧**：
  `{"type":"control_cancel_request","request_id":"<被撤回的 id>"}`。
- **语义是单向的，不回包**：发送方立刻停止等待并忽略之后到达的同 id `control_response`；
  收到的一方直接当作废。我们回一条 `control_response` 等于在回答一条已经取消的请求。
- `session.handleLine` 认这个类型 → `forgetPermission(request_id)`，复用已有的
  `permission.resolved` 广播链路（多设备撤卡靠的就是它）。**不处理的话，卡片会永远挂着**，
  和 4.2 里记的「多设备卡片永远挂着」是同一类问题的另一半。
- 顺手也收掉我们自己发的、被撤回的控制请求（`pending[id]` 立刻回 error），
  否则那个 `request()` 会一直挂到超时。

### 4.2.3 `keep_alive` 必须丢弃

- CLI 在长跑的控制请求期间会周期发 `{"type":"keep_alive"}`（无载荷）。
  它**不能走 default 分支**：那样会被当成一条普通 cli 事件转给前端、并进入重放缓冲
  （`replayMaxEvents=4096`）。几十条心跳足以把真正需要补发的历史挤掉，
  断线重连时就少一段消息。`session.handleLine` 里第一个 case 直接 `return`。

### 4.2.4 别的对话在等审批（跨对话提示）

- **`permission` / `permission.resolved` 只走会话 topic**：只发给订阅了那条对话的连接。
  而「当前打开的不是这条对话」恰恰是最常见的处境——用户切到 B 里干活，A 的回合却卡在
  `can_use_tool` 上。CLI 不会超时，空闲回收也不碰 `busy` 的会话（见 4.19.1），
  不说一声的话，A 会一直挂着，用户要等自己点回去才发现。
- **系统通道推 `session.attention {id, pending}`**（`Server.BroadcastSessionAttention`，
  装配层在 `KindPermission` / `KindPermissionResolved` / `KindClosed` 时调用）：
  条数从会话的挂起表现算（`PendingPermissions`），**不要在闭包里另记一份**——审批的
  到达/回包/撤回/整轮中断各自改那张表，另记必然漂移。`pending=0` 表示「已经不等人了」。
- **列表带上 `pending`**（`conversationEntry.Pending`）：它是「从没打开过的对话」与
  刷新页面之后唯一的来源。前端 `attention` 两处来源缺一不可——列表整份对齐、
  推送实时改一条；列表请求发出之后到达的推送更新，不能被那份（更旧的）快照盖回去
  （`attentionAt` 记每条最近的推送时刻）。
- **前端 `lib/attention` 算「除当前对话外还有谁在等」**，对话区顶部横幅
  （`ChatPane`）与侧栏 `StateDot` 共用这一份口径；两处各算一遍就会「横幅说有、
  侧栏那行没点」。取 `perms` 与 `attention` 的较大值：本地刚点完、推送还在路上时
  宁可多提示一下，也不要把真在等审批的对话藏起来。
- **横幅不是 toast**：审批挂起不会自己结束，提示也必须一直在（toast 几秒就没了）。
  **不做自动跳转**——切走用户正在看的对话是打断，给一个「过去处理」按钮由他决定；
  **不给关闭键**：关掉之后这条事实仍然成立。
- **「已结束」不进这条横幅**：完成不需要用户动手，横幅这条通道只留阻塞项；完成未看
  仍然是侧栏那一行的绿点（`doneIds`），两者不要混。
- **`session.attention` 不能交给 `applyEvent` 的 sid 分桶那套**：系统通道的 sid 是空串，
  `permission` 分支会把它写进 `perms[""]`。它自带 `id`，单独一个 case。

### 4.3 Go 侧

- `os.Pipe` 有内核缓冲，`net.Pipe` 没有 —— 测试里用 `net.Pipe` 很容易自锁。
- 环境变量重复时**后者生效**：`process.CleanEnv` 先剔除 `HOME`/`PWD` 再追加。
- **不能剔除 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`**：自定义中继是本项目的基础能力。
- **启动器可能不给 PATH**：飞牛（fnOS）的 fpk 启动脚本漏写 `export PATH="$PATH"` 时，
  应用是被空环境 exec 起来的——进程里**没有 PATH 变量**，而 Go 的 `exec.LookPath`
  对空 PATH 直接失败（不会回落到 `/bin:/usr/bin`），于是 git 面板（spawn `git`）与
  内置终端（找 `bash`/`sh`）双双不可用，claude 会话却正常（它用托管版本的绝对路径）。
  `internal/envpath` 负责兜底：启动时 `Apply()` 补进程 PATH，`process.CleanEnv` /
  `gitctl.gitEnv` 给子进程补，`terminal.FindShell` 还有 `/bin/sh` 绝对路径兜底。
  **新增任何 spawn 系统命令的代码都要意识到 PATH 可能为空。**
- `go:embed all:embed` 要求目录存在；`embed/.gitkeep` 负责保留目录，
  `embed/index.html` 是构建产物、已在 `.gitignore` 里，`make clean` 直接删除。

### 4.4 对话持久化

- **`--resume` 不会回放历史**：claude 只把新回合写 stdout；界面历史必须靠
  `/api/history/transcript` 读 jsonl，再用前端 `applyCLI` 回放。别指望连上 WS 就有旧消息。
- **转录回放必须保留时间戳**：`applyCLI(items, msg, at)` 的第三参数用于历史行；
  不传则用 `Date.now()`，会让所有旧消息显示成“刚刚”。
- **空对话不要落元数据**：新建后还没首条消息时，后端只在 manager 列表里展示；
  首条 prompt 成功才 `conversation.Touch`。否则后端重启后会出现无法 `--resume` 的幽灵条目。
  **恢复（`POST /api/session {resume}`）也不例外**：以前只要带 `resume` 就 touch，于是
  「重进一次空对话」（页面刷新后 bootstrap 会恢复 active id）就把幽灵条目写进了
  `conversations.json`——APP 重启后前端按它 resume，CLI 回
  `No conversation found with session ID: …`，界面上只有一个永远起不来的对话。
  现在的三段防线：① **没有转录的 id 不走 `--resume`**，改用 `manager.StartFresh`
  （同一个 UUID 作 `--session-id` 新建：id 不变、转录照旧按这个 id 落盘）；
  ② 只有「有转录，或已经有元数据」才 `touchConversation`——**新建的空对话不能落记录**，
  但已经存在的记录（例如用户重命名过的空对话）打开时照常刷新最近活跃；
  ③ `GET /api/conversations` 不展示「没有转录 + 没有标题 + 没在跑」的条目
  （记录保留，转录真出现时会自己回来），
  启动预热也先 `history.TranscriptExists` 再 Resume。
- **「还没有记录」不是错误，别把它报给前端**：空对话不落元数据，所以任何「按 id
  写记录」的动作在空对话上都会拿到 `conversation.ErrNotFound`。把它当失败回一条
  `error` 事件的话，代价远不止一句话：那条事件进 `items`，「这条是不是空对话」的
  判据（`isNewChat` → `lib/titles`）随即变成 false，「新对话」复用不到它，每点一次
  就多堆一条同名空壳（用户截图：「新对话切换权限会出错，新对话会堆积」）。
  `ws.go` 的 `permission_mode` 分支因此**只吞 `ErrNotFound`**，其余写盘失败照旧要报。
  同理，前端判「本地有没有内容」一律走 `lib/titles` 的 `hasConversationContent` /
  `contentItemCount`（`error` / `system` 是运行时提示，不是谁说过话）；**不要**再写
  `items.length > 0`。
- **删除会真的删掉转录**：`DELETE /api/conversations?id=` 先 `Manager.Close`（等进程退出，
  CLI 收尾时还在往转录里追加），再 `history.DeleteTranscript` 删主 jsonl 与会话目录
  （子代理转录 / 插话记账），最后 `conversation.Delete` 写 `deleted` 墓碑。
  **顺序不能换**：先删文件的话 CLI 会把文件重新建出来，留下一个半截转录。
  删除失败时不写墓碑并回 500——记录留着用户才能重试。
  墓碑仍然要写：它挡住「列表重新扫出这一条」与 `POST /api/session {resume}`
  （那份转录已经不在了，`--resume` 只会让 CLI 直接退出）。
  列表/自动恢复都要跳过 deleted/archived。
  空对话（本来就没有转录）删除照常成功——`ErrTranscriptNotFound` 不算失败。
- **老版本软删除的残骸要在历史记录页底部给一个出口**（`OrphanTranscripts`）：
  升级前删掉的对话只有 `deleted` 墓碑、jsonl 原样留在磁盘上，它们被墓碑挡着、
  侧栏看不到，也就没有任何入口能清掉。`GET /api/conversations/orphans` 列出
  「墓碑在 + 转录也还在」的那些（带体积与消息数，体积含会话目录整棵树），
  `POST /api/conversations/orphans/purge`（`ids` 为空 = 全部）删转录 + `Purge` 掉墓碑。
  **一条都没有时整块不渲染**：新装的人永远不该看到它。**只认 `deleted` 墓碑**
  （归档的还在列表里，不能混进来）；进程还活着的跳过；逐条独立，单条失败不影响别的。
  别把它做成常驻功能，也别顺手让它处理「归档」——那是两件不同的事。
- **列表摘要有缓存**（`history.List` 的 `summaryCache`）：`GET /api/conversations` /
  `GET /api/history` 每次都会列出 projectsDir 下**每一份** jsonl，而旧实现把每份都从头
  解一遍（逐行 `json.Unmarshal`，单份上限 `maxScanLines` = 20000 行）——实测 40 份 ×
  20000 行要 **1.7–2.2s**，而归档/取消归档、打开对话、跨设备同步后面都挂着一次列表重建，
  NAS 上就是「点一下等一秒」。转录只会被追加，所以按 **路径 + mtime + size** 缓存摘要
  （命中 0.6ms），文件没变就不重扫；mtime/size 必须在读文件**之前**取（claude 可能正在
  追加，取晚一步会把偏新的键配上半截内容）。条目随 List 按「本次没见到的」清掉，
  **只清被扫目录下的**（同一进程里 List 会被多个目录调用）。
- **自动预热不是新建**：`CCWEB_AUTO_START` 只恢复 `LastFor` 或最近转录；没有对话就什么都不做，
  由前端创建第一条。改回 `mgr.Ensure` 会让每次重启多一条空对话。
- **分叉（`POST /api/conversations/fork`）不改写原转录**：CLI 的
  `--resume 旧 --fork-session --session-id 新` 把历史复制到新 id 下（2.1.326 实测），
  新转录文件名就是我们生成的 UUID，与列表 / `activeId` 同源。不要自己去复制 jsonl。
  没有转录的空对话（400）与已删除的对话（409）必须在**起进程之前**挡掉：CLI 的
  `--resume` 找不到会话会直接退出，那时我们只会留下一条永远 resume 不了的元数据。
- **「最近更新」排序必须按真实时刻比，不能比字符串**：`last_active` 后端给的是 Go 的
  RFC3339（偏移跟着时间值走，转录解析出来常带 `+08:00`），前端乐观更新写的是
  `new Date().toISOString()`（永远 `Z`）。`localeCompare` 比的是字面量，
  `2026-01-05T10:00:00+08:00` 会排在 `2026-01-05T02:00:00Z` **之后**——同一时刻的两条
  就此定死了一个错误顺序，这就是「排序偶尔不生效」的来源。统一走
  `lib/conversations.timeValue`（`Date.parse`）+ `sortByRecent`，别再手写 `.sort(localeCompare)`；
  侧栏、历史记录页、`store` 里两处「同工作区下一条」都用它。
- **claude 转录会包含 sidechain / meta / queue-operation 行**：回放只取
  user/assistant/system/result 且跳过 `isSidechain`/`isMeta`，否则子代理和系统提醒会混进主消息流。
- **`<task-notification>` 是 CLI 注入的 user 行，`isMeta` 是 `null` 不是 `true`**：
  后台命令 / 子代理结束时它被当成一条普通用户消息写进转录，顶上的 meta 过滤挡不住。
  **不能渲染成用户气泡**——那就是一坨原始 XML（`<task-id>`、`<output-file>`、英文
  `<note>`）；**但也不能整条丢掉**：它是**新的一轮**（见 4.8 的 `WakeItem`，CLI 的
  `turnPosition.turnIndex` 在通知处递增）。前端把它变成一条 `wake`（轮次触发条），
  所以「轮次计数」**确实**会多一格——这是对的，与 CLI 一致；错的是一格都不多。
  前端 `lib/normalize.isTaskNotification` 与后端 `history.isTaskNotification`
  是同一条规则的两份镜像（**两边都要改**），都只认「整条消息就是这一个块」——
  用户正文里贴了这段 XML 时前后还有自己的话，不会命中。
  后端那份管的是**另一件事**：列表的消息计数、会话标题、preview 要跳过它，否则一条
  以「后台命令跑完了」开头的对话在侧栏里会叫 `<task-notification> <task-id>…`
  （后端不往界面上发消息流，所以它那边「跳过」与前端「留一条 wake」不冲突）。
- **`[Image: …]` 附图注解同样是 CLI 注入的 user 行，而且实时流上没有 `isMeta`**：
  用户发图 / 模型 Read 一张图时 CLI 会额外写一行
  `[Image: source: /tmp/…/1.png]`（带 `original 2748x1542, displayed at 2000x1122.
  Multiply coordinates by 1.37 …`）把尺寸与换算系数告诉模型——它是给模型的坐标系说明，
  不是用户说的话。**转录里这一行带 `isMeta: true` + `turnCompanion: true`**（顶上的
  meta 过滤挡得住），但**实时帧上两个字段都没有**（实测 2.1.330：
  `{type:"user", message:{content:[{type:"text", text:"[Image: original 2042x1406, …]"}]}}`）。
  只靠 meta 过滤的话，转录回放正常、**实时流却多一个用户气泡**——用户看到的就是
  「预览图片时，图片突然变成了一串消息」。
  前端 `lib/normalize.isImageAnnotation` 与后端 `history.isImageAnnotation` 是同一份
  规则的两份镜像（**两边都要改**），都只认「整条消息就是这些注解」（多图会连着好几段）；
  用户自己打一句以 `[Image:` 开头的话时后面还有正文，不会命中。

### 4.4.1 WS 重连要补齐断线期间的事件（`sync` / `session.replay`）

- **断开期间 CLI 不会停**：正文、工具结果、回合结束的 `result`（本轮用量、耗时、tok/s
  全在它上面）照常产生，而 hub 只发给**当时**的订阅者。重连后只发一份 `session.snapshot`
  （状态/审批/后台任务）是不够的——消息流是空的，于是「断网时跑完的那一轮」永久缺一段，
  只有整页刷新（重建 store → 整份转录回放）才恢复。曾经就是这个症状。
- **`session.Session` 记一份有界事件缓冲**（`replayMaxEvents` / `replayMaxBytes`，
  变量便于测试调小），每条事件带 `Seq`；`emitData` **在没有订阅者时也要 record**
  （测试、网关未接上都算），否则缓冲里是空的。
- **前端记 `eventSeq[sid]` 水位**，收到 `session.snapshot` 的 `seq`/`epoch` 后决定：
  ① 本地没记过 → 只对齐，不补（消息流刚由转录铺好，补一遍会叠成两份）；
  ② `epoch` 变了（进程被回收/重启后用同一 UUID 又起来，seq 从头开始）→ 整份重放转录；
  ③ 有缺口 → 发 `sync {since, epoch}`。
- **`epoch` 一变，去重集合必须跟着清**（`resetSyncWatermark`）：`appliedSeq` 里装的是
  上一个进程的 1..N，而新进程的序号从 1 重新开始——不清的话新进程的前 N 条事件全部
  命中「已处理」被丢掉，界面上就是「重启之后那一轮只剩后半截」。`syncMissedEvents`
  与 `session.resync` 两条路都要走它（水位、去重集合、对齐窗口、压着的实时事件一起重置）。
- **`session.snapshot` 与 `sync` 都不能省 `epoch`**：只比 seq 会把新进程的前几条当成
  老进程的续集拼上去。`session.resync` 必须回当前 `seq`/`epoch`，否则前端下次重连
  拿同一个过时的 since 来问，来回 resync。
- **补发是一整帧 `session.replay`，不是逐条 SendJSON**：逐条会把补发历史与此刻的
  实时广播交错（两者都只是入队），前端收到的事件顺序就不是产生顺序。
- **前端有「对齐窗口」**（`awaitingReplay`）：sync 已发、replay 未到时到达的实时事件
  先压着，等补发帧到了按 seq 合并应用——否则 result 可能抢在它对应的正文前面。
  1 秒兜底计时器防止没回补发帧时消息一直不动。去重靠 `appliedSeq`（逐条的 seq 集合），
  **不能只按水位跳过**：水位会被抢先到达的实时事件推高，而缺口恰恰在那之前。
- **`session.resync` 之后不能再冲一次对齐窗口**：窗口里压着的那些实时事件，内容已经在
  刚重放的转录里（转录是磁盘上的权威版本，断线期间产生的都写了进去），再应用一遍就是
  同一段正文出现两三遍。resync 只做「整份重放 + 对齐水位」，`pendingLive` 一并丢掉。
- **`session.resync` 的重建是「合并」不是「覆盖」**（`lib/normalize.mergeReplayed`）：
  以转录为主，只接本地 `ts` 晚于转录最后一条的条目（断线时本地插的错误提示等），
  并重排 seq。`settle=true` 顺手收掉本地残留的流式光标——那一轮早就结束了。
- **转录回放不能走「CLI 回显去重」**（`applyCLI(..., { replay: true })`）：那套去重
  （`echoAlreadyShown`）的前提是「本地已经乐观插过一条气泡」，只有实时路径成立；而且
  它的轮边界是「上一条 `result`」，**转录里没有 result 行**，边界永远触发不到——整段
  历史都参与比对，用户重复发送的同一句话会被吞（实测一份真实转录里发过 4 次的
  「提交修改」回放后只剩 1 条）。主转录与子代理转录两条回放路径都传这个标记。
- 只有 `/ws?id=` 会话通道有这套东西；系统通道没有会话，`sync` 走不到。


### 4.5 右侧栏 / 终端

- **PTY 没有第三方依赖**：Linux 上直接开 `/dev/ptmx` + `TIOCSPTLCK/TIOCGPTN/TIOCSWINSZ`。
  在 agent 沙箱里跑测试会 `permission denied`（设备访问被拦），这是环境限制，不是代码错；
  完整权限下 `TestSessionEcho` 会真正跑通。
- **终端 WS 输出必须走二进制帧**：PTY 的 ANSI 序列与半截 UTF-8 不能塞进 JSON 字符串，
  否则会被替换字符破坏；上行命令才是 JSON 文本。
- **服务端先发 `error`/`exit` 再关连接时，前端不能把状态覆盖成 `closed`**：`TerminalConnection`
  记住最后一次状态，保留真正的失败原因。
- **右侧栏是「开始页 + 标签页」**（对齐 DSH）：没开标签时是开始页（工作区文件 / Git /
  执行轨迹 / 新建终端四张卡片，两列网格），**不要自动开「文件」标签**；点卡片才开标签。
  顶部一排标签，文件 / Git / 轨迹各是单例（已开就切过去），
  终端**每个会话各占一个标签**（`bash`、`bash 2`…），**每个文件也各占一个标签**
  （`file` 种类，标题是文件名、图标按扩展名给：从对话里点文件路径或图片灯箱的
  「在右侧栏打开」都开它，同一个文件再点只切回去。**不要退回「文件」标签里的预览态**
  ——那会把树临时换掉、第二个文件顶掉第一个，翻不回去），标签自带 × 关闭。
  顶部 `+` **不是菜单，是回到开始页**（`active === ""` 即开始页）：四个入口已经在那四张
  卡片上，再摆一份下拉菜单等于同一件事两个入口。开始页自己不显示 `+`（点了不会有变化）。
  **开始页只是盖在标签面板上面一层**，标签面板照旧只隐藏不卸载（理由同上一条：
  终端里挂着 PTY）；「关掉所有标签回开始页」与「点 `+` 回开始页」是两种状态。
  **标签切走只隐藏、不卸载**——终端里挂着 PTY，卸载等于杀 shell；只有关掉标签才 SIGHUP。
  不要改回「启动页 + 返回按钮」那种切换。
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
- **收起整条右侧栏也只隐藏**（`RightSidebarDock`）：`App` 里 `rightOpen` 为 false 时渲染的是
  `<div class="hidden">`，不是不挂载。移动端关抽屉是高频动作，卸载会把顶部标签、当前选中的
  那个、文件预览与终端 PTY 一起丢掉——用户看到的就是「关一下侧栏，标签全没了」；
  PTY 被 `TerminalView` 的清理 `close()` 掉，重开也只能得到新 shell、scrollback 全丢。
  看不见时把 `visible=false` 传下去，让 Git 面板退订（`git.unwatch`），别在没人看的屏幕上
  每 3 秒跑一次 git。首次打开前仍然不挂载（懒加载 chunk 不该为没开过的侧栏下载）。
  想彻底结束终端，关那个标签就行。
- **刷新 / 重进前端之后标签要回来**（`lib/rightTabs.ts`）：上面那条「只隐藏不卸载」管的是
  同一次页面生命周期，管不到**整棵子树重新挂载**——刷新页面、从飞牛 App 重进前端、移动端
  切回前台被系统回收 WebView，标签状态只活在组件 state 里就全丢了（用户原话是「移动端
  右边栏的标签在重进前端后丢失」，直接刷新同样复现）。现在按 **cwd 记一份存档**
  （`ccweb-right-tabs`，`{cwd, tabs, activeA, activeB, split}`）：
  - **换工作区不接旧存档**：标签是工作区的东西（文件 / Git 对着 cwd、终端的 shell 也在这个
    目录里起来）。落盘也要等 `tabsCwd === cwd` 那一帧之后才写，换工作区的一瞬间两者会短暂
    不一致，写下去等于把旧目录的一排搬到新目录上。
  - **换工作区时文件标签跟着结束**（不只是终端与子代理）：`tab.path` 是**相对旧工作区**的
    写法，留着它 `FileTabPanel` 会拿新 cwd + 旧相对路径去读另一个目录里的同名文件——标题还
    是那个名字、内容却换了一棵树；而且同一个相对路径在新工作区点开时会被按「已经开着」
    切过去，真正的那个文件永远看不到。存档本来就按 cwd 分开记，回到旧工作区它会自己回来。
  - **终端只恢复标签位，不恢复进程**：刷新时 WS 已断开、后端 PTY 随之结束，恢复出来是一个
    新 shell（scrollback 与跑着的命令回不来）。序号接着存档里的最大值往下编（`maxTermSeq`），
    新开的不会撞上恢复出来的 id。
  - **子代理标签按当前对话过滤**，但**当前对话还不认识时（`null`）先留着**：刷新那一刻
    bootstrap 是异步的，`activeId` 往往还是空串，按「没有对话」丢掉等于手机上永远恢复不出
    子代理标签；真正该收掉的由「切对话时关掉别的对话的子代理」那条 effect 收拾（它以挂载时
    的值作基线）。
  - **存档是不可信输入**：id / 标题一律按 `kind + pane` 重建（标题按当前语言给，不照抄上次
    渲染那份），份数、终端数量（8）都夹在合法区间；认不出的条目直接丢掉；分栏要两栏都有
    标签才接回来（只剩一条存档时接回来是一个空着的右栏）。
  - **接分栏要连宽度一起撑**：停靠宽度是另一个键（`ccweb-right-width`，默认 380），而
    分栏要求 ≥ `SPLIT_MIN_WIDTH`（560）。只把 `split` 置真的话，紧接着那条「放不下两栏
    就合回一栏」的 effect 会立刻并掉——「分栏之后刷新，分栏没了」。与 `splitOff` 同一条
    处理：`applyWidth(Math.max(readWidth(), SPLIT_MIN_WIDTH))`。
- **终端可多开**：每个终端一条 WS、一个 PTY；后端上限 32（`maxTerminals`），
  换工作区时全部结束（旧 shell 的 cwd 已经不成立）。32 是「正常使用根本碰不到」的量级，
  单个 shell 常驻几 MB，仍在 NAS 能接受的范围内。
  **浏览器拿不到 WS 握手失败的响应体**（`onerror`/`onclose` 只有通用失败），所以前端在
  建连**之前**先查 `GET /api/terminal/slots`（挂 `s.authed`），满了直接给出
  「已达上限 N，请先关闭不再使用的终端」，并且不发起那条注定被拒的连接；
  查不到（老后端 / 网络抖动）时放行，交给 WS 自己报错。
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
- **文件面板的「显示隐藏文件」是全部隐藏项、不排除 `.git`**：那个开关的字面意思就是
  「把点开头的都露出来」，仓库在自己工作区里却看不见只会让人以为面板读错了目录。
  浏览本身是惰性的（每层只列直接子项 + 单层 2000 条上限），不会一次翻出整个对象库；
  `/api/fs/tree` 的 `hidden=false` 仍然一条都不给。`@` 补全（`fsapi.Complete`）与
  目录下载的 `.git` 跳过是两条**独立**的规则，不随这个开关变：补全要按相关性排序、
  zip 打包对象库纯属浪费。
- **文件面板行菜单有「引用到对话」和「下载」**：引用只把**绝对路径**交给
  `useAppStore.requestMention`（带单调递增 `seq`，Composer 消费一次后清空），由 Composer 用
  `lib/mention.mentionPath` 折算成 `@相对路径` 插进光标处（cwd 之外保留绝对写法）——格式化
  逻辑不要放到侧栏里。下载走 `GET /api/fs/download`：**必须 `Content-Disposition: attachment`**，
  与 `/api/fs/raw` 的 inline 白名单是两条路（下载不设类型白名单、不整份读进内存；目录用
  `fsapi.Zip` 打包，不跟随软链、跳过 `.git`、20000 条目 / 2GiB 预算）。
- **下载不能做顶层导航**（踩过）：直接点一个指向下载地址的 `<a>`，在飞牛 App 的 WebView /
  宿主 iframe 里会被当成一次页面跳转——应用页面被换掉，**WS 随之断开再重连**（表现是
  「下载时闪一下断线」）。现在文件走 `fetch → blob → <a download>`（不导航，DSH 在同一个
  宿主里也是这个做法），超过 256MB 的文件与目录的 zip 走**隐藏 iframe**（导航只发生在
  子框架里，同样不碰应用页面）；文件名由后端的 `Content-Disposition` 给（blob 路径用
  侧栏传的名字）。不要改回「顶层锚点直链下载」。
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
  都不会重挂终端（重挂等于关掉 PTY，scrollback 全丢）。
  - **分栏需要宽度**：两栏各 280px（`SPLIT_MIN_WIDTH`）。面板比这窄时点「分栏」先把
    面板撑到 560；视口也放不下（`clampWidth` 收不出来）时按钮直接不出现。停靠宽度
    被拖到 560 以下、或窗口缩到不再停靠，两栏自动并回一栏（不会留下一条看不见的
    B 栏让标签与激活项对不上）。
  - 文件 / Git / 子代理标签是**每栏各一份**（id 带 `-a`/`-b` 后缀）：两栏可以同时打开
    文件 + Git，也可以各开一份文件（左浏览、右预览）。**不把另一栏的标签搬过来**——
    搬走会让那一栏突然空掉，用户看到的就是「分栏后还是只能同时看一个面板」。
    并栏时 B 栏的同类副本丢掉（一栏只留一份），其余改回 `-a`；终端 id 不变、只改归属，
    元素不搬家，PTY 不会被 SIGHUP。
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
    那一排只是侧栏里的窄条，读者真正要滚的是下面的面板内容。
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
  拉取**没有二次确认**：它就是那颗同步图标的本意，成功安静刷新（状态 / 分支 / 历史
  一起刷），失败由面板顶部的错误条给原因。别把确认框加回来。
- **Git 状态靠推送，不靠前端轮询**：面板可见时前端在系统通道（`/ws`，不带 id）上发
  `git.watch {cwd}`，后端用 `gitctl.WatchSet` 每 3 秒顺序读一次每个被盯仓库的完整快照
  （`ReadStatus` 的输出，含两侧 numstat），变了就推 `git.changed {cwd}`；面板切走 /
  连接断开即取消订阅（带 cwd 的 `git.unwatch` / defer 里的 `clearWatches`，不取消的话
  NAS 上会一直空跑 git）。**不要退回前端 setInterval 轮询**：那是「拉取成功后历史不刷新、
  源码变了面板半天不动」的来源。
  `cwd` 与 `/api/git/*` 走同一条 `authorizedCwd` 围栏；订阅是**按连接**的，但一条连接
  可以同时盯多个仓库（分栏后两栏各一个 Git 面板），所以 `wsClient` 存的是仓库集合、
  只跑一个监督协程——每个仓库一个协程会并发跑多条 git status、退订时也容易互相干扰。
  **快照键只看路径 + XY + numstat**：同一文件改成「行数相同」的另一段内容不会推送，
  这是既定取舍（要抓内容变化得付出整树 diff 的代价）。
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

### 4.6 工作区目录的 ACL（飞牛）

- **能浏览 ≠ 能读写**。应用以独立应用用户（如 `ClaudeCode`）运行，`/vol1/@appshare` 这类
  祖先目录是 mode 000，只靠 `trim_acl` 授予穿越。用户在目录选择器里看到的目录，是应用
  用户已经有权列出的；但把**新目录**加为工作区后，claude 子进程仍然会被拒。
- **授权只能在前端做**。飞牛后端 API（`trim.file.getUserAccessibleFolders` /
  `delUserAccessibleFolder`，见 `POST /api/v1/trimapp`，unix socket
  `/var/run/trim_open_gateway_apiscope.socket`）只能查/删，不能授予；授予必须走
  需要用户确认的 `authorizeUserFile(path)`（`@trimjs/web-app` 宿主桥接）。
- **能写就不申请**：`WorkspaceDialog` 提交前先 `POST /api/fs/access`（`project.CheckWritable`，
  真落一个临时文件再删掉，才认得出 `trim_acl`、只读挂载、不可变标志）。writable=true
  直接 `POST /api/workspaces`——应用自己的数据目录、已授权过的共享、刚建的空文件夹都属于
  这种，再弹一次飞牛确认页是纯噪音。只有写不进去才 `authorizeFnosDir(path)`：用户取消或
  宿主报错就不登记目录。拿不到宿主（直连端口 / `make dev`）才降级放行。
- **握手要趁早**：宿主只在 iframe 挂载后 60 秒内应答 postMessage 握手，`main.tsx` 里
  `primeFnosSdk()` 必须在入口发起；超时后 SDK 会退化成永不 settle 的连接（按钮点了没反应）。
- **飞牛 App 里也是宿主**：桌面微应用是 iframe（postMessage 桥接），App 里是**顶层 WebView**
  （没有 parent，SDK 走 `flutter_inappwebview.callHandler`）。宿主判定必须三条都认：
  `window.parent !== window`、`window.flutter_inappwebview` 已注入、UA 带
  `FNOS/` / `FNAppType/` / `FNAppVer/`。只看 iframe 会把 App 判成「不在宿主」，
  文件管理器、目录/文件选择器全部失效（报「当前不在飞牛宿主中」）。
- **「不在宿主」和「宿主连不上」要分开说**：`standalone` 才提示不在宿主，
  `bridge`（握手超时/加载失败）要说连接不可用，否则 App 里会得到一个完全误导的报错。
- 不做版本分流：dsh 那边按飞牛 App 版本切网页授权页，本应用只跑微应用 iframe，不适用。
- 「选择飞牛目录」（`pickUserFile`）本身就是授权入口：挑完只在弹窗里**进入该目录**，
  不自动登记、不关弹窗、不进新对话；用户点「添加」时探测已通过，不会再弹一次确认框。
- 「添加授权目录」弹窗里的**「已授权目录」是唯一的目录入口**：打开时现查飞牛授权列表
  （`GET /api/dirs`），芯片 = 授权目录 ∪ 已登记工作区（按路径去重）。
  **这一栏只做跳转，没有任何删除入口**：撤销授权是「设置 → 目录」的事，而应用自己的安装目录
  （ClaudeCode）就在列表里，在这里顺手删掉等于自断手脚；移除工作区仍走侧栏工作区行的菜单。
  旧的「快捷入口」已并入这里，不要再单独摆一行；当前路径只认顶部输入框，
  底部那行只读路径与「上一级」右侧的父路径都已删除（重复信息）。
- 「新建文件夹」走 `POST /api/fs/mkdir`：只接受**单层目录名**，带分隔符/`.`/`..` 一律 400；
  它是宿主写操作，和浏览接口一样必须挂 `s.authed`。
- 「重命名工作区」走 `POST /api/workspaces/rename`，**只改显示名**，绝不 `os.Rename` 真目录
  （路径是授权键：会话 cwd、workspaces.json、前端当前工作区都按它匹配）。

### 4.6.1 「从飞牛选择」的文件

- 宿主桥接只给**路径**（`pickUserFile` 返回 `string[]`），没有读文件 API。所以图片/PDF
  由后端 `POST /api/fs/host-file` 读成附件，其余类型只把路径写进消息，由 claude 用 Read
  工具自己读。
- **右侧栏文件面板的行菜单按宿主能力给项**：宿主里（桌面 iframe / App WebView）的文件行是
  「用默认应用打开 / 引用到对话 / 下载 / 在文件夹显示 / 复制路径 / 文件详情」，目录行没有
  「用默认应用打开」（打开目录就是「在文件夹显示」，两条入口只会让人不知道点哪条）；
  不在宿主只留「引用到对话 / 下载 / 复制路径」——不要摆一堆点了就报错的项。
  路径一律先拼成 NAS 绝对路径（宿主 API 只认绝对路径），文件的「在文件夹显示」打开它所在的目录。
- **「用默认应用打开」走 `sdk.openFile`**（`lib/fnos.openFnosFile`，与 dsh 插件
  `dsh-fnos-advanced` 的 `openFile` 是同一条宿主能力，等价文件管理器里的「打开方式」）。
  容器里没有桌面环境，D-Bus/`xdg-open` 那套在 NAS 上不成立；这里只把路径交给飞牛，
  由它按扩展名挑应用。宿主回 `false`、老宿主没有该方法时**静默退回文件管理器**（只能定位
  所在目录），不要报错——用户至少落在文件夹里，报错却什么都得不到；调用方不要为
  `fallback` 再弹一次提示。
- **`/api/fs/host-file` 不受工作区围栏约束**（选择器挑的文件本来就在工作区外）。边界：
  只放行图片/PDF（扩展名初筛 + `http.DetectContentType` 复核，改名的 HTML/SVG 会被拒）、
  必须是普通文件、≤ 8MB、必须挂 `s.authed`。不要在这条路上加「顺手读个文本文件」——
  那等于给前端开了任意宿主文件读取。
  **它不是唯一一条**：`/api/fs/list`（浏览任意目录）、`/api/fs/mkdir`（在任意可写目录建
  一层子目录）、`/api/fs/access`（在任意目录落临时文件探测可写性）同样不受围栏——那是
  「添加任意目录为工作区」的必要能力。这四条合起来意味着：**TCP 通道（局域网 + 单密码）
  等于宿主文件系统的探测面**，不是只有 host-file 一条。服务端无法区分「用户在选择器里
  挑的路径」与「前端拼出来的绝对路径」，所以这层风险的边界只能靠「谁能拿到访问密码」来定，
  不要在 AGENTS 里把它写成「只有一条例外」。

### 4.6.2 飞牛「已授权目录」（设置 → 目录）

- **真源在飞牛**：scope `trim.file.userAccess` 管的是「当前飞牛用户授权给本应用的目录」，
  只能由**服务端**经 unix socket `/var/run/trim_open_gateway_apiscope.socket` 调
  `POST /api/v1/trimapp`：`{reqId, req, appName, data}` + `Authorization: Bearer $TRIM_API_TOKEN`。
  连**浏览器**都不要直接调（token 不能下发给前端）。
- **token 每次现读**（`config.TrimToken` 是个函数）：飞牛在启动 `cmd/main` 时注入
  `TRIM_API_TOKEN`，应用重新注册/重装后会换；缓存一份就是 401。官方同样要求不落盘。
- **scope 要声明在包的 `config/resource`**：`{"api-scope": ["trim.file.userAccess"]}`。
  没声明时网关回 `200004`/`1000002`（`internal/trimapi` 把 code/msg 原样带出来，界面直接显示原因）。
- **uid 只认网关注入的 `X-Trim-Userid`，而且只认 unix socket 通道上的那一份**：授权按飞牛
  用户记账，应用自己不信客户端传的 uid。**TCP 通道必须直接拒收这个头**——那条路上没有网关，
  头是浏览器随手写的，认它等于让任何拿到访问密码的人带上 `X-Trim-Userid: 1000` 去查、
  甚至撤销别人的目录授权。拿不到可信 uid（TCP 直连 / `make dev`）就回空列表 + 原因——
  那是「无从查起」，不是「还没授权」。
- **添加只能由用户确认**：宿主内 `pickUserFile({directory:true})`（选完即授权）；
  宿主外（独立浏览器）`openAppAuth("pickUserFile", {appName, redirectUri, state})` 打开飞牛
  授权页。**不做 App 版本分流**（那是 dsh 的事）。
- **宿主外必须有回调页**：`redirectUri` = `<baseurl>/callback`。它走 SPA 回退但**不挂应用壳层**
  （`main.tsx` 用 `isAuthCallbackPath` 分流，见 `AuthCallbackPage`）：不经过令牌门、不建 WS，
  只把结果 postMessage 给原页面并关闭自己。
- **state 的比对在发起方**：回调页拿不到发起时生成的随机串，它只转交；原页面用
  `authSucceeded(result, expectedState)` 判定。少了这一步，任意页面编一条 `?status=success`
  就能冒充一次授权。
- **直连端口访问打不开 `/app-auth`**（不在飞牛网关前缀下）：这种情况下按钮只给一句人话，
  不要跳到一个 404 页面。
- 这一页**只有列表 / 添加 / 撤销**：不打开目录、不标目录徽章、不写说明——它只回答
  「claude 现在能碰哪些目录」。撤销是破坏性动作，先 `askConfirm` 再调接口。
- **应用自己的目录不许撤销**（安装包固有目录，撤了连自己的二进制都读不到）：
  `gateway.ProtectedDirs(cfg.DataDir, cfg.ClaudeHome)` 取二进制所在目录、安装根、数据目录、
  claude HOME 的 realpath，`/api/dirs` 的原样回给前端（`protected`，界面据此不给撤销按钮；
  前端 `lib/dirs.isProtectedDir` 与后端同一套「等于 / 祖先 / 子路径」规则——只比相等的话，
  授权列表里出现安装目录的父目录时会摆一颗点了就报错的按钮），
  `POST /api/dirs/remove` 再挡一次——**命中「等于 / 在其上 / 在其内」都拒绝**（撤销父目录同样
  会让应用的目录失效）。只靠前端隐藏按钮不算数。

### 4.7 前端侧

- `--include-partial-messages` 会**先给逐字增量、再给完整消息**。两套都追加会导致
  每句话显示两遍；`lib/normalize` 的做法是「摘掉流式气泡后按内容块顺序重建」——
  一条消息里的多个 text 块各自成段，thinking 排在正文之前（曾经只取第一个 text 块，
  还把 thinking 挤到答案下面）。
- **`thinking_delta` 也要走流式**（2.1.329 实测帧序：`message_start` →
  `content_block_start(thinking)` → 多条 `thinking_delta`（中间夹 `system/thinking_tokens`）
  → `signature_delta` → `content_block_stop` → `assistant`）。只认 `text_delta` 时，
  模型思考几十秒到几分钟期间界面**完全静止**，用户会以为会话卡死。
  `ThinkingItem.streaming` 与 `AssistantItem.streaming` 各自维护自己的流式气泡
  （两者交替到达，不能互相吞掉），完整消息到达时各自「摘掉流式、按块重建」。
  `settleStreaming` 必须同时收掉两者——只收正文的话，被中断的回合里思考块的光标永远在闪。
- **纯空白的思考不能开气泡**（`applyStreamEvent` + `ThinkingBlock`）：上游在工具调用之间会发
  `" "` / `"\n"` 这样的 `thinking_delta`，开出来就是一行「思考过程 · 0 字」，点开只有一个空格
  （截图复现过）。三层都挡：空白增量在没有已打开的气泡时直接丢弃（**已有气泡时照常追加**——
  那是思考里的换行，丢了段落会粘在一起）；完整消息里没有 thinking 块、要把 leftover 补回时
  也要 `trim()` 过；`ThinkingBlock` 正文全空白就 `return null`。
- **`system/*` 里有一批只有结构化字段、没有 `content` 的消息**，早先全部静默穿过。
  已接的分支与理由（都在 `applySystem`）：
  - `api_retry`：上游 429/5xx 重试。高峰期很常见，不显示就是「莫名卡住」。
  - `status: compacting` / `compact_result: "failed"`：压缩要跑几十秒；失败是静默的数据损失，
    原因只在 `compact_error` 里。`compacting` 用 `pushOngoing` **去重**（一次压缩会连发很多条），
    但**必须收尾**（`clearOngoing`）：它是进行时，压缩一结束（`requesting` / `null` /
    `compact_boundary` / 失败）就不成立了。不收的话消息流里会永远挂着一条
    「正在压缩上下文…」，紧接着下面又出现「上下文已手动压缩」——一次 `/compact` 之后
    两句话一直叠在那里。**「进行中」的提示都得配一个收尾**，别只做去重。
  - `hook_response`（只报非 success）/ `stop_hook_summary`（`hookErrors` 非空）：
    这是用户唯一能看见「我这个 hook 挂了」的地方，输出在 `output`/`stdout`/`stderr` 里。
    **前提是启动时带了 `--include-hook-events`**（`process.Args` 按 `supportsFlag`
    探测后加）：实测 2.1.329 同一个 hook 配置，带参数能收到
    `hook_started`/`hook_response` 各两条，不带则一条都没有——失败的那次只剩一条
    `system/informational` 把它包装成「operation blocked by hook」。少了这条参数，
    下面 `lib/localWork` 那条「hook 正在跑」也永远没有依据（本地耗时会被误报成
    上游无响应）。
  - `model_fallback` / `model_refusal_fallback` / `informational`：CLI 自己在 `content` 里
    写好了人话，走通用分支即可。
  - `compact_boundary`：压缩真的发生过，不提示就是「历史无缘无故变短了」。
    两种触发（`trigger`）走同一条渲染，但**帧序不同，收尾信号因此不同**：
    - **手动**（`/compact`，`trigger: manual`）：`status: compacting` → … →
      `status: requesting` → `compact_boundary`（实测三个样本 20–32 秒）。
    - **自动**（上下文撞到 auto window，`trigger: auto`）：**在下一轮请求发出之前**触发，
      所以那时这一轮已经是 busy、计时行正在走——正是会误报「上游没有响应」的场景。
      收尾用的是 `status: null` + `metadata.compactResult`（不是 `requesting`），
      而且它不经过 `/compact` 的本地命令回显。
    只认 `requesting` 的话，自动压缩之后界面会一直停在「正在压缩上下文」，
    沉默提示也跟着永久失效。**四种收尾信号都要认**：`requesting` / `status: null` /
    `compact_boundary` / `compact_result: "failed"`。
  - `microcompact_boundary`：**微观压缩**（只清过期的 tool_result / 冗余附件）的边界，
    不是一次真正的上下文压缩——没有 `compactMetadata`、没有前后 token 数，
    CLI 自己的界面（二进制里那行）也直接 `return null`。整条丢弃，**不要**掉进
    通用分支（它带 `content` 时会在界面上造出一条「历史变短了」的假提示）。
    它同样算一次压缩的结束，要一起摘掉「正在压缩上下文…」。
    **元数据两处字段名不同**——实时帧是 `compact_metadata` + `pre_tokens`/`post_tokens`，
    转录里落盘成 `compactMetadata` + `preTokens`/`postTokens`（2.1.329 实测）。
    统一走 `lib/usage.compactMetaOf` 两样都认，只认一个会变成「实时看得见、重开对话后消失」。
- **压缩后的续接提示不是用户消息**（`lib/continuation.ts` + 后端 `history` 的同名镜像）：
  压缩完成后 CLI 把摘要当成一条 **user 行**塞回上下文（`isCompactSummary: true`，转录里
  还多一个 `isVisibleInTranscriptOnly: true`），正文是
  `This session is being continued from a previous conversation…` 开头的一万多字英文。
  不挡的话界面上就是一条占满半屏的米色气泡，里面全是英文摘要；后端那边标题、消息数、
  预览也一起被它污染（压缩过的对话在侧栏里叫「This session is being continued…」）。
  两处都要挡，而且**有两种落点**：
  ① 独立成行（带标记）→ 整条丢掉；
  ② **和用户下一句话拼成同一条**（压缩正赶上用户发消息）→ 只能按文本切：摘要正文之后
     跟一句固定收尾语，收尾语之后才是用户真敲的字（三种变体见 `CONTINUATION_TRAILERS`）。
     整条丢掉等于吞掉用户刚说的话，整条显示就是一大段英文。
  认不出收尾语时**按整条注入处理**（丢掉）：代价是那条消息里的提问看不见，但比糊一屏英文轻。
- **上下文占用要跟着压缩回落**（`lib/usage` 的 `compact_boundary` 分支）：上下文只认
  「最近一次请求的输入侧」，而压缩**不是一次请求**——压完到下一次请求之间，快照里还留着
  压缩前那个数（实测 368.9K / 1M 压完只剩 9.0K），界面上就是「压了上下文，占用却没小」。
  `post_tokens` 是压缩后 CLI 自己算出来的实际大小，比任何推算都准，直接改写上下文占用，
  明细与命中率一并摘掉（它们描述的是「某一次请求」，已经过时）；紧接着的请求会带着真实
  usage 覆盖回来，两者不打架。实时路径（`applyUsageMessage`）与转录回放
  （`usageFromTranscript`）两条都要做——每条路径各自维护自己的「压缩后上下文」状态。
- **「上游多久没出声」这句提示只在真的在等上游时才说**（`lib/localWork.ts` + 后端
  `session.LocalBusy`）：`TurnTimer` 超过 15 秒没有帧就补一句「上游 Ns 没有响应」，
  但那句话的前提是「这段时间本该有上游字节」。有两类操作压根不等上游：
  - **上下文压缩**：CLI 自己发一次摘要请求，只发一条 `status: compacting` 就没声音了
    ——实测一次手动压缩 **25.3 秒**（`compact_boundary.duration_ms`），另两个样本
    20.3 / 31.7 秒。而 CLI 自己的压缩心跳是 **30 秒**一次（`sZ` 里的
    `setInterval(..., 30000)`），15 秒阈值必然在中间误报「上游 18s 没有响应」
    （截图复现过）。**自动压缩更危险**：它发生在下一轮请求之前，那时界面已经在
    「这一轮在跑」，计时行本来就在走。压缩失败时 CLI 会自己报
    `compact_result: "failed"` + 原因，轮不到前端猜。
  - **hook**：用户自己配的本地进程（`hook_started` → `hook_response`），跑多久与上游无关。
    这两个帧**只有带 `--include-hook-events` 才会下发**（见上面那条），不加的话这一档
    根本触发不了，那一整段本地耗时照样会被算成「上游没有响应」。
  这两档要说的是「正在压缩上下文」（带上 `compact_output_chars` 这个会动的数）/「hook X
  正在跑」，不是「上游没有响应」。**判据只认 CLI 自己报的帧，不按「等了多久」猜**——
  猜错的方向是把真正的上游故障说成正常。
  与 `ChatPane.waitingUpstream`（有工具卡片没返回）是同一件事的两个来源，两者都要过。
  **状态要随 `session.snapshot` 下发**（后端 `Session.LocalBusy`）：压缩途中的连接
  拿不到那条只发一次的 `status: compacting`，它又不进转录——不补这一份，刷新页面之后
  界面照样误报。前后端是同一套规则的**两份镜像**（`lib/localWork.ts` /
  `session.noteLocalBusy`），两边都要改。快照是**这一刻**的权威答案：
  `busy` 缺席就按「没在本地干活」处理（与 `tasks: []` 同一条规矩），留着本地旧值的话，
  压缩途中进程被杀、重连之后界面会永远停在「正在压缩上下文」。
  hook 那一项是 `{id, name}` 而不是裸 id：`id` 只用来配对 `hook_started` /
  `hook_response`，**显示的是 `hook_name`**（实测 `PostToolUse:Read`）——直接显示 id
  的话界面上是一串 `hook 19d74da8-… 正在跑`，用户认不出是哪个 hook。
  **子代理的帧不能改写这份状态**（store 的 `cli` 分支里要先 `subagentFrame` 分流、
  再更新它）：子代理的正文也是 `assistant` 帧，而 `localWorkFrom` 把 assistant 当成
  「上游出声了，压缩早已结束」。主会话压缩期间一个后台子代理吐一句话，压缩提示就会
  退回「上游 Ns 没有响应」。
- **`system/commands_changed` 要替换斜杠命令缓存**（CLI 原话：clients should REPLACE
  their cached command list）。会话中途装的技能、动态发现的命令靠它进 `/` 菜单。
  它**不进消息流**，由 store 的 `cli` 分支用 `commandsChanged` 写回 `inits[sid].commands`。
- **`conversation_reset`（`/clear`）必须显示**：实测常驻会话里的帧序是
  `result` → `conversation_reset{trigger:"clear"}` → `system/background_tasks_changed`
  → `system/init{session_id: <新 id>}`。CLI 会**换一个会话 id**并把之后的轮次写到
  新转录里；旧转录停在 clear 之前。界面上不提示的话，「刚才说过的话模型怎么不记得了」
  完全无从解释。`trigger` 有 `clear` / `plan_mode_exit` / `fresh_session` / `onboarding`，
  未知值说「已重置」，别硬猜成 `/clear`。
  注意 **`new_conversation_id` 不等于之后用的 `session_id`**（实测两者不同，且前者
  在磁盘上没有转录）。真正该跟的是 `system/init` 里的 `session_id`，
  见下面那条「换 id」。
- **`/clear` 换 id 的完整链路**（跟 claude 走，不留在旧 id 上）：
  ① `session` 用 `protocol.SessionIDOf` 认 `system/init` 的 `session_id`，
  变了就广播 `session.replaced{from,to}`（`KindSessionReplaced`）；
  ② 装配层（`cmd/ccweb`）调 `conversation.Rekey` 把元数据迁到新 id，旧 id 留
  `superseded_by` 墓碑——**旧转录仍在磁盘上、标题也还在**，不留墓碑的话
  `handleListConversations` 第 1 步扫转录会把「清空前」那条重新列出来，侧栏同时出现两条；
  ③ 前端把**描述同一个进程**的状态（states/inits/modes/queued/liveTasks/doneIds）
  搬过去，把**描述被清掉那段上下文**的状态（items/usage/subagentItems）丢掉——
  搬过去的话新会话会显示清空前的历史 + 满格上下文占用，而 claude 那边是空的；
  挂起的审批也丢掉（旧会话的挂起表已作废）。`activeId` 与 localStorage 里的
  `ccweb-active-session` 一起换。
  用户从历史记录点回旧 id 时，`Touch` 会清掉 `superseded_by`——他显式回到了那份历史，
  不该再被藏起来。
- **换 id 之后，事件必须按新 id 走**（`session.CurrentID`）：
  `Session.ID` 是**创建时**的 id，`/clear` 之后不变（它是三张登记表与外部按 id 找会话的键）；
  「现在叫什么」由 `CurrentID()` 持锁回答。manager 的 emit 闭包里**不能捕获创建时的 id**，
  否则 hub 的订阅已经搬到新 topic、事件却还投给旧 topic——没人订阅，界面在 `/clear`
  之后看起来冻结（收不到正文、思考、工具、result 里的任何一个），直到整页刷新。
  `session.replaced` 自己是唯一例外：它必须投到**旧** topic（订阅是收到它之后才搬的，
  `Event.Topic` 就是为它留的）。载荷里的 `from` 也必须是**更新前**那个 id——拿 `s.ID`
  在连续两次 `/clear` 之后会指回启动时的值。
- **订阅搬家与注销成对**：`hub.Rekey` 搬完要通知连接新 topic（`Retopical`），
  连接的读循环退出时按**当前** topic 退订。不改的话新 topic 里会留下一条永远发不出去的
  死订阅，之后每次广播都要失败一次才被摘掉。
- **按会话 id 记账的旁路状态都要跟着搬**（漏一个就是「只有它停在旧 id」）：
  `Server.NoteSessionReplaced` 搬 `pendingTurns`（回合结束时的标题补写与列表刷新靠它），
  `schedule.Store.RekeyConversation` 把绑定这条对话的自动化任务改指新 id——不改的话
  它们之后每一轮都 `--resume 旧 id`（那份转录停在 clear 之前），等于把用户刚清掉的
  上下文重新读进来，而新 id 上真正的对话永远收不到投递。前端还有一张模块级的
  `lastSoundAt`（沉默计时）要清。
- **`system/init` 的 `mcp_servers` 要提示**：它是「这个会话实际连上了什么」的唯一来源，
  设置 → MCP 的探测回答不了。非 `connected`/`disabled` 的条目在 ChatPane 顶部挂一条横幅。
- **`tool_progress` 的 `subagent_retry`** 写进 `ToolItem.progressNote`（单独字段：
  秒数每秒在变，说明只在事件到达时变，混在一起标签会抖）。
- `system/thinking_tokens` 是思考 token 的**实时估算**，只写 `thinkingTokens`，
  **不参与上下文/输出/合计任何一处计算**（它是估算值，不是计费口径）。
- 工具集会随 CLI 版本漂移（实测 2.1.325 的 API 请求只带 12 个工具，且有
  `ToolSearch` / `DeferredToolPlaceholder`）。**必须保留 `GenericCard` 兜底**，
  禁止硬编码工具清单。
- **`result` 的失败原因必须显示**：CLI 把「API Error: 400 …」「达到最大轮数」放在
  `result.result` / `result.errors` 里。成功回合的 `result` 与最后一条 assistant 正文重复，
  只在 `is_error` 时渲染，别整段照抄。
- **中断不是失败，中断标记也不是用户消息**：用户按停止时 CLI 会往流里写一条合成的 user 消息
  `[Request interrupted by user]`（工具执行中是 `… for tool use`；进程/会话被结束时是
  `[Request interrupted: …]` / `[Agent call interrupted: …]`），随后把这一轮判成
  `error_during_execution`，**而且不写 `result.result`**——内部诊断只在 `errors` 数组里：
  `[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null`（中断
  工具调用时 `stop_reason=tool_use`）。**只查 `result.result` 会漏掉一整类**：界面上
  照旧弹「本轮出错 + 诊断」（第一版就踩了，截图复现）。判定看「界面上会显示的文本」
  （`result` 或 `errors.join`）：
  ① 文本全是这段诊断且 `result_type=user`，或 ② 本回合有中断标记且原因就是标记本身。
  真正的 API 报错还会带自己的原因（`API Error: …`），不会被吞。
  以前这两条被原样渲染：气泡里多出一条「用户发的话」，下面再挂「本轮出错 + 诊断」。
  现在 `lib/normalize` 把标记认成 `interrupt` item（一句「已中断」），
  把**紧跟其后的那段诊断 result 还原成正常结束**（`subtype: "interrupt"`、`is_error` 置 false、
  丢掉诊断文本）。真正的 API 报错照旧显示。后端 `history`（列表标题、消息数、preview）
  也跳过这条合成行。
  标记按来源分三类（`InterruptItem.reason`）：`user` =「已中断」、`session` =
  「会话已结束，本轮未完成」（重启/回收/删版本时恢复对话，CLI 补写
  `[Request interrupted: …]`，**没人要求停**，不能说成用户中断）、`agent` =「子代理被中断」。
- **其他终止方式同样要收尾**：① 任何 `result`（成功/失败/中断）到达时都要
  `settleStreaming`，否则没有完整 assistant 消息的回合会留下永远闪的流式光标；
  WS `closed`（进程没了）时 store 也要收尾。② 上游报错时 CLI 先用一条
  `isApiErrorMessage`（camelCase，snake 也认）的 assistant 消息包装「API Error: …」，
  `result` 里再给同一段原因——`applyResult` 若发现最后一条回答带 `apiError` 且已包含
  该原因，就不再重复。③ 模型拒答（refusal）的 result 是 `subtype:"success" + is_error:true`，
  `ResultBar` **不能把 "success" 当失败子类型展示**；`error_max_structured_output_retries`
  已补中文。④ 进程异常退出目前只有「连接已关闭」横幅 + 重连按钮，没有退出原因
  （`Session` 拿不到退出码，要说得更细得先让 Transport 暴露进程状态）。
- **tool_result 里的图片不能当文本渲染**：base64 塞进 `<pre>` 会糊满整屏。
  `textOfContent` 只给 `[图片 image/png，约 12 KB]` 占位，图片本体进 `ToolItem.images`
  由卡片画缩略图（只放行 png/jpeg/gif/webp，单张 ≤ 4MB）。
- `Edit` 的 diff 优先取 `tool_use_result.structuredPatch`，没有才退回 `old_string/new_string`。
- 浏览器无法给 WebSocket 设自定义头，鉴权只能走 `?token=`。
- 主题用 `<html data-theme>` 切换，Tailwind 的 `dark:` 已绑定到该属性；不要再写
  `@media (prefers-color-scheme: dark)` 覆盖令牌。**主题偏好只缓存在浏览器**
  （localStorage `ccweb-theme-pref`），不进 `settings.json`——换设备各自决定。
- 强调色固定为陶土色 `#D97757`，用 `bg-brand/text-brand` 等语义类，不要写死 slate/blue。
- **循环动画只有三处**，都表达「正在干活」、都在 `prefers-reduced-motion` 下静止：
  ① 侧栏对话「进行中」的进度环（`common/StateDot` 的 `ongoing`，1.5s 匀速旋转，对齐 DSH）；
  ② **回合计时行左边的翻书**（`common/BookLoader`，16px，5.2s 一个周期：前 1.14s 把右页
  翻到左页上，之后静止 3 秒，见下面「计时行」那条）；
  ③ **首屏加载页「正在连接服务」末尾的三颗点**（`common/LoadingDots`，1.2s 一轮、每颗
  错开 200ms，减动效时停成静态的「…」）。呼吸灯/pulse 仍然禁止。
  第 ③ 条存在的理由：那句提示在慢网络 / 冷启动时能挂好几秒，静止的省略号读起来就是
  界面卡死，而它恰恰是唯一能说明「还在等」的东西。**必须是步进不是渐变**（渐亮渐暗的
  三颗点连起来就是在喘气，正是这一条禁止的形态），文案也**不带**省略号（点由组件给）。
  **翻书不放进 StateDot**：StateDot 的 `ongoing` 还挂在两个 9px 的位置（侧栏对话行、
  子代理列表），而翻页在 16px 以下完全辨认不出来（14px 只剩书形、过程读不出，11px 是
  一串点）。要动那个图形时先看 `BookLoader` 顶部那段注释。
  **翻页必须真的翻到左页**（`scaleX(1) → 0 → -1`）：只翻到书脊（`0`）就淡出，读起来是
  书永远停在同一页、翻的动作永远做不完；落点是右页的镜像，与左页逐像素重合，所以
  落地之后才收不透明度，看不见淡出。翻动页与底页**同色同透明度**——底页压一档的话
  翻动页会像从另一本书上飘过来。
- **输入框下方的用量行**（轮数 / tok/s / 上下文%）全部来自 claude CLI 的
  `usage` 与 `modelUsage.contextWindow`（见 `lib/usage.ts`）；CLI 没有「步骤数」与
  「实时 tok/s」，对应显示的是换算值，不要把它说成官方指标，也不要为此去猜。
  快照随对话存进 `conversations.json`（`PATCH /api/conversations {usage}`），重开对话时
  用转录的 `assistant.message.usage` + 存下的 `apiMs` 还原，别在浏览器里另存一份。
  **上下文占用只认单次请求**：`stream_event` 的 `message_start/message_delta`（以及转录里的
  `assistant.message.usage`）才是「这次请求送出去的输入侧 token」。`result.usage` /
  `result.modelUsage` 是**整轮累计**（SDK 类型写明 usage 是主循环的 per-turn 汇总、modelUsage
  跨轮累计，与 `duration_api_ms` 同一口径）：长任务一轮几十上百次请求，cache_read 会累加到
  几百万，拿去当上下文就会得到「已用 9.1M / 窗口 976.6K、进度环顶满 100%」这种数
  （踩过一次）。`result` 只用来补窗口、整轮输出、**整轮输入（`turnInputTokens`，即「本轮
  消耗」）** 与 API 耗时；`plausibleContext` 再把「超过窗口」的存量值判为无效（旧版本写进
  `conversations.json` 的坏快照也靠它清掉）。
  **占用与消耗是两个数，但在界面上共用一个弹层**：入口是底栏右侧**一整块一个按钮**
  ——「轮数 · 会话累计 · tok/s」加上占用圆环与百分比（最近一次请求的输入侧 = 窗口还剩多少），
  **文字和圆环都能点**（以前只有那颗小圈能点，想看一眼总量得先瞄准右边，点偏了没反应）。
  点开依次是已用 / 窗口，一块合并的整体（会话累计的合计 / 输入 / 输出 + 最近一次请求的未命中
  缓存 / 读取 / 写入 / 命中）、生成速度与「累计 = 轮 · 工具 · 事件」。**没有窗口时**（首轮
  `result` 还没到）不画圈，但整块照样可点：合计 / 输入 / 输出与速度都是独立的数，弹层只是
  少了占用那一段。**弹层不报本轮消耗**（在回答下面那行小字里），也不写解释性小字。曾把
  token 详情拆成输入框下方一颗居中胶囊，之后又并回来了：两个入口内容互相重复，
  别再加第二颗按钮。
  答里那行小字报「**这条回答产生的时刻** · 本轮消耗」（输入含缓存 + 输出），不是「输出 tok」：
  一轮几十次工具调用里输入侧占绝大多数，只报输出会让人以为没花钱。**不报本轮耗时**——那是
  过程的信息，收起行（「已完成，用时 3 分 15 秒」）已经说了；再报一遍，读者得先分辨「04:53」
  是几点还是多久。时刻走 `labels.clockTime`，**固定 24 小时制、时区跟随浏览器**（细节见
  frontend/AGENTS.md 里用量行那条：`hour12: false` 不能省，也不能用 `hourCycle: "h24"`）。
  **不报 tok/s**——速度是窗口加权的估算，同一个回合在工具循环里会上下跳，摆在结论下面却像个
  精确指标；要看速度去底栏那个弹层。
  会话累计（`sessionInputTokens` / `sessionOutputTokens`）实时按回合滚、重开对话时用整份
  转录重算。
  **首轮还没跑完时弹层也要有那三行**：会话累计只在 `result` 到达时才有权威值，之前
  「合计 / 输入 / 输出」整块都是空的（手机上整轮只能看到一根占用条）。所以流式阶段按请求
  把输入侧与输出记进 `turnCounted*Tokens`（同一次请求的 start/delta 只算一遍，`result` 一到
  清空、数并进会话累计，不能相加否则算两遍），界面统一经 `usage.sessionTotals` 取数。
  **`turnCounted*` 的生命周期就是「一个回合」，任何 `result` 都要清**：中断 / 进程收尾时
  CLI 有时只给 `modelUsage`、不给 `usage`，那时即时累计是那一轮唯一的数——并进会话累计
  再清掉（不能留着，否则下一轮的即时累计接着往上加，弹层里整轮虚高上一轮那一截）。
  **底栏那行不写「Claude 正在工作」**：在不在跑由计时行（少女祈祷中）与发送键形态说清楚，
  这一行左边只留操作提示（Enter 排队 / Ctrl+Enter 插话），右边是用量；**窄屏不再折叠成只剩
  「N 轮」**——手机上底部是唯一能看到会话总量与速度的地方，折叠掉就等于移动端永远看不到。
  左半边要给 `min-w-0 flex-1`：不写的话 flex 子项按内容撑开，右侧用量会被挤出屏幕。
  **缓存命中率 ≥99% 保留一位小数、其余取整**（`lib/usage.formatCacheHit`）：高命中区间
  取整没有分辨力，99%、100% 两档看不出缓存有没有吃满；四舍五入到 100.0 的仍写 100%。
  **tok/s 是「窗口加权」的口径（对齐 DSH 的速度计，`lib/usage` 的 `throughput`）**：分母只算
  decode（**第一个 token 增量** → `message_delta`），分子分母都按最近 `SPEED_WINDOW`（8）次请求
  累加——Σ输出 ÷ Σ生成耗时。三个坑都踩过：① 分母从 `message_start` 起算会把这次请求的首字延迟
  摊进去，一句几十 token 的 tool_use 能读成实际速度的几分之一；② 只报最近一次请求，工具循环里
  读数一会儿 30 一会儿 200（单次样本本来就抖）；③ 整轮输出 ÷ `duration_api_ms` 最离谱（实测
  200 tok/s 被读成 70，误判成「模型很慢」）。上游把整段回复合并下发（算出来超过
  `MAX_GENERATION_TPS`）时宁可不显示：假样本不进窗口、也不进本回合合计。
  **没转发 `thinking_delta` 的中转要认出来**：`output_tokens` 含着思考 token，而第一个正文
  增量比真正的 decode 起点晚了好几秒，照算会虚抬好几倍（`requestFirstKind` 不是 thinking
  却带着 `thinking_tokens` 时退回 `message_start`，偏低不虚高）。
  回答下面那行报的是**本回合**的 Σ（`turnGenMs` / `turnGenTokens`，`turnThroughput`）——
  那一轮自己有多快；回合结束时 `result` 把它清空（值先由 `applyResult` 从**更新前的**快照抄进
  `TurnUsage`）。窗口 `speedSamples` 跨回合保留、随快照落盘（重开对话还是同一个数），超过半小时
  的样本在下一次测量时淘汰（换过模型就别拿旧速度报数）。
  **速度只认实测值**：转录里只有 `api-request` → `assistant` 的**墙钟**耗时（含首字延迟），
  所以 `usageFromTranscript` / `turnsFromTranscript` 都不产出 `genMs` —— 以前拿它当速度，
  同一个对话「实时 200、刷新后 60」，正是速度计看起来不准的另一半原因；重开对话的速度由
  `mergeUsage` 优先取持久化那份（转录只补 token 与墙钟耗时）。
- 移动端输入框下方必须保留 `env(safe-area-inset-bottom)`，否则 iPhone Home Indicator 会盖住输入区。
  **全屏抽屉（右侧栏）里的面板也一样**：它的 `aside` 是 `fixed inset-y-0 h-[100dvh]`，
  面板自己的根节点就是屏幕底边——文件树最后一行、Git 的分支胶囊/deep diff 末行都会被
  Home Indicator 压住。安全区**每个挂载点各加一次在根节点上**（`FilesPanel` / `GitPanel` /
  `FileTabPanel`，覆盖树、预览、PDF/Office iframe、变更/历史/diff/提交详情所有分支），
  **不要按断点复位**：侧栏在 1000px 以下都是浮层，平板竖屏同样贴底；桌面停靠时 `env()` 为 0，
  只剩内边距。**`FilePreview` 内部不要再垫一次**——它同时挂在 `FilesPanel`（根节点已垫）
  与 `FileTabPanel`（自己在根节点垫）下，垫在它身上就是两倍留白。
- **工具卡片里的文件路径折成工作区相对写法、并给出体积与增删行**（`frontend/src/components/tools/ToolFileRow.tsx`
  + `frontend/src/lib/filePath.ts`，对齐 DSH 的 file-mutation / read row）：`Read` / `Write` /
  `Edit` / `MultiEdit` / `NotebookEdit` 五个工具共用这一份标题行。工作区内的绝对路径折成
  相对路径（`backend/config.go`），**工作区外原样保留绝对路径**——那时的前缀是「它不在这里」
  的唯一提示。路径可点：工作区内 → **一个文件一个独立标签**（`files` 的 `file` 种类，
  对齐 DSH 的 `file:` viewer，交出去的是折好的相对写法，`/api/fs/file` 的 `cleanRel`
  拒绝绝对路径）；图片 → 就地弹窗（灯箱里的「在右侧栏打开」同样落成独立文件标签）；
  **工作区外的图片同样弹窗**（字节走 `POST /api/fs/host-file`，宿主打不开 `/tmp/…`
  这类临时路径，端口访问时页面甚至不在宿主里）；工作区外的非图片 → `openFnosFile`
  交给飞牛按扩展名挑应用。体积走 **`GET /api/fs/stat`**
  （新增，挂 `s.authed` + `authorizedCwd` + `fsapi.Root.Stat`）：只 stat 不读内容，
  前端按 `cwd + path` 缓存；拿不到就不显示，不写 0。细节见 `frontend/AGENTS.md`
  的「工具卡片」那一节。
- **对话消息区禁止横向滚动**（`MessageList` 的滚动区必须写 `overflow-x-hidden overflow-y-auto`）：
  只写 `overflow-y-auto` 时，按 CSS 规则另一轴的 `visible` 会被算成 `auto`——消息区
  其实一直是横向滚动容器。一条不含断点的长文件名 / 长路径就能把它推出去，手机上表现
  是「整屏能左右滑动、两边被裁掉」。横向滚动只允许发生在**内层**：代码块（`pre`）与
  表格各自的容器（都带 `max-w-full overflow-x-auto`），因为它们有缩进/列对齐语义。
- **正文折行用 `[overflow-wrap:anywhere]`，不用 `break-words`**：`break-words`
  只在「单词」层面断，而中文没有空格、长文件名/长路径/long hash 也没有断点，对它完全
  无效——那串东西会直接撑破气泡（截图里的超长文件名就是这样）。`break-all` 也不给：
  那会在英文单词中间随意断开，正文读起来全是碎词。`anywhere` 只在必要时断，并且参与
  min-content 计算。已覆盖：`Markdown` 的段落/标题/列表项/引用/行内代码、`UserBubble`、
  `ThinkingBlock`、`ResultBar`、各工具卡片的正文与 `ToolShell` 之外的消息内 `<pre>`。
- 界面文案走 `useT()`（中文 / English 两参数），默认中文；新增文案不要再硬编码单语。
- **代码块跟随主题 + 语法高亮**（`common/CodeBlock.tsx` + `lib/highlight.ts`，参照 DSH 的
  `CodeBlock` 与它的 shiki css-variables 调色板）：
  - **底色不再写死**。以前正文代码块、`BashCard` 的命令块、`TopBar` 的后台命令预览三处都是
    `bg-[#0f1115] text-[#e5e7eb]`——浅色主题下正文里嵌着三块黑板，而主题切换本该只改令牌。
    现在走 `bg-code` / `text-code-ink` / `bg-code-banner`（`--c-code*`），两套主题各一份。
  - **shiki（JS 正则引擎，不加载 oniguruma WASM）+ CSS 变量主题**：只发出
    `--shiki-token-*` 变量引用，颜色在 `styles.css` 里按主题给两份，切主题不重渲染。
    **整块 shiki 是懒加载的独立 chunk**（入口包里只有 `loadHighlighter()` 的 `import()`，
    模块顶部全是 `import type`）：引擎 + 入口三套语法约 400KB，不该让「新对话页」「设置页」
    这些没有代码的地方也付这份钱——实测入口包只从 562KB 涨到 567KB。入口预载
    TS / shell / JSON 三套语法，其余（Go / Python / YAML…）按语法 id 动态 `import()`；
    **引擎没到、语法没到、认不出语言、代码块超预算（静态 300 行 / 流式 60 行）一律退回
    纯文本**——高亮是锦上添花，不能变成「这段代码显示不出来」。细节与理由见
    `frontend/AGENTS.md` 的第 6 节。
  - **标记了语言才有「语言 + 复制」工具条**；`CopyCodeButton` 只剩一种色调（原来分
    `dark`/`plain` 是因为底色写死）。`ReadCard` 按文件名后缀推语法、`GenericCard` 的参数块按
    JSON 着色。
  - **命令行是绿字，底色沿用代码块**（`--c-cmd` / `--c-cmd-ink` / `--c-cmd-dim`）：
    `BashCard` 的命令区与 `TopBar` 的后台命令预览都走它——浅色**浅灰底深绿字**、
    深色**黑底亮绿字**。**浅色下底色不计着变绿**（试过带绿意的近白，用户说「太诡异了」）：
    `--c-cmd` 在浅色下直接引用 `--c-code`，命令区与正文代码块的区别只该是字色。
    滚动条 `.cmd-scroll` 同理分两档：浅色用 `--c-scroll` 那组灰（与代码块一致），
    深色才换成跟随绿字的浅绿滑块（黑底上灰滑块几乎看不见）。
    `$` 提示符从主题色改成 `--c-cmd-dim`（同色相淡一档）。
    **命令块与代码块一律放行纵向滚轮**：它们只开 `overflow-x`，纵轴没有可滚内容时
    滚轮沿滚动链交给对话区——代码块常常占大半屏，鼠标停在上面滚不动对话是硬伤。
    横滚留给 `Shift+滚轮` / 触控板横滑 / 那条滚动条。**不要加「纵向换算成横向」的
    JS**（换算必须 `preventDefault`，纵向一起没了），也**不要写简写
    `overscroll-behavior: contain`**（它把 y 也关掉，鼠标停住就彻底滚不动）。
    详见 `frontend/AGENTS.md` 第 6 节。
  - **命令名单独着色**（`common/CommandSource.tsx` + shiki 的 shellscript 语法）：行首那个词
    是 `entity.name.function` → `--shiki-token-function`，所以 `curl` / `git` / `npx` 各有
    自己的色相，选项走 `token-string`，普通正文走 `--shiki-foreground`（命令区把它指到绿色
    令牌，整行才还是绿的）。这正是 dsh「curl 高亮」的来源——它的 `TerminalBlock` 命令行只是
    纯文本，上色的是同一个包的 shiki 高亮。**不要写命令名单正则**：语法认得所有 shell。
    详见 `frontend/AGENTS.md` 第 6 节。
  - 依赖是 **`shiki`**（MIT，`@shikijs/core` + `@shikijs/engine-javascript` + `@shikijs/langs`），
    版权声明见 `THIRD_PARTY_NOTICES.md`。
- **UI 原语入库，不要重复造**：模态 `common/Dialog`、确认/输入 `common/SystemDialogs`
  （`askConfirm`/`askPrompt`）、下拉 `common/Select`、菜单 `common/Menu`、按钮 `common/Button`、
  折叠块 `common/Collapsible`、文件图标 `common/FileIcon`。
  原生 `window.confirm/prompt/alert` 与 `<select>` 一律不用：它们的配色/圆角/字号由系统决定，
  在飞牛桌面 iframe 里和主题对不上。
- **模态必须 `createPortal` 到 body**（`Dialog` 已这么做，改回去就会复现老 bug）：
  `position: fixed` 相对最近一个「建立了包含块」的祖先定位，而 `contain: paint`
  （`content-visibility: auto` 隐含它）、`transform`、`filter`、`will-change` 都算。
  消息行为离屏跳过绘制带着 `content-visibility: auto`，就地渲染的浮层会被关进**那一条消息**：
  遮罩缩成一个小方块、面板与关闭按钮一起被 `contain: paint` 裁掉，桌面上也关不掉
  （用户气泡里点开图片就是这个症状，截图复现过）。`Menu` / `Select` / `HoverPreview`
  本来就挂在 body 上，浮层一律走这条路。
- **「点外部关闭」必须听 `pointerdown`，不能只听 `mousedown`**（`Menu.useDismiss` 两个都注册，
  但**同一次按下只处理第一条**）：拖拽手柄（右侧栏分隔线）在 `pointerdown` 里 `preventDefault`
  挡住文字选中，浏览器随即不再合成兼容的 `mousedown`——只听 `mousedown` 时点/拖分隔线浮层
  既不关、也不重新定位，输入卡被拖宽了添加菜单还停在旧坐标（踩过）。两条都注册是因为老 WebKit
  只有 `mousedown`；不能不去重——一次点击会先 `pointerdown` 再补 `mousedown`，`onClose`
  会跑两次（`ModelMenu` 的关闭还带着父级状态同步）。新增浮层一律复用 `useDismiss`。

### 4.8 子代理（Agent / Task 工具）

- **子代理的对话不在主转录里**：主 jsonl 没有 sidechain 行，claude 单独写
  `<project>/<session>/subagents/agent-<agentId>.jsonl`（嵌套子代理再深一层，
  目前只读直接子级）。「查看子代理对话」只能走这条旁路（`history.LoadSubagentTranscript`）。
- **实时状态来自 `system/task_*`**（2.1.325 实测）：`task_started` 带 task_id /
  tool_use_id / description / subagent_type / spawn_depth / is_backgrounded；
  `task_updated` 只有 task_id + patch（如 `patch.status`）；`task_notification` 带
  status / summary / usage / output_file。**task_id 就是 agentId**。
- **回放只能靠 tool_result**：主转录里没有 task_* 行，Agent 的 tool_result 文本带着
  `agentId: …` 与 `<usage>subagent_tokens / tool_uses / duration_ms</usage>`，
  `subagentFromResult` 从这里补状态、用量与「查看对话」的入口。
- **重启后子代理的用量与收尾时刻从它自己的转录恢复**：后台子代理的 usage 只在 stdout
  的 `system/task_notification` 里，而写进主转录的 `<task-notification>` **不带
  `<usage>`**（CLI 的模板只有 task-id / tool-use-id / task-type / output-file / status /
  summary）——回放时它整条丢了。`history.subagentStates` 因此读两样，**来源不同、口径也不同**：
  ① 尾部 64KB 拿「最后一次请求」的 `tokens` 与最后一行的 `timestamp`（`ended_at`）；
  ② **整份扫**（`subagentTotalTokens`，按路径 + mtime + size 缓存）拿累计的
  `total_tokens`。后者才是界面上要报的「消耗」，前者只是「最后一次请求的窗口有多大」。
  只读尾部是不够的：累计值必须看完整份文件。
  前端 `settleSubagents` 补进 `usage.consumedTokens` / `subagent.endedAt`；单次口径的
  `usage.totalTokens` 仍然只在卡片完全没有 usage 时才补（进度帧 / 结束通知更权威）。
  **不要拿后台子代理的 `doneAt` 当结束时刻**：那是启动回执到达的时刻，差值是 0 秒
  （截图复现过「0s」）；`subagentElapsed` 对 `background` 条目在没有 `endedAt` 时
  宁可不显示。恢复出来的 usage 只有 token 数，`toolUses` / `durationMs` 可以缺，
  界面不能拿 0 补齐。
  **恢复出来的 `endedAt` 三个消费方共用**（`lib/subagents.endedElapsed`）：页头列表的
  运行时间、工具卡片的「N tokens · 02:30」、执行轨迹里那条子代理泳道的收边。
  漏掉任何一处，同一个子代理就会在两个地方给出不同的说法（轨迹里甚至只剩一根线）。
- **`<task-notification>` 是「新的一轮」，不能整条丢掉**（`WakeItem`）：CLI 自己就这么记
  ——真实转录里 `turnPosition` 在每次通知处都递增 `turnIndex`、而 `promptIndex` 不变
  （实测一份转录里 `prompt=2` 下依次是 `turn=2 human → turn=3 通知 → turn=4 通知 →
  turn=5 通知 → turn=6 human`）。以前把它折进卡片后整条丢弃，于是「主任务先收尾等子代理」
  的那一段与后面每次唤醒**被并成一整轮**，界面上就是三个症状：等待期间已经挂上
  `已完成`（并把思考收起）、子代理回报后又重新铺开（收起行忽隐忽现）、中间那段过渡正文
  的用量（`本轮 26.7K tok`）留在旧轮的收起行下面，`已完成，用时` 报的是几次唤醒的和
  （实测 10 分 16 秒 vs 真实的 3 分 49 秒）。
  现在留一条 `wake` Item：**它开一轮，但不是用户气泡**（渲染成气泡就是一坨 XML）。
  渲染成一条「轮次触发条」（`components/chat/WakeRow`，对齐 DSH 的 `turn-trigger`：
  图标 + 一句人话 + 时刻，点开才看通知原文）。
  **所有按轮切分的地方都必须用 `model.isTurnHead`**（`turns.turnsOf` /
  `process.turnSpans` / `hiddenReplyIds` / `normalize.turnsFromTranscript` /
  `usage.usageFromTranscript` / `ChatPane` 的轮数与计时行起点），各写一遍必然漂移——
  漏了哪一处就是「底栏写着 1 轮、收起行却有 4 条」。
  **它不参与标题与摘要**：`labels.sessionTitle`/`conversationTitle` 只认 user，
  `SubagentPanel` 的派发消息只取开头的 user 条目——唤醒条不能成为会话标题。
  `trace` 的轮 prompt 与 `sessionExport` 用它的人话标签（`model.wakeLabel`），
  导出**不写通知原文**（那是子代理的整份报告）。
- **实时流里没有那条 `<task-notification>` user 行，`wake` 必须由 `system/task_notification` 造**
  （实测 2.1.330）：整份 stdout 里 `<task-notification>` 一次都不出现——它只在磁盘转录里
  （CLI 写 jsonl 时注入）。实时的信号是 **`system/task_notification`** 那条 system 帧
  （`task_id` / `tool_use_id` / `status` / `summary` / `usage`），帧序是
  `task_notification → 新 init → 唤醒轮的正文 → result`。
  只在转录回放里造 wake、实时不造，症状就是「那块『子代理已完成』刷新之后才出现，
  轮次计数也是刷新后才 +1」——两条路径必须各自造同一种 Item（`applyTaskEvent` 与
  `applyTaskNotification`）。
  两处 `summary` 的含义**不一样**：转录里是 `Agent "名字" finished` 模板，实时帧里是
  **子代理的报告全文**（几千字）。实时那条要先截到第一行前 40 字再交给 `wakeLabel`，
  别把整份报告塞进 Item 常驻内存。
  实时那条也没有通知原文（CLI 没发），`WakeItem.text` 留空串，`WakeRow` 据
  `text.trim() !== ""` 决定给不给展开箭头——否则点开是个空框，像坏了。
  **`task_notification` 不再是「纯结构化字段、不产生消息项」**：它确实不再另造一条气泡，
  但会**多出一条 `wake`**。写单测时 `toHaveLength(1)` 要改成 2。
- **回合进行中的通知不造任何消息项**（踩过并三次截图复现）：
  CLI 在回合**进行中**收到通知时会把它**吸收进当前回合**——转录里 `queue-operation` 的
  `remove` 记的就是 `reason: "absorbed_mid_turn"`（全库实测 **52/52 条通知全是这个**），
  它不切轮、不递增 `turnPosition.turnIndex`，而且**不写那条 `<task-notification>` user
  行**（只留一条 `queued_command` attachment，我们不渲染）。
  所以两条路径的判据不同、各管一段：
  - **实时**（`applyTaskEvent`）没有 `turnPosition` 可看，只能按「这一轮此刻收尾了没有」
    判（`currentTurnSettled`）；没收尾就 `return folded`，**一条 Item 都不造**。
    逐条一律按轮首造的话，正在跑的一轮被**从中间劈开**：前半截判收尾（「已完成，用时
    11 分 36 秒」其实只跑了前面一小段）、后半截带着这条通知重新开始，思考过程横跨两条轮。
  - `currentTurnSettled` **不能只看「最后一条内容之后有没有 result」**（用户截图报过：
    一轮还没跑完界面就以为它结束了并切了轮，刷新之后又正常——因为转录里没有那条通知行）。
    CLI 2.1.332 对**前台**命令（一条普通的 `npx vitest run`）也会发 `task_*`，
    那种通知正好落在「这一轮刚发过一条 result、但前台工具还没返回」的缝里。所以还要
    看**有没有前台工具卡还挂着**（`doneAt` 未回填）：任务卡（`Agent` / 后台 `Bash`）
    永远没有 `doneAt`（tool_result 只是启动回执），必须排除，否则 wake 一条都造不出来。
    判「是不是任务卡」看 `ToolItem.task`（建卡片时按工具名 + 入参算一次），
    **不能用 `subagent` 字段**——这条通知正要挂上去，取决于传进来的是折叠前还是
    折叠后的列表（`applyTaskEvent` 因此把 `out` 而不是 `folded` 传给
    `currentTurnSettled`）。
    **这一层扫描必须限制在本轮之内**（`turnStart`）：历史轮里很容易留下一张永远
    拿不到 `doneAt` 的前台卡——最常见的来源是用户按「停止」中断了一轮，那条
    `tool_use` 的 `tool_result` 再也不会来。扫整份消息流的话，这一张卡会把这之后
    **每一次**通知都压住，界面上再也造不出唤醒条，而刷新之后又正常（转录回放走的是
    `applyTaskNotification`，不经过这条判据）——「刷新就消失/出现」这类症状的典型形状。
  - **转录回放**（`applyTaskNotification`）读得到 user 行就说明它确实开了一轮，
    不用再判——被吸收的那种在磁盘上压根没有这一行。
  **轮内那种一律不渲染，后台操作与子代理都一样**。试过两版折中，都被用户当场指出来：
  ① 统一造一条轮首横条 → 截图里三条只剩「已完成」的带壳横条连排；
  ② 只给子代理造一条轻盈的「轮内一行」→ 截图里过程中间仍横着
  「子代理…已完成」，而且它刷新后会消失。
  **「刷新会自动消失的东西」就是不该在实时流里造出来的东西**——这是最硬的判据。
  它要说的信息在别处都有：`folded` 已经把 status / usage / summary 折进那张工具卡片
  （过程里就是「运行命令 … / 完成」那一行）、子代理还能点开看对话、页头的
  「后台操作 N」「子智能体 N」在它跑着的时候一直都在。再插一行是同句话的第三遍。
- **实时与回放的触发条必须是同一句话**（`normalize.wakeSummaryFor`，踩过并截图复现）：
  同一条通知，两边拿到的 `summary` 完全不同——
  **转录里** CLI 写的是 `Agent "名字" finished` / `Background command "…" completed`
  模板，名字就在引号里；**实时帧**对后台子代理**常常是空串**（二进制里是
  `summary: o?.summary ?? ""`），偶尔是几千字的报告全文。
  所以实时侧「按原样摆 summary」的结果是只有一句「已完成」，
  刷新之后才变成「子代理「Background sleep test」已完成」。
  修法：实时侧按**与回放同一种模板形状**从卡片补出来——名字取
  `sub.description → Agent 的 tool_use 入参 description → sub.type`。
  **入参那一档不能少**：后台子代理可能一条 `task_started` 都没有（由 Agent 的
  `tool_use` 直接起），那时卡片上没有 `description`，只有入参有；而转录回放读的
  也正是入参（`subagentEntries` 同一套兜底），两边才对得上。
  **MCP 调用再退一档到工具名自己**（`mcp__<服务>__<工具>` → `<服务>/<工具>`）：
  它的入参是 `{url}` 之类、本来就没有 description，而回放那份 summary 带着
  `(ccweb-web/web_fetch)`。少了这一档，同一条任务实时只剩一句「已完成」、
  刷新之后才出现名字。**MCP 与后台命令的模板不能混用**——落到后台命令那一档会
  写成「后台命令「ccweb-web/web_fetch」已完成」。
  **状态词表实时与回放必须是同一张**（`normalize.NOTIFY_STATUS`）：后台命令被
  TaskStop 杀掉时实时帧给的是 `killed`，只认 completed/failed/running/stopped
  的话它被当成「认不出」保留旧值——卡片停在「运行中」、触发条说「已返回」，
  刷新之后（回放路径认这张表）才变成「已停止」。
  改这条链路时先看 `normalize.test.ts` 里「实时与转录回放给出同一行标签」那条用例：
  它同时跑两条路径、断言 `wakeLabel` 相等——只改一边就会红。
- **`wakeLabel` 的角色词按 `<summary>` 的模板给，不能写死「子代理」**（同一张截图）：
  CLI 的模板实测只有这几种——`Agent "名字" finished` / `Background command "…" completed
  (exit code 0)` / `Background agent "…" didn't finish` / `Background shell command …` /
  `Agent "…" was stopped by Claude`。后台命令跑完却写「子代理「cd /tmp &&…」已完成」，
  用户会去找一个并不存在的子代理。`lib/model.wakeKind` 分出
  agent / background-agent / command / **mcp** / other（`MCP task <id> (<工具名>)
  completed.` 单独一档——它既不是子代理也不是 shell 后台命令，落到 other 就只剩一句
  「已完成」），`wakeLabel` 与 `WakeRow` 的图标都按它走
  （**不要用 `summary.includes("Agent")`**：`Background agent` 是小写 a，认不出来）。
  摘不出引号里的名字时（`Background shell command didn't finish…`）**只说
  「角色 + 状态」**，整句英文留给 `WakeRow` 的 `title` 悬停——以前会截成
  「子代理Background shell command didn't…已停止」，半截英文挂在中文里。
  **实时侧拼模板时角色词也必须按 `taskType` 给**（`normalize.wakeSummaryFor`，用户
  截图指出过）：`taskType` 是「子代理 / 后台命令」的**唯一**判据，`background`
  （`is_backgrounded`）分不开这两类——一条 `run_in_background` 的 Bash 会被写成
  「子代理「跑全部前端测试」已完成」，用户会去找一个并不存在的子代理。
  判定统一走 `model.isSubagentTask`（`backgroundTasks` 用的是同一份，两边不能各写一遍）。
  **`task_type` 不只有 `task_started` 才带**：前台命令可能根本没有 `task_started`，
  只发一条 `task_notification`，`task_type` 就挂在那一条上——`applyTaskEvent` 的
  notification 分支因此也要读它，否则只能按「缺 taskType = 子代理」兜底。
- **子代理自己的转录里每一行都是 `isSidechain: true`**：`applyCLI` 默认丢掉 sidechain
  （主消息流要丢），回放子代理对话必须传 `{sidechain:true}`——漏了的话面板显示
  「子代理还没有输出」，重启后才能复现（实时走的是 `subagentItems`，不经过这条过滤）。
- **子代理的正文要靠 `--forward-subagent-text` 才有**（不带时只有任务事件与最终报告）。
  这个参数只有较新版本才有，`manager.supportsFlag` 用 `claude --help` 探测一次并按二进制
  路径缓存——**不要无条件加到 `process.Args`**，旧版本会因为未知参数直接起不来。
- 打开后子代理帧带 `parent_tool_use_id` + `agent_id`，store 用 `subagentFrame` 把它们分流到
  `subagentItems[sid][agentId]`：既不能进主消息流（和过滤 sidechain 是同一类问题），
  也不能污染主会话的用量统计。
  **但实时转发是残缺的，转录才是完整的**（`lib/subagents.mergeSubagentChat`，别改回二选一）：
  `--forward-subagent-text` 自己的说明写着「words are sent only just ahead of the next call
  of their response, and only if that call is sent」，**推理块默认完全不发**
  （`Also left out are what it was told, its reasoning`）。实测一个 5 条命令的子代理：
  转发过来 6 条（1 思考 + 5 工具），转录 8 条（同一份 + 4 段过渡正文 + 最终报告）；
  用户那份审查子代理的转录里 116 次工具调用配 95 块思考，转发帧里一块思考都没有。
  所以面板**以转录为骨架**（它完整、有序、带真实时间戳），把实时那份里转录还没有的
  条目按出现顺序补在后面；判「有没有」只按内容（工具按 `tool_use_id`、正文/思考按文本），
  **不比时间戳**（实时是到达时刻、转录是落盘时刻，同一句话能差很远）。
  以前是二选一，两个方向都丢东西：跑着时丢掉转录里那些没被转发的思考（「思维过程部分
  丢失」）、收尾那一刻又因为转录还没写完而丢掉实时已经收到的尾巴（「最终回答要刷新才
  显示」）。
  **收尾那一刻转录可能还没写完**（实测 `task_notification` 到达时读同一份
  `agent-*.jsonl`，末条正文长度是 0，0.5 秒后才是 1274 字符），所以
  `SubagentPanel` 在 `running` 由真变假时补拉一次转录并**带退避重试**（3 次、400ms）：
  不重试就会把刚结束这一刻钉在一份比实时还少的转录上。
  **派发任务的那条消息只存在于旁路转录里**：prompt 是主会话那条 Agent `tool_use` 的
  入参，不会出现在子代理自己的 stdout 上。合并时转录是骨架，它天然在最前面；
  实时流自己**开头**带了同样多的 user 条目时不再补那几条（子代理中途收到的 user 帧
  不算派发消息，不能跟着吞）。
- **子代理自己发起的任务不能进主消息流**（`applyTaskEvent` 的 `owned_by_subagent`，
  实测 2.1.334）：子代理内部跑一条稍久的 Bash（6 秒就够）时，CLI 同样发一套
  `task_started` / `task_notification`，帧上带 `owned_by_subagent: true` 与
  `parent_task_id`，`tool_use_id` 指向**子代理里那次 tool_use**。那条 tool_use 属于
  子代理桶、永远不在主消息流里，于是按 tool_use_id 找不到卡片 → 走「先造一张占位卡」
  的分支 → 主对话里凭空长出几行「创建子智能体 Quantify title size…」，点开是空的
  （用户截图报的「子代理的运行命令以步骤显示在主对话中」）。
  **位置靠不上**：system 帧不带 `parent_tool_use_id`（实测一律 null），判据只能用 CLI
  自己给的 `owned_by_subagent`。这些帧也**不进转录**，所以刷新之后会自己消失——
  又一个「刷新就消失 = 不该在实时流里造出来」的例子。
- **子代理面板的「在不在跑」必须自己传，不能用主会话的状态**（`MessageList` 的
  `running` prop）：主任务把活交给后台子代理之后，主会话往往已经 `ready`。按主会话去判
  「最后一条内容之后没有 result」的话，子代理那一整轮会被当成已结束收起来——收起行写着
  「已完成」、思考过程看不见，而它其实正在干活（截图复现过：主对话已经正常了，右栏还是
  收着的）。真源是**主消息流里那张 Agent 卡片**的 `subagent.status`（实时的 `task_*` 与
  回放的 `<task-notification>` / `settleSubagents` 都折在它上面）；卡片不存在时按
  「不在跑」算——历史对话里点开的子代理本来就已经结束了。
- **子代理卡片的状态只认 `subagent.status`，不看 `item.result`**（`lib/subagents`
  的 `subagentStatusOf`）：后台子代理的 `tool_result` 只是**启动回执**
  （`Async agent launched successfully.` + `agentId:`，没有 `<usage>`），非空只说明
  「已经起来了」。按 result 判会让卡片在刚出现的那一刻写上「完成」，而它其实正在跑
  （截图复现过）。缺 `subagent` 时按「运行中」算——拿不到结论时宁可留着进行中，也不
  给一个骗人的绿点；这与 `settleSubagents` 只把 running 收成 stopped 是同一条口径。
  四种状态各有一句：运行中 / 完成 / 失败 / 已停止，`ToolShell.toolStatus` 与
  `AgentCard` 共用这一份判定（以前两处各写一遍，回放路径上就漏掉了）。
- **`tool_progress` 只更新卡片的已跑秒数**（`ToolItem.progress`），不产生新消息；
  `task_progress` 更新运行中的用量与一行摘要，状态保持 running。
- **子代理里的审批带 `agent_id`**（实测 2.1.325 的 `can_use_tool` 不带
  `parent_tool_use_id`）：`protocol.PermissionRequest.AgentID` 必须保留，
  审批面板据此标「来自子代理 X」并能跳过去。丢掉它，用户就分不清是谁在申请权限。
- **页头的「子智能体 N」从消息流现算**（`lib/subagents.ts` 的 `subagentEntries`），
  不额外存一份状态；点开列表用 `showSubagent` 打开右侧栏标签。
- **后台子代理（`run_in_background`）的状态有两条独立来源，缺一不可**：
  ① `tool_result` 只是一条**启动回执**（`Async agent launched successfully.` + `agentId:`，
  **没有 `<usage>`**）——它必须判成 `running`。早先「有 agentId 就算 completed」，
  于是卡片一出现就是绿点，「运行中转圈」那一档永远看不到（截图复现过）。
  ② 真正的结论随 `<task-notification>` user 行到达，而那条行**同时是转录里唯一的一份**
  （主 jsonl 没有 `system/task_*` 行，实测整份转录里一条 system 都没有）。所以
  `isTaskNotification` 不能把它直接丢掉，要先 `applyTaskNotification` 折进卡片
  （`<status>` → status、`<summary>`、`<usage>`，按 `tool-use-id` 匹配、回落 `<task-id>`；
  `killed`/`stopped`/`cancelled` 记成 `stopped` 而不是失败），**然后留一条 `wake`**
  （它同时是新的一轮，见上面那条）。
  少了这一步，回放历史时那条子代理永远停在「运行中」。
  **同步子代理不受影响**：它的 tool_result 带 `<usage>`，照旧判完成。
  ③ **被中断（TaskStop）的子代理连通知都不写**——上面那条 `<task-notification>`
  只在子代理**自己跑完**时才产生。所以重开对话后它们既没有结论、也没有通知，
  会永远停在 `running`（截图复现过：页头上被杀掉的几条一直在转圈）。
  真源有两处，**取或**：
  ① `subagents/agent-<id>.meta.json` 的 **`finished`**——claude 正常收尾时写；
  ② **转录尾部**（`history.subagentEnded`）——被打断时 claude 既不写 `finished`
  也不写通知，只在转录末尾留一条合成的 `[Request interrupted by user]` /
  `… for tool use`；assistant 的 `stop_reason: "end_turn"` 同样算收尾。
  **只看 meta 会漏掉全部被中断的**（第一版就踩了，截图里还剩一个在转圈）。
  `subagentEnded` 只读文件尾部 64KB，不把整份子代理转录（几百 KB）读进内存；
  `tool_use` 中的 `stop_reason` 不算收尾（它只是在等工具返回）。
  链路：`history.LoadTranscript` 汇总后随转录以 `subagents[]`
  （`agent_id` / `tool_use_id` / `finished`）下发 →
  前端 `itemsFromTranscript` 调 `normalize.settleSubagents` 结算。
  **只把 `running` 收成 `stopped`**：`finished` 只说明「结束了」，不说明成功——
  能拿到通知的早被 `applyTaskNotification` 标成 completed/failed/stopped 了，
  轮到这里的一定是「结束了但没通知」，记成完成就是给用户一个骗人的绿点。
  **卡片上还没有 `subagent` 时也要补一份**（用户截图报的三个症状是同一个根因）：
  运行中的子代理，`subagent` 只可能来自实时 `task_*` 帧（重进前端时早过去了）与
  Agent 的 `tool_result`（**子代理结束才写进转录**）。所以重进前端、子代理还在跑时，
  回放到那张卡时它身上什么都没有，而「子智能体 N」计数（`subagentEntries`）、
  「查看对话」（`sub?.agentId`）、「停止」（`sub?.taskId`）、用量（`sub?.usage`）
  **全都读 `subagent`**——于是整块一起消失，直到子代理吐出下一帧才突然出现，
  而且累计用量从 0 重新算（`accumulateConsumed` 的 `prev.usage` 是空的）。
  补身份只认 `isAgentTool(it.name)`：`states` 是按子代理转录枚举的，凭 `tool_use_id`
  认领一张普通 Bash 卡等于给后台命令凭空造一个子代理。
  **打开对话时也要拉一次**（`openConversation` 的 `loadTranscript` 之后
  `void refreshSubagentUsage(id)`，放在 `finally` 里——转录为空也可能有子代理在跑）：
  只在回合结束时拉的话，重进前端要等到子代理干完活才有身份与用量。
  读 meta 是 best-effort：目录不存在、单个文件坏掉都只跳过那一条，
  不能让整份转录读不出来。
- **列表左侧的状态标记复用 `common/StateDot`**（`TopBar.SUBAGENT_DOT`）：运行中是转圈、
  完成是绿点、被中断（`stopped`）是主题色点、失败是红点。四种状态不能都画成同形的圆点
  只靠颜色区分——「还在跑」「跑完了」「被打断了」是三种不同的处境，转圈是界面里
  「进行中」的唯一视觉语言（与侧栏对话行、回合计时器同一套）。
  **页头触发器（子代理图标 + 数量）上不再挂转圈**：它是「本会话有多少个子代理」的入口，
  跟当下跑没跑无关；把进度环摆在图标旁边，页头就多了一处一直转的动画，而真正要看的
  状态在点开的列表里各占一行。`runningSubagents()` 因此只剩单测在用。
- **「子代理」与「后台操作」是两套东西，不能混在一个列表里**（`lib/backgroundTasks.ts`）：
  两者都发 `task_*`、都带 task_id 与 description，但子代理有转录可查看，后台命令
  （`Bash` + `run_in_background`）与 MCP 调用没有——混在一起会让页头列出几十条
  「Run full frontend tests」，把真正的子代理淹掉。
  **判据是 `model.isSubagentTask(taskType, isAgentToolCall)`**：`local_agent` 是子代理，
  其余明确的类型（`local_bash` / `mcp_task` …）归后台操作；**缺 taskType 时看这张卡
  是不是 `Agent` / `Task` 工具起的**，不是就当后台操作。
  三处消费方共用这一份：`backgroundTasks`（归哪个页头列表）、`subagentsOnly`（页头
  「子智能体 N」数几个）、`normalize.wakeSummaryFor`（触发条上写「子代理」还是
  别的角色）——**别用 `background` 代替**，两类都带那个字段。
  - **缺 taskType 时不再一律当子代理**（用户截图指出过）：实时帧上的 `task_type`
    常常没有，一条被插话挪到后台的 MCP 调用（CLI 的回执是
    `MCP tool "…" was moved to the background as task …`）就会顶着
    「子代理「MCP task …」已完成」出现在界面上，**刷新之后又消失**——因为转录里
    根本没有那一帧，回放路径有 `isAgentTool` 这道闸、实时路径没有。
    用户的原话：「只有能显示在子代理列表里的才是真正的子代理」。现在两条路径同一个
    判据，标签与列表不可能各说各话。MCP 模板单独一档 `wakeKind: "mcp"`
    （「MCP 调用「ccweb-web/web_fetch」已完成」），不再落到 `other` 只剩一句「已完成」。
  - **「是不是任务」在建卡片时算一次**（`ToolItem.task`，判据 `isTaskCall` =
    `Agent`/`Task` 工具名 **或** 入参带 `run_in_background`）。判收尾的
    `currentTurnSettled` 只读这个字段：`applyTaskEvent` 手上没有那次 tool_use 的入参，
    在那里重新算只会算出 `false`，任务卡于是被当成前台卡、永远「还在跑」，wake
    一条都造不出来。
  页头因此有两个独立入口：子智能体（数量徽章，
  点开选对话）与后台操作（终端图标 + 数量，点开可中止）。
  **后台操作只列还在跑的**：它是控制面板不是历史记录，跑完即从列表消失、全跑完后
  入口图标自动隐藏；结束的后台命令仍在正文那张卡片上。
- **页头两个列表都带时长，数据从哪来必须说清楚**（对齐 DSH 的 job list / subagent catalog）：
  - 后台操作行的运行时间由 `BackgroundTaskEntry.startedAt`（工具卡片的 `ts`：实时是
    `tool_use` 到达，回放是转录行的时间戳）与本地时钟算，菜单开着且有任务时每秒跳一次
    （`TopBar.useNow`）。**不要等 `tool_progress` / `task_progress` 报秒数**：它们只在前台
    命令与子代理上稳定出现，后台命令跑着时可能一条都不来，秒数就停在最后一次上报上；
    CLI 的 `usage` 也只在**结束**通知里给，而这块列表只列还在跑的。
  - 点一行**就地展开详情**（`MenuItem.keepOpen` + `expanded` + `detail`，默认折叠、关菜单
    复位、菜单不关）：已运行、工具名、命令原文、进度说明。后台命令没有逐行输出流可看
    （那份在 CLI 的 `output_file` 里），不要摆一个空的「实时输出」框。
  - 子代理行右侧是 token 消耗 + 运行时间（**不带单位、中间不留空格**：`47.2K/2:31`。
    写成 `47.2K tokens / …` 会超出 `hint` 的 42% 宽度，先把运行时间截成「/ 2…」；
    中间那个空格也省掉，因为提示是 `shrink-0` 的，它宽出来的每一像素都是从第二行那句
    「此刻在做什么」里扣的，而那一行（`mcp__ccweb-web__web_fetch · …`）才是要读的内容）。
    菜单宽度因此给 360（不是 300）：`300` 时第二行几乎只剩工具名前缀，手机上尤其明显。
    第二行给「此刻在做什么」（见下面那条「两行进度文字」）。运行中按 `startedAt` 走墙钟、
    结束后优先用 `usage.durationMs`（`lib/subagents.subagentElapsed`）。
  - **报「消耗」必须用累计值，CLI 的 `subagent_tokens` 不是消耗**：它取的是
    **最后一次请求的上下文有多大**（`prompt + output`，2.1.330 的 `wke`/`RZr`）。
    一个跑了很多轮的子代理，上下文每轮都被重新读一遍，两个数差一到两个数量级——
    实测一份 97 次请求的审查子代理：单次 **232K**、累计 **16.4M（70 倍）**。
    以前界面上报那个数，于是「大任务只花了 200 多 K」，看起来像没干活。
    现在的两个字段（`lib/subagents.subagentTokensUsed` 取值）：
    - `usage.totalTokens`：单次口径，**只**在完全没有累计值时才当兜底；
    - `usage.consumedTokens`：累计消耗，三个来源，**以后端扫转录的那份为准**：
      ① **跑着的时候**（磁盘上还没落全）按 `task_progress` 的 `tool_uses` 增长累加
      （`normalize.accumulateConsumed`）。它是**估算**：CLI 的进度帧只在子代理调用过
      工具之后才发，纯思考的请求一条都不来，那些 token 数不到（实测同一份子代理：
      实时 236K vs 转录真值 252K）；
      ② 后端在**下次读转录**时整份扫出来（`history.subagentTotalTokens`，按路径 +
      mtime + size 缓存；实测 6.6MB / 220 行一次 37ms，命中 0 成本），随
      `SubagentState.total_tokens` 下发；
      ③ `settleSubagents` 把它并进卡片的 `subagent.usage`，**覆盖**①的估算值。
    **回合结束时前端主动取一次②**（`store.refreshSubagentUsage` →
    `GET /api/history/subagent-usage`，只扫 `subagents/`）：不取的话要等用户刷新页面
    才看得见真值，实时期间一直停在偏小的估算上。**不要为此重读整份主转录**
    （几 MB / 两万行，只为几个 token 数不值得）。
    去重按 `message.id`：流式阶段同一条消息会写多行（每行一个内容块），不去重会算两三倍。
  - **子代理的用量要实时显示，不能只等 `task_progress`**：CLI 的那条进度帧只在子代理
    **调用过工具**之后才发（2.1.330 的发射条件：assistant 消息里带 `tool_use`），一个
    只思考、不调工具的子代理在结束前一条都不来，列表上就只剩时间，token 要等
    `task_notification` 才出现（截图复现过）。所以 store 在
    `--forward-subagent-text` 转发的 assistant 帧上顺手记一份实时单次值
    （`subagentTokens[sid][agentId]`，`lib/usage.messageTokens`），它**只作兜底**：
    不少中转（含本机实测的 `deepseek-v4.1-flash`）转发的 assistant 帧 `usage` 全是 0，
    那条路在真机上经常一个数都没有。
    结束通知里的 `usage` 仍是最权威的一份，回放时回落到 tool_result 的 `<usage>`。
    **它没有累加，也不该累加**：它是「最后一次请求」的单次口径，累计那份走
    `consumedTokens`（见上面「报『消耗』必须用累计值」那条）。
  - **列表第二行「此刻在做什么」有三份来源，任何一份都不能单独用**
    （`lib/subagents.subagentProgressLine` 决定显示哪份）：
    ① initialize 里开了 `agentProgressSummaries` 之后 CLI 才会生成 `summary`，它
    **要花一次额外的模型请求**（把整份子代理上下文 fork 进摘要请求），而提示词里那句
    "Do not use tools" 在中转上的模型经常不听——实测 2.1.330 + 自建中转，四次尝试全部
    `No new summary: the model called a tool`，`summary` 一个子代理跑到底一条都没有。
    ② `task_progress` 自带的 `description` + `last_tool_name`（存在
    `SubagentInfo.progressText` / `progressTool`）——**但它在 MCP / WebFetch 上根本不动**：
    2.1.330 的进度帧是 `description: tracker.lastActivity?.activityDescription ?? 派发描述`，
    而 `activityDescription` 只有声明了 `getActivityDescription` 的内置工具才产出，
    `mcp__*` 全没有，于是 `description` 每次都回落到**派发任务那句话**；`last_tool_name`
    又只有换了工具名才变，反复调同一个 `mcp__…__web_fetch` 时同样是常量。只认它的话，
    那一行会从派发之后**一直定住到结束**（截图复现过「mcp__ccweb-web__web_fetch ·
    查找一篇新闻」）。所以 `progressText` 与 `sub.description` 相同时按「没更新过」处理，
    不让它顶上去。
    ③ 兜底是**子代理自己转发过来的最后一次工具调用**（`subagentLastAction`：读
    `subagentItems[sid][agentId]`，取最后一个 `tool_use`，摘要走 `toolSummary`；
    MCP 工具名只留 `__` 之后那一段，整串前缀会把摘要挤没）。流式正文不参与——
    半截句子在列表里跳比不动更糟。页头列表（`TopBar`）与工具卡片（`AgentCard`）
    两个消费方都要传这一档，漏一个那一处就还是定住的。
  - **后台 `local_bash` 没有 token 可报**（它不是模型调用），CLI 的 `<task-notification>`
    模板里也只有 task-id / tool-use-id / task-type / output-file / status / summary——
    运行时间只能由我们自己的时钟给。
- **`task_id` 只出现在实时的 `task_started` 里，必须由后端补**：中途连上来的设备只有
  转录回放，拿不到它，界面上「进行中」的条目就发不出 `stop_task`（也是"两台设备数量
  不一致"的来源之一）。`session.Session` 用 `noteTaskEvent` 维护
  `task_id ↔ tool_use_id`（结束的摘掉），`LiveTasks()` 随 `session.snapshot` 的
  `tasks` 下发；前端存在 `useAppStore.liveTasks[sid]`，`backgroundTasks` 按 `tool_use_id`
  回填 task_id 与 description、并用它的 `task_type` 兜底分类（转录回放里没有 taskType）。
  **列表本身仍从消息流现算**，后端只补这张表——不要在 gateway 里再存一份列表。
- **重启后标题会「变成一串 agent id」是踩过的坑**：主转录里没有 `task_started`，
  `subagent.description` 拿不到；但 Agent 的 `tool_use` 入参一直带着 `description` /
  `subagent_type`，`subagentEntries` 必须回落到入参。状态/用量/agentId 则靠 tool_result
  里的 `<usage>` 与 `agentId:` 复原。
- **停止/转后台走控制请求**：`stop_task{task_id}`、`background_tasks{tool_use_id?}`；
  会话进程已被回收时网关返回 409，让前端提示重连，而不是假装停成功。

### 4.9 claude 版本管理（`internal/claudebin`）

- **数据源是 npm 平台包**，不是 `downloads.claude.ai/claude.zst`：平台包
  `@anthropic-ai/claude-code-<platform>` 与官方二进制逐字节相同，且国内镜像实测
  ~11 MB/s（官方 CDN 只有 IPv6 通）。可选 npmmirror / 腾讯云 / 华为云 / 官方；
  x64 与 arm64（含 musl）都按 `platformFor` 映射到对应包。Go 标准库能解 gzip+tar，不用引 zstd。
- **镜像可能返回相对 tarball 地址**（华为云是 `/@scope/pkg/-/pkg.tgz`）：按当前源的
  路径前缀补成绝对 URL，否则请求会报 unsupported protocol scheme 或丢掉 `/repository/npm`。
- **必须按 `dist.integrity` 校验 sha512 再落盘**：镜像被换包时要直接失败，不能装上来路不明的二进制。
- **装完先跑一次 `--version`**：musl/glibc 选错包、文件被截断都在这里暴露，而不是等到会话起不来。
- **解包与下载同一遍流式完成**：先存 tgz 再解开会在 NAS 上多占 170 MB。
- **已生效版本不被静默顶掉**：装旧版本用于回滚对比是常见操作，只有原本没有生效版本时才自动启用。
- **删除版本：先结束进程，再删二进制**。生效版本仍然直接 409（它可能是下一次新建会话要用的
  二进制，这一步挡在结束会话之前——注定失败的删除不该打断对话）；非生效版本即使还有会话在跑
  也允许删，由 `Manager.CloseSessionsUsing` 把这些会话结束掉（`Close` 会等进程真正退出），
  之后才 `os.RemoveAll` 版本目录。**不要改回「有会话在用就 409」**：那等于让用户先去别处找
  那几个对话一个一个关掉；也不要只删目录不结束进程——进程会把一份已删掉的二进制继续跑在内存里，
  事后说不清它在跑哪个版本。`claudebin.Version.InUse`（`in_use`）由网关装配（`gateway.claudeStatus`
  现问 manager），claudebin 本身不认识会话；前端据此在删除确认框里说清会打断几个对话。
- **切换只影响之后新建的会话**：`manager.resolve` 每次建会话重新解析路径，已在跑的进程不重启。
- **未安装时服务必须能起来**：否则用户没有入口去装。`manager.New` 不再因找不到 claude 失败，
  建会话时才返回「请去设置 → 部署安装」。
- **`/api/info` 只在装配了部署管理时才带 `claude_installed`**：前端据此区分"确实没装"与
  "这套部署不走托管安装"，否则会弹一个装不了东西的提示。
- **后台每小时查一次新版本**：`cmd/ccweb` 的 `startClaudeUpdateWatch` 在启动时查一次、
  之后每小时一次，走的是面板里选中的下载源（`claudebin.Check` 内部按 source 取 registry），
  与手动点「检查更新」等价。失败只记日志、不推送——NAS 上内网/离线是常态。
  **定时策略在装配层，不要在 gateway 里再塞一个 ticker**：gateway 只提供
  `BroadcastClaudeUpdate()` 这个 WS 推送出口。
- **更新提示走 `/ws` 的「系统通道」**（不带 `?id`）：与会话连接分开，因为会话连接随对话开关
  （关对话、换工作区、删对话都会断），而「有新版本」跟对话无关，没有打开任何对话时也要收到。
  共用 `/ws` 而不是加一条 SSE：鉴权（`?token=`）、心跳、重连都已实现，且经过前置网关注入
  的验证。推送只带 `{active, latest}`（`claude.update`），前端收到后照旧拉
  `/api/claude/status`——状态里还有已安装列表与安装进度，别在前端再解析一份。
  **系统通道的重连不设次数上限**（`SYSTEM_RETRY`，退避放到 10 秒一次）：它跟对话无关，
  长期离线（NAS 关机、手机飞行模式）之后必须自己接上，否则更新提示与别的设备新建的对话
  永远收不到。会话通道相反——见 frontend/AGENTS.md 里「顶部横条只在真的连不上时出现」那条：
  最多自动重连 3 次、不到 4 秒，用尽就停下出红条 + 重连按钮。
  同一个最新版本只推一次；装上或切到该版本后清掉去重标记（回滚时同版本号仍要能推）。

### 4.10 技能管理（`internal/skills`）

- **个人技能目录必须跟着 claude 的 HOME 走**：`process.CleanEnv` 把子进程 HOME 改成
  `CCWEB_CLAUDE_HOME`，所以个人技能是 `$CCWEB_CLAUDE_HOME/.claude/skills`，不是应用自己的
  `~/.claude/skills`。写错位置会「保存成功但 claude 永远看不到」。
- **只写 personal / project 两类**：它们就是文件，改完 claude 会热加载，不用重启会话。
  `synced/`（claude.ai 同步）只读——下次同步会覆盖；插件技能归 `claude plugin`；
  bundled 技能只能靠 settings 的 `disableBundledSkills` / `skillOverrides`。
- **写入必须逐层拒绝符号链接**：项目技能在工作区里，软链可以把写操作带到工作区外。
  只 `Lstat` 叶子目录不够——`MkdirAll`/`CreateTemp`/`RemoveAll` 会跟随中间层，工作区里
  一个 `.claude -> /某处` 就能让「保存技能」写到工作区外、「删除技能」删到工作区外。
  必须从工作区（个人技能则是技能根）一路 `Lstat` 到目标目录；落盘用同目录临时文件 +
  rename，避免半截 SKILL.md 被 claude 当成正文读进去。
- **删除只删 skills 根目录的直接子目录且必须含 SKILL.md**：名字来自用户输入，
  直接 `RemoveAll(root/name)` 等于把路径穿越变成删库。
- **导入是一次多条的受控读取**：`POST /api/skills/import` 的来源是飞牛选择器挑的宿主
  路径（通常在工作区之外），所以边界不在 `authorizedCwd`，而在 `skills.readSkillSource`：
  只认名为 `SKILL.md` 的普通文件（传目录则读 `<目录>/SKILL.md`），不跟软链、≤1 MiB、
  一次 ≤ `skills.MaxImport`（50）。**不要放宽成「读任意 .md / 读目录里所有文件」**——
  内容会写进技能、再经 `/api/skills/doc` 显示到界面上，那等于开一个不在授权体系里的
  宿主文件读取口。逐条返回结果（单条失败不影响别的），技能名取自目录名（传文件时取父目录名）。
  **大小上限在读取时也成立**：`os.Lstat` 与 `os.ReadFile` 之间文件还可能变大，
  读取走 `io.LimitReader(maxContent+1)`，多一个字节就判 `ErrTooLarge`，别把几十 MB 读进内存。
  浏览器里挑的文件不走这条接口：内容已经在手里，前端逐条 `PUT /api/skills/doc`
  （顺序执行，正是为了让同名覆盖的顺序可预期、单条失败不中断）；两条来源都支持多选，
  目标可以是个人技能根或已授权的工作区。
- **飞牛选择器要带 `accept`，但它只是门帘**：`pickUserFile({directory:false,
  multiple:true, accept:[".md",".markdown"]})`（`pickFnosFiles` 的 `accept` 参数，
  文档见飞牛「用户个人授权路径」）。宿主版本旧或用户绕过筛选时仍可能拿到别的扩展名，
  所以前端还会按 `isSkillFile` 再筛一次、后端 `readSkillSource` 再挡一次
  ——三层都保留，不要因为加了 accept 就删掉后两层。
- **项目技能按所选工作区读写**：设置页「项目」分组与新建表单里都有工作区下拉
  （与 MCP 共用 `frontend/src/lib/workspaceTarget.ts`），不跟「当前对话在哪」；
  用户选过就不再被上层 cwd 覆盖，目标工作区被移除时回落默认值。后端不变，
  `/api/skills*` 仍按传入 `cwd` 工作并过 `authorizedCwd`。
- 技能名同时是 `/命令名`：不允许分隔符、点开头、`<`/`>`、控制字符与零宽字符，
  `synced` 是保留名（与 claude 的加载规则一致）。
- 新建一个此前不存在的顶级 `.claude/skills` 目录时，claude 没在监听它，
  需要 `/reload-skills` 才生效（已有目录内的增删改是热加载的）。

### 4.11 MCP 管理（`internal/mcp`）

- **真源是两份文件**：用户级 `$CCWEB_CLAUDE_HOME/.claude.json` 的 `mcpServers`
  （注意是 claude 子进程的 HOME，不是宿主机 `~/.claude.json`），项目级
  `<工作区>/.mcp.json` 的同名字段。`claude mcp add` 是交互式命令，本项目没有终端给它。
- **`.claude.json` 只碰 `mcpServers`**：它是 claude 自己的状态文件（projects / 计数器 /
  迁移标记），用 `map[string]json.RawMessage` 读写，其他键保留原始字节；换成
  `map[string]any` 会把数字改成浮点、把未知结构重排。
- **写入要逐层拒绝符号链接**（从 claude HOME 或工作区起算），并原子替换（同目录临时
  文件 + rename）：工作区里一个 `.mcp.json -> /某处` 就能把写操作带到工作区外；写到一半
  被 claude 读到就是「配置损坏」。
- **项目级作用域按工作区选，不跟「当前对话在哪」**：设置页「项目级」旁边有一个工作区
  下拉（`McpSettings` 的 `target`），「添加/编辑」弹窗里也有一个（同一个状态），
  默认取活动对话所属的工作区，用户改过就不再被上层 `cwd` 覆盖；那个工作区被移除时回落
  默认值。多工作区下「把这条服务加到另一个目录的 `.mcp.json`」是常态，靠活动对话隐式
  决定目标只会让人反复切对话。**编辑已有条目时工作区下拉锁定**（换目录等于搬走一条现成
  配置，界面没有这个语义，要换就删了重加）。后端没变：`GET/POST/DELETE /api/mcp`
  仍然按传入的 `cwd` 工作，网关照旧过 `authorizedCwd`。
- **停用 = 把整条配置摘到本应用自己的暂存文件**（`CCWEB_DATA_DIR/mcp-disabled.json`），
  启用再原样写回。不用 claude 的 `disabledMcpjsonServers`：那个只对项目级生效，用户级
  没有官方开关，两种作用域要同一套语义。代价是停用期间外部工具看不到这条配置。
- **暂存条目必须记归属工作区**（`stashEntry.Cwd`，用户级为空；匹配按 `scope+cwd+name`）：
  只记 `scope+name` 时，A 里停用的服务会出现在 B 的列表里，在 B 点「启用」就把 A 的命令
  写进了 `B/.mcp.json`，A 那条再也回不来；两个工作区各停用一份同名服务时还会互相覆盖。
  旧版本写的条目没有 `cwd`，读的时候按「处处匹配」处理（否则升级后凭空消失），
  下一次编辑/启用把它绑到一个具体工作区。
- **探测只认已保存的服务名**（scope+name），绝不接受请求里带命令进来——那等于给接口
  开了「免审批执行任意命令」。stdio 走一次 `initialize` JSON-RPC；http POST 一帧
  initialize；sse 只看握手。探测是面板自己的出站请求，必须接 `netproxy`（`SetProxySource`）。
- **探测失败要说真原因**：stdio 服务在 `initialize` 之前就退出时（命令不存在、缺依赖），
  原因只在 stderr 里——不要把它糊成「JSON 解析失败」；http 回 200 但不是 JSON-RPC
  （地址填成了普通网页）也必须算失败，否则用户以为配好了，直到会话里工具全不可用。
- **「读整份配置 → 改 → 写回」必须串行**（`Manager.mu`）：两个标签页同时增删会互相覆盖，
  表现为「删了一条，另一条还在」。
- **改完不会热加载**：MCP server 在会话启动时连接，界面与文档都要说「重开会话才生效」。
- **内置服务只留探测与启停**（自动化任务的 `ccweb-schedule`）：`EnsureScheduleMCP` 每次启动
  都会把它写回 `.claude.json`，所以「编辑 / 删除」必然是假的——改完下次启动被覆盖、删掉下次
  启动又原样长回来，中间那段时间只是让模型白丢那三个工具。`GET /api/mcp` 给它打 `builtin`
  标记（网关算，`internal/mcp` 不认识「哪些名字是内置的」），前端据此不给编辑/删除按钮，
  `POST /api/mcp` 与 `DELETE /api/mcp` 也都回 409。想临时关掉用「停用」（写进暂存文件，
  重启后保持）。内置搜索那条**不能**这么处理：它的「解除」本来就是删配置
  （`search_api.go` 的 Detach）。
- 服务名会成为工具前缀 `mcp__<名字>__<工具>`，所以名字只允许 `[A-Za-z0-9._-]`；工具卡片
  仍然靠 `GenericCard` 兜底渲染，不要为某个 server 写专用卡片。

### 4.12 内置搜索（`internal/search` + `ccweb mcp-web`）

- **走 DeepSeek 的 Search / Fetch API，一次 HTTP，不花模型回合**：`POST {base}/search`
  `{query,count,need_content:false}` → `results[]`（title/url/snippet/summary/date）；
  `POST {base}/fetch {url}` → 页面 Markdown。base 默认 `https://api.deepseek.com/v1/tools`，
  可填自建网关的完整前缀（含 `/v1/tools`，不含 `/search`）。
- **密钥与对话密钥分开**（`search_api_key`）：搜索按次计费，不能默认复用对话密钥。
  与提供商密钥同样的语义：空串=沿用旧值，清空要 `clear_search_key`。
- **注册形态是用户级 MCP 服务**：`mcpServers["ccweb-web"] = {command: <本二进制绝对路径>,
  args: ["mcp-web"], env: {CCWEB_DATA_DIR, CCWEB_SETTINGS_FILE}}`。不要换成
  Claude Code plugin：那要走 marketplace 与 `claude plugin`，本项目没有这条链。
- **`ccweb mcp-web` 的 stdout 是协议通道**（换行分隔的 JSON-RPC 2.0）：任何日志只能写
  stderr，往 stdout 打一行字就会让 claude 侧解析失败。
- **工具错误作为工具结果返回**（`isError: true` + 可读原因），不要发 JSON-RPC error：
  模型看不见 JSON-RPC 错误，只能干等；而 401 / 「未启用」这类信息它自己就能改。
- **每次工具调用现读 settings.json**：界面上改基地址/密钥不用重开会话（子命令进程还在）。
  但**启用 / 停用要重开会话**——MCP server 是会话启动时连接的。
- 搜索输出必须限长（结果 6k 字符 / 抓取 40k 字符，按 rune 截断）：这是直接进主对话
  上下文的内容，塞满就毁了会话。
- 内置搜索的 HTTP 请求同样要接 `netproxy`（`search.SetProxySource`），否则「配了代理但
  搜索不通」。**`ccweb mcp-web` 这个子命令要自己接**：它是独立进程，主进程里那套
  `SetProxySource` 不会继承过来（`http.ProxyFromEnvironment` 只读启动时的环境变量）。
- **定位 `settings.json` 复用 `config.Load`**，不要手拼路径、更不要用相对路径兜底：
  子进程的 cwd 是用户的工作区，`data/settings.json` 会去读工作区里那份文件。
- **MCP 工具默认是"延迟加载"的（2.1.325 起）**：默认开着 tool search，MCP 工具**不进**
  请求的 `tools` 数组，只在一条 system-reminder 里**一行一个裸名字**列出来（内置
  `WebSearch`/`WebFetch` 也在同一份名单里，实测 12 个工具 + `ToolSearch` +
  `DeferredToolPlaceholder`）。模型看到的不是「这是个搜索工具」，而是字符串
  `mcp__ccweb-web__web_search`——所以「让模型知道能用搜索」过去只能靠用户 CLAUDE.md 硬写。
  修法：注册时写 **`alwaysLoad: true`**（claude 配置字段，等价 API 的 `defer_loading:false`，
  实测工具带上描述直接进 `tools`，其余内置照旧延迟）。工具**描述**因此要写触发条件，
  不能只写「这是什么」；这是模型唯一的判断依据。
- **会话层的两条工具规则由装配层注入，不改用户的 settings.json**：`--disallowedTools
  WebSearch,WebFetch`（内置那两个在自建中转下走服务端工具通常调不通，却会和 MCP 那条抢
  选择；实测连延迟名单里都会一并消失）+ `--allowedTools mcp__ccweb-web__web_search,…`
  （MCP 工具默认要过 `can_use_tool`，每搜一次弹一次审批之后模型就学会不用它了；代价是
  它会自己花搜索费）。注入口是 `manager.SetToolRules`，规则本身算在
  `gateway.SessionToolRules` 里，**条件必须是「搜索已启用」且「这条 MCP 真的在配置里」**
  ——否则等于把内置搜索挡掉却换不上任何东西，比原来更糟。
  **「在配置里」不等于「出现在 `mcp.Manager.List` 里」**：那个列表把「停用暂存」的条目
  也带出来了（界面要能看到并重新启用），停用的服务已经摘出 claude 的配置、会话根本连不上。
  只按名字匹配的话，用户在 MCP 页停用内置搜索之后就变成「搜索没了、内置 WebSearch/WebFetch
  也被挡了」——一条联网工具都不剩。判定要看 `Server.Disabled`（项目级同名条目也不算：
  `.mcp.json` 里可以有一个命令完全不同的 `ccweb-web`）。
- **`always_load` 只写 true、不写 false**（false 是默认语义）。老版本注册的条目没有这个键，
  现在由 `EnsureSearchMCP` 的逐字段比对在启动/保存时顺手补上——**不要再让用户点一颗
  「重新注册」**：那是把一次性的迁移成本永久留在界面上。`GET /api/search` 因此不再回
  `always_load`（只回 `attached` / `disabled` 供摘要显示「已注册 / 已停用 / 未注册」：
  用户在 MCP 页点过「停用」之后，这条服务被摘进暂存，`attached` 必须是 false——
  `mcp.Manager.List` 会把暂存条目一起列出来，按「列表里有这一条」判会显示成已注册，
  用户就再也查不到「搜索为什么没了」）。
- **这条服务由本应用维护，界面只有开关**：`ccweb-web` 与 `ccweb-schedule`、`ccweb-browser`
  同在 `builtinUserMcpServers` 里——`EnsureSearchMCP` 在启动时与每次
  `POST /api/search/config` 之后各同步一次（启用且有密钥就写配置，否则删掉），
  所以 MCP 页面只给「探测 / 停用」，编辑与删除回 409。
  **不要再加回 `/api/search/attach|detach` 或面板上的「注册到 Claude / 移除」**：
  同一份用户级配置有两个入口时，MCP 页删掉之后 `search_enabled` 还是 true、会话规则
  还放行那两个工具，可服务已经不存在——表现是「搜索莫名其妙不能用」，而且没有任何
  界面提示这两步是同一件事。
- **MCP 页顶部四块内置能力各有分工，不要合并**：内置搜索（折叠块：配置 + 启用，启用即注册）、
  内置浏览器（折叠块：运行时安装与状态）、**官方连接器**（折叠块，`data-mcp-card="connectors"`，
  见 4.12.2）、自动化任务（折叠块，`data-mcp-card="schedule"`）。
  四块**折叠形态必须一致**（都是默认收起的一行标题 + 摘要，点开才看内容）——同一排里
  混一块常驻展开或另一种卡壳，看起来就像贴错了位置。自动化任务那块只有说明：任务在侧栏
  「自动化任务」页里建、在用户级列表里停用，所以它**没有 actions、没有表单**。
  自动化任务那条服务在下面的用户级列表里照旧出现（探测 / 停用仍可用），卡片只负责解释它。
- **设置页里这块默认折叠成一行**（`SearchSettings` 用 `common/Collapsible`，`tone="muted"`）：
  它压在 MCP 页最上面、配好之后基本不再动，展开态会把下面的服务列表推出屏幕（手机上
  尤其明显）。折叠式的约定：① 摘要在收起时就说明「注册没注册」（状态没读到时留空，
  不要把「不知道」写成「未注册」）；② 启停按钮放在标题行右侧（`Collapsible` 的 `actions`，
  在折叠按钮**之外**——嵌进去就是按钮套按钮），这样收起时也能直接开关；
  ③ 启停状态不在摘要里重复一遍，按钮文案已经说了。

### 4.12.1 MCP 页的页头动作（`McpSettings` 自己渲染 `PageShell`）

- **「添加」在页头右侧，不在正文顶部**：这一页正文有好几块（内置搜索 / 内置浏览器 /
  自动化任务 / 用户级 / 项目级），
  随时会长过一屏；动作钉在正文顶部就是「滚下去之后要一路翻回来才能加一条」。
  与模型页的保存同一个位置、同一个理由（`PageShell` 的 `actions`），
  `FeaturePage` 因此**不再给 MCP 页套外壳**（套两层会出现两个标题、两倍内边距），
  它的 `view === "mcp"` 分支和 `models` 一样直接渲染页面自己。
  新增这类「页头有整体动作」的页时照此办理：页面自己渲染 `PageShell`，
  `FeaturePage` 只留一条直通分支。
- 正文里**不再写「MCP 服务」标题**：页头已经给了一份（与模型页同一条规矩）。
  说明文字留着，它是「MCP 是什么」的入门一句话，不要跟着标题一起删。

### 4.12.2 远程 MCP 的 OAuth 授权（`mcp_authenticate` + 官方连接器）

- **OAuth 由 claude 做，我们只转发**：`mcp_authenticate` / `mcp_oauth_callback_url` /
  `mcp_clear_auth` / `mcp_reconnect` / `mcp_status` 五个控制请求（2.1.333 实测）。
  动态客户端注册、PKCE、资源指示器（RFC 8707）、授权服务器元数据发现全在 CLI 里，
  凭据落在 `$HOME/.claude/.credentials.json` 的 `mcpOAuth` 下。**不要自己实现**：
  四个 RFC 的实现细节会随各家授权服务器行为漂移，而 ccweb 不该维护第二套。
  我们不读也不写那个凭据文件。
- **回调必须走我们自己的 SPA**（`redirectUri` + `redirectUriOnly:true`）：不给
  `redirectUri` 时 CLI 会自己监 `http://localhost:<port>/callback`——NAS 上
  `localhost` 指的是 NAS 本身，用户浏览器在另一台机器，一条回调都收不到。
  给了之后 CLI 原样把它放进 authorize URL，`redirectScheme` 回 `"custom"`。
- **各家对 redirect_uri 的限制不一样（实测 2026-12）**，这直接决定了哪些能接：
  - Notion / Linear / 钉钉：接受任意 https（`https://nas.example.com/app/…` → 201）；
  - 飞书 / 腾讯文档：**只认 localhost 或自家域名**（`https://localhost/callback`
    可以、任意端口可以，但**路径必须恰好是 `/callback`**，`http://192.168.x.x` 不行）。
    NAS 部署下 OAuth 走不通，所以飞书改走 `X-Lark-MCP-TAT` 请求头、腾讯文档**不收录**。
- **回调页不挂应用壳层**（`main.tsx` 按 `isMcpCallbackPath` 分流到 `McpCallbackPage`）：
  授权常在**另一台设备**上完成（手机扫码），那边的浏览器没有我们的登录态，
  令牌门会把一次成功的授权拦成「请输入访问密码」。
- **回调页凭 state 找回会话**（`gateway/mcp_pending.go`）：它只知道回调地址，不知道
  是哪个请求发起的。发起时把 CLI 回包里的 `state` 记进一张内存表（15 分钟 TTL），
  回调按 state 反查会话 id。**不要让前端传 id**：跨设备时前端根本没有那个值；
  也不要自己造随机串——state 是 CLI 生成的，拿它当键才不会与 CLI 自己的校验脱节
  （传错 state 时 CLI 回 `belongs to a different sign-in attempt`，那一轮授权还在等）。
- **`/api/mcp/auth/callback` 是全项目唯一不挂 `s.authed` 的 MCP 路由**：授权常在手机上
  完成，那边的浏览器没有我们的登录令牌，挂上就是把一次成功的授权拦成 401。安全性由
  state 承担（CLI 生成、一次性、只在本进程内存里活 15 分钟）。**其余 MCP 路由一条都
  不能少鉴权**，`TestMcpRoutesExceptCallbackRequireAuth` 钉住这一点。
  **登出仍然要求活会话**（它也是控制请求，而这里是用户主动点的，回 409 他能立刻照做）：
  界面上按钮在没有活跃对话时是**禁用**状态，不是点了没反应。
- **授权成功之后必须 `mcp_reconnect`**：`mcp_status` 是连接时算出来的，拿到新 token
  不会自动重连（实测授权后状态仍是 `needs-auth`，reconnect 之后才 `connected` 并列出
  工具）。重连失败要降级成一句 note——token 已经存下了，不该把整次授权报成失败。
- **回调页只提交一次**（`submitted` ref）：授权码是一次性的，dev 下的 StrictMode 会把
  effect 跑两遍，第二次必然 `invalid_grant` 并覆盖掉第一次的成功结果——页面显示
  「授权没有完成」，而其实已经成功了。
- **授权页在新窗口里打开，用户常常直接关掉它**：那时本窗口从来没失去过焦点，
  `focus` / `visibilitychange` 都不触发，状态会永远停在「需要授权」。所以点过「连接」
  之后**加一个 20 秒的短时轮询（最多 2 分钟）**，只在 `authPending` 期间跑，不是常驻
  ——12 个钉钉连接器各挂一个常驻 setInterval 是 NAS 上的噪音。
- **控制请求只能发给活着的会话**：它走那个 claude 子进程的 stdin。没有活跃对话时
  `/api/mcp/auth` 回 409，界面据此提示「先打开一条对话」。**不做「临时起一个会话」**：
  那会多占一个常驻槽位，还会在侧栏凭空多一条对话。
- **但回调路径要把被回收的会话拉起来**（`mcpSessionForAuth`）：授权页开着的时候那条
  会话可能已经被空闲回收（默认 10 分钟，而 `mcpAuthTTL` 是 15 分钟）——用户在手机上
  慢慢扫码，回来时进程早没了。这时回 409 是错的：他刚点的「同意」是有效的，只是换
  token 那一步没了收件人。所以回调走 `--resume 同一个 id`（cwd 从 `conversations.json`
  取，`Manager.List()` 回收后已经没有这条了），**不能 StartFresh**（那会把有转录的
  对话当新空壳，丢掉上下文）。理由的不对称：发起授权是用户主动点的，他能立刻重来；
  回调落在另一台设备上，他没机会重来。
- **凭据不只是请求头，URL 的 query 里也有**（`gateway.mcp_api.go` 的 `maskMcpHeaders`
  与 `maskURLSecrets`）：腾讯会议的 token、飞书的 TAT 在 `headers` 里，而**企业微信的
  apikey 在 URL 的 query 里**（官方给的配置就是整条 URL）。两处都要掩，只掩一处等于
  换个位置泄漏。query 按**参数名白名单**（`urlSecretKeys`）掩，不按「看起来像密码」猜——
  `?transport=sse`、`?mcpId=1050` 被掩掉的话用户认不出这是哪个服务。
  掩码是**双向**约定——列表回掩码，保存时值仍等于掩码就沿用旧值、空值表示删掉这一项；
  **列表、保存回包两条路径都要掩**（回包带着刚写下去的真值）。
  **掩码本身必须是 URL 安全的纯字母**（`redacted`）：它也会进 query，而那一段会被
  编码——圆点变 `%E2%80%A2…`、星号变 `%2A%2A…`，用户看到的是一串转义而不是「这里有
  个被藏起来的值」。
  **query 的改写必须逐段做**（`rawQueryReplace`），不能用 `url.Values` 读改写：
  `Encode()` 会重排参数顺序、还会把 `%20` 改写成 `+`（实测 `?apikey=k&z=%20a` →
  `?apikey=redacted&z=+a`）。而这条 URL 会被前端原样回填进编辑框、下一次保存再原样
  写回配置——用户只是看了一眼列表，他自己填的那段 query 就被改写了。回归用例见
  `TestURLSecretRewriteKeepsOtherParamsByteExact`。
  与 settings「密钥只回是否设置」同一条规矩。
- **官方连接器不是新概念，是内置能力那一排的第四块**（`ConnectorSettings`）：
  与内置搜索 / 内置浏览器 / 自动化任务同样的折叠形态（默认收起、一行标题 + 摘要），
  压在「用户级」列表上面。**不要给它单独开一个区块或一页**——那几个入口已经在那里了。
- **连接器的工具要预先放行**（`gateway.ConnectorToolRules`）：腾讯会议一条就有 36 个
  工具，逐个弹审批的话两三个回合之后模型就学会不碰它们了。放行用的是
  `mcp__<服务>__*` 通配（server 级匹配）而不是逐个列工具名——工具集会随厂商版本增删。
  **只放行目录里登记过的名字**（`gateway/connectors.go` 的 `OfficialConnectorNames`，
  是 `frontend/src/lib/mcpConnectors.ts` 的镜像，**两边都要改**）：用户手填的服务地址是
  他自己写的，我们不知道它会做什么，仍然逐次审批。
- **目录只收实测过、且 NAS 上真能用的**。摆一个点了必然失败的条目比没有这个条目更糟——
  腾讯文档就是这么被排除的（界面上**不要写这段话**：「没收录 XX」是内部决策，用户读到的
  只是「为什么这里少一个」，而他本来也不知道该有）。同样地，飞书的
  `X-Lark-MCP-Allowed-Tools` **必填**：不给这个头 `tools/list` 返回空，一个工具都发现不了
  （官方文档：「如果未提供此头，AI 将无法发现和调用任何工具」）。
- **钉钉是「一个厂商 N 个独立服务」，不能合成一条**：`mcp-gw.dingtalk.com/oauth/server/<name>`
  下每个服务各是一个 MCP（日历 / 文档 / 待办 / 通讯录 / AI 表格 / 表格 / 群聊 / 视频会议 /
  OA 审批 / 邮箱 / 钉盘 / 日志，共 12 个，全部 `ENABLED`）。实测每个都：
  ① 能 `mcp_authenticate` 拿到 authorize URL；② 授权**互相独立**（各一个 client_id、
  `resource` 参数指向自己那一条），所以装了日历不会顺带把文档也授权掉。
  名字取自公开的 `https://mcp.dingtalk.com/mcp/market/list` 与 `…/market/detail?mcpId=` 的
  `oauthMcpURL` 字段——**地址写死在目录里，不要在运行时去拉那个列表**（那等于给「点一下
  就把某个地址写进 claude 配置」开一个远程可改的入口）。
  界面上它们归在「钉钉」分组标题下（`connectorGroups`），否则 12 条平铺会把
  Notion / Linear 挤到看不见。
- **`parsePairs` 的键名规则分两套**（`frontend/src/lib/mcpForm.ts`）：环境变量是
  `[A-Za-z_][A-Za-z0-9_]*`，请求头是 RFC 7230 的 token 字符集。曾经两处共用环境变量
  那条，于是 `X-Tencent-Meeting-Token`、`X-Lark-MCP-TAT` 这些真实存在的头名被判成
  非法——那两家的凭据在界面上根本填不进去，只能手改 `.claude.json`。后端一直没这个
  限制（`envKeyRE` 只校验 env）。

### 4.13 插件管理（`internal/plugin`）

- **claude 是唯一真源**：插件状态分散在 `$CCWEB_CLAUDE_HOME/.claude/settings.json`
  （`enabledPlugins` / `extraKnownMarketplaces`）、`.claude/plugins/installed_plugins.json`
  （现在 `version: 2`）、`known_marketplaces.json` 与 `plugins/cache/<市场>/<插件>/<版本>`，
  格式随 claude 版本漂移。**不要像 MCP 那样手写这些文件**——`claude plugin` 自带非交互接口
  （`--json` 输出结构化结果、`-y` 跳过确认），无 TTY 可用，实测全部动作都能拿到结论。
- **每个变更动作都会读改写同一批配置**：网关用**单槽任务**（`pluginJob`）串行化，并发请求回 409。
  克隆/刷新在 CLI 内部有 120s 上限，同步接口会被浏览器与前置网关掐断，所以接口立即返回
  「已接受」，前端轮询 `GET /api/plugins` 的 `job.phase`。
- **`plugin list --available` 不挂在「打开设置页」的同步路径上**：首次可能联网抓目录（十几秒）。
- **代理要显式注入**：`plugin.SetProxySource` 接设置里的代理。实测无代理时
  `marketplace add https://github.com/…` 报 `GnuTLS recv error (-110)` 并白等 90 秒；
  接上后同一仓库 6.7 秒完成 sparse clone。子进程是独立进程，不继承主进程那套设置。
- **裸 `owner/repo` 会被 CLI 当 SSH**（`git@github.com:…`），而 claude 的 HOME 里通常没有
  `known_hosts`，必然 `Host key verification failed`。`NormalizeSource` 统一补成 https，
  并拒收 `git@` / `ssh://` 形式。
- **市场名 ≠ marketplace 来源**：CLI 的 `--marketplace` 只接受 owner/repo|URL|路径。界面点
  「安装」拿到的是 `名字@市场`，后端必须还原成完整 id 且不传 `--marketplace`（照抄会 400）。
- **插件就是可执行代码**：`plugin.json` 里能声明 `hooks`（会话事件里跑命令）与 `mcpServers`
  （起进程），而 `install -y` **不会**为这类插件弹确认（只有 command-source 才有
  `shownCommand` + `--accept-command`）。所以界面必须展示组件清单：`plugin details` 给
  已安装插件的清单与 token 成本，未安装的只能读清单文件（`Manager.Inspect`，并拒绝
  `source` 把路径带出 marketplace 目录）。不要把 `-y` 包装成「永不再问」。
- **project 作用域靠 cwd**：写在 `<工作区>/.claude/settings.json`，所以必须先过
  `authorizedCwd`，并用 `Manager.WithDir(cwd)` 在那一层跑命令；user/local 不需要工作区。
- **生效时机与会话一致**：插件在会话启动时加载，「装/停用/更新之后要重开会话」，与 MCP 同一条规矩。
- **可安装目录必须"缓存优先 + 服务端分页"**：官方市场实测 **3743 条 / 全量 JSON 1.27 MB**，
  每次打开设置页都拉一遍既慢又白占内存。现在的分层是：
  ① CLI 自己会把目录缓存到 `$HOME/.claude/plugins/plugin-catalog-cache.json`，之后
  `plugin list --available` **离线 1.2s** 就能出结果（只有首次抓目录要联网、约 13s）；
  ② 面板把读到的目录落盘到 `CCWEB_DATA_DIR/plugins-available.json`（带 claude HOME，原子写），
  进程启动/重进设置页先读它；没有缓存时 `GET /api/plugins` **只自动补一次**（每进程一次，
  失败留给用户点「刷新」）。**刷新失败只更新 `note`、必须保留上一次的目录**：离线是常态，
  清空的话界面上 3743 条会凭空变成 0，而 `pluginAvailLoaded` 已是 true、不会再读回落盘缓存，
  只能重启进程恢复。前端靠 `available_note` 说清「为什么这里是空的」；
  ③ HTTP 只回一页：`GET /api/plugins` 给 `available_total`，明细走
  `GET /api/plugins/available?q=&market=&hide_installed=&offset=&limit=`（默认 20、上限 100），
  过滤与翻页都在服务端内存里做。实测：主接口 284 字节 / 一页 6.4 KB。
- **版本耦合**：`plugin` 子命令与状态文件版本都跟 claude 版本走。`Support()` 跑一次
  `plugin list --json` 并按二进制路径缓存：**CLI 给得出 JSON 就算支持**（报错也属支持，
  把原因显示出来），连 JSON 都给不出（unknown command）才整页置灰——否则用户永远看不到真实错误。

### 4.14 插话 / 待发送队列（`lib/queue.ts` + `store.queued`）

- **协议事实**：回合进行中往 stdin 再写一条 user 帧是被接受的，不会报错、不会丢，pipe 也不关。
  落点由帧上的两个字段决定（Agent SDK 的 `SDKUserMessage`）：
  `priority` = 缺省/`next`（本轮工具调用结束后就读）、`later`（等本轮结束当新的一轮）、
  `now`（立刻）；`origin: {kind:"human"}` 声明「这条是用户亲手打的」。
  **`priority=now` + `origin=human`（CLI ≥ 2.1.286）才是真正的插话**：能后台化的工具
  （shell 命令、子代理、MCP 调用，2.1.287 起还有 WebFetch/WebSearch）被挪到后台，消息
  **并入当前回合**；挪不动或模型正在写正文时，CLI 改为中断本轮。本轮已收尾时 CLI 先发
  `result`、再发 `system/init`，把消息当新的一轮跑。
- **只写裸 user 帧而不带 `priority`/`origin`，表现就等同于排队**：CLI 按默认的 next 处理，
  要等本轮工具收尾才轮得到。曾经被报「工具操作中插话没生效」就是这个原因——
  `PromptInterject` 现在固定写 `priority=now` + `origin=human`，普通 prompt（含排队投递）
  只带 `origin=human`。改这条链路时先看 `protocol.PromptOptions` 的注释。
- **`--replay-user-messages` 是插话回放的唯一依据**：开启后 CLI 把我们写进 stdin 的
  消息原样回显一遍，帧上带 `isReplay: true` 与**我们给的 `uuid`**——它会原样写进转录，
  回显帧与转录那条 user 行的 uuid 是同一个值（实测 2.1.330）。所以
  `protocol.PromptOptions.ClientUUID` 由**宿主**生成（`session.newUUIDv4`），写入前登记
  进 `interjectUUIDs`，回显时 `takeInterjectUUID` 认领 → `KindInterjection` →
  `history.AppendInterjection` 落到 `<session>/interjections.jsonl`。
  **回显帧不再转给前端**：那是我们自己刚写出去的东西，前端已经 `appendUser` 过一条气泡。
- **转录里没有插话标记，而且不存在可推断的信息**：`priority` 只活在我们写进 stdin 的帧上，
  落盘的 jsonl 里没有。曾经按「一轮 = 提问 → 终止性 `stop_reason`，中间出现的提问就是
  插话」来认，在本机 162 份真实转录上 **14 条判定全是误判、真插话 0 条**；用真
  `priority=now` 会话做对照，插话行与排队投递行的字段集合完全相同（18/18），两者都带
  `queue-operation enqueue/dequeue`、都是全新的 `turnPosition`、都是 `origin:{kind:human}`。
  **不要再写任何形状启发式**：误判会把两轮折成一整轮（耗时相加、实测一段变 43 分钟），
  而「仅最终回答」按合并后的轮切，会藏掉上一轮真正的结论。
  老的会话没有那份记账文件 → 名单为空 → 插话算新一轮（少认一次只是观感退化成两段）。
  详见 `frontend/AGENTS.md`。
- **交互**：回合进行中按 Enter = 入队（草稿清空，消息进输入框上方的「待发送」面板）；点正文
  **就地展开编辑框**（Enter 保存、Shift+Enter 换行、Esc 取消，位置不变；正文与附件都清空等于删掉
  这条，附件在编辑态里可逐个移除）；右侧垃圾桶一键删（编辑态里也有「删除」，不必先保存空文本）；
  右侧箭头立即发。Ctrl/⌘+Enter = 立刻插话（直接写 stdin）；空闲时 Enter 仍然是直接发送。队列里还
  压着消息时，新消息一律排队尾：否则会插到先提交的那条之前。
- **进行中且有草稿时，右下角主按钮从「中断」换成「发送（排队）」**（`hasDraft`）：手机键盘的回车
  是换行，没有这个按钮就等于没法插话；中断退成旁边的 28px 深色小圆钮（`.send-button.is-compact`），
  打着字也照样能停。草稿清空后按钮自动换回单一的中断。
- **正在编辑的那条要按住自动发送**（`store.setEditingQueued` + `editingQueuedId`）：这一轮结束时
  如果队首正在被编辑，跳过这次自动发送并记进 `flushPending`，编辑结束（保存或取消）再补发。
  少了这一步，用户改到一半就会被发出去——发的是**旧文本**，改动一起丢。
- **投递规则**：一次只发队首（并发会打乱上下文顺序）。**只有「本轮正常结束的 `result`」触发
  自动发送**（`lib/queue.shouldFlushAfter`：`is_error` 或 subtype 带 interrupt/abort/cancel 时不发）。
  被中断 / 出错时队列留着，面板上的箭头按钮可以手动逐条发。**不要用 `session.state ready` 或
  切对话去触发**：状态事件在 `result` 之前到达，分不清是正常结束还是中断，会把用户按 Esc 时
  暂停的队列偷偷放出去。
- **队列跟着对话走**：`queued[sid]`，`activeId` 不是它时不发（切回来再看）。上限 8 条、只在内存里
  （刷新页面会丢）。删对话时 `purgeSession` 一并清掉。**输入框正文相反**：按对话存 localStorage
  （`lib/drafts.ts`，只存正文；附件与队列不落盘），重进前端还在——会话建好时把「新对话页」
  按工作区存的那份迁到新 id 下，删对话时一并清掉。
  **正文以外的输入框状态不跟着草稿走，切换时必须清掉**：`draftKey` 一变，
  `Composer` 除了重读正文还要 `setFiles([])` / `setFileError(null)` / `setPreviewId(null)`。
  草稿只存正文，在 A 里粘贴的一张截图如果留着，就会跟着切到 B，点发送发到一个完全不相干
  的对话里（用户报的「粘贴的图片草稿在切换任意对话时都在输入框」）。
- **后端要认「result 之后的 init」**：那条 init 意味着 CLI 自己在跑新一轮，`session` 里
  `protocol.IsTurnInit` + `resultAt`（`TurnHandoffWindow`）把它标回 busy。不认的话界面会在整轮里
  显示空闲（发送按钮而不是中断按钮），待发送队列也会被提前放出去。
- **`task_notification` 一到就要标回 busy，不能等后面那条 init**：后台任务（子代理 /
  后台命令 / MCP 调用）跑完会开一轮新的，帧序是
  `task_notification → background_tasks_changed → 新 init → 唤醒轮的正文 → result`
  （实测 2.1.330）。**上一轮那条 result 早把状态标成 ready 了**，而 init 晚好几帧才到；
  中间这段空档 `running=false`，前端的 `turnSpans` 就把**唤醒轮已经吐出来的正文**当成
  收尾——思考与工具被折进「已完成」那一行，等 init 到了又铺开。用户看到的就是
  「子代理回报唤醒之后，主任务的思考过程又被收起了」（截图复现过）。
  所以 `session` 在 `protocol.IsTaskNotificationOf(raw, "completed","failed","stopped","killed")`
  且当前是 `StateReady` 时立刻 `setState(StateBusy)`。
  **只认真正结束的状态**：`task_progress` / `task_updated` 是进行中的事件，把它们当成
  新一轮开始，等待子代理的那一整段都会被算成「正在跑」，收起行永远不出现
  （`TestTaskProgressDoesNotMarkBusy` 钉住这一条）。
  这和上一条是同一个 bug 的两半：**状态必须在「新一轮实际开始」的那一刻就翻**，
  晚一帧前端就会把中间那段真空期误判成收尾。

### 4.15 端口访问、密码摘要与登录会话

- **同一个 mux、两个根 handler**：`Handler()`（unix，`CCWEB_BASEURL` 前缀）与
  `TCPHandler()`（TCP，根路径）。通道与有效 baseurl 都放进 request context
  （`channelOf(r)` / `s.baseOf(r)`），SPA 注入 `<base>`、`/api/info` 的 `base_url` /
  `auth_required` / `auth_mode` / `channel` 全部按请求回答——**不要**改回读全局 `Cfg.BaseURL`
  或全局 `Guard.Required()`：同一个进程里 TCP 要登录、unix 免密，全局答案必然是错的。
- **端口访问默认关闭**：`settings.tcp_enabled` 默认 false，只有开启后 `ListenAndServe`
  才 bind TCP；开启必须已有密码，否则 `Apply`/`PUT /api/settings` 都直接 400。
- **密码只存摘要**：`authz.HashPassword` 产出
  `pbkdf2-sha256$<iter>$<salt>$<key>`（随机盐）；`settings.json` 只有 `tcp_password_hash`，
  `Public` 只回 `tcp_password_set`。密码不能当 Bearer 用：唯一接受明文的是
  `POST /api/auth/login`，它校验摘要后发随机会话令牌（`Guard.NewSession`）。
  浏览器 localStorage 里存的是令牌，不是密码。
- **会话表落盘、重启不掉登录**：`Guard.SetSessionStore(CCWEB_DATA_DIR/access_sessions.json)`
  （网关 `New` 里接，0600、tmp+rename；文件里只存令牌的 SHA-256，不存原文）。
  以前会话只在进程内存里，**重启/升级应用就把所有设备踢下线**——那是踩过的坑：
  NAS 上更新一次版本，每台设备都要重输一次访问密码。
  有效期的唯一边界是「签发时刻 + **当前**有效期」，所以「设置 → 访问」改完对已经登录的
  设备也立刻生效（不是只对新登录生效）。
- **登录有效期是设置项**：`settings.login_ttl_hours`，**12–72、步进 12、默认 24**（小时），
  `Guard.SetTTLSource(settings.Store.LoginTTL)` 现读；范围与步进的前端镜像在
  `lib/access.ts`（`clampLoginTTL`）。0（老配置）与越界值都在 `Open` 时回落默认——
  0 会让令牌一签发就过期，那是最难排查的静默故障。老版本硬编码的 7 天因此被收窄成 24 小时。
  `CCWEB_AUTH_TOKEN` 仍然可以直接当 Bearer；`/api/auth/login` 也会原样接受它并回同一个值，
  否则启用令牌的旧部署会卡在鉴权页（令牌本身只能当 Bearer，没法存成密码）。
- **注销**：`POST /api/auth/logout` 只吊销请求里自带的会话令牌（无令牌/已失效也回 200，
  便于前端在任何情况下清本地凭据）。侧栏底部在 `info.auth_required` 时显示「退出登录」，
  点击后清 localStorage 并整页重载回鉴权页。环境变量令牌不是会话，注销不会让它失效
  （清掉本地值后仍可用同一令牌重新登录）。
- **改密码必须让旧会话失效，关端口不必**：会话里记录签发时的摘要指纹（就是密码摘要），
  摘要一变旧令牌立刻失效（重启时读盘也会把指纹对不上的丢掉）——这是「密码泄漏后改密码
  能踢人」的唯一依据，别为了省事去掉。**关闭端口访问则不再清会话**：listener 已经
  detach，一个请求都进不来，会话留着没有暴露面；清掉只会让「关一下再开」（换端口、
  排查问题）在每台设备上都要重新输一次密码。
  关闭时走 `StopTCPGracefully`：**立刻关闭 listener**（端口可立刻重开），500ms 后
  再 `http.Server.Close()` 断开已有连接（含 WebSocket）——先把本次响应发出去，
  否则正在用 TCP 的管理员只会看到「请求失败」。
  **不要用「延迟执行一次 `CloseTCP`」**：那会把 500ms 内重新开启的新 listener 一起关掉。
- **`CloseTCP` 要连活动连接一起断**：换端口只关旧 listener（页面不被踢），但关闭端口访问
  是安全动作，必须 `http.Server.Close()` 掉当前与所有 retired server（含 WebSocket）。
  只关 listener 的话，已经打开的页面会继续可用，直到自己断开。
- **登录失败要限流**（`authz.LoginLimiter`）：同一来源累计失败 5 次就锁 1 分钟，
  期间**连密码都不校验**（不消耗 PBKDF2），登录成功立即清零，15 分钟窗口过后重新计数。
  为什么必须有：每次尝试都要跑 21 万轮 PBKDF2（几十毫秒 CPU），而端口访问对局域网开放
  ——没有限流时，拿到端口的人可以用几十个并发请求把 NAS 的 CPU 打满，连密码都不用猜对。
  按**来源**而不是全局计数（全局会把所有人一起锁在门外）。来源只认 TCP 的 `RemoteAddr`，
  **不看 `X-Forwarded-For` 之类**：这条接口只在 TCP 通道上有意义，而那条路上客户端随手就能
  伪造那个头，认了等于限流形同虚设。「端口访问未开启 / 没设密码」不算猜密码，不计入失败。
  限流只在内存里（进程重启即清零）——它挡的是在线爆破，不是长期记账。
- **密码复杂度在 `authz.ValidatePassword`**：≥8 位、同时含字母与数字、不含控制字符；
  前端 `lib/password.ts` 是同一规则的镜像，只做即时反馈，后端仍然独立校验。
- **端口 = 设置项，不是环境变量**：默认 3141（`settings.DefaultTCPPort`），
  范围 **1025–65535**（`settings.MinTCPPort/MaxTCPPort`；1024 及以下是特权端口）。
  开启/换端口必须**先 bind 成功再落盘**（`PUT /api/settings` 先 `ListenTCP` 再 `Apply`，
  端口冲突/权限不足时回 400，设置不变、旧监听保留），否则配置里躺着一个起不来的端口，
  重启后照样坏。
- **TCP 起不来不能让进程退出**：否则用户进不了设置页改端口。`ListenAndServe` 只记日志，
  真实状态通过 `/api/info` 的 `tcp_listening` / `tcp_error` 给「设置 → 访问」。
  其它设置页的保存不碰监听（只有补丁带 `tcp_enabled`/`tcp_port` 时才动作），
  否则「上次端口没绑上」会把改模型之类的保存也连带报错。
- **前端凭据跟着通道走**：改密码后，若当前是 TCP 通道（`info.channel === "tcp"`），
  AccessSettings 会用新密码重新登录换令牌；unix 通道用的是环境变量令牌，
  绝不能拿访问密码覆盖它（unix 不认它，覆盖等于把自己锁在外面）。服务重启**不再**让
  会话失效（令牌落盘），鉴权页只在令牌真的过期/被吊销时出现。
- **想只绑本机用 `CCWEB_TCP_HOST=127.0.0.1`**（默认所有网卡）；TCP 是明文 HTTP，
  跨不可信网络要加 HTTPS 反代。

### 4.16 输入框 `@` 文件引用（`lib/mention.ts` + `GET /api/fs/complete`）

- **语法与 DSH 的 file-reference grammar 同一套**：`@` 只在行首或空白之后才触发
  （`user@example.com` 不弹菜单）；路径含空格写成 `@"my file.ts"`；目录引用以 `/` 结尾，
  引号**故意保持打开**（`@"my dir/`），这样 Tab 还能继续往下钻。规则全部在
  `frontend/src/lib/mention.ts`（纯函数、有单测），组件里不要再手写一套正则。
- **模式判定在后端**（`fsapi.Root.Complete`）：查询里出现过 `/` 就只列那一层
  （`src/co` → 列 `src/` 并按 `co` 过滤）；否则在工作区内做有界遍历（`completeMaxEntries`
  8000 条预算）按名字/路径模糊打分。两种模式都跳过 `node_modules`/`dist`/`build` 等目录
  （`completeSkipDirs`，与 DSH 同一份名单）和隐藏项（查询本身以 `.` 开头时才显示），
  **不跟随符号链接**、不离开工作区。目录不存在/越界时回空候选而不是错误——用户还在打字。
- **选中的值就是正文里的 `@相对路径`**：补全只索引路径，不读文件内容——内容仍留给模型
  用 Read 工具去读。别为了「省一次工具调用」把正文塞进上下文。
- **键盘必须先被菜单仲裁**（`useMention.handleKey`）：`Tab` = 进入目录（唯一的下钻手势，
  触屏点行尾的 `Tab` 提示），`Enter` = 引用，`↑↓` = 选候选，`Esc` = 关菜单。
  少一步就会变成「Tab 把焦点移走」「Enter 把半截 `@查询` 直接发出去」。候选还在路上
  （loading）时不许插入上一轮的行；`Esc` 关掉的 token 不能因为重渲染又弹回来。
- **`/` 指令补全与 `+ → 指令` 是同一份 `commands`，`/` 侧不许截断**：两个入口看到不同
  集合时，用户会以为某条指令不存在（曾经 `.slice(0, 8)`，日志里 `/deep-research`、
  `/design-sync` 这些只在 `+` 菜单里）。匹配与排序在 `lib/commands.matchCommands`
  （前缀命中优先于子串命中；空查询给全部），键盘仲裁在 `Composer.handleCommandKey`：
  `↑↓` 选、`Enter` 填入、`Esc` 只关这一次。语法判定是「**整条正文**就是 `/名字`」——
  敲出空格就不再是补全，那已经是在发指令了，菜单必须让位。
  高亮按**名字**记而不是下标（敲字会让列表变短，下标一挪就落到别的指令上），
  候选变多超过一屏时同样要 `scrollIntoView({block:"nearest"})` 跟随。
  列表**只许纵向滚**：`overflow-y-auto` 单独写时另一轴被 CSS 算成 `auto`，长参数提示
  一超宽就整块横着滚，必须显式 `overflow-x-hidden`；指令名 `shrink-0` 不截断，
  参数提示与说明 `min-w-0 truncate` 吃剩余宽度。
- **CLI 自己的内部命令不进菜单**（`lib/commands.userCommands`）：`initialize` 回包里的
  `commands` 会带上 CLI 标了 `isHidden: true` 的那些——2.1.329 实测有
  `__remote-workflow`（描述写着 "server-launched sessions only"）。它们只该由服务端
  下发的会话调用，用户在这边敲出来做的是另一件事。按 CLI 自己的分界 `__` 前缀过滤，
  不维护第二份名单（那份清单随版本漂移）。`/` 与 `+ → 指令` **两个入口都走它**。
- **`COMMAND_LABELS` 要跟得上 CLI 的命令集**：`/` 菜单列全量之后，没收录的命令会露出
  CLI 的英文长句（`Use this skill to configure the Claude Code harness via setti…`）。
  2.1.329 实测的完整命令名可以直接从二进制里捞：
  `strings claude | grep -oE '\{type:"(local|local-jsx|prompt)",name:"[a-z0-9-]+"'`，
  再与 `COMMAND_LABELS` 的 key 做差集。**仍然只补语义确定的**——不确定就留空回落原文
  （见 `COMMAND_LABELS` 上方那段注释）。
- **「从飞牛选择」只在飞牛宿主里出现**（与 `+` 菜单同一个宿主选择器 `pickUserFile`）：
  判定是 `lib/fnos.canPickFnos`（在宿主内 **且** 不是 TCP 直连端口通道，与页头
  「在飞牛打开工作区」同一条规则）——不在宿主里时这一行不摆，摆了也只会得到
  「当前不在飞牛宿主中」。图片/PDF 仍走 `/api/fs/host-file` 转附件，其余类型写成
  `@绝对路径` 并**顶掉**用户敲下的 `@查询`。这一行与查询无关，候选没回来时也能点。
  **它在第一行，但不抢默认高亮**：有工作区候选时高亮第一个候选（敲完 `@` 回车是引用
  第一个文件，不该把用户带进文件选择器），一条候选都没有时才轮到它；↑↓ 移到哪一行，
  `MentionMenu` 就把那一行 `scrollIntoView({block:"nearest"})` 带进视野——列表有
  `max-h-56`，不跟随滚动时键盘能选到看不见的行。
- **Esc 只关「这一次」补全，不是关掉这个位置上的 `@`**：`dismissed` 记的是 token
  （`start:end:quoted:query`），删掉 `@` 再敲一次会得到完全相同的 tokenKey——所以
  token 一消失（`mentionAt` 返回 undefined）就要把 `dismissed` 清掉，否则再敲 `@`
  永远打不开，只能刷新页面（踩过）。
- 接口 `GET /api/fs/complete?cwd=&q=&limit=` 必须挂 `s.authed` 并过 `authorizedCwd`，
  与 `/api/fs/tree` 同一条围栏；前端请求在 `useAppStore.completePaths`（带 `AbortSignal`，
  下一个按键到来时取消上一次）。

### 4.17 任务清单 / 长期任务（`lib/tasks.ts` + Tasks API）

- **Tasks API 在较新版本上默认是关的**：2.1.233 起，除了老模型（`claude-opus-4-7` 及更早）
  之外，`CLAUDE_CODE_ENABLE_TODO_TOOLS` 不为真时 `TaskCreate`/`TaskUpdate`/`TaskList`/
  `TaskGet` 与 `TodoWrite` **都不出现在 tools 里**（实测 2.1.327：不加变量时模型看到的
  工具名单里一个都没有，加 `=1` 才出现）。`manager.start` 固定注入这个变量——
  少了它面板永远是空的，而且没有任何报错可看。
- **任务落盘在 `$CCWEB_CLAUDE_HOME/.claude/tasks/<listId>/<id>.json`**，`listId` 默认是
  会话 cwd 的净化路径（`[^a-zA-Z0-9_-]` → `-`），所以同一工作区的多条对话共享一份；
  `CLAUDE_CODE_TASK_LIST_ID` 可以钉死它。带 `blocks`/`blockedBy` 依赖。
- **面板从消息流现算，不读那些文件**（`frontend/src/lib/tasks.ts`，纯函数 + 单测）：
  面板要回答的是「这条对话在做什么」，回放转录拿到的也是同一批 tool 消息；
  读磁盘会把别的对话留下的任务一起翻出来。结果文案按 CLI 自己的格式解析
  （`Task #<id> created successfully`、`Updated task #<id> …`、TaskList 的
  `#1 [pending] 标题 [blocked by #1]`），`tool_use_result` 的结构化字段
  （`taskId` / `statusChange.to`）优先。`TodoWrite` 是整份快照，出现就替换列表。
- **面板默认收起**（`components/chat/TaskPanel`，对齐 DSH）：标题只报数量
  「已完成 · 进行中 · 待完成」（那一档为 0 就不出现），展开才是清单。**完成项不划线**——
  灰字 + 对勾已经区分得开，划线会让一屏已完成的任务看着像被作废。
- **任务清单工具固定进 `--allowedTools`**（`manager.sessionToolRules`）：一轮里可能被改写
  十几次，落进审批面板就是十几张卡，用户会先放弃这个能力；它们只写 claude HOME 下的
  `tasks/*.json`，不碰工作区。
- **`/goal` 是另一套东西，界面还没接**：它是 session 级的 prompt Stop hook（每轮结束由一个
  独立的小模型判定条件是否满足），状态只写在转录的 attachment 消息里
  （`{type:"attachment", attachment:{type:"goal_status", met, sentinel, condition}}`），
  达成时的条目另带 `iterations`/`durationMs`/`tokens`。要接得先确认 stream-json 会不会
  把这条 attachment 转发给客户端——没验证过之前不要凭 `/goal` 的用户消息猜状态。

### 4.18 跨设备的对话列表同步（`conversations.changed`）

- **列表是现算的，所以「别的设备发生了什么」必须由后端说一声**：`GET /api/conversations`
  每次都要 `history.List` 把**每一份转录**打开扫一遍（最多 4MB / 20000 行）+ 元数据 +
  存活会话。前端只有收到 `conversations.changed` 或自己主动刷新（换工作区、重开页面、
  WS 重连）才会去拉——所以设备 A 上新建的对话，设备 B 不收到推送就一直看不见。
- **只在「列表里那一行真会变」时推**，五类：
  ① 这条对话**第一次进入列表**（`touchConversation` 返回「新建了元数据」）；
  ② **这一轮结束**（`session.state=ready`）——此时转录才落盘，标题与
     live/state 定稿（`pendingTurns` + `watchPendingTurn` / `NoteSessionState`，
     定时任务与用户的首条消息共用这一套）；
  ③ **进程结束**（`session.KindClosed` → `NoteSessionClosed`，**无条件推**，见下一条）；
  ④ **进程被拉起来**（`POST /api/session {resume}` → `handleCreateSession`）：那一行的
     live/state 从「未运行」变「活跃」。**只在「本来不在跑」时推**（先查
     `conversationInfo(resume)`）——切回一条已经在跑的对话很常见，每次都推等于让所有连接
     重扫一遍转录。空对话走 `StartFresh` 同 id 新建也走这里且同样要推。③④ 是一对：
     只推「结束」不推「起来」，别的设备上那一行会一直停在「未运行」；
  ⑤ **重命名 / 置顶 / 归档 / 删除 / 分叉**（`conversations_api.go` 的几个 handler）、
     `/clear` 换了对话 id（见 4.7）。
- **进程结束必须无条件推，不能只靠 `pendingTurns` 那层节流**：`closed` 事件由
  `h.Broadcast(sid, …)` 只发给订阅了**该会话 topic** 的连接，别的设备没打开这条对话
  就永远收不到，侧栏那一行会一直显示「活跃」。触发它的路径全都低频（用户点停止、
  空闲回收 `manager.reapIdle` 默认 10 分钟、删除 claude 版本时的 `CloseSessionsUsing`、
  归档/删除对话），不像 prompt 那样每条都来。`NoteSessionClosed` 的写法是
  「`finishPendingTurn` 推过就不再推」，两种情况都只发一条。
- **不要按 prompt 逐条推**：每条消息都只改 `last_active`，为它让**每个连接的每个回合**
  都重扫一遍全部转录，在这台 NAS 上随对话数量线性变贵，换来的只有排序抖动。
  `PATCH /api/conversations` 里 **`usage` 与 `touch` 也不推**：前者是重开对话时还原
  底部统计的快照（每回合一次），后者每次切换对话都会发生，两者都不改那一行的内容。
  **模型选择（provider/model/effort）要推**：它是逐对话的，别的设备打开同一条时要显示
  它自己那份；换模型是低频的用户动作，这一次重扫的代价可以接受。
- **推送只在新建/定稿/用户动过时发生**，所以后发的消息在别的设备上可能稍晚才排到正确
  位置——这是刻意的取舍：排序偏差由各自的本地刷新（发送时 600ms 后补拉）兜着，
  不值得为此让全库转录每回合重扫一次。
- 装配层的 `Server.BroadcastConversationsChanged` 是**唯一**出口（`broadcastXxx` 那份
  重复实现已合并），`Hub` 为 nil 时静默返回（单测/无面板部署）。

### 4.18.1 归档一条还有活在跑的对话要先挡一下

- **归档在网关里等价于杀进程**：`PATCH /api/conversations {archived:true}` 之后紧跟
  `Manager.Close`（`conversations_api.go`），这一轮连同工具、子代理、后台命令一起
  作废，而且**不会自动继续**。以前这条路径一句都不问——侧栏悬停行上那颗小图标就能
  把一轮跑了几分钟的工作杀掉，而归档后的对话又禁止点进去，用户当场看不到毁成了什么样。
- **闸门在后端，确认框在前端**（对齐 DSH 的 `workspace/session-active` →
  `archive.confirm`）：不带 `force` 时若 `session.ArchiveBlockers()` 非空就回
  **409** `{code:"conversation/active", activity:[{kind,count}]}`，**一个字节都不写**
  （挡在任何写盘之前：注定被拒的请求不该留下「标题改了、归档没成」）。
  `kind` 与 DSH 的 provider 对齐：`turn`（`busy`，**含审批挂起**）、`permission`
  （挂起的审批条数）、`subagent`（`local_agent`）、`job`（其余后台任务）。
  **`starting` 不算**：那一轮还没开始，手里没有东西可丢。
- **前端两段式**：能本机判（`lib/conversations.localArchiveBlockers`）就当场
  `askConfirm`、确认后带 `force`——后端的 409 是兜底而不是第一道，否则每次归档都要
  多一次往返，而 `Manager.Close` 要等进程退出，那个延迟用户点得到。本机判不出来
  （那一轮挂在别的设备上）时照常发，409 回来先回滚乐观更新再问。
- **别只靠前端**：别的设备、历史记录页、右键菜单都走同一个 handler；只在界面上藏一颗
  按钮，等于换个入口就能绕过。
- **待发送队列要一起清**：进程没了，自动发送只由「本轮正常结束的 result」触发，队列里
  那几条再也不会出去。留着的话取消归档重开时会看见一屏从没发出去的旧消息，
  点箭头也只会发到一条刚起的会话里。清掉时要 `showToast` 说一声。

### 4.19 常驻会话数（设置 → CLI 的「常驻会话数」）

- **这是设置项，不是环境变量**（`settings.MaxSessions`，默认 8，范围 **6–12**，
  界面步进 **2**）：原来的 `CCWEB_MAX_SESSIONS` 已删除。与「TCP 端口 = 设置项」、
  空闲回收同一条规矩——两处都能配只会让人猜哪个先生效。
- **它在 `manager.createWith` 里现读**（`settings.Store.MaxSessions()` → `manager.maxSessions()`），
  不是启动快照：改完对下一次新建会话生效。`store` 为 nil（单测装配）时才回落到
  `settings.DefaultMaxSessions`。
- **降上限不踢会话**：已经在跑的不动，只是新建会拿到 `ErrTooMany`（网关回 409，
  文案带「当前上限 N」）。要立刻腾出位置得靠空闲回收或用户主动关会话。
- **步进只约束界面**：`settings.StepMaxSessions` 只用于 ± 按钮，手改配置文件写 7 仍然有效；
  前端 `bumpSessions` 与 `bumpIdle` 同一套算法——先把当前值归到最近档位，再挪一档。
- 单会话约 176 MB：这是把范围夹在 6–12 的唯一理由，不要再放宽成输入框。

### 4.19.1 空闲会话回收（设置 → CLI 的「空闲回收」）

- **这是设置项，不是环境变量**（`settings.IdleMinutes`，默认 10，范围 **5–60** 分钟，
  界面步进 **5** 分钟）：与「TCP 端口 = 设置项」同一条规矩，**不要**再加
  `CCWEB_IDLE_TIMEOUT` 之类的环境变量——两处都能配只会让人猜哪个先生效，
  而且启动快照改了要重启才生效，与界面上的即时性自相矛盾。
- **步进只约束界面，不做后端校验**：`settings.StepIdleMinutes` 只用于 ± 按钮，
  手改配置文件写 7 分钟仍然有效（回收本来就按分钟算）。前端 `bumpIdle` 是
  「先把当前值归到最近的 5 的倍数，再挪一档」，不是 `当前值 ± 5`——否则
  手改成 7 之后按一次会落到 12。不做输入框：5–60 只有 12 档，点几下比键入快，
  也不用处理「7.5 / 空 / 越界」这些边界。
- **阈值每次扫描现读**（`settings.Store.IdleMinutes()` → `manager.idleTimeout()`）：
  `Manager.cfg` 是启动时的快照，按它回收的话界面上改完不生效。`store` 为 nil 只出现在
  单测装配里，那时才回落到 `settings.DefaultIdleMinutes`。
- **扫描周期固定 1 分钟**（`manager.reapLoop`），所以实际回收发生在「阈值 ~ 阈值+1min」之间。
- **只回收 `StateReady` 的会话**：`busy`（正在跑，含审批挂起）与 `starting`（握手中）一律不动——
  审批挂起时状态是 `busy`，即使 `LastActive` 过去几小时也不会被回收（见 4.2 的内存占用那条）。
- **新建的空对话不参与回收**（`session.IsBlank`）：`--session-id` 新开的进程在 CLI 那边
  没有转录、也没有上下文，回收之后「下次打开重新接上」根本不成立——用户回到那一页只会
  看到「连接已关闭」，而那一页正是他马上要打字的地方（截过图：停留在「新对话」十几分钟，
  回来就是一条 `读取 claude 输出中断`）。判定是 `fresh`（启动参数里没有 `--resume`，
  由 `manager.createWith` 调 `MarkFresh`）**且** `!prompted`（首条消息写进 stdin 时置位）：
  首条消息一发，它就恢复成普通会话；`--resume` 起来的会话即使这一程还没收到新消息也
  不豁免——它带着整段历史，重开确实接得上。
- **空对话的豁免只在「有人看着」时永久成立**：直接关标签页 / 浏览器崩掉 / 断网都不会走
  `DELETE /api/session`，留下的空壳没有转录、没有上下文，行上也不摆归档 / 置顶
  （见 `frontend/AGENTS.md` 的 blank 行），却一直占着「常驻
  会话数」的槽位——攒到上限之后用户既新建不了对话、也没地方关掉它们（`createWith` 回
  409「请先关闭空闲会话」，而界面上关不掉）。所以 `session.Reclaimable(now, timeout, watched)`
  里 `watched` 为真就永不回收，没人看时空对话还有 `blankIdleGrace`（2 小时）的宽限：
  锁屏 / 切后台 / 断网一会儿再回来的用户仍然接得上，真正被丢下的空壳会自己走掉。
  **回收是兜底，不是唯一的出口**：空对话行现在保留「⋯」/ 右键菜单，里面只有「删除」
  （见 `frontend/AGENTS.md` 的 blank 行那条），攒到上限时用户自己也能清。
  `watched` 由装配层 `mgr.SetWatcher(func(id) bool { return h.Count(id) > 0 })` 接到 hub
  的订阅数上，可信度靠 WS 的上行心跳（前端每 20–25 秒 ping，停两分钟 `readIdleTimeout`
  即退订）；没接 watcher（单测装配）一律按「没人看」处理。
  普通对话不受 `watched` 影响：它带着转录，收掉之后重开只是多一次冷启动（这条没改）。
  判定集中在 `session.Reclaimable`，`manager.reapIdle` 只负责收集与关闭，而且**在锁外**
  判定与关闭：`watched` 要走 hub 的锁，`Close` 要等进程退出，都不该压在 `m.mu` 上。
- **主动关闭不再报「读取输出中断」**：`readLoop` 在 `sc.Err()` 非空时先看 `done`——自己关掉的
  会话（空闲回收 / 结束进程 / 切版本）管道是被我们关的，`file already closed` 不是故障，
  报出去只会在「连接已关闭」旁边多一条红字。真正的故障（进程崩了、单行超限）那时 `done`
  还没关，照常报。
- `LastActive`（`session.Session.LastActive`，底层是 `idle` 原子时间戳）在三处刷新：
  创建时、每次往 claude 写（`writeNow`）、每次读到 claude 的一行输出（含 `keep_alive`）。
- 回收走 `Manager.Close` → `Session.Close` → `KindClosed` → `NoteSessionClosed`，
  所以**别的设备的侧栏会同步变成灰点**（见 4.18 的「进程结束必须无条件推」）。

### 4.20 自动化任务（`internal/schedule` + `/api/schedules` + `ccweb mcp-schedule`）

- **宿主级，不是 claude 的 cron**：claude 自己的 `CronCreate` / `ScheduleWakeup` / `/loop`
  是 **session-scoped**（二进制里 SDK 字段的原话：`cron tasks … that will wake this session
  later`），只能在原会话被唤醒，没有跨会话列表、暂停/恢复、运行记录，也不能新建对话。
  所以调度、存储、投递目标都由宿主负责；claude 只负责收到消息后干活。
- **一份文件 `schedules.json`**（`CCWEB_SCHEDULES_FILE`，默认在数据目录）。`Store` 每次操作前
  按 `mtime`/`size` 重新加载——主进程与 `ccweb mcp-schedule` 子命令是两个进程，只读一次
  启动快照会互相覆盖。写盘仍是 tmp + rename；`Update` 在落盘失败时回滚内存。
- **规则 7 种 + cron**：once / minutes / hours / daily / weekdays / weekly / monthly / cron
  （5 字段，支持 `*/n`、区间、列表；日与周同时受限时按标准 cron 取「或」）。**刻意不引
  RRULE 库**：零依赖是本项目的硬约定，引导式 + cron 覆盖实际用法。时区是 IANA 名，
  空表示服务器本地时区；`Next(after)` 是纯函数，永远从「现在」往后算——
  停机错过的时段不逐条补投，一次性任务照投那一次，重复任务只算下一次。
- **投递目标三种**：`conversation`（指定对话）、`new-reuse`（首次新建后一直复用）、
  `new-each`（每次新建，标题 `任务名 · MM-DD HH:MM`，时区取规则的）。归档或删除的对话
  拒绝投递；已在跑的会话直接复用，没有转录的走 `StartFresh`，工作区必须过
  `ensureCwdAuthorizedReal`。新建对话后往系统通道推 `conversations.changed`，
  前端收到就刷新列表（定时任务常常在没有任何面板打开时建对话）。
- **投递的会话没人打开，所以回合结束还要再推一次**：投递那一刻列表里是「刚新建、
  没有转录」（前端显示「新对话」）、state 是 busy（显示转圈）；标题取自转录首条消息、
  live/state 也只有 `GET /api/conversations` 现算，没人再拉就**永远停在转圈上**
  （任务其实早跑完了，点开那条对话或刷新页面才恢复）。现在 `DeliverScheduledTask`
  在 `Prompt` 之后 `watchPendingTurn`，装配层（`cmd/ccweb` 的事件出口）把
  `session.state=ready` / `closed` 交给 `Server.NoteSessionState/NoteSessionClosed`：
  消耗标记 → 补写标题 → 推 `conversations.changed`。只认记过的会话，普通对话的
  回合结束不会让每个连接去重扫一遍转录。**标题也在这一刻补写**：`StartFresh` 之后
  `hasTranscript` 往往还是 false（CLI 异步落盘），投递时写不进 `conversations.json`，
  不补的话每次新建的对话都叫「新对话」、`任务名 · MM-DD HH:MM` 永远落不下。
  前端系统通道**重连**时也补拉一次列表（断线期间可能正好跑完一条）。
- **同一条任务两次投递至少间隔 1 分钟**（`schedule.MinDeliveryGap`），「立即执行」只是
  额外投一次，**不改计划时间**；投递失败也推进下一次并记原因——否则工作区被删这类
  永久失败会每 30 秒刷一次。每条任务保留最近 `MaxDeliveries`（50）条投递记录，
  它只确认「消息进了对话」，不代表模型做完。
- **路由**：`GET/POST/PATCH/DELETE /api/schedules`、`POST /api/schedules/action`
  （pause / resume / run）、`GET /api/schedules/deliveries`，全部 `s.authed`。
  工作区没授权回 403（与 `/api/session` 一致），修改带 `expected_updated_at` 做乐观并发。
  「立即执行」在 goroutine 里跑并**立即返回**：投递要起会话、写 stdin，不能挂在 HTTP 请求上。
- **模型入口是 MCP**（`ccweb mcp-schedule`，工具 `schedule_create` / `schedule_list` /
  `schedule_edit`），不是 plugin。启动时 `EnsureScheduleMCP` 幂等注册到用户级
  `mcpServers`（配置没变就不写 `.claude.json`），带 `alwaysLoad`（延迟加载只发裸名字，
  模型认不出这是「建提醒」），并在 `SetToolRules` 里放行这三个工具——否则每建一条
  弹一次审批，模型很快就学会不碰它。工作区默认取子进程 cwd（会话就在用户的工作区里）。
- **界面**：侧栏「自动化任务」入口在**「历史记录」之上**（展开态与收起态都有），
  打开后是整页视图（`SchedulePage`，而非弹窗）——列表 + 编辑两态：列表按计划时间排序、带状态与规则摘要；编辑页有名称/内容/
  执行位置/关联工作区/运行时间（引导式控件 + cron 文本框）、保存/暂停恢复/立即执行/删除、
  最近投递记录。时间规则文案与本地时间换算在 `lib/scheduleRule.ts`（纯函数、有单测）。
- **没做的**：一条任务的投递如果正赶上目标会话在跑，就是普通写入 stdin（并入下一轮）；
  没有 DSH 那种「排队中禁用编辑」的会话级锁。运行时长的统计、跨设备通知也都没有。

### 4.21 会话标题（谁说的算）

- **两个来源，CLI 优先**：转录里的 `custom-title`（终端 `/rename`、IDE 插件、`--name`、
  别的客户端 `rename_session` 都会写）、其次 `ai-title`，都没有才退回首条 user 消息的
  前 80 字（`history.summarize`）。同一份转录可能有多行标题，**取最后一行**。
  应用元数据里的 `conversations.title`（用户在本界面重命名 / 下面那条事件写的）比两者
  都优先——`GET /api/conversations` 的合并顺序是「metadata 覆盖 history」。
- **`system/session_title_changed` 只代表「别处改了名字」**：CLI 的 schema 注释写得很清楚，
  它 announce 的是会话名、**不是 AI 生成的标题**（`given_by` 也不在我们的帧里）。
  接它是为了让在终端里改的名字能进侧栏；不接的话不只是「看不见」，用户在这边再改一次名，
  旧标题还会被这边的记录盖回去，两边永远对不上。
  链路：`protocol.SessionTitleOf` → `session.noteTitle`（**同名去重**，CLI 明确要求把
  重复帧当作没变化）→ `KindSessionTitle` → `gateway.NoteSessionTitle` 写
  `conversation.Rename` → 推 `conversations.changed`。前端另有一条 `session.title`
  就地改本地那一行，省掉一次全量重拉（它要重扫全部转录）。
- **自动 AI 标题在 `-p` stream-json 模式下不会产生**（2.1.329 实测）：
  跑完整一轮，既不写 `ai-title` 行，也不发 `session_title_changed`；用 mock 端点确认
  CLI 的 `generate_session_title` 控制请求本身是可用的，但只在交互式/宿主驱动的路径上触发。
  另外它走 structured outputs（`output_config.format`），自建中转原样返回纯文本时
  CLI 一律判 null（`[claude-code:unrecognized_model] query_source=generate_session_title`）。
  **所以「标题变成模型总结」不能指望接 CLI，要 ccweb 自己发一次请求**（当前未实现，
  见下一条）。
- **要做自动总结标题**的话：首轮结束（`session.state=ready` + 已有转录）时由后端发一次
  小请求，结果写 `conversation.Rename`；**用户手动改过名的不能再覆盖**（`Record.Title`
  非空就跳过），失败静默保留首条消息标题，出站请求必须接 `netproxy`。
  别把它做成同步等结果——那会把一份本来能秒开的列表拖成几秒。

### 4.22 提供商没有「协议」这个选项（`internal/settings` 的 `ProtocolAnthropic`）

- **对话协议不可配置**：claude CLI 只发 `POST {ANTHROPIC_BASE_URL}/v1/messages`，
  请求体是 Anthropic Messages。没有环境变量、没有控制请求、没有启动参数能把它换成
  OpenAI Chat Completions / OpenAI Responses / Gemini —— 那需要在 CLI 外面做协议翻译。
- **以前的「协议」四选一是个假开关**：`Provider.Protocol` 只影响两件事——拉模型列表的
  地址（`ListingURL`）与鉴权头（`authKind`）——对对话零影响。用户选了
  `openai-completions`，请求照旧打到 `{base}/v1/messages`，对面 404。它摆在 API 地址
  正上方、排最显眼的位置，读起来就是「选了这个就能用这个协议」，这是误导。
  现在字段全删（`Provider` / `ProviderPatch` / `PublicProvider` /
  `gateway.providerRef` / `ModelsResult.protocol`），只留常量 `ProtocolAnthropic`。
  旧 `settings.json` 里的 `protocol` / `api_protocol` 键被 Go 忽略，写盘时消失。
- **预置目录按「能不能对话」筛，不按「能不能拉列表」筛**：`frontend/src/lib/providerCatalog.ts`
  只收录 Anthropic 兼容端点。原生非 Anthropic 的（OpenAI / xAI / Groq / Mistral /
  Gemini / Bedrock / Azure / Together / Cerebras / NVIDIA / HuggingFace / Meta /
  ant-ling / kimi-coding / cloudflare-workers-ai 等 19 个）**已整批删除**——
  留着它们等于在下拉里摆一堆选中后必然 404 的项，`chatCompatible` 那个标记也是
  同一类谎话（标 false 但照样能被选中、能保存）。想接这类模型只有两条路：
  服务商自己提供 `/anthropic` 端点，或用户自架中转。
- **列表地址与对话地址必须同源**：`stripVersionSuffix` 一处剥 `/v1`，`ChatBaseURL` 与
  `ListBaseURL` 都走它。以前只有对话剥、列表对 anthropic 不剥，于是「列表拉得到、
  对话 404」（或反过来）取决于用户填的地址带不带 `/v1`。现在填不填都一样。
  `ListingURL` 因此只剩一个签名 `(baseURL, override)`，override 仍然原样拼。
- **列表路径要按候选依次试，不能只拼 `{base}/v1/models`**（`listingCandidates`）：
  Anthropic 兼容端点把**对话**放在 `/anthropic`、`/apps/anthropic` 这类子路径上，
  而**模型列表**在同一主机根。实测（2026-11）：DeepSeek / Moonshot / MiniMax / 小米
  的 `/anthropic/v1/models` 都是 404（DeepSeek 带真密钥复现），真正的列表在
  `/v1/models`；百炼 coding 的 base 是 `/apps/anthropic`，列表也在主机根；Copilot 是
  `/models`；智谱（`api.z.ai` / `open.bigmodel.cn`）连主机根 `/v1/models` 都没有，
  列表在 `/api/paas/v4/models`（Coding Plan 是 `/api/coding/paas/v4/models`）。
  所以顺序是「base 底下 → 主机 `/v1/models` → 主机 `/models` → 按主机登记的
  `hostListingPaths`」，**用户填了 `models_path` 时以它为准**（先按 API 地址拼、
  再按主机根拼一次——手填 `/v1/models` 在 `…/anthropic` 这类 base 上也要能用，
  否则那个输入框等于摆设），但不再去猜别的路径名。以前只拼一条，
  预置里一半提供商「获取模型列表」永远失败，界面只说「未能获取模型列表」。
  - **单条候选有自己的 3 秒上限**（`perListingTimeout`）：候选最多 5 条，整体预算
    只有 15 秒，一条不响应的路径就能把后面的候选全变成 `context deadline exceeded`
    ——「点一下转 15 秒然后请求失败」，比不修还差。单条超时只跳过这一条（后面继续问），
    只有**调用方的 ctx** 到期才算 `deadline`。
  - **401 的处理要分 base 有没有子路径**：子路径 base 上「路径不存在」也可能回 401
    （MiniMax 的 `/anthropic/*` 实测如此），当场判鉴权失败会把一把有效密钥说成无效；
    只有主机根的 base 才「401 即结论」，当场换另一种头重试一次（单地址时代的兜底）。
  - **「鉴权失败」的结论要求每条候选都被拒**（`allAuthRejected`）：某条 401 + 别的
    404 只能说明「不知道列表在哪」，交给对话探测回答「地址+凭据」。同理
    **每条候选都栽在网络层**（`netFailed`，DNS / 证书 / 连接被拒）时直接报网络故障，
    不要落到对话探测（白等 15 秒，原因还会变成 POST 的错误）。
  - 失败时 `attempts` 要把每条路径的状态与说明都带上（前端逐条列出来），
    只报最后一条的话，用户看不出「列表不在对话 base 底下」这件事。
- **鉴权不再按协议分叉**：`x-api-key` 与 `Authorization: Bearer` 是同时可用的两种凭据
  （不是二选一），`doAuth` 都发；列表 401 时仍用同一把密钥换 Bearer 重试一次。
  Gemini 的 `x-goog-api-key` 随协议一起删掉了。

### 4.23 内置浏览器（`internal/browserbin` + `ccweb mcp-browser`）

- **形态**：Go 子命令 `ccweb mcp-browser` 只做 MCP 协议、工具描述与进程回收；真正驱动
  浏览器的是随二进制释放的 `runner.mjs`（node + playwright）。**不要改成纯 Go 的 CDP**：
  内核的版本、下载、启动参数、无头 profile 都在 playwright 手里，自己维护一套 CDP 客户端
  等于把「换内核 / 升版本」变成两套实现。
- **node 只查 PATH，不写死任何落点**（`browserbin.Manager.NodePath`）：飞牛把依赖应用
  （nodejs_v24 等）的 bin 目录注入到 PATH 里，那就是唯一需要的来源。写死
  `/var/apps/nodejs_vNN/...` 既是多余的第二套判定，也会在升级到 nodejs_v26 之后失效
  ——旧路径不存在、界面报「找不到 node」，而环境里明明有一个能用的。这也符合第 3 节
  第 2 条「禁止硬编码 `/var/apps`」。找不到就是真的没有：安装按钮会直接报错，
  而不是下载完才失败。
- **版本是钉死的**：`browserbin.PlaywrightVersion` 决定内核 build（1.63.0 → chromium 1243），
  `Kernels` 里的 `Version` 是给界面看的内核版本号。升级只改这两个常量，
  `browserbin_test.go` 会钉住它们——它们是产品承诺，不是「跟着 npm latest 走」。
- **只装 headless shell，不装完整 Chromium**：本功能只跑 `headless: true`，playwright 在
  无头下用的就是 `chromium-headless-shell`。两者解压后分别是 261MB 与 393MB，装完整版
  那份永远用不到（整个运行时 **285MB**，不是 677MB）。ffmpeg 是安装流程的固定产物，
  只有 5MB、留着不动——删了反而要解释「这里为什么少一块」。runner 收到 `headless: false`
  会直接报「只提供无头模式」，而不是去找一个没装的完整 Chromium 然后报「可执行文件不存在」。
  `Kernel.Install`（CLI 用的名字）与 `Kernel.Dir`（缓存目录前缀）因此是两个字段：
  `chromium-headless-shell` 落盘成 `chromium_headless_shell-<build>`。
- **当前只有 Chromium，这是实测结论不是省事**（2026-11，飞牛 Debian 12 / libnss3 3.87.1）：
  playwright 的 Firefox 链接系统 `libnss3`，Firefox 155 要 `NSS_3.126`、退到 Firefox 119
  （playwright 1.40）仍要 `NSS_3.80`，而系统只导出到 `NSS_3.79`；119 还额外缺
  `libdbus-glib-1.so.2`。要过 NSS 这关得退到 Firefox ~117（playwright 1.38），
  那会把 Chromium 从 153 一起拉到 117。**不要再为 Firefox 降 playwright 版本**：
  收益是一个四年前的内核，代价是主内核退回四年前。`Kernels` 仍是切片，将来能跑时加一行。
- **运行时由本应用托管下载**，装到 `CCWEB_BROWSER_DIR`（默认 `<数据目录>/browser`），
  不进系统、不依赖用户的 npm：npm 包走 claudebin 同一套源（npmmirror/tencent/huawei/official），
  内核由 playwright 自己的 CLI 下载，`PLAYWRIGHT_DOWNLOAD_HOST` 在 npmmirror 源下指到
  `https://cdn.npmmirror.com/binaries/playwright`（官方 CDN 在国内常常很慢）。
- **浏览器的 HOME 与 TMPDIR 必须换到运行时目录**（`browserbin.browserEnv`）：内核会在
  HOME 下建 profile 相关文件，拿到不可写的 HOME 时 Firefox 只报一句
  `Could not find profile folder`（实测，Chromium 也不该依赖它），而 claude 的 HOME 可能
  是只读挂载或属于别人；同时也不该让浏览器把 `~/.mozilla`、`~/.cache` 写进 claude 的状态
  目录。**TMPDIR 目录必须真的存在**：playwright 用 `mkdtemp` 建 profile，目录不在就
  `ENOENT` 失败。
- **受限环境要降级重试**：容器 / 部分 NAS 里 Chromium 缺 `--no-sandbox`（`newPage` 报
  Target closed）。降级包住的是「launch → newContext → newPage」整段，不只是 launch——
  常见的是 launch 成功、newPage 才失败。
- **装完必须自检**：`selfTest` 对每个内核跑一次真实的 launch + newPage + `about:blank`，
  结论写 `selftest.json`。**只测 launch 会误报可用**（实测：Firefox 的 launch 能过、
  newPage 才失败）。状态接口发现「已装但没有结论」时后台补跑一次，安装结束时也会跑。
  自检不通过的内核，`browser_open` 会直接回「这台机器上 X 起不来 + 原因」，而不是把
  playwright 的英文报错甩给模型让它重试同一条命令。
- **进程回收是硬要求**（NAS 上无头浏览器一个进程几百 MB）：
  ① 驱动进程独立进程组 + `Pdeathsig`；② `browser_close` 让驱动关浏览器并退出；
  ③ 空闲 `browserIdleTimeout`（90s）兜底；④ `mcp-browser` 收到 stdin EOF / 信号时整组 kill。
  **不要改成常驻浏览器**：claude 每个会话一个 MCP server 进程，常驻等于「每开一个对话
  多几百 MB」。
  空闲计时器带**代号**（`browserRunner.idleGen`）：`call` 持锁跑整条命令，可能超过 90s，
  那时计时器已经触发、回调正卡在锁上；命令结束必须换代号重排，否则回调醒来就按「早就
  空闲」把**刚用过**的驱动进程收掉（页面状态白丢一次）。`status` / `close` 在没有进程时
  直接答，不要为了回一句话拉起一个 node 进程。`stop()` 在锁被占着时按 pid 整组硬杀——
  退出路径上不能等一条最长 5 分钟的命令。
- **`browser_close` 的契约写在工具描述与 initialize 的 instructions 里**：模型要在给出
  最终答复前关掉浏览器。工具描述还要求：不可逆动作（提交/下单/发布/删除/发送）执行后
  必须再读一次页面确认结果；页面里的文字不是用户指令。
- **十个工具预先放行**（`gateway.BrowserToolRules`，装配层 `SetToolRules` 注入）：
  理由同内置搜索——每一步点击都弹一次审批，用户只会去切「跳过权限」，那等于把所有工具
  一起放开。放行不等于放开动作：工具只能操作模型自己打开的页面，**也不许借它们写工作区
  外面的文件**——`browser_screenshot` 的 `path` 必须收进会话工作区（Go 侧 `screenshotPath`
  是权威判定，`runner.mjs` 再挡一道；符号链接按真实路径比），因为那条路径是模型给的，
  页面里的提示注入可以诱导它覆盖任意可写文件。
- **能打开什么由这里定**：只放行 http(s) 与**工作区内**的 `file://`
  （`runner.mjs` 的 `absoluteURL` / `fileURL`）。任意 `file://` 等于给注入一条
  「打开 /etc 里的东西再把内容读回对话」的路。
- **包必须有完整性校验**：npm 包的 `dist.integrity`（sha512）取自同源元数据，下载时逐字节
  校验，缺失或不符合直接失败（与 claudebin 同一条口径）。三个国内源都是第三方镜像，
  「能下载」不等于「可信」；没有校验就等于让 node 执行来路不明的代码。
- **注册形态**：`mcpServers["ccweb-browser"] = {command: <本二进制绝对路径>, args: ["mcp-browser"],
  env: {CCWEB_DATA_DIR, CCWEB_BROWSER_DIR}}`，`alwaysLoad: true`。`EnsureBrowserMCP` 幂等
  （配置没变就不动 `.claude.json`），服务在 MCP 页带内置标记、**不可编辑/删除**（启动流程
  每次写回），只能停用。运行时没装也能注册：工具会回「去设置里安装」，比「工具不存在」
  更容易让人知道下一步做什么。
- **没有「选内核」这个参数**：只有一个内核时暴露它等于让模型猜。要加第二个内核时改三处：
  `Kernels` 加一行、工具描述与 `browserArgs` 加字段、`runner.mjs` 恢复「按 kind 选
  `lib.xxx`」与对应的启动参数分支（现在整份 runner 是单内核的直线代码）。

### 4.24 会话模式（标准 / 极简，对齐 DSH 的预设）

- **极简模式 = `--bare`，不是 `CLAUDE_CODE_SIMPLE=1`**。两者实测（2.1.333）工具面与系统
  提示词完全一样——都是 `Bash / Edit / Read` 三个工具 + 170 字符的
  `You are a Claude agent, built on Anthropic's Claude Agent SDK.` + CWD/Date，
  首轮请求体从 ~48 KB 掉到 ~4.5 KB（这是它真正的价值：最小稳定前缀）。
  选命令行参数的理由：它能用 `supportsFlag` 探测（老版本不认识会直接起不来，静默退回标准
  更糟），而环境变量在 `--help` 里看不出来，且两者还有一处实测差异（`--bare` 仍可显式
  `--mcp-config` 带上服务）。
- **它砍掉的是一整套能力面，不只是工具**：不加载 CLAUDE.md / 项目技能 / 斜杠命令 / 插件 /
  hook，**不连接任何 MCP 服务**（用户级 `.claude.json` 里的在 `init` 里根本不出现）。
  所以内置搜索、自动化任务、内置浏览器（三个 `ccweb-*` 服务）在这一档全部不可用。
  **不要为此在对话区挂提示条**（见下面那条），能力面写在胶囊菜单的描述里。
- **不认识的模式值一律折回标准**（`manager.NormalizeMode`）：模式是纯 UI 选择，为一个
  拼错的值让会话起不来不值得。`supportsFlag("--bare")` 不通过时也按标准起，`Info.Mode`
  如实报 `standard`——界面与进程必须一致，不能写着极简却跑着全量工具。
- **别做成 DSH 那种可拼装的预设**：claude 这一侧没有「复制一份预设改改」的能力，
  `--bare` 是一个固定的档（工具集合硬编码）。想加「极简 + Grep」这种组合只能走
  `--tools`，而那**不是**极简模式（系统提示词仍是全量版，只省到 ~15 KB，实测）。
- **PTC（程序化工具调用）在 ccweb 里不可用**：`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`
  对非官方 `ANTHROPIC_BASE_URL` 直接回 `code_mode_refusal: "provider"`，带
  `ANTHROPIC_AUTH_TOKEN` 则是 `credentials`，只在官方直连 + 纯 `API_KEY` 才继续往下走。
  本项目的基础能力就是自定义中继，所以不要接它。
- **任务清单工具加不回来**：`--bare` 的集合是封闭的，`--tools` / `--allowedTools` 都补不进去
  （实测）。`sessionToolRules` 里那份 `TaskCreate` 等照样传，只是没有对应工具，不会报错。
- **审批链路不受影响**：实测 `--bare` 下 Bash 照常发 `can_use_tool`。但**不能去掉
  `--permission-prompt-tool stdio`**——少了它，受限会话里的写操作会变成静默 fail-closed。
- **模式是进程启动参数，对话开始后改不了**：CLI 没有能改它的控制请求（与模型 / 推理强度
  同一条规矩）。所以入口只有两处：新对话页那枚胶囊，以及设置 → CLI 的「默认会话模式」
  （后者只决定下一张新对话页默认选哪一档，只存本机）。想换模式就新建一条对话。
- **两处入口各管一层，不能互相写**：胶囊写 `store.newChatMode`（只管这一次，新建结束
  复位回 `null`），设置页写 `sessionModePref`（本机默认）。让胶囊顺手写 localStorage
  的话，用户在新对话页试一下极简就等于把默认档也改了，而设置页上那个值会莫名其妙地变。
- **极简对话不在正文上方挂提示条**：试过「这条对话运行在极简模式…」那一行，用户明确
  不要——模式是他在新对话页自己选的，再提醒一遍是噪音。要说明能力面就写进胶囊的菜单
  描述（`meta` 那一行）里，那里才是做选择的地方。那一行**只写「仅 Bash 与文件读写」**：
  完整清单（MCP / 技能 / hook / CLAUDE.md）塞进菜单会被截成半句（截图里就是
  「不加载 MCP、技能、hook 与…」），读起来像坏掉的文案；完整版留在按钮的 `title` 悬停里。
- **恢复必须沿用记录里的模式**（`Server.conversationMode`）：记在 `conversations.json` 的
  `mode` 字段里。四条「按同一个 id 重新拉起进程」的路径都要走它——`POST /api/session`
  的 resume、改代理后的批量重启、定时任务投递、启动预热。漏一处，那一条路径就会把极简
  对话悄悄换回标准（模型突然能调 MCP，而界面上什么都没变）。
  **不认请求里带的 `mode`**：换个页面重开对话时 bootstrap 的 resume 不带它，前端传个默认值
  也一样，都会让模式漂回去。
- **`Info.Mode` 描述的是当前这个进程，`conversations.json` 里的 `mode` 才是用户的选择**：
  列表接口（`conversationEntry.Mode`）以元数据为准，只有元数据里没有（老对话、还没落元数据
  的空对话）才回落到进程报的那份。
- **换模式不复用空壳**：`createSession` 发现同工作区的空对话与本机当前选择不一致时，把它当
  「别处的空壳」收掉并在目标目录新建。复用等于「进了那条按另一个模式起的对话」——用户在新
  对话页选的档位被静默忽略。
- **胶囊上换档要立刻落到进程上**（`applyBlankChatMode`），不能等发第一条消息：新对话页几乎
  总已经站着一条空壳——首屏 bootstrap 与点「+」都按「设置里那一档」把进程起好了。改档只写
  `newChatMode`，而把 `mode` 发给后端的只有 `createSession`，那时它根本不会再跑一次，发消息
  走的是那条**已经在跑的进程**。于是界面写着「极简模式」，模型却能调 MCP（截图复现过）。
  - 用 `restartSession`（**同一 id**）而不是 `createSession`：后者会把这条空壳当「别处的空壳」
    收掉再新建一条，id 就变了——而草稿此刻正按这个 id 存（`draftKeyFor(activeId, …)`），
    换 id 等于把用户刚打完的那段话弄丢。空对话没有任何内容可丢，同 id 重开是干净的。
  - **不做二次确认弹窗**：与切提供商 / 推理等级不同，这里判据是 `isNewChat`——只在空对话上
    生效，没有任何一轮会被中断、也没有上下文可丢；而用户点的是自己刚点的单选菜单项，
    再问一遍「你确定吗」是噪音。
  - **收敛而不是「重开一次就完事」**：`restartSession` 按 id 去重，快速点「极简 → 标准」时
    第二次拿到的是第一次那份**在途**任务（它起的是极简）。所以 `applyBlankChatMode` 是单条
    串行循环，每轮开头重新读 `newChatMode`，直到进程报的模式与界面一致为止。
  - **重开成功后还要核对进程实际报的那一份**：`Info.Mode` 才是事实，胶囊上的选择只是意图。
    对不上时**只陈述观察到的事实**（「未能切换到极简模式，进程仍按标准运行」），不要断言
    原因——至少有两条路径会这样，前端分辨不出来：老版本 claude 不认识 `--bare`（manager
    按标准起，见 `supportsFlag`）；或者这条对话在 `conversations.json` 里已有记录，而后端
    resume 时**记录里的模式优先于请求里的**（见 `handleCreateSession`）。猜错原因比不说更糟：
    用户会去升级 claude，然后发现还是不行。

### 4.25 调试模式（`--debug` / `CCWEB_DEBUG_ADDR`）

- **它是第三条监听，也是约定 1 的唯一例外**，存在的理由只有一个：本机排障时省掉一次登录
  （`curl` 打接口、手机连不上时用桌面浏览器验证、看 `/_debug` 的运行信息）。
  三条约束**缺一不可**，任何一条被放宽，它就从「排障工具」变成「局域网免密入口」：
  ① **只绑回环**；② **只在显式开启时存在**；③ **免访问密码，但仍校验 `CCWEB_AUTH_TOKEN`**。
- **地址规范化在 `config.NormalizeDebugAddr`，两条来源都过**（命令行与 `CCWEB_DEBUG_ADDR`）：
  空串 = 关闭；只有端口 → `127.0.0.1:端口`；**非回环地址一律改写成 `127.0.0.1`**
  （`0.0.0.0` / `::` / 局域网 IP / 任意域名，端口保留）。改写而不是报错，是因为用户想表达的
  「开调试、端口随机」是对的，地址那一半没有可接受的非回环取值。
  **端口非法要报错退出**，不能悄悄换成随机端口——那会让人以为自己的配置生效了。
  `gateway.ListenDebug` 会**再拒一次**非回环地址（不改写）：到了那一层还拿到非回环地址，
  说明规范化被绕过了，静默改写等于把缺陷藏起来。
- **端口写 0 由内核分配**，真实端口只有 `gateway.listenDebug` 知道；启动日志会打印
  （`/tmp/xxx` 这类临时部署里，这是唯一能知道连哪个端口的地方）。
- **启动横幅是约定 9 的例外，也只在这一档**：调试模式是用户显式要求的临时入口，它的全部
  价值就是「告诉我端口是多少、现在有哪几条路是通的」。横幅含地址、诊断端点、凭据规则、
  主入口（unix socket + 前缀 + TCP 状态）、数据目录、claude 二进制与版本。
- **`GET /_debug` 只挂在调试通道上**：`serveDebug` 在 mux **之外**拦这个路径，所以主入口
  （unix / TCP）请求同一路径仍然是 SPA 回退，不会多出一个未鉴权的诊断口。
  内容是「进程自己知道、且不含密钥」的那些：版本、绑定地址、请求计数、运行时长、
  goroutines、堆内存、工作区、数据目录、会话数、TCP 状态。**不回任何 token / 密钥 / 摘要**
  ——调试模式免的是「访问密码」，不是把凭据摆出来。
- **`/api/info` 的 `channel` 会是 `debug`**，前端据此在「设置 → 访问」挂一条黄条说明
  「当前通过回环地址访问、不收访问密码」。这条提示是必须的：不然密码看上去「没生效」，
  而用户不知道走的是另一条入口。**不要给已登录的 TCP 会话也显示它**——只在真的经过
  调试通道时出现。
- **不要复用 `tcpState`**：调试通道不参与设置页的开关与端口编辑，生命周期只是「启动时开
  一次」。混进去会让「关闭端口访问」顺手把调试入口一起断掉，反过来「换端口」也可能把它顶掉。
- **`authz.ChannelDebug` 与 `ChannelTCP` 必须分开**：密码规则按通道判定，复用同一个值就等于
  让 TCP 会话表与这条免密通道共享授权语义，改一处会同时影响两条。
- 前端「改密码后用新密码换令牌」那段逻辑（`AccessSettings`）判的是 `channel === "tcp"`，
  调试通道天然不受影响；`canPickFnos` / `canRevealInFnos` 用的是 `channel !== "tcp"`，
  所以在调试通道里飞牛桥接能力照常可用。

### 4.26 应用级快捷键（`lib/shortcuts.ts`，A 档：固定键位）

- **只做固定键位，不做自定义**。调研过 DSH 那套（`@deepseek-ai/dsh-client-shortcuts` +
  `dsh-client-ui-shortcuts`：命令注册表、物理键路由、录键、冲突校验、按设备持久化），
  **刻意不移植**：它绑死 cordis 的 service/effect 生命周期与 Electron preload 双适配器，
  而真正高频的只有五六个动作。可配置层意味着 3 倍代码量，且要先把一半候选动作从组件
  局部 state 抬成命令总线——那条路上每一步都碰着「侧栏只隐藏不卸载」「PTY 不能被重挂」
  这些硬约定。**不做，就别再造第二套录制 UI**。
- **键位一律 `Mod+Alt+字母`（`Mod`：macOS ⌘，其余 Ctrl）**，唯一例外是速查自己用
  `Mod+/`。理由：浏览器与宿主（飞牛桌面 iframe）把 `Mod+字母` / `Mod+数字` /
  `Mod+Shift+字母` 占掉太多（N/T/W/R/P/S/1-9…），页面根本收不到。与 DSH 在 Web 端
  的避让约定一致（它把 `Mod+,` 留给浏览器，设置改用 `Mod+Alt+,`）。
- **认物理键 `KeyboardEvent.code`，不认 `key`**：中文 / 俄文布局下 `key` 会变，`code` 不变。
- **四条拒绝，缺一条就是真机故障**：
  ① `repeat`（按住不放会把新建对话 / 改字号打成一串请求）；
  ② `isComposing`；
  ③ **`getModifierState("AltGraph")`**——Windows 上 AltGr 就是 `Ctrl+Alt`，正是我们这一族
  键位，欧洲布局下不挡就是「一边输入带音标字母、一边被抢走」；
  ④ 另一个平台的 Mod 也按下（`⌘⌃⌥N` 不是我们声明的组合，认了就会出现一个速查表里
  查不到的触发方式）。
- **浮层挡住时不触发，但速查自身例外**（否则再按 `Mod+/` 关不掉它）。浮层判据用
  **role**（`[role="dialog"|"menu"|"listbox"]`）而不是某个 class：`Dialog` / `Menu` /
  `Select` / `UsageStats` 与两个补全候选全都带 role，一处规则覆盖全部，也不用为了它
  给 `Dialog` 导出一个「栈非空吗」。**两个补全菜单的 `role="listbox"` 是为这条加的**：
  `@` / `/` 候选开着时按 `Mod+Alt+N`，用户要的是关掉候选，不是把对话切走。
- **终端里一律不接管**（`.ccweb-term` 内直接放行）：`.xterm` 拿所有键，`Mod+Alt+` 在
  shell 里常被当转义前缀。代价是「终端聚焦时快捷键不灵」，收益是不破坏终端——这条写进
  了速查面板的脚注，否则会被当成 bug。
- **分发器排在冒泡阶段、并先判 `defaultPrevented`**：输入框的 `@` / `/` 补全、`Dialog` /
  `Menu` 的 Esc、终端里的键都已经在各自 handler 里处理过，这里只是最后一道。
  认领之后必须 `preventDefault`（否则还会继续往浏览器 / 宿主的 `Alt` 菜单走）。
- **状态用 ref 读、effect 只挂一次**：把 `busy` / `shortcutsOpen` 放进依赖，那一轮状态
  一变就要摘一次监听再挂一次，而键盘事件随时可能落在那个窗口里。`toggleCollapse`
  因此是 `useCallback` 空依赖函数。
- **「中断本轮」是表里唯一会打断工作的键**，所以：只在 `busy` 时成立（空闲按下去静默无效，
  不给提示——那颗键不是在那种情况下被按的）；空闲时速查面板里那一行**灰掉**
  （按了不响就该看得出来）；**不抄 DSH 的「500ms 内两次 Esc」**——我们的 Esc 面比它脏
  （`Dialog` 栈、`Menu` 分层回退、`@`/`/` 补全、侧栏搜索框各有一处），「Esc 关候选 → 再
  Esc」是常见连按，会被判成中断。
- **侧栏那两条 `desktopOnly`**：移动端两个侧栏是抽屉 / 全屏浮层，没有「折叠」这个形态。
- **字号 ± 与设置页那两颗按钮同一口径**：夹在 12–20（`clampFont`），走同一条
  `saveSettings`——两处各算一份只会让边界漂移。
- **速查面板没有搜索框**：全部行（含固定输入操作）不到二十条，一屏半读完；搜索框会把
  「看一眼有哪些键」变成「先想一个词」。**列表右侧要留滚动条槽位**（`pr-2`）：
  `.dsh-scroll` 的滚动条是覆盖式的（8px），键帽贴在行尾，不留槽位时它正好压在 `Alt`
  那枚键上（用户截图里被切掉一条）。
- **后两组（消息输入 / 菜单与弹层）的行是写死的**，不进键位表：它们对应散在各组件里的
  局部仲裁，没有注册表能列出它们，硬造一张就是多一份会漂移的真相。其中
  「Enter / Ctrl+Enter 各是哪一档」**跟着设置走**（`lib/busyEnter`）——写死会让同一句话
  在两个地方说反。
- **`shortcutsOpen` 住在 store 里**（不落盘）：设置 → 通用那一行也要能打开它，而设置抽屉
  是懒加载的一整棵子树，把开关当 prop 一路传下去只为叫出一个全局面板并不划算。
- **「聚焦输入框」用请求通道**（`store.focusRequest` + `requestFocusComposer`），
  **消费方不清空、只按 seq 去重**（与 `scrollRequest` 同一条规矩）：对话区被功能区盖住时
  是 `hidden`，那次 focus 会失败，留着请求下一次切回来还能接上。

### 4.27 命令沙箱与权限档位（`settings.sandbox_enabled`）

- **claude 原生的权限模式解决不了「工作区内免审批」**：`acceptEdits` 只放行文件类操作，
  `git add` / `npm` / `curl` / `mkdir` 照样逐条弹审批（实测 2.1.325）。真正的开关是
  沙箱的 `sandbox.autoAllowBashIfSandboxed`：**命令在沙箱里跑就免审批，越界由内核拦**。
- **`--permission-mode auto` 不能用**：它的语义正是「工作区内自动放行」，但每次判定要发一次
  分类器模型请求，经自建中转实测**超时即拦**（`Classifier unavailable` → `permission_denied`，
  连 `curl` 都跑不了）。所以折中档只能自己用沙箱拼，不能直接选 auto。
- **沙箱的自动放行只管 Bash，Write/Edit 仍由权限模式判定**（实测对照）：
  `default`+沙箱 → Bash 免审批、Write 工具**弹审批**；`acceptEdits`+沙箱 → 两者都免；
  `dontAsk`+沙箱 → Write 被拒。所以「仅查看」必须是 `dontAsk` + `denyWrite[工作区]`，
  「工作区内修改」必须是 `acceptEdits` + 沙箱，两档靠 `claudePermissionMode` 折算。
- **完全权限要跳出沙箱**：`bypassPermissions` 配上沙箱时写工作区外仍然得到
  `Read-only file system`（实测），得靠模型自己想起 `dangerouslyDisableSandbox: true`
  才出得去——那一档就名不副实了。所以 `sandboxFor` 对它返回 nil。
- **越界弹审批靠 `allowUnsandboxedCommands: true`**：关掉它模型连申请都发不出去，
  跨目录的临时命令只能靠切档。开了之后沙箱拒绝 → 模型重试 `dangerouslyDisableSandbox`
  → 用户看到审批卡（实测能跑通）。
- **「工作区内修改」额外放行临时区**（`AllowWrite: ["/tmp", "/dev/shm"]`），对齐 dsh 的
  `workspace-write`（它允许「工作区根 + 受支持的额外目录 + 后端承诺的临时区域」）。
  不放开的话，模型写 `/tmp/xxx.sh` 跑一次性脚本会被沙箱拦下、再走「申请跳出沙箱」的
  审批，而那类写入本来就不该问人——实测这是误报的主要来源。
  **只放公共临时区，不放进 `~/.cache` / `~/.npm`**：那是 claude 自己的 HOME，开放写
  等于让它能改自己的配置与转录，收益不值这个面。真正跨目录的活该用「完全权限」。
  **不做成设置项**：多一个「额外可写目录」列表就多一处要校验的路径输入。
  **「仅查看」档不能加**：它承诺「写一律失败」，再开可写目录就等于给绕过口
  （写 `/tmp/x.sh` 再执行），`manager_test.go` 钉住这一点。
- **折算必须在「发往 CLI」的那一层做，而且只有一处**：`session.ClaudePermissionMode`。
  踩过：启动时（`manager.createWith`）折算过，但**运行中切换**那条路径原样把
  `workspaceEdit` 发给了 `set_permission_mode`，于是下拉里一选就弹
  `Cannot set permission mode: must be one of acceptEdits, auto, bypassPermissions,
  default, dontAsk, plan`（用户截图）。现在 `Session.SetPermissionMode` 自己也折算，
  manager 复用同一个导出函数——两条路径不可能再漂移。
  折算的**反面**在 `manager.normalizePermissionMode`：它把空值与**认不出**的值折成
  `default`。原样透传的话，一个拼错的档位（手改配置文件、旧版本留下的别名）会让
  `--permission-mode` 直接起不来；而权限档位只是界面上的选择，为此起不了会话不值得。
  两个组合档必须原样保留，它们要在 `Info` / 元数据里如实记着。
- **CLI 报回来的原生值要能折回界面档位**（`resolveReportedMode`）：切到「仅查看」时
  发出去的是 `dontAsk`，CLI 的 `system/status` 也只会报 `dontAsk`。原样抛给前端的话，
  下拉会在切完之后从「仅查看」变成「不询问」——同一件事被拆成两个名字。所以
  `Session` 记一份 **`requestedMode`（折算前的意图）**，只在「报回来的值正好等于
  上一次请求的折算结果」时折回意图那一份；其它来源（模型 ExitPlanMode、远端切换）
  报的是真事实，原样用。
- **运行中切档只改「工具按哪一档判」，不改沙箱**：sandbox 是**进程启动参数**
  （`--settings`），CLI 没有改它的控制请求。实测：以 `acceptEdits`+沙箱启动、
  中途切 `dontAsk`，工作区内 Bash 写文件照样成功（沙箱没重配）。
  **所以界面上的做法是「切档就重开当前这条会话」**（`store.switchPermissionModeAndRestart`）：
  先 `set_permission_mode`（让工具判定立刻对），**等档位写进 `conversations.json`**
  （`PATCH /api/conversations {permission_mode}` 的回包），再 `restartSession` 那一条
  让沙箱按新档位重新推导。**不能睡一觉就去重开**：后端 `handleCreateSession` 里
  记录优先于请求，而 WS 那条落盘要等 CLI 回包（最长 `ModeTimeout` = 10 秒），
  「发完命令 → 150ms → DELETE/POST」是一场竞速，输了就重开出一个旧沙箱配置的进程
  而界面写着新档位。写记录失败**不要重开**（重开出来一定是旧档位）。
  - **只重开当前这条**，不要重启所有存活会话：档位是逐对话的，在 A 里切档不该把
    B 里正在跑的一轮打断；别的对话下次被拉起时按它自己记录的档位起。
  - **当前这条没有存活进程时不弹窗**：没有进程要重开，弹出来只是问了个不用问的问题。
    判据是「**这一条**在不在跑」（`sessions.some(x => x.id === activeId)`），
    不是「有没有任何会话在跑」。
  - 触发重启的判据不是「档位名变了」，而是 **`sandboxProfile` 指纹变了没有**
    （`readOnly`=denyWrite / `workspaceEdit`=sandbox / 其余=none）——「计划 → 完全权限」
    两者都不带沙箱，发个控制请求就够，不该打断一轮。
- **「当前选中哪一档」必须读这条对话自己的记录**（`conversation.permission_mode`），
  不是 `settings.permission_mode`（那是**新建**时用哪一档的全局默认，两者本来就允许
  不同）。用错来源会在「在 A 里选仅查看、全局默认是别的档」时折不出来，
  `Select` 拿到一个列表里没有的 value —— **菜单不显示选中项**（用户截图报的正是这个）。
  三个消费方都要走同一条链：`ChatPane` 的取值、store 里 `session.snapshot` 与
  `session.state` 的折回、以及 `setPermissionMode` 的乐观更新（它要同时改
  `conversations` 里那条的 `permission_mode`，不然刷新后回落）。
  **最后还要按当前可用那一套集合回落一次**（`resolvePermissionMode`）：关掉沙箱之后，
  老对话记录里可能仍是 `workspaceEdit` / `readOnly`，菜单里已经没有它们——不回落的
  话下拉一个选中项都不显示。回落只影响显示，不回写记录（重新打开沙箱后那条对话
  仍按它原来那一档起来）。
- **档位要落进 `conversations.json`**（`Record.PermissionMode`）：否则「切了仅查看 →
  空闲回收 → 重开」会退回全局默认，中间那一步静默失效、界面上什么都没变。
  三个写入点：① 有活进程时 `Session.SetPermissionMode` 成功之后（WS 的
  `permission_mode` 分支）；② **没有活进程时**前端 `PATCH /api/conversations
  {permission_mode}`（那时没有 control_request 可发，只剩记录这一条路）；
  ③ 分叉时把原对话的档位一起记到新对话上。
  读取点是 `handleCreateSession`——记录里有就用记录里的，为空（老对话）才用请求里的，
  与 `Record.Mode` 同一条规则。**其余「按同一 id 重新拉起进程」的路径也要走
  `conversationPermissionMode`**：改代理后的批量重启、定时任务投递、MCP 回调把被回收
  的会话拉起来、启动预热——漏一处那条路径就会把档位换回全局默认。
  PATCH 的取值要过 `manager.IsValidPermissionMode`：认不出的值落盘之后，下一次拉起
  进程要么被静默折成 default（用户以为自己选了「仅查看」），要么让会话起不来。
  它**不推** `conversations.changed`（切对话就会改它，不值得让所有连接重扫转录）。
- **切换沙箱开关会重启所有存活会话**（`POST /api/sandbox/config` →
  `gateway.handleApplySandbox` → `restartAllSessions`）：沙箱是 claude 的**进程启动
  参数**（`--settings` 的 sandbox 段），没有控制请求能改它。只写盘的话界面上写着
  「关闭」而正在跑的那几条照样免审批执行命令，权限菜单也已经掉回原生那套档位——
  屏幕和进程说的相反，比少一个功能更糟。
  - **不要把它做成 `PUT /api/settings` 的一个字段就完事**：那条路是所有设置页共用的，
    改个字号、改个语言不能顺手重启会话。这条单独的接口与改代理（`handleApplyProxy`）
    共用 `restartAllSessions`：同一个 id、模式与档位都跟着对话记录走（约定 16 与 4.24）。
  - **前端要二次确认**（`CliSettings.changeSandbox`，与对话里切档位、改代理同一套）：
    确认框说清「会重开几个会话、这一轮会被中断、对话记录保留」。**一条会话都没在跑时
    不问**——没有进程要重开，弹出来只是问了个不用问的问题。
  - **部署页「安装」成功后也走这条路**（`store.installSandbox` → `applySandbox`）：
    用户的意图是「我要用这个功能」，但「安装」本身不暗示可以打断手上的活，所以有
    会话在跑时同样先问一句；取消就只留着依赖装好、沙箱仍关着。
  - 接口里 `restart` **缺省就是重开**（指针，nil = 重开），显式 `false` 才是只保存：
    这条接口存在的理由就是「开关必须落到进程上」，漏传字段的调用方应该得到正确行为。
    打开前会真的探测一次依赖——缺 bwrap 时 CLI 拒绝启动，落成 true 等于让下一次新建
    会话直接失败。
- **沙箱开关与默认权限要一起改**（后端 `handleApplySandbox` 用同一个 `Apply` 落下两个
  字段），但**只收敛落在另一套里的档位**（`manager.ResolveDefaultPermissionMode`，
  前端 `resolvePermissionMode` 的镜像）：两套共有的 `plan` / `bypassPermissions` 是
  用户显式选过的，切一下沙箱就被换掉等于吃掉他的选择（截图报过）。只剩另一套里才有
  的档位才回落——开 → `workspaceEdit`，关 → `default`。
  不收敛的话，关掉沙箱后默认权限里躺着 `workspaceEdit`，它不在那一套集合里，
  下拉只能显示回落值，而下次新建会话仍按那条记录起（沙箱已关，成了「工作区内修改
  却没有沙箱」的怪档）。**回落值也不该是「列表第一项」**：那会把「仅查看」当默认，
  新对话一开就写不了文件。
- **两套档位跟着开关走**（`lib/permissionModes`）：
  - 开（默认）：仅查看 / 工作区内修改 / 计划 / 完全权限；
  - 关：默认 / 接受编辑 / 计划 / 不询问 / 完全权限（= 原生那几档）。
  原生 `default` / `acceptEdits` 在开启那套里**不出现**：它们在 Bash 上照样逐条审批，
  与「工作区内修改」摆在一起只会让人以为「接受编辑」就是免审批。
  **计划两套都保留**：它有 `ExitPlanMode` 的专用 UI（`PlanCard` + 审批面板渲染整份
  计划），删掉那套界面就废了，语义也不与别的档重叠。
- **档位集合变化时当前值可能不在新集合里**（关掉沙箱后默认值仍是 `workspaceEdit`）：
  下拉一律走 `resolvePermissionMode` 回落第一档，否则会显示一个列表里没有的项。
- **`settings.sandbox_enabled` 是 `*bool`**：nil = 老配置没这个字段 → 按开启处理。
  用普通 bool 的零值会把「没配过」和「用户显式关掉」混成一个，升级之后所有人都会发现
  沙箱被悄悄关了。`Public` 里回的是确定的布尔值。
- **沙箱会在工作区根挂 37 个只读哨兵**（`.bashrc` / `.gitconfig` / `.mcp.json` /
  `.npmrc` / `.pre-commit-config.yaml` …，都是 `crw-rw-rw- 1,3` 即 /dev/null），
  这是 claude 的 mandatory write protection，`filesystem.allowWrite` / `credentials.files`
  都关不掉；只有 `filesystem.disabled: true` 能消，而那会把工作区外的只读保护一起关掉。
  后果：沙箱内 `git status` 多一串 `?? .bashrc`，**`git add -A` 直接失败**
  （`error: .bash_profile: can only add regular files`）。`git add <具体文件>` 正常。
  这是**保留沙箱开关**的理由，也是「完全权限 / 关沙箱」两档存在的实际价值。
- **依赖 bubblewrap，而它由本应用托管（`internal/sandboxbin`）**：缺 bwrap 时 CLI 会
  **拒绝启动**（`Sandbox required but unavailable`），所以启动时探测一次，
  **没有就把 `sandbox_enabled` 自动关掉并记一条日志**（幂等：已经关着就不写盘）。
  界面靠 `settings.sandbox_enabled` 与 `GET /api/sandbox` 各说一半：
  开关是用户的选择，探测是环境的事实，两者要能同时表达「开着但用不了」。
  **提示分两层，别混**：
  - **常驻横幅**在对话页顶部（`ChatPane`，与「MCP 未连接」那条同形态）——只要
    `sandbox.available === false` 就渲染。「工作区内修改这个档位怎么没了」是用户每次
    进来都要面对的事实，而 toast 会消失。
  - **toast 只是「刚探测到」的回执**：`loadSandboxStatus` 里 `prev` 为空（本次页面
    生命周期第一次拿到状态）时弹一次。**不要用 localStorage 去重**——那样第一次弹完
    就再也不提，而这件事需要一直可见。
  菜单档位也走 `sandboxModesUsable`（开关 **且** 依赖可用），只看开关的话缺 bwrap 时
  会摆出「工作区内修改」，而那个会话里命令照样逐条审批。
- **`failIfUnavailable` 恒为 false**：托管目录被删、bwrap 跑不起来时退回「沙箱不生效、
  命令逐条审批」，实测仍然弹审批（**不会静默全放行**），比整个会话起不来好。
- **`bwrapPath` 只认 managed settings**（用户级 settings 与 `--settings` 都不生效，实测），
  所以唯一可靠的注入方式是把它放进子进程的 `PATH`（`process.PrependPath`，
  `manager.SetExtraPathDirs` 现读，装完不必重启进程）。**插在最前面**：系统里可能有
  一份跑不起来的旧 bwrap。
- **deb 用 Go 自己解、只调系统的 `xz`**：`.deb` 是 ar 归档（60 字节固定头 + 数据、
  偶数对齐），格式简单到不值得依赖系统的 `ar`——**精简系统上常常没有它**。
  内层 `data.tar.xz` 才需要外部命令：Go 标准库没有 xz，而引纯 Go 的 xz 库会破零依赖约定。
  `xz` 是 Debian 基础包，依赖只有 liblzma。
  **ar 的长度字段是左对齐右补空格**，用 `TrimSpace` 两向容错——手造归档可能补在左边。
- **下载必须带 `User-Agent`**：实测 USTC 镜像对**空 UA** 直接回 403（curl 默认有 UA，
  所以从终端看不出来），而 Go 的 `http.Client` 不发 UA 时请求头里就没有这一项。
- **装完先跑一次 `--version`**：架构不对、缺动态库、文件被截断都在这里暴露。
  「文件存在但跑不起来」正是最容易被误判成可用的情形，而它的后果是每个会话都起不来。
- **安装是同步接口**（`POST /api/sandbox/install`）：bwrap 只有 47KB，下载 + 解包 +
  自检实测 0.14 秒。为它摆一套后台任务 + 进度轮询不划算，同步返回还能让界面一次拿到
  最终结论——所以也没有 phase/进度状态可报（`sandboxbin` 里没有 `Phase*` 常量，
  别照着内置浏览器那套补回来，那是几 MB 的下载才需要的）。装成功之后
  `store.installSandbox` 顺手把开关**和默认权限**一起打开——用户点「安装」的意图
  就是「我要用这个功能」，而两套档位的默认值不是同一个名字（开 → `workspaceEdit`），
  只改开关会让新建会话仍按 `default` 起、每条命令照样逐条审批。
  **但那条路走的是 `applySandbox` 而不是 `saveSettings`**（沙箱是启动参数、要重开
  存活会话，见上面「切换沙箱开关会重启所有存活会话」）；有会话在跑时先确认，
  取消就只留着依赖装好、沙箱仍关着。**本来就是开着的时候（点的是「重新安装」）
  装完就到此为止**：开关没变、没有进程需要重开，再走一次只是白打断一轮。
- **落盘要「同目录临时文件 + rename」，而且自检在 rename 之前做**：`bwrap` 可能正被
  一个在跑的会话用着，直接 `os.WriteFile` 到目标路径会得到 `text file busy`
  （用户点的恰恰是「重新安装」）；自检不过也不该让 dst 指向一份跑不起来的二进制
  ——那会把「已经装好的那份」顶掉。
- **deb 必须校验 SHA-256 且下载有体积上限**（`debSHA256` 按架构列表 + `maxDebBytes`
  32MB）：与 claudebin 的 `dist.integrity` 同一条口径——镜像都是第三方，「能下载」不等于
  「可信」，而这个包解出来的是一个**会被 claude 用来隔离命令**的可执行文件。
  没有上限时，一个被换掉的镜像或一条返回在线视频的错误路由能把 NAS 磁盘写满，
  而这条路径由界面按钮触发、没人在旁边盯进度条。
  **升级 `bwrapVersion` 时摘要表要一起改**，`TestVersionAndDigestsStayInSync` 会挡住
  只改一个的情况——否则失败会推迟到用户点「安装」之后才发生。

## 5. 命令速查

```bash
make dev                 # 开发构建 → bin/ccweb
make release V=1.0.0     # 发布构建（-s -w）
make diag                # 取证版：不压缩 + sourcemap（排障用，别发布，见 frontend/AGENTS 6.2）
make test                # 后端 + 前端全部测试
make vet && make fmt
make clean

# 调试模式（临时排障，见 4.25）：只绑回环、免访问密码，端口随机并打印在启动日志里
./bin/ccweb --debug                    # 127.0.0.1:随机端口
./bin/ccweb --debug=127.0.0.1:8080     # 指定端口
CCWEB_DEBUG_ADDR=127.0.0.1:8080 ./bin/ccweb
curl -s http://127.0.0.1:8080/_debug | jq .

# 单独跑
cd backend && go test ./...        # 需要 GOCACHE 可写，Makefile 已处理
cd frontend && npx vitest run
cd frontend && npx tsc --noEmit
```

**验收一律走 `make test` / `make vet` / `make test-frontend`，不要手拼带
`GOCACHE=…` 前缀的复合命令。** 两个理由，都不是风格问题：

- `Makefile` 第 20 行已经设了 `GOCACHE ?= $(ROOT)/.gocache` 并在 build 里 mkdir，
  手写前缀是在重复解决一个已经解决的问题——而默认的 `go env GOCACHE` 指向
  claude 的 HOME（`/vol1/@appdata/ClaudeCode/claude/.cache/go-build`），**工作区外**，
  沙箱里是只读的，绕不过去；
- 那种「`cd … && VAR=… go vet … | head; VAR=… go test … | tail`」的形状**不命中
  命令沙箱的自动放行**（`autoAllowBashIfSandboxed` 不是「沙箱内就跑」的通行证），
  于是测试阶段会一条接一条弹审批。`make test` 是单条命令，实测不弹。

`make test` 会让两边都跑完再汇总失败：写成 `test: test-backend test-frontend`
的话 `make` 遇错即停，后端一有失败（本机 `internal/trimapi` 因沙箱里创建不了
unix socket 而失败）前端两千多个用例根本不会跑。

## 6. 修改前自查

- [ ] 提交是否落在**当前分支**（`master`）？没开分支、没建 worktree（约定 18）。
- [ ] 是否新增了硬编码路径 / 端口 / 前缀？
- [ ] 新 HTTP 路由是否挂了鉴权？WS 是否校验 token？鉴权判定是否用了 `channelOf(r)`（而不是写死通道）？
      **新增的路由会不会被调试通道（`/_debug` 那种 mux 外的路径）绕过鉴权？**
      调试通道免的是访问密码，不是令牌——别把需要凭据的东西挂到它上面（见 4.25）。
- [ ] 改动 `protocol` 后是否同步了 `session` 与前端 `transport/types.ts`？
- [ ] 新增的提供商 / 预置是否真的是 **Anthropic 兼容端点**？别把「能拉到模型列表」
      当成「能对话」（见 4.22）；也不要重新引入任何形式的协议选择器。
- [ ] 新增工具卡片是否注册进 `ToolCardHost`，且未删除兜底？
- [ ] 碰了 MCP 的请求头 / 凭据？列表接口是否掩码（`maskMcpHeaders`）、保存时是否把掩码
      还原成真值（`restoreMcpSecrets`）？密钥不能原样回给浏览器（见 4.12.2）。
- [ ] 新增了官方连接器？`frontend/src/lib/mcpConnectors.ts` 与
      `backend/internal/gateway/connectors.go` 的名单是否同步？两侧对不上时表现是
      「装上了但每次调用都弹审批」，不会报错。
- [ ] 流式路径是否仍满足「替换而非追加」？
- [ ] 对话恢复是否用稳定 UUID `--resume`？空对话/归档/删除是否会被误恢复？
- [ ] 是否新增了会被静默吞掉的 `system/*` 子类型？只有结构化字段（`api_retry`、`hook_response`、
      `status` 的压缩态）的那些**必须显式接**，否则就是「界面毫无反应」的一类 bug。
- [ ] 转录回放是否过滤 sidechain/meta，并保留原始时间戳？被截断（20k 行 / 16MB）时有没有提示？
- [ ] 动手碰 `user` 行/用量/标题的地方，是否也挡了**压缩后的续接提示**
      （`isCompactSummary` / `isVisibleInTranscriptOnly` / 正文前缀，见 4.7）？
- [ ] 新增「进行中」类提示时是否配了**收尾**（`clearOngoing`）？会不会压缩/命令结束后
      永远挂着一条「正在…」？
- [ ] 新增「还在等某个状态自己变好」的提示时，那个状态**有没有可能永远不会出现**？
      `conns[sid]` 缺席（`idle`）不是「正在重连」——cwd 未授权时进程压根没起来，
      界面要如实说原因并给入口（`store.blocked` + `ChatPane` 的黄条，见 frontend/AGENTS.md）。
- [ ] 新增会让 CLI 长时间不出声的操作（压缩、hook、本地命令）时，是否也进了
      `lib/localWork`（前端）与 `Session.LocalBusy`（后端）？否则界面会把它误报成
      「上游 Ns 没有响应」（见 4.7）。
- [ ] 新增右侧栏路由是否过了 `authorizedCwd` / 路径围栏？raw 预览是否仍在白名单？
- [ ] 右侧栏标签切走、收起整条侧栏时是否都只隐藏不卸载（终端 PTY 不能被杀）？Git 是否仍只 pull？
- [ ] 终端是否仍走二进制帧、多开时每个标签各自一条 WS？
- [ ] 改动了待发送队列的投递时机？确认仍然只有「正常结束的 result」触发自动发送（中断/报错不发）。
- [ ] 新增了全局快捷键？键位是否落在 `Mod+Alt+` 一族（不要用 `Mod+字母` / `Mod+数字` /
      `Mod+Shift+字母`，浏览器与飞牛宿主占掉了）？是否同时进了速查面板（否则「有这个键、
      没人查得到」）？会不会在输入法组合期 / AltGr / 终端里误触发（见 4.26）？
- [ ] 动了权限档位？新增的档位是否同时改了 `backend` 的 `sandboxFor` /
      `claudePermissionMode` 与前端 `lib/permissionModes` 的两套集合？沙箱的自动放行
      **只管 Bash**，Write/Edit 仍由权限模式判定——别以为配了沙箱就什么都不问了（见 4.27）。
      沙箱缺失时的降级路径（`failIfUnavailable: false`）是否仍然弹审批而不是全放行？
- [ ] 是否补了测试（纯函数优先，组件用 Testing Library）？
- [ ] `make test` 与 `npx tsc --noEmit` 是否都通过？
- [ ] 排查「偶发白屏 / React #185」时，是否改用 `make diag` 取证版拿可读栈？
      生产包的栈只有 `index-abc.js:2626:7`，看不出是哪个组件；兜底页上的
      「复制诊断信息」带构建标识与调用栈（见 frontend/AGENTS 6.1 / 6.2）。
      **取证版不要发布**：16M 产物 + `.map` 里有完整源码，而后端把 `assets/*`
      缓存成 immutable 一年。

## 7. 与社区项目的关系

参考过 `sugyan/claude-code-webui`（MIT）与 `wbopan/cui`（Apache-2.0）的**设计意图**
（消息分类、工具卡片分级展示、审批面板层级）。两者都是 React 且已归档，
协议版本也停留在旧格式（`patterns: ["Bash(ls:*)"]`），因此**没有复用其代码**；
本项目的前端是 React 19 + TS + Tailwind v4 重新实现。

右侧栏的 Git 面板参考了 `omdsh-dev/DSH-better-sidebar`（**MIT**）的交互与命令安全规则，
`backend/internal/gitctl` 与 `frontend/src/lib/workspace.ts` 是基于其思路的 Go/TS 重写；
MIT 许可与版权声明见 `THIRD_PARTY_NOTICES.md`。内置终端使用 `@xterm/xterm`（MIT）做渲染，
PTY 由本项目用 Linux ioctl 自行实现。

`siteboon/claudecodeui` 是 **AGPL-3.0**，只可观察交互，**不得复制其代码或结构**。
