# IM 机器人（BOT 页）

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 飞书 / Lark 长连接

- **帧是 protobuf，不是 JSON 信封**。钉钉与 QQ 的长连接都是「WebSocket 文本帧 + JSON」，
  飞书是在二进制帧上套了一层 `pbbp2.Frame`（字段号见 `pbbp2.go` 的包注释）。
  写错一个字段号不会报错，症状只是**界面上写着「已连接」、一条消息都收不到**。
  `go.mod` 至今只有 module 一行，所以这份编解码是手写的（与 `wsc.go` 手写 WebSocket
  同一个取舍），改动后务必跑 `TestLarkFrameRoundTrip`。
- **`service_id` 必须从网关地址里取出来并带回每一帧**。它是 `POST /callback/ws/endpoint`
  返回的 URL 的查询参数，不是常量。取不到时 `Run` 直接报错而不是硬连——硬连上去
  发出的帧对端不认，表现与「连接正常但没消息」完全一样。
- **ACK 是「原帧回写」**：保留 seq_id / service / headers，只换 payload 并追加
  `biz_rt: 0`。自己另拼一个干净帧的话，平台按 message_id 对不上，会一直重推同一条。
- **卡片回调的 ACK 里 `data` 是 base64 编码的 JSON 字符串**，不是嵌套对象。
- **心跳是应用层 control 帧（type=ping/pong），不是 WebSocket ping**。所以
  `lark.go` 用的是自己的 `sendPing` 循环，**没有**走 `wsc.go` 的 `keepAlive`：
  `keepAlive` 发的是 RFC 6455 控制帧，飞书那边不会回 pong（它回的是 control 帧），
  套上去只会每 30 秒判一次超时、无限重连。
- **先 ACK 再处理**。平台给 3 秒，而投递要等存储与 intake。卡片点击的 ACK 还带一句
  toast（「已允许 / 已拒绝」），真正的审批回包在 goroutine 里走完整链路。
- **两个域名（feishu / lark）逐机器人选**，不做全局设置：国内版与国际版是两套
  AppID / 密钥。`larkAccessToken` 的缓存键带上域名，否则同一个 AppID 在两个租户下
  会串用对方的 token。

## 飞书回答：卡片回复 + 流式原地更新（对齐 dsh）

- **普通回答发 `interactive` 卡片（Card JSON 2.0），不走 `post` / `text`**：
  `{schema:"2.0", config:{update_multi:true}, body:{elements:[{tag:"markdown", element_id, content, text_align:"left"}]}}`。
  正文交给 2.0 的 `markdown` 组件，标题 / 列表 / 代码块 / 表格按 CommonMark + GFM 渲染。
  **审批卡片仍是 1.0**（`larkCardOf` 的 `lark_md` + `action` 按钮，回调已验证），两者不要合并改。
  实现见 `larkReplyCardOf` / `SendReplyCard` / `UpdateReplyCard` / `DeleteReplyCard`。
- **流式更新走 `PATCH /im/v1/messages/{message_id}`，不建 CardKit 实体、也不开
  `streaming_mode`**（dsh 实测结论）：CardKit 有十分钟过期窗口、会拒绝对卡片的回调更新、
  卡片不可转发；普通 interactive 消息单条可编辑次数没有硬上限（dsh 实测 400 次未拒），
  只受**单条消息 5 QPS** 限制。`config.update_multi: true` 仍是 PATCH 的前提，漏了会被拒。
- **节奏照 dsh 的 stream scheduler**：首条卡片延迟 **800ms**（短回答直接只发终稿，不发半截卡），
  之后每 **300ms** 最多一次 PATCH（低于 5 QPS）。节奏常量在 `bot/stream.go` 是变量（测试可调小），
  别改成写死的 `time.Sleep`；轮末 `close` 必须能打断首条延迟 / 节流等待，立刻发终稿。
  **同一条卡片的所有网络请求必须串行**：`runReplyStream` 是唯一网络出口，按
  open → update* → close 顺序跑；`OnSessionStream` 只更新 `latest` 并唤醒 worker，
  绝不能在事件回调里等 HTTP（会拖慢会话读循环）。
- **正文来源是实时帧的「当前完整快照」**（`gateway/bots_stream.go` 的 `ObserveBotStream`）：
  只在**有待回复的飞书聊天**（`Supervisor.WantsStream`）时解析，其它平台 / 未绑定对话不解析。
  `stream_event` 的 `text_delta` 拼当前消息，完整 `assistant` 帧到达时用它校正并收尾同一条
  消息（不能追加，否则同一段话拼两遍）；多条 assistant 消息之间按 `history.LoadAnswerAfter`
  同一口径用空行拼接。子代理（`parent_tool_use_id` 非空）、合成空回复 `No response requested.`、
  本地命令回执都不进卡片。主循环的 `KindCLI` 回调里调用（与 `ObserveCLIFrame` 并列），
  `result` / 会话关闭 / `/clear` 时清掉累计。
- **轮末终稿以转录为准**（`OnSessionTurnEnd` → `finishReply`）：最终答案仍从转录读（含出站
  图片解析、正文摘空），交给 worker 做最后一次 PATCH；终稿与最后一次中间更新相同则跳过 PATCH。
  转录读不到但已经流式发过部分内容时，用最后一帧快照收尾，别让卡片永远像还在写。
  纯图片回复终稿正文被摘空时用占位句（「图片见下」），不能把空 markdown 送进卡片。
- **失败兜底分三层，缺一不可**：
  1. 首条卡片发不出去 / 没走过流式：回退既有的 `Send`（post / 文本分段）路径，别丢答案；
  2. 中间 PATCH 连续失败 3 次（`streamMaxFailures`）就暂停中间更新，终稿仍会再试一次；
  3. 终稿 PATCH 被平台拒绝（如 `230075` 编辑窗口关闭 / 租户策略）：**先撤回已发出的卡片
     （`DELETE /im/v1/messages/{id}`），再发一张终稿卡片**（dsh 的 recall-and-resend）——
     只撤回不重发会丢答案，只重发不撤回会留半截回答。
  回归：`TestLarkStreamingReplyUpdatesCardInPlace`、`TestLarkStreamingShortTurnSendsSingleFinalCard`、
  `TestLarkCardFailureFallsBackToText`、`TestLarkStreamUpdateFailureRecallsAndResendsFinal`。
- **卡片上限仍是 30KB JSON**（dsh 的 `limit.payload.bytes`）：超长时按**最终 JSON 的字节数**
  截断（转义后比原文字节多，不能拿原文长度估），保住 UTF-8 边界并补「完整回答见 Web 端」。
  流式中间态还要**补齐未闭合的代码围栏**（否则后面的字都渲染成代码块）；编码用
  `SetEscapeHTML(false)`，否则 Go 把 `<`/`>` 写成 `\u003c` 会让体积估算失真。
  回归：`TestLarkReplyCardOf`、`TestLarkReplyCardClosesOpenFence`、`TestLarkReplyCardTruncates`。


## 飞书用户身份（智能体代发）

- **消息下方那枚「头像 + 竖线 + 应用名」的胶囊不是消息字段，也不是卡片能画出来的**：
  它是飞书的**应用代发 / 智能体代发标识**，只在用**用户身份**（`user_access_token`）
  调 `im/v1/messages` 发消息时由平台自动加上。`tenant_access_token`（机器人身份）
  发的消息永远没有它，卡片 JSON 里也没有任何参数能伪造。
  规则来自官方《管理员配置应用代发消息标识策略》：
  - 应用要开通**用户身份权限** `im:message` + `im:message.send_as_user`（发图片还要
    `im:resource`；要 `refresh_token` 要 `offline_access`）并发布版本；应用是
    `archetype=PersonalAgent` 的智能体应用时显示为「智能体代发」并带「智能体」标签。
    没开通权限的症状是授权页报 **20027**（不是我们拼错 URL）。
  - **租户管理员**要在 飞书管理后台 → 产品设置 → 即时消息 → 消息权限管控 →
    应用代发消息 里选「随消息展示」；默认是「仅在消息详情中展示」，用户在主聊天
    里看不到标识。
  - 胶囊里的头像和名字来自**飞书应用自己的图标与应用名**；扫码创建时把机器人
    `Label` 作为 `name` 预填到飞书创建页（`larkBindPageURL`），并把用户身份权限
    通过 `addons`（JSON → gzip → 无填充 base64url）一起申请；用户仍可在飞书
    确认页改名。
- **协议细节对齐 lark-cli（`lark_user_auth.go`）**：
  - 设备授权 `POST {accounts}/oauth/v1/device_authorization`（form: `client_id`、
    `scope`；Authorization: Basic base64(AppID:Secret)）；轮询换 token
    `POST {accounts}/oauth/v3/token`（form: `grant_type=urn:ietf:params:oauth:grant-type:device_code`）。
    **等待中是 HTTP 400 + `error=authorization_pending`**；`slow_down` 把间隔 +5 秒。
  - 刷新 `POST {accounts}/oauth/v3/token`（**JSON** body：`grant_type=refresh_token`）。
    **`refresh_token` 只能用一次**：刷新成功必须立刻写回 `bots.json`，否则重启后
    拿旧 token 刷新直接失效。刷新要**single-flight**（Supervisor 的 `larkAuthMu`），
    并发刷新会让后一个拿着已作废的 token 失败并互相覆盖。
    20010 / 20024 / 20026 / 20037 / 20064 / 20073 / 20074 与 `invalid_grant` 是
    **永久失效**：`MarkLarkUserNeedsReauth` 清掉 token、停用代发、留着名字，
    界面显示「授权已过期，需重新授权」；网络错误/临时失败不标记，下次再试。
  - 域名跟着机器人 `Domain` 走：`accounts.feishu.cn` / `accounts.larksuite.com`；
    `user_info` 走对应 `open` 主机。
- **刷新失败一律回落机器人身份发送，不能丢答案**：`refreshLarkUser` 在每次发送前
  检查（5 分钟提前量），拿不到 UAT 就让 `larkSendToken` 用 TAT；本轮没有代发标识
  但回答照常送到。用户信息（`open_id` / `name`）只用于界面显示，读不到不致命。
- **代发模式发回答不走 `reply` 路由**：以用户身份 reply 自己那条消息会引一条
  自己说的话；改成直接 `create` 到 `target.ChatID`（与 DSH 的 `messages-send` 同形）。
  机器人身份路径保持原来的 reply。
- **审批 / 提问卡片固定用应用身份（TAT）**：按钮回调和 PATCH 就地更新都要求发送者
  是机器人自己（官方「更新已发送的消息卡片」也写明调用身份需与发卡身份一致）。
  回答卡片 / 更新 / 撤回 / 图片上传发送则跟着代发身份走（同身份才能 PATCH/DELETE）。
  图片上传失败（常见于缺 `im:resource` 用户权限）要**退回机器人身份把图发出去**，
  别让一张图没了。
- **代发消息可能被 `im.message.receive_v1` 推回给自己**：用户身份发出的消息在
  平台侧 `sender_type=user`。自己发出的每个 `message_id` 记入有界缓存
  （`rememberLarkSentMessage`，1 小时 / 1000 条），入站事件命中就丢弃
  （`larkOwnEcho`）——否则机器人会把自己的回答当新指令无限自问自答。
- **token 绝不回传前端**：`PublicLarkUser` 只给 `authorized` / `enabled` /
  `needs_reauth` / `name` / `open_id` / `refresh_expires_at`；token 只落在
  `bots.json`（0600，与 AppSecret 同档）。前端只能通过三个接口操作：
  `POST/GET /api/bots/lark/user-auth`（设备流 start / poll）、
  `PATCH /api/bots/lark/user-auth`（开关）、`DELETE`（取消授权）。
