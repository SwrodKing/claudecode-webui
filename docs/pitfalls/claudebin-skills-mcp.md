# claude 版本 / 技能 / MCP 管理

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## claude 版本管理（`internal/claudebin`）

- **数据源是 npm 平台包**，不是 `downloads.claude.ai/claude.zst`：平台包
  `@anthropic-ai/claude-code-<platform>` 与官方二进制逐字节相同，且国内镜像实测
  ~11 MB/s（官方 CDN 只有 IPv6 通）。可选 npmmirror / 腾讯云 / 华为云 / 官方；
  x64 与 arm64（含 musl）都按 `platformFor` 映射到对应包。Go 标准库能解 gzip+tar，不用引 zstd。
- **镜像可能返回相对 tarball 地址**（华为云是 `/@scope/pkg/-/pkg.tgz`）：按当前源的
  路径前缀补成绝对 URL，否则请求会报 unsupported protocol scheme 或丢掉 `/repository/npm`。
- **必须按 `dist.integrity` 校验 sha512 再落盘**：镜像被换包时要直接失败，不能装上来路不明的二进制。
- **装完先跑一次 `--version`**：musl/glibc 选错包、文件被截断都在这里暴露，而不是等到会话起不来。
- **解包与下载同一遍流式完成**：先存 tgz 再解开会在 NAS 上多占 170 MB。
- **已生效版本不被静默顶掉**：装旧版本用于回滚对比是常见操作，只有原本没有生效版本时才自动启用。
- **删除版本：先结束进程，再删二进制**。生效版本仍然直接 409（它可能是下一次新建会话要用的
  二进制，这一步挡在结束会话之前——注定失败的删除不该打断对话）；非生效版本即使还有会话在跑
  也允许删，由 `Manager.CloseSessionsUsing` 把这些会话结束掉（`Close` 会等进程真正退出），
  之后才 `os.RemoveAll` 版本目录。**不要改回「有会话在用就 409」**：那等于让用户先去别处找
  那几个对话一个一个关掉；也不要只删目录不结束进程——进程会把一份已删掉的二进制继续跑在内存里，
  事后说不清它在跑哪个版本。`claudebin.Version.InUse`（`in_use`）由网关装配（`gateway.claudeStatus`
  现问 manager），claudebin 本身不认识会话；前端据此在删除确认框里说清会打断几个对话。
- **切换只影响之后新建的会话**：`manager.resolve` 每次建会话重新解析路径，已在跑的进程不重启。
- **安装记录可以清，但只在终态**（`Manager.ClearJob` / `POST /api/claude/job/clear`）：装完之后
  job 会一直挂在 `Status().Job` 上，那是「上一次安装怎么了」的一行状态，不给清除入口就是一块
  永远擦不掉的残影。进行中必须拒绝（`ErrBusy` → 409）：那条进度是「取消安装」的承载体，
  抹掉它等于让一次仍在后台跑的下载在界面上彻底消失。**清除不碰磁盘**——装好的版本目录归
  `Delete`，任务记录只是给人看的一行字，所以前端不给二次确认。
- **未安装时服务必须能起来**：否则用户没有入口去装。`manager.New` 不再因找不到 claude 失败，
  建会话时才返回「请去设置 → 部署安装」。
- **`/api/info` 只在装配了部署管理时才带 `claude_installed`**：前端据此区分"确实没装"与
  "这套部署不走托管安装"，否则会弹一个装不了东西的提示。
- **后台每小时查一次新版本**：`cmd/ccweb` 的 `startClaudeUpdateWatch` 在启动时查一次、
  之后每小时一次，走的是面板里选中的下载源（`claudebin.Check` 内部按 source 取 registry），
  与手动点「检查更新」等价。失败只记日志、不推送——NAS 上内网/离线是常态。
  **定时策略在装配层，不要在 gateway 里再塞一个 ticker**：gateway 只提供
  `BroadcastClaudeUpdate()` 这个 WS 推送出口。
