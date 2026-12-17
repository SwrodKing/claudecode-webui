# 协议时序与审批链路

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 协议时序

- **先发 `initialize` 才有输出。** 反过来等输出再发 initialize 会死锁到超时。
- **`request_id` 的位置不对称**：`control_request` 在顶层，`control_response` 在
  `response.request_id`。`protocol.Decode` 已处理，改解析逻辑时注意保持。
- **`stdin` 不能关。** 关闭等于结束会话；常驻会话必须用管道逐行写。

## 审批链路

- 不带 `--permission-prompt-tool stdio` → 无 `can_use_tool` 事件；
- 工作目录内的安全命令（如 `echo`）会被**自动放行**，拿它测审批会误判。用
  `rm -rf <工作目录外的路径>` 之类才会触发。
- **「跳过权限」不是普通模式**：`set_permission_mode bypassPermissions` 只在「启动时带了
  `--allow-dangerously-skip-permissions`」的会话里被接受，否则 CLI 回
  `Cannot set permission mode to bypassPermissions because the session was not launched
  with --dangerously-skip-permissions`（实测 2.1.325）。所以 `process.Args` 一直带这个
  **能力开关**（按 `supportsFlag` 探测）：它不会让会话以 bypass 启动——带上它 +
  `--permission-mode default` 时第一轮照常弹审批，切过去之后才自动放行。
- 审批挂起期间进程和内存（约 176 MB）一直占着。长时间等人工的场景应改用
  PreToolUse hook 的 `defer`（会以 `tool_deferred` 退出，决策状态落库），
  当前版本尚未实现。
- **审批卡正文按「入参形状」渲染，不按工具名**（`lib/toolInput.describeToolInput`
  + `components/permission/InputBody`）。这是本节最重要的一条，也是踩过最多次的：
  早期是按工具名写 `switch`（`Bash` → 命令区、`Skill` → 技能区、`ExitPlanMode` →
  Markdown，其余摊 JSON），于是每出现一个会弹审批的新工具都得补一个分支，**漏掉的
  那个在卡片上只剩一块 JSON**——`Read` 的审批就是这样：
  `{ "file_path": "/vol1/…/EmptyHero.tsx" }`，路径被引号包着、长到折成三行。
  工具名是 CLI 的私有约定、会随版本漂移；入参的**形状**才是稳定的。
  现在的口径（纯函数，`toolInput.test.ts` 逐条钉住）：
  - `plan` 长文本 → Markdown；`skill`(+`args`) → 技能名与参数；
  - `command` → 命令区（`CommandSource`，与 `BashCard` 同一套 shellscript 着色）；
    **有 `skill` 时不认 `command`**——那是技能名或斜杠命令，不是 shell 命令；
  - `file_path` / `path` / `notebook_path` → 可点的文件行（`ToolFileRow`，带体积与
    增删行）；`old_string`/`new_string`/`edits`/`new_source`/`content` → 行级 diff；
  - 其余字段按**值的形状**摊：`true` → 胶囊、数字 → 带单位的一句话（`timeout` 毫秒
    换算）、短字符串 → 一行、多行或超长 → 代码块、标量数组 → 一组胶囊、嵌套结构 →
    折叠的 JSON。**认不出的字段一个都不丢**，只是不再整份糊成一块 JSON。
  - `description` 在标题下面已经显示过一次，正文里**整段吃掉**（`Skill` 那份更是
    1000+ 字符的技能说明）；显式 `false` 也不渲染（默认行为，写成胶囊等于假装特别）。
  - `content` 只有在**同时有路径**时才算「这个文件的新内容」：MCP 工具也常有叫
    `content` 的普通字符串参数，单独认它等于凭空造出一个不存在的写入目标。
  **新增工具不需要动这里**。真要加的是「某种新语义」（比如新的多模态入参），
  加的是一条**形状**规则，不是一条工具名分支。
