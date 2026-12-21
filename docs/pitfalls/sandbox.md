# 命令沙箱与权限档位

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 命令沙箱与权限档位（`settings.sandbox_enabled`）

- **claude 原生的权限模式解决不了「工作区内免审批」**：`acceptEdits` 只放行文件类操作，
  `git add` / `npm` / `curl` / `mkdir` 照样逐条弹审批（实测 2.1.325）。真正的开关是
  沙箱的 `sandbox.autoAllowBashIfSandboxed`：**命令在沙箱里跑就免审批，越界由内核拦**。
- **`--permission-mode auto`（自动审查）依赖中转支持 safeguards，默认关闭且不能设为默认权限**：
  Claude Code 2.1.353 在 auto 模式下会随 `/v1/messages` 发 `safeguards` 与
  `dangerous-tool-use-2026-09-03` beta，并期待响应带 `safeguard_results`（流式在最后一条
  `message_delta`）。中转不透传时 CC 直接以 `auto_mode_no_check_in_session` 拒绝需要检查的动作
  （错误里点名中转地址），老中转上实测超时即拦（`Classifier unavailable`）。Agent2API 可在
  `/api/safeguards` 配置审核模型后支持；`CLAUDE_CODE_AUTO_MODE_SERVER=0` 的本地分类器兜底
  只到 2027-02-16。所以默认折中档仍是沙箱拼的 `workspaceEdit`；界面把 auto 放在
  `settings.auto_mode_enabled` 开关后（设置 → CLI → 自动审查，默认关闭），开启后只出现在
  会话权限菜单，**不能设为默认权限**（`auto` 不进设置页默认权限菜单；后端
  `IsValidDefaultPermissionMode` / `StoredDefaultPermissionMode` 拒绝或回落它）。
- **沙箱的自动放行只管 Bash，Write/Edit 仍由权限模式判定**（实测对照）：
  `default`+沙箱 → Bash 免审批、Write 工具**弹审批**；`acceptEdits`+沙箱 → 两者都免；
  `dontAsk`+沙箱 → Write 被拒。所以「仅查看」必须是 `dontAsk` + `denyWrite[工作区]`，
  「工作区内修改」必须是 `acceptEdits` + 沙箱，两档靠 `claudePermissionMode` 折算。
- **完全权限要跳出沙箱**：`bypassPermissions` 配上沙箱时写工作区外仍然得到
  `Read-only file system`（实测），得靠模型自己想起 `dangerouslyDisableSandbox: true`
  才出得去——那一档就名不副实了。所以 `sandboxFor` 对它返回 nil。
- **`bypassPermissions` 有一档两名，名字跟着沙箱走**（`lib/labels.permissionLabel`）：
  沙箱生效时叫「完全权限」（它确实是唯一跳出沙箱的那一档），沙箱没生效时叫
  **「跳过权限」**——这时压根没有沙箱可跳，叫「完全权限」是在说一件进程做不到的事。
  菜单说明（`permissionModeHint`）与二次确认（`permissionModeWarning`）都收同一个
  `sandboxEnabled` 参数（由 `sandboxModesUsable` 算出：开关开 **且** 依赖真的装上），
  不生效时那两句里的「也跳出沙箱 / 命令沙箱也不再启用」一并去掉，只剩「不再有人过目」。
  **别只改其中一个入口**：设置页与输入框工具条共用这两组文案，漏一处就是两个名字
  并排出现在同一个菜单里。
- **越界弹审批靠 `allowUnsandboxedCommands: true`**：关掉它模型连申请都发不出去，
  跨目录的临时命令只能靠切档。开了之后沙箱拒绝 → 模型重试 `dangerouslyDisableSandbox`
  → 用户看到审批卡（实测能跑通）。
