# 前端流式渲染与 system 帧

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 前端侧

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
- **但「从历史记录点回旧 id」这条路曾经根本不存在**：`handleListConversations` 不带
  参数就是侧栏视图，而侧栏与历史记录页读的是**同一个接口、同一份 store 列表**，于是
  `delete(byID, id)` 把两条视图一起挡掉了——代码注释写着「历史记录里还能翻到」，实际
  翻不到。误触一次 `/clear` 之后旧转录完完整整躺在磁盘上，界面上能看到的只有「对话没了」。
  现在：接口支持 `?include_superseded=1`（照 `git_api` 的 `staged` 用 `strconv.ParseBool`，
  非法值按「不含」处理），历史页带它、侧栏**永远不带**；store 在同一份回包里按
  `superseded_by` 拆两路——`conversations`（侧栏、新对话页、断线恢复都读它）与
  `supersededConversations`（只有历史页读）。**不要在渲染层再过滤一遍**：那也是「同一个
  规则写两处」，拆点只有一个（`refreshConversations`）。
  两个容易漏的消费点：① `openConversation` 必须**两份列表都查**，只查 `conversations`
  会把这条唯一的找回入口报成「对话不存在或已被删除」；② 历史页那条「已归档禁止点开」
  的拦截要用这一页自己的行（被取代的那条不受限，点开就是恢复）。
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
- **上游报错要拆字段，不能整段原样贴**：CLI 包装的那句正文是
  `API Error: <人话> · <JSON 载荷>`，载荷里才是要读的东西（原因 `msg`、报障用的
  `requestId`、配额重置时刻 `resetAt`）。原样渲染的结果是「一坨转义过的 JSON 占半屏」，
  而真正该看到的「使用量已超出频率限制」埋在中间（用户截图报的就是这个，第一版只加了个
  红框、字段没拆，被当场指出来）。现在走 `lib/apiError`（纯函数）+ `ApiErrorCard`：
  - 两种形状都认：第三方兼容网关的平铺信封（`code`/`msg`/`requestId`/`resetAt`）与
    Anthropic 原生（`{"type":"error","error":{type,message}}`）。**不写死某一家网关**。
  - `resetAt` 载荷里是**十位秒**，当毫秒用会显示 1970 年；`code:6004` 这类业务码不能被
    当成 HTTP 状态码。界面上的重置时刻标「本地时间」——网关 `msg` 里那个是它自己的时区。
  - `API Error: 400 bad request` 这种没有载荷的，状态码单独成胶囊、正文只留 `bad request`
    （不把 400 说两遍）。
  - `isApiErrorMessage` 那条 assistant 消息**不是模型的回答**：`MessageList` 单独分支渲染，
    不进 `AssistantBubble`（否则它会被选区引用当成「模型说的话」，也会出现在导出的
    「## Claude」下面）。`hiddenReplyIds` / `replyDividerIds` 也把它排除在「正文段」之外
    ——算进去的话轮末挂一条报错会把真正的回答当成过渡正文藏掉，收起态下只剩一张错误卡片。
  - 同一个错从两条路进来（这条 assistant 消息、`result.result`），**两处共用同一个组件**
    （`ResultBar` 也用它），否则「同一个错在界面上的样子取决于它是从哪条帧来的」。
  - **按类别给「该怎么办」**（`ApiErrorKind`：auth / quota / rate_limit / context /
    server / network / unknown）。同一句 `Request rejected` 对这几件事的处置完全不同，
    只摆原话等于什么都没说。分类顺序**不能重排**：
    ① 认证优先（403 也可能是「额度用尽」，但用户该查密钥不是充值）；
    ② 配额只认明确说法（402 / `insufficient_quota` / 「余额不足」「请充值」）；
    ③ **限流排在「用量超出」类关键词之前**，且 `resetAt` 存在就判限流——截图那条 429
    正文写着「您的使用量已超出频率限制」，字面像配额，但**有重置窗口就说明等得及**，
    按配额处置会让用户去做一件没用的事；
    ④ 上下文超限；⑤ 5xx / 连不上。认不出来落 `unknown`，原文照样显示。
  - **限流的等待时间报相对量**（「可重试 · 约 42 分钟」），不自己算绝对时刻：服务端
    `resetAt` 是绝对时刻，两台设备时钟差几分钟就显示成两个不同的「几点重置」。
    倒计时锚在浏览器渲染时刻（`useRemaining` 的 `Date.now()` + 30 秒定时器），
    不信任宿主时钟——对齐 DSH 的 retry 倒计时。上游 `msg` 原文里的时刻照常显示（那是
    它说的话），只是我们不再另算一个。
  - **卡片默认折叠，收起态只有一行**：网关报错的正文动辄四五行，摊在对话里会把上下文
    挤掉；而把它读了几遍的用户看一眼状态码 / 业务码就知道该怎么办（429 = 等一会儿、
    401 = 换密钥）。所以收起时**只留一行摘要**：`▸ ⚠ 上游报错 · HTTP 429 · 6004 ·
    Request rejected (429)`——状态码、业务码、以及冒号后面那半句原因。**正文、建议、
    `可重试`、请求 ID、原始响应一律不在收起态渲染**（第一版把正文折两行留着，还是占
    掉一块地方，被指出「没必要把详情展示出来」）。没有载荷的报错（`API Error: Unable to
    connect …`）标题行与正文是同一句，收起时由标题行承担，不会只剩「上游报错」四个字。
    标题行整行都是开关（触屏上小箭头太难命中），状态走 `aria-expanded`，箭头用
    `IconChevronRight` + `rotate-90`（与 `Collapsible` 紧凑档同一套）。
    折叠状态是组件内部的 `useState`，**不进 store**——跨设备/跨回放同步一份展开状态只会
    让刷新之后某张卡莫名其妙是开的。唯一的例外是设置页「验证模型」：那是用户主动点出来
    的结果，走 `defaultOpen`，不要逼他再点一次。
  - **认证类错误不回显上游原文**：provider 的 AUTH 消息常回显密钥的一部分「帮忙排查」，
    但那是凭据——进了界面状态就可能被截图、被导出、被复制。`parseApiError` 把
    `message` / `headline` / `payload` 一起清空（`headline` 也要清：`invalid api key
    sk-…` 正是从载荷前面那半句漏出去的），诊断价值由 `status` / `code` / `requestId`
    承担；摘要走 `apiErrorSummary`（它自己兜住「没有 message」，**不要**在调用方写
    `info.message ?? info.raw`，那会把凭据又捞回来）。对齐 DSH 的
    `if (code === 'AUTH') message = ''`。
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
- **中断之后 CLI 还会写一条合成回答 `No response requested.`，它必须被丢掉**：
  实测 2.1.346，**中断一轮 → 重启进程（换档位 / 空闲回收 / 手动重开）→ 再发一条
  消息**，转录里会出现一条 `type:"assistant"` + `model:"<synthetic>"` + 正文
  `No response requested.` 的行（usage 全 0、`madeBy:"other"`），位置在「已中断」
  标记与新提问之间。它**从不下发实时流**（同一份转录对照 stdout：一条都没有），
  所以症状是「刷新之后界面上多出一句英文」——用户截图报的就是这个。
  判据见 `isSyntheticEmptyReply`（前端 `lib/normalize/assistant.ts`、后端
  `history.isSyntheticEmptyReply` **两份镜像，两边都要改**：后端那份管列表的
  消息数与侧栏悬浮预览）。**必须带 `model === "<synthetic>"` 且整条只有一个
  text 块**：真正的回答里恰好是这句话时（用户问「你刚才说了什么」）照常显示，
  `isApiErrorMessage` 那类合成行（`API Error: …`）也不能被当成空回答吞掉。