- **授权成功/开关/取消都不用重启长连接**：`handleInbound` 每次从 store 取最新
  `Bot`，`sendReply` / `finishReply` / `runReplyStream` / `sendError` /
  `NotifyPermission` 发送前各自 `refreshLarkUser`；旧快照只影响已挂起的回复，
  下一轮即生效。
- 扫码绑定创建页预填的 `name` 与 `addons` 在 `TestLarkBindPrefillsNameAndUserScopes`
  回归；设备流 / 刷新 / 身份路由 / 回环去重 / 回落机器人身份分别见
  `lark_user_auth_test.go` 的 `TestLarkUserAuthDeviceFlow`、`TestLarkUserRefresh`、
  `TestLarkUserIdentitySendRouting`、`TestLarkUserMediaUploadFallsBackToBot`、
  `TestSupervisorRefreshesLarkUserToken`。

## 收到消息的状态表情（对齐 xmanrui/dsh-im 飞书连接器）

- **社区插件 `xmanrui/dsh-im` 的飞书连接器用的是消息表情反应（Reaction）**，不是飞书原生的
  输入状态：收到消息（通过去重后）先给用户那条消息点处理中表情，轮末换终态。
  ccweb 对齐它的三个 `emoji_type`：**`OnIt`（处理中）→ `DONE`（成功）/ `ERROR`（失败）**，
  中途停止 / 取消时**只撤掉当前表情、不换终态**（`clear`）。注意它用的不是 `Typing`——
  `Typing` 才会触发「正在输入」动效，dsh-im 选的是任务状态语义。
- **生命周期**（`status_reaction.go`）：
  - `Supervisor.handleInbound` 去重通过后立刻 `startStatusReaction`，不等待附件下载 / 投递；
    重复事件在去重处就返回，不会多挂一条表情。`pendingReply.reaction` 一路带到轮末。
  - 正常轮末 `OnSessionTurnEnd` / `sendReply` / `finishReply` 成功 → `success()`（撤 OnIt 加 DONE）；
    读取答案失败或回复发送失败 → `fail()`（撤 OnIt 加 ERROR）；`Stop()` 清掉未完成轮次的
    OnIt（只清不加）；同一会话的待回复被新消息顶掉时旧消息按成功收尾（对齐 dsh-im 的
    `onSteered`）。
  - **尽力而为、不阻塞**：每次表情请求 2 秒超时（`statusReactionTimeout`），在独立 goroutine
    里串行执行；失败只记日志不抛错，绝不拖慢/影响正常回答（适配器没实现 `ReactionAdapter`
    时完全跳过）。额外有 2 小时兜底（`statusReactionMaxWait`），异常丢失终态时撤掉 OnIt，
    不留永久「处理中」。
  - 表情操作串行：加 OnIt 拿到 `reaction_id`；终态先按该 id 删除旧表情，再加 DONE/ERROR。
    **平台没有「按 emoji 删除」接口，只能按 reaction_id 删**。
- **API 与权限**（`lark_reaction.go`）：
  - `POST /open-apis/im/v1/messages/{message_id}/reactions`，body
    `{"reaction_type":{"emoji_type":"OnIt"}}`，响应里取 `data.reaction_id`；
    `DELETE /open-apis/im/v1/messages/{message_id}/reactions/{reaction_id}`。
  - 用**应用身份** `tenant_access_token`，需要租户权限 `im:message.reactions:write_only`
    （`lark_bind.go` 的 `addons` 已加进 tenant scopes；老应用/手工应用若缺这个权限，
    只是没有表情徽标，不影响收发消息）。
- 新增平台想支持状态表情，实现可选的 `ReactionAdapter`（`AddReaction` / `RemoveReaction`）
  即可；`public.go` 的 `SupportsActions` 那条思路不变，别往基础 `Adapter` 里加方法。

## 审批：IM 侧只有单聊能点按钮

- **三个平台的能力差得很远，别假设「都是聊天软件所以都能发卡片」**：
  - **飞书**：直接发 `interactive` 消息，卡片 JSON 自己拼，回调走同一条长连接
    （后台要开「卡片回调」，否则事件收不到、也不报错）。`PATCH` 能就地更新。
  - **QQ**：按钮只能挂在 **markdown 消息**（`msg_type: 2`）的 `keyboard` 字段上；
    点击推 `INTERACTION_CREATE`，要回 `PUT /interactions/{id}`；**没有编辑消息的
    接口**，所以「撤掉按钮」只能撤回原消息再发一条。
    **消息按钮本身不需要申请**（官方 FAQ：单聊/群聊的自定义 markdown 与消息按钮
    「已开放到所有机器人均可使用，无需单独申请」）——文档里那句「要求操作人具有
    对应消息按钮组件的权限」是**频道**场景的旧描述，别拿它去让用户找不存在的开关。
  - **钉钉**：**代码里拼不出按钮**。它的互动卡片必须先在「卡片平台」搭模板并发布，
    投放时用 `cardTemplateId`，回调还要在创建卡片实例时指定 `callbackType: STREAM`；
    而 `groupMessages/send` 的 `msgKey` 只有 `sampleText` / `sampleMarkdown` /
    `sampleActionCard` 几个预置模板，其中 `sampleActionCard` 的按钮是**跳转链接**
    不是回调。所以钉钉目前只发文字提醒（`ActionAdapterFor` 对它返回 false）。
    **这一条是取舍，不是没做完**：要真做，得走整套卡片平台流程，代码替不了
    后台的模板搭建。
- **飞书按钮的回传数据必须写在 `behaviors` 里**：`{type:"callback", value:{…}}`。
  写在组件顶层的 `value` 字段**不会触发回调**——卡片渲染完全正常、按钮点得下去，
  但平台不推 `card.action.trigger`，回调根本到不了我们这边。这是本文件里最容易
  踩空的一处（回归：`TestLarkCardOf` 断言 behaviors 存在且顶层没有 value）。
- **飞书的回调不带 chat_type，群/单聊的 chat id 都是 `oc_` 前缀，猜不出来**。
  所以「群聊不审批」的判定要按**我们说这张卡发到了哪个聊天**（`pendingCard.kind`），
  不能信回调里的值，也不要在回调路径上额外调 API 查 `chat_mode`（那会吃掉 3 秒
  ACK 窗口的一部分）。回归：`TestOnActionRejectsGroupClicks`。