- **`autoAllowBashIfSandboxed` 只放行「静态分析得动」的命令，heredoc 必弹审批**。
  这是**没有开关能关**的硬出口：CLI 先把命令解析成一串子命令，解析不了就返回
  `too-complex`，而那个分支固定回 `{behavior:"ask"}`。触发条件（实测 2.1.335，
  反汇编确认）：命令含 heredoc（`/(?<!<)<<(?!<)/` 命中即放弃）、`$(...)` 复杂展开、
  `cd` 与 `rm` 同现、读 `/proc/*/environ`、命令超过 ~10k 字符。
  **别把它当成 ccweb 的 bug 去修**：`--help`、1009 个 `CLAUDE_CODE_*` 环境变量、
  settings schema 里都没有对应开关；`--permission-mode auto` 用的是服务端分类器
  （中转不支持 safeguards 时会被直接拒绝），`sandbox.excludedCommands` 明确不含 heredoc。
- **绕开 too-complex 的唯一口是 allow 规则**（`Bash(<前缀>:*)`）。CLI 的判定顺序是
  「deny → ask → allow → AST 分析」，命中 allow 就**根本进不到那个分支**（实测：
  无沙箱 + `acceptEdits` 下 heredoc 弹审批，加 `Bash(python3:*)` 后免审批）。
  这就是设置 → CLI 里「免审批命令前缀」（`settings.BashPrefixes`）的实现依据。
  - **它只改「问不问人」，不改「能不能做」**：命令仍在沙箱里跑，越界写照样得到
    `Read-only file system`。带 `dangerouslyDisableSandbox` 的调用**永远不自动放行**
    （CLI 的 `xr()` 第一行就 `return false`），那一步永远要人点头。
  - **沙箱关掉时必须整份失效**（`settings.BashToolRulesFor` 的门）。没有沙箱时一份
    allow 规则就是**免审批 + 无隔离**——实测（沙箱关 + `default` 档）：带
    `Bash(python3:*)` 的命令免审批执行，且 `open("/tmp/x","w")` 真的写穿了工作区外；
    无规则时同一条命令弹审批。这份豁免的全部正当性来自「命令仍在沙箱里跑」，
    所以开关一关它就该一条都不加，而不是留着半条命。**注入点只有一处**
    （`cmd/ccweb/main.go` 的 `SetToolRules`），别在别处再拼一次。
  - **前端要如实说这件事**（`CliSettings` 的 `sandboxOff`）：沙箱关着时那一行的说明
    变琥珀色并写明「这些前缀暂不生效」，否则用户填了以为生效。
  - **编辑在弹窗里，不在设置行里**（`settings/BashPrefixDialog`）：设置行只放一颗
    「编辑前缀」按钮（与「查看快捷键」同一形态）。这条值是一串**独立的短字符串**，
    textarea 形态把「加一条」变成「在末尾敲回车再打字」、删除要精确选中那一行，
    手机上没有方向键，误删一行的代价是整段重敲。弹窗里一行一项（输入框 + 删除），
    **添加 / 保存 / 关闭三颗按钮在标题区**（`Dialog.headerActions`）而不是底栏：
    列表会滚，底栏按钮要滚到底才看得见。滚动区右侧留 `pr-2`，否则覆盖式滚动条
    压在输入框右边框上。清洗规则的前端镜像在 `lib/bashPrefix.ts`（**只为了让错误
    当场可见**，后端 `NormalizeBashPrefixes` 仍是权威；两侧同步改）。
  - **`sed` 不能进预填名单**：`Bash(sed:*)` 会盖掉 CLI 自带的
    `sed command requires approval (contains potentially dangerous operations)`
    （实测：`sed -i 's/a/b/' f.txt` 无规则时正常走 danger 检查，加规则后直接放行）。
  - **代价要说清**：命令因沙箱失败后，模型有合法的换路手段——写进工作区再跑，
    那条路是**零审批**的。所以这份豁免降低的不只是审批次数，还有「用户能看见
    这次执行」的概率。
  - **规则语法要清洗**：含 `(` `)` `:` `,` `*` 的前缀会拼出畸形规则
    （`Bash(a(b:*))`），而 CLI 对畸形规则是**静默忽略**——用户会以为豁免生效了。
    `NormalizeBashPrefixes` 挡在 `Apply` 与 `Open` 两处。
  - **空白也必须挡**（`git status` 这种写法最自然）：`--allowedTools` 是**逗号拼接的
    单个参数**（`process.Args` 里 `strings.Join(..., ",")`），规则串里再出现空格，
    CLI 会把它切成两条规则、**结果两条都失效**，而界面上显示「已保存」。这条以前
    三处一起漏着：后端 `NormalizeBashPrefixes`、前端镜像 `lib/bashPrefix.ts` 的
    `UNSAFE_CHARS`、以及这份文件——根 `AGENTS.md` 的自查清单里却早就写了「空格也不行」，
    **文档领先于实现**。改这条时两侧要一起动。
  - **`bash_prefixes` 用 `*[]string`**，与 `sandbox_enabled` 同一个理由：nil 是
    「老配置没这个字段」（读的时候折成 `DefaultBashPrefixes`），空切片是「用户全删了」
    （必须尊重）。`normalizePreferences` 里**不写回**，否则两者又分不开。
    `Public` 里要给**非 nil 空切片**（`copyStrings`），`null` 会让前端
    `bash_prefixes.map(...)` 抛 TypeError 整页白屏（与 `models` 那条同坑）。
