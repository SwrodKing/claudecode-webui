# 插话 / 待发送队列

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 插话 / 待发送队列（`lib/queue.ts` + `store.queued`）

- **协议事实**：回合进行中往 stdin 再写一条 user 帧是被接受的，不会报错、不会丢，pipe 也不关。
  落点由帧上的两个字段决定（Agent SDK 的 `SDKUserMessage`）：
  `priority` = 缺省/`next`（本轮工具调用结束后就读）、`later`（等本轮结束当新的一轮）、
  `now`（立刻）；`origin: {kind:"human"}` 声明「这条是用户亲手打的」。
  **`priority=now` + `origin=human`（CLI ≥ 2.1.286）才是真正的插话**：能后台化的工具
  （shell 命令、子代理、MCP 调用，2.1.287 起还有 WebFetch/WebSearch）被挪到后台，消息
  **并入当前回合**；挪不动或模型正在写正文时，CLI 改为中断本轮。本轮已收尾时 CLI 先发
  `result`、再发 `system/init`，把消息当新的一轮跑。
- **只写裸 user 帧而不带 `priority`/`origin`，表现就等同于排队**：CLI 按默认的 next 处理，
  要等本轮工具收尾才轮得到。曾经被报「工具操作中插话没生效」就是这个原因——
  `PromptInterject` 现在固定写 `priority=now` + `origin=human`，普通 prompt（含排队投递）
  只带 `origin=human`。改这条链路时先看 `protocol.PromptOptions` 的注释。
- **`--replay-user-messages` 是插话回放的唯一依据**：开启后 CLI 把我们写进 stdin 的
  消息原样回显一遍，帧上带 `isReplay: true` 与**我们给的 `uuid`**——它会原样写进转录，
  回显帧与转录那条 user 行的 uuid 是同一个值（实测 2.1.330）。所以
  `protocol.PromptOptions.ClientUUID` 由**宿主**生成（`session.newUUIDv4`），写入前登记
  进 `interjectUUIDs`，回显时 `takeInterjectUUID` 认领 → `KindInterjection` →
  `history.AppendInterjection` 落到 `<session>/interjections.jsonl`。
  **回显帧不再转给前端**：那是我们自己刚写出去的东西，前端已经 `appendUser` 过一条气泡。
- **转录里没有插话标记，而且不存在可推断的信息**：`priority` 只活在我们写进 stdin 的帧上，
  落盘的 jsonl 里没有。曾经按「一轮 = 提问 → 终止性 `stop_reason`，中间出现的提问就是
  插话」来认，在本机 162 份真实转录上 **14 条判定全是误判、真插话 0 条**；用真
  `priority=now` 会话做对照，插话行与排队投递行的字段集合完全相同（18/18），两者都带
  `queue-operation enqueue/dequeue`、都是全新的 `turnPosition`、都是 `origin:{kind:human}`。
  **不要再写任何形状启发式**：误判会把两轮折成一整轮（耗时相加、实测一段变 43 分钟），
  而「仅最终回答」按合并后的轮切，会藏掉上一轮真正的结论。
  老的会话没有那份记账文件 → 名单为空 → 插话算新一轮（少认一次只是观感退化成两段）。
  详见 `frontend/AGENTS.md`。
- **后端读转录时必须让 `rendered[].content` 两种形态都能解**（`history.renderedBlock` 的
  `UnmarshalJSON`）：插话那一行的 `rendered[0].content` 是**块数组**
  `[{"type":"text","text":"…"}]`，其余注入是**字符串**。早先声明成 `string`，于是插话行
  **整行 unmarshal 失败**、`scanTranscript` 直接丢掉它——用户亲手打的插话刷新之后消失
  （用户报的原话「之前还正常的」），同一行里的 `attachment.source_uuid` 也跟着没了：
  `interjectedPromptRows` 连「它是不是插话」都无从判断。全库 422 份转录里 33 行踩到，
  **全是 `queued_command`**。回归：`history_test.go` 的
  `TestLoadTranscriptKeepsInterjectionWithBlockRendered`（修复前它报
  「保留行 = [user/u-1 assistant/a-1]」）。
