# 自动化任务与会话标题

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 自动化任务（`internal/schedule` + `/api/schedules` + `ccweb mcp-ccweb`）

- **宿主级，不是 claude 的 cron**：claude 自己的 `CronCreate` / `ScheduleWakeup` / `/loop`
  是 **session-scoped**（二进制里 SDK 字段的原话：`cron tasks … that will wake this session
  later`），只能在原会话被唤醒，没有跨会话列表、暂停/恢复、运行记录，也不能新建对话。
  所以调度、存储、投递目标都由宿主负责；claude 只负责收到消息后干活。
- **一份文件 `schedules.json`**（`CCWEB_SCHEDULES_FILE`，默认在数据目录）。`Store` 每次操作前
  按 `mtime`/`size` 重新加载——主进程与 `ccweb mcp-ccweb` 子命令是两个进程，只读一次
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
  **`conversation` 这条路上「必然失败」的三件事要在保存时就挡住**（`buildSchedule`）：
  已归档、已删除、被 `/clear` 取代（`superseded_by`）——投递时才失败的话，失败原因
  只留在投递记录里，而没人看那栏。**只在目标变了的时候查**：已绑好的对话事后被归档时，
  用户可能只想改个名字，一律拦下等于这条任务再也编辑不了。工作区没带就按对话的目录
  补齐，带了对不上则拒绝（`--resume` 按 cwd 找转录）。
- **「指定对话」的界面在 `ConversationPicker`**（`SchedulePage` 的执行位置选它）：
  只列未归档的、按 `conversationTime()` 排序、标题与工作目录都能搜。**选完把工作区
  一起对齐到那条对话的 cwd**——对话属于它自己的目录，两边不一致时每轮投递都会
  `No conversation found`。排序不要用 `last_active`（见坑库 conversations-sync）。
- **模型侧有 `target=current`**（`ccweb mcp-ccweb` 的 `schedule_create`）：模型不知道
  也不该知道自己的对话 id，所以 id 由 manager 在 spawn 时注入
  `CCWEB_CONVERSATION_ID`（`manager.envConversationID`），子命令读到后校验是合法 UUID
  再用。**没拿到 id 要明确报错**，不能悄悄退回 `new-reuse`——用户说的是「在这个对话里」，
  退回去等于把任务建到了另一条对话上。
  `target=current` 要**跟着 `superseded_by` 走到新 id**（`followSuperseded`）：进程里
  那份 id 是 spawn 时注入的，中途 `/clear` 之后旧 id 上只剩墓碑，停在旧 id 上等于
  把用户刚清掉的上下文又读回来。显式给的 `conversation_id` 不做这个跟随（指名要哪条
  就是哪条，指定墓碑时明确拒绝并告诉他新 id）。
  `schedule_list` 也要带出执行位置：模型改任务时得知道它投在哪。
- **执行位置要写进两处自然语言，不能只写进 `target` 的枚举**。踩过：枚举里加了
  `current`，用户问「能不能投进当前对话」模型仍答不出来——它得先想到「该选位置」才会
  去看枚举，而它先读到的是工具 `description` 与 MCP `instructions`。所以两段里都明写
  **「先判断这段对话该投在哪，优先当前对话」**，并给出「只在明显无关时才新建 / 拿不准
  就问一句」的判据。`TestMCPCcwebAdvertisesCurrentTarget` 钉住三条（描述含 current、
  枚举四个取值、instructions 含 current）。
  另一半同样要紧：**只改文案不改二进制等于没改**。工具 schema 由 MCP 子进程启动时
  生成一次，升级 `ccweb` 之后必须**重启进程**（或等空闲回收）才会生效；排查这类
  「模型说不知道有这个能力」时，先看 `api-request-shape` 里那份 schema 是不是旧的。
