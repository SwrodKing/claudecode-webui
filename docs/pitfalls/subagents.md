# 子代理

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 子代理（Agent / Task 工具）

- **`context: fork` 的技能也是一个正经子代理**（CLI 2.1.351+）：`Skill` 工具
  （`toolUseResult.status === "forked"`）由 CLI 跑成 `task_type: local_agent` 的子代理，
  转录照样落在 `subagents/agent-<id>.jsonl`，实时帧带 `parent_tool_use_id` / `agent_id`。
  但它的 **`.meta.json` 不带 `toolUseId` / `description` / `finished`**，主转录里也没有
  Agent 工具调用——三条链路必须各补一处，缺一条就出症状：
  - **实时**：`system/task_started` 的 `tool_use_id` 就是那次 `Skill` 调用的 id，
    `applyTaskEvent` 按它把 `subagent` 折到 `Skill` 卡片上（描述是 `/code-review`）；
  - **回放**：`Skill` 的 tool_result 带结构化 `toolUseResult`
    `{status:"forked", agentId, commandName, success}`（实时帧是 snake_case
    `tool_use_result`），`normalize.user.ts` 走 `forkedSkillSubagent` 把它挂回 `Skill`
    卡片并标 `taskType: "local_agent"`；后端 `agentCalls.observeToolResult` 同样读它，
    写 `SubagentState` 的 `tool_use_id` / `description` / `agent_id` / `status`
    （`mergeAgentCalls` 要能按 `agentId` 匹配——meta 里没有 toolUseId）。
    不认它的话，后端 `seedMissingSubagents` 会多补一张「创建子智能体 子代理」假卡
    （状态「已停止」、耗时 00:00），而且因为 `ts` 落在页尾/时间轴最底看起来像刚发起的；
    `settleSubagents` 因此也要允许 `Skill` 卡片按 `tool_use_id` 认领运行中的状态；
  - **运行中刷新**：磁盘上连 tool_result 都还没有，唯一线索是会话的
    `LiveTasks()`（`task_id ↔ tool_use_id`）。网关 `/api/history/transcript` 与
    `/api/history/subagent-usage` 用 `withLiveSubagents` 把 `local_agent` 实时任务
    补进 `subagents[]`（ambient 也算——forked skill 的 task_started 带 `ambient:true`），
    前端按 `tool_use_id` 挂回 `Skill` 卡。
  - **用量**：forked skill **一条 `task_progress` 都不发**（实测 2.1.352 走完整个
    循环只有 task_started / task_notification，结束通知也没有 usage），转发帧在这个
    中转上 usage 也是 0。所以运行期间靠 `useSubagentUsagePoll` 每 4 秒拉一次
    `/api/history/subagent-usage`（后端扫 `subagents/`，mtime+size 缓存），复用
    `settleSubagents` 的累计口径；`Skill` 卡片本身也用 `AgentActivity` 显示用量与
    「查看对话」（`GenericCard` 不能因为它是兜底卡就丢掉子代理入口）。
  - **结果里的 findings JSON 要渲染成卡片**：code-review 的产出是一整段 JSON 数组
    （`{file, line, summary, failure_scenario, severity}`），模型经常不写围栏。
    `lib/cliTools.findingsFromResultText` / `parseFindingsValue` 认出这个形状后，
    子代理面板（`Markdown` 的裸 JSON / ```json 围栏）与主对话的 `Skill` 结果卡片
    （`GenericBody`）都走 `FindingsList`（与 `ReportFindings` 卡片同一份）——
    严重度徽标 + 可点开的 `file:line` + 摘要 + 折叠的触发场景；普通 JSON 仍是代码块。
    见过 76 行 JSON 在手机上横向滚的截图，别再退回整块 `pre`（`ToolFileRow` 与
    `Collapsible` 都在 `FindingsList` 里，改样式只改这一处）。
- **子代理的对话不在主转录里**：主 jsonl 没有 sidechain 行，claude 单独写
  `<project>/<session>/subagents/agent-<agentId>.jsonl`（嵌套子代理再深一层，
  目前只读直接子级）。「查看子代理对话」只能走这条旁路（`history.LoadSubagentTranscript`）。
- **实时状态来自 `system/task_*`**（2.1.325 实测）：`task_started` 带 task_id /
  tool_use_id / description / subagent_type / spawn_depth / is_backgrounded；
  `task_updated` 只有 task_id + patch（如 `patch.status`）；`task_notification` 带
  status / summary / usage / output_file。**task_id 就是 agentId**。
- **回放只能靠 tool_result**：主转录里没有 task_* 行，Agent 的 tool_result 文本带着
  `agentId: …` 与 `<usage>subagent_tokens / tool_uses / duration_ms</usage>`，
  `subagentFromResult` 从这里补状态、用量与「查看对话」的入口。
- **重启后子代理的用量与收尾时刻从它自己的转录恢复**：后台子代理的 usage 只在 stdout
  的 `system/task_notification` 里，而写进主转录的 `<task-notification>` **不带
  `<usage>`**（CLI 的模板只有 task-id / tool-use-id / task-type / output-file / status /
  summary）——回放时它整条丢了。`history.subagentStates` 因此读两样，**来源不同、口径也不同**：
  ① 尾部 64KB 拿「最后一次请求」的 `tokens` 与最后一行的 `timestamp`（`ended_at`）；
  ② **整份扫**（`subagentTotalTokens`，按路径 + mtime + size 缓存）拿累计的
  `total_tokens`。后者才是界面上要报的「消耗」，前者只是「最后一次请求的窗口有多大」。
  只读尾部是不够的：累计值必须看完整份文件。
  前端 `settleSubagents` 补进 `usage.consumedTokens` / `subagent.endedAt`；单次口径的
  `usage.totalTokens` 仍然只在卡片完全没有 usage 时才补（进度帧 / 结束通知更权威）。
  **不要拿后台子代理的 `doneAt` 当结束时刻**：那是启动回执到达的时刻，差值是 0 秒
  （截图复现过「0s」）；`subagentElapsed` 对 `background` 条目在没有 `endedAt` 时
  宁可不显示。恢复出来的 usage 只有 token 数，`toolUses` / `durationMs` 可以缺，
  界面不能拿 0 补齐。
  **恢复出来的 `endedAt` 三个消费方共用**（`lib/subagents.endedElapsed`）：页头列表的
  运行时间、工具卡片的「N tokens · 02:30」、执行轨迹里那条子代理泳道的收边。
  漏掉任何一处，同一个子代理就会在两个地方给出不同的说法（轨迹里甚至只剩一根线）。
- **`<task-notification>` 是「新的一轮」，不能整条丢掉**（`WakeItem`）：CLI 自己就这么记
  ——真实转录里 `turnPosition` 在每次通知处都递增 `turnIndex`、而 `promptIndex` 不变
  （实测一份转录里 `prompt=2` 下依次是 `turn=2 human → turn=3 通知 → turn=4 通知 →
  turn=5 通知 → turn=6 human`）。以前把它折进卡片后整条丢弃，于是「主任务先收尾等子代理」
  的那一段与后面每次唤醒**被并成一整轮**，界面上就是三个症状：等待期间已经挂上
  `已完成`（并把思考收起）、子代理回报后又重新铺开（收起行忽隐忽现）、中间那段过渡正文
  的用量（`本轮 26.7K tok`）留在旧轮的收起行下面，`已完成，用时` 报的是几次唤醒的和
  （实测 10 分 16 秒 vs 真实的 3 分 49 秒）。
  现在留一条 `wake` Item：**它开一轮，但不是用户气泡**（渲染成气泡就是一坨 XML）。
  渲染成一条「轮次触发条」（`components/chat/WakeRow`，对齐 DSH 的 `turn-trigger`：
  图标 + 一句人话 + 时刻，点开才看通知原文）。
  **所有按轮切分的地方都必须用 `model.isTurnHead`**（`turns.turnsOf` /
  `process.turnSpans` / `hiddenReplyIds` / `normalize.turnsFromTranscript` /
  `ChatPane` 的轮数与计时行起点；后端 `history.isTurnStartRow` 是同一判据的另一份镜像），
  各写一遍必然漂移——
  漏了哪一处就是「底栏写着 1 轮、收起行却有 4 条」。
  **它不参与标题与摘要**：`labels.sessionTitle`/`conversationTitle` 只认 user，
  `SubagentPanel` 的派发消息只取开头的 user 条目——唤醒条不能成为会话标题。
  `trace` 的轮 prompt 与 `sessionExport` 用它的人话标签（`model.wakeLabel`），
  导出**不写通知原文**（那是子代理的整份报告）。
- **实时流里没有那条 `<task-notification>` user 行，`wake` 必须由 `system/task_notification` 造**
  （实测 2.1.330）：整份 stdout 里 `<task-notification>` 一次都不出现——它只在磁盘转录里
  （CLI 写 jsonl 时注入）。实时的信号是 **`system/task_notification`** 那条 system 帧
  （`task_id` / `tool_use_id` / `status` / `summary` / `usage`），帧序是
  `task_notification → 新 init → 唤醒轮的正文 → result`。
  只在转录回放里造 wake、实时不造，症状就是「那块『子代理已完成』刷新之后才出现，
  轮次计数也是刷新后才 +1」——两条路径必须各自造同一种 Item（`applyTaskEvent` 与
  `applyTaskNotification`）。
  两处 `summary` 的含义**不一样**：转录里是 `Agent "名字" finished` 模板，实时帧里是
  **子代理的报告全文**（几千字）。实时那条要先截到第一行前 40 字再交给 `wakeLabel`，
  别把整份报告塞进 Item 常驻内存。
  实时那条也没有通知原文（CLI 没发），`WakeItem.text` 留空串，`WakeRow` 据
  `text.trim() !== ""` 决定给不给展开箭头——否则点开是个空框，像坏了。
  **`task_notification` 不再是「纯结构化字段、不产生消息项」**：它确实不再另造一条气泡，
  但会**多出一条 `wake`**。写单测时 `toHaveLength(1)` 要改成 2。
- **回合进行中的通知不造任何消息项**（踩过并三次截图复现）：
  CLI 在回合**进行中**收到通知时会把它**吸收进当前回合**——转录里 `queue-operation` 的
  `remove` 记的就是 `reason: "absorbed_mid_turn"`（全库实测 **52/52 条通知全是这个**），
  它不切轮、不递增 `turnPosition.turnIndex`，而且**不写那条 `<task-notification>` user
  行**（只留一条 `queued_command` attachment，我们不渲染）。
  所以两条路径的判据不同、各管一段：
  - **实时**（`applyTaskEvent`）没有 `turnPosition` 可看，只能按「这一轮此刻收尾了没有」
    判（`lib/turnBounds.turnSettledByResult`）；没收尾就 `return folded`，**一条 Item 都不造**。
    逐条一律按轮首造的话，正在跑的一轮被**从中间劈开**：前半截判收尾（「已完成，用时
    11 分 36 秒」其实只跑了前面一小段）、后半截带着这条通知重新开始，思考过程横跨两条轮。
  - **这条判据只有一份，在 `lib/turnBounds.ts`**（`lastTurnStart` /
    `handoffResult` / `turnSettledByResult`）：`normalize/task.ts`、`stampTurnUsage`、
    `lib/process.turnSpans` 三处共用。**别在任何一处再写一遍**——它曾经各写一遍，
    而 `normalize/task.ts` 那份写错了两处，界面上就是「插话之前起的后台命令在插话之后
    回报时，冒出一条灰条并把整轮切成两段，刷新后又消失」（截图复现过）：
    - **倒序扫描取错了 `lastActivity`**：每遇到一条「有内容」的项都重新赋值、没有
      `break`，循环结束时留下的是**下标最小**那条，于是 `lastResult > lastActivity`
      几乎恒真——「同一轮里 result 落在中间、后面又跑了正文/工具」从来没被挡住，
      全靠后面那道「前台工具还挂着」兜。而任务卡（`task: true`）又被明确排除在
      那道判据之外（见下一条），两条防线一起漏。现在改成**正序在 `[start, end)` 里
      取两条下标**，与 `turnSpans` 逐字同口径。
    - **往前找轮头会穿过插话气泡**：`isTurnHead` 对 `interjected` 返回 false（这是
      对的，插话不切轮），于是插话打断本轮的**交棒 `result`**（`queued_turn_count:1`）
      被当成「本轮收尾」。现在 `turnSettledByResult` 让 `handoffResult` 一票。
  - `turnSettledByResult` **不能只看「最后一条内容之后有没有 result」**（用户截图报过：
    一轮还没跑完界面就以为它结束了并切了轮，刷新之后又正常——因为转录里没有那条通知行）。
    CLI 2.1.332 对**前台**命令（一条普通的 `npx vitest run`）也会发 `task_*`，
    那种通知正好落在「这一轮刚发过一条 result、但前台工具还没返回」的缝里。所以还要
    看**有没有前台工具卡还挂着**（`doneAt` 未回填）：任务卡（`Agent` / 后台 `Bash`）
    永远没有 `doneAt`（tool_result 只是启动回执），必须排除，否则 wake 一条都造不出来。
    判「是不是任务卡」看 `ToolItem.task`（建卡片时按工具名 + 入参算一次），
    **不能用 `subagent` 字段**——这条通知正要挂上去，取决于传进来的是折叠前还是
    折叠后的列表（`applyTaskEvent` 因此把 `out` 而不是 `folded` 传给
    `turnSettledByResult`）。
    **这一层扫描必须限制在本轮之内**（`lastTurnStart`）：历史轮里很容易留下一张永远
    拿不到 `doneAt` 的前台卡——最常见的来源是用户按「停止」中断了一轮，那条
    `tool_use` 的 `tool_result` 再也不会来。扫整份消息流的话，这一张卡会把这之后
    **每一次**通知都压住，界面上再也造不出唤醒条，而刷新之后又正常（转录回放走的是
    `applyTaskNotification`，不经过这条判据）——「刷新就消失/出现」这类症状的典型形状。
  - **转录回放**（`applyTaskNotification`）读得到 user 行就说明它确实开了一轮，
    不用再判——被吸收的那种在磁盘上压根没有这一行。
  **轮内那种一律不渲染，后台操作与子代理都一样**。试过两版折中，都被用户当场指出来：
  ① 统一造一条轮首横条 → 截图里三条只剩「已完成」的带壳横条连排；
  ② 只给子代理造一条轻盈的「轮内一行」→ 截图里过程中间仍横着
  「子代理…已完成」，而且它刷新后会消失。
  **「刷新会自动消失的东西」就是不该在实时流里造出来的东西**——这是最硬的判据。
  它要说的信息在别处都有：`folded` 已经把 status / usage / summary 折进那张工具卡片
  （过程里就是「运行命令 … / 完成」那一行）、子代理还能点开看对话、页头的
  「后台操作 N」「子智能体 N」在它跑着的时候一直都在。再插一行是同句话的第三遍。
- **实时与回放的触发条必须是同一句话**（`normalize.wakeSummaryFor`，踩过并截图复现）：
  同一条通知，两边拿到的 `summary` 完全不同——
  **转录里** CLI 写的是 `Agent "名字" finished` / `Background command "…" completed`
  模板，名字就在引号里；**实时帧**对后台子代理**常常是空串**（二进制里是
  `summary: o?.summary ?? ""`），偶尔是几千字的报告全文。
  所以实时侧「按原样摆 summary」的结果是只有一句「已完成」，
  刷新之后才变成「子代理「Background sleep test」已完成」。
  修法：实时侧按**与回放同一种模板形状**从卡片补出来——名字取
  `sub.description → Agent 的 tool_use 入参 description → sub.type`。
  **入参那一档不能少**：后台子代理可能一条 `task_started` 都没有（由 Agent 的
  `tool_use` 直接起），那时卡片上没有 `description`，只有入参有；而转录回放读的
  也正是入参（`subagentEntries` 同一套兜底），两边才对得上。
  **MCP 调用再退一档到工具名自己**（`mcp__<服务>__<工具>` → `<服务>/<工具>`）：
  它的入参是 `{url}` 之类、本来就没有 description，而回放那份 summary 带着
  `(ccweb-web/web_fetch)`。少了这一档，同一条任务实时只剩一句「已完成」、
  刷新之后才出现名字。**MCP 与后台命令的模板不能混用**——落到后台命令那一档会
  写成「后台命令「ccweb-web/web_fetch」已完成」。
  **状态词表实时与回放必须是同一张**（`normalize.NOTIFY_STATUS`）：后台命令被
  TaskStop 杀掉时实时帧给的是 `killed`，只认 completed/failed/running/stopped
  的话它被当成「认不出」保留旧值——卡片停在「运行中」、触发条说「已返回」，
  刷新之后（回放路径认这张表）才变成「已停止」。
  改这条链路时先看 `normalize.test.ts` 里「实时与转录回放给出同一行标签」那条用例：
  它同时跑两条路径、断言 `wakeLabel` 相等——只改一边就会红。
- **`wakeLabel` 的角色词按 `<summary>` 的模板给，不能写死「子代理」**（同一张截图）：
  CLI 的模板实测只有这几种——`Agent "名字" finished` / `Background command "…" completed
  (exit code 0)` / `Background agent "…" didn't finish` / `Background shell command …` /
  `Agent "…" was stopped by Claude`。后台命令跑完却写「子代理「cd /tmp &&…」已完成」，
  用户会去找一个并不存在的子代理。`lib/model.wakeKind` 分出
  agent / background-agent / command / **mcp** / other（`MCP task <id> (<工具名>)
  completed.` 单独一档——它既不是子代理也不是 shell 后台命令，落到 other 就只剩一句
  「已完成」），`wakeLabel` 与 `WakeRow` 的图标都按它走
  （**不要用 `summary.includes("Agent")`**：`Background agent` 是小写 a，认不出来）。
  摘不出引号里的名字时（`Background shell command didn't finish…`）**只说
  「角色 + 状态」**，整句英文留给 `WakeRow` 的 `title` 悬停——以前会截成
  「子代理Background shell command didn't…已停止」，半截英文挂在中文里。
  **实时侧拼模板时角色词也必须按 `taskType` 给**（`normalize.wakeSummaryFor`，用户
  截图指出过）：`taskType` 是「子代理 / 后台命令」的**唯一**判据，`background`
  （`is_backgrounded`）分不开这两类——一条 `run_in_background` 的 Bash 会被写成
  「子代理「跑全部前端测试」已完成」，用户会去找一个并不存在的子代理。
  判定统一走 `model.isSubagentTask`（`backgroundTasks` 用的是同一份，两边不能各写一遍）。
  **`task_type` 不只有 `task_started` 才带**：前台命令可能根本没有 `task_started`，
  只发一条 `task_notification`，`task_type` 就挂在那一条上——`applyTaskEvent` 的
  notification 分支因此也要读它，否则只能按「缺 taskType = 子代理」兜底。