- **`prompt.echo` 广播必须紧跟写 stdin，排在所有磁盘记账之前；去重要能跨过「刚落地的
  交棒 result」**（两半是一个 bug，拆开修任何一半都会复发）：
  插话打断一个正在跑的回合时（模型正在写正文、工具挪不进后台），CLI **几毫秒内**就发
  交棒 `result`（实测 2.1.335：stdin 写完 ~10ms）。网关 dispatch 里如果先跑
  `touchConversation`（读改写整个 conversations.json + fsync，NAS 上几十毫秒）再广播，
  广播就落在 result 之后到达前端——`appendPromptEcho` 的去重按「上一条 result」切轮，
  会被判成新一轮的回显，补出第二条气泡，而那条没有 `interjected` 标记、把轮次结构
  切乱；转录里只有一条，刷新后又只剩一条（用户截图「连发两次、回答错乱、刷新自愈」）。
  - 后端（gateway dispatch）：**写完 stdin 先 `broadcastPromptEcho`，再 touch / watch**。
  - 前端（`lib/normalize/user.ts`）：`promptEchoShown` 允许跨过**几秒内**落地的
    result（`RECENT_RESULT_WINDOW_MS`）继续往回找本地气泡——那是「同一条消息的两个
    到达时刻」，不是轮边界。窗口必须短：隔了几秒重发同一句话是用户真的又发了一遍，
    照旧显示两条（有测试钉住两侧）。它不是 `echoAlreadyShown`（那是 CLI 回显那条
    路，规则更宽）：`prompt.echo` 必须精确比对，否则没有文字的纯图片 / 纯附件广播
    会命中历史里任意一条附件气泡被吞掉（见 bots.md 的同一条）。
- **「没人亲手发」的投递也要广播 `prompt.echo`**（IM 机器人 `DeliverBotChat`、自动化任务
  `DeliverScheduledTask`）。这两个入口直接 `sess.Prompt(text)`，不经过 WS 的 dispatch，
  曾经只有那一条路广播气泡——症状是**两件事一起出现**：正开着这条对话时，群里那句话
  不出现（只剩模型凭空开始回答），而且**不切轮**（`isTurnHead` 只认 `kind === "user"`），
  新一轮的正文并进上一轮、界面上像是「这一轮永远跑不完」。用户报的原话是
  「有些信息不会被渲染成气泡，有些不会开新轮」。
  `--replay-user-messages` 的回显救不了这条：后端认出 `isReplay` 之后**有意不再转给前端**
  （那是为了本机乐观气泡去重），对「没人乐观插入过」的投递恰好什么都不剩。
  topic 用 `sess.CurrentID()` 而不是对话 id：`/clear` 之后订阅已经搬到新 id 上了。
  回归：`bots_api_test.go` 的 `TestDeliverBotChatBroadcastsPromptEcho`、
  `schedules_api_test.go` 的 `TestDeliverScheduledTaskBroadcastsPromptEcho`。
- **交互**：回合进行中按 Enter = 入队（草稿清空，消息进输入框上方的「待发送」面板）；点正文
  **就地展开编辑框**（Enter 保存、Shift+Enter 换行、Esc 取消，位置不变；正文与附件都清空等于删掉
  这条，附件在编辑态里可逐个移除）；右侧垃圾桶一键删（编辑态里也有「删除」，不必先保存空文本）；
  右侧箭头立即发。Ctrl/⌘+Enter = 立刻插话（直接写 stdin）；空闲时 Enter 仍然是直接发送。队列里还
  压着消息时，新消息一律排队尾：否则会插到先提交的那条之前。
- **进行中且有草稿时，右下角主按钮从「中断」换成「发送（排队）」**（`hasDraft`）：手机键盘的回车
  是换行，没有这个按钮就等于没法插话；中断退成旁边的 28px 深色小圆钮（`.send-button.is-compact`），
  打着字也照样能停。草稿清空后按钮自动换回单一的中断。
- **正在编辑的那条要按住自动发送**（`store.setEditingQueued` + `editingQueuedId`）：这一轮结束时
  如果队首正在被编辑，跳过这次自动发送并记进 `flushPending`，编辑结束（保存或取消）再补发。
  少了这一步，用户改到一半就会被发出去——发的是**旧文本**，改动一起丢。
- **投递规则**：一次只发队首（并发会打乱上下文顺序）。**只有「本轮正常结束的 `result`」触发
  自动发送**（`lib/queue.shouldFlushAfter`：`is_error` 或 subtype 带 interrupt/abort/cancel 时不发）。
  被中断 / 出错时队列留着，面板上的箭头按钮可以手动逐条发。**不要用 `session.state ready` 或
  切对话去触发**：状态事件在 `result` 之前到达，分不清是正常结束还是中断，会把用户按 Esc 时
  暂停的队列偷偷放出去。**`queued_turn_count > 0` 同样不发**（`moreTurnsQueued`）：CLI 手上还
  压着用户的消息，这一轮是让位给下一条，把队首插进去就排在它前面了（见下一条）。