- **机器人对话里默认就投回这条对话**（`resolveTarget` 的 `isBotConversation` 分支，
  只在模型没显式给 `target` 时生效）：IM 那头的人在一个聊天窗口里说话，「这个对话」
  就是那条绑定对话，没有第二个候选。按默认 `new-reuse` 建任务，到点会新建一条用户
  看不见的对话——机器人照样把结果推回聊天，但上下文与用户刚聊的那条断了，
  接着问「刚才那个再改改」就对不上。普通对话**不套**这条（否则「提醒我喝水」也会挤进
  当前对话），那里交给模型按 instructions 判断。
  **宿主兜底不等于模型知道**：模型完全可以自己「按规矩」显式传 `new-reuse`，那一支
  就绕过去了。所以 `initialize` 的 instructions 要按会话动态生成
  （`ccwebInstructionsFor(currentConversationID())`）：基础段落对所有会话相同，
  **机器人对话额外追加 `botConversationHint`**，明写「在这里建任务除非用户明确指定位置
  一律 `target=current`」。别把这句话写进公共那一段——普通对话里念成「默认 current」
  正好是宿主刻意不做的事。`TestMCPCcwebInstructionsBotConversationDefaultsToCurrent`
  钉住两侧（机器人对话含这一段、普通对话不含）。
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
- **模型入口是 MCP**（`ccweb mcp-ccweb`，服务名 `ccweb`，工具 `schedule_create` /
  `schedule_list` / `schedule_edit` + `present_files`），不是 plugin。启动时
  `EnsureCcwebMCP` 幂等注册到用户级 `mcpServers`（配置没变就不写 `.claude.json`），
  带 `alwaysLoad`（延迟加载只发裸名字，模型认不出这是「建提醒」），并在
  `SessionToolRules` 里放行这几个工具——否则每建一条弹一次审批，模型很快就学会不碰它。
  工作区默认取子进程 cwd（会话就在用户的工作区里）。
- **服务名从 `ccweb-schedule` 收敛成 `ccweb`**（它现在还带交付文件声明，往后还会有别的
  通用增强）。旧名由同一个 `EnsureCcwebMCP` 在启动时 `Delete` 掉：内容完全由本应用生成、
  用户也不能编辑，没有要搬迁的数据。**别把旧名加回 `builtinUserMcpServers`**——那是
  「这个键名由我们维护」的名单，留着旧名等于承认它会一直存在。
- **界面**：侧栏「自动化任务」入口在**「历史记录」之上**（展开态与收起态都有），
  打开后是整页视图（`SchedulePage`）——**列表是整页，新建/编辑是弹窗**（`Dialog`，
  与 BOT 页的「添加机器人」同一个形状；原来是整页两态，编辑器长到七八项设置之后
  整页切换会把「改一项再回列表」变成两次页面跳转）。列表按计划时间排序、带状态、
  规则摘要与会话设置摘要；弹窗里是名称 / 内容 / 执行位置（新建对话并复用 / 每次新建 /
  指定对话，选后者时多一颗「选择一条对话」按钮 → `ConversationPicker`）/ 关联工作区 /
  运行时间（引导式控件 + cron 文本框）/ **会话设置** / 保存 / 暂停恢复 / 立即执行 /
  删除 / 最近投递记录。时间规则文案与本地时间换算在 `lib/scheduleRule.ts`（纯函数、有单测）。
  **界面上的目录一律显示工作区名，不是绝对路径**（`lib/conversations.workspaceNameFor`：
  落在某个授权工作区里就显示那个工作区的名字、没配 `name` 用目录名、未授权目录用自己
  的目录名）：编辑器的「关联工作区」（下拉选项与「指定对话」时的只读展示）与
  `ConversationPicker` 的行都是。完整路径进 `title` 悬浮提示，搜索仍然认路径与工作区名
  （用户照着屏幕打的是名字）。**投递记录也不显示对话 id**——一串 UUID 对用户没有信息量，
  只显示「时间 + 成功 / 失败（+ 原因）」；成功那条仍然可点，点了进那次投递的对话。