- **「工作区内修改」额外放行临时区**（`AllowWrite: ["/tmp", "/dev/shm"]`），对齐 dsh 的
  `workspace-write`（它允许「工作区根 + 受支持的额外目录 + 后端承诺的临时区域」）。
  不放开的话，模型写 `/tmp/xxx.sh` 跑一次性脚本会被沙箱拦下、再走「申请跳出沙箱」的
  审批，而那类写入本来就不该问人——实测这是误报的主要来源。
  **只放公共临时区，不放进 `~/.cache` / `~/.npm`**：那是 claude 自己的 HOME，开放写
  等于让它能改自己的配置与转录，收益不值这个面。真正跨目录的活该用「完全权限」
  （沙箱关着时那一档叫「跳过权限」）。
  **不做成设置项**：多一个「额外可写目录」列表就多一处要校验的路径输入。
  **「仅查看」档不能加**：它承诺「写一律失败」，再开可写目录就等于给绕过口
  （写 `/tmp/x.sh` 再执行），`manager_test.go` 钉住这一点。
- **折算必须在「发往 CLI」的那一层做，而且只有一处**：`session.ClaudePermissionMode`。
  踩过：启动时（`manager.createWith`）折算过，但**运行中切换**那条路径原样把
  `workspaceEdit` 发给了 `set_permission_mode`，于是下拉里一选就弹
  `Cannot set permission mode: must be one of acceptEdits, auto, bypassPermissions,
  default, dontAsk, plan`（用户截图）。现在 `Session.SetPermissionMode` 自己也折算，
  manager 复用同一个导出函数——两条路径不可能再漂移。
  折算的**反面**在 `manager.normalizePermissionMode`：它把空值与**认不出**的值折成
  `default`。原样透传的话，一个拼错的档位（手改配置文件、旧版本留下的别名）会让
  `--permission-mode` 直接起不来；而权限档位只是界面上的选择，为此起不了会话不值得。
  两个组合档必须原样保留，它们要在 `Info` / 元数据里如实记着。
- **CLI 报回来的原生值要能折回界面档位**（`resolveReportedMode`）：切到「仅查看」时
  发出去的是 `dontAsk`，CLI 的 `system/status` 也只会报 `dontAsk`。原样抛给前端的话，
  下拉会在切完之后从「仅查看」变成「不询问」——同一件事被拆成两个名字。所以
  `Session` 记一份 **`requestedMode`（折算前的意图）**，只在「报回来的值正好等于
  上一次请求的折算结果」时折回意图那一份；其它来源（模型 ExitPlanMode、远端切换）
  报的是真事实，原样用。
