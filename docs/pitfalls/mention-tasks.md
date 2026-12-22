# @ 文件引用与任务清单

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 输入框 `@` 文件引用（`lib/mention.ts` + `GET /api/fs/complete`）

- **语法与 DSH 的 file-reference grammar 同一套**：`@` 只在行首或空白之后才触发
  （`user@example.com` 不弹菜单）；路径含空格写成 `@"my file.ts"`；目录引用以 `/` 结尾，
  引号**故意保持打开**（`@"my dir/`），这样 Tab 还能继续往下钻。规则全部在
  `frontend/src/lib/mention.ts`（纯函数、有单测），组件里不要再手写一套正则。
- **模式判定在后端**（`fsapi.Root.Complete`）：查询里出现过 `/` 就只列那一层
  （`src/co` → 列 `src/` 并按 `co` 过滤）；否则在工作区内做有界遍历（`completeMaxEntries`
  8000 条预算）按名字/路径模糊打分。两种模式都跳过 `node_modules`/`dist`/`build` 等目录
  （`completeSkipDirs`，与 DSH 同一份名单）和隐藏项（查询本身以 `.` 开头时才显示），
  **不跟随符号链接**、不离开工作区。目录不存在/越界时回空候选而不是错误——用户还在打字。
- **选中的值就是正文里的 `@相对路径`**：补全只索引路径，不读文件内容——内容仍留给模型
  用 Read 工具去读。别为了「省一次工具调用」把正文塞进上下文。
- **键盘必须先被菜单仲裁**（`useMention.handleKey`）：`Tab` = 进入目录（唯一的下钻手势，
  触屏点行尾的 `Tab` 提示），`Enter` = 引用，`↑↓` = 选候选，`Esc` = 关菜单。
  少一步就会变成「Tab 把焦点移走」「Enter 把半截 `@查询` 直接发出去」。候选还在路上
  （loading）时不许插入上一轮的行；`Esc` 关掉的 token 不能因为重渲染又弹回来。
- **`/` 指令补全与 `+ → 指令` 是同一份 `commands`，`/` 侧不许截断**：两个入口看到不同
  集合时，用户会以为某条指令不存在（曾经 `.slice(0, 8)`，日志里 `/deep-research`、
  `/design-sync` 这些只在 `+` 菜单里）。匹配与排序在 `lib/commands.matchCommands`
  （前缀命中优先于子串命中；空查询给全部），键盘仲裁在 `Composer.handleCommandKey`：
  `↑↓` 选、`Enter` 填入、`Esc` 只关这一次。语法判定是「**整条正文**就是 `/名字`」——
  敲出空格就不再是补全，那已经是在发指令了，菜单必须让位。
  高亮按**名字**记而不是下标（敲字会让列表变短，下标一挪就落到别的指令上），
  候选变多超过一屏时同样要 `scrollIntoView({block:"nearest"})` 跟随。
  **那条 `scrollIntoView` 的 effect 依赖只许是 `highlight`**：`rows` 每渲染一次都可能是
  新数组（`ChatPane` 现算 `visibleCommands()`，`matchCommands` 再 `map` 一层），把它放进
  依赖就等于「上层一重渲染就把高亮行滚到中间」。同理 `Composer` 里「候选变了回第一行」
  的依赖是 `suggestionRows.map(c => c.name).join("\n")` 这个**内容签名**，不是数组引用——
  曾经按引用做依赖，思维链每来一帧就把正翻着的菜单弹回顶部一次（用户报的现象）。
  列表**只许纵向滚**：`overflow-y-auto` 单独写时另一轴被 CSS 算成 `auto`，长参数提示
  一超宽就整块横着滚，必须显式 `overflow-x-hidden`；指令名 `shrink-0` 不截断，
  参数提示与说明 `min-w-0 truncate` 吃剩余宽度。
- **CLI 自己的内部命令不进菜单**（`lib/commands.userCommands`）：`initialize` 回包里的
  `commands` 会带上 CLI 标了 `isHidden: true` 的那些——2.1.329 实测有
  `__remote-workflow`（描述写着 "server-launched sessions only"）。它们只该由服务端
  下发的会话调用，用户在这边敲出来做的是另一件事。按 CLI 自己的分界 `__` 前缀过滤，
  不维护第二份名单（那份清单随版本漂移）。`/` 与 `+ → 指令` **两个入口都走它**。