- **子代理自己的转录里每一行都是 `isSidechain: true`**：`applyCLI` 默认丢掉 sidechain
  （主消息流要丢），回放子代理对话必须传 `{sidechain:true}`——漏了的话面板显示
  「子代理还没有输出」，重启后才能复现（实时走的是 `subagentItems`，不经过这条过滤）。
- **子代理的正文要靠 `--forward-subagent-text` 才有**（不带时只有任务事件与最终报告）。
  这个参数只有较新版本才有，`manager.supportsFlag` 用 `claude --help` 探测一次并按二进制
  路径缓存——**不要无条件加到 `process.Args`**，旧版本会因为未知参数直接起不来。
- 打开后子代理帧带 `parent_tool_use_id` + `agent_id`，store 用 `subagentFrame` 把它们分流到
  `subagentItems[sid][agentId]`：既不能进主消息流（和过滤 sidechain 是同一类问题），
  也不能污染主会话的用量统计。
  **但实时转发是残缺的，转录才是完整的**（`lib/subagents.mergeSubagentChat`，别改回二选一）：
  `--forward-subagent-text` 自己的说明写着「words are sent only just ahead of the next call
  of their response, and only if that call is sent」，**推理块默认完全不发**
  （`Also left out are what it was told, its reasoning`）。实测一个 5 条命令的子代理：
  转发过来 6 条（1 思考 + 5 工具），转录 8 条（同一份 + 4 段过渡正文 + 最终报告）；
  用户那份审查子代理的转录里 116 次工具调用配 95 块思考，转发帧里一块思考都没有。
  所以面板**以转录为骨架**（它完整、有序、带真实时间戳），把实时那份里转录还没有的
  条目按出现顺序补在后面；判「有没有」只按内容（工具按 `tool_use_id`、正文/思考按文本），
  **不比时间戳**（实时是到达时刻、转录是落盘时刻，同一句话能差很远）。
  以前是二选一，两个方向都丢东西：跑着时丢掉转录里那些没被转发的思考（「思维过程部分
  丢失」）、收尾那一刻又因为转录还没写完而丢掉实时已经收到的尾巴（「最终回答要刷新才
  显示」）。
  **收尾那一刻转录可能还没写完**（实测 `task_notification` 到达时读同一份
  `agent-*.jsonl`，末条正文长度是 0，0.5 秒后才是 1274 字符），所以
  `SubagentPanel` 在 `running` 由真变假时补拉一次转录并**带退避重试**（3 次、400ms）：
  不重试就会把刚结束这一刻钉在一份比实时还少的转录上。
  **派发任务的那条消息只存在于旁路转录里**：prompt 是主会话那条 Agent `tool_use` 的
  入参，不会出现在子代理自己的 stdout 上。合并时转录是骨架，它天然在最前面；
  实时流自己**开头**带了同样多的 user 条目时不再补那几条（子代理中途收到的 user 帧
  不算派发消息，不能跟着吞）。