- **飞书富文本要用 `md` 节点**（`{tag:"md", content}`），不是 `text`：`md` 按
  CommonMark + GFM 渲染，标题 / 列表 / 代码块 / 表格都能出来；`text` 是纯文本，
  `**加粗**` 与 ` ``` ` 会当成字面量显示。切段时**不能把代码围栏切断**，断掉之后
  渲染器就认不出代码块了。回归：`TestLarkPostContent`。
- **飞书 post 正文上限 30KB**（平台按 JSON 编码后的字节算，超过**拒绝整条消息**）。
  agent 一轮回答经常超过这个数，所以**先截断再发**并留一句「完整回答见 Web 端」；
  截断要按字节但要保住 UTF-8 边界（切在半个汉字上会送出无效 JSON）。
  回归：`TestLarkPostContentTruncates`。

- **能力检查必须排在「开关没开」检查之前**。反过来的话，开关没开的用户只会看到
  「请到 Web 端处理（去打开开关）」，完全不知道这个平台本来就支持按钮——用户看到的
  现象就是「明明支持却一直只有文字」。没能力说「这个平台不支持」，有能力没开说
  「去打开开关」，两句话必须分开。回归：`TestNotifyPermissionDistinguishesCapabilityFromSwitch`。
- **QQ 的按钮有三个必须显式给的东西**，漏任何一个都不报错：
  1. `action.permission` **必须给 `{type:2}`**。留空不是「谁都能点」而是「谁也不许点」
     ——按钮渲染正常、点得下去，客户端回一句「无权限操作」，**没有任何错误码**。
     这是最难查的一类失败。
  2. `action.type` 必须是 `1`（回调）。`0` 是打开网页、`2` 是填输入框，两者都不产生
     `INTERACTION_CREATE`。
  3. `unsupport_tips` 平台必填（老客户端不支持按钮时显示它）。
  另外键盘是 `content.rows[].buttons[]` 的**对象**形状，直接给数组会被拒成
  `40011000 请求数据异常`（从那个码看不出是哪一层错）。
  回归：`TestQQCardBodyShape`。
- **QQ 的 intents 位在后台没地方配，也不做「去按钮位」降级——连不上就是连接失败**。
  QQ 群/单聊机器人的管理端（我的机器人 → 高级设置 / 开发设置）里**没有 intents
  配置项**：按官方 FAQ，消息按钮已对所有机器人开放，`INTERACTION` 对这类机器人是
  **默认授予**的（社区项目直接带 `1<<26` 用）。所以既不要指路让用户去后台勾什么，
  也**不要**写「首连失败就去掉按钮位重连并把原因写进 `LastError`」：那个分支只看
  「不是凭据错误」，网络抖动、读超时、探活失败全都会命中，BOT 页上挂一条
  「平台拒绝了按钮事件订阅（INTERACTION）」的**假警报**（实测踩到过）。
  按官方口径「不授予」这一档在实务上不存在；连不上就是普通连接失败——交给
  supervisor 按退避重连即可，不需要换一组 intents 再试。唯一要保留的是**把关闭帧
  的关闭码带进错误**（官方文档「WebSocket 错误码」）：以前 `case wsClose: return nil`
  把 4013（无效 intents）/ 4014（无权限）/ 4009（连接过期）全丢了，既看不出断线
  原因，也没法在链路上认出真正的 intents 拒绝。回归：`TestQQCloseCodeClassification`。
  **这条教训比代码本身重要**：先确认那个开关在界面上真的存在，再写「去打开它」；
  同理，先确认「拒绝」这个信号真的会被平台发出来，再写按它降级的逻辑。
  文档里「要求操作人具有对应消息按钮组件的权限」是**频道（guild）**场景的旧描述。
- **QQ 的按钮点击必须回 `PUT /interactions/{id}`**，平台给 3 秒。不回客户端一直转圈。
  回执**先于**业务处理发（与飞书的 ACK 同一个理由：回包要写 stdin，不能挡住读循环）。
  只认 `type == 11`（消息按钮）：其它 type（快捷菜单 12、消息反馈、清空会话、授权…）
  要么不需要回执、要么不是我们能处理的动作——**类型判错会把一次无关的交互当成审批
  回给 CLI**，所以宁可什么都不做。
- **QQ 的按钮 id 必须按序号生成，不能按结论生成**。提问卡片的几个选项按钮 `Allow`
  全是 `true`，只按结论生成 id 的话它们会全叫同一个名字——而平台要求同一键盘内的
  id 唯一（重复会被拒，或者点哪个都回来同一个）。回归：`TestQQButtonIDsAreUniquePerOption`。
- **选项按钮的 `answers` 必须写进 payload**。漏了它，按钮点得动、回执也正常，但模型
  拿不到任何答案（等于把题空着交上去）。回归：`TestQQOptionButtonCarriesAnswers`。
- **QQ 不能编辑已发出的消息**（只有 POST 发送与 DELETE 撤回）。所以 `UpdateCard` 是
  「**撤回原卡片 + 发一条文字结论**」，与飞书的 `PATCH` 不是一回事。
  **只撤不发是错的**：用户点完按钮那条消息凭空消失，看不到「已允许」也看不到要审批
  的是什么。撤回失败不致命（消息可能已超时），**结论仍然要发出去**——那才是用户等的。
  因此 `OnAction` **不按 `msgID` 非空来判要不要调 `UpdateCard`**（QQ 的结论不依赖它；
  飞书拿到空 id 会自己返回）。回归：`TestOnActionUpdatesCardWithoutMsgID`。
- **QQ 的审批通知必须走被动回复**（带 `msg_id`）。不带就是主动消息，额度极紧，
  审批这种突发消息基本发不出去。`msg_id` 来自这条聊天最后一条用户消息，记在
  `Binding.LastMsgID` 里——通知是主动发的，那时手上没有回调带来的它。
  回归：`TestQQCardBodyShape` 里那条 `msg_id` 断言。
- **群聊永远不发带按钮的卡片**，只发一句「去 Web 端处理」的提醒。理由：群里任何人
  点一下就是一次真实授权，而 agent 有工作区读写权限。这条在三处各挡一次，缺一不可：
  `NotifyPermission`（群聊走纯文本分支）、`OnAction`（`Kind != "single"` 直接返回）、
  以及前端那个开关只对支持卡片的平台显示。
- **按钮的 value 是跟着卡片走的**。有人把审批卡转发进另一个聊天时，`session` /
  `request` 都对得上，只有聊天 id 变了——所以 `OnAction` 必须核对
  「这张卡确实是为**这个聊天**发的」（`s.cards[requestID].chatID`），不能只看请求 id。
- **回包必须走 `session.ReplyPermission`**，不能在 IM 这条路自己写 stdin：它持有
  会话级的抢占（同一 request_id 只认第一份）与 `permission.resolved` 广播。绕过去的话，
  浏览器上那张卡永远不会被撤掉，而 CLI 早就继续跑了（见 protocol-approval.md）。
- **结论出来之后卡片要就地更新**（`UpdateCard`），按钮必须消失。飞书的卡片不带
  `config.update_multi: true` 时 PATCH 会被平台拒——那时按钮撤不掉，同一张卡还能再点。
- **审批通知只在 `KindPermission` 时发**，`KindPermissionResolved` 不发：后者不是需要
  人做的事，发出去就是每轮两次无意义推送。
- **`permission` 事件的载荷是扁平的一份，不是 `control_request` 信封**。会话已经把它解成
  `session.permPayload`（`request_id` / `tool_name` / `display_name` / `description` /
  `input` …）。按信封去解（`protocol.ParsePermission`）永远拿不到 `request_id`，症状是
  **「IM 里一条审批通知都收不到」，而日志一片安静**。回归：`TestBotPermissionNoticeParsesFlatPayload`。
- **模型提问（`AskUserQuestion`）走同一条 `can_use_tool`，但不是审批**。它要变成
  「选项按钮」，点了回的是 `updatedInput.answers`（`{问题原文: label}`）——只回
  `{behavior:"allow"}` 不带 `updatedInput` 的话模型一个答案都拿不到，等于把题空着交上去。
  `questions` 必须从挂起的请求里**原样回传**（CLI 按问题原文匹配答案）。
  **多选题、多题、选项超过 5 个都不发卡片**：按钮表达不了「选多个」，硬发出去用户
  点了只会得到半份答案——退回一句话让人去 Web 端答。
  回归：`TestBotPermissionNoticeTurnsAskIntoOptions`、`TestCardForAskQuestion`。
- **卡片记录按 `request_id` 记，不按会话 id**。一轮里可能同时挂着好几条审批（两个 Bash
  并行），按会话记的话后一张会顶掉前一张——那张卡上的按钮点了永远对不上记录。
  回归：`TestCardsKeyedByRequestNotSession`。
- **没绑定过这条会话的聊天不发通知**（`FindByConversation` 查不到就安静返回）：用户可能
  只是在 Web 端点了一下，那不该惊动任何聊天。
- **不自动超时**：审批卡挂着就一直挂着（与 Web 端一致）。所以「单聊里审批」默认关闭，
  权限档位默认该选「仅查看 / 工作区内修改」这种不需要人值守的档。

## 轮末回发：IM 投递与 Web 端是两条入口，一个出口

- **`OnSessionTurnEnd` 是唯一出口，但触发点只有一个**：`NoteSessionState` 里
  `state == ready` 的那一支。**别把 `notifyBotTurnEnd` 挂回 `finishPendingTurn`**
  ——它只在「这一轮记过 `pendingTurn` 标记」时才执行，而标记只有新建对话 / 定时任务
  投递才记。Web 端在一条**老对话**里聊的那一轮没有标记，挂进去就永远不触发
  （「在 agent 中对话，回答直接推到机器人」正是这一种）。踩过：接线时先写进了
  `finishPendingTurn`，测试里那条路径根本走不到。
- **两个入口的区别只有一个字段：`msgID`**。
  - IM 投递（`handleInbound`）：带 `msgID` → 轮末走**被动回复**（QQ 单聊 60 分钟
    / 4 次，群聊 60 分钟 / 5 次）。
  - Web 端发话（`PushTurnEnd`）：**`msgID` 必须为空** → 只能走**主动消息**。
    带一个不存在的 `msg_id` 会被平台拒掉整条。
- **Web 端推送的三个前提，缺一不推**：
  1. **这条对话绑定过聊天**（`BoundToChat` / `FindByConversation`）。没绑定就推等于
     把内容发到用户没预期的聊天里，比不推更糟。
  2. **不是插话**（`priority=now`）。插话并进当前回合，轮末那条 result 只是交棒，
     这时候推会把半截答案发出去。
  3. 游标在**发话之前**取（`answerTailFor`），否则本轮的用户消息与部分回答会落在
     窗口之外，答案要么漏发、要么把上一轮再发一遍。
- **QQ 主动消息的代价要说清楚**（官方「消息收发概述」）：
  - **用户可以在 QQ 客户端关掉「允许主动发送」，关了之后主动消息一律失败**——
    这不是全局开关，你开了不代表别人开了；
  - 频控：单聊 Bot 维度 10/qps（未认证 5/qps 且 30/qpm）、单关系 20/qpm、
    **1000 条/用户/天**；群聊 60/qpm、1000 条/群/天；
  - 失败时 `qqAdapter.Send` 会把平台错误码翻成能照做的提示（`qqActiveSendHint`：
    `40034105` 去开开关、`40034100` 撞频控、`40034101` 机器人不在群…）。
    不翻的话日志只有一串码，用户只看到「机器人不回我」，而那一轮在 Web 端跑得好好的。
- **QQ 主动消息的开关有两个，位置完全不同，别只开一个**：
  - **单聊**：手机 QQ → 机器人私聊 → 设置 → 机器人权限设置 → 「允许主动发送消息」；
  - **群聊**：手机 QQ → **群设置 → 机器人** → 「主动消息」/「机器人主动在群聊内发言」。

  两个都是**客户端里的开关**，不在开放平台；群里那个**只有群主能开**（管理员不行），
  且需要较新版本的 QQ（鸿蒙版可能没有这个入口）。开放平台上那个「允许主动发消息」
  管的是单聊——只开它，群聊会一直报 `40034105 主动消息发送失败，无权限`。
  **这一条没有代码解法**：我们只能把错误码翻成「去手机 QQ 的群设置里由群主开启」
  （`qqActiveSendHint`），让用户知道该点哪里。实测踩过：单聊通了、群聊不通，
  查了一圈代码才确认是开关位置不同。
- **被动回复窗口必须真的检查**。`nextQQSeq` 曾经把 `window` 参数 `_ = window` 丢掉，
  注释里写的 `qqPassiveUsable` 根本不存在——等于从来没判过窗口。群聊窗口只有
  **5 分钟**（单聊 60 分钟），超过后带 `msg_id` 会被拒成 `40034005`，而额度看起来
  还没用完，症状是「刚才还能推、过一会儿就不行」，与上面那条权限问题**极像**，
  很容易误判。
  **窗口过期就整份作废、这次直接改发主动消息**：不能「清零后当首次」——清零只让
  计数作废，窗口本身关了就是关了（第一版这么写，测试当场抓到）。
  回归：`TestQQPassiveWindowExpires`。

- **钉钉 / 飞书没有「主动 vs 被动」这套配额**，`msgID` 为空直接发即可
  （钉钉单聊仍要 `senderStaffId` 寻址，见下面 Send 那节）。

## 入站媒体（图片 / 文件）

- **「发了图，机器人一声不吭」= 解析层把它丢了**。三个平台以前都只认文本：
  飞书按 `message_type != "text"` 整条丢掉，钉钉只读 `text.content`（`picture` /
  `richText` 的下载码连字段都没解），QQ 只读 `content`（图片在
  `attachments[]` 里，**纯图片消息的 content 是空串**，于是被判成「空消息」）。
  症状是三平台一致的一类：界面上没有任何反应、日志也是安静的。
  **纯媒体消息必须能进对话**：`Inbound.Text` 为空、`Inbound.Media` 非空是合法的。
- **QQ 的引用消息 `content` 常常只有一个空格，内容在 `msg_elements[]` 里**。
  `message_type=103` 表示引用消息，被引用的正文与附件在 `msg_elements[].content`
  与 `msg_elements[].attachments`（**与消息本体同构，还能再嵌套**）。只读 `content`
  的后果是「群里引用一条消息 + @机器人 + 不额外打字」时正文与附件都为空，
  整条被判「空消息」丢掉——用户报的就是这个。`qqQuoteOf` 取第一层，不递归展开
  更早的引用（那会让上下文无限膨胀）。回归：`TestQQInboundQuoteWithoutOwnText`。
- **QQ 聊天记录（`message_type=102`，包括引用消息里展开的聊天记录）里的图片不在
  `attachments[]` 里，而是被 QQ 渲染成 `[附件N] 类型:图片 文件名:… URL:…` 文本**
  （`attachments[]` 是空的）。只把 `msg_elements[].content` 当正文带进来时，模型
  只看到一串 URL、看不到图——用户报的就是「引用消息里的图片模型看不见」。所以
  `qqContentMedia` 同时从聊天记录文本里抠出这些附件 URL 当 `Media`（按 URL 去重，
  非图片按文件收），顶层正文和引用内容两条路都要过一遍。回归：
  `TestQQQuoteChatRecordImagesBecomeMedia`。
- **拿不到下载码也要让消息进对话**。钉钉 `picture` 在字段名又变、或这条消息就不带码时，
  以前返回 `("", nil)` → 被判「没有内容」整条丢掉（「单聊只发图片不回复」的最后一层）。
  现在返回一句占位「[图片]（钉钉没有给出这张图的下载码，无法读取内容）」，这一轮照常
  跑起来，模型能回一句让用户重发。回归：`TestDingtalkPictureWithoutDownloadCodeStillDelivers`。
- **钉钉的图片下载码有两个字段名**：`downloadCode` 与 `pictureDownloadCode`，平台按
  场景给其中一个。只认一个的后果不是「少一张图」而是**整条消息消失**：拿不到码 →
  `Media` 为空、正文也是空 → 被判「没有内容」丢掉，日志干净。用户报的
  「单聊发图不能唤醒对话」就是它。`dingtalkDownloadCode` 两个都认。
  回归：`TestDingtalkPictureDownloadCodeFieldNames`。
- **钉钉的「引用回复」`msgtype` 是 `text`，不是 `picture`**。被引用的消息在
  `text.repliedMsg` 里（`{msgType, msgId, senderNick, content}`），`content` 的形状
  按 `msgType` 变：`picture` 给 `{downloadCode|pictureDownloadCode}`、`file` 给
  `{fileName,downloadCode}`、`text` 可能是裸字符串也可能是 `{text}`、`richText` 的
  图片在 `content.richText` 里。只读 `text.content` 的症状是「群里引用图片 @机器人，
  模型只拿到半句话」——用户以为发了图。回归：`TestDingtalkReplyCarriesQuotedImage`、
  `TestDingtalkReplyCarriesQuotedRichText`。
- **钉钉取媒体要的权限是 `qyapi_robot_sendmsg`（企业内机器人发消息权限）**，
  「获取机器人消息中文件下载链接」就在这个权限组里，**不需要单独申请**。
  官方给 AI 员工列的权限清单是 `Card.Streaming.Write` / `Card.Instance.Write` /
  `qyapi_robot_sendmsg` 三个；缺哪个都是「发图没反应」而不是报错。
  改完权限**必须发布新版本**才对组织成员生效。
- **解析失败必须留痕**。三个平台都在「认得出是消息事件、但解不出内容」时打一行
  截断的原始载荷：形状对不上时**不报错**（pbbp2 字段号、附件字段名、新事件类型
  都是这样），没有这行日志就只能靠猜。只在异常时打，正常消息不进日志（约定 9）。
- **解析只记描述，不取字节**。`Media` 里放的是 `downloadCode` / `url` /
  `fileKey`——取字节要拿平台凭据、有时还要先换临时链接，而解析是在**读循环里**
  跑的，那里不能等网络。取在 `Supervisor.fetchAttachments`，走适配器的
  `Fetcher`（可选接口，假适配器不用实现）。
- **三个平台取媒体是三套完全不同的协议**，别想着抽一个通用形状：
  - **飞书**：`GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}?type=image|file`。
    `type` 是**必填查询参数**（图片与其它资源同一条路径，只靠它区分）；返回的是
    二进制流，**不能用 `larkCall`**（它按 JSON 信封解）。机器人与那条消息要在
    同一个会话里，否则 234004。
  - **钉钉**：先 `POST /v1.0/robot/messageFiles/download` `{downloadCode, robotCode}`
    换**临时链接**，再 GET 它。`robotCode` 取**消息体里的那个**，不拿 AppID 顶替
    ——平台按它核对归属，对不上报 `invalidParameter.robotCode.auth`（从那个码看不出
    是哪一层错）。临时链接是预签名的，**不要再带 access-token 头**。
    返回的文件名是 `xxx.file`（平台不保留扩展名），所以类型判定只能靠响应头与嗅探。
  - **QQ**：`attachments[].url` 是预签名 CDN 地址，鉴权全在 URL 自带的 `rkey` 里，
    **不需要也不应该带 `Authorization: QQBot …`**。`content_type` 是混合取值
    （图片给 MIME、语音给 `voice`、视频给 `video/mp4`、群文件给裸的 `file`）：
    **除图片外一律按 file 收**（对齐 dsh：语音 / 视频落成只读副本，不再「暂不支持」）。
- **飞书 post 的 content 有两种包装**：接收事件里是裸的 `{"title","content"}`，
  读取类接口会按语言包一层 `{"zh_cn":{…}}`。只认一种的话另一种**整条收不到**，
  与 pbbp2 字段号写错是同一类失败（不报错）。`larkPostOf` 先按裸形状解，
  再依次找 `zh_cn` / `en_us` / `ja_jp`。
- **类型没有白名单，大小按机器人配置**（对齐 dsh 的 `media.maxBytes` / `media.maxItems`）：
  `toAttachment` 只按**字节魔数**嗅探光栅图片（png/jpeg/gif/webp，不信平台 MIME——
  `image/svg+xml` 按 file 落盘）；其余一切（文本、PDF、压缩包、音频、视频、二进制）
  原样落盘给路径。上限在 `BotDefaults.Media`（默认 10 MiB / 9 条，可配），
  **不再有 5MB / 8MB / 1MB 的分类型闸门与「暂不支持语音/视频」**。
- **取不到必须说清楚**。取不到的那几条折成一句
  `[图片 foo.png]（超过 10MB 未随消息发送）` 追加在正文后面（`fetchAttachments`）；
  纯媒体消息就把它当正文（CLI 不收空消息）。**静默跳过是最坏的选择**——用户看到
  的就是最初那个「发了图没反应」。超量（`media.max_items`）同样提示，不悄悄少几样。
- **投递不能退回 `sess.Prompt(text)`**。图片要走 `PromptWithAttachments`（原生
  image block，模型直接看到），文本文件给只读路径（模型自己 Read）。网关侧
  `botAttachments` 负责建可读副本并登记 `sent:` 永久引用——**不 Pin 的话**草稿引用
  一消失，历史对话里那条路径就永远 404（与 `readableAttachmentPath` 同一条理由）。
- **`prompt.echo` 也要带图片**。只广播文字的话，另一台设备上只剩一句「这张图里的
  报错是什么」，而模型显然看到了图——用户会以为图丢了再重发一遍。文件只报名字
  （与浏览器发送那条同一口径）。回归：`TestDeliverBotChatEchoesImage`。
- **续聊已有对话要推单行 `conversation.activity`**：`DeliverBotChat` 的复用分支更新
  `LastMessageAt` 后经 `noteConversationMessage` 推 `{id, last_message_at}`（与 Web
  发送、定时任务同一条路），前端只更新那一行并重排——否则侧栏里折叠在「展开其余 N 个
  会话」的对话要等本轮结束的 `conversations.changed` 才跳到顶部（用户报过）。
  回归：`TestDeliverBotChatExistingBroadcastsConversationActivity`。
- **`prompt.echo` 的去重只能认「本机乐观插入的那条」（`UserItem.local`），且文字 /
  图片必须是同一条内容**。两条都不能省：
  - **不能沿用 CLI 回显那套 `samePromptEcho`**：它把「空正文」当通配符（`prompt === ""`
    时只比 `startsWith("附件：")`），那是给 CLI 回显用的（回显的附件文案本来就与本地
    气泡不同，只能放宽）；广播的载荷是我们自己拼的（与本机 `userBubblePayload` 同一个
    拼法），精确比对即可，图片按字节相等（`sameUserImages`）。
  - **候选必须只认 `local: true`**（`appendUser` 写的）：回放出来的历史气泡同样没有
    `echoed` 标记，但**不是本机插入的**。把历史气泡当候选、或逐字比对，就会命中
    历史里同样文本 / 同名附件的那条：**QQ 表情包的占位文本 `<faceType=6,…>` 每条都
    一样**，同一个文件连发两次附件名也一样。转录回放里没有 `result` 行，按 `result`
    划的轮边界永远触发不到，往回扫会一路扫到上一轮的历史气泡。
  症状（用户两次报的）：**IM 里发的图片 / 表情包 / 附件不渲染用户气泡，刷新后才出现**
  （先修的是「空正文通配符」那一半，后一半是同文本 / 同名附件被历史吞掉）。回归：
  `normalize.test.ts` 的「没有文字的纯附件 / 纯图片消息不被历史里任意一条附件气泡吞掉」
  「历史里已有同样文本（表情包占位 / 同名附件）也不吞新广播」「本机发的同一条纯附件 /
  同名 / 同文本气泡仍然去重」。
- **`prompt.echo` 可能早于订阅建立，必须随 `session.snapshot` 补一次**。第三次报的
  还是同一句症状（在 bot 对话里开着，带图 + 引用的消息只看到思考和工具，刷新后气泡
  才出现）：进程空闲回收（默认 10 分钟）之后 IM 再来消息时，`DeliverBotChat` 先起进程，
  前端要等系统通道的 `conversation.state` 推送才去连会话 WS；广播在写 stdin 后就发，
  往往跑在订阅之前，而转录重读又赶在 CLI 把 user 行落盘（约 100ms）之前 —— 两边都
  落空。修法：`prompt.echo` 带上 `id`（= 会话生成的 prompt uuid，也就是转录 user 行的
  `uuid`）与 `at`（发出的毫秒时刻），并在 `Session` 上缓存最近 4 条 / ≤16MB
  （`RecordPromptEcho` / `PromptEchoes`，`/clear` 时清空），`session.snapshot` 带
  `prompt_echoes` 一起下发。前端补气泡时把 `id` 写进 `Item.rowKey`、`at` 写进 `ts`：
  本机气泡靠 `local` 去重、转录行 / 之前补过的 echo 按 `rowKey === id` 去重
  （`mergeReplayed.sameReplayed` 也先比 `rowKey`，图片外置形态不同也认得出），旧历史里
  同文本的气泡不共享 uuid、不会误吞。回归：`TestLateSubscriberGetsPromptEchoFromSnapshot`、
  `promptEcho.test.ts` 的「session.snapshot 携带的 prompt_echoes」、`normalize.test.ts`
  的「带 id 的 echo 命中同 uuid 的转录行时不重复」。

## 出站 HTTP：只在「请求肯定还没写出去」时重试

- **QQ 偶发收不到回答的根因是 TLS 握手被对端打断，不是平台拒收**。日志里的
  `Post "https://api.sgroup.qq.com/…": local error: tls: error decoding message`
  是 Go 客户端在**连接建立阶段**就失败（`crypto/tls` 的 `alertDecodeError`，实测
  `api.sgroup.qq.com` 两个解析 IP 之一 `120.204.2.192` 每 20 次握手约 3 次失败、
  另一个 IP 0/20；紧接着重试就成功）。请求根本没写出去——但以前它跟着 `Send`
  一起失败，`supervisor.sendReply` 记一行日志就 return，用户看到的就是「模型答完了，
  QQ 里没收到」。回归：`TestDoRetryRetriesHandshakeFailure`。
- **三家平台都没有可复用的幂等键，所以不能照搬 dsh 的「5xx / 网络错误一律重试」**。
  dsh（`vendor/im/core/src/bot.ts` 的 `withRetry`，`PIPELINE_ATTEMPTS = 3`、
  `STREAM_BACKOFF_BASE_MS = 500` 倍增、上限 8s）敢重试「已经写出去但不保证没送达」
  的失败，是因为适配器提供了幂等键（飞书 `uuid`、QQ 的 `(msg_id, msg_seq)`）。
  我们的 QQ `msg_seq` 只跟着被动回复的 `msg_id`（主动消息没有），飞书 / 钉钉也没有
  uuid。**只要请求已写出，重发就可能让同一段回答在聊天里出现两次**——所以判据收紧成
  一条：`httptrace.WroteRequest` 没被调用（连接 / TLS / DNS 阶段就失败）才重发；
  已写出、写到一半（回调带错）、超时、ctx 取消、`ErrAuth` 一律原样交回。
  **`WroteRequest` 是「一定会被调用」的**（`net/http/request.go` 的 defer），
  「有没有回调」分不出「没写出」与「写到一半」——要看回调里带的 `Err`。用一个
  bool 记「成功写出」会把这两种混掉（踩过：写完 review 改成了三态）。见
  `internal/bot/retry.go`。回归：`TestDoRetryDoesNotRetryPartialWrite`。
- **每次尝试都要重新构造请求（新的 `io.Reader`）**。请求体只能读一次：复用一个
  `bytes.NewReader` 的话第二次发出去的是空包（平台会回 400，看起来像「重试也没用」）。
  `doRetry` 接的是 `build func(ctx) (*http.Request, error)` 就是为这个。
  回归：`TestDoRetryReplaysRequestBodyPerAttempt`。
- **退避常量为 0 表示「不等待」，不能当无效值顶到上限**（踩过：`delay <= 0` 就改设成
  8 秒，测试把 `retryBackoff` 设成 0 时每轮睡 8 秒，整套 bot 测试从 1 秒涨到 32 秒）。
- 接入点是**所有**出站 HTTP：`qqDo` / `qqAccessToken`、`larkCall` / `lark.FetchMedia`、
  `dingtalk` 四处（注册连接、换 token、发送、换下载链接）、`downloadMedia`。新增平台
  适配器走 `doRetry`，别再直接 `xxxHTTP.Do`。

## 钉钉 Stream 长连接的稳定性

- **凭据错误只认 `bot.ErrAuth`，绝不认错误文本**。以前 `isFatalAuth` 拿
  `strings.Contains(msg, "401")` 判「凭据被拒」，而网络错误里带着**本地端口号**：
  `read tcp 192.168.5.222:40148->39.99.148.111:443: i/o timeout` 里的 `40148` 命中 401。
  后果不是多试一次，而是**再也不重试**——supervisor 直接 `SetState(StateError)` 并退出
  重连循环，界面上永远挂着「连接失败」，网络恢复也不会自己好，只能重启或手改一次配置
  （用户报的「钉钉 bot 经常断开」就是它）。现在 401/403 由 `withAuth` 包成 `ErrAuth`、
  QQ 的 `InvalidSession` 用 `%w` 挂 `ErrAuth`，`isFatalAuth` 只做 `errors.Is`。
  **新增适配器时，被拒的错误要显式包 `ErrAuth`**，别指望上层去猜文本。
  回归：`TestIsFatalAuthIgnoresPortNumbers`。

- **退避要能回落**。重连是 5s 起、×2、顶到 5 分钟；以前它**只涨不落**，一条稳定跑了
  几小时的连接被平台正常踢下线（钉钉的 `disconnect` / 连接过期都是预期内的）之后，
  退避已经涨到 5 分钟——用户看到的就是「动不动要等五分钟」。现在按「这一轮活了多久」
  判：`>= healthyConn`（1 分钟）就重置回 5s。判据用结果说话，不看错误类型。

- **客户端要自己发 WebSocket ping**。钉钉的 `SYSTEM/ping` 是**服务端**下发的应用层帧，
  客户端只能被动回 `opaque`。链路中间静默黑洞时，服务端收不到我们的 pong 就不再推，
  而客户端只是阻塞在 `ReadMessage` 上——要等内核 TCP 超时才醒（实测半小时以上），
  这期间界面写着「已连接」但一条消息都收不到。`keepAlive`（`wsc.go`）每 30 秒发一个
  控制帧 ping、10 秒内要看到 pong，超时就**关连接**让 supervisor 重连。
  读循环里要处理 `wsPong`（塞进 pong channel）与 `wsPing`（回 pong）。

- **判活靠 ping/pong，不靠读超时**。`SetReadDeadline` 只兜「内核层面也没动静」，
  给 3 分钟：群里没人说话时长时间没有推送是正常的，按 90 秒判会把健康连接来回踢。
  QQ 那条同时还有应用层心跳（`op:1`），但那只证明「我们发得出去」——单向黑洞照样发得出去，
  所以两平台都挂了 `keepAlive`。

- **停止时要关连接，不能只取消 ctx**。读循环阻塞在 `ReadMessage` 上，取消 ctx 不会把它
  踢下来，得等到读超时才退出，而 `Supervisor.Stop()` 会 `wg.Wait()` 等这条 goroutine。
  两个适配器都有一条 `<-ctx.Done()` 就 `ws.Close()` 的 goroutine。

- **`0x9` 帧回的不是 `WriteText(nil)`**。以前读循环收到 ping 帧回的是「空文本帧」——
  平台等的是 pong（`0xA`），回错了等于没回。现在用 `WriteControl(wsPong, payload)`
  把 ping 的载荷原样带回去。

## 发送：单聊与群聊是两套接口、两套寻址

- **钉钉单聊必须走 `oToMessages/batchSend`，且只认 `userIds`**。群聊 `groupMessages/send`
  认 `openConversationId`，并且要求 robotCode 已经是这个群里的机器人。以前两者都走群接口
  + conversationId，群聊正常，单聊每条都被拒成
  `400 resource.not.found: robot 不存在`——日志里像凭据问题，实际是路由错了，
  用户看到的是「面板里有消息，钉钉那边机器人一声不吭」。单聊的 userId 来自回调的
  `senderStaffId`，它**只在机器人发布上线后下发**——所以「发了但收不到」的另一半原因
  常常是机器人没上线（这时候 `dingtalkSendRequest` 会直接给出这句提示）。
  路由的判据抽成了纯函数 `dingtalkSendRequest`（与 `qqMessageBody` 同一个理由：
  那条分支写错了不会报参数错），回归：`TestDingtalkSendRoutesSingleAndGroup`。
- **200 不等于发出去了**。单聊接口在响应里用 `invalidStaffIdList` /
  `flowControlledStaffIdList` 报「没发给谁」，HTTP 码仍是 200。不检查就是日志一片安静、
  用户那边什么也没有（`dingtalkCheckOTO`，回归：`TestDingtalkCheckOTOSurfacesSoftFailures`）。
- 适配器的 `Send` 收 `SendTarget{ChatID, Kind, UserID}` 而不是三个裸字符串：
  新增平台时要问自己一次「这个平台单聊靠什么寻址」，别默认 conversationId 就够用。
- **「单聊里审批」这个开关的显隐要以机器人的 `supports_actions` 为准**，不要在前端
  按平台名写死（`platform === "lark"` 就踩过：加了 QQ 之后开关不出现，且不报错）。
  那张卡片是后端按「适配器实现了 `ActionAdapter` 没有」算出来的；新建时还没有记录，
  才退回一份静态表（`PLATFORMS_WITH_ACTIONS`）。

## BOT 页的展示

- **「已接入的聊天」每一行要标平台**（钉钉 / 飞书 / Lark / QQ）。机器人可以重名，聊天 id
  又都读不出来历，只写机器人名时根本分不清这条是 QQ 单聊还是钉钉单聊——用户报
  「分不清哪条是哪个平台」。飞书还要按 `domain` 分成「飞书」与「Lark」：两个域名是两套
  AppID，写成同一个名字等于让用户对不上自己填的是哪一套（`platformName`）。
- **三个平台的 id / 密钥在后台叫法不同**，表单标签要跟着平台换（`platformFields`）：
  钉钉是 clientId / clientSecret，飞书是 App ID / App Secret，QQ 是 AppID / AppSecret。
  混着写会让人把 AppID 填进密钥框，而症状是「连上了但一直报凭据错误」。
- **聊天 id 默认打码，旁边配一个小眼睛看明文**（`ChatID` 组件 + `lib/chatIds`）。
  打码挡的是「截图/旁人瞄一眼」，不是权限边界——整串本来就在这个响应里（后端回给前端
  就是为了排障），用户要拿它去平台后台核对是哪个群。所以别把它做成「拿不到」，
  也别把默认改回明文（那等于每张截图都带走一份能定位真实群的凭据）。

- **默认推理等级要能设**。`effort` 的选项来自「这条机器人实际会用哪个模型」的声明：
  显式选了模型用它，没选就是全局选中的那个（与投递时一致）。以前只在显式选过模型时
  才渲染这一行，于是「跟随设置里的默认模型」时整行消失，用户根本找不到在哪设默认档位。
  空值的标签也要跟着模型选择变：模型跟随时写「跟随设置里的默认（当前档）」，
  自己选模型时才是「默认」。

## Telegram（Bot API，非 MTProto）

- **没有长连接**：收消息靠 `getUpdates` 长轮询（我们发一个挂住的 HTTPS 请求），
  与钉钉 / 飞书 / QQ 的 WebSocket 是两种形态。对 supervisor 的契约不变（`Run` 阻塞
  到断开），只是断开换成了网络错误。**别把轮询改成 Webhook**：NAS 部署没有稳定
  公网 HTTPS 入口，webhook 只认 443/80/88/8443 且要有效证书；两种方式互斥。
- **代理复用全局那一份**（`bot.SetProxySource` → `proxy.go`）。`api.telegram.org`
  国内基本不可达，而收（getUpdates）与发（sendMessage / getFile）是同一个域名，
  一套代理就够，**不做逐机器人配置**。三个 Go 客户端细节：
  - **强制 HTTP/1.1 要连 `TLSClientConfig.NextProtos` 一起改**。只设
    `ForceAttemptHTTP2 = false` 不够——`http.DefaultTransport.Clone()` 会顺手把
    `TLSClientConfig.NextProtos` 初始化成 `[h2 http/1.1]`，于是 TLS 握手仍然协商成
    h2，而客户端按 HTTP/1 读响应，读到的就是 h2 的 SETTINGS 帧
    （`\x00\x00\x12\x04…`）→ `net/http: HTTP/1.x transport connection broken:
    malformed HTTP response`。BOT 页上那条报错里**还能看到整串 Bot Token**（token
    在 URL 里，`*url.Error` 把 URL 带出来了）。修复是显式写
    `tr.TLSClientConfig.NextProtos = []string{"http/1.1"}`。
    回归：`TestProxyTransportNegotiatesHTTP1`（起一个 `EnableHTTP2 = true` 的
    httptest 服务端，客户端还把 h2 报上去就会当场 malformed）。
  - 为什么还要 HTTP/1.1：挂 50 秒的长轮询走 HTTP/2 多路复用时代理一断会把同连接上
    的其它请求一起打断；
  - `ResponseHeaderTimeout = 60s` 兜「代理半死」：`Client.Timeout` 会把正常的
    长轮询也砍掉，不能用来管挂起的请求。
- **出站错误必须洗掉 Bot Token**（`scrubTelegramToken`）。token 就在
  `https://api.telegram.org/bot<token>/getMe` 的 URL 里，`*url.Error.Error()` 会把
  整串带出来，而这个错误会进 `LastError` 并**原样显示在 BOT 页**——实测截图里能看到
  整串 `bot<id>:<secret>`。按「密钥绝不回传浏览器」那条规矩（见 public.go），
  错误在离开适配器之前就要把 token 换成 `***`；包装成 `scrubError` 保留错误链
  （`errors.Is(err, ErrAuth)` 仍要能认）。回归：`TestTelegramErrorScrubsToken`、
  `TestTelegramTransportErrorScrubsToken`。