- **更新提示走 `/ws` 的「系统通道」**（不带 `?id`）：与会话连接分开，因为会话连接随对话开关
  （关对话、换工作区、删对话都会断），而「有新版本」跟对话无关，没有打开任何对话时也要收到。
  共用 `/ws` 而不是加一条 SSE：鉴权（`?token=`）、心跳、重连都已实现，且经过前置网关注入
  的验证。推送只带 `{active, latest}`（`claude.update`），前端收到后照旧拉
  `/api/claude/status`——状态里还有已安装列表与安装进度，别在前端再解析一份。
  **系统通道的重连不设次数上限**（`SYSTEM_RETRY`，退避放到 10 秒一次）：它跟对话无关，
  长期离线（NAS 关机、手机飞行模式）之后必须自己接上，否则更新提示与别的设备新建的对话
  永远收不到。**会话通道现在也是无限的**（`SESSION_RETRY`，同样的 10 秒上限）——曾经是
  「3 次 / 不到 4 秒就停」，而那条策略的前提是「停下之后有红条 + 重连按钮」；横幅早就
  删了，于是「锁屏回来连不上」变成一件界面上完全看不见、也永远不会自己恢复的事。
  界面状态不再依赖 WS：`store.reconcileLive` 用 `/api/sessions` 核对「本机以为在跑的
  那些后端还认不认」，见
  [frontend/docs/pitfalls/conversation-flow.md](../../frontend/docs/pitfalls/conversation-flow.md)
  与 `frontend/AGENTS.md` 第 3 节「顶部没有连接横幅」那条。
  同一个最新版本只推一次；装上或切到该版本后清掉去重标记（回滚时同版本号仍要能推）。

## 技能管理（`internal/skills`）

- **个人技能目录必须跟着 claude 的 HOME 走**：`process.CleanEnv` 把子进程 HOME 改成
  `CCWEB_CLAUDE_HOME`，所以个人技能是 `$CCWEB_CLAUDE_HOME/.claude/skills`，不是应用自己的
  `~/.claude/skills`。写错位置会「保存成功但 claude 永远看不到」。
- **只写 personal / project 两类**：它们就是文件，改完 claude 会热加载，不用重启会话。
  `synced/`（claude.ai 同步）只读——下次同步会覆盖；插件技能归 `claude plugin`；
  bundled 技能只能靠 settings 的 `disableBundledSkills` / `skillOverrides`。
- **写入必须逐层拒绝符号链接**：项目技能在工作区里，软链可以把写操作带到工作区外。
  只 `Lstat` 叶子目录不够——`MkdirAll`/`CreateTemp`/`RemoveAll` 会跟随中间层，工作区里
  一个 `.claude -> /某处` 就能让「保存技能」写到工作区外、「删除技能」删到工作区外。
  必须从工作区（个人技能则是技能根）一路 `Lstat` 到目标目录；落盘用同目录临时文件 +
  rename，避免半截 SKILL.md 被 claude 当成正文读进去。
- **删除只删 skills 根目录的直接子目录且必须含 SKILL.md**：名字来自用户输入，
  直接 `RemoveAll(root/name)` 等于把路径穿越变成删库。
- **导入是一次多条的受控读取**：`POST /api/skills/import` 的来源是飞牛选择器挑的宿主
  路径（通常在工作区之外），所以边界不在 `authorizedCwd`，而在 `skills.readSkillSource`：
  只认名为 `SKILL.md` 的普通文件（传目录则读 `<目录>/SKILL.md`），不跟软链、≤1 MiB、
  一次 ≤ `skills.MaxImport`（50）。**不要放宽成「读任意 .md / 读目录里所有文件」**——
  内容会写进技能、再经 `/api/skills/doc` 显示到界面上，那等于开一个不在授权体系里的
  宿主文件读取口。逐条返回结果（单条失败不影响别的），技能名取自目录名（传文件时取父目录名）。
  **大小上限在读取时也成立**：`os.Lstat` 与 `os.ReadFile` 之间文件还可能变大，
  读取走 `io.LimitReader(maxContent+1)`，多一个字节就判 `ErrTooLarge`，别把几十 MB 读进内存。
  浏览器里挑的文件不走这条接口：内容已经在手里，前端逐条 `PUT /api/skills/doc`
  （顺序执行，正是为了让同名覆盖的顺序可预期、单条失败不中断）；两条来源都支持多选，
  目标可以是个人技能根或已授权的工作区。