- **运行中切档只改「工具按哪一档判」，不改沙箱**：sandbox 是**进程启动参数**
  （`--settings`），CLI 没有改它的控制请求。实测：以 `acceptEdits`+沙箱启动、
  中途切 `dontAsk`，工作区内 Bash 写文件照样成功（沙箱没重配）。
  **所以界面上的做法是「切档就重开当前这条会话」**（`store.switchPermissionModeAndRestart`）：
  先 `set_permission_mode`（让工具判定立刻对），**等档位写进 `conversations.json`**
  （`PATCH /api/conversations {permission_mode}` 的回包），再 `restartSession` 那一条
  让沙箱按新档位重新推导。**不能睡一觉就去重开**：后端 `handleCreateSession` 里
  记录优先于请求，而 WS 那条落盘要等 CLI 回包（最长 `ModeTimeout` = 10 秒），
  「发完命令 → 150ms → DELETE/POST」是一场竞速，输了就重开出一个旧沙箱配置的进程
  而界面写着新档位。写记录失败**不要重开**（重开出来一定是旧档位）。
  - **只重开当前这条**，不要重启所有存活会话：档位是逐对话的，在 A 里切档不该把
    B 里正在跑的一轮打断；别的对话下次被拉起时按它自己记录的档位起。
  - **当前这条没有存活进程时不弹窗**：没有进程要重开，弹出来只是问了个不用问的问题。
    判据是「**这一条**在不在跑」（`sessions.some(x => x.id === activeId)`），
    不是「有没有任何会话在跑」。
  - 触发重启的判据不是「档位名变了」，而是 **`sandboxProfile` 指纹变了没有**
    （`readOnly`=denyWrite / `workspaceEdit`=sandbox / 其余=none）——「计划 → 完全权限
    （沙箱关着时叫「跳过权限」）」
    两者都不带沙箱，发个控制请求就够，不该打断一轮。
- **「当前选中哪一档」必须读这条对话自己的记录**（`conversation.permission_mode`），
  不是 `settings.permission_mode`（那是**新建**时用哪一档的全局默认，两者本来就允许
  不同）。用错来源会在「在 A 里选仅查看、全局默认是别的档」时折不出来，  `Select` 拿到一个列表里没有的 value —— **菜单不显示选中项**（用户截图报的正是这个）。
  三个消费方都要走同一条链：`ChatPane` 的取值、store 里 `session.snapshot` 与
  `session.state` 的折回、以及 `setPermissionMode` 的乐观更新（它要同时改
  `conversations` 里那条的 `permission_mode`，不然刷新后回落）。
  **最后还要按当前可用那一套集合回落一次**（`resolvePermissionMode`）：关掉沙箱之后，
  老对话记录里可能仍是 `workspaceEdit` / `readOnly`，菜单里已经没有它们——不回落的
  话下拉一个选中项都不显示。回落只影响显示，不回写记录（重新打开沙箱后那条对话
  仍按它原来那一档起来）。
- **档位要落进 `conversations.json`**（`Record.PermissionMode`）：否则「切了仅查看 →
  空闲回收 → 重开」会退回全局默认，中间那一步静默失效、界面上什么都没变。
  三个写入点：① 有活进程时 `Session.SetPermissionMode` 成功之后（WS 的
  `permission_mode` 分支）；② **没有活进程时**前端 `PATCH /api/conversations
  {permission_mode}`（那时没有 control_request 可发，只剩记录这一条路）；
  ③ 分叉时把原对话的档位一起记到新对话上。
  **草稿态空对话例外**：它还没有记录可 PATCH，档位走 `store.newChatPermission`，
  起进程那一刻作为 `POST /api/session` 的 `permission_mode` 带给后端（见上面
  「对话里切权限档不写设置」那条）。
  读取点是 `handleCreateSession`——记录里有就用记录里的，为空（老对话）才用请求里的，
  与 `Record.Mode` 同一条规则。**其余「按同一 id 重新拉起进程」的路径也要走
  `conversationPermissionMode`**：改代理后的批量重启、定时任务投递、MCP 回调把被回收
  的会话拉起来——漏一处那条路径就会把档位换回全局默认。
  PATCH 的取值要过 `manager.IsValidPermissionMode`：认不出的值落盘之后，下一次拉起
  进程要么被静默折成 default（用户以为自己选了「仅查看」），要么让会话起不来。
  它**不推** `conversations.changed`（切对话就会改它，不值得让所有连接重扫转录）。
