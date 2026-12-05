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
  MCP / 配置 / 插件有设置页。白名单只有三条——`compact` / `context` / `usage`，
  都实测是 **CLI 本地处理**（不发模型请求、不写盘、不换会话 id、不改 manager meta），
  且界面上没有等价入口（`/context` 的价值是**归因**：谁在吃上下文，底栏的用量只给总数）。
  **明确排除**：`clear`（换会话 id，走 `session.replaced` 那条长链路）、
  `init`（生成 `CLAUDE.md`；CLI 只在**项目没有 CLAUDE.md 时**才把 `AGENTS.md` 当项目指令
  加载——本仓库正是这种布局，一敲就让那 21KB 约定失效）、`model`/`effort`（有胶囊；
  且 `/model` 只改 CLI 进程，manager 的 `metas[id].Model` 不跟着变，`refreshSessions`
  之后界面退回旧值）、`rename`（自动标题接管）。
  **技能不能静态化**：那 8 条来自 `~/.claude/skills` 等磁盘目录，用户装删就变。
  极简模式（`--bare`）下一律为空——CLI 本身就不报命令、技能也不加载。
- **没有 CLI 进程时，技能用磁盘兜底**（`visibleCommands(cliCommands, minimal, diskSkills)`）：
  `commands` 来自 `initialize` 回包，而进程**只在发消息时起**（见 store 的
  `openConversation`），于是新对话页和刚打开的历史对话上 `init` 是空的——菜单只剩三条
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
  白名单那三条是日常高频操作，技能是磁盘上装出来的一大批、名字还常带前缀
  （`vue-` / `vercel-`），反过来时第一屏全是技能，`/compact` 反而要往下翻。
  行首的图标与中文短名也按这条分：三条各有一枚专属图标，技能统一一颗星
  （`components/chat/commandIcons.tsx`），短名只有「压缩 / 上下文 / 用量」三条
  （`labels.commandLabel`，英文界面返回空——那一面 `/compact` 本身就是英文）。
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
  工具名单里一个都没有，加 `=1` 才出现）。`manager.start` 固定注入这个变量——
  少了它面板永远是空的，而且没有任何报错可看。
- **任务落盘在 `$CCWEB_CLAUDE_HOME/.claude/tasks/<listId>/<id>.json`**，`listId` 默认是
  会话 cwd 的净化路径（`[^a-zA-Z0-9_-]` → `-`），所以同一工作区的多条对话共享一份；
  `CLAUDE_CODE_TASK_LIST_ID` 可以钉死它。带 `blocks`/`blockedBy` 依赖。
- **面板从消息流现算，不读那些文件**（`frontend/src/lib/tasks.ts`，纯函数 + 单测）：
  面板要回答的是「这条对话在做什么」，回放转录拿到的也是同一批 tool 消息；
  读磁盘会把别的对话留下的任务一起翻出来。结果文案按 CLI 自己的格式解析
  （`Task #<id> created successfully`、`Updated task #<id> …`、TaskList 的
  `#1 [pending] 标题 [blocked by #1]`），`tool_use_result` 的结构化字段
  （`taskId` / `statusChange.to`）优先。`TodoWrite` 是整份快照，出现就替换列表。
- **面板默认收起**（`components/chat/TaskPanel`，对齐 DSH）：标题只报数量
  「已完成 · 进行中 · 待完成」（那一档为 0 就不出现），展开才是清单。**完成项不划线**——
  灰字 + 对勾已经区分得开，划线会让一屏已完成的任务看着像被作废。
- **任务清单工具固定进 `--allowedTools`**（`manager.sessionToolRules`）：一轮里可能被改写
  十几次，落进审批面板就是十几张卡，用户会先放弃这个能力；它们只写 claude HOME 下的
  `tasks/*.json`，不碰工作区。
- **`/goal` 是另一套东西，界面还没接**：它是 session 级的 prompt Stop hook（每轮结束由一个
  独立的小模型判定条件是否满足），状态只写在转录的 attachment 消息里
  （`{type:"attachment", attachment:{type:"goal_status", met, sentinel, condition}}`），
  达成时的条目另带 `iterations`/`durationMs`/`tokens`。要接得先确认 stream-json 会不会
  把这条 attachment 转发给客户端——没验证过之前不要凭 `/goal` 的用户消息猜状态。

