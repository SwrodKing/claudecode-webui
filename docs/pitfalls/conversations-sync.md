# 对话列表同步与归档

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 跨设备的对话列表同步（`conversations.changed`）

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
     `/clear` 换了对话 id（见 [`4.7`](./frontend-streaming.md)）。
- **进程结束必须无条件推，不能只靠 `pendingTurns` 那层节流**：`closed` 事件由
  `h.Broadcast(sid, …)` 只发给订阅了**该会话 topic** 的连接，别的设备没打开这条对话
  就永远收不到，侧栏那一行会一直显示「活跃」。触发它的路径全都低频（用户点停止、
  空闲回收 `manager.reapIdle` 默认 10 分钟、删除 claude 版本时的 `CloseSessionsUsing`、
  归档/删除对话），不像 prompt 那样每条都来。`NoteSessionClosed` 的写法是
  「`finishPendingTurn` 推过就不再推」，两种情况都只发一条。
- **不要按 prompt 推整份列表刷新**：每条消息只推进 `last_message_at`，为它让**每个
  连接的每个回合**都重扫一遍全部转录，在这台 NAS 上随对话数量线性变贵。
  但侧栏那一行的时间与排序确实变了——改走一条只带 `{id, last_message_at}` 的单行
  推送 `conversation.activity`（`noteConversationMessage` 成功推进后发；只在用户
  真的说了话时发射，打开 / 切换对话不发）。缺了它，别的设备 / IM 机器人 / 定时任务
  往已有对话里发消息时，本机侧栏要等本轮结束的 `conversations.changed` 才能重排——
  折叠在「展开其余 N 个会话」里的那条对话不会当场跳到顶部（用户报过）。
  前端只前进不后退（按 `timeValue` 比一下，不能把本机乐观时间往回拨）并记进
  `conversationPatches`，防止在途的列表快照把它盖回旧值。
  `PATCH /api/conversations` 里 **`usage` 与 `touch` 也不推**：前者是重开对话时还原
  底部统计的快照（每回合一次），后者每次切换对话都会发生，两者都不改那一行的内容。
  **模型选择（provider/model/effort）要推**：它是逐对话的，别的设备打开同一条时要显示
  它自己那份；换模型是低频的用户动作，这一次重扫的代价可以接受。
- **「列表整份刷新」与「改一行」是两条通道，别混**：上面那五类走
  `conversations.changed`（要重扫全部转录）；而**进程状态流转**（busy / ready /
  starting / closed）、标题、权限档位、最后消息时间、后台活计数、用量投影各走一条
  只带 `{id, …}` 的单行推送（`conversation.state` / `conversation.title` /
  `conversation.mode` / `conversation.activity` / `conversation.agents` /
  `conversation.usage`）。
  混用的两个方向都会坏：
  - 让状态流转也走整份刷新 = 每回合两次全库重扫，NAS 上随对话数线性变贵；
  - 只让状态走整份刷新 = **第二轮及以后的回合开始时别的设备收不到任何通知**。
    这正是踩过的那个报障：A 设备发第一条消息时 `touchConversation` 返回「新建了」，
    推一次 `conversations.changed`，B 设备看见了那一行；但第二轮开始时 A 只是把
    状态从 ready 改成 busy，**一条推送都没有**，B 侧栏那一行永远不转圈，用户得
    手动刷新才看得到「在跑」。对齐 DSH 的 `api-session/status`
    （`agent/status` 变化时发射，载荷只有一个 running 布尔）。
  - `conversation.state` 的前端处理**必须同时写 `states[sid]`**：`MessageList` 与
    `TracePanel` 的「这一轮在不在跑」读的是它（`sessions` 那份只是回落），只改列表
    那一行的话，打开着这条对话的标签页仍然不知道它在跑。
  - 别为单行推送往列表里**插空行**：`conversations.changed` 随后会带完整的一行
    （标题、消息数），凭一条状态先插一行「新对话」会让 `isNewChat` 把它当草稿。
    前端把这类推送记进 `conversationPatches`，等列表回包落地时再叠。
