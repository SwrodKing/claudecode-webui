# backend/AGENTS.md — Go 后端规范

## 1. 分包即子域

每个包是一个**边界明确的子域**，只能向下依赖（见根 `AGENTS.md` 的分层表）：

```
cmd/ccweb            装配层：读配置 → 建 hub → 建 manager → 建 gateway → 等信号
internal/config      环境变量解析（唯一允许读 os.Getenv 的地方，测试除外）
internal/gateway     HTTP/WS 入口、两条通道（unix socket / TCP）、baseurl 剥离、路由、SPA、鉴权中间件
internal/wsframe     WebSocket 帧编解码（零依赖，服务端视角）
internal/hub         topic → 订阅者集合的广播
internal/atomicfile  「临时文件 + fsync + rename + 目录 fsync」原子替换一个文件（零依赖）
internal/agent/protocol   stream-json 编解码与消息构造（纯函数）
internal/agent/process    定位 claude、拼参数、净化环境、启动进程
internal/agent/session    单会话状态机（握手/轮次/审批/中断）。**同包多文件**，
                     按职责分：session.go（类型/生命周期）· session_pipe.go（写队列与读循环）
                     · session_events.go（序号/重放/epoch）· session_turn.go（prompt/插话/中断）
                     · session_stream.go（handleLine 分发）· session_permission.go（审批）
                     · session_mode.go（档位折算）· session_mcp.go · session_tasks.go。
                     拆文件不改 API、不动依赖；**不要拆成子包**——Session 有二十多个
                     带锁的内部字段，拆包就得公开它们或到处加访问器，两种都更差。
internal/agent/manager    会话池、上限、空闲回收
internal/history     转录摘要 + 按 id 回放原始事件行 + 子代理旁路转录 + 内联图片外置
                     （images.go：回放时把 base64 换成内容地址，字节落会话旁路目录，
                     见 docs/pitfalls/persistence-replay.md）
                     + 分页（window.go：尾部按轮切窗口，切点必须落在轮首）
                     + 整份轮清单（turnoutline.go：对齐 DSH 的 turnOutline，
                       `Transcript.Turns` 与窗口无关，刻度条靠它）
internal/project     工作目录枚举/校验、目录浏览器
internal/workspace   授权目录 + 当前工作区（workspaces.json）
internal/conversation 对话元数据（conversations.json：归档/置顶/删除/重命名/最近活跃）
internal/attachstore  附件字节：内容寻址（sha256）+ 按草稿键记引用，让「刷新页面之后
                     输入框里的附件还在」（清单在浏览器 localStorage）。**任何类型的附件都会**
                     在 `files/<sha>/<原名>` 建一个硬链接（`EnsureReadable` / `FileLeafName`）：
                     除光栅图片外，路径**替代**内容（不内联）；图片是原生 image block 之外的旁注。
                     字节走**流式上传**（`PutStream`，无类型/大小上限，对齐 dsh 的 saveFileStream）。
                     **发出去的附件由 `Pin` 登记 `sent:` 永久引用**，前端 Unref 草稿键之后
                     字节仍在（路径与转录同寿）。**不自动清理**
                     （附件进了消息正文之后与转录同寿，TTL 会留下指向不存在路径的指令）；
                     清理交给用户在「设置 → 附件」里做，见 `ListAll` / `Delete` /
                     `DeleteOrphans`
internal/fsapi       工作区内文件树/文本预览/原始字节（路径围栏 + 符号链接校验）
internal/gitctl      Git 面板后端：repos/status/diff/stage/commit/log/branch/pull
internal/terminal    Linux PTY 会话（/dev/ptmx + ioctl，零依赖）
internal/authz       通道鉴权：令牌、密码摘要（PBKDF2）、TCP 登录会话
internal/settings    持久化配置（第三方端点/密钥/模型）+ 端点探测
internal/claudebin   claude 版本管理：npm 平台包下载、sha512 校验、按版本目录隔离与切换
internal/browserbin  内置浏览器运行时：固定版本 playwright 包与 Chromium 内核的下载、
                     启动自检、状态（`ccweb mcp-browser` 用它启动 runner.mjs）
internal/officebin   内置 Office 引擎：npm 装 libreoffice-kit + 预编译引擎，驱动
                     `dsoffice`（render / convert / recalculate）。装好才注册 MCP 服务
internal/officefonts  中文字体：下载 Debian fonts-noto-cjk、抽出 SC face（TTC → 独立 OTF）、
                     校验字族名。不装的话中文文档整页豆腐块，而引擎的 missingFonts
                     会说「没缺」（见根 AGENTS 坑库 [`4.28`](../docs/pitfalls/office-preview.md)）
internal/officepreview 右侧栏 Office 预览：把 Word / 演示文档用上面那个引擎转成 PDF，
                     带磁盘缓存（键含文件指纹与引擎版本）、并发合并与体积回收。
                     引擎缺席时回 ErrNoEngine，网关答 503、前端退回内置解析器
                     （见根 AGENTS 坑库 [`4.28`](../docs/pitfalls/office-preview.md)）
internal/skills      技能管理：SKILL.md 的列出/读写/删除（个人 + 项目，synced 只读）
internal/mcp         MCP 配置：用户级 .claude.json / 项目级 .mcp.json 的读写、停用暂存、连通性探测
internal/plugin      插件与 marketplace：驱动 `claude plugin --json`（真源是 CLI，不碰状态文件）
internal/search      DeepSeek Search / Fetch API 客户端 + 免费兜底引擎（DuckDuckGo / Bing HTML
                     SERP，见 free.go；一次 HTTP，不花模型回合）
internal/fetch       网页直连抓取：HTTP GET + 拒绝内网的 SSRF 围栏（含 DNS rebinding 防护）
                     + 只认 UTF-8 + HTML→文本（零依赖标签扫描器），`web_fetch` 的免费档
internal/sandboxbin  命令沙箱依赖 bubblewrap：探测 + 从 Debian 镜像装一份托管的（见根 AGENTS 坑库 [`4.27`](../docs/pitfalls/sandbox.md)）
internal/runtimebin  托管 Node.js 与 Python：node 官方 tarball、uv + CPython、Office 的 venv。
                     安装时先实跑 `node -v`，宿主缺的共享库（libatomic）从 Debian deb 自带进
                     托管目录并装启动器（见根 AGENTS 坑库 [`4.29`](../docs/pitfalls/runtime.md)）
internal/debfile     读 .deb 里的成员（ar 解析 + data.tar 解压）。sandboxbin 取 bwrap、
                     runtimebin 取 libatomic 共用这一份，不重复实现 60 字节头算术
internal/trimapi     飞牛应用开放 API（apiscope unix socket）：已授权目录的查询/撤销
internal/webui       go:embed 前端产物
```

**新增能力先问：它属于哪个子域？** 想不清楚就不要往 `gateway` 里塞。

## 2. 编码规范

- **注释用中文**，解释「为什么」而不是「做了什么」。踩过的坑必须写进注释，否则会被下一个人改回去。
- 错误一律 `fmt.Errorf("包名: 做什么: %w", err)`，便于 grep 与 `errors.Is`。
- **不要引入第三方依赖**。当前 `go.mod` 零依赖是刻意的：wsframe 手写、SPA 手写、
  鉴权手写。需要新依赖先讨论。
- 导出的类型/函数必须有文档注释，首行以名字开头。
- 并发：共享状态用 `sync.Mutex` + 明确的字段注释；**不要在持锁时做 I/O**
  （`manager.reapIdle` 就是先在锁内收集受害者再在锁外关闭）。
  **已知的一处例外**：`session.emitTo` 在 `emitMu` 内调上层回调，而装配层的回调会
  做磁盘记账（`conversations.json` 整份重写 + 两次 fsync、插话落盘），这条链路跑在
  **读循环**上。数据目录在网络盘 / 磁盘满 / fsync 卡住时，读循环会停止 `sc.Scan()`，
  CLI 的 stdout 管道被写满 → 整轮无帧，界面报「上游 N 秒没有响应」，而真相是我们在
  等磁盘。修它需要把「广播顺序」与「磁盘记账」解耦（单消费者队列），试过一版：
  `emit` 改成异步后 4 个既有测试的同步假设被打破（它们依赖「emit 返回即已广播」）。
  真要动就先给 `Session` 加一个「等待队列排空」的测试钩子，别直接改。
- 超时：所有网络/进程写操作都要有上限（`writeTimeout`、`InitTimeout`、`WriteDeadline`）。
- 日志：只记失败/降级，`log.Printf` 不要出现在正常路径。

## 3. 协议层规则（`agent/protocol`）

这个包是**纯函数**，不碰 I/O、不持有状态。改动时注意：

1. `Decode` 必须同时填 `RequestID`（顶层）和 `RespRequestID`（`response.request_id`）。
   两者不对称是协议本身的坑，不是笔误。
2. `control_request` 的 `subtype` 在 `request.subtype`；`result` 的 `subtype` 在顶层。
   `Decode` 已按类型分支处理。
3. 新加的控制请求构造器请沿用 `mustMarshal(map[string]any{...})` 风格，
   保持字段名与 CLI 一致（`request_id` 等 snake_case）。