- **飞牛选择器要带 `accept`，但它只是门帘**：`pickUserFile({directory:false,
  multiple:true, accept:[".md",".markdown"]})`（`pickFnosFiles` 的 `accept` 参数，
  文档见飞牛「用户个人授权路径」）。宿主版本旧或用户绕过筛选时仍可能拿到别的扩展名，
  所以前端还会按 `isSkillFile` 再筛一次、后端 `readSkillSource` 再挡一次
  ——三层都保留，不要因为加了 accept 就删掉后两层。
- **项目技能按所选工作区读写**：设置页「项目」分组与新建表单里都有工作区下拉
  （与 MCP 共用 `frontend/src/lib/workspaceTarget.ts`），不跟「当前对话在哪」；
  用户选过就不再被上层 cwd 覆盖，目标工作区被移除时回落默认值。后端不变，
  `/api/skills*` 仍按传入 `cwd` 工作并过 `authorizedCwd`。
- 技能名同时是 `/命令名`：不允许分隔符、点开头、`<`/`>`、控制字符与零宽字符，
  `synced` 是保留名（与 claude 的加载规则一致）。
- 新建一个此前不存在的顶级 `.claude/skills` 目录时，claude 没在监听它，
  需要 `/reload-skills` 才生效（已有目录内的增删改是热加载的）。

## MCP 管理（`internal/mcp`）

- **真源是两份文件**：用户级 `$CCWEB_CLAUDE_HOME/.claude.json` 的 `mcpServers`
  （注意是 claude 子进程的 HOME，不是宿主机 `~/.claude.json`），项目级
  `<工作区>/.mcp.json` 的同名字段。`claude mcp add` 是交互式命令，本项目没有终端给它。
- **`.claude.json` 只碰 `mcpServers`**：它是 claude 自己的状态文件（projects / 计数器 /
  迁移标记），用 `map[string]json.RawMessage` 读写，其他键保留原始字节；换成
  `map[string]any` 会把数字改成浮点、把未知结构重排。
- **写入要逐层拒绝符号链接**（从 claude HOME 或工作区起算），并原子替换（同目录临时
  文件 + rename）：工作区里一个 `.mcp.json -> /某处` 就能把写操作带到工作区外；写到一半
  被 claude 读到就是「配置损坏」。
- **项目级作用域按工作区选，不跟「当前对话在哪」**：设置页「项目级」旁边有一个工作区
  下拉（`McpSettings` 的 `target`），「添加/编辑」弹窗里也有一个（同一个状态），
  默认取活动对话所属的工作区，用户改过就不再被上层 `cwd` 覆盖；那个工作区被移除时回落
  默认值。多工作区下「把这条服务加到另一个目录的 `.mcp.json`」是常态，靠活动对话隐式
  决定目标只会让人反复切对话。**编辑已有条目时工作区下拉锁定**（换目录等于搬走一条现成
  配置，界面没有这个语义，要换就删了重加）。后端没变：`GET/POST/DELETE /api/mcp`
  仍然按传入的 `cwd` 工作，网关照旧过 `authorizedCwd`。
- **停用 = 把整条配置摘到本应用自己的暂存文件**（`CCWEB_DATA_DIR/mcp-disabled.json`），
  启用再原样写回。不用 claude 的 `disabledMcpjsonServers`：那个只对项目级生效，用户级
  没有官方开关，两种作用域要同一套语义。代价是停用期间外部工具看不到这条配置。