- **列表靠推送刷新，不靠用户手点**（`schedules.changed`，系统通道）。任务原来只在打开
  这一页时 `load()` 一次，之后没有任何地方会重拉——「A 设备新建/改了/删了任务」在 B 设备
  上永远看不见，到点投递写回的运行记录与下次时间也不会出现。解法与 `settings.changed`
  一样：只带信号不带载荷，前端收到就 `GET /api/schedules`。
  **三个写入方都要覆盖，少一个就有一类变化没人知道**：
  ① 面板的四个写接口（本进程）；② 调度循环的投递记账（本进程，`UpdateRun`）；
  ③ `ccweb mcp-ccweb` 子进程（模型建的提醒，**另一个进程**直接写文件，它没有 Hub、
  推不出来）。①②可以在 handler 里广播，③不行——所以统一由主进程
  `StartSchedulesWatchLoop` 盯 `schedules.json` 的指纹（mtime+size，与
  `Store.reloadLocked` 同一对判据），变了就推。**别再给调度器加 OnChange 钩子**：
  两条路都推会让一次投递惊动两遍，而文件监视已经覆盖它（延迟最多一个 interval，
  3 秒；任务最小间隔是 1 分钟，够用）。
  前端除了收推送，还要：断线重连后补拉一次（推送不补发）、切回前台
  （`focus` + `visibilitychange`）补拉一次、页头留一颗「刷新」兜底；
  编辑器里的「运行记录」是组件本地 state，`tasks` 变了要跟着重拉（否则开着弹窗时
  看到的还是打开那一刻的旧记录）。回归路径：`gateway.TestSchedulesWatchLoop*`
  （本进程写 / 另一个进程写 / 文件没变不推）、`store/eventBranches.test.ts` 的
  「schedules.changed 重拉一次任务列表」。
- **会话设置是逐任务的**（`schedule.TaskSettings`，与 `bot.BotDefaults` 同一个形状
  与理由）：模型 / 推理档位 / 权限档位 / 会话模式四项，**空值 = 沿用投递那一刻的
  全局默认**。定时任务那条路上没有人看着——权限档位默认那档若是「每步都问」，
  CLI 会一直卡在审批上，所以界面里明写「建议用仅查看 / 工作区内修改」。
  三条实现细节，改之前先想清楚：
  - **投递时的优先级分两种目标**：
    - `new-reuse` / `new-each`：那条对话是**本任务建的、只有它在用**，所以任务显式配了
      的那几项盖过全局默认（`DeliverScheduledTask` 里逐个 `if t.Settings.X != ""`），
      改了模型却要等对话重建才生效等于那个设置是假的。
    - `conversation`（指定对话）：**一律沿用那条对话自己的设置**（模型 / 推理档位 /
      权限档位 / 会话模式），任务里的那几项对它没有意义。它是用户的另一条正常对话，
      任务只是往里投一句话，按任务里的设置把它重开成别的样子没有道理（沙箱是启动参数，
      悄悄换档会让「仅查看」突然能写文件）。
      因此**这三个入口都要把 `conversation` 任务的 `settings` 清空**：
      `buildSchedule`（HTTP）、`scheduleCreate` / `scheduleEdit`（`ccweb mcp-ccweb`）、
      以及前端编辑器的提交（`targetKind === "conversation"` 时不带 `settings`）。
      只清一处的话，另外两条路会写进一份**不生效**的设置，而 `schedule_list` 与列表摘要
      会把它念出来——用户以为「这条任务按仅查看跑」。前端同时把整块「会话设置」隐藏，
      换一句「沿用这条对话自己的设置」。
  - **权限档位与会话模式要在轮末补写**：投递那一刻转录往往还没落盘，`Ensure` 什么
    也写不进去，而两者都是进程启动参数——不补的话空闲回收后重开会回落全局默认。
    所以 `pendingTurn` 带上 `permMode` / `mode`，`finishPendingTurn` 补写（**优先取
    进程自己报的那份**：组合档折成原生值之后，记录该记的是真正生效的那个）。
    **补写要用「实际起进程那一份」**：`DeliverScheduledTask` 里取 `turnPerm` / `turnMode`
    （`conversation` 目标是对话自己那份），不能写死 `t.Settings.*`——否则「指定对话」
    的任务会把一条正常对话的档位改成任务里存的那份（或者空值把记录冲掉）。
    **但补写不能只靠 `Ensure`**：它只补「记录还没有就填上」的字段（Cwd / 时间），
    已存在的记录上**忽略** `PermissionMode` / `Mode`。而 new-reuse 任务从第二轮起
    记录早就存在了——只 Ensure 的话档位永远写不进去（`TestScheduledTurnEndWritesPermissionOnLaterRounds` 钉着）。要在 Ensure 之后单独走
    `SetPermissionMode` / `UpdateMetaMode`（那两个是「有值就覆盖」）。
  - **PATCH 不带 `settings` 字段 = 保持原样**（请求体里是指针）：只改名字、以及模型的
    MCP 那条路都不带它，按值处理会把已存的设置静默清空。