4. `PermissionRequest` 的 `permission_suggestions` 必须原样保留（前端按钮的数据源）。
5. `PermissionRequest` 的 `agent_id` 同样要保留：子代理里的工具审批只有它（没有
   `parent_tool_use_id`），丢了前端就无法标出「谁在申请权限」。
6. **未知字段一律不丢**：转发给前端时用 `Envelope.Raw`。
7. `IsTurnInit` 只认 `type=system & subtype=init`：它是「一轮开始」的唯一信号
   （进程启动一次，回合进行中写入的插话没赶上本轮时 CLI 会再发一次）。

## 4. 会话状态机（`agent/session`）

```
starting ──initialize 回包──> ready ──Prompt──> busy ──result──> ready
                                  └────────── Close ──────────> closed
```

- `Start` 内部先 `go readLoop()` 再发 `initialize`，**顺序不能反**。
- `request()` 用 `pending[requestID] + chan` 做请求/响应关联，超时后清理。
- `handleLine` 中遇到 `control_request` 且非 `can_use_tool` → 立刻回 `Unsupported`。
- **读循环结束必须看 `sc.Err()`**：`bufio.Scanner` 返回 false 也可能是单行超过
  `maxLineBytes`（8MB），不检查就会静默 close——前端只看到一条 `closed`，不知道原因。
  现在会先抛一条 `error` 事件再关会话。**但「我们自己关的」不算**：`Close` 先关管道，
  Scanner 拿到的是 `file already closed`，`done` 已经关了——先看它，命中就直接 return，
  否则空闲回收 / 结束进程 / 切版本都会在「连接已关闭」旁边多报一条红字。
- **新建后没发过消息的对话不进空闲回收**（`Session.IsBlank` = `fresh && !prompted`）：
  `--session-id` 新开时 manager 调 `MarkFresh`，首条消息写成功时置 `prompted`。
  它在 CLI 那边没有转录，回收后没有「下次打开重新接上」可言。判定收在
  `Session.Reclaimable(now, timeout, watched)`（状态 + 闲置 + 空对话的两条例外），
  manager 只收集与关闭。
  **豁免只在「有人看着」时永久**：`watched` 由 `Manager.SetWatcher` 从 hub 订阅接上
  （装配层 `h.Count(id) > 0`），为真就永不回收；没人看时空对话还有 `blankIdleGrace`
  （2h）的宽限，超过就照常收。少了这条宽限，关掉标签页留下的空壳（没有转录、界面上
  也没有关闭入口）会永远占着一个常驻槽位，攒到上限就再也新建不了会话。
  `reapIdle` 在锁外判定与关闭：`watched` 要走 hub 的锁，`Close` 要等进程退出。
- **stdout 上的非 JSON 行转成 `system/stdout` 文本**，不要原样塞进 `cli` 事件：
  `json.RawMessage` 遇到非法 JSON 会让 `json.Marshal` 失败，最后变成一条
  「json: error calling MarshalJSON」的错误提示，原文反而丢了。
- 事件出口只有一个 `emit`，由 `manager` 接到 `hub`。**不要在 session 里直接写 WS**。
- `PermissionReply` 支持 `UpdatedInput`（编辑后运行）与 `UpdatedPermissions`
  （始终允许 / 切模式），两者都要透传到 `control_response`。
- **`result` 之后紧跟的 `system/init` 要把状态标回 busy**：回合进行中写进 stdin 的用户消息
  （插话）如果这轮已收尾，CLI 会先发 `result` 再发一条 init，把它当新的一轮跑。判定是
  `protocol.IsTurnInit` + `state==ready` + `justFinishedTurn()`（`TurnHandoffWindow`，15s）。
  不认这条信号，界面会在整轮里显示空闲（发送按钮而不是中断按钮），前端的待发送队列也会
  被提前放出去。`TurnHandoffWindow` 是变量，测试会调小它。
- **交棒那条 `result` 不标 ready**（`takeInterjected`）：插话没赶上本轮时，CLI 先发的
  `result` 只是给被打断的那一段作个了结，几十毫秒后 init 才会把状态推回 busy。中间那一帧
  前端要画发送键、计时行、收起行，还要判待发送队列该不该发——标了 ready 就会先闪一下
  「已完成 / 可以发送」（实测约 1 秒，截图复现过）。判定用**计数**而不是布尔：插话写下那
  一刻记 `contentSeq`，`result` 到达时 `contentSeq` 没变才算交棒；期间产出过 assistant /
  stream_event 就说明这轮又跑起来了，后面那条 result 是真的收尾。**出错 / 被中断的 result
  照常标 ready**（`resultStopped`：is_error、`[ede_diagnostic]`、subtype 带
  interrupt/abort/cancel）——那是真的停了。
- **权限模式可以会话内热切换**（`SetPermissionMode` → 控制请求 `set_permission_mode`，
  实测 2.1.325 在接受请求后立刻回 success；进行中的回合不受影响，之后按新模式判定）。
  回包**必须等**：非法取值时 CLI 只在回包里给原因（`must be one of …`），不等就等于
  让界面一直显示「切成功了」。请求 id 走 `nextControlID` 生成，别用固定串——
  连点两下会同时挂在 pending 表上。
- **当前模式以 CLI 上报的为准**：切模式后 CLI 发 `system/status`（带 `permissionMode`），
  每个回合的 `system/init` 也带；`handleLine` 把它转成 `session.state{mode}` 并记进
  `Session.Mode()`，WS 快照 `info.mode` 带上它。界面不要自己记。
  注意字段名两套：initialize 回包是 `current_permission_mode`（snake_case，
  `protocol.InitPermissionMode`），system 消息是 `permissionMode`（camelCase，
  `protocol.PermissionModeOf`）。

## 5. 进程层规则（`agent/process`）

- `Args()` 的第一个不变量：**`--permission-prompt-tool stdio` 永远存在**。
- **能力开关必须探测后再加**：`--forward-subagent-text` 只有较新版本认识，
  `manager.supportsFlag` 跑一次 `claude --help` 并按二进制路径缓存结果。
  无条件加参数会让旧版本（面板可以切版本）起不来，表现成「会话启动失败」。
- `Effort` 非空时追加 `--effort <level>`；CLI 只接受 low/medium/high/xhigh/max，
  设置层已做白名单过滤，不要在 process 层再放行任意字符串。
  「默认」档是空串 → 不传 `--effort`（不向 API 声明推理等级）。
  **不要试图做「关闭思考」档**：`--effort` 没有 off，`MAX_THINKING_TOKENS=0` 在中转下实测无效。
- **「跳过权限」要能切得动，启动时就得带能力开关**：`--allow-dangerously-skip-permissions`
  加到 `process.Args`（按 `supportsFlag` 探测），否则会话里切 bypassPermissions 会被
  CLI 拒掉（"session was not launched with --dangerously-skip-permissions"，实测 2.1.325）。
  它不改变启动模式：实测带它 + `--permission-mode default`，首轮照常 `can_use_tool`，
  切到 bypass 之后同一会话的工具调用直接放行。别用 `--dangerously-skip-permissions` ——
  那是「一上来就跳过所有审批」。
- `CleanEnv()` 剔除 `CLAUDECODE`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_SUBAGENT_MODEL`、
  `HOME`、`PWD`，再强制注入 `HOME`/`PWD`；**保留 `ANTHROPIC_*`**。子代理模型必须剔除：
  它由设置页注入，继承值会让「不指定（跟随主对话）」被宿主环境悄悄覆盖。
- `Spawn()` 必须持续排空 stderr（否则管道写满会卡住子进程），只保留尾部用于报错。
- `Close()` 幂等：关 stdin → Kill → Wait。

## 5.1 第三方模型与密钥（`internal/settings`）

数据模型（对齐 DSH 模型页）：

- `Provider`：id / name / 协议 / baseURL / 密钥 / models[]（该提供商下已添加的模型）
- `Selection{Provider, Model, Effort}`：**新建会话的默认模型 + 推理强度**，注入后就是新
  CLI 进程的默认模型。已有对话按各自 `conversations.json` 里的 `provider/model/effort`
  起进程（`manager.ModelRef`），**不要拿全局这份去重开它们**——那会让所有对话的模型
  跟着一次切换一起变；`WithSelection` 就是「按某条对话自己那份算 Env」的入口。
- **没有别名槽位**：`default/opus/sonnet/haiku` 那套映射已废弃，不要再加回来

不变量：

- **所有持久化文件落在 `CCWEB_DATA_DIR` 下**，路径由 `config.SettingsFile` 决定。
- 写盘一律走 `internal/atomicfile`（`Write` / `WriteJSON`）：同目录临时文件 +
  fsync + rename + **目录 fsync**，默认权限 **0600**（文件里有密钥）。
  **不要再手写一遍 tmp+rename**——这个包存在的原因就是那十来份实现各自漏了不同的步骤
  （只有 authz 做了目录 fsync、mcp 漏了文件 fsync、schedule 用 0755 建目录），
  而没有一处注释说得清那是取舍还是遗漏。两个例外是显式声明、不是默认：
  `KeepPerm`（沿用目标文件现有权限，用于仓库文件 `.mcp.json`）与
  `BestEffort`（跳过 fsync，只给可再生的缓存用）。
- `Public()` 是唯一对外视图：密钥只给 `*_set` 与脱敏串，**任何响应都不得回传明文**。
- **对外 JSON 里的切片字段永远不能是 nil**：`append([]string(nil), 空...)` 返回 nil，
  会序列化成 `null`，前端 `p.models.map` 直接抛 TypeError、整页白屏。
  一律用 `make([]T, 0, n)` 再 append。前端也做了兜底（`normalizeSettings`），
  两侧都要防。
- 提供商数组是**整体替换**语义；单个提供商的密钥空串 = 不改（前端密码框回填的是占位），
  清除必须 `clear_key`。ID 为空或重复要报错。
- 删除提供商后若 `Selection` 悬空，必须清空 Selection。
- `Provider.Models` 仍是模型 ID 列表；能力元数据放在 `Provider.ModelMeta`（按 ID 索引）：
  `name` / `reasoning_efforts` / `supports_image` /
  `context_window` / `max_output_tokens`。`Env()` 把前者注入
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS`、后者注入 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`。
  `Provider.SubagentModel`（每个提供商一个，必须是它 Models 里的一项）注入
  `CLAUDE_CODE_SUBAGENT_MODEL`——**只对定义里没写 `model` 的子代理生效**，解析优先级是
  调用参数 > 定义里的 model > 本变量 > 主对话模型；内置 Explore / Plan 与 fork 不受影响。
  要强制统一得再加 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`，那会连用户的 agent 定义一起盖掉，
  所以不做成默认。模型被从列表移除时 mergeProviders 会清空这个字段。
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 是独立的全局设置，两者可同时存在。
  新增字段时保持老配置（只有 `models: ["id"]`）可读。