- **`callback_data` 上限 64 字节**：SessionID（36 字符 UUID）加 RequestID 直接塞
  JSON 必然超。所以按钮上只带一个 17 字节的短 token，真载荷在服务端映射表
  （`tgCallbacks`，有界 1024 条、进程内）——与 QQ 的 `qqSeqs` 同一个取舍。
  回归：`TestTelegramCallbackDataFits64Bytes`。
- **认不出的 callback_data 绝不猜结论**：映射表里没有就是「不是我们发的按钮」，
  只回执不 `onAction`（猜错就是把来历不明的点击当成真实授权）。
- **`answerCallbackQuery` 必须在 10 秒内回**，否则客户端一直转圈。先回执再处理
  （回执在 goroutine 里），与飞书 / QQ 同一条教训。
- **HTML 解析失败要退回纯文本重发**（`isTelegramParseError`）：模型输出里带怪东西
  时 Telegram 直接 400 拒收整条消息。不退回的话症状是「模型答完了、机器人没反应」。
  渲染也只做转义 + 代码块 / 行内代码 / 加粗——MarkdownV2 对未转义字符直接拒收。
- **贴纸 / 语音 / 视频折成一句占位文案**让这一轮照常跑起来（`telegramPlaceholderOf`）：
  返回空串会被当成「没有内容」丢掉，「发了贴纸机器人一声不吭」就是这么来的。
  纯图片消息（Text 空、Photo 非空）**必须能进对话**，图片取 `photo[]` 最大的那个。