- **时间控件全部自绘**：`DateTimeInput`（日期 + 时刻）与 `TimeInput`（只有时刻，
  两者共用 `TimeColumn`）。**不用原生 `<input type="time">` / `<input type="datetime-local">`**——
  它们的显示格式由浏览器 locale 决定，`lang` / `hour12` 都改不了，中文界面在英文
  locale 的浏览器里会显示成 12 小时制，而规则摘要写的是 24 小时制，用户会以为时间没存上。
  两个已经踩过的坑：
  - **`top` 与 `bottom` 都要传给面板**：`useAnchoredPanel` 向上展开时返回的是
    `bottom`（贴住触发器上沿），`top` 是 `undefined`。只传 `top` 的话面板落到
    `position: fixed` 的默认位置（视口左上附近），**触发器在页面下方时看起来像
    「点了没反应」**（用户截图报过，手机上尤其容易踩）。
  - **那一行不能是 `<label>`**：`<label>` 会把其中任意位置的点击转发给第一个
    labelable 后代，而 `TimeInput` 的触发器是 `<button>`——也是 labelable。于是点
    「时间」两个字、点右边的时区文字，都会把面板打开（截图报过）。用 `<div>` +
    单独的说明文字；控件自己的 `aria-label` 已经够读屏用。
- **没做的**：一条任务的投递如果正赶上目标会话在跑，就是普通写入 stdin（并入下一轮）；
  没有 DSH 那种「排队中禁用编辑」的会话级锁。运行时长的统计、跨设备通知也都没有。

## 会话标题（谁说的算）

- **两个来源，CLI 优先**：转录里的 `custom-title`（终端 `/rename`、IDE 插件、`--name`、
  别的客户端 `rename_session` 都会写）、其次 `ai-title`，都没有才退回首条 user 消息的
  前 80 字（`history.summarize`）。同一份转录可能有多行标题，**取最后一行**。
  「首条 user 消息」这一档要过 `history.userInputCommands` 的还原（`/goal <条件>` 的
  包装行算用户说的话，`/model` 那类回显不算）——与前端 `USER_INPUT_COMMANDS` 同一份名单。
  漏了这一步、自动标题又失败一次，侧栏就显示「未命名」（见 mention-tasks 的 `/goal` 一节）。
  应用元数据里的 `conversations.title`（用户在本界面重命名 / 后端自动标题 / 下面那条
  事件写的）比两者都优先——`GET /api/conversations` 的合并顺序是「metadata 覆盖
  history」。`title_source` 决定它还能不能被自动标题覆盖（见下面「实现」）。
- **`system/session_title_changed` 只代表「别处改了名字」**：CLI 的 schema 注释写得很清楚，
  它 announce 的是会话名、**不是 AI 生成的标题**（`given_by` 也不在我们的帧里）。
  接它是为了让在终端里改的名字能进侧栏；不接的话不只是「看不见」，用户在这边再改一次名，
  旧标题还会被这边的记录盖回去，两边永远对不上。
  链路：`protocol.SessionTitleOf` → `session.noteTitle`（**同名去重**，CLI 明确要求把
  重复帧当作没变化）→ `KindSessionTitle` → `gateway.NoteSessionTitle` 写
  `conversation.Rename` → 推 `conversations.changed`。前端另有一条 `session.title`
  就地改本地那一行，省掉一次全量重拉（它要重扫全部转录）。
- **自动 AI 标题不走 CLI**（2.1.329 实测）：`-p stream-json` 跑完整轮既不写
  `ai-title` 行，也不发 `session_title_changed`；CLI 的 `generate_session_title`
  控制请求只在交互式/宿主驱动的路径上自动触发，而且它走 structured outputs
  （`output_config.format`），自建中转原样返回纯文本时一律判 null
  （`[claude-code:unrecognized_model] query_source=generate_session_title`）。
  所以 ccweb 自己直接 POST `{ChatBaseURL}/v1/messages`，只要纯文本输出。