- **其他终止方式同样要收尾**：① 任何 `result`（成功/失败/中断）到达时都要
  `settleStreaming`，否则没有完整 assistant 消息的回合会留下永远闪的流式光标；
  WS `closed`（进程没了）时 store 也要收尾。② 上游报错时 CLI 先用一条
  `isApiErrorMessage`（camelCase，snake 也认）的 assistant 消息包装「API Error: …」，
  `result` 里再给同一段原因——`applyResult` 若发现最后一条回答带 `apiError` 且已包含
  该原因，就不再重复。③ 模型拒答（refusal）的 result 是 `subtype:"success" + is_error:true`，
  `ResultBar` **不能把 "success" 当失败子类型展示**；`error_max_structured_output_retries`
  已补中文。④ 进程异常退出**界面上什么都不显示**：`closed` 被当成正常状态（「这条对话的
  进程没在跑」），没有横幅、没有重连按钮（见
  [frontend/docs/pitfalls/conversation-flow.md](../../frontend/docs/pitfalls/conversation-flow.md)
  规则 28 与 `frontend/AGENTS.md` 第 3 节）；也**没有退出原因**可用——`Session` 拿不到退出码，
  要说得更细得先让 Transport 暴露进程状态。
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
  **书脊（`BOOK_SPINE`）必须常驻，且不能只靠翻动页**：左右两页只在 `(12, 7.6)` /
  `(12, 17.8)` 两端相接，中间本是空的；不画常驻书脊时书脊处是一道贯穿的缝，而翻动页
  带 `Z`（闭合边正好落在 `x=12` 上），立起来那一帧才在缝里临时冒出一根竖线、44% 又随
  它淡出——同一个图形在时间轴上前后不一致，用户看到的是「翻的时候忽然多出一根棍」。
  那根线要与两页同色同宽、端点用圆头（`(12, 7.6)`→`(12, 17.8)`，与两页接缝的圆头
  重合），静止轮廓才一个像素都不变，只是把缝填上。