- 推理强度没有控制请求，只在 `process.Args` 里用 `--effort` 固定；已有会话改强度
  只能按同一 id 重开进程（见下面「改档位靠重开会话」那条），**不要假装热切换**。
- **档位只有两种来源**：模型声明的 `reasoning_efforts` 与界面自带的「默认」（`Selection.Effort`
  为空，不向 API 声明）。**没有每模型「默认强度」配置**，未选择就是「默认」——
  `DefaultEffort()` 不再回落到 `reasoning_efforts[0]`，旧配置里的
  `default_reasoning_effort` 读时忽略、下次写盘即消失。
- **改档位靠重开会话**：控制协议里没有 `set_effort`，`--effort` 只在启动时固定。
  前端 `applyEffortChange` 判断要不要重开，要就 `DELETE /api/session?id=` + `POST /api/session
  {cwd, resume:id}`（同一 id，`--resume` 保住上下文）。**进行中也是立刻重开**，由界面在
  调用前二次确认——不做「等 result 到达再重开」：那会把状态拆成逐会话的待办。
  档位是**逐对话**的（`conversations.json.effort`），重开时按那条对话自己那份起，
  不读全局 `selected`（全局只给新建）。
- **跨提供商换模型同理，而且不要新建对话**：`ANTHROPIC_BASE_URL` / 密钥是进程启动时的
  环境变量，CLI 没有改它们的控制请求，只能重启进程；前端走同一条 `restartSession`。
  还没发过消息的对话没有转录，`POST {resume}` 由网关改用 `StartFresh` 按**同一个 UUID**
  `--session-id` 新建（见 5.2），所以**不需要**换 id，前端也不要自己 close + create。
- **模型选择的作用范围**：`settings.selected` 只是**新建对话的默认值**。已有对话的
  `provider/model/effort` 记在它自己的 `conversations.json` 记录里，`PATCH /api/conversations`
  写入（前端切换时会一并把 `selected` 更新成这份，供下一张新对话页使用，但别的已有对话
  不受影响）；所有「按同一 id 重新拉起」的路径（resume、空闲回收后打开、改代理批量重启、
  定时投递、分叉、MCP 回调）都必须用 `conversationModelRef` / `resume` 分支里
  记录的那份（`manager.ModelRef`），**不能回落到全局 `selected`**——否则在 A 里换一次模型，
  列表里每一条重开时都会跟着换。
- 界面偏好 `locale`（zh/en）、`font_size`（12–20）、
  `proxy_url`（**只收 http/https**，空=直连）、
  `npm_mirror`（**只收 http/https**，注入 claude 的 `npm_config_registry`）落在 `settings.json`；
  **主题不在这里**：`theme` 只缓存在浏览器 localStorage（每台设备各看各的），
  `Settings`/`Public`/`Patch` 都没有这个字段，旧配置里的 `theme` 读时忽略、下次写盘即消失。
  `Open` 时补默认值，`Apply` 时校验，非法值直接报错。
- **`npm_mirror` 的 nil 与空串是两件事**（与 `bash_prefixes` 同一条规矩）：
  `Settings.NpmMirror` 是 `*string`，nil = 老配置没这个字段（读取口 `NpmMirrorValue()`
  折成默认阿里云镜像，**Open 不写回**）；`""` = 用户显式选了「不注入」，跟随 claude
  自己的 `.npmrc`。`Public.NpmMirror` 永远是确定值（不是指针）。保存走
  `POST /api/settings/proxy`（与代理同一条：都是子进程启动环境变量，改完必须重开会话），
  请求里 `npm_mirror` 缺省 = 不改——别让只改代理的老调用方把镜像源重置成默认值。
  **它跟「设置 → 部署」的下载源是两件事**：那边（`claudebin.Source*`）决定 claude
  二进制从哪下载，这边决定 claude 里跑的 npm / npx 走哪个源；后端存的是地址而不是源标识，
  省得再抄第三份「标识 → 地址」表。
- **SOCKS 代理不支持，而且必须在设置层挡掉**：claude 二进制是 **Bun 打包**的（`strings` 里
  全是 `oven-sh/bun` 与 `Bun.` 内建），Bun 的 fetch 只支持 `http://` / `https://` 代理——
  拿到 `socks5://` 时它既不握手也不回落直连，而是把每个请求判成
  `API Error: Unable to connect to API (UnsupportedProxyProtocol)`（二进制里的
  `UnsupportedProxyProtocol` 来自 Bun 的 HTTP 错误码表，与 undici 的 `ERR_*` 不是一套）。
  症状是「配了 socks 之后一句话都跑不出来」，而不是「不走代理」。
  所以 `NormalizeProxyURL` 只放行 http/https，SOCKS 一律 400 并提示改用代理客户端的 HTTP 端口；
  `Open` 时把配置文件里残留的 socks 值**丢弃**（回落直连，比每轮报错好），
  `netproxy.Env` / `netproxy.Func` 再各挡一道（手改配置、旧值残留都不该把会话打成不可用）。
  前端 `lib/proxy.ts` 是同一规则的镜像，只做即时反馈。
- **代理变量必须大小写都写**（实测 2.1.325）：这个 CLI 只认小写 `https_proxy`/`http_proxy`，
  只给大写 `HTTPS_PROXY` 时它一个字节都不走代理（连 `NODE_USE_ENV_PROXY=1` 也救不回来）。
  `Settings.Env()` 因此两套都注入，`process.CleanEnv` 两套都先剔除继承值。
  只注入 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 三个（大小写各一份）——`SOCKS_PROXY` 不再写，
  留着只会让人以为这里支持 SOCKS。
- **代理要覆盖三类出站**：① claude 子进程（`Settings.Env()` → `process.CleanEnv` 后追加）；
  ② 面板自己的 HTTP（拉模型列表 / 探测端点 / 验证模型 / 下载 claude）；③ 右侧栏的 git 子进程。
  后两者**不会**自动读设置：Go 的 `http.ProxyFromEnvironment` 只读进程启动时的环境变量，
  git 只看自己的环境。所以 `internal/netproxy` 把「当前代理」翻译成 `Transport.Proxy`
  与子进程环境两套形式，装配层（`cmd/ccweb`）用 `SetProxySource` 把
  `settings` / `claudebin` / `gitctl` 的取值函数接上。**新增任何出站请求都要接这一层**，
  否则用户会看到「配了代理但没流量」。
- 代理只在进程启动时生效：`POST /api/settings/proxy` 保存后关闭全部会话，再按原 id
  `Resume`（空对话没有转录时才退回 `Ensure`）；`Settings.Env()` 注入大小写两套 proxy 变量和 localhost `NO_PROXY`，
  `process.CleanEnv` 必须剔除继承的代理变量，保证空值=直连。
- 模型列表解析的显示名只取 `display_name` / `displayName` / `title` / `label` / `name`，
  绝不能把 `description` 当显示名；`name` 等于 ID 时按空处理，前端回落 ID。
- **对话地址与列表地址不是同一个**：CLI 自己拼 `/v1/messages`，而 OpenAI/Gemini 协议的
  base 习惯带 `/v1`。`Provider.ChatBaseURL()` 对非 Anthropic 协议剥掉尾部 `/v1`，
  `Env()` 必须用它，否则会拼成 `/v1/v1/messages`（404）。
- **交互式会话要快速失败**：`Env()` 固定注入 `CLAUDE_CODE_MAX_RETRIES=2`、
  `CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS=5000`、
  `CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES=0`。CLI 默认对 429/529 重试 10 次，
  额度/频率限制会让用户等约 2.5 分钟才看到错误；这几个值把等待压到几秒。