- **切换沙箱开关会重启所有存活会话**（`POST /api/sandbox/config` →
  `gateway.handleApplySandbox` → `restartAllSessions`）：沙箱是 claude 的**进程启动
  参数**（`--settings` 的 sandbox 段），没有控制请求能改它。只写盘的话界面上写着
  「关闭」而正在跑的那几条照样免审批执行命令，权限菜单也已经掉回原生那套档位——
  屏幕和进程说的相反，比少一个功能更糟。
  - **不要把它做成 `PUT /api/settings` 的一个字段就完事**：那条路是所有设置页共用的，
    改个字号、改个语言不能顺手重启会话。这条单独的接口与改代理（`handleApplyProxy`）
    共用 `restartAllSessions`：同一个 id、模式与档位都跟着对话记录走（约定 16 与 4.24）。
  - **前端要二次确认**（`CliSettings.changeSandbox`，与对话里切档位、改代理同一套）：
    确认框说清「会重开几个会话、这一轮会被中断、对话记录保留」。**一条会话都没在跑时
    不问**——没有进程要重开，弹出来只是问了个不用问的问题。
  - **部署页「安装」成功后也走这条路**（`store.installSandbox` → `applySandbox`）：
    用户的意图是「我要用这个功能」，但「安装」本身不暗示可以打断手上的活，所以有
    会话在跑时同样先问一句；取消就只留着依赖装好、沙箱仍关着。
  - 接口里 `restart` **缺省就是重开**（指针，nil = 重开），显式 `false` 才是只保存：
    这条接口存在的理由就是「开关必须落到进程上」，漏传字段的调用方应该得到正确行为。
    打开前会真的探测一次依赖——缺 bwrap 时 CLI 拒绝启动，落成 true 等于让下一次新建
    会话直接失败。
- **切换沙箱开关不动任何一份默认权限**：默认权限**沙箱开一份、关一份**
  （`settings.permission_mode` / `settings.permission_mode_no_sandbox`，
  `Public` 里各自解析成确定值：存过的优先，否则那一套的内置默认
  `workspaceEdit` / `default`）。`handleApplySandbox` 只落 `sandbox_enabled`，
  新建会话按开关取一份（`settings.DefaultPermissionModeFor` /
  前端 `newSessionPermissionMode`）。
  - **以前是合一并在切开关时收敛**（`manager.ResolveDefaultPermissionMode` 写在
    `handleApplySandbox` 里），代价是用户的选择会被吃掉：关一次沙箱再打开，
    落在另一套里的档位全变成回落值；而且「没设过」与「设成了回落值」分不开，
    全新部署的默认值实际落在 CLI 的 `default`（每条命令都问），与设置页显示的
    「工作区内修改」不一致。
  - 分成两份之后各管一边，谁也丢不了；**内置默认也不该是「列表第一项」**：
    那会把「仅查看」当默认，新对话一开就写不了文件。
  - `ResolveDefaultPermissionMode` 仍留着，但只用于**迁移期的一次性收敛**
    （`settings.migratePermissionModes`：老配置只有一份 `permission_mode`，
    按当时的开关落到对应那一槽并从另一槽清掉，值本身还要按目标集合收敛一次）。
    不要再拿它去「切开关时改设置」。