- **实现（`gateway/title.go` + `settings/title.go`）**：
  - 触发点在 `ws.go` 的 `prompt` 分支，用户消息写进 stdin 后异步发请求，**不等回合结束**；
  - 两种节奏（**设置 → 通用** → 会话标题，只有这两档、没有关闭）：
    `first-prompt`（默认，仅 `!hadTranscript`）与 `every-prompt`（每条正常消息；
    插话 `priority=now` 不算）；
  - 模型复用**该对话记录的** `Provider` / `Model`（`conversation.Record`），不另设标题模型；
  - 预算对齐 DSH：目标 5 词语 / 10 个 CJK 字；`maxInputBytes=4096`、
    `maxOutputTokens=32`、`timeout=5s`；超预算**直接失败保留旧标题**，不截断；
  - **两次尝试，先关思考再放大预算**（`GenerateTitle`）：
    ① `thinking: {type:"disabled"}` + 32 token → ② 去掉 thinking + 256 token。
    第 2 次只在值得重试时发生（`titleRetryable`：`max_tokens` 截断、4xx 参数被拒、
    超时都算；401/403/429 与输入超预算不算）。
    **别只留其中一档**，实测 2026-12（4 个提供商 6 个模型，每档各 3 次）两个方向
    各有一个反例：
    - `cn:hy4flash-free` **忽略** `thinking.disabled`、照样吐 thinking，32 token 全被
      吃掉 → 带它 0/3，不带它 3/3。只留第 ① 档等于把一个能用的模型改坏；
    - `deepseek/deepseek-flash` 不带参数时 1/3（`out=57` 全是思考），带 disabled 3/3
      且只输出 3 个 token。只留第 ② 档能跑，但每条新对话白烧 50 倍 token。
    两档串起来之后 6 个模型 × 5 次 = 30/30 全成功。
    拒绝时端点回的是**明确的** 422（`thinking.type: unknown variant … expected one of
    adaptive, enabled, disabled`），所以「参数不被接受」是可识别的，不必靠猜。
  - **不要用 `output_config.effort` 做降级**：实测 wb2api 上直接 5 秒超时、
    deepseek 上照旧先吐 thinking 再被 `max_tokens` 截断，两个端点都不认这个开关。
  - `every-prompt` 的输入是该转录里所有合格人类消息（`history.TitleMessages`，
    过滤规则与 `summarize` 的标题口径一致）加上刚发出的这条；超 4KB 保留旧标题；
  - **`Record.TitleSource` 区分 `user` / `auto`**：手动改名、终端 `/rename`、
    定时任务/分叉预设标题都是 `user`（pinned），自动标题不得覆盖；老记录
    `Title` 非空但无来源时按 pinned 处理。清空标题会一起清来源，下一轮可重新接手；
  - **每条对话一个 revision + AbortController**：新 prompt 取消旧请求，写回前
    校验仍是当前 job；慢的旧请求即使忽略取消也不能提交（对齐 DSH 的 supersede）；
  - 已有自动标题时作为 `currentTitle` 交给模型，并要求「仍然准确就原样返回」；
    追问、同主题补充、谢谢、继续不构成改标题理由；
  - 标题变化推系统通道的 `conversation.title {id,title}`，前端**就地改一行**，
    不推 `conversations.changed`——every-prompt 下那会让每个连接重扫全部转录；
  - 失败只记一条日志（不带消息正文/密钥），保留首条消息兜底标题；**两档都失败才记**，
    不在失败之后无限重试（只有上面那一次参数退回，没有退避队列）。
  - **输出清洗是必须的，提示词挡不住**（实测中转模型很爱先写一行「新标题建议：」
    再在下一行才写标题）。`titleFromOutput` 按 DSH 的 `titleFromOutput` +
    `normalizeSessionTitle` 同一思路做四步：删控制序列/C0-C1/零宽与方向符 →
    逐行跳过纯标签行（`新标题建议：` / `标题：` / `Title:` / `New title:`）→
    剥行首标签 → 剥整行星号与成对引号、压平空白再截断。**纯标签行没有正文时
    返回空**，调用方按失败处理、保留旧标题——绝不能把「新标题建议：」存成标题。
    只认「…标题建议 / title / new title」这种明确标签，光秃秃的「新标题」不当标签，
    否则正常标题会被误丢。控制字符那段必须用 `\x{...}` 写，C1 区间的字节转义会让
    `regexp.MustCompile` 直接 panic（invalid UTF-8）。
  - **字节硬上限 80（`TitleMaxBytes`）是最后一道，必须有**（对齐 DSH 的
    `maxTitleBytes: 80`）。提示词写着「目标 10 个 CJK 字」，模型并不总听。实测
    2026-12 三种真实形态，全都通过了上面那串清洗、被当成有效标题存了下来：
    - 44 字，**把用户那句首条消息原样抄回来**（那句本身就是一句像标题的话）；
    - 62 字，模型把自己的改名理由写进标题（「原标题只覆盖了第一条消息；新标题把
      三项改动…都纳入」）；
    - 60 字，模型把对输入的**分析**当标题（「这个 JSON 里没有任何『如何生成标题』
      的规则——currentTitle 是结果…」）。
    症状是「标题没变」或「标题像解释」。**别指望「判定标题像不像原句」这种启发式**
    ——模型 15 次里有 14 次给的是合格短标题，只有偶然一次照抄，按内容判会误伤。
    按长度收就够：`clampTitle` 先按 `maxTitleRunes`(120) 防纯 ASCII 长句，再按
    `TitleMaxBytes`(80) 防 CJK 长句，**按 UTF-8 字节而不是字符**（CJK 一字 3 字节，
    按字符算对中文宽 3 倍，DSH 的 `truncateTitleUtf8` 也是按字节）。
    超预算时**截短而不是返回空**：返回空等于「标题完全不变」，正是要修的现象。
    断点先找标点/空白（窗口 24 字节，中文没有空格，DSH 的 `fallbackMaxWords: 5`
    那套用不上），找不到就硬切、再用 `dropUnclosedBracket` 去掉「切在 `（` 里」
    那半段——否则标题里会留下 `…把三项改动（删除状态`。
    注意 `gateway.normalizeTitle` 的 `maxTitleRunes` 是**用户手动改名**的上限，
    与这里无关，别跟着一起收窄。
  - **元描述前缀单独一层**（实测）：模型会输出
    `Claude Code 自动生成会话标题：动态更新实现与设置项调整`——前半截是它在说
    「我要给你起名」，不是标题，而且它带产品名、不带标签词，`titleLabelOnly`
    与长度截断都碰不到。提示词里显式禁掉这类自指并给正例/反例，同时
    `stripMetaPrefix` 兜底：只剥「(产品名) + 自动生成/新/建议/拟定 + 标题|title +
    冒号」，**冒号后必须有正文**，否则不动（那是纯标签行，由 `isMetaOnly` 判失败）。
    别把规则放宽到「任意冒号前全部丢弃」——`标题栏样式：改成深色`、
    `修复登录崩溃：正则匹配失败` 这类真标题会被切掉。
  - **模型会照输入的格式回 JSON**（实测直接回了 ` ```json {"title": …} `）。
    提示词把输入用 JSON 包装，模型就镜像这个格式，而逐行取第一行的老逻辑会把
    ` ```json ` 存成标题。所以 `titleFromOutput` 先走 JSON 解析（`titleFromJSON`：
    切出 `{…}` 解完整 JSON，认 `title` / `new_title` / `session_title` /
    `suggested_title`；解不出再用正则从被截断的残缺 JSON 里捞字符串），
    拿不到才逐行看纯文本；两条路都跳过代码围栏行（` ``` ` / ` ```json ` / `~~~`）
    与 JSON 残片（`{`、`}`、整行 JSON、`"key": …`）。残缺 JSON 里**没有 title 字段
    就返回空**（保留旧标题），绝不能把 `{"reason": …}` 整行当标题。提示词里也补了
    「不要回 JSON、不要用代码围栏」。
  - **行内标记要在认标签之前剥**（实测 `**标题：** \`新闻与天气查询\``）：模型会把
    标签局部加粗、把标题套反引号。`cleanTitleLine` 的顺序是「压空白 →
    `stripInlineMarkers`（成对 `**`/`__`/反引号）→ 引号 → 行首标签 → 元描述前缀」，
    顺序反了的话行首是 `**` 而不是「标题」，标签识别不到，整行连同星号被存成标题。
    **只剥成对标记**：单个 `*`（`修复 *.go`）与下划线（`foo_bar`）是通配符/标识符，
    动了就是另一种 bug。
  - **块级前缀 + 残留兜底（A+）**：模型还会把标题写成 Markdown 块级元素
    （实测 `# 会话标题更新`）。`#` 是**行首单侧前缀**，前面几层专治「成对行内标记」
    的规则都碰不到它；更糟的是它挡在行首，`titleMetaPrefix` 的 `^` 锚点匹配不上，
    **连元描述判定一起失效**。所以加 `stripBlockMarkers`（heading / 无序列表 /
    有序列表 / 引用 / 闭合式行尾 `#`），要求**标记后跟空白或行尾**——否则
    `#1 优先级排序`、`-1 修复偏移`、`1.5 版本兼容`、`C# 项目迁移` 都会被误伤。
    剥完再走一遍标签/元描述判定（会嵌套：`## **标题**：x`）。
    最后 `hasResidualMarkup` 做白名单式收尾：仍带块级语法、落单 `**`、奇数个
    反引号、表格行 → **返回空、保留旧标题**。宁可标题不更新，也不要把半截语法
    塞进侧栏。纯文本路径改成「先 `cleanTitleLine`、洗完非空才采用」，这样标签行/
    元描述行/纯标记行都自然洗成空串被跳过，不必在循环里再排一遍判定顺序。
  - 出站必须复用 `Provider.ChatBaseURL()` / `NormalizeAuth` / `proxyClientWithTimeout`，
    不要手写第二套地址、认证与代理规则。

