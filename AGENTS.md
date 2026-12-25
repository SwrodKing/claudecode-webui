# AGENTS.md — 项目总览

把本地 `claude` CLI 包装成可视化 Web 控制台：**单 Go 二进制**（前端产物 `go:embed` 打进去），
后端**常驻 claude 子进程**，经 `--input-format/--output-format stream-json` 双向 NDJSON 通信；
主对话区全部结构化渲染（消息流 / thinking / 工具卡片 / diff / 审批面板），不做终端模拟。

- 功能总览与分层架构图：[docs/architecture.md](docs/architecture.md)
- 子目录规范：[backend/AGENTS.md](backend/AGENTS.md)、[frontend/AGENTS.md](frontend/AGENTS.md)
- 「踩过的坑」按功能域拆在 [docs/pitfalls/](docs/pitfalls/)（见下面第 2 节索引）：
  每一条都已在代码里修好——**别改回去**。改到对应功能域前先读那份文件。

部署约定：**只部署 `ccweb` 本身**。`claude` 不随包分发、也不回退 PATH、也不接受环境变量覆盖：
只能由「设置 → 部署」从 npm 平台包按版本下载到
`CCWEB_DATA_DIR/claude/versions/<版本>/claude`，面板里切换生效版本。

---

## 1. 不可破坏的约定

1. **入口只有两条：unix socket 与一个 TCP 端口**。不要再加第三个监听端口或让 TCP 也挂 baseurl：
   TCP 通道固定根路径、无前缀；unix 通道固定 `CCWEB_BASEURL`。两条通道的凭据规则见
   `internal/authz`（TCP 必须用访问密码登录换会话令牌，unix 免密）。
   **唯一的例外是调试通道**（`--debug` / `CCWEB_DEBUG_ADDR`，
   见 [docs/pitfalls/debug-mode.md](docs/pitfalls/debug-mode.md)）：它是**排障用**的第三条监听，
   不参与设置页、不随端口开关变动，三条约束缺一不可——**只绑回环**、**只在显式开启时存在**、
   **免访问密码但仍校验 `CCWEB_AUTH_TOKEN`**。不要把它做成「第二个可配置端口」。
2. **路径全部来自环境变量**（`CCWEB_*`）。禁止硬编码 `/tmp`、`/var/apps` 之类。
3. **baseurl 在运行期决定**。前端资源用相对路径，`index.html` 由后端注入 `<base href>`；
   前端任何请求必须走 `runtimeBase()` / `apiUrl()` / `wsUrl()`。
   **TCP 通道（前缀为空）也要注入 `<base href="/">`**：SPA 路由可能不止一级
   （`/oauth/mcp/callback`），没有 `<base>` 时相对资源按文档地址解析、全部 404、整页白屏。
4. **`--permission-prompt-tool stdio` 不能删**（`process.Args`）。删了之后需要审批的工具
   会被 fail-closed 静默拒绝，前端永远收不到 `can_use_tool`。
5. **`initialize` 必须由客户端先发**，且要在进程启动后立刻发。顺序错了会死锁。
6. **控制响应不得阻塞读循环**。`session.handleLine` 里的写操作一律走 `writeAsync`：
   入队就返回，不等 ack（队列满直接 `Close`，绝不把读 stdin 卡死在写不进去上）。
   串行化由独立的 `writeLoop` 保证（`writeNow` 里 `wmu` 加锁）。`writeLine` 是
   「要拿到写入结果」的版本，只能用在读循环**之外**的地方。
   **写本身有 10 秒超时**（`session.WriteTimeout`）：Linux pipe 不支持 `SetWriteDeadline`，
   所以在 goroutine 里写、主流程等结果或超时；超时按「会话不可用」处理。
7. **未实现的控制请求子类型必须回 `unsupported_request`**，不能让 CLI 干等。
8. **鉴权按通道区分，且端口访问默认关闭**。新增 HTTP 路由要挂 `s.authed`；WS 必须校验 token。
   环境变量 `CCWEB_AUTH_TOKEN` 两条通道都校验；端口访问开启后，TCP 通道必须登录
   （`POST /api/auth/login` 用访问密码换会话令牌，unix socket 是本机可信入口、免密）。
   密码只存 PBKDF2 摘要，**任何接口都不得回传密码、摘要或把密码当令牌**。
   `/api/info` 的 `auth_required`/`auth_mode`/`channel` 必须按本次请求的通道回答，不能给全局答案。
9. **日志只在异常/失败时输出**。不要加启动横幅、例行生命周期日志。
10. **不提交构建产物**：`bin/`、`frontend/dist/`、`embed/assets/`、`.gocache/` 等见 `.gitignore`。
11. **会话 cwd 必须在授权目录内**。`POST /api/session` / `/api/session/ensure` 都走
    `ensureCwdAuthorizedReal`（先 `EvalSymlinks`，再 `ensureCwdAuthorized`）。后者放行的
    是 **`workspace.Allows` 或「正好等于 `CCWEB_PROJECTS_ROOT` 这个根目录」**——即
    PROJECTS_ROOT 确实是一条例外，但它只豁免根目录本身、不豁免它下面任意子目录。
