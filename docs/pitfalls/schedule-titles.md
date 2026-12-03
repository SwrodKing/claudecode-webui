# Schedule titles

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 自动化任务（`internal/schedule` + `/api/schedules` + `ccweb mcp-schedule`）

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

## 会话标题（谁说的算）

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