- **附加参数翻成人话，不摊 JSON**（`lib/bashParams`）：Bash 入参里除 `command` /
  `description` 只有 `timeout` / `run_in_background` / `dangerouslyDisableSandbox`
  三个开关（本机 27k 次 Bash 调用实测）。摊 JSON 时那块是 `{ "timeout": 300000 }`
  ——读者得自己换算成 5 分钟，而 `dangerouslyDisableSandbox: true` 真正的含义
  （这条命令要跳出沙箱跑）一个字都没说。所以渲染成三枚胶囊：「超时 5 分」「后台运行」
  「跳出沙箱」（最后一条单独一档琥珀色，它是唯一绕开常规约束的一环）。
  显式 `false` 不产生胶囊——那是默认行为，写成胶囊等于假装这条命令有特别之处。
- **审批卡里的文件路径必须可点**（`ChatPane` 的审批浮层里那两层 context）：
  审批卡挂在 `MessageList` **之外**，而 `ToolCwdContext` 是 `MessageList` 内部提供的。
  浮层那里不自己给 `ToolCwdContext` / `ToolOpenFileContext` 的话，路径只能显示、
  点不动（点了什么都没发生），并且折不成工作区相对路径——`Read` 的审批正是
  「要不要读这个文件」，路径不可点是半残。
- **审批卡必须限高，底栏 `shrink-0`**（`PermissionPanel` 外层 `max-h-[60dvh] flex-col`）：
  卡片挂在 `ChatPane` 的浮层里，浮层自己限高 64dvh。卡片不限高时，正文一长就把它撑到
  浮层之外——浮层滚到底才看得见「允许 / 拒绝」，手机上就是**按钮被挤掉了**（截图复现过）。
  结构固定为「头部 `shrink-0` + 正文 `min-h-0 flex-1 overflow-y-auto` + 底栏 `shrink-0`」。
  `min-h-0` 不能省：没有它 flex 子项的最小高度是内容高度，`overflow-y-auto` 永远不生效。
- **`Skill` 的审批只显示技能名与参数**（`describeToolInput` 的 `skill` 形状 +
  `InputBody` 的 `SkillView`）：
  `Skill` 的入参只有 `{skill, args}`，摊 JSON 是一层壳子；而它的 `description` 是
  **技能清单里那段说明**（实测 `claude-api` 那条 1000+ 字符，一屏放不下）——那是
  「这个技能能干什么」的介绍，不是这次调用要执行什么，**整段不显示**。放行与否看的是
  **技能名**。铺开描述正是下面「按钮被挤掉」的直接成因，别加回来。
- **「始终允许」（`addRules`）整条链路已移除**，后端仍会给这条建议，前端**不渲染、不回包**。
  理由：它写回的是 `Bash(<这条命令>:*)` 这类规则，命令一改就又是另一条规则、照样弹审批
  ——实际没人点，却给每张卡片多一个要判断的按钮。少弹审批的路径是权限档位 / 沙箱 /
  设置里的 Bash 前缀豁免（`settings.BashPrefixes`），那些都是显式配置、可预期。
  **别加回来**：`PermissionPanel.test.tsx` 有一条钉住「给了 addRules 也不渲染、回包里不带
  `updatedPermissions`」。剩下两颗按钮是「允许」`{allow:true}` 与「拒绝」
  `{allow:false,message}`，外加 `setMode` → 「切到 xxx 模式」。
- **审批是会话级状态，不是浏览器本地状态**：`can_use_tool` 会群发给该会话的所有
  连接（多台设备 / 多个标签拿到同一个 `request_id`），而 CLI 只认第一份回包，之后
  不会再发任何东西暗示「这条已经处理完」。所以 `session.forgetPermission` 必须广播
  `permission.resolved{request_id}`，前端据此撤卡片；中断（`Interrupt`）同理，整轮
  审批作废时后端 `clearPermissions` 逐条广播。少了这条事件，别的设备上的卡片会
  永远挂着、一轮里越攒越多（曾经的 bug）。回包之后前端**仍然**本地乐观删除一次，
  事件是给其他连接的。