- **上游「一个字节都不回」的阈值是 `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=60000`**，
  不是 `CLAUDE_STREAM_IDLE_TIMEOUT_MS`：后者的取值被 CLI 用 `Math.max(v, 300000)`
  抬到 5 分钟下限（实测 2.1.329），并且设了它之后会跳过 firstParty 的 180s 默认分支，
  设成 60s 等于**越设越慢**。前者直接生效（设 20000 时 20s 即报
  `stream idle: no bytes for 20000ms`）。改这个值前先按这条实测，别再被名字误导。
- `Env()` 只注入选中提供商的值：`ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL`，密钥按
  `Provider.Auth` 二选一注入——`x-api-key` → `ANTHROPIC_API_KEY`，`bearer` →
  `ANTHROPIC_AUTH_TOKEN`（空值按 x-api-key，旧配置因此不用改写）。**不要两个都注入**：
  官方 CLI 的优先级是 AUTH_TOKEN 压过 API_KEY，官方端点会因此连不上；而且对话由 CLI
  发请求，我们没法在 401 之后换头重试，所以「用哪个头」必须在起进程前定下来。
  三个别名变量也指向同一模型，使 CLI「固定使用默认模型」。
- **读响应体上限要按用途区分**：错误体 4KB 够用，模型列表要 4MB（真实中转条目带
  description / modalities，一份列表常超 4KB）。被截断时要明说「被截断」，
  不要伪装成解析失败。
- 旧配置（顶层 base_url/api_key + 四个别名）在 `Open()` 时自动迁移成一个 provider，
  迁移后清空旧字段。

## 5.2 对话持久化（`conversation` / `history` / `manager`）

- 新建会话生成 UUID，同时作为 manager id 与 claude `--session-id`；恢复用同一个 UUID
  `--resume`。`Manager.Resume` 对已在运行的 id 直接返回现有 info，并在 createMu 内串行化。
- `conversation.Store` 只存应用增量（标题/归档/置顶/删除/last_active/模型/用量快照），转录仍由 claude 写。
  `pinned` 只是侧栏排序偏好（前端 `pinnedFirst` 用），后端不替它排序；PATCH
  `/api/conversations {id,pinned}` 改，列表原样带出去。
  （`LastFor` 已删掉、没有生产调用方：首屏恢复哪一条由前端 `ccweb-active-session`
  决定，后端不再替它挑。别把这个函数加回来。）
  **用量投影（`usage`）由 host 结算并写入**（对齐 DSH 的 `contextPressure` / `tokenUsage`
  投影，`gateway/usage_state.go` + `history.usage.go`）：只认**已结算**的请求——把一条流里
  的 `message_start` + `message_delta` usage 按字段合并（后出现的字段覆盖先出现的），到
  `message_stop` 才更新一次；`message_start` 的估算值（中转按字符数/图片 base64 估出来的）
  绝不进上下文占用或会话累计；`system/compact_boundary` 用 `post_tokens` 改写占用；
  `result.modelUsage.contextWindow` 补窗口；子代理帧（`parent_tool_use_id` 非空）不计入。
  会话累计 / 已见 `message.id` 从整份转录 fold 预热（`history.LoadUsageState`，进程重开
  不重算也不漏算），每条已结算请求落盘（`conversation.Store.SetUsage`，只校验合法 JSON 且
  ≤ 2KB）并经系统通道推 `conversation.usage`（带 `updatedAt`）。`session.snapshot`、
  `GET /api/history/transcript`、`GET /api/conversations` 都带**合成后**的投影
  （`usageJSONOfRecord` / `hostUsageState` 把 `session_stats` 的 `decodeMs/decodeTokens` 并进去）。
  前端不再 `PATCH {usage}`，`PATCH /api/conversations` 也不再接受 `usage`；`/clear` 时
  `NoteSessionReplaced` 清内存态（`resetUsageState`）、`Rekey` 清 `Usage` 与 `SessionStats`。
  **`session_stats` 仍是后端自己累加的整会话 decode 统计**（`decode_ms` / `decode_tokens`，
  对齐 DSH 的 `sessionStats` 投影）：claude 转录没有首字时间，`gateway/session_stats.go`
  从实时 `stream_event` 帧量「首 token → `message_delta`」，**每量到一次样本就把增量**
  （`total - flushed`）经 `conversation.Store.AddSessionDecode` 落进记录（只增不减，不等
  result——回合进行中刷新页面也要能还原速度）；`/clear` 换 id 时新会话
  从头开始：`NoteSessionReplaced` 丢掉内存态（`resetDecodeStats`）、`Rekey` 清掉新记录的
  `SessionStats`。它随 `GET /api/history/transcript` 与
  `GET /api/conversations` 下发，重开 / 重启后底栏 tok/s 靠它还原；装配层在
  `main.go` 的 manager 事件回调里对 `KindCLI` 帧调用 `ObserveCLIFrame`（帧类型由
  `session.Event.CLIType` 带出，不用再解析整行 JSON），`ObserveCLIFrame` 同时喂
  decode 统计与 `observeUsageCLI`。`usage`（投影本体）与 `session_stats`（decode 原料）
  在记录里分开存，下发时由网关合成一份——不要在存储层把 decode 再抄进 `usage`。
  删除先结束进程、再删转录（`history.DeleteTranscript`：主 jsonl + 会话目录），
  最后写墓碑；列表必须跳过 deleted/archived。
  先删文件的话 CLI 收尾时会把它重新建出来，所以 `Manager.Close` 必须在前（它会等进程退出）。
  老版本软删除留下的残骸（墓碑在、转录也还在）由
  `GET /api/conversations/orphans` 列出、`POST /api/conversations/orphans/purge` 清掉
  （转录 + `conversation.Purge` 掉墓碑本身）；`Purge` 只给这条兜底路径用，
  正常删除仍然写墓碑——`resume` 靠它挡住一条已经不存在的会话。
- **分叉会话的落点必须是我们生成的新 UUID，转录由我们自己复制**。
  **不要用 CLI 的 `--fork-session`**：实测 2.1.336，带它的进程只有在分叉会话发出
  第一条 user 消息之后才创建新转录文件；在那之前 `/api/history/transcript?id=新` 是
  404，前端打开看到「开始新的对话」——历史复制了，界面是空的（用户报过这个 bug）。
  现在的路径：`manager.ForkWithModel` → `history.CloneTranscript`（起进程之前）→
  普通 `--resume 新id` spawn。`CloneTranscript` 必须同时做三件事：逐行替换行内
  `sessionId`（CLI 认行内字段，不是文件名）、丢掉没有换行结尾的残行（正在追加时可能
  是半截 JSON，复制进去就是永久坏行）、复制 `<id>/` 旁路目录（工具结果只存了
  `tool-results/x.txt` 这样的相对引用）。因此 `process.Options.Fork` 现在只在测试里
  用来验参数拼装，生产路径不再走它；`ErrForkUnsupported` 保留但已无返回路径。
  **不要「收养 CLI 自造 id」**——那要改 manager 的 id 所有权，
  等于把稳定 id 这个前提拆掉。
  约束：cwd 必须与原会话一致（CLI 按 cwd 编码找转录）；fork 不继承 session 级授权
  （新进程要重新审批）；原会话在跑时 fork 只读到当时的转录（末尾可能少一两条）。
  **`manager.Config.HistoryDir` 不能单独配置**：它由 `ClaudeHome` 派生（`config.go`），
  必须与子进程看到的 HOME 一致——两份配置一旦跑偏，复制出来的转录和 CLI 读写的就不是
  同一份，症状正是「分叉打开是空页」。
  **fork 的失败路径要挡在起进程之前**：没有转录（空对话）先 400——CLI 的 `--resume` 会
  直接退出，而我们那时已经落了一条永远 resume 不了的元数据；已删除的对话 409（与
  `POST /api/session {resume}` 同一判断）；manager 的失败（会话池满、进程起不来）也是 409，
  和新建会话一个契约，别用 500 把「该关几个空闲会话」变成「服务器内部错误」。
  授权走 `ensureCwdAuthorizedReal`（fork 要在这个 cwd 里 spawn，威胁模型同新建会话）。
  标题先 `normalizeTitle` 再动手：起完进程才发现超长，只能回 400 骗人或者写进超长标题。
  回归路径：`history.TestCloneTranscript*` + 真 CLI 的 `TestForkCloneThenResumeE2E`
  （设 `CCWEB_TEST_CLAUDE_BIN` 才跑）+ `gateway.TestForkTranscriptReadableImmediately`。
- 新会话在首条 prompt 成功后才 `Touch` 元数据；否则后端重启后会出现没有转录、无法 resume 的条目。
  **`POST /api/session {resume}` 也一样**：以前只要带 resume 就 touch，「重进一次空对话」
  就会把幽灵条目写进 `conversations.json`（APP 重启后 CLI 回
  `No conversation found with session ID: …`）。现在 ① 没有转录的 id 走
  `Manager.StartFresh`（同 id `--session-id` 新建，fork 与并发由 createMu 的 `id:` key 去重，
  已在跑就复用）② 只有「有转录，或已经有元数据」才 `touchConversation`（新建的空对话不落记录，
  已有记录打开时照常刷新最近活跃）③ `GET /api/conversations` 不展示
  「没有转录 + 没有标题 + 没在跑」的条目（记录保留）。
