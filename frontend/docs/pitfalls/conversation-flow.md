# 对话流：回放 / 队列 / 草稿 / @引用

> 从 frontend/AGENTS.md「不可破坏的约定」拆出（规则 2、16、17、18、19、24、28、29、30、34）。每一条都已在代码里修好——**别改回去**。

2. **`lib/normalize` 的「替换而非追加」不能退化**。流式增量与完整消息是两套数据，
   追加会导致每句话重复显示。

16. **对话 id 是稳定 UUID**：新建由后端生成并同时用于 `--session-id`；打开旧对话
    **要起进程时**必须 `POST /api/session {resume:id}`（走 `store.startSession`），
    不能用 ensure/create 顶替。localStorage 的 `ccweb-active-session` 存的就是这个 id。
    **打开 ≠ 起进程**：`openConversation` 只回放历史，`POST /api/session` 只在发消息时发
    （见下面规则 17 的那一段）。

17. **打开对话先回放 transcript**（历史是磁盘上的 jsonl，与子进程无关）：
    `openConversation` 读 `/api/history/transcript` 并用
    `applyCLI(items,line,timestamp)` 折叠。
    **「要不要回放」只认 `hydrated`（本次页面生命周期里这个 id 回放过没有），不要看
    `items[id]` 是否为空，也不要用对话元数据（`messages` / `title`）预判**：
    - 另一台设备上正在跑的对话，本机列表可能还是旧的（`messages: 0`、`title: ""`）；
      用户点开它时 WS 的几条实时帧又能让 `items` 立刻非空。两种短路都会把**整段更早
      的历史**跳过去——界面上只剩进入之后的内容，标题也退回「新对话」（标题是从
      `items` 的首条用户消息推出来的），只有刷新整页才恢复（store 重建 → 重新回放）。
    - 合并用 `mergeReplayed(next, items[id])`（转录为主、本地更晚的条目接在后面），
      所以「重复回放会叠成两份」的前提已经不存在了；真没有转录时后端回 404，
      一次请求的代价远小于丢一段对话。
    `openConversation` 的第三个参数 `onHistory` 在历史铺好（含「本地已有 items」
    与「没有转录」两种立即返回）时触发一次——历史记录页靠它先收起自己。
    **首次连上「正在跑」的会话要重读一次转录**（`refreshHistoryAfterAttach`）：
    回放读的是 t0 的磁盘快照，`connect` 是握手之后（t1）才建立的，t0..t1 之间 CLI
    产生的内容既不在快照里、也没有水位可补（第一次连上只对齐序号）。表现就是
    「少了几条思考 / 工具」。只在 `info.state === "busy"`（或快照带 `busy`）且本次
    确实回放过（`hydrated`）时做：空闲会话的转录早就写完了，重读是浪费。
    重读窗口期间到达的实时事件先压进 `pendingLive`，读完后只放行 `seq > floor`
    的那些——`seq <= floor` 的内容已经在刚读到的转录里，再应用一遍就是重复。
    **顺序是「先冲缓冲、再合并转录」**（`settleBuffered` → `mergeReplayed`）：压着的
    那段时间正好是两边的交汇点，`mergeReplayed` 在交界处按内容去重（工具卡片比
    `tool_use_id`，助手正文/思考比「逐字相同 + 时间接近」，**用户气泡比
    「提示词前缀相同 + 时间接近」**）。反过来先合并再把缓冲冲进
    store 就没有交汇点了，`applyCLI` 只按内容块重建、不跟已有历史比——同一条回答会
    显示两遍（有回归用例）。`settle` 在这里必须是 **false**：会话还在跑，此刻的流式
    气泡是正在进行的那条消息，收掉它会让正文在完整版本顶上来之前先闪一下空白。
    **交界去重必须包含 `user`**（2026-12 修正，用户报「发消息显示两遍、刷新后正常」，
    转录里只有一条）。曾经那里对 user 一律返回 false，理由是「本机乐观气泡由
    `applyCLI` 的 `echoAlreadyShown` 管」——**那个前提在转录重读路径上不成立**：
    回放时 `opts.replay` 有意关掉了那套回显去重（否则用户真的重复发送的同一句话会
    被吞），于是这条路上 user 两边都没人挡。触发序列：乐观气泡（或 `prompt.echo`
    广播）先落地、`ts` = 到达时刻 → 紧接着一次转录重读（首次连上的
    `refreshHistoryAfterAttach`，或换 epoch 的 `replayTranscript`）抓到的快照**末尾
    正好是那条 user 行**、后面还没有任何输出 → 交界判据「本地 ts 晚于转录最后一条」
    把气泡当成新条目接上去，转录里那条原样留着。毫秒级窗口，所以是「有时候」；
    **客户端与宿主机时钟偏差会把它放大**（气泡用浏览器时钟、转录行用宿主机时钟）。
    **只比提示词部分，不比附件行**（`promptPart`）：同一条带附件的消息两边拼出来的
    附件文案本来就不同——本机是真文件名（`附件：a.pdf`），转录里 document block 不带
    文件名、只能拼出计数（`附件：1 个图片/PDF`）。所以别照抄 `samePromptEcho` 的
    方向性前缀比对，那两条谁也不命中、等于没修。图片消息两边正文都是空串，靠
    「都有图」认；**纯附件且正文为空的不猜**（没有任何正文可确认身份），宁可留两条
    也不静默吞掉一条。5 秒窗挡住「隔了一会儿又说了一遍同样的话」。
    回归：`normalize.test.ts` 的 mergeReplayed 那组（无修复时三条会失败）。
    **`touch` 之后不要无条件重拉列表**：打开一条有内容的对话会
    `PATCH /api/conversations {touch}`，后端只改 `last_active`（「默认恢复哪一条」用），
    而那份时间**前端不显示、也不参与排序**（侧栏走 `conversationTime()`）。只有
    `superseded_by` 非空（`/clear` 的墓碑）时才需要刷新——`Touch` 会清掉那个标记、
    让这条历史回到侧栏。无条件刷新等于每次打开对话多打一次 `/api/conversations`，
    后端要扫一遍转录目录并逐份 stat；冷启动时它紧跟在首屏那次列表请求后面，是白付的。
    回归用例：`openConversation.test.ts` 的「touch 之后不再整份重拉列表」/
    「墓碑被 touch 清掉后重拉列表」。
    **打开对话只回放历史，不起进程**：`openConversation` 只拉
    `/api/history/transcript` + 切工作区，**不再 `POST /api/session`**。理由：打开是
    「看」不是「跑」——以前每点开一条历史对话就 spawn 一个约 176MB 的常驻进程（切十次
    对话就是十个，全占着常驻槽位），而用户可能只想翻一眼三个月前那段对话。
    进程只在**发消息**时起（`sendPrompt` → `store.startSession`，幂等：已经在跑就直接
    接上 WS）与侧栏菜单里显式的「启动进程」/「重启进程」（两条都落回 `startSession` /
    `restartSession`，不另写一套起进程逻辑）。
    例外是**进程已经在跑**（`sessions` 里有它，别的设备刚起过 / 本机没关过）：那时
    `openConversation` 接上 WS，界面才看得到这一轮的实时流。
    **布局不能因为「历史还在回放」就居中**：`settling`（`replayingHistory[sid]`）期间
    必须用**贴底**外壳。居中外壳把输入框摆在页面正中，回放一结束就切到贴底——用户
    打开一条旧对话时，输入框先出现在最上面、再「啪」地掉到最下面（用户截图报过）。
    回放通常只有几十到一两百毫秒，那一跳比「先闪一下新对话页」刺眼得多。
    **但贴底不等于一片空白**：`settling` 期间消息区要挂 `HistoryLoading`
    （`components/chat/HistoryLoading.tsx`），**延迟 200 ms 才出现**。那条路径拉的是
    整份 jsonl（实测一条真实对话 6.1 MB，最大的 17 MB），本机读盘 270 ms、端口通道
    没有前置 nginx 压缩还要多等一倍以上；以前这段时间界面上**一个字都没有**，
    读起来就是「点了一下，什么都没发生」。延迟是为了不闪：快过 200 ms 的回放不该
    出现一行字再消失。**不要换成骨架气泡**——历史里每条消息高度差异极大（一行文字
    vs 几百行 diff），假骨架承诺了一个不会出现的布局，回放结束时整屏跳一次。
    回归：`HistoryLoading.test.tsx` + `ChatPane.test.tsx` 的两条 settling 用例。
    `centered` 只认 `newChat`。
    **没有顶部连接横幅**（删掉了红条 + 「重连」按钮，`CONN_BAR_DELAY` 一并删除）：
    `closed` 是「这条对话的进程没在跑」，那是**正常状态**（用户只是打开看历史），不是
    错误；要跑就发一条消息。连不上也**不在这里重起进程**——`connect` 的 `onStatus`
    只对 `open` 做事（核对会话列表），不会 `--resume`，否则等于「看一眼旧对话就在后台
    spawn 一个」。
    **`sendBlocked` 只认「目录未授权」**，不认连接状态：`conns[sid]` 缺席是常态
    （进程还没起 / 起于发消息那一刻），按它禁用输入框等于「永远发不出第一条消息」。
    **两条通道的重连都不设次数上限**（`SESSION_RETRY` / `SYSTEM_RETRY`，退避线性
    增长并顶在 10 秒）。会话通道曾经是「3 次 / 不到 4 秒，用尽就进 `failed` 停住」，
    理由是「真连不上多等也没用，把结论交给用户」——而那条前提（`failed` 出红条 +
    重试按钮）后来随横幅一起被删掉了。剩下的只有「永远不再重试」：手机锁屏 / 切网
    回来之后界面卡在上一轮，**没有任何东西会再试一次**，用户只能刷新整页（这就是
    「计时器走了十几分钟」那一条报障）。
    **`retryNow` 要探活，不能只看 `readyState`**：锁屏回来最常见的是**半开连接**
    （`OPEN` 但一个字节都不过，也不会触发 `onclose`）。旧写法 `if (readyState === OPEN)
    return` 把「回到前台」这一下直接吞掉了，要等 20 秒后的下一轮心跳才判死。
    现在 `retryNow` 对 OPEN 的 socket 调一次 `checkAlive()`（超过 55 秒没字节就主动
    close，并把 `attempts` 清零——那是「连接刚坏」，不是「连不上第 N 次」，不该背上
    已经涨到 10 秒的退避）。
    **但正确性不能靠 WS**：界面要显示的状态由 `reconcileLive` 用 HTTP 核对，见下一条。
    **「本机以为在跑，后端那边其实没了」必须由 HTTP 收口**（`store.reconcileLive` +
    `lib/liveReconcile.reconcileLiveStates`）：三个触发点——WS 重连 `open`、
    **页面重新可见 / 网络恢复**（`bindLiveReconcile`，在 `bootstrap` 里挂一次）、
    `conversations.changed` 推送。判据只有一条：`/api/sessions`（后端从 manager 现算，
    已退出的不列）。本地 `states[sid]` 还写着 `busy` / `starting` 而那份列表里没有它
    → 收成 `closed`，同一次同步段里**连收四件事**：状态、悬着的流式气泡
    （`settleStreaming`）、挂起的审批、那条永远握不上手的 WS。
    两处豁免不能省：**WS 已 open 的**（快照就是后端此刻的状态）与**正在起 / 正在重开
    的**（`POST /api/session` 还没把进程登记进 manager）——否则「刚发出去一条消息就被
    判成进程没了」。
    **不要拿本地状态去覆盖后端**：反向不成立。`states` 说 `ready`、后端说 `busy` 时，
    以 WS 的实时帧为准（这里只收「本地 running、后端不认」那一侧）。
    **当前打开的那条在别处被归档 / 删除**：`refreshConversations` 里判（
    `activeConversationFate`），收在 `store.handleActiveFate`——回草稿页（归档）或落到
    同工作区最近一条（删除），并**说一句话**（`ARCHIVED_ELSEWHERE_*` /
    `DELETED_ELSEWHERE_*`）。判据必须是「**服务端回包曾经列出过它** → 这次没有 /
    变成归档」这种转移（`serverConversations` 只记服务端回包，不用本地列表）：
    首屏时列表还是空的、刚新建的那条是本地 `upsertConversation` 插进去的，按「不在
    本地列表里」判会把它们全当成刚被删掉。**基准只由侧栏视图（不带
    `include_superseded`）的回包维护**：历史记录页那份会带回被 `/clear` 取代的墓碑，
    而侧栏那份永远不含墓碑——污染基准之后，用户从历史页点开一条墓碑、切回侧栏就会被
    判成「刚被别处删除」，从一份还在磁盘上的历史里被踢走。
    本机自己的删 / 归档走同一个列表刷新，
    所以那两个入口会在请求期间把 id 记进 `selfMutating`——不挡的话用户自己删掉一条
    对话会收到一句「在别处被删除」，落点还会被挑两次。
    **「目录未授权」的结论在发送时才出现**：`openConversation` 不发 `/api/session`，
    所以翻历史时不会知道目录没授权。它落在 `store.blocked[sid]`（`{cwd, text}`），
    由 `startSession` 的 403 写入：
    - **判据来自后端那句 403**（`lib/conversations.UNAUTHORIZED_CWD_MARKER` 认
      「目录未授权」），**不要自己看 `workspaceFor(conv.cwd) === ""` 推**：没有工作区
      列表的部署（老配置 / 单测装配）里后端是放行的，前端自己推会把那种部署下每一条
      对话都判成未授权。历史照旧回放（与「会话起不来 ≠ 历史读不到」同一条）。
    - 对话区出**黄条 + 「添加为工作区」**（`ChatPane` 的 blocked 分支），输入框提示
      直接用 `blocked.text`（`Composer` 的 `connHint`），发送按钮禁用。
      **不自动登记工作区**：这是用户自己删掉或从没授权过的目录，
      点开一条旧对话就把它加回白名单等于绕过他的意图，按钮才是最清楚的问法。
    - 按钮走 `store.authorizeWorkspace`（探测可写 → 写不进去才请飞牛授权 → 登记），
      历史记录页那条「未授权目录自动添加授权」用的是**同一份**；两个入口各写一套的话，
      「什么时候会弹飞牛授权页」迟早两边不一致。成功后 `openConversation` 撤掉
      `blocked`（进程仍然等用户发消息时才起）。
    **只有「当前那条 socket」的 onclose 才驱动重连**：重连之前那条迟到的 onclose 会在
    新连接已经 open 之后到达，那时再生一轮的话，`openSocket` 会把活着的 socket 覆盖掉
    （泄漏一条连接、心跳也跟着停）。
    **「这一轮在不在跑」要看两个来源，`states[sid]` 缺席不等于空闲**
    （`lib/conversations.sessionRunning(state, sessionState)`，唯一入口）：
    `states` 是会话通道（`session.snapshot` / `session.state`）给的**实时刻**值，
    `sessions` 是 `/api/sessions` 的列表快照（首屏就拿到了）。进入一条**别的设备正在跑**
    的对话时，转录先回放完、界面已经在画，而快照要等 WS 握手才到——那段空档里只读
    `states` 就判成「会话空闲」，而回放出来的转录**没有 result 行**，
    `lib/process.turnSpans` 的尾轮只剩「会话在不在跑」这一个判据，于是尾轮被当成已结束：
    收起行闪一下「已完成」、轮末「已编辑 N 个文件」卡闪一下，等快照到达再整个推翻
    （用户截图报过「进入进行中的对话时有一瞬间显示已完成并渲染了轮末编辑卡片」）。
    **但要问清是哪个问题**——两个问法差一个 `starting`，混用必出错：
    - 「**那一轮算不算已结束**」（`MessageList` 的收起行 / 改动卡 / 过程组头、
      `TracePanel` 的轨迹）：`starting` 也要算「在跑」。进程正在起、这一轮还没开跑，
      先把它判成已结束就是这次要修的那个闪。
    - 「**有没有东西可以中断**」（`App` 的中断快捷键）：只认 `busy`。`starting` 时手里
      没有任何可丢的东西（与后端 `ArchiveBlockers` 同一档）。
    `ChatPane` 的 `busy` 是第三种（输入框禁用与否），它要的也是「不能发」，同样只认
    `busy`。曾经 `ChatPane` / `App` 读 `states` 有 `sessions` 回落、`MessageList` /
    `TracePanel` 漏了，于是症状只在消息区可见。
    回归：`MessageList.test.tsx` 的「进入进行中的对话（states 还没同步）」、
    `conversations.test.ts` 的 `sessionRunning` 三条。