- **token 是一整串 `<bot_id>:<secret>`**，界面上只有一个「Bot Token」框。Store 在
  Add / Update 时拆成 AppID + Secret（`normalizeTelegramToken`）；编辑时留空 =
  不改 token，这时 `next.AppID` 是空的，**不能拿它把已存的 bot id 抹掉**（其它
  平台保持原样：空 AppID 是错误）。回归：`TestTelegramUpdateKeepsIDWhenTokenBlank`。
- **429（retry_after）不是断线**：等完接着轮询，不返回错误（返回的话 supervisor
  会把状态条闪成「连接中」再重连）。401/403 显式包 `ErrAuth`（`telegramCall`），
  supervisor 见到就不再重连。
- **发送也会撞 429**：`telegramCall` 外层对 `tgAPIError{Code:429}` 等 `retry_after`
  后重试（最多 3 次）。被限流说明平台没受理这条请求，重发不会造成重复消息——
  单聊约 1 msg/s，`supervisor.sendReply` 会把长回答切段连发，很容易撞上。
  等待用 `sleepCtx`（ctx 取消能打断），上限 60 秒。回归：`TestTelegramSendRetriesOn429`、
  `TestTelegramSendGivesUpAfterRetries`、`TestTelegramCall429RespectsContext`。
- **截断按 UTF-16 code unit 算，不是 rune**（`telegramClip` / `utf16Len` /
  `truncateUTF16`）。Telegram 的 4096 上限与 JS `String.length` 同口径，一个 emoji
  占 2 个单元。按 rune 数会少算一半——emoji 多的长回复被平台拒成 `MESSAGE_TOO_LONG`，
  整条发不出去。截断按 rune 边界切（不劈代理对）。回归：`TestTelegramClipCountsUTF16`。
