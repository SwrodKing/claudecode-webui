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
- **QQ 的 intents 位在后台没地方配，所以只能自己降级**。平台规定「请求了未授予的
  `intents` 会让 websocket 报错并直接关闭连接」，但 QQ 群/单聊机器人的管理端
  （我的机器人 → 高级设置 / 开发设置）里**没有 intents 配置项**：按官方 FAQ，消息按钮
  已对所有机器人开放，`INTERACTION` 对这类机器人是默认授予的（社区项目直接带
  `1<<26` 用）。所以「连不上」时不要指路让用户去后台勾什么——**适配器自己降级**：
  带按钮位连一次，失败就去掉该位重连，并把原因写进 `LastError` 让 BOT 页显示。
  回归：`TestQQDegradedIntentsDropInteraction`。
  **这条教训比代码本身重要**：先确认那个开关在界面上真的存在，再写「去打开它」。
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