- **没有可命名的正文时标题留空，绝不拿 id 兜底**（用户截图报过两次，同一个根因）。
  `history.summarize` 从前在结尾写 `s.Title = strings.TrimSuffix(filepath.Base(path), ".jsonl")`，
  而转录文件名就是会话 id，于是界面上出现一串 UUID：
  - **只发了图片 / PDF 的对话**：`extractText` 是空串（`image` / `tool_result` 块都没有
    `text`），没有可命名正文 → 永久停在 id 上；`maybeGenerateTitle` 对空正文也直接
    return，连自动标题都不会有。现在是空标题 + 前端占位「未命名」
    （`lib/labels.conversationTitle` 的第四个参数 `messages > 0`）。
  - **新对话发出首条消息后的闪一下**：CLI 把首条 user 行写进 jsonl 之前，
    `watchFirstTranscript` 探到文件存在就广播 `conversations.changed`，那一次摘要里
    还没有正文 → 标题退回文件名 → 侧栏从「新对话」闪一下 UUID 再变成标题。
    留空之后这个窗口显示的是「新对话」，不会再有过渡态。
  回归路径：`history_test.go` 的 `TestListLeavesTitleEmptyWithoutUserText` /
  `TestListImageOnlyKeepsTitleEmpty`，`labels.test.ts` 的「有消息但没有可命名的正文」。