- **子代理自己发起的任务不能进主消息流**（`applyTaskEvent` 的 `owned_by_subagent`，
  实测 2.1.334）：子代理内部跑一条稍久的 Bash（6 秒就够）时，CLI 同样发一套
  `task_started` / `task_notification`，帧上带 `owned_by_subagent: true` 与
  `parent_task_id`，`tool_use_id` 指向**子代理里那次 tool_use**。那条 tool_use 属于
  子代理桶、永远不在主消息流里，于是按 tool_use_id 找不到卡片 → 走「先造一张占位卡」
  的分支 → 主对话里凭空长出几行「创建子智能体 Quantify title size…」，点开是空的
  （用户截图报的「子代理的运行命令以步骤显示在主对话中」）。
  **位置靠不上**：system 帧不带 `parent_tool_use_id`（实测一律 null），判据只能用 CLI
  自己给的 `owned_by_subagent`。这些帧也**不进转录**，所以刷新之后会自己消失——
  又一个「刷新就消失 = 不该在实时流里造出来」的例子。
- **子代理面板的「在不在跑」必须自己传，不能用主会话的状态**（`MessageList` 的
  `running` prop）：主任务把活交给后台子代理之后，主会话往往已经 `ready`。按主会话去判
  「最后一条内容之后没有 result」的话，子代理那一整轮会被当成已结束收起来——收起行写着
  「已完成」、思考过程看不见，而它其实正在干活（截图复现过：主对话已经正常了，右栏还是
  收着的）。真源是**主消息流里那张 Agent 卡片**的 `subagent.status`（实时的 `task_*` 与
  回放的 `<task-notification>` / `settleSubagents` 都折在它上面）；卡片不存在时按
  「不在跑」算——历史对话里点开的子代理本来就已经结束了。