## 模型提问（`AskUserQuestion`）

- **它走 `can_use_tool`，但不是审批**：官方工具表里 `AskUserQuestion` 的 Permission required 是 **No**。
  前端按 `tool_name` 分流到 `AskUserQuestionPanel`，标题写「模型提问」，不给「切到某模式」
  这颗按钮——它对提问没有语义（`permission_suggestions` 一般是空的）。
- **答案必须放在 `updatedInput` 里**：`{questions: <原样回传>, answers: { [问题原文]: label | label[] }}`。
  只回 `{behavior:"allow"}` 不带 `updatedInput`，模型拿不到任何选择（等于没答）。`response`
  是整卡级的自由回复，带上它 CLI 会用「The user responded: …」替换整份答案——逐题作答时别用。
- **逐题拒绝，不整批作废**：claude 的 answers 是 `{问题原文: label|label[]}`，没有 DSH 那种
  空 `selected: []` 的合法值，所以「这题不答」以**一句占位文本**回给模型
  （`（用户跳过此题，按你的最佳判断继续）`，`lib/askQuestion.ASK_SKIP_*`，按界面语言给），
  模型读得懂、也不用改系统提示词解释「空值是什么意思」。**每题独立**：跳过某一题不影响
  其他题，全跳过也能提交；别把「不回答」做成 `allow:false` 的整批拒绝——那会让人以为只跳过了
  当前这题（踩过）。整批放弃走输入框的「停止」（中断整轮）。
- **提交前自检**：每题必须选一项、写一段非空文本、或明确跳过，否则
  `firstUnanswered` 跳回第一道未处理的题并内联提示，不发回包。
- **推荐项只加徽章、不预选**：`(Recommended)` / `（推荐）` 只是标签，CLI 的 idle 超时只会提交
  「对话框里已选中的」，我们本地的预选它根本拿不到；预选只会让人以为「已经答了」。
- **`askUserQuestionTimeout` 只提示、不改**：默认 `never`（v2.1.200 起，2.1.198/199 曾短暂默认 60s），
  取值 `60s` / `5m` / `10m`，**只在用户级 settings 生效**。后端读
  `$CCWEB_CLAUDE_HOME/.claude/settings.json` 的同名顶层键，经 `/api/info` 的
  `ask_question_timeout` 给前端，卡片上提示「不回答的话 CLI 到点会自己收尾」；ccweb 不替用户改设置。
  它在 stream-json 路径上到底会不会触发、超时用什么答案结算**都未实测**，别当已知行为用。
- **子代理不能提问**（官方限制），卡片因此不处理 agent 归属；`dontAsk`（不询问）模式下
  `canUseTool` 不被调用，提问到不了前端，模型会自己往下走。
- 作答草稿按 `request_id` 存浏览器本地（`lib/askDrafts.ts`）：切对话 / 重载回来还在；
  提交成功、`permission.resolved`、进程结束、中断时清掉，避免下次同 id 的卡片带着过期答案回填。
- **答完之后两层都画**（对齐 DSH 的 `QuestionToolRow` + `question-reply`）：
  ① **过程里留一步**——`AskUserQuestion` 照旧是过程（`isProcessItem` 返回 true），
  简洁档折进组头（组头给「执行了命令并向你提出了问题」，见 `toolCategory` 的 `ask` 类），
  标准/详细档是「提问 · 已回答」这一行，点开是完整的选项卡片（`AskQuestionCard`）；
  ② **正文流里再挂一枚气泡**（`components/tools/AskReplyBubble`）：右对齐 `bg-bubble`，
  题目 + header + 用户给的答案，右下角时间与复制。
  **气泡不是过程，所以它挂在过程块之外**（`MessageList` 的 `repliedAsks`）：整轮收起、
  或者简洁档把组折起来时，步骤跟着藏，气泡照样看得见——那是用户说的话，不是过程。
  **别把这条判成「不是过程」来实现气泡**：那样步骤（以及点开就能看的选项卡片）就没了，
  一轮里相邻的工具调用还会被它劈成两组。**还在等回答 / 被拒 / 结果读不出答案**的那几条
  只有卡片、没有气泡：没有可展示的答案，凭空造一枚气泡等于把结果原文吞掉。