- **输入框下方的用量行**（轮数 / tok/s / 上下文%）全部来自 claude CLI 的
  `usage` 与 `modelUsage.contextWindow`（见 `lib/usage.ts`）；CLI 没有「步骤数」与
  「实时 tok/s」，对应显示的是换算值，不要把它说成官方指标，也不要为此去猜。
  快照随对话存进 `conversations.json`（`PATCH /api/conversations {usage}`）；整会话 decode
  累计另由后端从实时 `stream_event` 量、存进记录的 `session_stats`（claude 转录没有首字
  时间），随转录 / 列表下发。重开对话时用转录的 `assistant.message.usage` + `session_stats`
  + 存下的 `apiMs` 还原，别在浏览器里另存一份。
  **上下文占用只认单次请求**：`stream_event` 的 `message_start/message_delta`（以及转录里的
  `assistant.message.usage`）才是「这次请求送出去的输入侧 token」。`result.usage` /
  `result.modelUsage` 是**整轮累计**（SDK 类型写明 usage 是主循环的 per-turn 汇总、modelUsage
  跨轮累计，与 `duration_api_ms` 同一口径）：长任务一轮几十上百次请求，cache_read 会累加到
  几百万，拿去当上下文就会得到「已用 9.1M / 窗口 976.6K、进度环顶满 100%」这种数
  （踩过一次）。`result` 只用来补窗口、整轮输出、**整轮输入（`turnInputTokens`，即「本轮
  消耗」）** 与 API 耗时；`plausibleContext` 再把「超过窗口」的存量值判为无效（旧版本写进
  `conversations.json` 的坏快照也靠它清掉）。
  **但 `message_start` 的输入不一定是真实值**（`deltaReportsInput`）：实测 agent2api 这类
  本地中转，`message_start` 的 `input_tokens` 是**按字符数估算**的（中文/代码场景比真实值
  小 10%+），真正的 token 数在 `message_delta` 里（同一请求：start 13804 / delta 11862，
  中文长提示 start 617 / delta 1127）。两帧都更新上下文占用的话，每条请求都会先跳到估算值、
  再被 delta 拉回真实值——界面上下文百分比来回跳（截图 68% ↔ 77%，77% 才是转录里记录的
  真值）。所以：start 先按估算值计入即时累计并显示；一旦某条 `message_delta` 带了输入侧，
  立即用真实值更新上下文**并替换** start 记下的那一笔（只补差值，不是再加一遍），同时
  记 `deltaReportsInput = true`——之后每条 `message_start` 不再直接改写上下文占用，等本条
  delta 落定；若某条 delta 又没带输入侧（换回直连官方 API 的进程），用该条 start 兜底显示
  并退出该模式。`deltaReportsInput` 要随 `mergeUsage` / 持久化快照保留（刷新后第一条
  请求不能再被估算值跳一下）；`result` 时清掉本条请求的临时字段但保留这个模式位。
  **转录回放必须按 `message.id` 去重**（`usageFromTranscript` / `turnsFromTranscript` 各一份，
  两处都要改）：CLI 把**同一条 assistant 消息按内容块写多行**，每行都带**整条 message 的
  usage**。实测一份真实转录 546 条 assistant 行只有 327 个 id、同一条最多重复 4 次，usage
  逐字相同（全库 25817 组重复的 usage 全部一致）。不去重的话回放算出来的数与实时对不上，
  而且**每次路径漂移的方向都不一样**：本轮消耗虚高 1.5–2.3 倍（用户报的「回答那行 1.4M，
  刷新之后 2.6M」），会话累计同样虚高——它还会随 `PATCH /api/conversations {usage}` 把
  虚高的数写回磁盘，之后每次打开都错。判据是 `messageID`（没有 id 的老转录照旧逐行累加，
  宁可多算也不能把历史判成 0）。**交叉验证的口径是 `cost-state.modelUsage`**：CLI 自己记的
  那份累计输入侧与去重后的转录逐字节相等（实测 63,131,792 = 63,131,792）。
  **分母取「当前这个模型在设置里声明的窗口」，CLI 报的作兜底**（`ChatPane` 的
  `windowFromSettings`）。窗口是**进程启动参数**：`settings.Env()` 按进程启动那一刻选中的
  模型注入 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`，CLI 的 `modelUsage.contextWindow` 报的就是它。
  同一提供商内换模型走 `set_model` 热切换，进程环境不跟着变，CLI 会一直报**旧模型**的窗口；
  而快照还会随对话存进 `conversations.json`，刷新之后照样是旧值。优先级反过来（CLI 优先）
  的症状就是用户报的「换了模型，上下文占用还是按老窗口算」。模型没声明窗口时（大多数
  第三方模型）仍旧用 CLI 给的——那是它对模型名的判断，比我们准。
  **容量变了要重启进程，不只是热切换**：`lib/providerForm.capacityApply` 比较两边的
  `context_window` / `max_output_tokens`，「一边声明、一边没声明」也算变了（变量该出现或该
  消失，而它已经挂在进程上）。两边都没声明时热切换即可，为此每次都重启会把「无感换模型」
  这件事废掉。判定与界面共用同一个函数，store 与 `ChatPane` 各判一次必须给同一个答案——
  否则要么弹了确认却不重启（换了也没生效），要么悄悄重启打断这一轮。
  **token 显示按 1000 进位，2 的幂次的窗口例外**（`lib/usage` 的 `formatTokens`）：
  token 是十进制计数，厂商说的「1M 上下文」= 1,000,000，`context_length` 回来的也多是
  十进制值。拿 1024 去除会把 1M 显示成 976.6K，与设置里填的数、厂商文档都对不上。
  但有些模型的窗口是**按 MiB 声明**的（DeepSeek 官方的 `1048576` 就是 1MiB），按 1000 除
  会得到 `1.05M`——所以先过一道 `binaryTokenText`：**能被 1024 整除成整数 K/M 的**按 1024
  认（`1048576` → `1M`、`262144` → `256K`），其余一律 1000 制。
  **判据必须是「1000 制除不整」**，不能只看「能被 1024 整除」：`256000` 恰好等于
  1024 × 250，按后者会认成 2 的幂次、显示成 `250K`，而它明明是十进制的 256K（踩过一次）。
  同理 `1024000`（1000×1024 的混合值）按 1024 除是 `1000K`，那个写法谁都不认识，
  交给 1000 制显示 `1M`。**字节大小是另一回事**（KB/MB 按 1024），在 `lib/workspace` /
  `lib/attachments` / `normalize/content`，别混进来。
  **设置页的容量输入是 1000 制**（`lib/providerForm` 的 `parseCapacity`）：填 `1M` 存
  `1000000`、填 `300K` 存 `300000`，与底栏分母同一套单位。回显用 `formatCapacity`
  （**不是** `formatTokens`）：那个只在能**精确还原**时才缩写，否则 `262144` → `262.1K`
  再保存就变成 `262100`，用户什么都没改、值自己漂了；2 的幂次的值照 `binaryTokenText`
  显示成 `1M` / `256K`。展示位置（模型徽章、确认框文案、底栏）用 `formatTokens`。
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
  frontend/AGENTS.md（用量行那条，见 frontend/docs/pitfalls/scroll-streaming.md）：`hour12: false` 不能省，也不能用 `hourCycle: "h24"`）。
  **不报 tok/s**——速度是整会话平均的估算，同一个回合在工具循环里会上下跳，摆在结论下面却像个
  精确指标；要看速度去底栏那个弹层。
  会话累计（`sessionInputTokens` / `sessionOutputTokens`）实时按回合滚、重开对话时用整份
  转录重算。
  **首轮还没跑完时弹层也要有那三行**：会话累计只在 `result` 到达时才有权威值，之前
  「合计 / 输入 / 输出」整块都是空的（手机上整轮只能看到一根占用条）。所以流式阶段按请求
  把输入侧与输出记进 `turnCounted*Tokens`（同一次请求的 start/delta 只算一遍；delta 带
  真实输入侧时替换 start 的估算值而不是相加，`result` 一到清空、数并进会话累计，不能
  相加否则算两遍），界面统一经 `usage.sessionTotals` 取数。
  **`turnCounted*` 的生命周期就是「一个回合」，任何 `result` 都要清**：中断 / 进程收尾时
  CLI 有时只给 `modelUsage`、不给 `usage`，那时即时累计是那一轮唯一的数——并进会话累计
  再清掉（不能留着，否则下一轮的即时累计接着往上加，弹层里整轮虚高上一轮那一截）。
  **会话累计被转录 fold 刷过之后，`result` 不能再把当前回合加一遍**（`turnBase*`）：
  回合**中途**重读转录（`openConversation` / `refreshHistoryAfterAttach` / `resync` →
  `usageFromPage`）会把会话累计换成后端对**整份 jsonl** 的 fold，而那份 fold 已经含着
  这一轮已落盘的请求。`applyUsageMessage` 原来的算法是「prev.session* + 本轮整轮」，
  不校正就是这一轮算两遍：实测一条 152 次请求的长回合，底栏读成 **23.9M**，而轮末小字
  与轨迹报的是 **20.3M**，刷新之后（走 `mergeUsage` 的转录侧覆盖）又降回 20.4M——用户
  截图报的「底部用量偏高、刷新前后对不上」就是它。多出来的量正好等于转录 fold 在回合
  中途那一刻的值（3.58M + 0.08M），据此可定位。
  **修法是记基线，不是记 seed**：本轮第一帧 `message_start` 把当时的 `session*Tokens`
  记进 `turnBase*`，`result` 到达时直接算「基线 + 本轮整轮」。因为
  `fold = 基线 + 本轮已落盘量`，所以**不必知道 fold 里本轮有多少**。
  试过一版「拿转录的 `turnInputTokens` 当 seed 再从 fold 里减掉」，它有个真实的错法：
  本轮 prompt 还没写进转录时（本机刚发消息、握手 >300ms 触发 `refreshHistoryAfterAttach`）
  `turnInputTokens` 是**上一轮**的量，减掉会漏掉整个上一轮。基线方案没有这个猜。
  三条配套：`mergeUsage` 必须**带上**这一对字段（它逐字段重建，漏掉就等于把基线丢掉）；
  回合结束一律清（跨轮留着会让下一轮从上一轮的基线起算）；`settleTurnUsage`（进程被杀、
  不会再有 `result`）也清。同一回合里**只有第一帧** `message_start` 能记基线（一轮几十次
  请求每次都有 `message_start`，后面的会话累计已含本轮前面那些请求）。
  **底栏那行不写「Claude 正在工作」**：在不在跑由计时行（少女祈祷中）与发送键形态说清楚，
  这一行左边只留操作提示（Enter 排队 / Ctrl+Enter 插话），右边是用量；**窄屏不再折叠成只剩
  「N 轮」**——手机上底部是唯一能看到会话总量与速度的地方，折叠掉就等于移动端永远看不到。
  左半边要给 `min-w-0 flex-1`：不写的话 flex 子项按内容撑开，右侧用量会被挤出屏幕。
  **缓存命中率 ≥99% 保留一位小数、其余取整**（`lib/usage.formatCacheHit`）：高命中区间
  取整没有分辨力，99%、100% 两档看不出缓存有没有吃满；四舍五入到 100.0 的仍写 100%。
  **tok/s 是「整会话 decode 吞吐」（对齐 DSH 的 `sessionStats`，`lib/usage` 的 `throughput`）**：
  `decodeTokens ÷ decodeMs`，分母只算 decode（**第一个非空增量** → `message_delta`），分子
  分母按整个会话累加、持久化、**不设 TTL**。DSH 的底栏读 host 侧持久化的 `sessionStats`
  投影（从持久日志的 chunk 时间戳折出 `decodeMs` / `decodeTokens`）；claude 转录里没有首字
  时间，所以后端 `gateway/session_stats.go` 从实时 `stream_event` 帧量出同样的增量、**每量到
  一次样本就把增量落盘**（不等 `result`，回合进行中刷新也不丢；进程关闭时收尾）累进
  `conversations.json` 的 `session_stats`（`AddSessionDecode`），随
  `GET /api/history/transcript` 与列表下发，前端 `usageFromPage` 合并成快照的
  `decodeMs` / `decodeTokens`。之前试过两条都不对的路线，别再回去：① 分母从 `message_start`
  起算会把这次请求的首字延迟摊进去，一句几十 token 的 tool_use 能读成实际速度的几分之一；
  ② 只报最近一次请求 / 只留 30 分钟窗口，工具循环里读数一会儿 30 一会儿 200，且重启 /
  隔天重开之后速度直接消失（用户报的「底部 token 速度无法持久化」）。整轮输出 ÷
  `duration_api_ms` 更离谱（实测 200 tok/s 被读成 70，误判成「模型很慢」）。上游把整段回复
  合并下发（算出来超过 `MAX_GENERATION_TPS`）时不计入：假样本不进累计、也不进本回合合计。
  **没转发 `thinking_delta` 的中转要认出来**：`output_tokens` 含着思考 token，而第一个正文
  增量比真正的 decode 起点晚了好几秒，照算会虚抬好几倍（`requestFirstKind` 不是 thinking
  却带着 `thinking_tokens` 时退回 `message_start`，偏低不虚高）。
  **同一次请求连发多条 `message_delta`**（output 是累计值）要替换本次请求的贡献，不能重复相加
  （前端 `requestDecode*` 与后端 `decodeTracker.cur*` 都是这个口径）；子代理帧
  （`parent_tool_use_id` 非空）两边都不计入。
  回答下面那行报的是**本回合**的 Σ（`turnGenMs` / `turnGenTokens`，`turnThroughput`）——
  那一轮自己有多快；回合结束时 `result` 把它清空（值先由 `applyResult` 从**更新前的**快照抄进
  `TurnUsage`）。整会话 `decodeMs` / `decodeTokens` 跨回合保留、随快照落盘，并在 `mergeUsage`
  里与后端落盘那份取较大值（单调累计，不倒退也不重复）。老快照没有整会话字段时退回
  `speedSamples` 求和（只留最近 8 条，同样不按时间淘汰），再退回 `genMs / genTokens`。
  **速度只认实测值**：转录里只有 `api-request` → `assistant` 的**墙钟**耗时（含首字延迟），
  所以 `usageFromTranscript` / `turnsFromTranscript` 都不产出 `genMs` —— 以前拿它当速度，
  同一个对话「实时 200、刷新后 60」，正是速度计看起来不准的另一半原因；重开对话的速度由
  `session_stats` 与持久化快照提供（转录只补 token 与墙钟耗时）。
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
  这类临时路径，端口访问时页面甚至不在宿主里）；**工作区外的非图片也在右侧栏预览**
  （`host` 文件标签，走 `/api/fs/host-read` / `host-raw` / `host-blob` / `host-office`）。
  以前那档交给 `openFnosFile` 让飞牛按扩展名挑应用，**但飞牛文件管理器只认存储卷、
  打不开系统盘上的路径**——思维链里那些 `/tmp/…` 的产物在 NAS 上等于「点了没反应」。
  体积走 **`GET /api/fs/stat`**
  （新增，挂 `s.authed` + `authorizedCwd` + `fsapi.Root.Stat`）：只 stat 不读内容，
  前端按 `cwd + path` 缓存；拿不到就不显示，不写 0。细节见 [frontend/docs/pitfalls/right-sidebar.md](../../frontend/docs/pitfalls/right-sidebar.md)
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
    [frontend/docs/pitfalls/styles.md](../../frontend/docs/pitfalls/styles.md)（原 frontend/AGENTS.md 第 6 节）。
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
    详见 [frontend/docs/pitfalls/styles.md](../../frontend/docs/pitfalls/styles.md)（原 frontend/AGENTS.md 第 6 节）。
  - **命令名单独着色**（`common/CommandSource.tsx` + shiki 的 shellscript 语法）：行首那个词
    是 `entity.name.function` → `--shiki-token-function`，所以 `curl` / `git` / `npx` 各有
    自己的色相，选项走 `token-string`，普通正文走 `--shiki-foreground`（命令区把它指到绿色
    令牌，整行才还是绿的）。这正是 dsh「curl 高亮」的来源——它的 `TerminalBlock` 命令行只是
    纯文本，上色的是同一个包的 shiki 高亮。**不要写命令名单正则**：语法认得所有 shell。
    详见 [frontend/docs/pitfalls/styles.md](../../frontend/docs/pitfalls/styles.md)（原 frontend/AGENTS.md 第 6 节）。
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