- **内置指令只显示本部署白名单，技能继续现读**（`lib/commands.visibleCommands`）：
  `initialize` 回包会报几十条内置命令（2.1.337 实测 52 条），绝大多数对这个部署没意义
  （cloud 会话 / design / plugin 作者工具 / workflow 脚本），而且**清单随版本漂移**。
  界面已经自带专门入口的东西不该在这里重复：模型与推理档位有胶囊、改名有自动标题、
  MCP / 配置 / 插件有设置页。白名单是四条——`compact` / `context` / `usage` / `goal`。
  前三条实测是 **CLI 本地处理**（不发模型请求、不写盘、不换会话 id、不改 manager meta），
  且界面上没有等价入口（`/context` 的价值是**归因**：谁在吃上下文，底栏的用量只给总数）。
  `goal` 是**唯一的例外**（会话级 Stop hook，每轮都发请求），收它只因为界面上没有等价
  入口，且必须配 `GoalRow` 那份状态渲染——理由见本节末尾那条。
  **明确排除**：`clear`（换会话 id，走 `session.replaced` 那条长链路）、
  `init`（生成 `CLAUDE.md`；CLI 只在**项目没有 CLAUDE.md 时**才把 `AGENTS.md` 当项目指令
  加载——本仓库正是这种布局，一敲就让那 21KB 约定失效）、`model`/`effort`（有胶囊；
  且 `/model` 只改 CLI 进程，manager 的 `metas[id].Model` 不跟着变，`refreshSessions`
  之后界面退回旧值）、`rename`（自动标题接管）。
  **技能不能静态化**：那 8 条来自 `~/.claude/skills` 等磁盘目录，用户装删就变。
  极简模式（`--bare`）下一律为空——CLI 本身就不报命令、技能也不加载。
- **没有 CLI 进程时，技能用磁盘兜底**（`visibleCommands(cliCommands, minimal, diskSkills)`）：
  `commands` 来自 `initialize` 回包，而进程**只在发消息时起**（见 store 的
  `openConversation`），于是新对话页和刚打开的历史对话上 `init` 是空的——菜单只剩白名单那几条
  内置，用户会以为技能丢了（实测截图报的就是这个）。兜底数据来自 `GET /api/skills`
  （后端 `internal/skills`，与「设置 → 技能」同一个接口，已过 `authorizedCwd`），
  store 按 cwd 缓存在 `diskSkills[cwd]`，`ChatPane` 只在 `init === undefined` 时拉一次。
  **判据是 `cliCommands` 是否 `undefined`，不是空数组**：`undefined` = 还没有回包，
  `[]` = CLI 说了「一条都没有」（极简模式、或技能被 `skillOverrides` 全关掉）——
  后者拿磁盘去补就是列出点不动的行。`diskSkillCommands` 跳过 `invalid` 条目、
  按名字去重（个人 / `synced` / 项目三处可能撞名）、**不带 `builtin`**（否则会被
  分进「指令」组）。插件技能与 MCP 提示词只有 CLI 知道，兜底阶段会缺——这是有意的，
  稀有性换「不列出点不动的东西」。
- **菜单里「指令」在上、「技能」在下**（`sortCommands`，与 DSH 一致）：
  白名单那几条是日常高频操作，技能是磁盘上装出来的一大批、名字还常带前缀
  （`vue-` / `vercel-`），反过来时第一屏全是技能，`/compact` 反而要往下翻。
  行首的图标与中文短名也按这条分：白名单那**四条**各有一枚专属图标（`compact` / `context` /
  `usage` / `goal`，技能统一一颗星，见 `components/chat/commandIcons.tsx`），
  短名也是四条——「压缩 / 上下文 / 用量 / 目标」（`labels.commandLabel`；英文界面返回空，
  那一面 `/compact` 本身就是英文）。**加新白名单项要三处一起加**：图标、短名、`COMMAND_LABELS`。
  **不要给技能猜中文短名**：名字来自磁盘、随时装删，硬编一张映射表必然过期，
  而且「vue-best-practices → Vue 最佳实践」这类臆造只会比原名更难认。