- **「插话打断本轮」那条 `result` 与「用户按 Esc」逐字相同，只有 `queued_turn_count` 能区分**
  （实测 2.1.337；这是「插话时先闪一下『已完成』再跳回正常」那个老 bug 的真正根因）：
  - 插话落在模型正在写正文/思考时，CLI 直接中断本轮、几十毫秒后开新一轮，发的是
    `{"is_error":true,"subtype":"error_during_execution","terminal_reason":"aborted_streaming",
    "errors":["[ede_diagnostic] result_type=user …"],"queued_turn_count":1}`；
  - 用户自己按 Esc 是**同一个形状**，只有 `queued_turn_count:0`；
  - 落在工具调用之间（能后台化）时是 `subtype:success` + `is_error:false` +
    `terminal_reason:aborted_tools` + `queued_turn_count:1`，但那一轮会接着跑，不是两条 result。

  所以任何「这一轮到此为止」的判定都不能只看 `isError` / `subtype`：
  - 后端 `session.handleLine` 的 result 分支：`resultStopped` 要**再让 `protocol.QueuedTurnCount` 一票**，
    否则 `takeInterjected` 的交棒豁免被整个吃掉，状态被标回 ready；
  - 前端 `lib/turnBounds.handoffResult`：`queuedTurns > 0` 越过「出错/中断不算交棒」那条排除。
    **它只有这一份**（不是 `lib/process.handoffResult` 的副本）：`normalize` 也要用它
    （`applyResult` 判「这条 result 该不该贴本轮用量」），而 `normalize` 不能 import
    `lib/process`（会成环）。`lib/process` 只是转手导出，旧调用点不必改。
  - 前端 `lib/queue.shouldFlushAfter`、store 的 `doneIds` 完成标记：同样不发 / 不打标记。
  **但 `queued_turn_count > 0` 不等于「紧挨着插话」**：用户在一轮结束时连发两条普通消息，
  第一条的 result 也带 `1`，而那一轮确实跑完了——`handoffResult` 仍要求往前找到的那一条是插话。
  **交棒那条 result 的用量不能贴到任何一条回答上**（`normalize.stampTurnUsage` 的
  `handoff` 参数）：它只给被打断的那半截作个了结，这一轮随后在新的一段里接着跑。
  贴上去的症状是「插话之后冒出轮末用量与时间」（「23:42 · 本轮 10.4M tok」挂在中途
  一条过渡正文下面，截图报过）。那份用量本身不丢——它在 `ResultItem.usage` 上，
  底栏会话累计与会话结束后的持久化都读它。
- **插话落在「模型正在写正文」时，被打断的那段正文排在插话气泡之后**（`handoffResult` 必须越过它）：
  CLI 会把中断前已经生成的部分以**完整 `assistant` 帧**补发下来，而本地插话气泡是乐观插入、
  插话那一刻就落地了。实测 2.1.337 的消息流是

      user(问题) → user(插话, 本地) → assistant(被截断的正文) → result(queued_turn_count:1)

  （时间戳：插话 8.00s 发出、补发的 assistant 8.03s、交棒 result 8.05s。）
  按「往前撞到 `assistant` 就 `return false`」判，交棒认不出来，收起行照样闪一下——
  **这正是用户截图报的那一次**。所以要越过它继续往前找轮头那条插话。
  **但只在 result 自己就是中断形状时才越过**（`isError || subtype 带 interrupt/abort/cancel`）：
  「插话之后这一轮真跑完了、队列里还压着下一条」也是 `queued_turn_count > 0`，但那条
  result 是 `success`、那条 assistant 是**真回答**——越过它会让收起行永远不出现。
  同理**工具/思考不越过**：那种形态走的是「本轮被 absorb、接着跑」那一支。
  回归：`process.test.ts` 的「插话落在写正文时：被打断的正文排在插话之后」、
  「插话之后又跑了工具：不越过工具去认交棒」、「插话之后真跑完了、只是队列里还有下一条」，
  以及 `MessageList.test.tsx` 的同名用例。
- **其余回归路径**：`session_test.go` 的 `TestInterjectPreemptedResultKeepsBusy` /
  `TestInterjectEscResultSettles`、`protocol_test.go` 的 `TestQueuedTurnCount`、
  `process.test.ts` 的「插话打断本轮的那条 result 带队列数」、
  `queue.test.ts` 的「CLI 那边还排着消息时不发」。