- **列表摘要缓存必须落盘**（`history.SetSummaryCacheFile` → `CCWEB_DATA_DIR/history-summaries.json`）。
  `GET /api/conversations` 走 `history.List`，它会把**每一份**转录从头扫一遍（逐行 JSON 解码，
  单份上限 20000 行）：实测 40 份 × 20000 行（407 MB）要 8.5s，而这条是冷启动首屏的**唯一**
  耗时来源——第一台打开前端的设备「正在连接服务…」十几秒，之后其余设备几乎瞬间（内存缓存热了）。
  落盘之后重启只逐份 stat，只重扫 mtime/size/inode/ctime 变过的那几份（实测重启后首次请求
  8.7s → 1.5ms；改一份转录 → 0.26s）。**改 `summarize` 的口径（标题/计数/时间轴）必须 bump
  `summaryDiskSchema`**，否则老缓存会把旧结果一直带下去且没有任何东西纠正它。
  写盘走 `atomicfile` 的 `BestEffort`：它是可再生的缓存，丢了重扫一次即可，不影响请求。
  整份回写由 `summaryDisk.writeMu` 串行化，并受 `summaryFlushMinInterval`（1s）合并：
  批量删除/连续新建在 1 秒内只写一次，dirty 留到下一个 List 补写。前端的批量删除
  （`deleteConversations`）也**只在最后刷新一次列表**，不要改回逐条 `refreshConversations()`
  ——那会让同一份缓存被整份重写 N 次。
  **启动时还要在后台跑一次** `history.WarmSummaryCache(historyDir)`（同步登记、异步扫描，
  不等它跑完就开始监听）：第一个 `/api/conversations` 只**搭车等**这一次扫描，不会自己
  再发起一遍；同一目录的并发 `List` 由 single-flight 合并（两台设备同时打开只有一份扫描）。
  这一条与「后端没有启动预热」**不冲突**：那条说的是不替用户 spawn / `--resume` 会话进程，
  这里只读转录、写摘要缓存。
- `--resume` 不会回放 transcript；`GET /api/history/transcript` 返回原始事件行，
  前端用 `applyCLI` 回放并保留 `timestamp`。`history.LoadTranscript` 过滤
  `isSidechain`/`isMeta` 与 queue-operation 等非消息类型，最多保留最近 20k 行/16MB。
- **后端没有任何「启动预热」**（`CCWEB_AUTO_START` 已删除）：进程启动后不恢复、
  不 `--resume` 任何对话。以前那个预热块会在每次重启时把「当前工作区最近一条」拉起来
  ——重启一次就凭空多一个约 176MB 的常驻进程，而用户可能几小时都不碰那条对话。
  起进程的入口只有前端发消息（`POST /api/session {resume}`）、侧栏的「重开」与定时任务投递。
  **不要把它加回来**：那与「打开历史 = 看，不是跑」直接冲突。

## 5.3 右侧栏后端（`fsapi` / `gitctl` / `terminal`）

- `fsapi.Root` 同时保存传入路径与 `EvalSymlinks` 后的真实路径；每次解析都要求真实路径
  仍在根内。不要为了「方便」改成纯词法判断——符号链接可以从工作区跳到 `/etc`。
- `fsapi.Search`（文件页搜索）与 `fsapi.Complete`（`@` 补全）共用排除名单与排序口径，
  但**匹配规则是分开的**：搜索只认大小写不敏感的子串（名字完全命中 > 前缀 > 名字包含 >
  路径包含），补全才允许子路径/子序列。共用一套规则会让显式搜索返回一堆无关文件。
  搜索有独立预算（8000 条目 / 2000 条匹配），永远跳过 `.git`、依赖/构建目录与符号链接，
  点开头的条目由 `hidden` 参数决定。`rankEntriesWith` 是两者共用的排序实现。
- 文本预览只读前 `MaxPreviewBytes`（1 MiB），截断时回退完整 rune；含 NUL 或非 UTF-8
  标记 `binary`，不把内容塞进 JSON。**Office 文档一定落进 binary**：它们由前端解析，
  走的是 `blob` + `/api/fs/file` 的元数据，不要试图让 Read 认识 zip。
- `gitctl` 每次 spawn 系统 `git`，固定 `-C <root> --no-pager -c color.ui=false
  -c core.quotePath=false`，环境加 `LC_ALL=C`、`GIT_OPTIONAL_LOCKS=0`、
  `GIT_TERMINAL_PROMPT=0`。输出上限 8 MiB，超限报错而不是截断解析。
- 路径前加 `--literal-pathspecs`，rev/hash/分支前加 `--end-of-options`；提交只传
  `commit -m`，不碰用户身份。
- `gitctl.CaptureTurnSnapshot` / `TurnChangesSince` 是轮末改动卡的 git 侧数据源：
  每轮 prompt 发出前拍快照，轮末算「基线 → 当前工作区」的净改动（含途中提交掉的、
  Bash/子代理/MCP 改的）。**只是把基线里已有的脏改动提交掉不算本轮编辑**（提交不改
  工作区文件）：对基线已有条目的提交路径要减掉基线增删并用基线 stamp 判断工作区是否
  真的动过，否则「上轮改、本轮只 commit」会把上一轮的文件挂在本轮轮末卡片上。
  基线随每条会话落盘到 `CCWEB_DATA_DIR/turn-changes/<id>.json`（`gateway/turn_changes.go`，
  快照含 stamp，见 `gitctl.TurnSnapshot` 的 `MarshalJSON`/`UnmarshalJSON`）：每轮 prompt
  写 stdin 之前落盘基线，轮末第一次有人问时把算好的结果也写回；进程重启 / 会话进程被空闲
  回收之后仍能拿到同一份答案（以前只在内存里、会话关闭即丢，用户报过「重启后 20 个文件
  只显示 2 个」）。会话关闭只清内存（`evictTurnGit`），对话删除 / 清理残骸才删文件与
  blob 目录（`dropTurnGit`）；`/clear` 换 id 时内存、状态文件与 blob 目录一起搬
  （`moveTurnGit`）；新一轮在非仓库 / git 不可用时会删掉旧状态与 blob，免得沿用上一轮
  结果。仓库根同样要先过 `gitRootAllowed`；不是仓库且没有内容捕获时接口回
  `available:false`，前端退回文件工具推导。
  **轮末结果只能在「这一轮已经结束」（会话回到 ready）之后算出来并冻结**
  （`turnGitEntry.ended`：`NoteSessionState` 在 ready 时置 true、在 busy/starting 时
  清回 false，`NoteTurnStart` 建的新条目从 false 起；从磁盘加载的条目视为已结束）。
  后端在 prompt 写 stdin 之前就重置了基线，而前端刚发消息、`session.state=busy`
  还没到达的那一小段里会把新一轮误判成「已结束」并立刻来问 `turn-changes`：要是在
  那一下按当前磁盘算并落盘，得到的是轮初的空结果，整轮结束后的卡片拿着它把本轮
  改动全部丢掉（「已编辑」闪现一下之后自动隐藏，实测 2026-12-18）。未结束时接口
  回 `available:false` 且不置 `done`、不落盘。
- **git 看不见的路径靠内容捕获兜底**（`gateway/turn_capture.go`）：`assistant` 帧里的
  `tool_use`（按入参形状认 `file_path` / `notebook_path` / `path` 的文件写入工具）与
  `can_use_tool` 审批到达时，先把目标文件整份复制成内容寻址 blob（每轮每路径一次，
  单文件 ≤2MB；存 `turn-changes/blobs/<id>/`）；轮末再拍一次做行对比，把仓库内被
  `.gitignore` 忽略的文件、仓库外文件、非仓库目录的改动并进结果。Bash 直接改的
  ignored / 仓库外文件仍看不到（与 DSH 同一条已知限制）。二进制 / 超限的文件标
  `binary` / `oversized`（增删行归零），引用里带 `Digest`/`Size`，改前改后同为
  binary/oversized 也要靠它们区分有没有变化（别只按 Kind 判相同）。三类 blob 各有
  独立预算（基线脏文件副本 32MB、改前捕获 64MB、轮末内容源 64MB），互不挤占；
  改前捕获那次落盘用 `BestEffort`（读循环回调里不 fsync），基线 / 轮末结果仍 durable。
  结果计算用独立的 `computeMu` 串行化，**不要拿 `entry.mu` 包住 git 子进程**（捕获
  回调跑在读循环上，会被拖住）。
- **逐文件轮初 ↔ 轮末对比**（`gateway/turn_diff.go` + `gateway/textdiff.go`）：
  `GET /api/session/turn-diff?id=<会话>&path=<文件路径>`（`index` 仅为兼容保留）返回与
  DSH `WorkspaceFileDiff` 同构的 `{kind:"text",hunks,...}` / `binary` / `oversized` /
  `unavailable`。**按路径定位而不是下标**：前端列表经过合并（仓库外工具推导文件）与
  过滤（已删除文件）后，下标会与后端 `entry.result.Files` 漂移。每个列出文件在算结果
  时保存两份内容源：改前一侧——基线脏 / 未跟踪文件用轮初副本（`baseFiles`）、干净跟踪
  文件用 `base.Head` 的 blob（`gitctl.ReadBlobAt`）、忽略 / 仓库外文件用捕获、新建为
  absent；改后一侧是算结果那一刻磁盘内容的 blob。行级差分是自实现的 Myers（步数超限
  降级成整份替换 `coarse`）。内容源与结果一起落盘，重启后仍可看。