18. **列表标题**走 `conversationTitle(自定义标题, items, locale)`：自定义 > 首条用户消息 >
    “新对话”。不要用目录名当空对话标题。
    **但标题的权威来源在列表接口里，不在本机的 `items`**：`/api/conversations` 的 `title`
    由后端 `history.List` 现算（转录里的 CLI 标题行 > 首条 user 消息 > 文件名），所以
    另一台设备即使从没打开过这条对话，侧栏也能显示标题。前端只在 `c.title` 为空时才
    看 `items`。
    后端在**首条消息落盘**时就会广播一次 `conversations.changed`（`watchFirstTranscript`
    的探针），不等回合结束——长任务跑几分钟，那期间别的设备不能一直停在「新对话」；
    回合结束那次（`pendingTurn`）只是兜底。

19. **归档/删除后**要刷新对话列表；删除是不可撤销的（后端会结束进程并删掉磁盘上的转录），
    确认框必须写清这一点。归档相反：它不动转录。
    **历史记录页支持多选删除，但刻意没有「全选」**（`HistoryPage` 的 `selecting`/`selected`）：
    每一条都是磁盘上一份不可恢复的转录，「全选」会把「清理几条」变成一次手滑删掉整个
    工作区的历史。要批量删就一条条勾，页头按钮上写的数字必须等于眼睛看到的勾——
    所以**搜索筛掉的条目要从选择里摘掉**（否则用户会删掉此刻根本看不见的对话）。
    多选态下行内那两颗固定按钮（归档 / 删除）整组隐藏，右键菜单也不弹：删除已经在页头，
    同时可点只会误触。走 `store.deleteConversations(ids)`：**逐条串行**复用
    `deleteConversation`（每条都要等后端 `Manager.Close`，并发没有收益），而且**落点只算一次**
    ——先切到名单外的下一条再逐条删，否则每条都会各自挑一次「下一条」，挑出来的可能也在
    名单里，等于白起一个进程再删掉。有失败就**停在多选态**，不谎报全部删掉。
    历史记录页底部那块「残留转录」（`OrphanTranscripts`）是**升级兜底**，不是常驻功能：
    老版本的删除只写墓碑不删 jsonl，那些残骸没有任何入口能清掉。**一条都没有时整块
    不渲染**；它是历史页里唯一会自己发起请求的块（`/api/conversations/orphans`），
    拉不到就当作没有（不为它弹红条——兜底入口报错比不显示更像故障）。
    **历史记录页要列出「被 `/clear` 取代的旧历史」**（`c.superseded_by` 非空，来自
    `?include_superseded=1`，store 把它们放在 `supersededConversations` 而不是
    `conversations`）：误触 `/clear` 之后旧转录还在磁盘上，这一页是唯一的找回入口。
    行上要把来历写出来（`被 /clear 清空前的历史`，否则同名的两条并列、用户不知道该点哪条），
    并且**不受上面那条「已归档禁止点开」的限制**——「点开」本身就是恢复动作
    （后端 `Touch` 清掉墓碑，它随后自己回到侧栏）。
    当前对话被归档时**回到「新对话」页**（`openNewChatDraft()`——它同时清掉
    `ccweb-active-session` 并写下 `ccweb-new-chat` 标记，见下面那条），**不要**自动打开
    同工作区的下一条：那个「下一条」只是按最近活跃猜的，用户归档完想停下时却被拉进
    另一个对话、又起一个 claude 进程。
    **「新对话页」是草稿态：没有进程、没有 id。** `createSession` 只摆界面（不 spawn），
    进程与 id 都要等首条消息（`materializeNewChat`）。三条理由：① 每按一次「+」就 spawn
    一个约 176MB 的常驻进程、占一格常驻槽位，关标签页后变成没人管的空壳（实测攒下 6 条
    无转录/无标题/无消息时间的记录）；② 起进程就得定下模型/提供商/推理档位/权限档位/
    会话模式五个启动参数，于是这张页上每改一次选择器都要 `restartSession`；③ 一拿到 id，
    权限档位那类 PATCH 就会把空对话写成 `--resume` 不起来的幽灵记录。
    代价：首条消息要等一次 spawn + `initialize`（实测本机 2.1.337 约 420ms，不是「几秒」）。
    **侧栏要有一条虚拟的「新对话」行**（`Sidebar.renderDraftRow`，由 `store.newChatDraft`
    驱动）：草稿态在**后端列表里根本不存在**（没有进程、没有 id），不补这一行的话用户
    点完「+」看到侧栏毫无变化、像没生效。它钉在**当前工作区**那组最前（落地用的就是该
    cwd），不可拖拽、没有管理菜单、不参与「最近更新」排序；搜索时不摆。
    **不要造一条假的 `ConversationInfo` 塞进 `conversations`**：它会流进排序、拖拽、菜单、
    归档/置顶那些都需要真实对话 id 的路径，漏一处就是一次 404。
    **`bootstrap` 只恢复上次打开的那一条，没有「回落到最近一条」**：`activeId === null`
    分不清「用户要新对话」与「什么都没有」，所以它认 `ccweb-new-chat` 标记（且先判它）；
    恢复不出来（记忆里那条已归档 / 已删除 / 从没打开过）就摆草稿态新对话页。
    以前那里是 `savedConv ?? latestConversation(...)`，于是「记忆里的对话不存在了」的表现
    是**悄悄站进另一条旧对话**——用户接着说的话落在别人的上下文里，还把那一条顶到列表最前。
    宁可落空让用户自己点，也不要替用户猜一个对话（`ensureSession` 的「打开该目录最近一条」
    只服务切工作区，不是首屏恢复）。回归：`store/bootstrap.test.ts`。
    `ensureSession` 只服务 `addWorkspace` / `removeWorkspace`，**发首条消息不许用它**：
    以前那条路径就走的是 `ensureSession()`，而它的第一步是「打开该目录最近一条对话」——
    于是刚归档完输入的第一句话被静默投进了工作区里最近的那条旧对话（用户以为在开新对话，
    实际在旧上下文里接着说，那条旧对话还被顶到列表最前）。`ensureSession` 只服务
    「切到一个工作区顺手接上它上次那条」（`addWorkspace` / `removeWorkspace`），
    **不要**把「确保有会话」这种名字的语义当成「新建」。
    删除当前对话仍打开该工作区的下一条（没有就空态）——删除的意图是「继续干活」。
    **已归档的对话禁止点进去**（对齐 DSH：归档 = 从当前视图收起）：侧栏行与历史记录行
    都先看一眼 `c.archived`，命中就 `showToast(「需要先取消归档」)` 并 return，**不要**打开
    对话（历史记录页在「全部 / 仅已归档」下会列出这些行，正是误点的来源）。
    行尾那颗「取消归档」按钮不受影响——它就是用户该走的那条路。
    **归档/取消归档是乐观更新**（`archiveConversation`）：先就地改那一行的 `archived`、
    归档当前对话时立刻 `setActive(null)`，PATCH 在后台发——回包后面那次
    `refreshConversations()` 是全量重建（旧实现要重扫每份转录，NAS 上秒级），等它等于让
    一次勾选卡住一屏。所以列表重建改成 `void`（不挡交互），失败时**只回滚那一行**并报错；
    归档当前对话失败时还要把 `activeId` 放回它（只在没人抢先切走时），否则用户停在一个
    空的「新对话」页上、原来那段对话不见了。删除同理但不需要回滚：它清掉的是整条对话。
    **归档一条还有活在跑的对话要先问一句**（对齐 DSH 的 `archive.confirm`）：
    归档在后端等价于 `Manager.Close`——进程被杀，这一轮连同工具、子代理、后台命令一起
    作废，而且**不会自动继续**。确认框在 **store** 里（`archiveConversation`），不在三个入
    口各写一份：① 本机状态判得出来（`lib/conversations.localArchiveBlockers`：`state ===
    "busy"`、挂起审批条数、`liveTasks`）就当场 `askConfirm`，确认后带 `force` 发——
    不必先发一次注定被拒的请求，`Manager.Close` 要等进程真正退出，那个往返不便宜；
    ② 本机判不出来（那一轮挂在别的设备上、状态还没同步）时照常发，后端回
    **409 + `code: "conversation/active"` + `activity[]`** 兜底，这时先回滚那次乐观更新、
    再把清单问给用户。`ApiError` 带着 `status`/`body` 就是为这条路径加的——只凭
    `message` 分辨不出「要确认」与「真失败」，前者不该报红字。
    判据**不包含 `starting`**：那一轮还没开始，手里没有东西可丢（后端同一档）。
    文案由 `archiveWarning` 从清单生成，**必须写明「被停掉的工作不会自动继续」**——
    用户以为取消归档就能接着跑的话，回来看到的是一轮没有 result 的半截对话。
    空闲对话静默归档（它就是「从当前视图收起」，问一句纯属挡路）。
    **归档还要丢掉这条对话的待发送队列**（`dropArchiveQueue`）：进程都没了，自动发送
    只由「本轮正常结束的 result」触发，那几条再也不会发出去——留着的话取消归档重开时
    会看见一屏从没发出去的旧消息。丢掉时 `showToast` 说一声，不能静默消失。