- **侧栏那一行的「还在跑」也不是主会话状态**：主任务收尾之后 `state` 就是 `ready`，
  而子代理还在干活——只看状态的侧栏会显示「空闲」，运行中的转圈永远不出现（用户报的
  「主对话已停止，子代理还在跑，左边的转圈没有出现」）。计数来自后端
  `session.ActivityCounts()`（`local_agent` → agents，其余 → jobs，`ambient` 不算），
  随列表下发、变化时推系统通道单行 `conversation.agents`，前端判据在
  `lib/conversations.conversationRunning`。**`live` 也不能用来判**：子代理跑在主会话
  的同一个进程里。详见 [conversations-sync.md](./conversations-sync.md) 那条。
- **子代理卡片的状态只认 `subagent.status`，不看 `item.result`**（`lib/subagents`
  的 `subagentStatusOf`）：后台子代理的 `tool_result` 只是**启动回执**
  （`Async agent launched successfully.` + `agentId:`，没有 `<usage>`），非空只说明
  「已经起来了」。按 result 判会让卡片在刚出现的那一刻写上「完成」，而它其实正在跑
  （截图复现过）。缺 `subagent` 时按「运行中」算——拿不到结论时宁可留着进行中，也不
  给一个骗人的绿点；这与 `settleSubagents` 只把 running 收成 stopped 是同一条口径。
  四种状态各有一句：运行中 / 完成 / 失败 / 已停止，`ToolShell.toolStatus` 与
  `AgentCard` 共用这一份判定（以前两处各写一遍，回放路径上就漏掉了）。