- **对话里切权限档不写设置**（`store.setPermissionMode`）：那一份是逐对话的
  （`conversations.json` 的 `permission_mode`）。曾经在没有活进程时顺手
  `saveSettings({permission_mode})`，于是用户在某条对话里切一次档，所有新建对话的
  默认值跟着变了——两处本来就允许不同（默认只决定新建时用哪一档）。
  - **草稿态新对话页 / 还没落元数据的空壳**既没有记录可 PATCH（空对话不落元数据，
    AGENTS 4.4），也不该写设置：用户这次选择只作用于**这一次新建**，记在
    `store.newChatPermission`，由 `materializeNewChat` / `startSession` /
    `restartSession` 在起进程时作为 `permission_mode` 带给后端（后端只在没有记录时
    采用）。判据用 `isNewChat`——空壳在列表里是有 id 的。
  - 空壳复位点（`materializeNewChat` 的 finally、`sendPrompt` 用完、`createSession`
    复用/落到已有会话、`openNewChatDraft`）都要把 `newChatPermission` 一起清回
    `null`，与 `newChatMode` 同一条规矩。
- **两套档位跟着开关走**（`lib/permissionModes`）：
  - 开（默认）：仅查看 / 工作区内修改 / 完全权限；
  - 关：默认 / 接受编辑 / 不询问 / 跳过权限（= 原生那几档；`bypassPermissions`
    在没沙箱时改叫「跳过权限」，见上一条）。
  原生 `default` / `acceptEdits` 在开启那套里**不出现**：它们在 Bash 上照样逐条审批，
  与「工作区内修改」摆在一起只会让人以为「接受编辑」就是免审批。
- **「计划」两套菜单都撤掉了，但代码里仍认得它**（`PLAN_PERMISSION_MODE`）。
  撤档的理由不是界面不好看，是**它承诺的东西兑现不了**：`sandboxFor` 对 `plan`
  返回 nil（原生档不注入沙箱），CLI 对 plan 的只读只写在系统提示词里
  （`Plan mode is active … you MUST NOT make any edits`），**没有系统调用层的拦截**
  ——模型不照做就没人拦。菜单留一项等于让界面承诺一件进程做不到的事，
  与本节其它「界面说的与进程做的相反」是同一条标准。
  - **专属 UI 全部保留**：模型仍会自己调 `ExitPlanMode` / `EnterPlanMode`
    （CLI 2.1.33x 的延迟工具名单里有这两个），`PlanCard` 与审批面板里的
    Markdown 计划照常渲染。撤的只是「用户手动选这一档」这个入口。
  - **三处仍必须认 `plan`**：① 老对话记录里可能还躺着 `permission_mode: "plan"`
    （撤档之前选的）；② CLI 自己会报 `plan`（模型 EnterPlanMode、或
    `--permission-mode plan` 重开一条老记录）；③ 后端 `manager.IsValidPermissionMode`
    仍认它——上面两条都要求这个值能落盘、能被 `--permission-mode` 接受。
  - **不在菜单里 ≠ 可以折成别的档**：`resolvePermissionMode` 对 `plan` 原样返回。
    折成「工作区内修改」就是在撒谎（那档承诺工作区内免审批，而进程实际只读），
    并且会让下拉「空选中项」问题变成「显示了一个错档」。下拉的选项走
    `permissionModeOptionsFor`：当前值真是 `plan` 时把它补进列表，其余情况不多给。
    **只补 `plan`**：`default` / `acceptEdits` / `dontAsk` 是「当前配置下不可用」，
    该回落成本套默认档，补进去就是让菜单里冒出本不该有的选项。