- **队列跟着对话走**：`queued[sid]`，`activeId` 不是它时不发（切回来再看）。上限 8 条、只在内存里
  （刷新页面会丢）。删对话时 `purgeSession` 一并清掉。**输入框正文相反**：按对话存 localStorage
  （`lib/drafts.ts`），重进前端还在——会话建好时把「新对话页」按工作区存的那份迁到新 id 下，
  删对话时一并清掉。
- **草稿附件分两半存，两边都必须跟对话走**（`lib/draftAttachments.ts` + `lib/draftAttachmentStore.ts`
  + 后端 `internal/attachstore`）：
  - **清单**（内容地址/名字/类型/字节数）按 `draftKey` 进 localStorage——与正文同一个键
    （`draftAttachmentKeyFor` 就是 `draftKeyFor` 的别名，**别让两边规则漂移**）；
  - **字节**进服务端 `/api/attachments`（内容寻址 sha256，按草稿键记引用）。**不自动清理**：
    附件一旦随消息发出去，就与转录同寿；给字节设 TTL 会留下「转录还在、附件没了」的对话
    （模型 Read 报 ENOENT，界面上什么都看不出来）。清理交给用户在「设置 → 附件」里做
    （`attachstore.ListAll` / `Delete` + `AttachmentsSettings`）。**别把 Sweep 加回来。**
  为什么必须拆：字节进 localStorage 会把配额顶满（一张手机截图 base64 之后 4~7MB，整站配额通常
  才 5~10MB，写失败会连累整张草稿表）；清单不进 localStorage 则等于没存——**这正是 DSH 的缺口**：
  它把字节存好了，但 `attachmentIds` 只在 `SessionInputShell` 内存里，刷新后字节还在、引用不上
  （见 dsh-client-ui-conversation README 的 "Browser-owned attachment File objects are not persisted
  by this mechanism"）。别照抄那一半。
  - 清单里只写**已经在服务端**的（`sha256:` 开头的 id）。前端随机 id 先写进去的话，上传失败就会
    留下一条每次切回来都必然 404 的记录。
  - 键的搬迁与清理必须三处一起动：`moveDraft` / `moveDraftAttachments` / `rebindDraftAttachments`
    （新对话页 → 新 id），`dropDraft` / `dropDraftAttachments` / `dropDraftAttachmentsOnServer`（删对话）。
    只改前两个，字节的引用就留在旧键上没人管，要等 TTL 才清。
  - **恢复是异步的，要防「取回来时用户已经切走」**：`restoreSeq` 序号作废上一轮结果，否则 A 的图
    会补进 B 的输入框。取不回来的那条从清单里剔掉，否则每次切回来都为同一份字节发一次必然 404 的请求，
    并按 DSH 的 `attachments.unavailable` 在输入框上方提示「部分草稿附件已失效，请重新添加」（别让附件
    无声消失）。恢复落定用 `updateFilesWith` 合并而不是整份替换：期间可能有一条跨对话切换时仍在传的
    附件刚完成并补进了 `files`（对齐 DSH「切走再切回，上传继续、附件还在」；上传 `.then` 在当前
    `draftKey` 已回到原键时会把缺的条目补回 `files`，否则只写清单等换回来时恢复）。
  - **页面卸载丢掉「还没传完的附件」要给提示**（对齐 DSH 的 `pagehide` 标记）：传完的字节在服务端、
    清单在 localStorage，刷新后能恢复；还在内存里的随机 id（上传中 / 上传失败）刷新后必然丢。
    `pagehide` 时若有这类附件就记一条 `ccweb-draft-attachments-unloaded:<draftKey>` 标记，下次
    挂载该键时读掉并提示同一句话；`pageshow.persisted`（bfcache 回来内存还在）要把标记撤掉，不能误报。
  - 发送清空时释放引用用的键必须是**发送那一刻的 `sendKey`**，不是此刻的 `draftKeyRef`：用户可能
    在等 `onSend` 时切走了，按新键释放会去删一个根本没引用过这些字节的草稿。
  - **换键之后发送清空仍要清输入框里的附件**（踩过，用户报的「发送后图片残留在输入框」）：
    新对话页发首条消息时 `materializeNewChat` 把草稿键从 `ws:<目录>` 迁到新会话 id，Composer
    换键的 effect 会把迁过去的附件清单重新从服务端取回输入框（可能已经取完，也可能还在路上）。
    `submit` 原先只在 `draftKeyRef === sendKey` 时调 `persistFiles([], …)`，换键分支只作废上传、
    不更新 `files`，也不递增 `restoreSeq`——于是图片留在输入框、晚到的恢复还会把它补回来。
    命中 `movedTo`（迁移到新 id）时同样算「当前输入框就是发出这条消息的那一格」，必须
    `persistFiles([], sentFiles, currentKey, true)`（清 state + 作废在途恢复 + 标作废上传）；
    `movedTo` 的判据对带内容地址的附件还要核对它们确实迁到了新键，免得纯图片消息误清
    用户发送期间切过去的另一条空对话。回归：`Composer.draftAttachments.test.tsx` 的
    「新对话页发出带图的首条消息后，图片不残留在输入框里」与「晚到的草稿恢复不会把图片补回输入框」。
  - 上传失败一律静默降级（清单里不留那条），草稿照常能用——只是刷新之后那张图没了，退回改造前的行为。
  - **附件的路径策略分三类，别一刀切**（措辞对齐 dsh 的 `fileHandleText` /
    `normalizedAccessText`，`dsh-llm/src/content.ts`）：
    - **文本 / 压缩包 / 二进制等一切非图片**：路径**替代**内容（不内联），模型按需
      `Read`（或用 bash 解包）。内联把整份文件塞进上下文，一次几千 token，而模型
      多数时候只读其中一段。**没有任何类型闸门**（对齐 dsh：saveFile 无类型/大小上限）。
    - **PDF**：同上，有路径就走路径。道理比文本更强——内联就是几万 token。
    - **光栅图片（png/jpeg/gif/webp 四种）**：**原生 image block 照旧 + 一条只读路径
      说明**。**不要改成纯路径**：图片有 vision 通道，退化成「先 Read 一次再看图」要
      多花一轮，而且部分模型的 Read 图片效果还不如原生 vision。**白名单只认那四种**
      （CLI 的 `ImageMediaType`）：svg/bmp/tiff 走路径引用，塞进原生块会被上游拒。
      dsh 的注释把这条讲透了——文件必须投影成文本是因为 *"no provider receives file
      blocks natively"*，图片相反。
      那条路径说明的措辞有一处**刻意不抄 dsh**：它写「may be resized or re-encoded /
      source dimensions may differ」，因为它存的是归一化副本；我们存的是**逐字节原样**，
      抄过来就是让模型怀疑自己看到的图与磁盘上的不是同一张。另外必须写明
      「你已经看到这张图了，别再 Read 一遍看它」——不写的话模型会多跑一轮去读它已经
      看过的东西。
    发送时 `decodeAttachments` 把字节存进 `attachstore`，再建一个 `files/<sha>/<原名>`
    的硬链接。建别名失败或存储没启用时**静默退回内联**：给一个读不到的路径比多花
    几个 token 糟得多。模型要能 Read 到那条路径，所以会话启动时要把
    `attachments/files` 加进 `--add-dir`（`manager.SetAddDirs` → `process.Options.AddDirs`），
    否则沙箱拦下或每读一次弹审批。
  - **回放侧三种形态都要认**（`normalize/user.ts`）：`FILE_BLOCK_RE`（旧的内联
    `<file name=…>`）、`FILE_HANDLE_RE`（新的路径引用）、`IMAGE_HANDLE_RE`（图片旁注）。
    只认新的，旧对话里那几行内联全文会被当成用户说的话铺在气泡里；**图片旁注必须整段
    忽略**——图片已经在气泡里画出来了，再补一行「附件：a.png」是重复信息，而那段是给
    模型看的英文说明，显示给用户只会让人莫名其妙。
  - **发出去的附件不能释放字节**（这条最容易漏，后果也最重）。两种附件寿命不同：
    图片/PDF 内联进消息，发完字节就没用了；**文本的路径进了消息正文，与转录同寿**。
    所以发送时 `persistFiles([], files, sendKey, true)` 传 `keepBytes`，前端**不 Unref**；
    同时后端在 `decodeAttachments` 里调 `attachstore.Pin` 给文本类登记一个
    `sent:<会话 id>` 的永久引用。
    踩过两次，症状都很隐蔽：
    - 早先发送时一视同仁 `Unref`，而当时后端只 `Put("")` 不登记引用 → 发出去的文本
      附件**在索引里消失**，`files/` 里留下一个硬链接数从 2 变 1 的孤儿文件：
      设置页看不到它、`DeleteOrphans` 的判据（`Refs` 为空）也扫不到它，永久占空间
      又谁都清不掉，而消息里那条路径已经 404。
    - `removeObjects` 只删 blob 不删 `files/` 里的别名 → 显式删除之后别名还在，
      同样变成谁都清不掉的孤儿。现在它按 `<root>/files/<前2位>/<sha>/` **整个目录删**。
    **`DeleteOrphans`（清理草稿附件）靠 `len(Refs)==0` 判，所以带 `sent:` 的天然安全**；
    设置页的显式删除（`Delete`）仍能删——那是用户主动说「这份我不要了」。
  - **上传进度走 XHR，不是 `apiFetch`**（对齐 dsh 的 `FileCard`）：`fetch` 没有上传进度事件，
    只有 `XMLHttpRequest.upload.onprogress` 能给。所以 `uploadDraftAttachment` **只在传了
    `onProgress` 时才走 XHR**，不带进度仍走 `apiFetch`——鉴权头与非 2xx 的处理必须两条路一致。
    进度状态放在 `Composer` 的 `uploadProgress`（`附件 id → {loaded,total}`），**不要塞进
    `PendingAttachment`**：那是会写进草稿清单与服务端的持久形状，进度是瞬时 UI 状态。
    分母用 `attachment.size`，不用 `event.total`（后者在部分浏览器里是 0）。