- **`COMMAND_LABELS` 要跟得上 CLI 的命令集**：`/` 菜单列全量之后，没收录的命令会露出
  CLI 的英文长句（`Use this skill to configure the Claude Code harness via setti…`）。
  2.1.329 实测的完整命令名可以直接从二进制里捞：
  `strings claude | grep -oE '\{type:"(local|local-jsx|prompt)",name:"[a-z0-9-]+"'`，
  再与 `COMMAND_LABELS` 的 key 做差集。**仍然只补语义确定的**——不确定就留空回落原文
  （见 `COMMAND_LABELS` 上方那段注释）。
- **「从飞牛选择」只在飞牛宿主里出现**（与 `+` 菜单同一个宿主选择器 `pickUserFile`）：
  判定是 `lib/fnos.canPickFnos`（在宿主内 **且** 不是 TCP 直连端口通道，与页头
  「在飞牛打开工作区」同一条规则）——不在宿主里时这一行不摆，摆了也只会得到
  「当前不在飞牛宿主中」。图片/PDF 仍走 `/api/fs/host-file` 转附件，其余类型写成
  `@绝对路径` 并**顶掉**用户敲下的 `@查询`。这一行与查询无关，候选没回来时也能点。
  **它在第一行，但不抢默认高亮**：有工作区候选时高亮第一个候选（敲完 `@` 回车是引用
  第一个文件，不该把用户带进文件选择器），一条候选都没有时才轮到它；↑↓ 移到哪一行，
  `MentionMenu` 就把那一行 `scrollIntoView({block:"nearest"})` 带进视野——列表有
  `max-h-56`，不跟随滚动时键盘能选到看不见的行。
- **Esc 只关「这一次」补全，不是关掉这个位置上的 `@`**：`dismissed` 记的是 token
  （`start:end:quoted:query`），删掉 `@` 再敲一次会得到完全相同的 tokenKey——所以
  token 一消失（`mentionAt` 返回 undefined）就要把 `dismissed` 清掉，否则再敲 `@`
  永远打不开，只能刷新页面（踩过）。
- 接口 `GET /api/fs/complete?cwd=&q=&limit=` 必须挂 `s.authed` 并过 `authorizedCwd`，
  与 `/api/fs/tree` 同一条围栏；前端请求在 `useAppStore.completePaths`（带 `AbortSignal`，
  下一个按键到来时取消上一次）。

## 任务清单 / 长期任务（`lib/tasks.ts` + Tasks API）

- **Tasks API 在较新版本上默认是关的**：2.1.233 起，除了老模型（`claude-opus-4-7` 及更早）
  之外，`CLAUDE_CODE_ENABLE_TODO_TOOLS` 不为真时 `TaskCreate`/`TaskUpdate`/`TaskList`/
  `TaskGet` 与 `TodoWrite` **都不出现在 tools 里**（实测 2.1.327：不加变量时模型看到的
  工具名单里一个都没有，加 `=1` 才出现）。
- **时间线关闭时由 `ccweb` MCP 的 `todo_write` 接管任务清单**：CLI 内置 Task 工具是
  deferred 的（见下节实测），模型基本不会主动用，所以 `cmd/ccweb/mcpccweb.go` 在
  `ccweb` 这个 alwaysLoad 服务里提供了一个 `todo_write`（整份快照，入参形状与
  `TodoWrite` 相同：`todos: [{content, status, activeForm}]`）。`manager.sessionToolRules`
  是唯一判定入口：时间线未接管且 `mcp__ccweb__todo_write` 在 allow 里时，把它保留在
  allow、把 CLI 内置 `TodoWrite`/`Task*` 放进 `--disallowedTools`，并让 manager 注入
  `CCWEB_TODO_WRITE=1`（`mcp-ccweb` 据此把它加进 `tools/list` 与 instructions）。
  只有 `ccweb` MCP 被用户停用 / 未注册时才回退旧路径（`CLAUDE_CODE_ENABLE_TODO_TOOLS=1`
  + 预放行 `TaskCreate/Get/List/Update`）。**不要同时开两套**：快照替换与增量 upsert
  会互相覆盖。`todo_write` 不落盘——事实来源是转录里的 tool_use 入参（同 `present_files`）。
