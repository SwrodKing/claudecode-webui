# IM 机器人（BOT 页）

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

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

## BOT 页的展示

- **「已接入的聊天」每一行要标平台**（钉钉 / QQ）。机器人可以重名，聊天 id 又都读不出来历，
  只写机器人名时根本分不清这条是 QQ 单聊还是钉钉单聊——用户报「分不清哪条是哪个平台」。
- **聊天 id 默认打码，旁边配一个小眼睛看明文**（`ChatID` 组件 + `lib/chatIds`）。
  打码挡的是「截图/旁人瞄一眼」，不是权限边界——整串本来就在这个响应里（后端回给前端
  就是为了排障），用户要拿它去平台后台核对是哪个群。所以别把它做成「拿不到」，
  也别把默认改回明文（那等于每张截图都带走一份能定位真实群的凭据）。

- **默认推理等级要能设**。`effort` 的选项来自「这条机器人实际会用哪个模型」的声明：
  显式选了模型用它，没选就是全局选中的那个（与投递时一致）。以前只在显式选过模型时
  才渲染这一行，于是「跟随设置里的默认模型」时整行消失，用户根本找不到在哪设默认档位。
  空值的标签也要跟着模型选择变：模型跟随时写「跟随设置里的默认（当前档）」，
  自己选模型时才是「默认」。