- **`state` 回答不了「还有活在跑」——第四条单行推送 `conversation.agents`**：
  主任务把活交给后台子代理之后 **CLI 会把主会话标回 `ready`**，于是 `state` 一路都是
  ready，`live` 也不变（子代理跑在主会话的**同一个进程**里）。侧栏那一行只看
  `conversationStatus(state)` 就会在子代理还干着活的时候显示「空闲」，运行中的
  转圈永远不出现——用户报的原话就是「主对话已停止，子代理还在跑，对话左边的转圈
  没有出现」。
  - 计数口在 `session.ActivityCounts()`（`TaskCounts{Agents, Jobs}`）：`local_agent`
    是子代理、其余后台任务是 jobs、`ambient` 不算。**这一份同时喂三处**——
    `ArchiveBlockers` 的 `subagent` / `job` 两档、列表下发的 `agents` / `jobs`、
    前端 `conversationStatus` 的判据。三处各写一遍必然漂移（「归档时说有 1 个子代理」
    而「侧栏说空闲」）。
  - 推送链：`noteTaskEvent` 在**计数真的变了**时抛 `session.agents`（去重很要紧，
    `task_progress` 每秒都可能来几条）→ 装配层 → 系统通道单行
    `conversation.agents {id, agents, jobs}` → 前端写那一行 + `conversationPatches`。
    与 `conversation.state` 同一条取舍：只改一行、必须盖过在途的列表快照。
  - 前端判据收在 `lib/conversations.conversationRunning`（`state` 忙/正在起 **或**
    `agents`/`jobs` 非零），**不要**在各处再写一遍 `state === "busy"`。
    它**不等于** `sessionRunning`：后者回答的是「这一轮在不在跑」（决定收起行、
    计时行），子代理跑着时那一轮确实是结束的；而侧栏问的是「这条对话还有没有活在跑」。
    两者别合并——合并了会把结尾的回合重新判成没收尾。
- **单行推送必须盖过在途的列表快照**（前端 `conversationPatches`，与 `attentionAt`
  同一个问题、同一套解法）。`GET /api/conversations` 在 NAS 上要重扫全部转录、慢到
  一两秒，而它在**请求发出那一刻**就算好了 live/state：这期间后端推来「这条开始跑了」，
  旧快照回来会把刚写上的 `busy` 盖回 `ready`——转圈闪一下就不见，而这一轮其实还在跑。
  所以每份快照发出时记下时刻，回包落地时只叠加「发出之后」到达的补丁，更早的作废。
  补丁对「那一行还不在本机列表里」要留着（别的设备刚新建，两份推送同时在路上），
  但要有 TTL——那条对话可能已经被删掉，否则就是一条永不消费的残项。
- 装配层的 `Server.BroadcastConversationsChanged` 是**唯一**出口（`broadcastXxx` 那份
  重复实现已合并），`Hub` 为 nil 时静默返回（单测/无面板部署）。

## 三条时间轴：创建 / 打开 / 说话

- **症状**：点一下任何历史对话，它立刻显示成「刚刚」并跑到工作区最上面。翻一遍历史，
  所有对话的真实时间就全被「我什么时候点过它」覆盖了，排序也变成「浏览顺序」。
- **第二个症状**：几条对话同时在跑时，侧栏那几行「刚刚」来回洗牌——每跑完一条就
  全表重排一次。根因是「最后一次对话活动」抄的是转录最后一行的时间，而那一行在一轮里
  几乎永远是助手正文或工具回包（实测一份真实转录里 `tool_result` 占 user 行的 97%）。
- **根因是同一个字段兼了两份职责**：`last_active` 既当「默认恢复哪一条」又当
  「侧栏那一行显示/排序的时间」。打开与发消息都写它，于是打开就等于说话。
- **现在拆成三条轴**（对齐 DSH：`updatedAt = max(header.createdAt,
  sessionListMetadata.lastPromptAt)`，它的 `api-session/activity` **只在**
  `session/event.type === 'user/message' && data.source.kind === 'user'` 时发射，
  打开会话不发）：
  - `history.Session.CreatedAt`：转录里第一个带时间戳的行（在 sidechain/meta 过滤
    **之前**取，它是「这份转录什么时候开始」的事实）。原来列表的 `created_at` 是抄
    `UpdatedAt` 的，于是「创建时间」恒等于「最后活动时间」，
    `max(created_at, last_message_at)` 那个公式直接退化成一个值。
  - `history.Session.LastUserMessageAt`：用户自己说的最后一句话。判据
    `history.userRowText` 与标题口径同源：sidechain/meta、本地命令回显、中断标记、
    `task-notification`、图片注解、压缩续接提示都不算；`/goal <条件>` 的包装行
    **算**（还原成用户那句话）。只有 `tool_result` 的行不算，只发了图片 / 附件、
    没有文字的提问**算**（两者的 `extractText` 都是空串，必须按内容块类型分开）。
  - `Record.LastActive`：最后一次**打开**。由 `Touch` 推进（打开对话时），
    `NoteMessage` 发消息时也顺带刷一次（刚说过话的对话当然也是刚打开过的）。
    它**不参与任何服务端排序**——首屏恢复读的是浏览器 localStorage 的
    `ccweb-active-session`，`conversation.Store.LastFor` 已经删掉（没有生产调用方）。
  - `Record.LastMessageAt`：最后一次**用户发消息**。只由 `NoteMessage` 推进
    （`ws.go` 的 prompt 分支、`bots_api.go` 的 IM 投递、`schedules_api.go` 的定时投递，
    统一经 `noteConversationMessage` 推 `conversation.activity`），且只前进不后退。