12. **恢复对话用 `manager.ResumeWithModel`**（`Resume` 只是它的薄包装），不要用
    `Ensure`/`Create` 造新会话。**去重不在 Resume 里**：`ResumeWithModel` 只做「已在跑就
    返回现有 info」，真正的串行化在 `createOnce`（跨入口用 `"id:"+id` 键，按目录兜底用
    `"cwd:"+abs`），所以新增起进程的入口要复用这两个键、别自己加锁。
    `POST /api/session/ensure` 与 `Manager.Ensure` **目前没有前端调用方**
    （`store.ensureSession` 是前端本地逻辑，不是这个接口），只剩单测在打，属待清理残留。
    **后端没有启动预热**：`CCWEB_AUTO_START` 与 `main.go` 那个预热块已删，别加回来。
    唯一的例外是**新建后还没发过消息、claude 那边没有转录**的对话：它走
    `manager.StartFresh`（同一个 UUID 作 `--session-id`），id 不变、`--resume` 不参与。
    **前端只在「发消息」时才发起这次 resume**：`openConversation` 只回放转录、不发
    `POST /api/session`（打开是「看」不是「跑」，否则每点开一条历史对话就 spawn 一个
    常驻进程）。起进程的入口只有 `store.startSession`（发送时、侧栏菜单的「启动进程」）
    与 `store.restartSession`（侧栏菜单的「重启进程」）。
13. **右侧栏的所有路径都必须过授权**。`/api/fs/*`、`/api/git/*`、`/ws/terminal` 都先校验
    `cwd` 在授权目录内；相对路径解析符号链接后仍要留在工作区内。原始字节预览只放行
    图片/PDF 白名单，并带 `CSP: sandbox`——不要让工作区的 HTML/SVG 以同源页面执行脚本。
    **唯一的例外是工作区外只读预览那一组**（`/api/fs/host-read` / `host-raw` / `host-blob` /
    `host-download` / `host-office` / `host-stat`）：思维链里读写的常常是 `/tmp` 下的临时产物，而**飞牛
    文件管理器只认存储卷、打不开系统盘上的路径**——把这类文件交给宿主等于打不开。它们与
    工作区内那几条**共用同一段实现**（白名单 / 沙箱 / 截断 / 大小上限一条都不放宽），差别
    只有「收绝对路径、不做工作区围栏」，边界靠 `s.authed` + 「绝对路径 / 普通文件」。
    `host-stat` 只回「还在不在 + 元数据」（不读内容、目录也算存在），是轮末改动卡剔除
    已删除文件用的；它同样只认绝对路径、挂 `s.authed`，不存在回 404。
    不要拿这个先例去放宽 `/api/fs/raw` 或新增别的免围栏接口；清单见坑库 fnos-acl。
14. **Git 只调 CLI、不经 shell**。路径参数前加 `--literal-pathspecs`，rev/hash/分支前加
    `--end-of-options`；提交沿用用户全局身份，禁止设置 `user.name/email`。
    侧栏 Git **只拉不推**（推送是对外动作，需要时用户自己开终端）。
15. **claude 二进制只能来自托管版本**。不要加 PATH / 程序同目录 / 环境变量回退：
    NAS 上经常同时存在几份 claude，"跑的是哪个版本"必须能在界面上看到、且只能由面板切换。
16. **对话 id 必须稳定**。新建会话用 UUID 作为 `--session-id`，恢复用同一个 UUID `--resume`；
    `Info.ID`、转录文件名、`conversations.json`、前端 active id 必须是同一个值。
    不要用「按 cwd ensure 一个新的」来恢复旧对话——那会造出新对话、丢掉上下文。
    **唯一的例外是 `/clear`**（claude 自己换了会话 id，见
    [docs/pitfalls/frontend-streaming.md](docs/pitfalls/frontend-streaming.md) 的 `conversation_reset`）：
    我们跟着它走，**四处一起改名**——`manager.Rename`（会话键）、`hub.Rekey`（订阅）、
    定时任务 store 的 `RekeyConversation`、`conversation.Rekey`（`conversations.json`，
    旧 id 留 `superseded_by` 墓碑）。漏任何一处都会出现「有的地方还认识旧 id」。
17. **禁止模型回退**。`settings.Env()` 固定注入 `CLAUDE_CODE_NO_MODEL_FALLBACK=1`。
    CLI 会在好几条路径上悄悄换模型（可用性回退链、consent gate 替换、拒答回退）。
    界面上写着「当前模型」就必须真的是那个模型。
    副作用（可接受）：压缩失败会明确报 `model substitution is disabled`，而不是静默换模型。