- **CLI 报上来的模式要落盘**（`gateway.noteReportedPermissionMode`）。
  踩过：批准计划 → CLI 回到 `default` → 记录仍是 `plan` → 空闲回收后
  `handleCreateSession` 按记录把 `--permission-mode plan` 传回去 → **重开又变只读**，
  用户看到的是「明明批准过了它又开始规划」。
  - 入口是 `NoteSessionState`（原本只认 `state`），现在同一帧里的 `mode` 也接。
  - **必须去重**：`system/init` 每个回合都带一遍同一个 `mode`，而
    `conversations.json` 的每次 mutate 都是「整份复制 + 原子替换全部记录」，
    无条件写就是每轮一次全量落盘。
  - **只写已有记录**：空对话按约定不落元数据（AGENTS 4.4），顺手造一条会让
    「新对话」变成「有记录的对话」，再点「+」就多堆一条同名空行。
  - 值要过 `manager.IsValidPermissionMode`：认不出的值落盘之后，下一次拉起进程
    要么被静默折成 default，要么让会话起不来。
  - 推送走轻量的 **`conversation.mode`**（只改一行，与 `conversation.title` 同一条
    理由），**不是 `conversations.changed`**——后者会让每个连接重扫全部转录。
- **档位集合变化时当前值可能不在新集合里**（迁移后的老配置、手改的配置文件里
  躺着另一套的档位）：下拉一律走 `resolvePermissionMode` 回落本套默认档，否则会
  显示一个列表里没有的项。**`plan` 是唯一例外**（见上一条）。
  正常路径上不该有这种情况（两份默认各存各的、切开关不动它们），这一条是兜底。
- **`settings.sandbox_enabled` 是 `*bool`**：nil = 老配置没这个字段 → 按开启处理。
  用普通 bool 的零值会把「没配过」和「用户显式关掉」混成一个，升级之后所有人都会发现
  沙箱被悄悄关了。`Public` 里回的是确定的布尔值。
- **沙箱会在工作区根挂 37 个只读哨兵**（`.bashrc` / `.gitconfig` / `.mcp.json` /
  `.npmrc` / `.pre-commit-config.yaml` …，都是 `crw-rw-rw- 1,3` 即 /dev/null），
  这是 claude 的 mandatory write protection，`filesystem.allowWrite` / `credentials.files`
  都关不掉；只有 `filesystem.disabled: true` 能消，而那会把工作区外的只读保护一起关掉。
  后果：沙箱内 `git status` 多一串 `?? .bashrc`，**`git add -A` 直接失败**
  （`error: .bash_profile: can only add regular files`）。`git add <具体文件>` 正常。
  这是**保留沙箱开关**的理由，也是「完全权限 / 关沙箱」两档存在的实际价值。
  （沙箱关着时 `bypassPermissions` 在界面上叫「跳过权限」，见本节开头那条。）
- **依赖 bubblewrap，而它由本应用托管（`internal/sandboxbin`）**：缺 bwrap 时 CLI 会
  **拒绝启动**（`Sandbox required but unavailable`），所以启动时探测一次，
  **没有就把 `sandbox_enabled` 自动关掉并记一条日志**（幂等：已经关着就不写盘）。
  界面靠 `settings.sandbox_enabled` 与 `GET /api/sandbox` 各说一半：
  开关是用户的选择，探测是环境的事实，两者要能同时表达「开着但用不了」。
  **提示分两层，别混**：
  - **常驻横幅**在对话页顶部（`ChatPane`，与「MCP 未连接」那条同形态）——只要
    `sandbox.available === false` 就渲染。「工作区内修改这个档位怎么没了」是用户每次
    进来都要面对的事实，而 toast 会消失。
  - **toast 只是「刚探测到」的回执**：`loadSandboxStatus` 里 `prev` 为空（本次页面
    生命周期第一次拿到状态）时弹一次。**不要用 localStorage 去重**——那样第一次弹完
    就再也不提，而这件事需要一直可见。
  菜单档位也走 `sandboxModesUsable`（开关 **且** 依赖可用），只看开关的话缺 bwrap 时
  会摆出「工作区内修改」，而那个会话里命令照样逐条审批。