- **旧版本写坏的 `title == id` 记录要在 `conversation.Open` 里清掉**
  （`dropIDTitles`）。那种记录是「文件名兜底 + `ensureConversation` 收养」两件事凑出来的，
  收养时没有 `title_source`，`TitlePinned` 对「无来源 + 标题非空」按 pinned 处理，
  于是**永久**卡在 UUID 上、自动标题再也写不进去。`title_source: user` 的不动
  （用户真把标题粘成一串 uuid 也是他的自由）。清完只在真的改了时才回写一次。
- **「有消息但没有标题」不等于「新对话」**：前端 `isNewChat` 必须同时看
  `messages === 0` 与标题为空。少了 `messages` 那个条件，纯图片对话会永久停在居中
  布局、侧栏不摆操作按钮，还会被 `blankConversations` 当成可复用空壳（`createSession`
  会删掉 stale 的那些）。少了标题那个条件，定时任务 / 分叉先落的「带预设标题、还没有
  消息」的记录会被当空壳收走。
- **新对话落地那一刻，列表里必须已经有这一行（乐观插入）**。
  `materializeNewChat` 拿到 id 后会 `setActive(id)`，而草稿行只在
  `newChatDraft === true` 时渲染（`setActive` 先把它清掉）——真实那一行却要等
  `GET /api/conversations` 回来（要先扫全部转录，NAS 上几百毫秒到秒级）。
  于是侧栏「新对话」原地消失、过一会儿再冒出一行标题，中间那一帧还会因为组里
  暂时为空而写「暂无对话」。修法是拿到会话后立刻 `upsertConversation` 插一行
  （标题空、`messages: 0`、`live: true`），列表刷新随后整份覆盖它。
  `upsertConversation` **只补空字段、取 `messages` 较大值**：推送与刷新是两条
  并发的路，谁也不该把更全的那份盖回「空标题、0 条消息」。它也不碰
  `conversationsSeq`——那不是一次快照。
  回归路径：`createSession.test.ts` 的「会话建好就立刻出现在列表里」与
  「列表刷新回来后标题与消息数按后端那份走」（用 `h.listGate` 卡住刷新复现窗口）。