18. **本地 AI 开发禁止开分支提交**。所有改动直接提交到当前分支（`master`），
    不要 `git checkout -b` / `git switch -c`、不要建 worktree、不要开 PR 走分支流程。
    这是单人本地开发。注意这与「AI 默认先开分支」的通用习惯相反——那条习惯**不适用于本仓库**。
19. **改完代码不许直接提交**。交给人看过 diff 之后再动 `git commit`。
    具体做法：改完 → 跑 `make test` / `make vet` → 把改动清单与验证结果**报给用户**，
    由用户明确同意（"提交" / "commit"）之后才提交。用户没说就停在「改动完成」这一步。
    这条覆盖任何「顺手提交一下」的冲动：**提交是对用户工作区的写操作**，而 AI 看到的
    `git status` 只是快照——用户在别处可能还有未完成的手工改动、正在切的分支、
    或者只是想让改动先放着。实测代价很高：曾经在未给看 diff 的情况下直接提交过一轮
    分叉功能，用户当场指出「修改也没审核就提交了」，只能 `git reset --soft HEAD~1` 撤回。
    「简单审查」也不等于「允许提交」——审查完仍然要等一句明确的同意。
    例外只有：用户在同一条消息里既要求改又要求提交（那才算授权）。

## 2. 坑库索引（docs/pitfalls/）

每个文件覆盖一个功能域。**改到哪个域就读哪个文件**；文件内的条目都带「为什么」与回归路径。
文件内互相引用用 4.x 编号链接（编号沿用拆分前的章节号，历史提交与 git blame 仍可对照）。

| 文件 | 覆盖域（原 4.x） |
|---|---|
| [protocol-approval.md](docs/pitfalls/protocol-approval.md) | 协议时序 4.1 · 审批链路 4.2 · 模型提问 4.2.1 · CLI 撤回审批 4.2.2 · keep_alive 4.2.3 · 跨对话审批提示 4.2.4 |
| [persistence-replay.md](docs/pitfalls/persistence-replay.md) | Go 侧坑 4.3 · 对话持久化 4.4 · 转录保留期 4.4.2 · WS 重连补事件（sync/replay）4.4.1 |
| [sidebar-terminal.md](docs/pitfalls/sidebar-terminal.md) | 右侧栏 / 终端 / Git 面板 / 文件预览 4.5 |
| [fnos-acl.md](docs/pitfalls/fnos-acl.md) | 工作区 ACL 4.6 · 从飞牛选择文件 4.6.1 · 已授权目录 4.6.2 |
| [frontend-streaming.md](docs/pitfalls/frontend-streaming.md) | 前端流式渲染 / system 帧 / 用量 / 主题 / 代码块 / `/clear` 换 id 4.7 |
| [subagents.md](docs/pitfalls/subagents.md) | 子代理（Agent / Task 工具）4.8 |
| [claudebin-skills-mcp.md](docs/pitfalls/claudebin-skills-mcp.md) | claude 版本管理 4.9 · 技能管理 4.10 · MCP 管理 4.11 |
| [search-browser-oauth.md](docs/pitfalls/search-browser-oauth.md) | 内置搜索 4.12 · 网页直连抓取 4.12.3 · MCP 页头 4.12.1 · 远程 MCP OAuth 与官方连接器 4.12.2 |
| [plugins.md](docs/pitfalls/plugins.md) | 插件管理 4.13 |
| [queue-interject.md](docs/pitfalls/queue-interject.md) | 插话 / 待发送队列 4.14 |
| [access-auth.md](docs/pitfalls/access-auth.md) | 端口访问 / 密码摘要 / 登录会话 4.15 |
| [mention-tasks.md](docs/pitfalls/mention-tasks.md) | `@` 文件引用 4.16 · 任务清单 4.17 |
| [conversations-sync.md](docs/pitfalls/conversations-sync.md) | 跨设备列表同步 4.18 · 归档挡活跃 4.18.1 |
| [session-pool.md](docs/pitfalls/session-pool.md) | 常驻会话数 4.19 · 空闲回收 4.19.1 |
| [schedule-titles.md](docs/pitfalls/schedule-titles.md) | 自动化任务 4.20 · 会话标题 4.21 |
| [providers.md](docs/pitfalls/providers.md) | 提供商没有「协议」选项 4.22 |
| [browser.md](docs/pitfalls/browser.md) | 内置浏览器 4.23 |
| [session-modes.md](docs/pitfalls/session-modes.md) | 会话模式（标准 / 极简）4.24 |
| [debug-mode.md](docs/pitfalls/debug-mode.md) | 调试模式 4.25 |
| [shortcuts.md](docs/pitfalls/shortcuts.md) | 应用级快捷键 4.26 |
| [sandbox.md](docs/pitfalls/sandbox.md) | 命令沙箱与权限档位 4.27 |
| [office-preview.md](docs/pitfalls/office-preview.md) | Office 预览（引擎 / 内置解析器）4.28 |
| [runtime.md](docs/pitfalls/runtime.md) | 托管语言运行时（node / python）4.29 |
| [bots.md](docs/pitfalls/bots.md) | IM 机器人（钉钉 Stream / 飞书长连接 / QQ 网关长连接 / Telegram 长轮询、凭据错误判定、IM 侧审批、入站图片与文件、BOT 页展示） |