- **PATH 不能假设存在**：`internal/envpath` 是唯一的兜底入口（`Apply` 补进程、
  `Ensure` 补子进程）。`gitctl` 与 `terminal` 都依赖 `exec.LookPath`，空 PATH 会让
  两者直接不可用；新增 spawn 系统命令的代码同样要先 `Ensure`。
- `terminal` 在 Linux 上用 `/dev/ptmx` 自建 PTY；非 Linux 返回 `ErrUnsupported`。
  `Close` 先 SIGHUP 整个会话，2 秒后 SIGKILL。
  **终端现在是服务端持久会话**（`internal/terminal.Manager`）：`POST /api/terminals` 创建并
  由主进程持有 PTY / 有界输出缓冲 / 附着者；`/ws/terminal?id=` 只附着，WS 断开不结束进程，
  关闭标签页走 `DELETE /api/terminals/{id}`；无人附着且确认空闲满 `UnattendedTimeout`（默认
  2h）才回收，运行中 / 有子进程 / 观察失败不回收。旧入口 `?cwd=` 保留「连接即生命周期」的
  兼容行为。PTY 输出必须走 WS 二进制帧，上行命令才用 JSON 文本；附着时先发 `ready` +
  `snapshot` + 服务端输出重放，再走实时事件。
- 单进程最多 `maxTerminals`（32）个终端（含已退出未关闭的；槽位在创建时占用）；超限返回
  429，前端创建前先查 `GET /api/terminal/slots` 给出可读提示。**前端标签数另有一道上限**
  （`lib/rightTabs.MAX_TERMINALS` = 8，一个页面最多 8 个标签），与后端那 32 个槽位不是
  同一个数——后者是「多设备加起来」的池子，别把两边改成同一个常量。
  终端的 HTTP/WS 操作都要过 `s.authed` / token 校验，并按终端记录的 `cwd` 复核授权；对话删除 /
  归档会关闭归属该对话的终端，`/clear` 换 id 时同步迁移归属（`NoteSessionReplaced`）。
- **持久终端 Agent 工具**（`terminal_agent.go` + `cmd/ccweb/mcpterminal.go`）：设置
  `terminal_enabled`（默认关闭）由 `EnsureTerminalMCP` 注册用户级 `ccweb-terminal`；MCP
  子命令只做 stdio 代理，经本机 unix socket 调 `/api/internal/terminals/*`（只接受 unix
  通道）。`Manager.SetToolRules` 的回调带 `permissionMode`：只有 `workspaceEdit`/`readOnly`
  + 沙箱开 + bwrap 可用才预放行 `terminal_*`（`TerminalToolsPreAllowed`），其余走
  `can_use_tool`（`dontAsk` 下 fail-closed）。Agent 终端启动时按**存活会话启动时的权限档**
  用 bwrap 包装（`workspace-write` 绑定工作目录、`/tmp`、`/dev/shm`；`read-only` 全只读；
  沙箱开关关闭或 bwrap 不可用时拒绝创建，绝不退回无沙箱启动），环境用
  `terminal.AgentEnv` 剔除凭据/CCWEB/TRIM_API_TOKEN 变量。`typed` 输入把 `control` 交给用户，
  `terminal_send` 随之拒绝、`terminal_close` 只释放归属，`read` 仍可用；`handback` 在前台不是 shell 时需要确认。
  bwrap 包装终端的空闲回收要忽略常驻的包装链与基础 shell，否则永远不会回收。
  终端的 `Title` 是显示名（用户终端由前端传入标签名，agent 终端取工具 `name`，缺省 `shell · 短id`），
  关闭标签后菜单靠它识别同一终端。

## 6. 网关规则（`internal/gateway`）

- 两条入口：unix socket（启动时清理残留 socket 文件并 `chmod 0660`，走 `CCWEB_BASEURL` 前缀）
  与直连 TCP 端口（**默认关闭**，开启后默认 3141、根路径、不注入 baseurl）。两份根 handler
  分别是 `Handler()` / `TCPHandler()`，通道与有效 baseurl 放在 request context 里
  （`channelOf(r)` / `s.baseOf(r)`）；SPA 的 `<base>` 与 `/api/info` 都按请求回答。
- **响应压缩在应用自己这一层**（`compress.go`，包在 `channelHandler` 的**最外层**，
  三路入口共用）。以前完全靠前置网关代劳——飞牛 nginx 开了 gzip，但**端口通道前面
  没有 nginx**，同一个应用走局域网点进来时转录（6–17 MB）与入口 JS（813 KB）都是
  裸着过去的，那正是「重进前端白屏等很久」最刺眼的一条。三条边界，缺一不可：
  - **只压白名单类型**（`compressibleTypes`：json / js / css / html / svg / text）。
    `/api/fs/raw`、`/api/fs/download`、`/api/fs/blob`、`/api/history/export` 走
    `http.ServeContent` / `io.Copy`，有 Range 与 Content-Length 语义，套一层压缩会
    同时破坏两者；图片/zip/字体本来也压不动。判据取**内容类型**不取路径，谁改走
    别的类型就自动不压。
  - **`Upgrade: websocket` 的请求整条绕过**：`upgradeWebSocket` 用的是直接类型断言
    `w.(http.Hijacker)`，包装层一挡就是 500。只给 `Unwrap()` 不够——那救得了
    `http.ResponseController`，救不了直接断言。
  - **小于 1 KB 不压**（`minCompressBytes`，与 DSH webserver 默认值一致）：错误体、
    空列表压完比原文还大。判定在第一次 `Write` 之前才落地（`gzipResponseWriter.commit`），
    不假设 handler 先设 header 再 `WriteHeader` 的顺序。
  **`Vary: Accept-Encoding` 对可压类型无条件加**（哪怕这次没压）：中间缓存必须知道
  同一 URL 有两种表示。

- 鉴权路由：`POST /api/auth/login`（密码或环境变量令牌换会话令牌）、
  `POST /api/auth/logout`（只吊销请求自带的会话令牌；无令牌也 200）。两者都不挂 `s.authed`。
- **鉴权按通道判定**：`s.authed` 与两条 WS handler 都传 `channelOf(r)`。
  `CCWEB_AUTH_TOKEN` 两条通道都校验；端口访问开启后 TCP 通道要求登录
  （`POST /api/auth/login` 用访问密码换随机会话令牌，unix socket 免密）。
  登录接口也要接受环境变量令牌并原样返回（`Guard.EnvTokenMatches`），
  否则用旧令牌部署的用户会被鉴权页挡死。
- **密码只存 PBKDF2-SHA256 摘要**（`authz.HashPassword`，随机盐）。密码唯一被接受的
  地方是登录接口；`Bearer <密码>` 必须被拒。
- **登录会话落盘、跨重启有效**：`Guard.SetSessionStore(CCWEB_DATA_DIR/access_sessions.json)`
  在网关 `New` 里接（0600、tmp+rename + 目录 fsync；磁盘上只存令牌的 SHA-256）。**不要再退回
  「会话只在内存、重启就重登」**——NAS 上每次升级都要每台设备重输一次密码。
  **落盘失败不能让登录失败**：数据目录只读 / 属主变了 / 磁盘满时，会话留在内存里照常工作，
  只把错误交给调用方记日志（重启后重登一次）。以前在这里撤会话并回 500，结果是
  「unix socket 能用、用访问密码登录整个不可用」。落盘本身在 `persistMu` 里取快照、
  在 `g.mu` 外写盘——鉴权热路径（`sessionValid`）不能持着锁等 fsync。有效期由
  「签发时刻 + 当前值」算（`Guard.SetTTLSource(settings.Store.LoginTTL)`），设置页改完对
  已登录设备也立刻生效；设置项 `login_ttl_hours` 范围 12–72、步进 12、默认 24。
- **改密码要让旧会话失效，关端口不用**：令牌里记着签发时的密码摘要，摘要一变立刻失效
  （读盘时对不上的直接丢掉）；而关闭端口访问**不清会话**——listener 已 detach，会话留着
  没有暴露面，清掉只会让「关一下再开」在每台设备上都要重输密码。
- **密码复杂度**：`authz.ValidatePassword`（≥8 位、含字母与数字、无控制字符）。
  开启端口访问必须已有密码，`settings.Apply` 与 `PUT /api/settings` 都会挡。
- **端口范围 1025–65535**（`settings.MinTCPPort/MaxTCPPort`）：前端先挡一次，
  后端 `Apply`/`ListenTCP` 再校验。保存时真的 bind 一次，端口被占用返回 400、
  设置不落盘、旧监听继续服务。