- **`tool_result` 是人话，不是 JSON**（实测 2.1.325 的 `mapToolResultToToolResultBlockParam`）：
  `Your questions have been answered: "问题"="答案", … You can now continue with these answers in mind.`
  有自定义回答时前缀换成 `The user answered: … Read the answers carefully …`，
  一道没选的题写成 `"问题"=(no option selected)`（CLI 的 `JLn="(notes only)"` 是同一场景的另一半）。
  多选是数组被模板插值，于是变成 `A,B`（逗号后没有空格）。`lib/askQuestion.answersFromResult`
  JSON 与人话两种都认，`answersOfQuestions` 再按已知 label 把多选拆回数组。
  **别只留 JSON 那条**：真机数据走人话，只认 JSON 时卡片上所有选项都是未选、答案一个字都不显示。
  **人话解析必须按已知题目锚定**（`"<题目原文>"=`），不能按形状切：CLI 不转义引号，题干
  自带一个 `"` 就会切出伪键（`"Why foo="bar"?"="A"` → 键 ` bar?"`），结果「一道题都没配上」
  却返回非空 map——气泡显示「没有记录到答案」，真正的 `tool_result` 被吞掉。
  锚定后切片的终点是**下一道题的锚点**，答案里带引号也不会连收尾句一起吞。
  `(no option selected)` 与 `(notes only)` 是同一件事（这题没选），都归成 `ASK_NO_SELECTION`；
  一条都配不上就返回 `null`，交回工具卡片原样展示结果。

## CLI 撤回审批（`control_cancel_request`）

- 除了「用户按停止」（走 `Interrupt` → `clearPermissions`），CLI 还会**自己**撤回一张
  `can_use_tool`：另一台设备已经作答、remote worker 接手、或者上游判定这张卡不必再问。
  撤回走的是**另一种帧**：
  `{"type":"control_cancel_request","request_id":"<被撤回的 id>"}`。
- **语义是单向的，不回包**：发送方立刻停止等待并忽略之后到达的同 id `control_response`；
  收到的一方直接当作废。我们回一条 `control_response` 等于在回答一条已经取消的请求。
- `session.handleLine` 认这个类型 → `forgetPermission(request_id)`，复用已有的
  `permission.resolved` 广播链路（多设备撤卡靠的就是它）。**不处理的话，卡片会永远挂着**，
  和 4.2 里记的「多设备卡片永远挂着」是同一类问题的另一半。
- 顺手也收掉我们自己发的、被撤回的控制请求（`pending[id]` 立刻回 error），
  否则那个 `request()` 会一直挂到超时。

## `keep_alive` 必须丢弃

- CLI 在长跑的控制请求期间会周期发 `{"type":"keep_alive"}`（无载荷）。
  它**不能走 default 分支**：那样会被当成一条普通 cli 事件转给前端、并进入重放缓冲
  （`replayMaxEvents=4096`）。几十条心跳足以把真正需要补发的历史挤掉，
  断线重连时就少一段消息。`session.handleLine` 里第一个 case 直接 `return`。

## 别的对话在等审批（跨对话提示）

- **`permission` / `permission.resolved` 只走会话 topic**：只发给订阅了那条对话的连接。
  而「当前打开的不是这条对话」恰恰是最常见的处境——用户切到 B 里干活，A 的回合却卡在
  `can_use_tool` 上。CLI 不会超时，空闲回收也不碰 `busy` 的会话（见 [`4.19.1`](./session-pool.md)），
  不说一声的话，A 会一直挂着，用户要等自己点回去才发现。