- **`failIfUnavailable` 恒为 false**：托管目录被删、bwrap 跑不起来时退回「沙箱不生效、
  命令逐条审批」，实测仍然弹审批（**不会静默全放行**），比整个会话起不来好。
- **`bwrapPath` 只认 managed settings**（用户级 settings 与 `--settings` 都不生效，实测），
  所以唯一可靠的注入方式是把它放进子进程的 `PATH`（`process.PrependPath`，
  `manager.SetExtraPathDirs` 现读，装完不必重启进程）。**插在最前面**：系统里可能有
  一份跑不起来的旧 bwrap。
- **deb 用 Go 自己解、只调系统的 `xz`**：`.deb` 是 ar 归档（60 字节固定头 + 数据、
  偶数对齐），格式简单到不值得依赖系统的 `ar`——**精简系统上常常没有它**。
  内层 `data.tar.xz` 才需要外部命令：Go 标准库没有 xz，而引纯 Go 的 xz 库会破零依赖约定。
  `xz` 是 Debian 基础包，依赖只有 liblzma。
  **ar 的长度字段是左对齐右补空格**，用 `TrimSpace` 两向容错——手造归档可能补在左边。
- **下载必须带 `User-Agent`**：实测 USTC 镜像对**空 UA** 直接回 403（curl 默认有 UA，
  所以从终端看不出来），而 Go 的 `http.Client` 不发 UA 时请求头里就没有这一项。
- **装完先跑一次 `--version`**：架构不对、缺动态库、文件被截断都在这里暴露。
  「文件存在但跑不起来」正是最容易被误判成可用的情形，而它的后果是每个会话都起不来。
- **安装是同步接口**（`POST /api/sandbox/install`）：bwrap 只有 47KB，下载 + 解包 +
  自检实测 0.14 秒。为它摆一套后台任务 + 进度轮询不划算，同步返回还能让界面一次拿到
  最终结论——所以也没有 phase/进度状态可报（`sandboxbin` 里没有 `Phase*` 常量，
  别照着内置浏览器那套补回来，那是几 MB 的下载才需要的）。装成功之后
  `store.installSandbox` 顺手把开关**和默认权限**一起打开——用户点「安装」的意图
  就是「我要用这个功能」，而两套档位的默认值不是同一个名字（开 → `workspaceEdit`），
  只改开关会让新建会话仍按 `default` 起、每条命令照样逐条审批。
  **但那条路走的是 `applySandbox` 而不是 `saveSettings`**（沙箱是启动参数、要重开
  存活会话，见上面「切换沙箱开关会重启所有存活会话」）；有会话在跑时先确认，
  取消就只留着依赖装好、沙箱仍关着。**本来就是开着的时候（点的是「重新安装」）
  装完就到此为止**：开关没变、没有进程需要重开，再走一次只是白打断一轮。
- **落盘要「同目录临时文件 + rename」，而且自检在 rename 之前做**：`bwrap` 可能正被
  一个在跑的会话用着，直接 `os.WriteFile` 到目标路径会得到 `text file busy`
  （用户点的恰恰是「重新安装」）；自检不过也不该让 dst 指向一份跑不起来的二进制
  ——那会把「已经装好的那份」顶掉。
- **deb 必须校验 SHA-256 且下载有体积上限**（`debSHA256` 按架构列表 + `maxDebBytes`
  32MB）：与 claudebin 的 `dist.integrity` 同一条口径——镜像都是第三方，「能下载」不等于
  「可信」，而这个包解出来的是一个**会被 claude 用来隔离命令**的可执行文件。
  没有上限时，一个被换掉的镜像或一条返回在线视频的错误路由能把 NAS 磁盘写满，
  而这条路径由界面按钮触发、没人在旁边盯进度条。
  **升级 `bwrapVersion` 时摘要表要一起改**，`TestVersionAndDigestsStayInSync` 会挡住
  只改一个的情况——否则失败会推迟到用户点「安装」之后才发生。