- TCP 端口是设置项（`settings.DefaultTCPPort` = 3141）。`PUT /api/settings` 碰
  `tcp_enabled`/`tcp_port` 时**先 `ListenTCP` 成功再 `Apply`**，Apply 失败把监听切回原状态；
  换端口只关旧 listener（页面不踢）；**关闭端口访问走两段式**：立刻 `detach` + 关 listener
  （端口可立即重开），500ms 后再关旧 `http.Server` 断开已有连接
  （含 WS）。**不要延迟执行 `CloseTCP`**，否则会把期间重新开启的新监听一起关掉。
  启动时 TCP 绑定失败只记日志
  （不能挡住用户去设置页改端口）；其它设置页的保存不碰监听。
- `withBaseURL` 剥离前缀，**前缀外的请求 404**（不要放行裸路径）。
- **裸前缀（`/app/<Name>`，无尾斜杠）直接当 `/` 处理，不要 301 到 `base+"/"`**。
  飞牛网关（`trim_http_cgi`）把会话凭据放在 query 上（`?token=` / ticket），301 会丢掉它，
  下一次请求就没有凭据，网关直接回 13 字节 `invalid token`（HTTP 200、text/plain，
  应用完全收不到请求）；301 还会被 webview 长期缓存，之后连新凭据都带不上。
  相对资源靠 index.html 注入的 `<base href>` 解析，不需要尾斜杠。
- **fpk 入口的 `url` 必须与 `gatewayPrefix` 逐字相同（裸前缀）**。飞牛 App 的网关凭据是
  按入口注入的：`url` 带尾斜杠（`/app/ClaudeCode/`）或落在子路径（`/app/Harness/dsh`）时，
  App 用独立 WebView 打开、短 token 不被 portal 的 `/app/token` 续期，空闲几小时后第一次
  导航就被 `trim_http_cgi` 拒成 `200 + 13 字节 "invalid token"`——请求到不了 app.sock，
  应用拦不住也重试不了，手动刷新一次才恢复。NAS 实测（2026-11）：`/app/ClaudeCode/` 55 次、
  `/app/Harness/dsh/` 5 次，裸前缀的 Terminal / WebSSH / Fluxor / fpkstudio 主入口 0 次。
  dsh 的 README/AGENTS 也记了同一条边界。**排查时别把 `{"repos":[]}\n`（同样 13 字节）当成它。**
- 设置路由：`GET/PUT /api/settings`、`POST /api/settings/test|models|verify|proxy`——
  全部敏感（有密钥），务必保持鉴权。`GET /api/health` 不带鉴权（只报存活，不回信息）。
  **`/test` 目前没有界面入口**：它与 `/models` 发的是同一个 `GET /v1/models`，
  正常路径上结论完全一样（都过 `doAuth` 与换头重试），留着只会让人再摆一颗重复的按钮。
  界面上的对话级验证走 `/verify`（指定单个模型发一次 `max_tokens: 1`，见模型页的 ✓）。
- 技能路由：`GET /api/skills`、`GET/PUT/DELETE /api/skills/doc`（写入见根 AGENTS.md 坑库 [`4.10`](../docs/pitfalls/claudebin-skills-mcp.md)）。
- MCP 路由：`GET /api/mcp`、`POST /api/mcp`、`DELETE /api/mcp`、`POST /api/mcp/enabled`、
  `POST /api/mcp/probe`。项目级操作先过 `authorizedCwd`；探测只接受已保存的服务名
  （不许把命令塞进请求体，否则等于免审批执行任意命令）。细节见根 AGENTS.md 坑库 [`4.11`](../docs/pitfalls/claudebin-skills-mcp.md)。
- 内置浏览器运行时路由：`GET /api/browser`、`POST /api/browser/install|cancel|prune`、
  `DELETE /api/browser`。安装是后台任务（接口立即返回，进度靠轮询 status，和 claude 版本
  下载同一形态）；`Deps.Browser` 为 nil 时 503。`prune` 只删升级后留下的**旧版本**运行时，
  `DELETE` 删整个 `playwright/`——两个动作不能合并（见坑库 [`4.23`](../docs/pitfalls/browser.md)）。
- 插件路由：`GET /api/plugins`、`GET /api/plugins/available`（目录分页/搜索，服务端过滤）、
  `POST /api/plugins/refresh|install|enabled|update|uninstall|marketplace`、
  `GET /api/plugins/details`。变更动作是**单槽后台任务**（并发回 409），project 作用域先过
  `authorizedCwd`；`plugin details` 只认已安装插件，未安装时回 `inspect`（清单文件）。细节见根 AGENTS.md 坑库 [`4.13`](../docs/pitfalls/plugins.md)。
- 内置搜索路由：`GET /api/search`、`POST /api/search/config|test`。配置走
  `settings.Patch`（校验与密钥语义不重复实现）。**没有 attach/detach，也没有 `search_enabled`
  开关**，而且**密钥也不再是开关**：填了走 DeepSeek，没填/失败降级到免费引擎
  （DuckDuckGo / Bing）。注册由 `EnsureSearchMCP` 维护（启动时与保存配置后各同步一次，
  命令用 `os.Executable()` 的绝对路径），**无条件注册**——免费兜底之后「没密钥就摘掉服务」
  会让免费引擎永远用不到；要关掉只有 MCP 页的「停用」。`/test` 没密钥也能打（测的是免费档）。
  细节（反爬、mkt 与语言必须配对、相关性校验、冷却落盘）见根
  AGENTS.md 坑库 [`4.12`](../docs/pitfalls/search-browser-oauth.md)。
- 飞牛授权目录路由：`GET /api/dirs`（列表）、`POST /api/dirs/remove`（撤销）。uid **只认 unix
  socket 通道上网关注入的 `X-Trim-Userid`**（不信客户端）：TCP 通道一律拒收这个头（那条路上
  没有网关，浏览器可以随便写，认它就能查/撤销别人的授权），拿不到就回空列表 + 原因；
  `Deps.Dirs` 为 nil 时同样只报原因。**没有 add 接口**：授权必须由用户在选择器/授权页确认
  （前端 `lib/fnos.ts`）。细节见根 AGENTS.md 坑库 [`4.6.2`](../docs/pitfalls/fnos-acl.md)。
- 工作区路由：`GET/POST/DELETE /api/workspaces`、`POST /api/workspaces/current`、
  `POST /api/workspaces/rename`（只改显示名）、`GET /api/fs/list`、`POST /api/fs/mkdir`
  （只接受单层目录名）、`POST /api/fs/access`（写探测）、`POST /api/fs/host-file`（宿主文件
  读取，唯一不受工作区围栏约束的接口）。目录浏览是只读但能枚举宿主目录，必须保持鉴权。
  右侧栏文件树的浏览走 `/api/fs/tree|file|raw`，下载走 `/api/fs/download`（文件原样流式、
  目录打包成 zip；一律 `Content-Disposition: attachment`，与 raw 的 inline 白名单分开，
  见下方「右侧栏路由」）。目录打包进度走 `POST /api/fs/download/job` +
  `GET /api/fs/download/job?id=` + `GET /api/fs/download/archive?id=`（扫描阶段核预算，
  超预算在写任何字节前失败；任务只在内存里、过期清理）。
- 新路由必须 `s.authed(...)`；WS 在 handler 内自行校验 token。
- `GET /ws` 有两条语义：带 `?id=<session>` 是会话通道；**不带 id 是系统通道**
  （订阅 `systemTopic`，收应用级事件，如 `claude.update`）。系统通道没有会话，
  `dispatch` 里只放行 ping 与 Git 订阅（`git.watch` / `git.unwatch`），其余命令回
  `error`——不能让它落到 nil 会话上（那是 panic）。
  定时策略不在 gateway：`cmd/ccweb` 的 `startClaudeUpdateWatch` 负责查，gateway 的
  `BroadcastClaudeUpdate()` 只负责推。
- **Git 订阅键两侧必须同一套规范化**：`git.watch` 存的是 `authorizedCwd` 给的 realpath，
  所以 `git.unwatch` 也要过 `watchKey`（`project.Validate` + `EvalSymlinks`，不重做授权检查
  ——目录可能刚被撤销，那时更要能退掉）。只 `TrimSpace` 就 delete 的话，工作区本身是软链时
  永远删不掉，监督协程会在没人看的时候一直每 3 秒跑 git。推送里的 `cwd` 回**客户端订阅时
  的写法**（`wsClient.watchAlias` 翻译 realpath），否则前端按自己那份路径比对不上，
  状态永远不自动刷新。`gitctl.Watch`（单仓库版）已删除，只剩 `WatchSet`：两套
  「读快照→比键→notify」并存迟早漂移。读失败时基线保留并标脏，恢复后无条件补推一次
  ——失败瞬间发生的改动否则永远推不出去。
- **Git 状态是推送不是前端轮询**：`git.watch {cwd}` 把仓库加进这条连接的订阅**集合**
  （`gitctl.WatchSet` 用一个监督协程每 `gitWatchInterval` 顺序读每个仓库的完整快照，
  变了推 `git.changed {cwd}`）；带 cwd 的 `git.unwatch` 只退那一个，不带 cwd 退全部，
  连接关闭时 handler 的 defer `clearWatches()` 收尾——漏了这步观察者会在 NAS 上一直
  空跑 git。分栏后一条连接可能盯多个仓库（两栏各一个 Git 面板），别退回「每个仓库一个
  协程」：并发 git status 会互相拖慢，退订也容易串。观察者的 goroutine 只能通过
  `SendJSON`（只入队）回话，不能阻塞读循环。