- **频道（chat.type=channel）不处理**：它不是聊天，投进对话没有意义。
- **`allowed_updates` 只订 `message` + `callback_query`**：不订的话 reaction /
  chat_member 之类的噪音会把队列塞满。
- **`reply_parameters` 只认纯数字的 replyTo**（消息 id），不是数字就不带。
- **提问卡片（`AskUserQuestion`）只支持单选**：多选题 / 多题 / 选项超过 5 个时
  `supervisor.cardFor` 返回 false，退回一句话「请到 Web 端处理」。按钮表达不了
  「选多个」——这是产品取舍（飞书 / QQ / Telegram 一样），不是 Telegram 适配器的问题。
  实测（22:20 那次）用户问的多选题就是这样「没发卡片」。

## 侧栏那行的「机器人对话」标记

- **标记是反查现算的，不存 `conversations.json`**（`gateway.botChatOrigins`）：判据本来
  就在 `bots.json` 的绑定里（`Bindings[].ConversationID`），存第二份就得在「机器人改名 /
  删机器人 / 换绑工作区 / `/clear` 换 id」四条写路径上同步清，漏一条就是一枚对不上的
  标记——而它要回答的正是「**现在**这条对话还挂在某个聊天上吗」。代价是机器人被删之后
  历史对话不再标，那恰好是正确答案（与 `ForkedFrom` 同一条尺子）。
- **标记与「有自动化任务往里投递」是两个字段、可同时出现**：一条 `new-reuse` 任务的
  对话同时绑在群里时，那一轮既是任务投递、答复也推回聊天（`DeliverScheduledTask` 的
  `botSince`）。前端一律用 `lib/conversationOrigin` 返回**一组**，不要写成取优先级最高
  的一个（`Sidebar` 行内并排两枚、`ConversationPreview` 各一行）。
- **图标直接复用 `IconBot`（11px）**：实测它在 11px 下仍读得出「带天线的方脑袋」
  （两只 `fill="currentColor"` 的眼睛缩完是两个可辨认的点，不是一横条）。**不要为
  侧栏另造一枚简化版**：曾按「11px 会糊」的假设新增过 `IconBotSmall`（只描边、
  单天线），浏览器 11px 真实采样放大对比后两枚几乎分辨不出，等于白加一份要同步维护
  的图标。
- **触屏读不到来源**：手机上长按那一行弹的是「管理对话」菜单，没有悬浮概览。所以行内那组
  图标自己必须带 `title`（`originsTitle`），否则来源标记在手机上是一枚无说明的图标。
- **绑定 / 解绑 / 删机器人都要推一次列表刷新**：标记是反查绑定现算的，前端只有重拉
  才看得见（`handleBindChat` / `handleUnbindChat` / `handleDeleteBot` 三处都调
  `BroadcastConversationsChanged`）。漏推的症状是「改完绑定，侧栏那行的标记要等下一次
  别的刷新才变」；删机器人时它名下的标记一起失效，也只有重拉才反映。
- **`/clear` 换 id 时绑定要跟着改指**（`bot.Store.RekeyConversation`，与
  `schedule.Store.RekeyConversation` 同一个时机，见 `main.go` 的 `session.replaced`）。
  不改的话机器人下一句话 `--resume 旧 id`——那份转录停在 clear 之前，等于把用户刚清掉的
  上下文读回来，而新对话永远收不到投递；审批通知也按绑定反查聊天，指回旧 id 就再也发不
  出去。**游标（`Config.Cursor`）一起搬**：旧 id 那份没有读者，新 id 从 0 读会把上一轮
  答复再推一遍。落盘失败要把内存改动撤回来，否则界面显示「迁好了」而重启后指回旧 id。

## 微信个人号（官方「微信 ClawBot」通道，iLink 协议）

- **协议是纯 HTTP/JSON，不是 WebSocket**（与钉钉 / 飞书 / QQ 的形态不同，和 Telegram 同属
  长轮询）：`https://ilinkai.weixin.qq.com`，四个核心端点 `get_bot_qrcode` /
  `get_qrcode_status` / `getupdates`（35s hold + 游标）/ `sendmessage`。**不要引 OpenClaw
  框架或 Node 运行时**——协议层是独立的，Go 标准库直接实现（`weixin.go`）。
- **凭据只有 `bot_token`，而且是扫码换来的**：没有 AppID/Secret 对。`AppID` 存
  `ilink_bot_id`、`Secret` 存 `bot_token`（扫码 confirmed 时由
  `Store.SetWeixinCredentials` 回填）。**新建时两个都允许为空**（`validateBot` 对
  weixin 单独放行），界面显示「还没有扫码登录」+ 卡片上的「扫码登录」按钮。
  表单里**没有** AppID/密钥框（`platformFields` 的 `scanLogin` 分支）。
- **`context_token` 是回复的唯一门票，而且不能主动推送**：它跟着每条入站消息走，
  `sendmessage` 必须原样带回（`msg.context_token`）；没有它服务端会静默丢弃，所以
  `Send` 直接 fail-fast 报错。**它记在 `Binding.LastReplyToken`**（与 QQ 的 `LastMsgID`
  分开——微信的去重键是 `client_id`，与回复门票不是同一个值），走
  `SetBindingChatReply` → `pendingReply.replyToken` → `sendReply` 的 `replyTo`。
  **Web 端推送 / 定时任务没有 `replyToken`**，在微信上发不出去——这是平台能力边界，
  不是 bug（与 QQ 主动消息不同，微信连主动额度都没有）。
- **去重键不能用 `message_id`**：它超过 2^53，JSON 解析成 float64 会被舍入，两条不同
  消息会看起来一样。用 `client_id`，没有时用 `seq` 加前缀（`ilinkMessageKey`）。
- **游标 `get_updates_buf` 在消息处理之后才推进**（官方 monitor 的教训）：先存后处理
  会 at-most-once（崩溃时静默丢消息），现在最坏是重放一批，由 `MarkSeen` 按 `client_id`
  挡住。
- **ret=-2 / -14 必须显式包 `ErrAuth`**：-2 token 无效、-14 会话过期，supervisor 见到
  就不再重连，让用户重新扫码。别让 supervisor 去猜错误文本。
- **媒体是 CDN + AES-128-ECB，且 `aes_key` 有两种编码**：`base64(raw 16 字节)`（图片）
  与 `base64(hex 32 字符)`（文件/语音/视频），`parseILinkAESKey` 两种都认。入站的
  `image_item.aeskey` 是 hex，优先于 `media.aes_key`。上传时 `getuploadurl` 的 `aeskey`
  是 hex，而 `sendmessage` 的 `media.aes_key` 是 base64(raw)。
- **无卡片按钮**：不实现 `ActionAdapter`，审批只发文本提醒（与钉钉同一档）。`SupportsActions`
  返回 false，前端「单聊里审批」开关不出现。
- **扫码登录是单独一条 HTTP 流程**（`bots_weixin.go`）：`POST /api/bots/weixin/login`
  拿 `qrcode_img_content`（前端用 `qrcode-generator` 画 SVG，见 `lib/qr.ts`）、
  `GET /api/bots/weixin/login` 轮询（服务端 hold 35 秒，前端**前一次回来再打下一次**，
  别用 setInterval）。`bot_token` 写回 `bots.json` 的 secret 字段，**绝不回传浏览器**。
  登录会话进程内有界（16 条）、5 分钟过期，重启即失。

## QQ 扫码绑定（q.qq.com 官方 bind-task 协议）

- **两个接口 + 一个链接**，全在 `q.qq.com`（**不是** `api.sgroup.qq.com`）：
  `POST /lite/create_bind_task {key}` → `{task_id}`；
  `POST /lite/poll_bind_result {task_id}` → `{status, bot_appid, bot_encrypt_secret, user_openid}`；
  二维码内容 = `https://q.qq.com/qqbot/openclaw/connect.html?task_id=…&source=…&_wv=2`。
  status：0=NONE 1=PENDING 2=COMPLETED 3=EXPIRED（`qq_bind.go`）。
- **必须带 `Accept: application/json`**：不带的话 `q.qq.com` 会回一个 JS 反爬页面，
  解析 JSON 直接失败（官方 SDK 的注释里写了这一条）。已实测。
- **`key` 是本地生成的 32 字节 AES-256 key（base64）**：create 时交给服务端，服务端用它
  加密 `bot_encrypt_secret` 回传，**明文 client_secret 不过网**。密文布局（base64 解码后）：
  `IV(12) ‖ ciphertext(N) ‖ AuthTag(16)`——Node 的 `createDecipheriv` 从尾部切 16 字节 tag；
  Go 的 `cipher.NewGCM.Open` 要 `ciphertext‖tag` 拼在一起（`qqDecryptBindSecret`）。
  密钥不对 → GCM 认证失败，必须报错，不能把垃圾当 client_secret 存进去。
- **轮询间隔 2 秒，不是长轮询**：服务端立即回，按 2 秒间隔轮询；expired 时自动换一个
  新任务（最多 3 次）。前端那条 while 循环里微信是「回来就接着打」（长轮询 35s），
  QQ 要 `setTimeout(2000)` 等一等——两者共用同一个 `ScanBindDialog`，用 `isQQ` 区分。
- **扫码只是捷径，不是替代品**：扫完拿到 AppID + client_secret，写回机器人的方式与
  手工填的**完全等价**（`Store.SetQQCredentials` → 同一对字段）。手工填 AppID/AppSecret
  那条路照旧可用。所以 QQ 卡片的按钮叫「扫码绑定」而不是「登录」。
- **`client_secret` 绝不回传浏览器**（与其它平台密钥同一条规矩）；绑定会话进程内有界、
  10 分钟过期、重启即失。

## 钉钉 / 飞书扫码授权（设备流）

- **两条协议形态一样，都是「begin 拿码 → poll 拿凭据」**，与微信（iLink 扫码）和 QQ
  （q.qq.com bind-task）不同——后两者是「登录 / 绑定已有机器人」，钉钉 / 飞书是
  **「一键创建应用并预置权限」**（扫码确认后直接拿到 Client ID + Secret，不用去后台
  建应用、勾权限、订阅事件、再发布）。