24. **回合进行中的消息走「待发送」队列，不许直接写 stdin 之外的地方**（`lib/queue.ts` +
    `store.queued`）：插话要带 **`priority: "now"`**（`sendPrompt` 的第 4 个参数）——只写裸
    user 帧的话 CLI 按默认的 next 处理，要等本轮工具收尾，看起来跟排队一样（「插话没生效」
    就是这么来的）。**忙时 Enter / 发送按钮投递哪一档由「繁忙时的发送行为」决定**
    （`lib/busyEnter.resolveBusySubmit`，设置 → 通用里那一行，对齐 DSH 的 composer-enter）：
    Enter 与右下角发送按钮**共用偏好那一档**，`Ctrl/⌘+Enter` 永远用**另一档**。默认
    「排队发送」＝按 Enter 只调 `onQueue`（草稿清空，消息进输入框**上方**的待发送面板）、
    `Ctrl/⌘+Enter` 才是 `onSend`（立刻插话）；切到「插话发送」后两个手势互换。偏好只存本机
    （`ccweb-busy-enter`，`lib/busyEnter.ts`）＋跨标签页同步，不进 `settings.json`。空闲时按
    Enter / 发送按钮就是「立刻发」，只有队列里还压着暂停的消息时才排在队尾（否则新消息会
    插到前面那条之前；`enqueuePrompt` 在主手势入队后马上发队首，顺序不变），`Ctrl/⌘+Enter`
    永远**越过队列**直接发。面板每条**点正文就地展开
    编辑框**（Enter 保存 / Shift+Enter 换行 / Esc 取消，`lib/queue.updatePrompt` 保持位置；正文与
    附件都清空等于删掉，附件可逐个移除）、右侧垃圾桶直接删（编辑态里也有「删除」）、可用右侧箭头立即发。编辑态要调
    `onEditingQueued(qid|null)`：store 会**按住自动发送**（`editingQueuedId`），编辑结束后补发——
    不按住的话这一轮结束时会把改到一半的旧文本发出去。
    **进行中且有草稿（`hasDraft` = 正文或附件非空）时，右下角主按钮必须是「发送」，中断缩成
    旁边的 28px 小圆钮**：手机键盘的回车是换行，只给中断就等于没法插话；草稿清空后再换回单一中断。
    主按钮的 `aria-label` / 悬停说明跟着偏好走（「发送并排队」/「发送并插话」），点它等同于
    按 Enter——两处走同一个 `resolveBusySubmit`，不要各判一套。ChatPane 底栏那行操作提示同理。
    **底栏在手机上只放用量，而且居中放大**：左边那格操作提示（`Enter 发送 · Shift+Enter 换行`
    / 繁忙两档 / `N 条待发送` / `正在启动 Claude…`）整格 `hidden sm:inline` —— 手机上没有
    键盘组合键可打，「回车做什么」在那里也不成立（回车是换行），而这些状态各有别的出口
    （输入框占位文字、待发送栏自己写着条数）。留着只会变成「左边一段够不着的小字、右边
    用量挤在角上」。所以 `Composer` 的底栏容器是 `justify-center … sm:justify-between`、
    字号 `text-[11.5px] … sm:text-[10px]`，用量圆环 `h-4 w-4 … sm:h-3.5 sm:w-3.5`：
    手机上它是这一行的唯一内容，10px 贴在最底下是整屏最小的一处字。
    **不要用「`sm:hidden` 换成另一句」来收**：那样切换的是文案、不是布局，容器仍是
    `justify-between`，用量照样贴在右下角。
    **触屏上提交成功之后要收起软键盘**（`Composer.submit` 清完草稿后 `el.blur()`）：
    消息已经交出去了（直接发或进待发送队列），键盘还占着半屏，挡住的正是刚发出去那条与
    随后的回复；桌面上不能 blur——按 Enter 之后接着打下一句是常态，收掉焦点还得再点一次
    输入框。判据是**指针精度**（`lib/pointer.hasTouchPointer`，`(pointer: fine)` 的反面）
    而不是宽度断点：平板横屏够宽，但仍然是触屏、一样是软键盘。
    **发送失败（草稿保留）与 sendBlocked 时不动焦点**：那是「还没发出去」，收键盘等于
    让人重新点一次才能改。编辑待发送那一条的编辑框不在此列——它按 Enter 是保存，不是发送。
    **切对话也不许把焦点抢回输入框**（另一个方向的同一个坑）：用户是在侧栏点了那一行
    进来的，输入框刚被 blur（桌面）或者压根没转移焦点（iOS 点 `<button>` 不给 button
    焦点）。切对话要按新草稿**重建编辑器**（`ComposerEditor` 的 `revision`），而 Lexical
    在重建那次提交里会给可编辑区补一次 `rootElement.focus()`——判定是
    「`$updateDOMSelection` 里 DOM 选区与目标一致、但根元素没有焦点」，重建恰好同时满足
    （内容位置没变）。手机上就是「点侧栏进对话，软键盘自己弹起来」。
    所以那条 `editor.update(..., { tag: ["history-merge", SKIP_SELECTION_FOCUS_TAG] })`
    里的 `SKIP_SELECTION_FOCUS_TAG` **不能删**：这一档只该换内容，用户没有表达过
    「我要打字」。需要焦点的地方都是显式的（`Mod+Alt+E`、插入引用之后、点输入框），
    走 `ComposerEditorHandle.focus()`，那条路不带这个标签。
    改这一处时两边都要试：切对话不弹键盘 **且** 快捷键仍能聚焦。

    **删除引用（`QuoteRemoveSink` 的回调）也走这条规则，但结论不一样**：它删完**不能**
    带 `SKIP_SELECTION_FOCUS_TAG`——试过，那会让焦点留在原地不动（用户实测「没变化」）。
    它该做的是「删节点 + 在同一 `discrete` update 里给出确定的选区落点」，理由见规则 35
    里删除键那一条。**别按「焦点在不在编辑器里」分支**：用户实测过「点输入框聚焦但不
    打字，照样要两次」，那条判据没有区分度。

    投递时机由 store 决定：**只有「本轮正常结束的 `result`」发队首**（判定在
    `lib/queue.shouldFlushAfter`），被中断/出错时留在队列里；`session.state ready`、切对话、
    重连都**不**触发——那会在用户按 Esc 之后偷偷把消息发出去。队列跟着对话走（`queued[sid]`），
    上限 `MAX_QUEUED`（8 条，附件是 base64 常驻内存），只在内存里、刷新即丢。
    **输入框草稿相反**：正文按对话存 localStorage（见规则 30），重进前端还在。

28. **会话起不来 ≠ 历史读不到**：`openConversation` 在 `POST /api/session` 失败
    （claude 未安装 / 版本被删 / 409 并发冲突）时仍然要 `loadTranscript()` 回放转录，
    然后再报错。少了这一步，界面会显示「开始新的对话」，看起来像整段对话被弄丢。