前端侧的 41 条规则按主题拆在 [frontend/docs/pitfalls/](frontend/docs/pitfalls/)（8 份文件），
索引表在 [frontend/AGENTS.md](frontend/AGENTS.md) 第 2 节。**改到前端哪个域就读哪份**，别只看这一张表。

几条横切的高频规则（在任何域都可能碰到）：

- **协议时序**：先 `initialize` 才有输出；`request_id` 位置不对称（`control_request` 顶层、
  `control_response` 在 `response.request_id`）；`stdin` 不能关。见坑库 protocol-approval。
- **审批是会话级状态**：`can_use_tool` 群发给所有连接，回包/撤回要广播
  `permission.resolved` 让其他设备撤卡。见坑库 protocol-approval。
- **转录回放过滤 sidechain / meta / 压缩续接提示，并保留原始时间戳**。
  前后端有同一规则的两份镜像时（`isTaskNotification` / `isImageAnnotation` /
  `localWork` / `wakeSummaryFor` 等）**两边都要改**。见坑库 persistence-replay 与
  frontend-streaming。
- **轮末是两张卡**：改动（`+N −N`，为 0 的一侧不显示、新建带标）与交付
  （Office/图片/PDF，只认模型声明的 `present_files`）。别合并，也别按扩展名猜交付。
  见坑库 frontend/docs/pitfalls/conversation-flow.md 规则 42。
- **「进行中」的提示必须配收尾**（`clearOngoing`），「还在等某状态」的提示要问
  「那个状态会不会永远不出现」。
- **实时流里会造出「刷新之后就消失」的东西的，就不该在实时流里造**（典型：回合进行中的
  `task_notification`、`owned_by_subagent` 的任务帧）。反过来同样成立：**实时流里正确的、
  回放里丢了**同样是 bug，症状是「刷新之后状态变了」（典型：后台子代理的通知在转录里是
  `attachment/queued_command` 的**字符串** prompt，只认数组形态就会整条丢掉、全部子代理
  变成「已停止」）。见坑库 subagents。
- **「别的设备上发生了什么」分两条通道，别只做一条**：整份列表刷新
  （`conversations.changed`，要重扫全部转录）只负责「列表里多一行/少一行/换顺序」；
  而**进程状态流转**（busy / ready / starting / closed）、标题、权限模式各走一条只带
  `{id, …}` 的单行推送（`conversation.state` / `conversation.title` /
  `conversation.mode`）。只做整份刷新的话，**第二轮及以后的回合开始时别的设备收不到
  任何通知**——侧栏那一行不转圈，用户得手动刷新（踩过）。单行推送还必须盖过在途的
  列表快照（`conversationPatches`），否则旧快照回来会把刚写上的 `busy` 盖回 `ready`。
  **`state` 回答不了「还有活在跑」**：主任务把活交给后台子代理之后 CLI 就把主会话标回
  `ready` 了，而 `live` 也不变（子代理跑在同一个进程里）。所以还有第四条单行推送
  `conversation.agents`（计数来自 `session.ActivityCounts`，与 `ArchiveBlockers`
  那两档同一份口径），前端判据收在 `lib/conversations.conversationRunning`——
  它**不等于** `sessionRunning`（后者回答「这一轮在不在跑」），别合并。
  见坑库 conversations-sync / subagents。
- **「这份数据会被别的进程写」就要盯文件，别只在写接口里广播**。自动化任务有三个写入方：
  面板 HTTP、调度循环的投递记账、以及 `ccweb mcp-ccweb` 子进程（模型建的提醒，**另一个
  进程**直接写 `schedules.json`，它没有 Hub）。只给 HTTP 接口加广播的话，「模型建了一条
  提醒」在别的设备上永远看不见。所以统一由主进程 `StartSchedulesWatchLoop` 盯文件指纹
  （mtime+size，与 `Store.reloadLocked` 同一对判据）再推 `schedules.changed`。
  **别再给调度器挂 OnChange**：两条路都推会让一次投递惊动两遍。
  前端侧还要补三处：断线重连后重拉、切回前台重拉（推送不补发）、页头留一颗刷新兜底。
  见坑库 schedule-titles。
- **模型 / 提供商 / 推理档位 / 权限档位 / 会话模式都是逐对话的**，重开任何已有对话都读
  `conversations.json` 里的记录，不能回落全局默认。见坑库 session-modes / sandbox。