- **`tool_progress` 只更新卡片的已跑秒数**（`ToolItem.progress`），不产生新消息；
  `task_progress` 更新运行中的用量与一行摘要，状态保持 running。
- **子代理里的审批带 `agent_id`**（实测 2.1.325 的 `can_use_tool` 不带
  `parent_tool_use_id`）：`protocol.PermissionRequest.AgentID` 必须保留，
  审批面板据此标「来自子代理 X」并能跳过去。丢掉它，用户就分不清是谁在申请权限。
- **页头的「子智能体 N」从消息流现算**（`lib/subagents.ts` 的 `subagentEntries`），
  不额外存一份状态；点开列表用 `showSubagent` 打开右侧栏标签。
- **列表第二行只摆「有区分度」的子代理类型**（`subagents.subagentTypeLabel`）：
  跑完时那一行的内容是 `sub.type` 回落，而实测全库 165 条 Agent 调用里 **157 条都是
  `general-purpose`**（唯一另一档是 8 条 `fork`）。把它摆在每一行下面等于每行重复一遍
  同样的五个字母——用户报的原话是「任务结束后还会显示 general-purpose 这种没意义的步骤」。
  所以默认档返回 `undefined`，那一行只剩标题与右侧指标（token / 耗时）；
  `fork` 之类照常显示。三处共用这一个判定：页头列表、`AgentCard` 副标题、
  右栏子代理面板的副标题——**别在别处再写一遍 `general-purpose` 的白名单**，
  以后 CLI 真的加了 `Explore` / `Plan`，它们应当自动露出来而不是被同一条黑名单吃掉。
  运行中那一档不受影响：它显示的是「此刻在做什么」（`subagentProgressLine`）。