- **暂存条目必须记归属工作区**（`stashEntry.Cwd`，用户级为空；匹配按 `scope+cwd+name`）：
  只记 `scope+name` 时，A 里停用的服务会出现在 B 的列表里，在 B 点「启用」就把 A 的命令
  写进了 `B/.mcp.json`，A 那条再也回不来；两个工作区各停用一份同名服务时还会互相覆盖。
  旧版本写的条目没有 `cwd`，读的时候按「处处匹配」处理（否则升级后凭空消失），
  下一次编辑/启用把它绑到一个具体工作区。
- **探测只认已保存的服务名**（scope+name），绝不接受请求里带命令进来——那等于给接口
  开了「免审批执行任意命令」。stdio 走一次 `initialize` JSON-RPC；http POST 一帧
  initialize；sse 只看握手。探测是面板自己的出站请求，必须接 `netproxy`（`SetProxySource`）。
- **探测失败要说真原因**：stdio 服务在 `initialize` 之前就退出时（命令不存在、缺依赖），
  原因只在 stderr 里——不要把它糊成「JSON 解析失败」；http 回 200 但不是 JSON-RPC
  （地址填成了普通网页）也必须算失败，否则用户以为配好了，直到会话里工具全不可用。
- **「读整份配置 → 改 → 写回」必须串行**（`Manager.mu`）：两个标签页同时增删会互相覆盖，
  表现为「删了一条，另一条还在」。
- **改完不会热加载**：MCP server 在会话启动时连接，界面与文档都要说「重开会话才生效」。
- **内置服务只留探测与启停**（ccweb 自己那条 `ccweb`）：`EnsureCcwebMCP` 每次启动
  都会把它写回 `.claude.json`，所以「编辑 / 删除」必然是假的——改完下次启动被覆盖、删掉下次
  启动又原样长回来，中间那段时间只是让模型白丢那几个工具。`GET /api/mcp` 给它打 `builtin`
  标记（网关算，`internal/mcp` 不认识「哪些名字是内置的」），前端据此不给编辑/删除按钮，
  `POST /api/mcp` 与 `DELETE /api/mcp` 也都回 409。想临时关掉用「停用」（写进暂存文件，
  重启后保持）。内置搜索同样在 `builtinUserMcpServers` 里，但它的日常开关不是这里——
  填没填搜索密钥就决定了它注不注册（见坑库 4.12）。
- **内置服务的摘要不显示可执行文件路径**：`ccweb-web` / `ccweb-browser` / `ccweb`
  的 `command` 是 `Ensure*MCP` 里的 `selfPath()`（本应用自己的绝对路径），摆到设置页上
  等于把安装位置写进界面——用户改不了、看了也没用，截图/录屏/远程求助时却是泄漏。
  `mcpForm.summarize` 对 `builtin` 条目只留文件名（`ccweb mcp-web`）；用户自己加的服务
  照旧整条显示（那是他填的，他得能认出来）。摘要不是唯一的泄漏面：探测失败时
  stderr 原文（可能带同样的路径）仍会照实显示，那是排障必需。
- **内置服务的 `initialize` 必须带 `instructions`**：`mcp_instructions_delta` 那条注入列的
  不是「连上了哪几个 MCP」，而是**哪几个 MCP 在握手时给了 `instructions`**。缺了这个字段
  的服务在「上下文注入」里根本不出现（补之前实测 362 条 delta 里 354 条只有
  `["ccweb-browser"]`、7 条 `["a2a","ccweb-browser"]`、1 条 `["a2a"]`，从来没有
  web/schedule——而同一份转录的 `prompt_snapshot.tools` 里三个服务的工具都在）。
  工具 `description` 只说单个工具怎么用，跨工具的约定（「别只在正文里答应提醒」
  「搜索不可用时用浏览器兜底」）只能写在这里。三条内置服务都写了，新增服务时别漏。
- 服务名会成为工具前缀 `mcp__<名字>__<工具>`，所以名字只允许 `[A-Za-z0-9._-]`；工具卡片
  仍然靠 `GenericCard` 兜底渲染，不要为某个 server 写专用卡片。