29. **正文图片走 `![]()` → `/api/fs/raw`，不做「裸路径自动变链接」**：`lib/markdownMedia.ts`
    是唯一解析入口。相对路径按**会话 cwd** 解析（实测：模型在 cwd 等于工作区时写
    `probe/x.png`，cwd 在工作区外时写绝对路径），绝对路径必须先确认落在 cwd 内、再换算成
    相对写法（后端 `fsapi.cleanRel` 明确拒绝绝对路径）。只内联位图：SVG 的 data URI 一律
    拒绝（同源页面里 SVG 能带脚本），http(s) 图片不自动加载（会向第三方暴露「这条消息被
    看了」），降级成链接；加载失败退回字面语法，宁可显示原文也不要破图。
    **回答正文里的图片默认折叠**（`AssistantBubble` 给 `Markdown` 传 `collapsibleImages`）：
    折叠态只画占位按钮、**不挂 `<img>`**，点展开才发图片请求，收起时再卸载。别改成 CSS
    隐藏或只靠 `loading="lazy"`——`<img>` 一旦带 `src` 挂进 DOM 浏览器就开始加载，生图结果
    这类大图会白白吃掉首屏流量。占位按钮不带图片地址（地址里有 token），文案用 alt / 文件名；
    思考、文件预览和工具正文不开启折叠，保持原行为。
    **回答正文里的文件引用可点（对齐 DSH）**：`AssistantBubble` 只在**最终回答**
    （`!streaming && showCopy`）给 `Markdown` 传 `fileLinks`。两条路分开：
    - **行内代码自动识别**只认**本轮产出 / 交付**的文件（`MarkdownFileScopeContext`：
      `MessageList` 用 `turnChanges` + `turnDeliveries` 按轮汇总，经 `lib/fileRef.fileRefScope`
      归一成工作区相对路径）。匹配规则同 DSH：完整路径精确匹配，只写文件名时按**唯一
      basename** 回查，同名多个保持普通文本不猜；`lib/fileRef.resolveProducedFileRef`
      还挡掉代码类文件（`isLinkableFile`：只有文档 / 表格 / 图片 / 音视频 / 归档等
      交付型扩展名，`.ts` `.go` `.json` `.css` `.sh` `Makefile` 之流不自动变链接，
      否则回答里罗列的源码路径会一片可点）。解析后再用 `/api/fs/stat` 确认它是
      工作区内真实存在的普通文件（只缓存成功结果，目录不算）。
    - **显式相对 Markdown 链接** `[x](docs/a.md)` 是明确意图，不受本轮产物集合与
      代码类型过滤；同样要过 `parseFileRef` + `/api/fs/stat`，点击改为打开右侧栏
      而不是让相对路径按 `<base>` 变成 SPA 路由。
    点击统一经 `MarkdownMediaContext.openFile` → `ChatPane.openFileInSidebar`（先登记
    请求再开右栏，与工具卡片同一条路）。思考、注入正文、md 预览、工具正文不开启
    （`fileLinks` 默认 false）。可点的文件引用在**静止态**就用品牌色文字 + 暖底 +
    虚线底边与普通行内代码区分（不能只在 hover 变色：触屏没有 hover），路径前加
    按扩展名着色的 `FileIcon`；普通外部链接按域名给平台图标（`common/LinkIcon`：
    GitHub / GitLab / YouTube / Bilibili / X / 微信 / 飞书 / arXiv / npm / PyPI /
    知乎 / Wikipedia / StackOverflow / HuggingFace / mailto，未知域名回落地球图标，
    全部自绘 SVG 不请求 favicon）。图标都是 `aria-hidden` 装饰。
    **不做裸路径识别**：正文里没包在行内代码或链接语法里的路径仍是文字——「我改了
    README.md」和「点开 README.md」长得一模一样，自动 linkify 会把每一处文件提及都变成
    按钮。行内代码 / 链接语法是明确意图，裸路径不是。
    `MarkdownMediaContext` 只在 `ChatPane` 提供；`FilesPanel` 的 md 预览不提供，退回旧行为
    （图片语法显示成字面文本）——那里的相对基准是文件所在目录而不是工作区根，
    要支持得先给 `resolveMedia` 加 base 前缀。
    **放大弹窗顶部的「在右侧栏打开」**（`ImageLightbox` 自绘的顶部栏）走
    `useSidebarStore.openRequest`，请求里带**单调递增的 `seq`**（只存路径的话，同一张图
    点第二次值没变，effect 不会重跑）。
    **消费者只能有一个**：`RightSidebar` 读 store → `openTab("files")` + 把请求存进自己的
    state → 作为 `pending` prop 透传给 `FilesPanel`（后者按 `seq` 去重并调 `openPath`）。
    曾经让两个组件各自订阅 store，结果是「先开标签、面板才挂载」，先挂载的那个把 seq 用掉、
    后挂载的永远看不到请求——首次进入前端时只开了「文件」标签、不进预览。
    `FilesPanel` 在 `cwd` 为空时**必须不消费**（留着等下一轮），否则 `readFile` 抛
    「未选择工作区」，这次点击照样白丢。data URI 的内联图片没有相对路径，因此不显示这个按钮。
    **请求是一次性的，由 store 记「已消费」**：`RightSidebar` 处理完必须
    `consumeOpenFile()`（子代理那条是 `clearSubagentView()`）。右侧栏「关掉就卸载」，
    只靠组件内的 `useRef(0)` 记已处理，重新挂载时 ref 归零，同一请求会被重放——
    用户只是收了侧栏，再打开却又被拉进一张早就看完的图 / 一个子代理标签。
    同理，「文件」标签关掉时要清掉透传给 `FilesPanel` 的 `pending`（面板重新挂载后
    它的去重 ref 也归零）。子代理请求的 `nonce` 因此走**模块级计数器**：请求清空后
    若从 state 里读上次的 nonce，同一个子代理点第二次会拿到重复序号而被丢掉。
    **灯箱自身是三段布局**（顶部栏 / `flex-1 min-h-0` 的图片区 / 缩放栏），移动端走
    `Dialog` 的 `centered`（视口居中 + 四角圆角），不要退回底部 sheet：贴底会把图片压在
    屏幕下沿，`76dvh` 的图加上下两条栏还会顶出 `max-h`。`key={src}` 让换图时缩放复位——
    `src` 为空时组件只是 return null，state 还留着。
    **缩放控件只有一份**（`common/Zoomable.tsx`：`ZoomBar` + `ZoomableImage` + `stepZoom`），
    正文灯箱与右侧栏文件预览共用；缩放状态由调用方持有，因为复位时机不同——
    灯箱按 `src`（`key={src}`），侧栏按选中的路径（`<FilePreview key={path}>`）。
    只有图片给缩放条：PDF 走 `<iframe>` 自带控件，文本/markdown 没有缩放的概念。
    **显示尺寸由 `fitSize()` 算，不是纯 CSS**：基准是 `min(原始像素, 适应窗口)`
    ——小图按原样显示（放大只会糊），大图按长边缩进窗口；`zoom` 再在这个基准上等比放大。
    `object-fit: scale-down` 看着像，但它在 zoom>1 时会把尺寸锁死在原始像素，缩放直接失效；
    `h-full w-full object-contain` 又会把小图拉到窗口大小。所以 `ZoomableImage` 用
    `ResizeObserver` 量窗口、用 `onLoad` 量原图，把结果写进 img 的 `width/height`。
    **两种取景方式，由 `pannable` 分**：默认（根节点 `h-full w-full` 供测量）把滚动交给
    调用方的 `overflow-auto`；`pannable` 自己接管取景、不再有滚动条。**两处都开 `pannable`**：
    - 灯箱：图片区自己 `overflow-hidden`，图片靠 `transform: translate(calc(-50% + Npx))`
      平移（`left-1/2 top-1/2` 定位），**不再有滚动条**——放大后两个轴都可能溢出，
      滚动条那套得分别去抠两个角落的滑块，拖动才是这个场景的手势。
    - 侧栏文件预览**也开**（2026-11 起）：理由同上，窄侧栏里两条滚动条几乎没法用。
      所以 `FilePreview` 在图片分支把外层从 `dsh-scroll overflow-auto` 换成
      `overflow-hidden p-2`——**外层不能再是滚动容器**，否则放大后还会多出一条横向
      滚动条，而 `pannable` 那层本来就不滚动。文本 / markdown / Office / PDF 分支
      仍然走外层滚动，别把那层一起改掉；缩放条的显示条件与这个类名判断共用同一个
      `imageView`，两处各写一遍条件迟早会漏一处。
    `pannable` 的手势细节（两处共用，改一处两边一起变）：
      **滚轮缩放必须用原生 `wheel` 监听 + `{ passive: false }`**：React 17 起 root 上的
      wheel 是 passive 的，`preventDefault()` 会被忽略，页面会在背后一起滚。
      倍数用**乘法**（`WHEEL_ZOOM_FACTOR` ≈ 1.1）：触控板一次滑动就是几十个小事件，
      加法会瞬间冲到上下限。缩放以**光标为锚点**（锚点下的像素缩放前后停在原处），
      否则想放大看角落时每次都要重新拖回来。`Ctrl`/`⌘ + 滚轮` 仍放行给浏览器/系统
      （那是捏合缩放）。
      **平移量由 `clampPan()` 夹在「图片边缘不离开容器边缘」**，图比容器小时两个上限都是 0、
      自动居中——松手后小图歪在角落里会像是被甩飞了。`clampPan` 里的 `+ 0` 是把 `-0`
      归一成 `0`，别删。
      拖动走 pointer 事件 + `setPointerCapture`（拖出面板也不断），`touchAction: "pinch-zoom"`
      （关掉单指平移这个「滚页面」语义，但保住两指捏合缩放）；图没超出窗口时**不接管
      pointerdown**，否则会顺手吃掉文字选中与点击。
    **「仅预览前 1MB」只对文本成立**：`file.truncated` 说的是「读出来的 `content` 被截到
    1MB」，而图片 / PDF 走 `/api/fs/raw`、Office 走 `/api/fs/blob`，三者都不看 `content`。
    在那些分支挂这条提示是假的，图片那条还会被 `overflow-hidden` 裁成半句。条件写成
    `file.truncated && !file.binary && textLike`。
    **灯箱的图片区铺满面板，不再是固定 1:1 的正方形**：正方形在宽图上上下留一大片黑、
    竖图上左右留一大片黑，而面板本身够宽，撑满才像个查看器。因此 `panelClassName`
    仍然要把高度定下来（移动 `h-full` 吃 Dialog 的 `max-h-[85dvh]`，桌面 `md:h-[82vh]`），
    但图片区**不再需要 `container-type: size`**——那个只为算正方形短边而存在。
    桌面尺寸与「设置」弹窗对齐（`md:h-[82vh] md:max-w-[900px]`）。