- **旧路径（CLI Tasks API）的任务落盘**在 `$CCWEB_CLAUDE_HOME/.claude/tasks/<listId>/<id>.json`，
  `listId` 默认是会话 cwd 的净化路径（`[^a-zA-Z0-9_-]` → `-`），所以同一工作区的多条
  对话共享一份；`CLAUDE_CODE_TASK_LIST_ID` 可以钉死它。带 `blocks`/`blockedBy` 依赖。
- **面板从消息流现算，不读那些文件**（`frontend/src/lib/tasks.ts`，纯函数 + 单测）：
  面板要回答的是「这条对话在做什么」，回放转录拿到的也是同一批 tool 消息；
  读磁盘会把别的对话留下的任务一起翻出来。结果文案按 CLI 自己的格式解析
  （`Task #<id> created successfully`、`Updated task #<id> …`、TaskList 的
  `#1 [pending] 标题 [blocked by #1]`），`tool_use_result` 的结构化字段
  （`taskId` / `statusChange.to`）优先。`TodoWrite` 与 `mcp__ccweb__todo_write` 都是
  整份快照，出现就替换列表。
- **面板默认收起**（`components/chat/TaskPanel`，对齐 DSH）：标题只报图标 + 数量
  「已完成 · 进行中 · 待完成」（那一档为 0 就不出现），展开才是清单。行内状态标记用
  `StateDot`（进行中是转圈的进度环，与侧栏对话行 / 子代理 / 顶栏同一套语言），并且
  每行**另带一句状态文字**——10px 的圆点在浅色下「进行中」与「待完成」同直径、只差
  颜色，靠颜色认状态不行。**完成项不划线**：灰字 + 对勾已经区分得开，划线会让一屏
  已完成的任务看着像被作废。
- **卡片**：Tasks API 四条与 `TodoWrite` / `mcp__ccweb__todo_write` 都在
  `components/tools/TaskCards.tsx` 注册了专属卡（`ToolCardHost`）：`todo_write` 把
  `todos` 快照画成任务行（标题带项数、正文有状态汇总与进行中 `activeForm`），
  **不要退回 `GenericCard` 的 JSON 代码块**；紧凑行不再重复挂 `[N]` 摘要。
- **已完成项只保留本轮刚完成的**（对齐 DSH 的 `todos` 投影）：
  「刚做完的这一轮留着看结果，下一轮开始就清场」。**未完成的项一直留着**（坑库把这
  份清单定位成长期任务；照搬 DSH 的清空会直接丢任务）。
  - **「完成于第几轮」只记状态变成 completed 的那一刻**，不是看见 completed 就记：
    `TaskList` / `TaskGet` 会把早就完成的任务原样再报一遍，按当前轮号覆盖的话，
    第 3 轮随手查一次清单就能把第 1 轮做完的老任务翻回面板上（审查时抓到，有回归测试）。
- **`in_progress` 必须有收场条件，否则永远转圈**（`tasks.taskDisplayEntries`）。
  实测：模型把任务设成 in_progress 之后**很多情况下不会**再回来改成 completed——
  本仓库自己那一轮的 #1 / #3 在第 1、2 轮设成 in_progress，之后 14 轮没动过，
  面板永远写着「2 进行中」、两行圆点一直转（用户报的原话：跨轮的任务清单还在转圈）。
- **DSH 为什么不会这样：它走整表快照，不是它更聪明**。
  `@deepseek-ai/dsh-tool-todo/lib/index.js` 的 `sessionProjections.register` 是：
  ```js
  apply: (state, event) => {
    if (event.type === "todo/write") return event.data.todos;
    if (event.type === "turn/start") return null;   // 开轮即清空
    return state;
  }
  ```
  而 `todo_write` 的入参说明是「The COMPLETE task list, replacing any previous list」——
  模型每轮必须重写整张表，于是上一轮没收尾的 in_progress 在下一轮开头整体消失。
  （所以 DSH 的残留只可能出现在「这一轮已经 `todo_write` 过、但这轮还没结束」的窗口里。）