- **读循环里不能有「等 CLI 回包」的命令**。每条连接只有一个读循环线程，阻塞它等于让这条
  连接上的后续帧全部读不到——最要命的是审批回包：`set_permission_mode` 要等 CLI 应答
  （最长 `ModeTimeout`），而 CLI 很可能正挂在 `can_use_tool` 上等审批，于是「切模式等审批、
  审批等切模式」白等一个超时，用户点「允许」看起来毫无反应。所以 `permission_mode` 在
  独立 goroutine 里跑，失败用 `error` 事件回（`writeFrame` 只入队，跨 goroutine 安全）。
  新增命令前先问：它会不会等对端？会就挪出去。
- 对话路由：`GET /api/conversations`、`PATCH /api/conversations`（重命名/归档/置顶/touch/权限/模型）、
  `POST /api/conversations/fork`（复制出新会话，需过 `ensureCwdAuthorizedReal` 与转录存在性检查）、
  `DELETE /api/conversations?id=`（结束进程 + 删转录 + 写墓碑）、`GET /api/history/transcript?id=`（回放）。
  列表与转录响应里的 `session_stats` 与 `usage` 一样是 `omitempty`，没有统计的老记录不带。
  老版本软删除残骸：`GET /api/conversations/orphans`、`POST /api/conversations/orphans/purge`。
- **时间轴别合并**：`Record.LastActive` 是「最后一次打开」（只由 `Touch` 推进；
  `LastFor` 已删，现在没有任何生产读方，留着只是为了别让旧逻辑被误当成「还在用」）；
  `Record.LastMessageAt` 是「最后一次对话活动」
  （由 `NoteMessage` 推进，列表行的时间与排序**只用它**）。打开一条历史对话不推进
  后者——否则点一次它就变「刚刚」、还跑到列表最前，历史时间全部丢失。详见坑库
  [conversations-sync](../docs/pitfalls/conversations-sync.md) 的「三条时间轴」一节。
- 预览路由：`GET /api/history/preview?id=` 返回会话最近一问一答（按需接口；前端的概览卡片
  现在只报标题/路径/状态，不展示正文，这条路由保留给以后或外部调用）。
  `history.LoadPreview` 只读转录尾部 64KB、跳过 sidechain/meta 与本地命令回显，
  不进列表接口——列表要快，预览是按需的。
- 导出路由：`GET /api/history/export?id=` 把会话原始日志打成 zip（主转录 + 会话目录下的
  子代理转录 / meta），`archive/zip` 标准库实现。先判存在再写响应头，否则 404 会变成
  「下载到一个坏 zip」；符号链接与超大文件不进包。
- 子代理路由：`GET /api/history/subagent?id=&agent=`（读旁路转录）、
  `POST /api/session/task`（`stop_task` / `background_tasks`）。两者都要挂 `s.authed`；
  agent id 走 `[A-Za-z0-9_-]` 白名单，会话 id 走 `validSessionID`，不能拼路径。
  `POST /api/session` 带 `resume` 时：有转录走 `manager.Resume`，没有转录走
  `manager.StartFresh`（同 id `--session-id`），不带 `resume` 才 `Create`。
- 右侧栏路由：`GET /api/fs/tree|complete|search|file|raw|download|blob`、
  `POST/GET /api/fs/download/job`、`GET /api/fs/download/archive`、`GET /api/git/repos|status|diff|show|log|branches`、
  `POST /api/git/stage|unstage|discard|commit|checkout|pull`、`GET /ws/terminal`。
  全部先过 `authorizedCwd`（`project.Validate` + `workspace.Allows`），再做路径围栏；
  原始字节只放行图片/PDF 并带 `CSP: sandbox`，HTML/SVG 不得同源 inline。
  `blob` 是给前端 Office 解析器取的字节：只放行 docx/docm/xlsx/xlsm/pptx/pptm、
  ≤32MB、固定 `application/octet-stream` + nosniff（不走 inline 语义，也不扩 raw 白名单），
  别把它做成第二个通用读文件口（那个需求是 `download`）。
- `POST /api/settings/proxy` 是敏感路由；先 Apply 设置，再重启全部会话，并返回
  `{settings, sessions, warning}` 供前端直接切换。
- 部署路由：`GET /api/claude/status`、`POST /api/claude/check|install|cancel|active|source`、
  `DELETE /api/claude/version`。安装是后台任务，接口立即返回，进度靠轮询 status，
  `cancel` 幂等取消进行中的安装并清理临时目录；全部挂 `s.authed`。
  部署状态统一走 `s.claudeStatus()`（在 claudebin 的快照上补 `installed[].in_use`
  ——运行中会话数只有 manager 答得出来），不要直接 `writeJSON(w, s.d.Claude.Status())`。
  `DELETE` 的顺序是「挡生效版本 → `Manager.CloseSessionsUsing(bin)` → `claudebin.Delete`」：
  有会话还在跑的旧版本允许删，但必须先把进程结束掉再删二进制（见根 AGENTS.md 坑库 [`4.9`](../docs/pitfalls/claudebin-skills-mcp.md)）。
  `Deps.Claude` 为 nil 时返回 503，且 `/api/info` 不带 `claude_installed`。
- `POST /api/session` 与 `/api/session/ensure` 必须先 `project.Validate`，再
  `s.ensureCwdAuthorized`；移除工作区时若仍有会话在用要返回 409。
- SPA：`index.html` 注入 `<base href>`，缓存头用 **`no-store`**；`assets/**` 用 `immutable` 强缓存。
- **带扩展名的请求找不到时必须 404，不能回退到 index.html**：否则浏览器会拿到
  200 + `text/html` 的"JS"，拒绝按模块执行，整页**白屏**，而且原因极难看出
  （通常是浏览器/网关缓存了旧 index，它引用的哈希资源已不存在）。
  只有无扩展名的前端路由才回退 index.html。
- WS 写帧必须设 `WriteDeadline`；hub 广播失败会自动退订。

## 7. 测试要求

- **纯函数优先单测**：`protocol`、`process.Args/CleanEnv`、`history.extractText`、
  `gateway.rewriteBase/cacheControlFor`、`wsframe` 编解码。
- **状态机用假对端**：`session` 的测试用 `os.Pipe` 对（**不要用 `net.Pipe`**，无缓冲会自锁），
  假 CLI 按真实协议回包。
- **网关用 fake manager**：`gateway_test.go` 里的 `fakeMgr` 实现 `SessionManager`
  （含 `Resume`/`Ensure`），这样不依赖 claude 二进制。
- `trimapi` 用**临时目录里的 unix socket + 假网关**测（`newFakeGateway`）：钉住外壳字段
  （`reqId`/`req`/`appName`/`data`）、`Authorization: Bearer`、`code != 0` 映射、缺 token、
  socket 不存在与「token 每次现读」。
- 附件：`protocol.UserMessage` 负责 image/document/text content block；`gateway/ws.go`
  的 `decodeAttachments` 负责把「内容地址引用 / 内联 base64」两种形态折成 `protocol.Attachment`，
  **不再按类型或大小拒收**（对齐 dsh）。字节走流式上传路由 `POST /api/attachments/upload`
  （`attachstore.PutStream`，无类型/大小上限），发送只带 `id`（内容地址）。图片那四种
  光栅格式仍进原生 image block，其余一切走 `fileHandleText` 路径引用。
- `workspace` 的种子、增删、嵌套最长匹配、`Allows` 必须有表驱动测试。
- 对话：`conversation` 覆盖 Touch/重命名/归档/删除/嵌套 cwd/持久化；`history` 覆盖 transcript
  过滤与尾部截断；网关覆盖列表合并、删除隐藏、resume 鉴权/目录校验。
- 右侧栏：`fsapi` 覆盖路径穿越、符号链接逃逸、隐藏文件、截断与二进制；`gitctl` 覆盖
  porcelain v2 / numstat / log 解析与真实临时仓库；网关覆盖未授权 cwd、raw 类型白名单、
  WS 升级前鉴权。
- `terminal` 的 PTY 测试在 agent 沙箱里会因 `/dev/ptmx` 被拦而 skip；完整权限下必须通过。
- 表驱动 + `t.Helper()`；断言失败信息要带实际值。
- 新增导出的行为必须带测试；修 bug 先写复现测试。

```bash
cd backend && GOCACHE=$PWD/../.gocache GOMODCACHE=$PWD/../.gomodcache go test ./...
```

## 8. 常见错误对照

| 现象 | 原因 |
|---|---|
| 前端收不到审批 | 漏了 `--permission-prompt-tool stdio` |
| CLI 一个字节不输出 | 没先发 `initialize` |
| 握手超时 | `initialize` 的 response 被当成不需要的响应丢弃，或 `request_id` 取错位置 |
| 会话结束时进程残留 | 只关了管道没 Kill；检查 `Proc.Close` |
| 环境变量不生效 | 继承环境里有同名项，按「后者生效」被覆盖 |
| `go build` 报 embed 找不到 | `internal/webui/embed/` 被删空；`git checkout -- backend/internal/webui/embed` |