30. **输入框草稿按对话存浏览器本地（`lib/drafts.ts`）**：APP 被杀 / webview 被回收 / 页面
    重载都会把 React 状态清掉，打了半天的提示词不能就这么没了。`Composer` 的 `draftKey`
    由 `draftKeyFor(activeId, currentWorkspace)` 给出（有会话用会话 id，还没有会话就按
    工作区分桶），**每次改动立刻落盘、不做防抖**：localStorage 同步写，几 KB 的 JSON 可以
    忽略，而防抖会在 webview 被直接杀掉时丢掉最后几个字。三条边界：
    - **只存正文与引用块**。附件清单按同一个键另存 localStorage、字节在服务端（见
      `docs/pitfalls/queue-interject.md` 草稿附件一节）；待发送队列仍然只在内存里。
    - **切对话与发送清空要切断撤销栈**（对齐 DSH `commitDraft` 的 `clearHistory`）：编辑器在
      各对话间复用，撤销栈不随 `draftKey` 清掉的话，在 B 里按 Ctrl+Z 会把 A 的草稿整段撤回来，
      而 `onEditorChange` 还会把它写进 B 的草稿；发送后不切的话，Ctrl+Z 能把刚发出去的内容
      撤销回输入框。`ComposerEditorHandle.clear()` 同时把清空 update 标 `history-merge`（不占
      可撤销步骤）+ `CLEAR_HISTORY_COMMAND`；换键 effect 调 `resetHistory()`。另外清空后
      **必须留一个空段落**：Lexical 不允许 root 为空，否则撤销栈里记下空状态时 `setEditorState`
      会抛 `the editor state is empty`。回归：`Composer.test.tsx` 的「发送清空后 Ctrl+Z…」与
      「切对话后 Ctrl+Z…」。
    - **首次挂载的初始值同步从草稿读出来**（对齐 DSH 在 view 渲染前恢复草稿）：`useState`
      懒初始化直接 `draftValueFor(draftKey)`，由 `InitialContent`（`useLayoutEffect`）在首帧
      绘制前铺进编辑器；只放在 effect 里补会让刷新时先闪一帧空输入框。
    - **在途发送要串行化，且只清掉已发出的前缀**（对齐 DSH SubmitMachine 的锁 + `commitDraft`
      的 `retainSuffixOf`）：`await onSend` 期间（新对话起进程 / 等 WS 握手可能几百毫秒）再按
      Enter / 点发送按钮由 `sendingRef` 挡住，否则会写两帧同样的 prompt；这段窗口里输入框仍可
      编辑，发送成功后若当前内容仍以发出时的 `raw` 为前缀，只清掉前缀、把后面新打的字保留
      （并写回对应草稿键、切断撤销栈），对不上前缀才整份清空。
    - **键换了不能把字弄丢**：会话一建好就把「新对话页」那份（`ws:<工作区>`）用 `moveDraft`
      迁到新 id 下（`createSession` 与 `restartSession` 的空对话分支里做），否则切键的一瞬间
      输入框会被新 id 的空草稿顶掉；删对话时 `dropDraft(id)` 一并清掉。
    - **已经发出去的那一条不能再搬回来**（踩过）：在新对话页直接发首条消息时，`onSend`
      里才新建会话，`moveDraft` 会把「正在发送」的正文搬到新 id 下，Composer 换键重读草稿
      就把刚发出去的一串原样放回输入框。`submit` 成功后会核对「发送那一格的草稿已被搬走
      （为空）+ 新一格草稿逐字等于本次正文」，命中就连新格一起清掉；判据不能只看键变了，
      否则会抹掉用户在这期间切过去、自己新打的草稿。**取「发送后的键」必须读 store 里的最新
      `activeId` / `currentWorkspace`，不能只用 `draftKeyRef`**：ref 要等新 `draftKey` 渲染后的
      effect 才更新，而 `await onSend` 可能先落定（新对话页发首条消息时 `materializeNewChat`
      已经在 `onSend` 里换了 store 并 `moveDraft`）——这时 ref 还是旧的 `ws:<目录>`，会误判成
      「键没变」而漏清新键下的草稿，随后换键 effect 又把它恢复进输入框（用户报的「发送后输入框
      内容有几率残留」，已补回归用例）。比较新键草稿也必须走
      `blocksToPrompt(fromDraftForEditor(readDraftContent(key)))`，不能比 `readDraft(key)` 的
      `text` 字段——带引用块时落盘的 `text` 是不含引用展开的正文投影，与发出的 prompt 不等。
      **附件同理**：命中迁移时还要清掉输入框里的 `files` 并作废换键后仍在路上的恢复
      （`restoreSeq`），否则首条带图消息发出后图片会残留在输入框里、或恢复晚到又把它补回来
      （见 `docs/pitfalls/queue-interject.md` 草稿附件一节）。
    - **有界**：单条 ≤ `MAX_DRAFT_CHARS`（超长不落盘，别连累别人；但**只跳过写入，
      不删已存的那一版**——粘贴一大段日志就把草稿抹成空白，等于刷新后什么都没了）、最多
      `MAX_DRAFT_ENTRIES` 条、30 天没动过的自动淘汰；读不出来（隐私模式 / 坏 JSON / 配额满）
      就当没有草稿，绝不能让输入框报错。
    - **正文以外的输入框状态不属于草稿正文，切键时要一起清**（踩过）：`draftKey` 变化的那个
      effect 除了重读正文，还必须清空内存里的 `files`、`setFileError`、`setPreviewId(null)`，
      再按新键的附件清单恢复（清单在 localStorage、字节在服务端，见
      `docs/pitfalls/queue-interject.md` 草稿附件一节）。留在内存里的附件如果跟着走，在 A 里
      粘贴的一张截图就会出现在 B 的输入框，点发送就发到一个完全不相干的对话里（用户报的
      「粘贴的图片草稿在切换任意对话时都在输入框」）。


34. **输入框 `@` 是工作区文件引用**（`lib/mention.ts` + `components/chat/useMention.ts` +
   `MentionMenu.tsx`，对齐 DSH 的 `dsh-client-ui-input-trigger` + `dsh-client-ui-reference`）：
   语法、格式化、替换、面包屑全在 `lib/mention.ts`（纯函数、有单测），组件里不要再写一套正则。
   `@` 只在**行首或空白之后**触发（`user@example.com` 不弹菜单），含空格的路径用 `@"…"`，
   目录引用以 `/` 结尾且**引号保持打开**（`@"my dir/`）——这是 Tab 能继续下钻的前提。
   六条交互边界：
   - **键盘先交给菜单仲裁**（`mention.handleKey(e)` 在 `onKeyDown` 最前面）：`Tab` 进目录、
     `Enter` 引用、`↑↓` 选候选、`Esc` 关闭；菜单开着时这几个键都要 `preventDefault`，
     否则 Tab 把焦点移走、Enter 会把半截 `@查询` 发出去。选中后插入的是正文 `@相对路径`，
     文件内容仍由模型自己用 Read 读，不要改成附件。
   - **光标是唯一输入**：`mentionAt(text, caret)` 从光标往前扫。富文本编辑器里 caret
     由 `ComposerEditor` 的 `onCaret` 统一上报（选区一变就报；旧 textarea 实现里是
     `onChange`/`onSelect`/`onClick`/`onKeyUp` 四路）；换对话（`draftKey` 变了）时 caret
     要归零，否则会在新草稿里命中一个假 token。
   - **点菜单行/箭头不许把焦点从输入框移走**（用户报的「点目录的进入按钮，选择器就
     关了」）：`MentionMenu` 的 `keepFocus` 必须**同时挂 `pointerdown` 与 `mousedown`**。
     只拦 `mousedown` 的话，触屏与部分 WebView 不派发它，按下时浏览器照样把焦点移走
     ——焦点一走，Lexical 的选区就不再指向编辑器，token 判不到，菜单当场收起（正文其实
     已经换成 `@目录/`，看起来像「点了没用」）。与 `common/Menu.useDismiss` 同一条规则。
   - **整份替换正文之后，光标要由重建自己落**（`ComposerEditor.$applyBlocks` 在树内
     建好末尾选区）：`applyDraft` 之外再调一次 `setCaret(pos)` 不解决问题——重建在下一次
     提交里跑，外部设的选区会被换掉。落错的症状是「进入目录后菜单留着、却不往下钻」：
     caret 停在旧长度上，`mentionAt` 只扫到 `@`（query 空），于是不去拉这一层的内容。
     这一条与上一条是两个**独立的**失败点，只修一个都不够。
   - **候选还在路上时不许插入旧行**：`loading` 期间 `pick`/`drill` 直接返回、Enter 被吞掉
     （唯一例外是与查询无关的「从飞牛选择」行——它只在飞牛宿主里出现）。请求经 store 的
     `completePaths(cwd, query, signal)`，防抖 120ms 并在下一次按键时 abort；组件不直接 fetch。
   - **飞牛行只在飞牛宿主里出现**：可见性由 `lib/fnos.canPickFnos({channel, inHost})` 决定
     （宿主内且 `channel !== "tcp"`，与页头「在飞牛打开工作区」同一条规则）——TCP 直连端口
     或独立浏览器里不摆这一行，点了必然报「当前不在飞牛宿主中」。它仍与 `+` 菜单同一个
     选择器：图片/PDF 走 `readHostFile` 成附件，其余类型写成 `@绝对路径` 并顶掉敲下的
     `@查询`（`pickFromFnos(mention)` 的那条分支）。
   `cwd` 由 `ChatPane` 传（会话 cwd，新对话时是当前工作区）；空串时菜单只剩飞牛行（若在宿主内）。