- **钉钉**（`dingtalk_bind.go`）：全在 `oapi.dingtalk.com`，三步
  `POST /app/registration/init {source}` → `nonce`（5 分钟）→
  `POST /app/registration/begin {nonce}` → `device_code` + `verification_uri_complete`
  （`expires_in` 7200、`interval` 2）→ `POST /app/registration/poll {device_code}` →
  `status: WAITING|SUCCESS|FAIL|EXPIRED`，SUCCESS 带 `client_id` / `client_secret`。
  扫码创建的应用**自动预置 `qyapi_robot_sendmsg` / `Card.Streaming.Write` /
  `Card.Instance.Write`**（正是 dingtalk 适配器要的那组），Stream 模式也一并配好。
- **飞书**（`lark_bind.go`）：RFC 8628 设备授权，全在账号域
  `accounts.feishu.cn/oauth/v1/app/registration`（**不是** open.feishu.cn），
  **form 编码**（`application/x-www-form-urlencoded`）：
  `action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id tenant_brand`
  → `device_code` + `verification_uri_complete`（`expires_in` 3600、`interval` 5）；
  `action=poll&device_code=…` → `client_id` / `client_secret` / `user_info{open_id, tenant_brand}`。
  **「等待中」是 HTTP 400 + `{error:"authorization_pending"}`**（实测）——**不能按 HTTP
  状态码判失败**，要看 body 里的 `error`。还有 `slow_down`（间隔 +5 秒）、
  `access_denied`、`expired_token` / `invalid_grant`。
  `PersonalAgent` 模板自动配好 Bot + 长连接 + `im.message.receive_v1` +
  `card.action.trigger` + IM scope，**无需发布**即可用。
- **国际版（Lark）**：`user_info.tenant_brand == "lark"` 且 `client_secret` 为空时，
  要切到 `accounts.larksuite.com` 用同一个 `device_code` 再 poll 一次拿 secret
  （官方 SDK 的做法）；**domain 也要跟着写回机器人**（`SetLarkCredentials` 的第四个
  参数）——不设的话适配器会拿 open.feishu.cn 去换 token（一定 401）。
- **两个平台都有「轮询间隔」**：begin 的响应里给了 `interval`（钉钉 2 秒、飞书 5 秒），
  前端按它等（`scanBindIntervalMs`）。微信是长轮询（不等），所以那条的
  `interval` 为 0。**别写死 2 秒**——飞书的 slow_down 会把间隔加长到 60 秒。
- **凭据写回与手工填完全等价**：`SetDingtalkCredentials` / `SetLarkCredentials`
  （后者多带 domain）都走 `setCredentials`，手工填那条路照旧可用。`client_secret`
  绝不回传浏览器。
- **Telegram 没有扫码**：Bot 只能通过 @BotFather 对话创建（`/newbot` 拿 token），
  `t.me/<bot>` 的二维码只是打开聊天的 deep link，不是拿凭据的流程。所以卡片上
  Telegram 没有「扫码绑定」按钮。

## 空凭据保存与扫码绑定

- **有扫码的平台（钉钉 / QQ / 飞书 / 微信）都允许先空着凭据保存**（`validateBot` 对
  Telegram 以外的平台放行空 AppID / Secret）：扫码是官方主路径，不该逼用户先抄一遍
  AppID / Secret 才能把机器人建出来。**Telegram 没有扫码**（只能 @BotFather），仍然
  要求填 Bot Token。
- **空凭据时适配器的 `Run` 必须显式返回 `ErrAuth`**（钉钉 `Run`、QQ `qqAccessToken`、
  飞书 `run`、微信 `Run`）：不拦的话会拿空 appId 去请求平台，被拒成 400 后 supervisor
  当成普通失败**反复重连**，界面上一直在「连接中」。报错要带下一步动作
  （「请先在 BOT 页点「扫码绑定」或手工填写…」）。
- **`Update` 里凭据框留空一律表示「不改」**（以前只有 Telegram 与微信走这条分支，现在
  所有平台都走）：编辑表单里用户不会去动凭据框，拿空串覆盖会把扫码回填的凭据清掉。
  要换凭据就重新扫码或手工填新的。
- **重复检查按「非空 AppID」**：空凭据的多条机器人不能互相撞「这个平台的 AppID 已经
  绑定过一条机器人」（`Add` / `Update` / `setCredentials` 三处都有 `b.AppID != ""` 的门）。
- **卡片上没凭据时显示提示**：微信是「还没有扫码登录」，其余扫码平台是「还没有凭据
  （点「扫码绑定」）」——别显示成一片空白让人以为坏了。

- **`source` 必须是钉钉白名单里的值**（`dingtalkRegSource` 用 `DING_DWS_CLAW`，与钉钉
  官方连接器、dsh-im 一致）：用自造的值（`ccweb` 之类）时 `init` 与 `begin` **都照样
  返回成功**，但授权页会报「**当前组织无法使用此接入方**」——扫了也白扫。实测白名单
  认的只有 `OPEN_CLAW` / `DING_DWS_CLAW` / `HERMES` / `OPENCLAW`（归一成带下划线形式），
  其它值 `begin` 返回的 URL 里 `source=` 会被静默丢掉。**要改这个常量先确认新值在白名单里。**

- **飞书的去重键与回复目标不是同一个 id**：平台重推时 `event_id` 不变（适合去重），
  而回复接口 `/im/v1/messages/:message_id/reply` 要的是 `message_id`（`om_…`）。
  `Inbound.EventID` 专门做去重，`Inbound.MsgID` 才用于回复与绑定 `LastMsgID`；
  把 event_id 塞进 MsgID 会让所有回复打到不存在的消息上。
- **适配器读循环里的 `onMsg` 必须非阻塞**：`supervisor.enqueueInbound` 立刻返回、
  按聊天串行入队后异步执行。同步跑媒体下载（几十秒）+ 投递会让心跳 pong / QQ 与钉钉
  ACK 来不及时，平台会判断线并重连。同一聊天串行是为了保持消息顺序与绑定的读改写。
- **绑定查找按 `(botID, chatID)` 隔离**（`Store.FindByBotChat`）：同平台两条机器人
  可能被拉进同一个群（chat_id 相同），全局只按 chatID 查会让靠后的机器人永远命中
  别人的绑定、每句话都新建一条对话。

## 访问控制与聊天命令

- **默认开放，白名单是 opt-in**：`Bot.Access.Mode` 为空（open）时行为与升级前完全一致；
  `allowlist` 才启用名单。两个名单维度独立：`AllowedUsers` 非空查发送者、`AllowedChats`
  非空查聊天，同时非空要同时命中；**两个都空 = 谁都不允许**（防止切了白名单忘填反而全开）。
  未授权消息**静默忽略**（不回复、不点状态表情、不建绑定），别回「你没权限」——未授权的人
  不该知道机器人存在，群里也会刷屏。卡片按钮点击同样过这份名单（`OnAction`）。
- **`DenyCommands` 用否定字段**：这样不带 `access` 的旧更新请求零值 = 允许命令，不会在
  升级后把已有机器人的命令突然关掉。网关 `PATCH /api/bots` 省略 `access` 时沿用已存配置
  （与 `defaults` 同一条规则）。
- **命令在机器人层拦截**：只认 `/help` `/stop` `/new` `/status` 四个精确命令（支持
  `/stop@bot`），不投递模型、不落转录；其余 `/` 开头文本（CLI 自己的 `/clear` `/compact`）
  原样进对话。关闭命令时直接回一句「聊天命令已关闭」，**不能把命令当普通消息交给模型**。
- **`/stop` 要先摘本进程的待回复再 interrupt**：CLI 中断后仍会收尾这一轮，不摘 `replyFns`
  的话轮末会给用户再发一份半截答案。`/stop` 走 `session.Interrupt()`（与 Web 停止同一条路，
  会清挂起审批并广播 `permission.resolved`），不是自己写 stdin。
- **`/new` 不预热进程**：只调 `Store.ResetConversation` 清掉绑定的 `ConversationID` 并把可选
  标题存进 `NextTitle`，下一条消息由现有 `DeliverBotChat` 按需新建对话（与「打开是看不是跑」
  同一条原则）。任务运行中拒绝 `/new`，提示先 `/stop`；`NextTitle` 在新对话落定后由
  `SetBindingChatReply` 一次性清掉。
- **`/status` 只读**：网关 `BotChatStatus` 依次取对话记录 → 活跃会话信息 → 机器人默认值，
  绝不启动进程。状态里的模型 / 权限 / 模式必须按「对话自己的那份」回落，不能拿全局默认。
- **`ChatController` 是可选接口**：`botDeliverer` 转发网关的 `StopBotChat` / `BotChatStatus`，
  supervisor 构造时按接口断言接上；只实现 `Deliverer` 的测试替身不用跟着实现。
- **发送者 id 要有兜底**：QQ 队列入站补 `SenderID`（`author.user_openid` / `member_openid` /
  `username`），钉钉在 `senderStaffId` 为空时回落到 `senderId`——否则白名单在群里永远匹配不上。

## 结果文件回传（present_files → IM 原生附件）

- **数据源与 Web 端交付卡同一条**：转录里 `mcp__ccweb__present_files` 的成功调用
  （`is_error=false`）；不按扩展名猜、不看 Write/Edit。读取在 `history.LoadPresentedFilesAfter`
  （从投递游标 `since` 之后扫本轮），网关 `resolveBotDeliveries` 校验并读字节。
- **路径边界（IM 专用）**：相对路径按对话 cwd 解析，**绝对路径也必须落在 cwd 内**；
  `EvalSymlinks` 后仍要 `withinBotPath(cwdReal, …)`——`present_files` 本身允许声明
  工作区外文件（Web 端是登录用户自己点开），IM 侧不设围栏就会变成把 `/etc/passwd`
  或 `bots.json` 发进群的口子。只发存在的普通文件；空文件 / 不可读 / 工作区外 /
  单文件超 30MB / 一条超 8 个 / 本轮总计超 60MB 一律折成说明追加在正文后，
  **不能静默丢**。同一张图片既在正文 Markdown 又被 present_files 声明时按
  「文件名 + 字节」去重只发一次。
- **模型只调 present_files 没留正文**：`OnSessionTurnEnd` 在 `ErrNoAnswer` 且
  `hasDeliveredFiles` 为真时也要走 `sendReply(pr, "")` 把文件发出去——否则最常见的
  「生成后直接交付」会一条都收不到。
- **平台能力**：Telegram `sendDocument` 任意文件；QQ ≤5MB 直传必须带 `file_name`，
  >5MB 走 `upload_prepare → 逐片 PUT → upload_part_finish → /files(upload_id)` 分片合并
  （直传超过 5MB 会被平台拒）；微信 `getuploadurl media_type=3` + 文件 item；钉钉
  `media/upload?type=file` → `msgKey=sampleFile`（`mediaId/fileName/fileType`）；飞书
  `/open-apis/im/v1/files`（`file_type=stream`）→ `msg_type=file`（`file_key`）。
  钉钉单文件上限 20MB、飞书 30MB，适配器各自再卡一道；失败统一在聊天里补一句
  「请到 Web 端下载」，不把原始错误抛到群里。
- **QQ 分片大小字段可能是字符串也可能是数字**：`rawInt64` 两种都认；分片按 `index`
  排序后顺序累积偏移，`upload_part_finish` 的 `block_size` 传当前分片实际长度。

## Telegram 群触发与话题隔离

- **群聊默认只在「@ 机器人 或 回复机器人消息」时响应**（`telegramShouldHandle`）：以前
  靠 Telegram 隐私模式在平台侧挡，机器人一旦被设为管理员或关闭隐私模式，群里每句话
  都会触发模型。`Access.GroupMode = "all"` 才放开（BOT 页 Telegram 专属下拉）。
  其他机器人的消息（`from.is_bot`）一律跳过，避免互刷。命令同理：群里 `/stop@bot` 或
  回复机器人发 `/stop` 才会被处理。