- **后台子代理（`run_in_background`）的状态有两条独立来源，缺一不可**：
  ① `tool_result` 只是一条**启动回执**（`Async agent launched successfully.` + `agentId:`，
  **没有 `<usage>`**）——它必须判成 `running`。早先「有 agentId 就算 completed」，
  于是卡片一出现就是绿点，「运行中转圈」那一档永远看不到（截图复现过）。
  ② 真正的结论随 `<task-notification>` 到达，而那条通知**同时是转录里唯一的一份**
  （主 jsonl 没有 `system/task_*` 行，实测整份转录里一条 system 都没有）。所以
  `isTaskNotification` 不能把它直接丢掉，要先 `applyTaskNotification` 折进卡片
  （`<status>` → status、`<summary>`、`<usage>`，按 `tool-use-id` 匹配、回落 `<task-id>`；
  `killed`/`stopped`/`cancelled` 记成 `stopped` 而不是失败），**再看它开不开新一轮**：
  只有 `completed` / `failed`（以及认不出 status 的）才留一条 `wake` 并切轮；
  `stopped` **只折状态、不留任何消息项、不切轮**（`normalize/task.ts` 那句
  `if (status === "stopped" && !opensTurn(t)) return folded`，同口径在
  `transcriptRows.opensTurn` 与后端推进 busy 的那处）。留了就会凭空多出一个
  「后台命令已停止」的唤醒框，刷新之后又消失。
  少了这一步，回放历史时那条子代理永远停在「运行中」。
  **通知在转录里不是 user 行，是 `attachment/queued_command`，而且 `prompt` 是字符串**
  （2026-12 实测 2.1.337，用户报「刷新后三个后台子代理全变成已停止」）：
  ```json
  {"type":"attachment","attachment":{"type":"queued_command",
   "prompt":"<task-notification>\n<task-id>…", "source_uuid":"…"}}
  ```
  而**插话**用的也是同一种 attachment，只是 `prompt` 是 `[{type:"text",text:…}]` 数组。
  所以 `transcriptRows.queuedCommandOf` **两种形态都要认**：只认数组时，
  `applyCLI` 的 attachment 分支会把它当成「既不是插话也不是 goal」整条丢掉 →
  卡片停在 `running` → 再由 `settleSubagents` 收成「已停止」。判据是内容
  （`isTaskNotification`）而不是形状：通知绝不能画成用户气泡。
  **实时流没有这个坑**（那条路走 `system/task_*`），所以症状只出现在刷新之后。
  回归：`normalize.test.ts` 的「字符串形态的 queued_command」两条用例。
  **这种形态的通知不能造 `wake`**（`applyCLI` 传 `absorbed: true`）：CLI 只在
  「回合进行中收到、并进当前回合」时才写这条 attachment（`queue-operation` 的 `remove`
  记 `reason: "absorbed_mid_turn"`），**不写 `<task-notification>` user 行**；真开了新轮的
  一定有一条 user 行。全库实测：168 条 attachment 通知与 82 条 user 行通知的 task-id
  **零重叠**，attachment 那 168 条全部是 absorbed。回放路径无条件造 wake 的话，正在跑的
  一轮会被从中间劈开：前半截挂上「已完成，用时 N 分 N 秒」、后半截带着「这条通知唤醒了
  本轮」重新开始——而这一轮明明还在跑（用户截图报的就是这个）。这与实时路径按
  `turnSettledByResult` 判、轮内一条都不造是**同一个规则的两份镜像**，两边对不上的表现
  就是「刷新之后轮次结构变了」。
  **同步子代理不受影响**：它的 tool_result 带 `<usage>`，照旧判完成。
  ③ **被中断（TaskStop）的子代理连通知都不写**——上面那条 `<task-notification>`
  只在子代理**自己跑完**时才产生。所以重开对话后它们既没有结论、也没有通知，
  会永远停在 `running`（截图复现过：页头上被杀掉的几条一直在转圈）。
  真源有两处，**取或**：
  ① `subagents/agent-<id>.meta.json` 的 **`finished`**——claude 正常收尾时写；
  ② **转录尾部**（`history.subagentEnded`）——被打断时 claude 既不写 `finished`
  也不写通知，只在转录末尾留一条合成的 `[Request interrupted by user]` /
  `… for tool use`；assistant 的 `stop_reason: "end_turn"` 同样算收尾。
  **只看 meta 会漏掉全部被中断的**（第一版就踩了，截图里还剩一个在转圈）。
  `subagentEnded` 只读文件尾部 64KB，不把整份子代理转录（几百 KB）读进内存；
  `tool_use` 中的 `stop_reason` 不算收尾（它只是在等工具返回）。
  链路：`history.LoadTranscript` 汇总后随转录以 `subagents[]`
  （`agent_id` / `tool_use_id` / `finished`）下发 →
  前端 `itemsFromTranscript` 调 `normalize.settleSubagents` 结算。
  **只把 `running` 收成 `stopped`**：`finished` 只说明「结束了」，不说明成功——
  能拿到通知的早被 `applyTaskNotification` 标成 completed/failed/stopped 了，
  轮到这里的一定是「结束了但没通知」，记成完成就是给用户一个骗人的绿点。
  **卡片上还没有 `subagent` 时也要补一份**（用户截图报的三个症状是同一个根因）：
  运行中的子代理，`subagent` 只可能来自实时 `task_*` 帧（重进前端时早过去了）与
  Agent 的 `tool_result`（**子代理结束才写进转录**）。所以重进前端、子代理还在跑时，
  回放到那张卡时它身上什么都没有，而「子智能体 N」计数（`subagentEntries`）、
  「查看对话」（`sub?.agentId`）、「停止」（`sub?.taskId`）、用量（`sub?.usage`）
  **全都读 `subagent`**——于是整块一起消失，直到子代理吐出下一帧才突然出现，
  而且累计用量从 0 重新算（`accumulateConsumed` 的 `prev.usage` 是空的）。
  补身份只认 `isAgentTool(it.name)`：`states` 是按子代理转录枚举的，凭 `tool_use_id`
  认领一张普通 Bash 卡等于给后台命令凭空造一个子代理。
  **打开对话时也要拉一次**（`openConversation` 的 `loadTranscript` 之后
  `void refreshSubagentUsage(id)`，放在 `finally` 里——转录为空也可能有子代理在跑）：
  只在回合结束时拉的话，重进前端要等到子代理干完活才有身份与用量。
  读 meta 是 best-effort：目录不存在、单个文件坏掉都只跳过那一条，
  不能让整份转录读不出来。
- **列表左侧的状态标记复用 `common/StateDot`**（`TopBar.SUBAGENT_DOT`）：运行中是转圈、
  完成是绿点、被中断（`stopped`）是主题色点、失败是红点。四种状态不能都画成同形的圆点
  只靠颜色区分——「还在跑」「跑完了」「被打断了」是三种不同的处境，转圈是界面里
  「进行中」的唯一视觉语言（与侧栏对话行、回合计时器同一套）。
  **页头触发器（子代理图标 + 数量）上不再挂转圈**：它是「本会话有多少个子代理」的入口，
  跟当下跑没跑无关；把进度环摆在图标旁边，页头就多了一处一直转的动画，而真正要看的
  状态在点开的列表里各占一行。`runningSubagents()` 因此只剩单测在用。
