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

## 两条时间轴：打开 ≠ 说话（`last_active` / `last_message_at`）

- **症状**：点一下任何历史对话，它立刻显示成「刚刚」并跑到工作区最上面。翻一遍历史，
  所有对话的真实时间就全被「我什么时候点过它」覆盖了，排序也变成「浏览顺序」。
- **根因是同一个字段兼了两份职责**：`last_active` 既当「默认恢复哪一条」又当
  「侧栏那一行显示/排序的时间」。打开与发消息都写它，于是打开就等于说话。
- **现在拆成两条轴**（对齐 DSH 的 `updatedAt = max(createdAt, lastPromptAt)`，
  它的 `api-session/activity` **只在** `session/event.type === 'user/message' &&
  data.source.kind === 'user'` 时发射，打开会话不发）：
  - `Record.LastActive`：最后一次**打开**。只由 `Touch` 推进，只用于 `LastFor`
    （默认恢复哪一条）；**不是**列表显示/排序的依据。
  - `Record.LastMessageAt`：最后一次**对话活动**。只由 `NoteMessage` 推进
    （`ws.go` 的 prompt 分支、`schedules_api.go` 的定时投递），且只前进不后退。
    列表行的时间与排序全部用它。
- **列表行的 `last_message_at` 取三个来源的最大值**：元数据里的 `LastMessageAt`
  （发消息那一刻就写了，不等转录落盘）、转录的 `UpdatedAt`（老对话没有元数据字段
  时兜底）、创建时间。**都没有就是空**——新建的空对话还没说过话，前端回落到
  `last_active`（用户要的「新对话用进程时间兜底」），后端在列表里也会回落成
  `LastActive`，不会退到 1970 年、也不会因此排到最末。
- **前端只认 `lib/conversations.conversationTime()`**（侧栏、悬浮卡、历史记录页、
  「同工作区下一条」、`waitingConversations` 都走它）。新代码里写
  `c.last_active` 当显示时间就是把这个 bug 装回去。
- **发送时的乐观更新写 `last_message_at`**（`store.sendPrompt`），不写 `last_active`：
  用户刚说完一句话，这一行确实该到顶；打开旧对话则两者都不动。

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