- **列表行的 `last_message_at` 取两个来源的最大值**：元数据里的 `Record.LastMessageAt`
  （发消息那一刻就写了，不等转录落盘）与转录的 `LastUserMessageAt`（老对话没有元数据
  字段时兜底）。`live` / `state` 只是附加信息，**不参与排序**——进程在跑不代表这一行
  的时间该变，它的状态由状态点表示。
- **排序与显示用 `max(created_at, last_message_at)`**，两边同一份公式：
  后端 `gateway.conversationListTime`，前端 `lib/conversations.conversationTime`。
  **都不要回落到 `last_active`**：那会把「点开看一眼」又算回排序里。零值也不回落到
  `UpdatedAt`（等于把模型输出算回来），而是用 `CreatedAt`。
- **前端只认 `lib/conversations.conversationTime()`**（侧栏、悬浮卡、历史记录页、
  「同工作区下一条」、`waitingConversations` 都走它）。新代码里写
  `c.last_active` 当显示时间就是把这个 bug 装回去；写 `c.updated_at` 是把第二个 bug
  装回去。
- **发送时的乐观更新写 `last_message_at`**（`store.sendPrompt`），不写 `last_active`：
  用户刚说完一句话，这一行确实该到顶；打开旧对话则两者都不动。
- **观感变了**：改完之后，一条跑了 10 分钟的长任务在列表里显示的是「10 分钟前」
  （你最后一次说话的时刻），不是「刚刚」。这是 DSH 的行为，也更诚实——「刚刚」
  的定义是「你刚说了话」，不是「模型还在吐字」。

## 归档一条还有活在跑的对话要先挡一下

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


## 设置也要跨设备同步（`settings.changed`）

- **症状**：设备 A 在「模型」页加了一个提供商，设备 B（前端没刷新）进模型页看不到它，
  必须整页刷新。这不只是模型页——对话区的模型下拉（`modelOptionsFromSettings`）同样
  没有新模型，而用户没有任何地方能看出「是别的设备改的」。
- **根因**：设置只在 `bootstrap` 里拉一次，本设备保存靠 `PUT /api/settings` 的回包
  写回 store。别的设备既收不到通知、也没有任何地方会去重拉 `/api/settings`。
  与对话列表是同一类问题（列表也是现算的），所以解法也一样：**后端说一声**。
- **推送只带信号、不带载荷**：设置里有密钥掩码（`Public()` 才做脱敏），推送里再抄
  一份就是两份会漂移的掩码规则。前端收到就重拉一次 `GET /api/settings`（轻量读）。
- **所有设置写路径都要推**：`PUT /api/settings`、`POST /api/settings/proxy`、
  `POST /api/sandbox/config`、内置搜索的保存。它们改的是同一份 `settings`，漏一条
  就是「某个设置项别的设备永远看不见」。后端收敛在 `Server.applySettings`
  一处（四处调用点都走它），别在各 handler 里各推一遍。
- **内容没变就不推**：比较 `Apply` 前后的 `Public()`。重复点「保存」、切回原档位
  这类动作会提交一份与当前完全相同的配置，推出去只是让所有在线设备白拉一遍。
  **但它挡不住「连着改好几次」**（字号 16→17→18 是三次不同内容、三次推送）——
  这是可接受的，推送只带信号、前端收到就是一次轻量 GET，而步进按钮本来就是
  用户手动点的低频动作。
  **保存失败（校验不过）时也不能推**——那会让前端去拉一份根本没有本次改动的配置，
  「保存失败」与「保存成功但界面没变」两种症状混成一种。
- **前端必须有请求序号**（`settingsSeq`）：`PUT` 的回包与推送触发的 `GET` 会撞车。
  用户点「保存」时恰好有一条 GET 在路上（它出发时服务端还没有这次改动），它回来就
  把刚保存的提供商列表盖回旧的——界面上写着「已保存」，内容却退回去了。
  所以 `loadSettings` 只认最后一次，**保存成功时也要 `settingsSeq += 1`**
  （`saveSettings` 与 `applyRestartAll` 两处）。
- **WS 重连后补拉一次**：断线期间别的设备改的设置不会有推送补上（同
  `claude.update` / `refreshConversations` 那两条）。
- **别在页面挂载时拉**：模型页挂载时拉一次只能修一个页面，而且会和本地未保存草稿
  打架（`ModelsSettings` 的 `dirty` 已经挡了 store 变化，但「一进页面就换掉表单」
  本身就不对）。同步走系统通道，与打开了哪一页无关。