- **输入框里「不属于草稿」的其余状态，切换时必须清掉**：`draftKey` 一变，`Composer` 除了重读正文与
  附件，还要 `setFileError(null)` / `setPreviewId(null)`。曾经连附件也一起清（因为那时草稿只存正文），
  在 A 里粘贴的一张截图会跟着切到 B，点发送发到一个完全不相干的对话里（用户报的「粘贴的图片草稿在
  切换任意对话时都在输入框」）。现在附件按对话存了，但**清空仍然要做**——它保证「A 的图绝不出现在 B」，
  填回来的是 B 自己那份。
- **后端要认「result 之后的 init」**：那条 init 意味着 CLI 自己在跑新一轮，`session` 里
  `protocol.IsTurnInit` + `resultAt`（`TurnHandoffWindow`）把它标回 busy。不认的话界面会在整轮里
  显示空闲（发送按钮而不是中断按钮），待发送队列也会被提前放出去。
- **`task_notification` 一到就要标回 busy，不能等后面那条 init**：后台任务（子代理 /
  后台命令 / MCP 调用）跑完会开一轮新的，帧序是
  `task_notification → background_tasks_changed → 新 init → 唤醒轮的正文 → result`
  （实测 2.1.330）。**上一轮那条 result 早把状态标成 ready 了**，而 init 晚好几帧才到；
  中间这段空档 `running=false`，前端的 `turnSpans` 就把**唤醒轮已经吐出来的正文**当成
  收尾——思考与工具被折进「已完成」那一行，等 init 到了又铺开。用户看到的就是
  「子代理回报唤醒之后，主任务的思考过程又被收起了」（截图复现过）。
  所以 `session` 在 `protocol.IsTaskNotificationOf(raw, "completed", "failed")` 且当前是
  `StateReady` 时立刻 `setState(StateBusy)`。
  **只认 `completed` / `failed` 这两种**：只有它们真的会让 CLI 开一轮去回答那个回报。
  `stopped` **不能算**——它来自 `stop_task`（用户点停止）与「上个会话残留任务」的补发，
  实测 2.1.337 两种都只发 `task_updated` / `task_notification` / `background_tasks_changed`，
  **没有新 init、没有正文、没有 result**；推进 busy 之后没有任何东西来收尾，状态永久卡在
  busy（计时器一直走、停止键一直在，只能重启进程）。外部 kill 进程走的是 `failed`。
  `killed` 只出现在 `task_updated.patch` 里、从不出现在 `task_notification`，列进去是条死条件。
  **`task_progress` / `task_updated` 同样不算**：把它们当成新一轮开始，等待子代理的那一整段
  都会被算成「正在跑」，收起行永远不出现（`TestTaskProgressDoesNotMarkBusy`、
  `TestTaskNotificationStoppedDoesNotMarkBusy` 钉住这两条）。
  这和上一条是同一个 bug 的两半：**状态必须在「新一轮实际开始」的那一刻就翻**，
  晚一帧前端就会把中间那段真空期误判成收尾。