## 3. 命令速查

```bash
make dev                 # 开发构建 → bin/ccweb
make release V=1.0.0     # 发布构建（-s -w）
make diag                # 取证版：不压缩 + sourcemap + React 开发构建（别发布，见 security-rendering.md 6.2）
make test                # 后端 + 前端全部测试
make vet && make fmt
make clean

# 调试模式（临时排障，见坑库 debug-mode）：只绑回环、免访问密码，端口随机并打印在启动日志里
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

- `Makefile` 已经设了 `GOCACHE ?= $(ROOT)/.gocache` 并在 build 里 mkdir，
  手写前缀是在重复解决一个已经解决的问题——而默认的 `go env GOCACHE` 指向
  claude 的 HOME，**工作区外**，沙箱里是只读的，绕不过去；
- 那种「`cd … && VAR=… go vet … | head; VAR=… go test … | tail`」的形状**不命中
  命令沙箱的自动放行**（`autoAllowBashIfSandboxed` 不是「沙箱内就跑」的通行证），
  于是测试阶段会一条接一条弹审批。`make test` 是单条命令，实测不弹。

`make test` 会让两边都跑完再汇总失败：写成 `test: test-backend test-frontend`
的话 `make` 遇错即停，后端一有失败（本机 `internal/trimapi` 因沙箱里创建不了
unix socket 而失败）前端两千多个用例根本不会跑。

## 4. 修改前自查

- [ ] 提交是否落在**当前分支**（`master`）？没开分支、没建 worktree（约定 18）。
- [ ] **有没有在用户同意之前提交？**（约定 19：改完 → 跑测试 → 报清单 → 等一句
      明确的「提交」再动 `git commit`。「简单审查」不算授权。）
- [ ] 是否新增了硬编码路径 / 端口 / 前缀？
- [ ] 新 HTTP 路由是否挂了鉴权？WS 是否校验 token？鉴权判定是否用了 `channelOf(r)`（而不是写死通道）？
      **新增的路由会不会被调试通道（`/_debug` 那种 mux 外的路径）绕过鉴权？**
      调试通道免的是访问密码，不是令牌——别把需要凭据的东西挂到它上面（见坑库 debug-mode）。
- [ ] 改动 `protocol` 后是否同步了 `session` 与前端 `transport/types.ts`？
- [ ] 新增的提供商 / 预置是否真的是 **Anthropic 兼容端点**？别把「能拉到模型列表」
      当成「能对话」（见坑库 providers）；也不要重新引入任何形式的协议选择器。
- [ ] 新增工具卡片是否注册进 `ToolCardHost`，且未删除兜底？
- [ ] 碰了 MCP 的请求头 / 凭据？列表接口是否掩码（`maskMcpHeaders`）、保存时是否把掩码
      还原成真值（`restoreMcpSecrets`）？密钥不能原样回给浏览器（见坑库 search-browser-oauth）。
- [ ] 新增了官方连接器？`frontend/src/lib/mcpConnectors.ts` 与
      `backend/internal/gateway/connectors.go` 的名单是否同步？两侧对不上时表现是
      「装上了但每次调用都弹审批」，不会报错。
      **更重要的是：那个厂商的 DCR 放行我们的回调地址吗？** 只验证「能拿到
      authorize URL」是不够的——钉钉就是这样被收进目录、又在真机授权时报
      `redirect_uri host is not in the whitelist`（只认 loopback 与自家域名，NAS
      部署下无解，12 个条目已整组移除）。判定规则见坑库 search-browser-oauth。
- [ ] 碰了 IM 机器人（`internal/bot`）？三个平台的长连接**不是同一种协议**：钉钉 Stream
      与 QQ 是「文本帧 + JSON」，飞书是**二进制帧上的 protobuf**（`pbbp2.go`，字段号写错
      不报错、只是收不到消息）。**Telegram 根本没有长连接**——它是 `getUpdates`
      长轮询（HTTPS 请求挂着），别把它当第四个 WebSocket 平台接。新平台若也发
      二进制帧，别套 `keepAlive`（它发的是 RFC 6455 控制帧，飞书回的是应用层 control
      帧，套上去只会无限重连）。
      凭据被拒必须**显式包 `ErrAuth`**，别让 supervisor 去猜错误文本（见坑库 bots.md）。
      **IM 侧审批**：群聊永远只提醒、不发按钮（任何人点一下就是一次真实授权）；
      回包必须走 `session.ReplyPermission`（抢占 + `permission.resolved` 广播）；
      按钮的 value 跟着卡片走，所以回包前要核对「这张卡是为这个聊天发的」。
      **入站媒体**：解析层只记描述（`downloadCode` / `url` / `fileKey` / `file_id`），
      字节在读循环之外取（`Supervisor.fetchAttachments` → 适配器的 `Fetcher`）；纯媒体消息
      （`Text` 空、`Media` 非空）必须能进对话，取不到的那几条要折成一句人话追加在
      正文后面，**不能静默跳过**。投递走 `PromptWithAttachments` 而不是
      `sess.Prompt(text)`，`prompt.echo` 也要带图片（见坑库 bots.md）。
      **Telegram 独有的四处**：`callback_data` 只有 64 字节（按钮上放短 token +
      服务端映射表）；429 的 `retry_after` 是「等一下」不是断线（轮询与发送都要等）；
      长度上限按 **UTF-16 code unit** 算不是 rune（emoji 占 2 个）；`api.telegram.org`
      走全局代理（`bot.SetProxySource`，见 `bot/proxy.go`）。
- [ ] 流式路径是否仍满足「替换而非追加」？
- [ ] 碰了「打开 / 新建对话」？**新对话页是草稿态**（`createSession` 不 spawn、无 id，
      首条消息才 `materializeNewChat`）。别把 `createSession` 当成「立刻起进程」用；
      `activeId === null` 要区分「用户要新对话」与「什么都没有」——靠 `ccweb-new-chat`
      标记（`openNewChatDraft` 写、`setActive` 清）。
      **首屏只恢复上次打开的那条**（未归档），恢复不出来就摆新对话页；**没有
      「回落到当前工作区最近一条」**——那会让「记忆里的对话已不存在」变成悄悄站进
      另一条旧对话（见 frontend/docs/pitfalls/conversation-flow.md）。
      发首条消息不许走 `ensureSession`（它是「打开该目录最近一条」）。
      **打开一条既有对话也不许起进程**：`openConversation` 只回放转录；`POST /api/session`
      只在 `sendPrompt` → `startSession` 里发。别把「看一眼旧对话」写成 spawn。
      历史回放期间用贴底布局（`centered` 只认 `newChat`），否则输入框会从页面正中跳到最下面。
- [ ] 改了 `/` 指令清单？内置只认 `lib/commands.PINNED_COMMANDS`
      （`compact`/`context`/`usage`/`goal`），技能继续从 CLI 回包读非 builtin 项、
      **不要静态化**。加白名单前先确认那条命令是 CLI 本地处理、且不碰会话 id / 不写盘 /
      不改 manager meta；`goal` 是唯一例外（它会真的花 token，收它只是因为界面上没有
      等价入口，且必须配 `GoalRow` 那份渲染，见坑库 mention-tasks）。
- [ ] 对话恢复是否用稳定 UUID `--resume`？空对话/归档/删除是否会被误恢复？
      改了「哪些对话进列表」的过滤（墓碑、归档、superseded）时是否**同时想过历史记录页**？
      它和侧栏读同一个接口、同一份 store 列表——只在一处挡掉，就是「用户在界面上
      再也看不到那份还在磁盘上的转录」（`/clear` 踩过，见坑库 frontend-streaming）。
- [ ] 侧栏那一行的时间/排序是否走了 `conversationTime()`（`last_message_at`）？
      拿 `last_active` 显示或排序就是把「打开历史对话 → 变刚刚 + 顶到最前」装回去
      （三条时间轴，见坑库 conversations-sync）。
- [ ] 碰了右侧栏的 Office 预览？判定是否仍走 `lib/workspace` 的 `officeRenderer`
      （唯一入口，`OfficePane` 与 `FilePreview` 共用）？引擎那一路是否仍由 **pdf.js 画
      canvas**（**不要改回 iframe + 浏览器阅读器**：Android WebView 会把引擎 PDF 的中文
      整段丢掉，也不要再靠 `navigator.pdfViewerEnabled` 检测——它在 Android WebView 上
      根本不实现）？引擎渲染时底部那条「非完整渲染」与底栏（页数 / 缺字体 / 下载）
      是否仍**都不出现**、回退内置解析时是否仍有一条解释？表格是否仍走内置解析器
      （这一条是取舍，不是没做完）？后端 `/api/fs/office` 的引擎缺席是否仍回 **503**
      （不是 500——装引擎是可选动作）？**中文字体**是否仍随引擎一起装、并仍通过
      `--font-directory` 传给引擎（不能改宿主 fontconfig：引擎的私有 fonts.conf
      明确排除宿主字体）；TTC 是否仍**抽出 SC face** 再放（直接喂 TTC 会选成日文
      变体，而三种参数都纠正不了）？见坑库 office-preview 4.28.1.3。
- [ ] 碰了轮末的两张卡（改动 / 交付）？为 0 的一方是否仍不显示、新建标记是否仍只认
      `tool_use_result.type === "create"`、交付是否仍只认 `present_files`（别按扩展名猜）？
      改动卡点开是右侧栏「本轮改动」审阅（`GET /api/session/turn-diff`，轮初↔轮末内容源），
      不是打开当前文件；git 看不见的路径靠 `turn_capture.go` 的改前捕获兜底。
      见坑库 frontend/docs/pitfalls/conversation-flow.md 规则 42。
- [ ] 是否新增了会被静默吞掉的 `system/*` 子类型？只有结构化字段（`api_retry`、`hook_response`、
      `status` 的压缩态）的那些**必须显式接**，否则就是「界面毫无反应」的一类 bug。
- [ ] 转录回放是否过滤 sidechain/meta，并保留原始时间戳？被截断（20k 行 / 16MB）时有没有提示？
- [ ] **要跑「转录清理」相关的实验？保留期一律给 3650 天**，探针用新造的文件 + 明确
      mtime；**绝不要**为了「看得见效果」把 `cleanupPeriodDays` 调小——sweep 扫的是
      全库、用跑它那个进程自己那份保留期，实测一次 5 天窗口删掉了 567 条真实对话
      （见坑库 persistence-replay 的 4.4.2）。
- [ ] 动手碰 `user` 行/用量/标题的地方，是否也挡了**压缩后的续接提示**
      （`isCompactSummary` / `isVisibleInTranscriptOnly` / 正文前缀，见坑库 frontend-streaming）？
- [ ] 动了会话标题？`conversation.Record.TitleSource` 的 `user` / `auto` 语义是否仍然成立
      （手动改名、终端 `/rename`、定时任务/分叉预设都是 pinned；自动标题只能覆盖空标题或
      `auto`）？`every-prompt` 是否仍有 revision/supersede，旧请求晚回来会不会盖掉新标题？
      标题输入是否仍按 `history.TitleMessages` 过滤、≤4096 字节、≤32 输出 token、5 秒超时
      （见坑库 schedule-titles）？
- [ ] 新增「进行中」类提示时是否配了**收尾**（`clearOngoing`）？会不会压缩/命令结束后
      永远挂着一条「正在…」？**别的设备上要能看见它开始和结束**：整份列表刷新
      （`conversations.changed`）覆盖不到「第二轮及以后的回合开始」，那要走单行的
      `conversation.state`（见坑库 conversations-sync）。
- [ ] 新增「还在等某个状态自己变好」的提示时，那个状态**有没有可能永远不会出现**？
      `conns[sid]` 缺席（`idle`）不是「正在重连」——cwd 未授权时进程压根没起来，
      界面要如实说原因并给入口（`store.blocked` + `ChatPane` 的黄条，见 frontend/docs/pitfalls/conversation-flow.md 规则 28）。
- [ ] 新增会让 CLI 长时间不出声的操作（压缩、hook、本地命令）时，是否也进了
      `lib/localWork`（前端）与 `Session.LocalBusy`（后端）？否则界面会把它误报成
      「上游 Ns 没有响应」（见坑库 frontend-streaming）。
- [ ] 新增右侧栏路由是否过了 `authorizedCwd` / 路径围栏？raw 预览是否仍在白名单？
      碰了工作区外文件（工具卡片 / 交付卡 / 改动卡里点开）？那一档走 `/api/fs/host-*` +
      `openRequest` 的 `host: true`（`FileTabPanel` 的 `host` 标志），**不要再交回飞牛宿主**——
      飞牛文件管理器只认存储卷、打不开系统盘上的路径（见坑库 fnos-acl / styles 规则 33）。
- [ ] 右侧栏标签切走、收起整条侧栏时是否都只隐藏不卸载（终端 PTY 不能被杀）？Git 是否仍只 pull？
- [ ] 碰了历史页 / 提交图？泳道布局是**前缀稳定**的纯函数（`lib/gitGraph.ts`）：
      行高是常量、悬空父提交占着泳道、颜色归属两条规则、`--topo-order` 不能换成日期序；
      `branch` 参数是完整 refname 且过 `for-each-ref` 白名单；「查看分支」不等于 checkout
      （见坑库 sidebar-terminal）。
- [ ] 终端是否仍走二进制帧、多开时每个标签各自一条 WS？
- [ ] 触屏辅助键栏（`components/right/TerminalKeybar`）的显隐判据是**有没有触屏**
      （`lib/touchLayout`），不是视口宽度（iPad 会被宽度断点判成桌面）？按键是否仍走
      `term.input`（与终端自己的输入同一条路，修饰键只有一份折算）？根节点那条**非 passive
      的 `touchstart`** 与按钮上的 `onMouseDown` 是否都还在（少了任何一条，点一下 ESC 焦点
      就从 xterm 的 textarea 上跑了、软键盘当场收起）？
- [ ] 碰了终端输入？中文能不能打进去靠的是 `lib/terminalIme` 的补发通道 + 组合期键盘守卫
      （xterm 会把某些输入法的组合提交读成空串），**不是** `@xterm/addon-unicode11`——那个
      addon 只换宽度表（实测 `中` 两边都是 2 格、只有 `😀` 从 1 格变 2 格），且依赖
      `allowProposedApi: true`。见坑库 sidebar-terminal。
- [ ] 改动了待发送队列的投递时机？确认仍然只有「正常结束的 result」触发自动发送（中断/报错不发）。
- [ ] 碰了草稿附件？**清单在 localStorage、字节在服务端**（`lib/draftAttachments.ts` +
      `lib/draftAttachmentStore.ts` + `internal/attachstore`），两个键必须是同一个
      `draftKeyFor`。搬迁/清理要三处一起动（`moveDraft` / `moveDraftAttachments` /
      `rebindDraftAttachments`，`dropDraft` / `dropDraftAttachments` /
      `dropDraftAttachmentsOnServer`）。清单里只写 `sha256:` 开头的（已在服务端的）id，
      恢复是异步的、要防「取回来时用户已经切走」（见坑库 queue-interject）。
- [ ] 新增了全局快捷键？键位是否落在 `Mod+Alt+` 一族（不要用 `Mod+字母` / `Mod+数字` /
      `Mod+Shift+字母`，浏览器与飞牛宿主占掉了）？是否同时进了速查面板（否则「有这个键、
      没人查得到」）？会不会在输入法组合期 / AltGr / 终端里误触发（见坑库 shortcuts）？
- [ ] 动了权限档位？新增的档位是否同时改了 `backend` 的 `sandboxFor` /
      `claudePermissionMode` 与前端 `lib/permissionModes` 的两套集合？沙箱的自动放行
      **只管 Bash**，Write/Edit 仍由权限模式判定——别以为配了沙箱就什么都不问了
      （见坑库 sandbox）。沙箱缺失时的降级路径（`failIfUnavailable: false`）是否仍然
      弹审批而不是全放行？
- [ ] 动了「免审批命令前缀」（`settings.BashPrefixes`）？它拼进的是 `--allowedTools`
      （会话启动参数），**只改「问不问人」不改沙箱边界**，所以**沙箱关掉时必须整份失效**
      （`BashToolRulesFor` 的门）——没有沙箱时一份 allow 规则就是「免审批 + 无隔离」，
      实测能直接写穿工作区外。预填名单里不能有 `sed`（会盖掉 CLI 自带的 `sed -i`
      危险检查），前缀里的括号/冒号/星号会拼出被 CLI 静默忽略的畸形规则；**空格也不行**
      ——`--allowedTools` 是逗号拼接的单个参数，`git status` 这种带空格的前缀在 CLI 那边会被
      切分成两条规则、结果两条都失效（见坑库 sandbox）。
- [ ] 是否补了测试（纯函数优先，组件用 Testing Library）？
- [ ] `make test` 与 `npx tsc --noEmit` 是否都通过？
- [ ] 排查「偶发白屏 / React #185」时，是否改用 `make diag` 取证版拿可读栈？
      生产包的栈只有 `index-abc.js:2626:7`，看不出是哪个组件；兜底页上的
      「复制诊断信息」带构建标识与调用栈（见坑库 [security-rendering.md](frontend/docs/pitfalls/security-rendering.md) 6.1、6.2）。
      **取证版不要发布**：16M 产物 + `.map` 里有完整源码，而后端把 `assets/*`
      缓存成 immutable 一年。

## 5. 与社区项目的关系

参考过 `sugyan/claude-code-webui`（MIT）与 `wbopan/cui`（Apache-2.0）的**设计意图**
（消息分类、工具卡片分级展示、审批面板层级）。两者都是 React 且已归档，
协议版本也停留在旧格式（`patterns: ["Bash(ls:*)"]`），因此**没有复用其代码**；
本项目的前端是 React 19 + TS + Tailwind v4 重新实现。

右侧栏的 Git 面板参考了 `omdsh-dev/DSH-better-sidebar`（**MIT**）的交互与命令安全规则，
`backend/internal/gitctl` 与 `frontend/src/lib/workspace.ts` 是基于其思路的 Go/TS 重写；
MIT 许可与版权声明见 `THIRD_PARTY_NOTICES.md`。内置终端使用 `@xterm/xterm`（MIT）做渲染，
PTY 由本项目用 Linux ioctl 自行实现。

内置搜索的免费兜底引擎（DuckDuckGo / Bing）与网页直连抓取参考了
`DDDMUC/dsh-free-search`（**MIT**）的实现思路与实测结论，Go 侧按结论重写
（`internal/search/free.go`、`internal/fetch`）；MIT 许可与版权声明见
`THIRD_PARTY_NOTICES.md`，对照表见 `docs/pitfalls/search-browser-oauth.md`。

`siteboon/claudecodeui` 是 **AGPL-3.0**，只可观察交互，**不得复制其代码或结构**。