- **「子代理」与「后台操作」是两套东西，不能混在一个列表里**（`lib/backgroundTasks.ts`）：
  两者都发 `task_*`、都带 task_id 与 description，但子代理有转录可查看，后台命令
  （`Bash` + `run_in_background`）与 MCP 调用没有——混在一起会让页头列出几十条
  「Run full frontend tests」，把真正的子代理淹掉。
  **判据是 `model.isSubagentTask(taskType, isAgentToolCall)`**：`local_agent` 是子代理，
  其余明确的类型（`local_bash` / `mcp_task` …）归后台操作；**缺 taskType 时看这张卡
  是不是 `Agent` / `Task` 工具起的**，不是就当后台操作。
  三处消费方共用这一份：`backgroundTasks`（归哪个页头列表）、`subagentsOnly`（页头
  「子智能体 N」数几个）、`normalize.wakeSummaryFor`（触发条上写「子代理」还是
  别的角色）——**别用 `background` 代替**，两类都带那个字段。
  - **轨迹泳道是第四处**（`lib/trace.isSubagentCall`）：它曾经写成「卡片带 `subagent`
    就算子代理」，于是 `Bash` + `run_in_background`（实时 `task_started` 折进那张卡的
    `taskType` 是 `local_bash`）在轨迹里占了一条**子代理**泳道、还带一个点开是空的
    「对话」按钮，而刷新之后回放拿不到 `task_*` 行、同一次调用落回工具泳道——
    又一条「实时里造出刷新就消失的东西」。**新增一个「这是不是子代理」的判断时，
    一律走 `isSubagentTask`，不要就地看 `item.subagent` 是否存在**：那个字段的含义
    只是「这张卡有任务状态」，不是「这是子代理」。
  - **缺 taskType 时不再一律当子代理**（用户截图指出过）：实时帧上的 `task_type`
    常常没有，一条被插话挪到后台的 MCP 调用（CLI 的回执是
    `MCP tool "…" was moved to the background as task …`）就会顶着
    「子代理「MCP task …」已完成」出现在界面上，**刷新之后又消失**——因为转录里
    根本没有那一帧，回放路径有 `isAgentTool` 这道闸、实时路径没有。
    用户的原话：「只有能显示在子代理列表里的才是真正的子代理」。现在两条路径同一个
    判据，标签与列表不可能各说各话。MCP 模板单独一档 `wakeKind: "mcp"`
    （「MCP 调用「ccweb-web/web_fetch」已完成」），不再落到 `other` 只剩一句「已完成」。
  - **「是不是任务」在建卡片时算一次**（`ToolItem.task`，判据 `isTaskCall` =
    `Agent`/`Task` 工具名 **或** 入参带 `run_in_background`）。判收尾的
    `turnSettledByResult` 只读这个字段：`applyTaskEvent` 手上没有那次 tool_use 的入参，
    在那里重新算只会算出 `false`，任务卡于是被当成前台卡、永远「还在跑」，wake
    一条都造不出来。
  页头因此有两个独立入口：子智能体（数量徽章，
  点开选对话）与后台操作（终端图标 + 数量，点开可中止）。
  **后台操作只列还在跑的**：它是控制面板不是历史记录，跑完即从列表消失、全跑完后
  入口图标自动隐藏；结束的后台命令仍在正文那张卡片上。