- **系统通道推 `session.attention {id, pending}`**（`Server.BroadcastSessionAttention`，
  装配层在 `KindPermission` / `KindPermissionResolved` / `KindClosed` 时调用）：
  条数从会话的挂起表现算（`PendingPermissions`），**不要在闭包里另记一份**——审批的
  到达/回包/撤回/整轮中断各自改那张表，另记必然漂移。`pending=0` 表示「已经不等人了」。
- **列表带上 `pending`**（`conversationEntry.Pending`）：它是「从没打开过的对话」与
  刷新页面之后唯一的来源。前端 `attention` 两处来源缺一不可——列表整份对齐、
  推送实时改一条；列表请求发出之后到达的推送更新，不能被那份（更旧的）快照盖回去
  （`attentionAt` 记每条最近的推送时刻）。
- **前端 `lib/attention` 算「除当前对话外还有谁在等」**，对话区顶部横幅
  （`ChatPane`）与侧栏 `StateDot` 共用这一份口径；两处各算一遍就会「横幅说有、
  侧栏那行没点」。取 `perms` 与 `attention` 的较大值：本地刚点完、推送还在路上时
  宁可多提示一下，也不要把真在等审批的对话藏起来。
- **横幅不是 toast**：审批挂起不会自己结束，提示也必须一直在（toast 几秒就没了）。
  **不做自动跳转**——切走用户正在看的对话是打断，给一个「过去处理」按钮由他决定；
  **不给关闭键**：关掉之后这条事实仍然成立。
- **横幅是「固定文案 + 标题 + 固定文案」三段，只有标题可以被省略**。标题来自首条
  用户消息（`conversationTitle` 截到 48 字），而横幅是单行——整句一起 `truncate` 时
  手机上看到的是「「工作区内修改模式的bash审批还是太多了，工作区内调…」，
  **「等待确认」被标题吃掉了**，横幅变成一句没说完的话（截图复现过）。所以
  `waitingNoticeParts` 把话切成三段，`title` 段 `min-w-0 truncate`、前后两段
  `shrink-0`；固定文案本身也刻意短（「等待确认」而不是「正在等待你的确认」），
  它占的每一像素都是从标题里扣的。`waitingNotice` 只保留给不需要分段排版的调用方。
- **「已结束」不进这条横幅**：完成不需要用户动手，横幅这条通道只留阻塞项；完成未看
  仍然是侧栏那一行的绿点（`doneIds`），两者不要混。
- **`session.attention` 不能交给 `applyEvent` 的 sid 分桶那套**：系统通道的 sid 是空串，
  `permission` 分支会把它写进 `perms[""]`。它自带 `id`，单独一个 case。


- **prompt 的「置忙 / 插话标记」必须早于写 stdin**（`session.prompt`，且整段用
  `promptMu` 串行）：写进管道后 CLI 可能立刻回帧，而读循环在另一个 goroutine。
  反过来会撞两个竞态：① 快速 `result` 先到、当时还是 ready，`setState(ready)` 成了
  no-op，随后 busy 覆盖 → 永久卡 busy；② 插话后 CLI 已产出内容才记序号，最终 result
  被误判成交棒 → 同样永久 busy。写失败要回滚状态与插话标记。
- **`setState` 的迁移与 `session.state` 广播要串行化**（`stateEmitMu`）：只靠
  `stateMu` 保护迁移本身时，A 置 busy、B 置 ready 后可能 B 先广播 ready、A 再广播
  busy，订阅者看到的状态与内部相反。
- **`Close` 要等读循环退出后再清审批并广播 `closed`**：否则 Scanner 缓冲里的残留行
  会继续 `handleLine`，在 closed 之后产出事件甚至把刚清空的审批写回；`handleLine`
  在 `done` 关闭后也要直接返回。
- **审批载荷保留未知字段**：`PermissionRequest.Raw` 带着原始 `request` 对象，
  `permPayload` 把未知键原样合并进转发给前端的载荷（协议新增字段不能丢）。