35. **选中正文 → 「引用文本」→ 输入卡里的引用 chip → 发送时展开成 Markdown 引用块**
   （`components/chat/SelectionQuote.tsx` + `QuoteChip.tsx` + `lib/selectionQuote.ts`，
   对齐 DSH 的 `@deepseek-ai/dsh-message-quotes` 与 primitives 的 `QuotePreview`）：
   在回答/用户气泡里选中一段文字，浮出一枚胶囊按钮，点它把那段话**挂成输入卡里的一枚
   chip**（主题色、悬停看全文、带删除键）。**这不是复制**：复制是系统手势，这条补的是
   「把刚才那段话拉回来当上下文」。

   **引用是编辑器里的行内 atom，与正文混排**（这条设计决定改过一次，别改回去）：
   现在是富文本编辑器（Lexical，对齐 dsh 的 `dsh-message-quotes`），引用是 `QuoteNode`
   这个行内 DecoratorNode——可以插在正文任意位置、和前后文字同一段、一键删除、悬停看
   全文、主题色。**旧的实现**（输入卡顶部一排 chip + 正文留在 textarea）已经被删掉：
   那套把引用位置固定在顶部，做不到「引用一段 → 接着写 → 再引一段」这种自然写法。
   - **为什么不再用 textarea**：textarea 只有一种颜色、没有节点，画不出「文字中间夹一枚
     彩色芯片」，更做不了一键删除与悬停全文。这不是代价取舍，是做不到。
   - **引用的数据形状**：`lib/composerValue` 的 `ComposerValue`（一个 `blocks` 序列，
     每块是 `text` 或 `quote`）。草稿落盘时 `text` 存「展开后的 prompt 文本」、`quotes`
     存引用原文（这样刷新/切对话回来能还原成行内 atom，不必解析 Markdown——解析会与
     用户手打的 `> ` 混淆）。**旧草稿里那排顶部引用直接丢弃**（用户明确选择），正文保留。
   - **发出去 = 编辑器内容的纯文本投影**：`blocksToPrompt` 按阅读顺序把引用展开成
     `> ` 引用块、正文原样。**位置由用户决定**（引用插在光标处）——不再有「引用固定
     在最前」。没有引用时**正文原样**（不 trim），有引用时去掉块首尾空白（块之间本来
     就用 `\n\n` 连接，多敲的空行不该变成连续空行）。
   - **`Enter` 发送要在 Lexical 之前接管**：`KEY_DOWN_COMMAND` 用 `COMMAND_PRIORITY_HIGH`
     注册，`@`/`/` 菜单先仲裁，`Enter`（无 Shift）才发送；Shift+Enter 交给默认换行。
   - **粘贴只认纯文本，不能走 Lexical 的富文本粘贴**（用户报的「复制粘贴
     `xmanrui/dsh-im` 后，后续文本变成宋体」）：从回答正文复制行内代码时，剪贴板
     HTML 带着 `<code>` 或 `font-family: ui-monospace…` 的内联样式；Lexical 会把
     `<code>` 还原成 TextNode 的 IS_CODE 格式、把字体写进 style，输入框按全局
     `code { font-family: ui-monospace… }` 渲染，随后敲的中文继承其 CJK 回退（Windows
     上是宋体）。输入框只有「纯文本 + 引用 atom」，没有富文本语义，所以 `Bridge` 用
     `PASTE_COMMAND` + `COMMAND_PRIORITY_HIGH` 抢在 RichTextPlugin 之前取
     `text/plain`（只有 HTML 时剥成 textContent）直接 `insertRawText`；带文件的粘贴
     仍返回 false 交给 root 的 `onPasteFiles`。
   - **键盘回调走 ref，effect 只依赖 `editor`**：`onKey`/`onChange` 在调用方是内联箭头，
     放进依赖等于每次渲染都注销重注册，而按键处理恰好发生在同一轮渲染里——空窗期盖住
     下一次按键，表现是「有时 ↑↓ 完全不动、有时又能动」。
   - **原生 `KeyboardEvent` 有两种适配不能做**：`{ ...event }`（getter 展开成
     `undefined`，`key` 认不出来）与 `Object.create(event)`（WebIDL getter 校验
     `this` 是实例，直接抛 `'get key' called on an object that is not a valid instance`，
     异常被 Lexical 吞掉＝按了没反应）。要显式读字段重新构造。
   - **`setPlainCaret` 必须带 `skip-dom-selection` tag**：否则紧随的一次重渲染
     （`onCaret` → `setCaret` → render）会按旧 DOM 选区同步回来，把光标打回 0——表现为
     连点两次「引用到对话」的第二段插到第一段前面。
   - **列表项（待发送队列的就地编辑框）仍是 textarea**：它不是主输入框、不需要混排。
     测试里那些 `fireEvent.change(编辑框)` 是对的，别一并换成富文本辅助。

   这些边界，每条都对应一次实测故障：
   - **只认 `data-quote-source` 里的选区**（回答气泡 `AssistantBubble`、用户气泡
     `UserBubble` 的正文容器，以及右侧栏只读文本预览的 md 渲染与源码容器）。工具卡片、
     审批面板、代码块里的选中不冒按钮——引用一段终端输出再贴回去，只会把上下文撑大。
     也不要改成「不在卡片里」这类反向排除：每加一种卡片就得再改一次。
   - **右侧栏预览的引用要按宿主状态收起**：工作区外（`host`）的文件不挂；移动端抽屉与
     桌面全屏时面板盖着对话区，点完「引用文本」必须走 `RightSidebar.closeOnJump` 收起，
     否则引用插进了后面的输入框、用户却只看到面板没反应；桌面停靠态不收起。
     **文件/目录行菜单的「引用到对话」同一条规则**：插入 `@…` 后也调 `onQuoted`，
     否则移动窄屏上引用完右侧栏仍盖着对话区。
   - **起止端点必须在同一个 `[data-quote-source]` 里**（`quotable`）：拖过两个气泡
     （从这条回答尾巴拖到下一条开头）不算，那一截在转录里没有对应物。
   - **拖选过程中不冒**（`mousedown` → 收起、松手 → 才 `sync()`）：不然按钮贴着
     光标乱跳，还会读到 `getSelection()` 的中间态。
   - **`dragging` 的收尾必须有多条「手势结束」信号，不能只挂 `mouseup`**（用户报的
     「用一阵子就不触发、只能刷新页面」就是这条缺了）：`mouseup` 并不总会落到
     `document` 上——拖出窗口再松手、右键/中键按下、系统菜单抢走手势、WebView 吞事件。
     漏一次，`dragging` 永久为 true，之后每次 `selectionchange` 都在第一行返回，
     按钮再也不出现；而组件挂在常驻的 `ChatPane` 上不重挂，症状就是「久了就失效」。
     四条一起做：
     ① `mousedown` 只认主键（`event.button === 0`），右键开上下文菜单不进这一态；
     ② 鼠标/笔认 `document` 的 `mouseup` + `window` 的 `pointerup`（窗口外松手只有后者）；
     ③ 触屏认 `touchend` / `touchcancel`，**`pointercancel` 不算松手**——浏览器在长按
     选择手势一开始就发它，此后手指还在屏幕上拖选，拿它当松手浮层会贴着手指乱跳
     （与坑库 `scroll-streaming.md` 那条同一个结论）；
     ④ `pointermove` 兜底：`buttons === 0` 还收到 move = 上一次的松手丢了，当场复位。
     **触屏要从 ④ 里排除**（触摸没有 hover 态，WebView 合成的鼠标事件 `buttons` 常是 0，
     按它判会把真实拖选中的 `dragging` 清掉）。
   - **监听不能在「ref 还是 null」时放弃注册**（用户报的第二次「引用文本无法触发，
     不知道怎么触发的」）：`SelectionQuote` 的挂载条件是 `activeId`，而承载 `scope`
     的那个消息区 div 还要 `!newChat`。**打开空对话 / 新建对话**时本组件先挂载、
     `scope.current === null`，旧实现 `if (!root) return;` 当场返回——**一个监听都没
     注册**；之后用户发了消息、div 出现，但组件不重挂（挂在常驻的 `ChatPane` 上）、
     effect 依赖也没变，于是永久失效，只能刷新。所以监听**一律注册**，作用域在每次
     事件里现读 `scope.current`（`sync()` 自己就有 null 分支）。
     这也是 dsh 的教训：它把选区监听放在**宿主容器**里（`conversation.chat.text-interaction`
     插槽），插件组件只负责渲染按钮，天生没有「组件活了但容器还没出现」的缺口。
     我们没有插槽体系，但职责要照抄——**监听归容器/宿主，组件只渲染**。
   - **按钮的 `mousedown`/`pointerdown` 必须 `preventDefault`**：否则浏览器在 `click`
     之前先清掉选区，点下去读到的是空串。
   - **触屏上这几颗按钮不等兼容 `click`**（`lib/touchTap`）：触屏那一拍可能整个被
     「收拾页面状态」用掉（清长按选区、收软键盘、放光标），WebView 不一定派发 `click`，
     只挂 `onClick` 就会读成「点了没反应」。
     「引用文本」那颗**确实就此修好了**（用户在 iOS 飞牛 App 实测一次点按生效）；
     输入框里的删除键**没有**，那条是另一个病，见下面「未解决」那条。
     用法与边界：
     ① 触屏在**抬手**执行（不是按下——手指从按钮上划走是在滚对话，那时浏览器发
     `pointercancel`，按位移 slop 判「划动」）；
     ② `pointer*` 与 `touch*` **两路各记各的**、先抬起的那一路结算并清掉两路
     （共用一份记录或只挂一路，都会出现「某一次手势永远结算不了」）；
     ③ 动作把元素自己摘掉时传 `swallowTrailingClick`，挡掉抬指那次穿透到下面
     「已完成」收起行上的 `click`（与 `MessageList` 的 `fabHeld` 同一个坑，见坑库
     scroll-streaming）；
     ④ **去重与挡点击都用时间戳**，不用布尔量——事件万一不来，布尔量会永久吞掉之后的
     一次正常点击（「用一阵子就失效」那一类）；挡点击还要能被**下一次按下**取消，
     否则「删完立刻点别处」那一次会被静默吃掉。
     `pointercancel` / `touchcancel` **不作废**这次按下（它只说「浏览器接管了后续
     追踪」，不是「用户没点」），接管后抬手信号可能都不来，所以取消时排一个
     `CANCEL_SETTLE_MS` 的兜底。**判据只留「手指没移动过」一条**：加过「滚动位置变了
     就作废」，它在真机上会静默吞掉整次删除，而失败模式正是「点了没反应」。
     对照 dsh（`packages/session/message-quotes/src/client/QuoteSelection.tsx`）：它那颗
     按钮只挂 `onClick` + `pointerdown` 的 `preventDefault`，**用户在飞牛 App 里实测
     dsh 也要双击**。所以这里不是「抄漏了」，**不要照着 dsh 拆回 `onClick`**。
     可抄的是它 `QuotePreview` 那颗删除键——`pointerdown` 里 `preventDefault`
     **加** `stopPropagation`，别让这一下把焦点从输入框带走、也别冒泡给编辑器。
   - **【未解决】删除引用在 iOS 飞牛 App 里要点两次，问题未解决**（结论与证据都在这里，
     别再从头查一遍）。现象：**输入框里只有引用、没有正文**时（刚引用完直接删，或先点
     输入框聚焦再删），第一下点删除键 chip 不消失，随便点一下别处它才显示已删掉；
     **有正文时一次就删掉**。
     已经排除干净的（真机日志 + Chromium 复现，逐条都验过）：`node.remove()` 执行了、
     `decorators=0`、`blocks=[]`、`onChange` 上报成功，**DOM 里 chip 真的没了**——
     失败与成功两次的 DOM 完全一样：
     `html=<p><br data-lexical-managed-linebreak></p>`（失败，输入框变空）对
     `html=<p><span data-lexical-text="true">…</span></p>`（成功，还剩正文）。
     也就是说**引擎、React、DOM 三层全对，只有屏幕上的画面是过期的合成结果**；
     点别处之所以能"逼出来"，是那一下开始了新的合成。
     这也解释了为什么下面这些**都无效**（别再试一遍）：`flushSync`、
     `requestAnimationFrame`、`offsetHeight` 强制重排、`SKIP_SELECTION_FOCUS_TAG` /
     `SKIP_DOM_SELECTION_TAG`、删完补空文本节点、照 dsh 自建 `DecoratorPortals`
     （`useState` + `useLayoutEffect` 替掉 `useSyncExternalStore`）、
     `setTimeout(0)` 推迟删除。**状态层没有可改的东西了。**
     环境：iOS 18.7 / `FNOS/1.2.1` / `FNAppVer/1.38.4`，WKWebView。Chromium 上完全
     不复现（探针页实测 `slot 1 → 0` 当场卸载），本机无法验证修法。
     若将来要再试，方向应是**绕开这次合成**而不是改状态：例如删除后先保持输入框高度
     不变若干帧，或把**整条 React 更新链**推迟到手势彻底结束之后（`setTimeout` 那次
     只改了 `onRemove`，不确定是否等价）。
     影响面很小（飞牛 App 内多一次点按，不丢数据），所以到此为止。
   - **浮层是 `position: fixed` + 视口坐标**（portal 到 body，对话区 `overflow-y-auto`
     会裁掉它）：滚动 / resize 就收起，否则它停在原地指一段已经滚走的文字。流式输出时
     对话区一直在自动贴底，这条尤其常触发。
   - **触屏也要出，而且摆在选区下方**：手机长按选择时系统的「拷贝/查询」条挂在选区
     **上方**，我们再插一枚就会和它重叠。判据 `lib/pointer.hasTouchPointer()`，只影响
     摆位、不影响是否出现（曾经一度整个跳过触屏，等于手机上根本没这个功能）。
   - **`Range.getClientRects` 要探存在性**：老 WebKit 没有它、jsdom 缺 `getClientRects`
     或 `getBoundingClientRect` 之一，直接调用会抛异常，浮层再也出不来（单测里踩过）。
   - **chip 的全文浮层用 hover + focus + 点击三路**：触屏没有 hover，键盘/读屏聚焦也要
     能看到全文；点 chip 就地钉住、再点收起。摘要在 chip 上只有一行（`quoteSummary`
     压空白 + 截断 32 字），完整原文只在浮层里。
   - **芯片正文用静态 `<span>`，不包成 `<button>`**（用户提示「dsh 的引用没有框、是字体
     自带颜色」后核对出的结构差异）：dsh 的 `QuotePreview` 是
     `<span class="quote"><button class="remove">…</button><span class="source">正文</span></span>`
     ——**整枚 chip 只有删除是一颗真按钮，正文是纯文本**。
     原来把摘要包成 `<button aria-label="引用：…">`，等于在 contentEditable 里嵌一个
     可聚焦控件，语义与无障碍上都不对（`aria-hidden` 的静态 span 更准确）。
     点摘要看全文由外层的 `onClick` 承担，触屏照样能用。删除键同时改成圆形 + 透明底
     （对齐 dsh 的 `.remove`）。
     **注意两件事都别当成「删除要点两次」的解药**：那一类的真因是合成层（见上面
     「未解决」那条）。「有边框」只是观感，第一批改动把它当过嫌疑，实测改了无影响。
   - **chip 与浮层之间要补「桥」，且离开 chip 后延时收起**：两者之间隔着 6px 的缝，
     而浮层是 portal 出去的兄弟节点——鼠标从 chip 往上移进浮层时必然先 `mouseleave`，
     当场卸掉浮层，用户根本滚不到里面的正文（实测：「想滚动全文，一往上移就消失」）。
     两步一起做：① 定位层铺到 chip 边上、展开方向留 `POPOVER_GAP` 的**透明内边距**当桥
     （`pointer-events-none` 不吃指针，只有里面的面板接收）；② `mouseleave` 后 **120ms**
     才关，期间移进浮层就取消（`cancelClose`）。只做 ① 不够——指针斜着走、
     或从 chip 到浮层的对角线仍可能落空；只做 ② 会在缝上「闪一下再出现」。
     `pinned`（触屏点开）不参与延时关闭。
   - **向上展开用 `bottom` 锚定，不许用 `top`**（`popoverPosition`，纯函数、有单测）：
     浮层高度要等内容渲染才知道，拿 `top = chip.top - 估算高度` 摆就飘；实测写成
     `top = MARGIN`（视口顶端）时，屏幕底部的引用 chip 一点，全文浮层直接跑到**整页最上
     面**去（用户截图报过）。`bottom = 视口高 - chip.top` 让容器底边贴住 chip 顶边、向上
     自然长，高度未知也准（那 6px 的视觉缝由上面的桥补，不靠坐标）。**两个方向只能给一个**：`top` 与 `bottom` 同时写会把元素在
     纵向上拉满整列，那是同一个症状的另一个变体（`common/Menu.anchoredPosition` 也是
     这个约定）。
   - **引用要跟着草稿走，而且位置也要落盘**：`writeDraftContent` 写 `text` + `quotes`
     **+ `blocks`** 三格、`moveDraft` 原样搬、发送后 `applyValue({ blocks: [] })` 清。
     只引用了引用块、正文还空着时**不能**当成空草稿删掉——那是用户最不想丢的一格。
     **`blocks` 是位置的唯一来源**：`text` 只能是展开后的纯文本（引用变成 `> ` 行），
     单靠 `text` + `quotes` 还原不出「引用夹在两段正文中间」，重进前端会变成
     「引用在前、正文在后」（实测，混排的核心价值当场丢掉）。读取优先级：
     `blocks` → 只有正文（**旧草稿的 `quotes` 按约定丢弃**，不硬塞回正文）。
   - **块上必须带段号 `para`**（用户截图报过：图一引用与手敲文字同一行、刷新后变成
     图二的「引用独占一行、文字另起一行」）。`$readBlocks` 会把同一段里的
     「正文 + 引用 + 正文」拆成三个块，而 `$applyBlocks` 早先**每个块各建一个段落**
     ——段号就是为「哪几块同属一段」而存在的：读的时候每段编一个递增号写到块上，
     重建时按段号分组、同一段号的块追加进同一个段落，引用才还是行内的、与文字同行。
     **没有段号的老草稿退回「一块一段」**（`para === undefined` 时每块另起一段），
     不能因为缺字段就炸，也不能把不相邻的块硬凑成一段。
     段号只在 `blocks` 里，`blocksToPrompt` / `blocksText` / `plainTextOf` 那套纯文本
     投影不受影响（它们只读 `kind` + `text`）；`cleanBlocks` 要把它一起校验
     （只认非负整数，认不出来当没有），否则 localStorage 里手改过的脏值会把整条草稿
     拖坏。
   - **芯片与紧邻的手敲文字之间要有缝**：`QuoteChip` 的 `px-2` 是框**内**留白，
     框的外沿与下一个字之间原本是 0，看着就黏在一起。缝写在
     `.composer-editable .inline-quote-slot` 的 `margin-right` 上；左侧只在
     `:not(:first-child)` 时加——引用在段首时左边贴着行首，加了就变成缩进。
   - **光标下标的口径必须与 `blocksText` 一致**（`plainCaretOfState` /
     `$setPlainCaretInState`）：**引用节点不占位**，正文块之间算一个 `\n\n`。
     按 `getTextContent()` 累加会把引用块也算进长度——引用之后敲 `@` 得到
     `caret=2` 而正文长度是 6，`mentionAt` 判不出 token，**菜单根本弹不出来**
     （实测）。这两个函数都以 `blocksText` 为唯一口径，改一个必须改另一个。
   - **用户消息里的引用块要单独排版**（`UserBubble` 的 `UserText` + `splitQuotes`）：
     `>` 原样摆给人看是把语法当内容。没有引用的消息**仍然走原来那一整段
     `whitespace-pre-wrap`**（逐字一致，包括行首空格）——顺手规范化一下就会让绝大多数
     消息的换行/缩进开始漂。识别要**跳过围栏**：用户贴一段 shell/Markdown 代码时，
     `echo hi > out.txt` 里的 `>` 不是引用（dsh 那份识别不看围栏，这一步是我们加的）。