- **我们不能照搬「整份置空」**：ccweb 用增量 upsert（`TaskCreate` 只增不减、也不会被
  重发），整份清空等于把用户剩下的任务直接删掉。补的收场条件是**只降级展示**：
  `taskEntries` 保持忠实投影（模型最后说过什么就报什么），`taskDisplayEntries` 再把
  「最后一次被 task 工具写到之后又开过轮、却仍停在 in_progress」的那些降级成待完成。
  - 本轮设的 in_progress 照常转圈；本轮又被 `TaskUpdate` / `TaskGet` 认领过的恢复转圈。
  - 拿不到「最后写到是哪一轮」的记录（TaskList 快照补出来的、老数据）时**不动**：
    宁可继续转圈，也不要把真在跑的任务画成没在跑。
  - **别把这条下沉到 `taskEntries`**：那一层是「CLI 说了什么」的投影，一旦在那里
    改状态，任何拿它做别的用途的地方（以后要导出清单、要算依赖）都会读到假数据。
- **已删任务会被并发的 TaskList 复活**：删除与 `TaskList` 常在同一批 `tool_use` 里
  并发发出，先于删除执行的那次快照仍带着该任务、结果却后到，逐行 upsert 就把它写回来
  （实测转录里 #4 一直挂在面板上）。解法是记一份已删 id 的墓碑，三条写入路径都跳过它。
  **不要改成「按快照剪枝」**——并发建出的任务可能晚于快照执行，那会反过来误删。

### 为什么「模型基本不用任务清单」（实测 2.1.337，别重复试）

现象：362 份转录里 173 份有工具调用，**只有 2 份用过任务工具**，还都是用户明确
要求「测试任务清单」时。换 deepseek / glm / 混元三个模型都一样。

- **根因是 CLI 的延迟工具机制（`shouldDefer`），不是我们的配置**。四个任务工具都在
  会话开头那条 `deferred_tools_delta` 里，`addedLines` **只有裸名字、没有描述**
  （17 个：Cron 系 + DesignSync + Enter/ExitPlanMode + Enter/ExitWorktree + Monitor +
  NotebookEdit + PushNotification + SendMessage + TaskCreate/Get/List/Stop/Update）。
  模型必须主动 `ToolSearch` 才能拿到 schema。看到「TaskCreate」四个字，它不会联想到
  「我该用它规划多步骤任务」。
- **`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` 是必要的、但只管「存在」**。`cwe()` 的门是
  `模型在白名单里 || 变量为真`；白名单 `uKi` 全是 Anthropic 官方模型
  （claude-opus-4-7 及更早、sonnet-4-5/4-6、haiku-4-5）。跑中转模型时全靠这个变量。
- **四条「让它不 defer」的路都试过，全不通**（别再试）：
  - `settings.non_deferrable_builtins`（`h$()` 里那条用户可配的来源）：实测 delta 仍 17 条；
  - `--tools` 显式点名任务工具：**不改变 defer 名单**，而且会把工具集限死成点名的那几个；
  - `tengu_shiny_stardust`（`$zd()`）：服务端 feature gate，本地改不了；
  - `--allowedTools`：只影响审批，与 defer 无关。
- **极简模式（`--bare`）永远没有任务清单**：它的工具集合是封闭的，`--tools` /
  `--allowedTools` 都补不进去（`process.go` 的 `Minimal` 注释里早就记了，这次复核仍然成立）。
- **`--append-system-prompt` 强制提示也无效**：实测 10 轮（无提示 5 + 硬提示「三步以上
  必须先 ToolSearch 再 TaskCreate」5），**建清单 0/10**。提示确实送达了（用
  `CODEWORD_MARKER_ZZZ99` 标记在请求体里搜到 3 次），是模型判断「这点事直接做更快」。
- **唯一有效的是用户明说**。要求「用任务清单来做」，三个模型都立刻
  `ToolSearch → TaskCreate`，15 条任务全部建成。
- **只改提示词绕不过上面这条**；现在改走 `ccweb` MCP 的 alwaysLoad `todo_write`
  （见本节开头），schema 一开始就在上下文里、不经过 defer。是否真的会让模型主动使用
  仍要看实测——旧的内置 Task 工具与 `--append-system-prompt` 都失败过。
- **全量 `--tools` 的代价**（顺带实测，供参考）：无工具 3,509 tok、只有 Bash 5,193、
  全量 28 个 11,381——**每个工具约 1,700 tok 前缀**，且不解决 defer。别为这个改代码。