- **页头两个列表都带时长，数据从哪来必须说清楚**（对齐 DSH 的 job list / subagent catalog）：
  - 后台操作行的运行时间由 `BackgroundTaskEntry.startedAt`（工具卡片的 `ts`：实时是
    `tool_use` 到达，回放是转录行的时间戳）与本地时钟算，菜单开着且有任务时每秒跳一次
    （`TopBar.useNow`）。**不要等 `tool_progress` / `task_progress` 报秒数**：它们只在前台
    命令与子代理上稳定出现，后台命令跑着时可能一条都不来，秒数就停在最后一次上报上；
    CLI 的 `usage` 也只在**结束**通知里给，而这块列表只列还在跑的。
  - 点一行**就地展开详情**（`MenuItem.keepOpen` + `expanded` + `detail`，默认折叠、关菜单
    复位、菜单不关）：已运行、工具名、命令原文、进度说明。后台命令没有逐行输出流可看
    （那份在 CLI 的 `output_file` 里），不要摆一个空的「实时输出」框。
  - 子代理行右侧是 token 消耗 + 运行时间（**不带单位、中间不留空格**：`47.2K/2:31`。
    写成 `47.2K tokens / …` 会超出 `hint` 的 42% 宽度，先把运行时间截成「/ 2…」；
    中间那个空格也省掉，因为提示是 `shrink-0` 的，它宽出来的每一像素都是从第二行那句
    「此刻在做什么」里扣的，而那一行（`mcp__ccweb-web__web_fetch · …`）才是要读的内容）。
    菜单宽度因此给 360（不是 300）：`300` 时第二行几乎只剩工具名前缀，手机上尤其明显。
    第二行给「此刻在做什么」（见下面那条「两行进度文字」）。运行中按 `startedAt` 走墙钟、
    结束后优先用 `usage.durationMs`（`lib/subagents.subagentElapsed`）。
  - **报「消耗」必须用累计值，CLI 的 `subagent_tokens` 不是消耗**：它取的是
    **最后一次请求的上下文有多大**（`prompt + output`，2.1.330 的 `wke`/`RZr`）。
    一个跑了很多轮的子代理，上下文每轮都被重新读一遍，两个数差一到两个数量级——
    实测一份 97 次请求的审查子代理：单次 **232K**、累计 **16.4M（70 倍）**。
    以前界面上报那个数，于是「大任务只花了 200 多 K」，看起来像没干活。
    现在的两个字段（`lib/subagents.subagentTokensUsed` 取值）：
    - `usage.totalTokens`：单次口径，**只**在完全没有累计值时才当兜底；
    - `usage.consumedTokens`：累计消耗，三个来源，**以后端扫转录的那份为准**：
      ① **跑着的时候**（磁盘上还没落全）按 `task_progress` 的 `total_tokens` **变化**
      累加（`normalize.accumulateConsumed`）。它是**估算**：CLI 的进度帧只在子代理调用过
      工具之后才发，纯思考的请求一条都不来，那些 token 数不到（实测同一份子代理：
      实时 236K vs 转录真值 252K）。**不能用 `tool_uses` 的增长当「新请求」信号**：
      它是工具调用数（最终通知里的 50/117/118 恰好等于转录里 `tool_use` 块的个数，
      而请求数只有 30/52/59），一条 assistant 消息并行多个工具时同一次请求的多条
      进度帧 `tool_uses` 会涨而 `total_tokens` 不变——按它累加会把一次请求算好几遍，
      实时值偏大、刷新后被真值拉回去（截图 7.4M→6.6M / 4.5M→3.9M）。所以按
      `total_tokens` 是否变化来认新请求：同一请求的多帧不加，新请求总数必然变；
      偶发相邻请求总数相等也只是少估，回合结束时后端真值会补齐；
      ② 后端在**下次读转录**时整份扫出来（`history.subagentTotalTokens`，按路径 +
      mtime + size 缓存；实测 6.6MB / 220 行一次 37ms，命中 0 成本），随
      `SubagentState.total_tokens` 下发；
      ③ `settleSubagents` 把它并进卡片的 `subagent.usage`：**取 `max(现有, 后端)`**。
      后端那份更全（补上纯思考请求）时照常抬上去；反过来，后端扫盘可能还差刚结束的
      那次请求没落盘（毫秒级时差），直接覆盖会让数字在结算/刷新时回缩——累计消耗
      只增不减。全新页面回放时卡片上没有旧估算，直接用后端值。
    **回合结束时前端主动取一次②**（`store.refreshSubagentUsage` →
    `GET /api/history/subagent-usage`，只扫 `subagents/`）：不取的话要等用户刷新页面
    才看得见真值，实时期间一直停在偏小的估算上。**不要为此重读整份主转录**
    （几 MB / 两万行，只为几个 token 数不值得）。
    去重按 `message.id`：流式阶段同一条消息会写多行（每行一个内容块），不去重会算两三倍。
  - **子代理的用量要实时显示，不能只等 `task_progress`**：CLI 的那条进度帧只在子代理
    **调用过工具**之后才发（2.1.330 的发射条件：assistant 消息里带 `tool_use`），一个
    只思考、不调工具的子代理在结束前一条都不来，列表上就只剩时间，token 要等
    `task_notification` 才出现（截图复现过）。所以 store 在
    `--forward-subagent-text` 转发的 assistant 帧上顺手记一份实时单次值
    （`subagentTokens[sid][agentId]`，`lib/usage.messageTokens`），它**只作兜底**：
    不少中转（含本机实测的 `deepseek-v4.1-flash`）转发的 assistant 帧 `usage` 全是 0，
    那条路在真机上经常一个数都没有。
    结束通知里的 `usage` 仍是最权威的一份，回放时回落到 tool_result 的 `<usage>`。
    **它没有累加，也不该累加**：它是「最后一次请求」的单次口径，累计那份走
    `consumedTokens`（见上面「报『消耗』必须用累计值」那条）。
  - **列表那一行的工具名要说中文**：`subagentLastAction` / `subagentProgressLine`
    接受组件传来的 `labelTool`（`toolLabel`），与主流程一致显示「运行命令 · …」
    「网页抓取 · …」。纯函数内联写死短名会让子代理列表里冒出裸 `Bash` / `Read`，
    与主对话的步骤标题对不上（用户报过）。
  - **列表第二行「此刻在做什么」有三份来源，任何一份都不能单独用**
    （`lib/subagents.subagentProgressLine` 决定显示哪份）：
    ① initialize 里开了 `agentProgressSummaries` 之后 CLI 才会生成 `summary`，它
    **要花一次额外的模型请求**（把整份子代理上下文 fork 进摘要请求），而提示词里那句
    "Do not use tools" 在中转上的模型经常不听——实测 2.1.330 + 自建中转，四次尝试全部
    `No new summary: the model called a tool`，`summary` 一个子代理跑到底一条都没有。
    ② `task_progress` 自带的 `description` + `last_tool_name`（存在
    `SubagentInfo.progressText` / `progressTool`）——**但它在 MCP / WebFetch 上根本不动**：
    2.1.330 的进度帧是 `description: tracker.lastActivity?.activityDescription ?? 派发描述`，
    而 `activityDescription` 只有声明了 `getActivityDescription` 的内置工具才产出，
    `mcp__*` 全没有，于是 `description` 每次都回落到**派发任务那句话**；`last_tool_name`
    又只有换了工具名才变，反复调同一个 `mcp__…__web_fetch` 时同样是常量。只认它的话，
    那一行会从派发之后**一直定住到结束**（截图复现过「mcp__ccweb-web__web_fetch ·
    查找一篇新闻」）。所以 `progressText` 与 `sub.description` 相同时按「没更新过」处理，
    不让它顶上去。
    ③ 兜底是**子代理自己转发过来的最后一次工具调用**（`subagentLastAction`：读
    `subagentItems[sid][agentId]`，取最后一个 `tool_use`，摘要走 `toolSummary`；
    MCP 工具名只留 `__` 之后那一段，整串前缀会把摘要挤没）。流式正文不参与——
    半截句子在列表里跳比不动更糟。页头列表（`TopBar`）与工具卡片（`AgentCard`）
    两个消费方都要传这一档，漏一个那一处就还是定住的。
  - **后台 `local_bash` 没有 token 可报**（它不是模型调用），CLI 的 `<task-notification>`
    模板里也只有 task-id / tool-use-id / task-type / output-file / status / summary——
    运行时间只能由我们自己的时钟给。
- **`task_id` 只出现在实时的 `task_started` 里，必须由后端补**：中途连上来的设备只有
  转录回放，拿不到它，界面上「进行中」的条目就发不出 `stop_task`（也是"两台设备数量
  不一致"的来源之一）。`session.Session` 用 `noteTaskEvent` 维护
  `task_id ↔ tool_use_id`（结束的摘掉），`LiveTasks()` 随 `session.snapshot` 的
  `tasks` 下发；前端存在 `useAppStore.liveTasks[sid]`，`backgroundTasks` 按 `tool_use_id`
  回填 task_id 与 description、并用它的 `task_type` 兜底分类（转录回放里没有 taskType）。
  **列表本身仍从消息流现算**，后端只补这张表——不要在 gateway 里再存一份列表。
- **重启后标题会「变成一串 agent id」是踩过的坑**：主转录里没有 `task_started`，
  `subagent.description` 拿不到；但 Agent 的 `tool_use` 入参一直带着 `description` /
  `subagent_type`，`subagentEntries` 必须回落到入参。状态/用量/agentId 则靠 tool_result
  里的 `<usage>` 与 `agentId:` 复原。
- **停止/转后台走控制请求**：`stop_task{task_id}`、`background_tasks{tool_use_id?}`；
  会话进程已被回收时网关返回 409，让前端提示重连，而不是假装停成功。