42. **轮末是两张卡，不是一张**（`ChangedFilesCard` + `DeliveredFilesCard`，上下排，
    与 DSH 在 turn tail 上并列两个组件同一个布局）。数据源不同，别合并：
    - 改动卡的数据有两路：
      - **git 侧（权威）**：后端在每轮 prompt 写进 stdin 之前拍一份仓库快照
        （`gitctl.CaptureTurnSnapshot`），轮末前端用 `GET /api/session/turn-changes?id=`
        问「相对基线改了什么」（`lib/gitTurnChanges` + `useGitTurnChanges`）。它把
        Bash（`sed -i` / python 脚本 / `gofmt`）、子代理、MCP 改的文件，以及本轮里
        做出并提交掉的改动都算进来；**只是把基线里早就存在的脏改动提交掉不算本轮编辑**
        （踩过，用户报的「上轮编辑了文件，本轮没编辑，轮末也显示了编辑列表」）：
        `git add` / `git commit` 不改工作区文件，线性的 `base.Head..end.Head` 会把上一轮
        留在工作区的改动算进这一轮。所以对基线里已有条目的提交路径要减掉基线增删，
        并用基线 stamp 判断工作区是否真的被本轮动过（`gitctl/turn.go` 的
        `worktreeSameAsBase`），只留相对基线的增量。仓库内以 git 的净改动为准（行数取
        差值、未跟踪文件按内容数行、`A`/`??` 标新建），**仓库外**的工具改动（`/tmp`
        临时产物）继续保留工具推导那一份。原本就脏、本轮没动过的文件被基线减掉；未跟踪
        文件靠 baseline 记的 size/mtime 判断有没有被再次修改。
        - **会话 cwd 不一定就是仓库**：常见部署把会话开在工作区根、仓库在子目录
          （Git 面板也是按工作区里的多个仓库列的）。cwd 在仓库里时只跟
          `EnclosingRepo` 那一个；不在任何仓库里时按 `/api/git/repos` 同一口径从
          授权工作区向下找**顶层**仓库（跳过嵌套仓库，避免外层仓库的目录级条目
          与内层文件重复计数），每个仓库各拍一份基线、轮末合并成一个 `TurnResult`
          （`roots` 列出成功算出结果的仓库根，多仓库时 `root` 为空串）。以前只对
          cwd 跑一次 `ReadStatus`，这类会话被当成「不是仓库」退回工具推导，Bash /
          子代理改的文件又全漏掉（用户截图报过 13 个对 15 个）。前端
          `mergeTurnChanges` 按 `roots` 判仓库内外：落在任一仓库里的工具推导都
          丢弃，工作区里不属于任何仓库的文件与 `/tmp` 产物保留。
      - **工具推导（兜底）**：`lib/turnChanges`（文件工具调用的入参与
        `structuredPatch`）；`available:false`（非仓库且无捕获、没有基线、老对话）或
        请求失败时退回它。两路合并在 `lib/gitTurnChanges.mergeTurnChanges`
        （git 可用时仓库内丢弃工具推导里的重复项，否则同一个文件会被报两遍）。
        git 看不见的路径（仓库内被 `.gitignore` 忽略的文件、仓库外文件、非仓库目录）由
        后端在 `assistant` 帧的 `tool_use` / `can_use_tool` 到达时捕获的「改前」整份
        内容 + 轮末再拍一次做行对比补上（`gateway/turn_capture.go`，单文件 ≤2MB、
        每轮总额 ≤64MB，blob 在 `CCWEB_DATA_DIR/turn-changes/blobs/<id>/`）；Bash
        直接改的 ignored / 仓库外文件仍看不到（与 DSH 同一条限制）。二进制 / 超限
        标 `binary` / `oversized`，卡片显示文字标签而不是 `+0 −0`。
      - **逐文件对比（review tab）**：卡片行 / 标题点击不再打开当前磁盘文件，而是
        请求 `openReviewRequest` → 右侧栏「本轮改动」标签（`ReviewPanel`），按文件看
        轮初 ↔ 轮末 unified diff（`GET /api/session/turn-diff?id=&path=`，自实现
        Myers，步数超限降级 `coarse`）。**按路径定位、别传下标**：卡片列表经过
        `mergeTurnChanges`（并入仓库外工具推导文件）与 `omitGoneFiles`（删掉 404 的已删
        文件）后，下标与后端 `entry.result.Files` 漂移，会打开错文件的 diff；标签也存
        选中路径而不是下标。**重新打开时递增刷新令牌**（`openReviewRequest.seq` →
        标签 `reloadKey` → 两个 hook 的 key）：同一会话进入新一轮后，已开着的面板不能
        一直显示上一轮的文件列表与 diff。每个列出文件在算结果时保存两份内容源：改前
        用轮初副本（基线脏 / 未跟踪文件）/ `base.Head` blob（干净跟踪文件）/ 文件工具
        捕获（忽略 / 仓库外）/ absent（新建）；改后用算结果那一刻的磁盘内容。内容源
        随结果落盘，重启 / 重开历史对话后仍可看；没有 sessionId 的老调用方退回打开
        当前文件。卡片里只剩前端工具推导的文件（后端摘要没有它）时如实提示「没有保存
        对比内容」，**不能退回成摘要里另一个文件的 diff**。
        **必须先登记请求、再打开右侧栏**：`ChatPane` 通过 `OpenReviewContext` 提供
        `openReviewInSidebar`（与 `openFileInSidebar` 同一顺序），卡片拿不到时退回
        只登记请求。移动端右侧栏默认是收起的抽屉，`RightSidebarDock` 要 open 才挂载、
        才消费请求——只写 store 不打开侧栏的话点了列表行毫无反应（用户报过）。
        `ReviewPanel` 根节点必须是 `flex h-full min-h-0 flex-col`（挂载盒是普通块级
        `absolute inset-0`，只写 `flex-1` 不生效、差异区滚不动），并带
        `pb-[calc(var(--ccweb-safe-bottom)+8px)]`（窄屏抽屉底边是屏幕底边，要躲
        Home Indicator；值走变量，平板以上由 `RightSidebar` 清零）。
      - **思考链里的改文件工具路径永远打开 diff 面板，分两档**：Edit / Write /
        MultiEdit / NotebookEdit 且带这次补丁（`diff` 非空、无 `isError`、有结果）时，
        1. **尾轮已结束且后端基线可用**（`ToolReviewContext`，由 `MessageList` 的
           `TurnRows` 只挂在**尾轮且 `span.finished`** 的过程子树里，并且
           `gitTurn.available === true`）：点路径落成 `openReview(sessionId, 文件路径)`
           → 右侧栏「本轮改动」的轮初 ↔ 轮末 diff；tooltip / aria 写「查看本轮改动」。
        2. **其余轮次**（进行中 / 历史轮 / 后端没有基线 / 路径不在本轮摘要里）：
           `ToolEditDiffContext` → `openEditDiff(sessionId, {toolUseId, itemId, path})`
           → 右侧栏「编辑改动」标签（`rightTabs` 的 `edit` 种类 + `EditDiffPanel`）。
           面板按 `toolUseId`（跨刷新稳定）/ `itemId` 从 `useAppStore.items` 现取那个
           工具条目，用 `lib/diff.toolDiffSections` 算补丁（与展开卡片正文同一个函数、
           `components/common/DiffLines` 同一套渲染），所以**进行中、历史轮都能看**，
           实时结果回来时也会跟着更新；tooltip / aria 写「查看本次改动」。找不到条目
           （例如刷新后那条转录还没翻到）时如实提示，不画空白面板。
        3. 再兜底（没有 `ToolEditDiffContext`，例如单测 / 子代理面板）才打开当前文件。
        **不要把本轮 review 路由器挂到所有轮次**：后端每会话只留最近一轮基线，历史轮
        点开会看到别的轮或空面板；也**不要在轮未结束时请求 `/api/session/turn-changes`**：
        `turnGitResult` 第一次查询就把结果标 `done` 并落盘（见 `gateway/turn_changes.go`），
        半截结果会被当成本轮最终结果冻结。整轮净 diff 与单次补丁粒度不同，别拿整轮
        diff 顶替单次补丁。路径匹配走 `lib/turnChanges.findChangedFile`（与 `ReviewPanel`
        选文件同一份，相对 / 绝对 / display 都认）。「编辑改动」标签不把补丁正文写进
        localStorage，只存 `toolUseId` / `itemId` / `path` / `sessionId`（`parseTab` 会
        丢掉缺路径或缺调用标识的存档）；与 review / 文件标签一样每栏只占一个，再次点
        相邻编辑时原地更新。
      - 逐行带 `+N −N`；**为 0 的一侧不显示**（`+67 −0` 里的那个 `−0` 没有任何信息，
        而删 0 行不是一种改动），两侧都 0 时整块不出现。
    - **轮末已不存在的文件不进改动卡**（`lib/turnChangesPresence` + `useTurnChangesPresent`）。
      工具推导的数据是入参推的，所以「写个探针脚本、跑完 `rm`」照样会出现在汇总里，
      点开是 404。git 侧的净差异天然排除「建了又删」的未跟踪文件，但**被删除的跟踪
      文件**仍会出现在 status 里——同样交给存在性过滤（`span.finished` 之后 stat 一次），
      换来的是卡片上每一行都点得开。
      - 判据：**只有 404 才算「已删除」**（`gone`）；403 / 网络失败 / 超时一律保留
        （`unknown`）。把三态合成布尔，断网时就会把真改过的文件全藏掉。
      - 工作区内走 `/api/fs/stat`（cwd + 相对路径），工作区外走 `/api/fs/host-stat`
        （绝对路径、不做围栏，与 `host-read` 那组同一档）。
      - **剔除必须发生在汇总层并重算 `total` / `added` / `removed` / `created`**，
        全被剔掉返回 `null`（整卡不渲染）。只藏行会让标题「已编辑 3 个文件」和下面
        1 行对不上。不要为了少一次计数变化而「等 stat 回来再画卡」——那会让每轮结尾
        都闪一下「卡片晚一拍才冒出来」。
      - **只在轮结束、且 `changedFiles !== false` 时问**；按**文件清单签名**去重（同一个
        签名不重复请求），清单变了就重查（上一轮的 `gone` 不能拿来删这一轮的同名文件）。
      - **发 prompt 成功时 store 立刻乐观标 `states[id] = "busy"`**（`sendPrompt`）：
        后端要等 prompt 帧到达、拍完轮初基线、写进 stdin 才推 `session.state=busy`，
        那之前 `states[id]` 还停在 ready，新插入的用户消息会让 `turnSpans` 把新一轮
        判成「已结束」，`useGitTurnChanges` 立刻去问 `/api/session/turn-changes`——
        后端若在那一下把轮初的空结果算出来冻结，整轮结束后的卡片就拿着它把本轮改动
        全部丢掉（**「已编辑」闪现一下之后自动隐藏**，实测 2026-12-18；那一轮还
        提交了多个 commit）。后端同时兜底：`turnGitEntry.ended` 只在会话回到 ready
        之后才允许算并落盘，轮中查询回 `available:false` 不冻结（`gateway/turn_changes.go`）。
      - git 侧基线**随每条会话落盘**（`gateway/turn_changes.go` 写
        `CCWEB_DATA_DIR/turn-changes/<id>.json`，快照含 `size/mtime` stamp）：每轮 prompt
        写进 stdin 之前落盘基线，轮末第一次有人问时把算好的结果一起写回。进程重启 /
        会话进程被空闲回收 / 重开历史对话之后都能拿到同一份答案——以前基线只在内存里、
        会话关闭即丢，重启后卡片退回工具推导，只剩 Write/Edit 看得见的文件（用户截图
        报过「一轮改了 20 个文件，重启后只剩 2 个新建」）。会话关闭只清内存，对话删除 /
        清理残骸才删落盘文件与 blob 目录；`/clear` 换 id 时内存、状态文件与 blob 目录一起搬
        （`NoteSessionReplaced`）；新一轮换了仓库状态（非仓库 / git 不可用）会删掉旧文件
        与 blob，不能沿用上一轮结果。不是仓库且没有捕获 / 没有基线时仍回
        `available:false`，不是错误、不弹提示。基线必须在 **prompt 写进 stdin 之前**
        同步拍（写进去之后模型随时可能开始改文件）。
      回归：`turnChangesPresence.test.ts` + `useTurnChangesPresent.test.ts` +
      `gitTurnChanges.test.ts` + `useGitTurnChanges.test.ts` +
      `gitctl/turn_test.go` + `gateway/turn_changes_test.go`（含工作区根开会话、
      子目录仓库、多仓库合并） + `sidebar_api_test.go` 的 `TestFsHostStat`。
    - 「新建」标记只认 `tool_use_result.type === "create"`（覆盖已有文件是 `"update"`，
      另带 `originalFile`）。**不要用 `removed === 0` 判新建**——纯插入的 Edit 同样是
      0 删除；也不要用工具名，`Write` 既能新建也能覆盖。拿不到结构化结果时**不标**，
      标错比不标更糟。
    - 交付卡读 `lib/deliveries`，只认模型调用的 `mcp__ccweb__present_files`
      （后端 `ccweb mcp-ccweb` 子命令）。**不要按扩展名从 Write/Edit 里猜交付**：
      Bash / python-docx / pandoc 做出来的 Office 文档在 Write/Edit 里一个都看不到，
      而猜出来的「交付」会把调试截图、临时脚本一起算进去。Office / 图片 / PDF 没有
      增删行，硬塞进改动卡会让「已编辑 N 个文件」里一半的行没有数字。
    - 两张卡都只画**最新一轮**、都在 `span.finished` 之后（后端每会话只保留最近一轮的
      基线 / 内容源，历史轮没有可打开的本轮 diff）。`changedFiles={false}`
      （子代理面板）时两张都不画也不扫。
    - **点开文件只有一份实现**（`lib/filePath.openTargetOf` + `components/tools/useFileOpener`）：
      工作区内 → 右侧栏预览；工作区外的图片 → 取字节就地弹窗；工作区外的其它 → 右侧栏的
      host 文件标签。工具卡片的路径、交付卡的按钮与 `ReviewPanel` 的「打开当前文件」都走它
      （改动卡点行是打开本轮 diff，不是打开文件）。曾经交付卡自己写了一份「只有工作区内
      才做成按钮」的版本，结果是「同一份文件在工具卡片里点得开、在交付卡里点了没反应」。
    - **交付卡的方卡不可点，右侧摆两颗纯图标按钮**：预览（`IconEye`）与下载
      （`IconDownload`），**始终在卡片右侧**（与文件名同一行，不折到下面——一行一个
      卡片之后横向放得下）。只给图标不给文字：卡片宽度有限（曾经摆过「在右侧栏预览
      / 下载」两行文字按钮，手机上只能竖排、把卡片撑高一倍）；语义靠 `aria-label`
      与 `title`，触屏命中区放大到 44px（`pointer-coarse:size-11`）。
      **窄容器（移动端）一行一个卡片**（`grid-cols-1` + `@min-[30rem]:grid-cols-2`，
      容器查询跟着卡片实际宽度走，不是视口断点；只有一份文件时不切成两列）。预览用
      `useFileOpener` 的 `openInSidebar`（**强制落成右侧栏文件标签**，不按类型分流——
      按钮写着预览就不能弹灯箱）；下载用 `lib/download` 的 `downloadUrlFor`（工作区内
      → `/api/fs/download` 带 cwd + 相对路径；工作区外 → `/api/fs/host-download` 绝对
      路径），飞牛 App 里走 APP 的「下载到本地」（见 `downloadFromUrl` 的 `isFnosApp`
      分流）。
    - 服务名是 `ccweb`（原来叫 `ccweb-schedule`，启动时 `EnsureCcwebMCP` 把旧名
      `Delete` 掉）。**改名时前后端要一起动**：`lib/deliveries.PRESENT_FILES_TOOL`
      与 `ToolCardHost` 的注册表键都写死了 `mcp__ccweb__present_files`。