## 侧栏那行的「自动化任务」标记

- **标记是照 `schedules.json` 现算的，不存 `conversations.json`**
  （`gateway.scheduleOrigins`）。任务会被改目标、暂停、删除、跑完结束——存下来就得在
  每一条写路径上同步清，而标记要回答的是「**此刻**这条对话还会不会被投递」。
- **`Target` 与 `Deliveries` 两个来源都要读，缺一个就漏一整类对话**：
  - `Target.ConversationID`：`conversation` 与 `new-reuse` 钉在一条固定对话上
    （后者首次投递后回填）——这是「之后每轮都投给它」的那个；
  - `Deliveries[].ConversationID`：**`new-each` 只在这里出现**。它每次新建一条对话、
    `Target.ConversationID` 永远是空的，只读 `Target` 的话 `new-each` 造的对话
    永远不会有标记。
- **不按状态过滤**：`ended` / `paused` 的任务不再投递，但它建的那些对话照样该标着
  来源——那是「这条怎么来的」，不是「现在还在投吗」。
- **文案说「自动化任务」，不说「由任务创建」**：`conversation` 目标投的是**用户自己
  选的**那条已有对话，任务只是往里投；写成「创建」在那类对话上就是假话。前端标签统一
  是「自动化任务：<名>」（`lib/conversationOrigin`）。
- **与机器人标记是两枚独立的图标**，可同时出现（任务投给一条绑过聊天的对话）。
  判定收在 `frontend/src/lib/conversationOrigin.ts`，行内并排画、概览各一行。
  回归：`conversations_origin_test.go` 的三条 + `Sidebar.test.tsx` 的「来源标记」那组。
- **派生字段就要管推送：四条写路径都会改「哪条对话有标记」，全都要
  `BroadcastConversationsChanged`**。标记不在 `conversations.json` 里，前端只能靠重拉
  才看得见，漏推的症状是「新建任务 / 解绑聊天之后，侧栏那一行的标记要等别的动作才变」：
  - `POST /api/schedules`（新建）、`PATCH`（可能改 `Target`）、`DELETE`（任务没了，
    它钉的那条与 `Deliveries` 里那几条的标记都要消失）；
  - `POST /api/bots/bind`、`POST /api/bots/bind` 的解绑（`handleUnbindChat`）、
    `DELETE /api/bots`（机器人名下所有标记一起失效）。
  新建时哪怕 `Target.ConversationID` 还是空的也照推：条件是「有些新建推、有些不推」，
  以后必然漏。代价只是一次轻量 GET。
  **这会让「创建任务推几次」的既有测试计数变化**——`TestScheduledTurnEnd…` 那两条
  要在 `createTask` 之后先 `rec.take()` 消费掉创建那一条，别改成「不推」。