- **任务清单工具预放行**（`mcp__ccweb__todo_write` 在 `ccwebAllowedTools`；回退到
  CLI 内置任务工具时那四个在 `manager.sessionToolRules` 里放进 `--allowedTools`）：一轮里
  可能被改写十几次，落进审批面板就是十几张卡，用户会先放弃这个能力；它们不碰工作区。
- **`/goal` 是另一套东西**：它是 session 级的 prompt Stop hook（每轮结束由一个独立的小模型
  判定条件是否满足），状态写在转录的 attachment 消息里
  （`{type:"attachment", attachment:{type:"goal_status", met, sentinel, condition}}`），
  达成时的条目另带 `iterations`/`durationMs`/`tokens`。
  - **stream-json 不下发 attachment，也不下发 `stop_hook_summary`**（实测 2.1.337：
    `--input-format stream-json --output-format stream-json` 跑 `/goal`，输出里
    `type: "attachment"` **一条都没有**，判定成功那轮也没有；`stop_hook_summary` 同
    待遇——**带 `--include-hook-events` 也一样没有**。SDK 的 `SDKMessage` 联合类型里
    也没有这两档。所以「目标已达成」与「停止检查失败」都只能靠磁盘转录
    （下面那条「回合结束时补读」就是为此）。实时那一轮界面上看到的是 CLI 的本地命令
    回执（`assistant` 帧带 `local_command_source`，正文 `Goal set: …`，**要丢掉**）。
    **别为了「实时也要有」去猜**——真实来源就是磁盘转录，其余都是编的。
  - **回合结束时补读一次，别等刷新**（`store/useAppStore.attachTailGoal` →
    `lib/transcript.tailGoalItems`）。判定结果恰好写在回合彻底结束那一刻（转录里紧跟
    最后一条 assistant、与 `stop_hook_summary` 同毫秒），所以挂在 `isTurnResult`
    那个时机上、与 `locateRows` 并排。不补的话「目标已达成」横幅**刷新之后才出现**
    （用户实测截图报的就是这个）。
    后端走 `GET /api/history/goal-tail`（`history.TailGoalStatuses`），**只读文件尾部
    512KB**、从后往前收 `isTailOnlyRow` 认可的两种行（非 sentinel 的 `goal_status`、
    带 `hookErrors` 的 `stop_hook_summary`）；**不要改用 `LoadTranscript`**——
    那个扫整份转录（20k 行 / 16MB）并解每一行的 JSON，每轮调一次太重。
    按「条件 + 结论 + 时刻」去重——判定失败会连续写好几条（CLI 退避重试），逐条
    接上去会刷出一串一样的横幅。
  - **`sentinel` 行里的 `met` 不是「达没达成」**：CLI 的哨兵构造函数是
    `XGn(met, cond)`，`met` 那个位置的含义是「这个目标还算不算数」（读取方 `JGn`
    正是 `if(met || failed) return null`）。所以：
    - `{met:false, sentinel:true}` = 设目标；
    - `{met:true, sentinel:true}` = **`/goal clear` 写的**（`ezn` 复用 `XGn(!0, cond)`）。
      按 `met` 念成「已达成」是彻头彻尾的假话。
  - **三种判定结果都要接**（CLI 二进制里哨兵之外只有两个写入点）：未达成
    （`met:false` + `reason`，Stop hook 判定）、达成（`met:true` + `iterations`/
    `durationMs`/`tokens`）、不可能达成（`met:false, failed:true`，CLI 随后清掉目标，
    这条就是收尾）。`reason` 要显示——它是「为什么没达成」的唯一解释。
    文案三档见 `model.goalLabel`。
  - **哨兵行是「设 / 清目标」的回执，不渲染**（`transcriptRows.goalRowWorthShowing`
    挡掉；CLI 自己的 TUI 也是 `if(a.sentinel){return null}`）。它只在设 / 清那一刻写
    一条（九份真实转录里每份恰好一条），不是每轮刷新。
  - **实时流里那条 `Goal set: …` 是 CLI 的命令回执，要丢掉**（`applyAssistant`：
    `local_command_source` 命中 `isLocalCommandEcho` 就整帧跳过）。实测它是一条
    `assistant` 帧、`model: "<synthetic>"`、正文就是回执本体；不挡的话界面上多出一条
    模型"说的" `Goal set: …`，而且**刷新后消失**（转录里它写成 `system/local_command`，
    被 `applySystem` 丢掉）——用户实测截图报的就是这个。
  - **`/goal <条件>` 的包装行必须还原成用户气泡**（`transcriptRows.USER_INPUT_COMMANDS`
    → `applyUser`）。CLI 把**所有**斜杠命令都写成 `<command-name>/x</command-name>` +
    `<command-args>` 的 user 行，`isLocalCommandEcho` 原本把它们整条丢掉——对 `/model`
    是对的（有等价入口、敲它没信息量），对 `/goal <条件>` 是错的：**条件原文是用户写的，
    别处一个字都没有**。丢掉之后刷新页面，整条对话以横幅开头、用户的提问凭空消失
    （实测截图报的「刷新前有气泡没横幅，刷新后有横幅没气泡」就是这个）。名单只收
    `/goal`，别顺手加 `/compact` / `/clear`——那会让界面上多出一条按下去什么都没发生的
    气泡。这类行同时要算**一轮的开始**（`isPromptRow`），否则这一轮的耗时并进上一轮。
  - **后端 `history` 也要这份名单**（`history.userInputCommands` + `userInputCommandText`，
    前端 `USER_INPUT_COMMANDS` 的镜像，**两边都要改**）。`summarize` 的标题口径是
    「首条 user 行的正文」，`titleEligibleUserText` 是 every-prompt 的标题输入；这两处
    都先过 `isLocalCommandEcho`，所以 `/goal …` 包装行会被整条丢掉。只修前端的话，
    刷新后侧栏标题来自后端那个**空串**，而自动标题只要失败一次（实测 2.1.337 + 中转：
    `title output reached max_tokens`、5 秒超时各出现过）就没有兜底——`conversationTitle`
    拿到「有消息、没标题」就显示「未命名」，而刷新前用的是本地气泡，两边对不上。
    实测 2026-12-06：两条 `/goal 找1篇新闻` 的对话在侧栏一条显示原文、一条「未命名」。
    `history/preview.go`（悬浮预览的用户一栏）同一个坑，三处共用 `userInputCommandText`。
  - 前端 `lib/transcriptRows.goalStatusOf` → `normalize/index.ts` 的 `attachment` 分支 →
    （回放）/ `lib/transcript.tailGoalItems`（回合结束补读）→
    `GoalItem` → `components/chat/GoalRow`（一行状态条，**不折叠、不切回合**：
    `isTurnHead` 不认它，否则每轮都会多出一条「你」的分隔）。
  - **后端回放要放行**：`history.LoadTranscript` 的 `switch meta.Type` 只认
    `user`/`assistant`/`system`/`result`，`attachment` 落进 `default` 就被丢掉，
    刷新后状态条消失。`goal_status` 在 switch 之前单独放行（`TestLoadTranscriptKeepsGoalStatus`）。
  - **`goal` 进了 `PINNED_COMMANDS`**，但它**不满足「CLI 本地处理」那条入选判据**（会真的
    发请求、花 token）。收它的理由只有「界面上没有等价入口」。
  - **判定器经常回不出合法 JSON**（实测 2.1.337：全库 8 次带错误的
    `stop_hook_summary` 全在设了目标的会话里，`preventedContinuation: false`，也就是
    **一次都没拦住**）。原因不在 ccweb：判定器是个小模型，CLI 要求它只回
    `{"ok": bool, "reason": str}`，回了空 / 散文 / 截断的 JSON 就先换模型重试
    （`tengu_hook_next_model`），全失败才写这条汇总。
  - **判定失败不会清掉目标**：CLI 把它记成 `{kind:"retry", cause:"goal_check"}` 并退避
    重试；清掉目标只有「判定器说不可能达成」（`failed:true`）那条路。
  - **界面措辞**：`normalize/system.ts` 对 `stop_hook_summary` 里的
    `JSON validation failed` / `Schema validation failed` 单独一套人话（「停止检查
    失败…这一轮的条件检查没有生效…目标不会因此丢失」），原始 zod 报错挪进
    `SystemItem.title` 只给悬停看。**不要断言「一定是 goal」**——`/goal` 注册的就是
    一条普通的 `{type:"prompt", prompt:条件}` Stop hook（CLI 的 `n9a`），用户自己在
    settings 里配的 prompt hook 形态完全相同。