43. **Bash 卡「有没有输出」按四条判据走，顺序不能换**（`lib/bashOutput`，唯一入口）。
    `tool_use_result` 的 `stdout` / `stderr` 是机读事实；`result` 那串文本是**界面
    文案**——无输出时它是 `(Bash completed with no output)`，有输出时是内容本身。
    本机 37,427 条 Bash 结果里 1,490 条是那句英文（3.9%：每 25 次命令就有一次点开
    是个空壳）。判据（`isEmptyOutput`）：
    1. `stdout`/`stderr` 任一非空 → **有输出**；
    2. 文案是空串或那句哨兵 → **收掉**；
    3. 除这两个外还有任何有值字段 → **有输出**（正文得留着）；
    4. 都不匹配 → **收掉**（认不出的措辞 + 没有附加信息）。
    - **2 必须排在 3 前面**。单看字段会把附加字段当成正文的替代品：实测 114 条
      `stdout`/`stderr` 双空、带着 `returnCodeInterpretation: "No matches found"`，
      正文仍是那句哨兵——3 排在前面的话，这个空壳 bug 就留着。
    - **3 必须是黑名单，不能是白名单**。只认 `backgroundTaskId` /
      `persistedOutputPath` 会漏掉 7 条 `staleReadFileStateHint`：`stdout`/`stderr`
      双空、正文是 `[This command modified 1 file you've previously read: … Call Read
      before editing.]`，那句提示是模型和用户唯一的线索。CLI 还在继续加字段
      （`backgroundOutputPath` / `backgroundCwdHint` / `backgroundedToDeliverMessage` /
      `gitOperation` 都是后来才出现的），白名单每加一个就漏一次。
    - **布尔值不算内容**：`dangerouslyDisableSandbox` / `interrupted` 是状态位，说明
      发生了什么，正文里没有与它对应的字节。字符串 / 数字 / 非空对象才算。
    - **4 是给「CLI 换措辞」留的**：那时 2 失效，但「没有附加字段」说明这次调用什么
      也没留下，收掉是对的。万一以后出现「换措辞 + 带新字段」，3 会兜住——最坏是
      退回改动前的「1 行折叠框」，不会藏真输出。
    - **报错的空输出照常显示正文**（`isError` 时那行说明是唯一线索，红色正文也没了）。
      这一条在 `bashOutputOf` 里，不在 `isEmptyOutput` 里。
    - **拿不到 `structured` 时不冒充知道**：退回「整段文本为空」这条最保守的判断。
      两种来路：老数据，以及一条 user 行里有多个 `tool_result`（`normalize/user.ts`
      只把 `tool_use_result` 给唯一那个，见那里的注释）。后者退化成旧行为，不是回归。
    - 行数按真输出算（`replace(/\n+$/, "")` 后切）。实测转录里 `textOfContent`
      不留尾随换行，这一条是防御，不是常态。