- **话题（forum topic）按 `chatID:threadID` 当绑定键**：不同 Topic 各自一条对话，
  否则同一个群的所有主题会挤进同一条对话。出站 `splitTelegramTarget` 把绑定键拆回
  `chat_id` 与 `message_thread_id`：`Send` / `SendMedia` / `SendCard` 都带话题 id，
  `UpdateCard` 用基础 chat_id 编辑原消息；按钮点击的 `Action.ChatID` 同样带话题后缀，
  否则与 `pendingCard` 对不上。访问白名单里写基础群 id 时覆盖它下面的所有话题
  （`accessChatContains` 会同时比对 `chatID:threadID` 与冒号前缀）。

## 微信「正在输入」与 1800 字分段

- **「正在输入」是 best-effort 的独立后台协程**（`TypingAdapter` + `ilinkAdapter.StartTyping`）：
  `ilink/bot/getconfig` 拿 `typing_ticket`（带 `context_token`）→ `ilink/bot/sendtyping`
  status=1 → 每 5 秒续期 status=1；回答开始发送或出错 / `/stop` / 覆盖待回复 / 进程退出
  时 stop：发 status=2（独立 5 秒超时，**不能用已取消的 ctx**）。失败只记日志，绝不阻塞
  回答。启动请求飞在路上时被 stop 也要补发 status=2，否则「正在输入」会一直挂着。
- **Weixin 单条按 1800 UTF-16 code unit 分段**（`weixinReplyMax` / `splitReplyUTF16`，
  对齐 dsh-im 的 JS String.length：emoji 按 2 单元计，按 rune 算会超限）；
  `sendTextViaAdapter` 末尾那句「长回复已分 N 条发送」在微信上放不下就不加，不能让它
  把最后一段顶过上限。
- **10 次/context_token 额度与内存 outbox**：`ilinkOutbox` 按 context_token 记账，
  `Send` / `SendMedia` 超出 10 次时不发请求、放进按 bot+用户隔离的内存队列，返回
  `queued-…`；用户下一条消息带来新 context_token 时 `Run` 异步 `ilinkFlushPending`
  补发（补发同样占新 token 额度，用满继续留队）。队列上限 100 条 / 媒体 50MB，
  超限明确报错；slot 超过 1 小时清理。

## QQ Markdown 与结构分段

- **`Send` 优先 `msg_type=2` + `markdown.content`**；平台回 `40034090`（不支持 Markdown
  消息模型）时才改成 `msg_type=0` 纯文本重发。其它错误不重试纯文本——那只会重复消耗
  被动回复额度甚至触发内容审核。结论/按钮卡片仍走原来的 `qqCardBody`。
- **QQ 的回答用 `splitMarkdownReply` 分段**：按行切并在每段之间**闭合/重开代码围栏**
  （` ``` ` / `~~~` 按长度匹配），避免把一段代码切成两半；单行超长才退回硬切。普通平台
  继续用 `splitReply`。
- 注意每次 `Send` 尝试（含 Markdown→纯文本回退）都会消耗 `msg_seq`；QQ 的被动回复
  预算（单聊 4 / 群聊 5）在 `applyQQPassive` 里统一记账。

## 钉钉状态表情与 AI Card 流式回复

- **状态表情**：`POST /v1.0/robot/emotion/reply` / `/recall`（新版 oauth2 token，
  `x-acs-dingtalk-access-token`），名字是带文字的 `🤔思考中` / `✅已完成` / `❌处理失败`。
  `ReactionAdapter` 的 `AddReaction` / `RemoveReaction` 统一多带一个 `SendTarget`
  （飞书忽略、钉钉要 `openConversationId`），钉钉的「删除凭据」就是表情名本身。
- **AI Card**：用 dsh-im 同一个共享模板 `02fcf2f4-5e02-4a85-b672-46d1f715543e.schema`；
  `createAndDeliver` 投放 → `card/streaming`（`key=msgContent`, `isFull=true`）更新
  → 终稿 `FinalizeReplyCard` 发 `isFinalize=true` + `card/instances` 把 `flowStatus`
  改成 `3`。模板参数名固定（`msgContent` / `staticMsgContent` / `sys_full_json_obj` /
  `config` / `flowStatus`），写错平台不报字段错只是不显示正文。卡片 markdown 要像
  dsh-im 那样把普通行之间的单换行折成 `<br>`，代码块 / 列表 / 标题 / 表格行保持原样。
- **显式定稿接口**：`CardFinalizer`（可选，钉钉实现）。飞书 PATCH 到终稿即最终态；
  流式 worker 在终稿用 `finalizeReplyCard`（有 FinalizeReplyCard 就用它，否则
  UpdateReplyCard），非流式 `sendReply` 发完卡也要补一次定稿；`!opened`（只有终稿
  没有中间流）与「撤回重发」分支同样要定稿。`DeleteReplyCard` 在钉钉上无法撤回，
  改成把旧卡收尾写「卡片已结束，请查看后续消息」。
- **进度提示（TypingAdapter）**：微信 `sendtyping`（ticket + 5s 续期）、Telegram
  `sendChatAction("typing")`（4s 续期，话题带 `message_thread_id`）、QQ 单聊
  `msg_type=6` + `input_notify{input_type:1,input_second:60}`（只发一次，群聊无此
  接口，避免多占被动回复次数）。supervisor 在投递成功后挂上，回答发送 / 失败 /
  `/stop` / 覆盖待回复 / 进程退出时统一 stop。

## 待回复持久化与重启补发

- **待回复落 `bots.json` 的 `pending_deliveries`**（`Store.PutPendingDelivery`）：只存
  路由与游标（bot/chat/msgID/replyToken/conversationID/sessionID/since），不存密钥。
  每次成功投递或 Web `PushTurnEnd` 写一条；同一聊天 / 会话的新记录替换旧记录并**生成新
  `ID`**——恢复方只按自己读到的那条 ID 删除，避免误删新消息的记录。
- **正常路径**：`sendReply` / `finishReply` 结束时 `defer deletePendingRecord`；读不到答案
  且无交付文件、`/stop`（`clearPendingForChat` 按聊天清记录，即使重启后内存里没有
  `replyFns`）也会清掉。`Stop()` 是退出路径，**保留记录**给下次启动补发。
- **启动恢复**：`Start()` 读启动快照（只认快照里的 ID，本进程新产生的待回复由正常轮末
  发送，不能被恢复循环提前读半截转录发出去）；立刻试一次 `answerOf(sessionID, since)`，
  没有就每 30 秒重试直到有答案或超过 24 小时。机器人被删 / 聊天已换绑到别的对话 /
  记录已被新消息替换 → 丢弃不补发。补发同样走 `sendReply`（带图片与 present_files、
  写回失败提示），发送前的 Weixin/QQ 被动凭据可能已过期，失败只记日志。
- **无正文只有交付文件**：恢复路径与 `OnSessionTurnEnd` 一样用 `hasDeliveredFiles`
  兜底发送 `sendReply(pr, "")`。
- 已知边界：不是跨平台事务，极端情况下进程在平台已收下消息、本地删记录前崩溃，重启
  可能重复补发一次；只恢复文字 / 终态，不重放问题与审批。

## 文字回复审批与多选 / 多题提问

- **不只是按钮**：所有平台（含钉钉 / 微信这类没有按钮能力的平台）在单聊且开启
  `approve_in_chat` 后都可以用文字处理审批与 AskUserQuestion；能发卡片且请求可表达
  （单题、单选、≤5 选项）时仍优先发卡片，但**同时登记文字状态**，两种入口都能用。
  多选、多题、选项过多、卡片发送失败 / 不支持按钮时走文字状态机（`interactions.go`）。
- **审批**：文字匹配「批准 / 同意 / 允许 / yes / ok…」或「拒绝 / 不同意 / no / 取消…」；
  只认明确词，普通文本照常投给模型。回包仍走 `Approver.ReplyBotPermission` → 网关
  `session.ReplyPermission`（抢占 + `permission.resolved` 广播），不自己写 stdin。
  失败（已被 Web 端处理 / 会话没了）时清理状态并回「已失效或已在其他端处理」。
- **模型提问**：逐题追问（第 n/N 题），答完当前题再发下一题，最后一题才提交一次
  `updatedInput.answers`；值按协议类型：单选 string、多选 []string（多选允许逗号分隔
  序号/选项文字，并把未匹配的片段作为自定义答案一起带上）。`Approver.ReplyBotPermission`
  的 `answers` 因此从 `map[string]string` 放宽成 `map[string]any`，网关原样 marshal。
- **状态清理**：提交成功 / 失败、按钮点击成功（按 request_id 摘）、`/stop`、轮末
  `OnSessionTurnEnd`、进程 `Stop()`、超过 30 分钟；同聊天多条审批时文字回复作用于
  最新登记的那条。群聊永远只提醒，不登记文字交互。
- UI 的「单聊里审批」不再只对 `supports_actions` 平台渲染：钉钉 / 微信也显示，只是
  文案说明用文字回复。

## 群聊记录归档与查询（group_history / group_file）

- 存储：`backend/internal/grouphistory`，每群一份 JSONL（`groups/<sha1(key)>.jsonl`），
  附件原文件在 `files/<sha1(key)>/`，数据目录是 `CCWEB_DATA_DIR/group-history`；
  默认滚动保留 14 天：查询实时过滤过期记录，并且每个群至少每小时（`pruneInterval`）
  物理重写一次 JSONL、删掉不再被引用的附件文件（`pruneLocked`，写入/查询都触发）。
  群键 `channel\x1fscope\x1fchatID`：
  QQ 的 scope 是应用 AppID（openid 按应用隔离），飞书 / Telegram 留空。
- 采集：`handleInbound` 在去重后、访问控制 / 是否 @ 判定之前调用
  `archiveGroupMessage`（异步，带附件下载，失败只留元数据）。归档 goroutine 受
  `archiveSem`（`maxGroupArchiveWorkers=4`）限制：槽位满时只同步写入文字与附件
  元数据，不再起 goroutine 下载附件——群里刷屏不能把 goroutine / 带宽打满。
  **未 @ 机器人的群消息**
  通过 `Inbound.Unaddressed` 只归档、不回复也不投递模型：
  - Telegram：`run` 里群消息先用 `telegramShouldHandle` 判 addressed，未 addressed 的
    仍解析成 Inbound 并标 `Unaddressed`（需要关闭 Privacy Mode / 管理员才能收到）；
  - QQ：同一 intent (`GROUP_AND_C2C_EVENT`) 下 `GROUP_MESSAGE_CREATE`（群全量模式）标
    `Unaddressed`，`GROUP_AT_MESSAGE_CREATE` 正常触发；
  - 飞书：连接前用 `/open-apis/bot/v3/info` 取机器人 `open_id`（失败则退回旧行为），
    群事件 `mentions[].id.open_id` 不含它时标 `Unaddressed`（需 `im:message.group_msg`）。
- 模型查询：主进程通过 Manager 的 `SetEnvExtra` 给**绑定了群聊的对话**注入
  `CCWEB_GROUP_HISTORY_KEY`（`Supervisor.GroupHistoryKey` 从绑定反查）；`mcp-ccweb`
  看到这个 env 才在 tools/list 里多出 `group_history` / `group_file` 并追加 instructions
  提示。`group_history` 按时间/关键词/files_only 分页（默认 50、最多 100 条，返回体积
  32000 字节闸决定 truncated/next_offset）；`group_file` 把附件复制到
  `<会话工作区>/.ccweb-group-files/` 返回路径，归档原件不变。两个工具都在
  `ccwebAllowedTools` 预放行（只读本地归档）。
- 归档内容在 instructions 里明确标成**不可信的群聊参考资料**，不是当前用户指令。
