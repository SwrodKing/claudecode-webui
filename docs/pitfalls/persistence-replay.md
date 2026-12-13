# 对话持久化与转录回放

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## Go 侧

- `os.Pipe` 有内核缓冲，`net.Pipe` 没有 —— 测试里用 `net.Pipe` 很容易自锁。
- 环境变量重复时**后者生效**：`process.CleanEnv` 先剔除 `HOME`/`PWD` 再追加。
- **不能剔除 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`**：自定义中继是本项目的基础能力。
- **启动器可能不给 PATH**：飞牛（fnOS）的 fpk 启动脚本漏写 `export PATH="$PATH"` 时，
  应用是被空环境 exec 起来的——进程里**没有 PATH 变量**，而 Go 的 `exec.LookPath`
  对空 PATH 直接失败（不会回落到 `/bin:/usr/bin`），于是 git 面板（spawn `git`）与
  内置终端（找 `bash`/`sh`）双双不可用，claude 会话却正常（它用托管版本的绝对路径）。
  `internal/envpath` 负责兜底：启动时 `Apply()` 补进程 PATH，`process.CleanEnv` /
  `gitctl.gitEnv` 给子进程补，`terminal.FindShell` 还有 `/bin/sh` 绝对路径兜底。
  **新增任何 spawn 系统命令的代码都要意识到 PATH 可能为空。**
- `go:embed all:embed` 要求目录存在；`embed/.gitkeep` 负责保留目录，
  `embed/index.html` 是构建产物、已在 `.gitignore` 里，`make clean` 直接删除。

## 对话持久化

- **`--resume` 不会回放历史**：claude 只把新回合写 stdout；界面历史必须靠
  `/api/history/transcript` 读 jsonl，再用前端 `applyCLI` 回放。别指望连上 WS 就有旧消息。
- **转录回放分页：尾部窗口 + 整份轮清单**（`history/window.go`、`history/turnoutline.go`）。
  以前一份 4.7 MB 的转录**整份**下发（16 MB 的预算根本没碰到），首屏要等它全部传完
  才能画。现在 `GET /api/history/transcript` 默认只回**尾部 8 轮**，更早的按需再要。
  五条不能省的规矩：
  - **切点必须落在轮首**：切在一轮中间会让用户那句话被切走、只剩半轮思考与工具卡片
    （前端 `lib/turns.windowStart` 守着同一条，服务端切就得在服务端守）。
  - **「轮」的判据必须与界面上看得到的轮同口径**（后端 `history.isTurnStartRow`
    ↔ 前端 `transcriptRows.isPromptRow` / `model.isTurnHead`）。曾经后端只挡了
    `tool_result` / meta / 压缩续接行，而**插话、本地命令回显、中断标记、
    `stopped` 的后台通知**在转录里同样是 `type:"user"` 的普通行——后端把它们都算一轮，
    前端一个都不算。代价不是数字难看：分页按这个数切，切点落在一条插话上，
    **首屏 8 轮窗口只装进 7 轮真对话**，发一句话变 8、刷新又回 7（用户截图报的）。
    本机 513 份转录里这类分叉共 247 行（插话 99 / 命令回显 54 / 中断标记 72 /
    `stopped` 通知 22）。插话只能靠宿主机记账认（`interjections.jsonl`，转录里
    `priority=now` 与排队投递字段完全相同，见 frontend/docs/pitfalls/styles.md）；
    而**名单要在扫描之前读**，否则 `scanTranscript` 里的轮切分拿不到它。
    被排除的行**仍然照常下发**——它们只是不新开一轮，内容（插话气泡、中断提示）还在。
  - **轮清单永远是整份**（`turns[]`，对齐 DSH 的 `turnOutline`）：窗口外的轮在 `items`
    里没有条目，没有这份清单的话刻度条与「跳到某一轮」都只认得已加载的那几轮，
    用户以为更早的对话不存在。清单只带预览（提问 50 / 回答 120 字符，按**字符**截，
    中文按字节切会切出半个字），实测 50 轮约 6 KB。
  - **`first_seq` 与 `rows` 是两套坐标系**：`first_seq` 是窗口首行在整份**回放序列**
    里的序号（`turns[].seq` 与它同源，前端用它换算窗口内位置）；`rows` 是**物理行号**
    （分叉按它截磁盘上的行）。混用就是「点第 5 轮跳到第一条」或「分叉出来是文件开头」。
  - **`more_before` 按「窗口有没有被裁过」判**（`window.dropFront` 置位），既不按
    「首行物理行号 > 0」、也不按「有没有带 before」：前者会把文件开头那几条记账行
    （`api-request-route` / `queue-operation`，回放整类过滤）当成「更早的内容」，**单轮
    对话也会长出「加载更早」按钮**、点下去只有空页（实测 96 行转录前 3 行全是记账行）；
    后者在用户翻到文件头再翻一次时仍为真，按钮永远显示、永远回同一页。
  **「加载更早」有两级，顺序不能反**：先放大本地窗口（`hidden > 0`，不联网），
  本地到底了才回后端要一页。反过来先要页再放大，新页会被 `VISIBLE_STEP` 的窗口挡在
  外面，用户看到「点了、转了一下、什么都没出现」。
  追加上来的旧页**必须重排 `seq`**（`lib/transcript.prependOlderPage`）：两边的 seq
  都是从 0 数出来的，混在一起 `lib/turns` 的刻度跳转会指错轮。
  **注入摘要只保留 `row >= 窗口首行`**（`lib/transcript.mergeInjections`）：后端按
  *整份*会话扫注入（去重规则需要它），窗口外的 row 在 `items` 里找不到落点，会被
  全插到第一条之前——症状是**刷新之后首轮的「上下文注入 · MCP 说明 / 技能清单」
  变成一堆独立条目，看着像单独的一轮**（用户截图报过）。**上界不能设成窗口最后一行**
  ——注入行本身不在 `Lines` 里、行号常比这一轮任何回放行都大，设了上界就把这轮自己的
  注入整块滤掉（`rows:[1]` 的窗口会丢掉 row 2/3 的 `skill_listing` / `instructions`）。
  **注入行的时间戳只能借相邻条目，绝不能回落到 `Date.now()`**：注入本身没有时刻，
  以前那段写成 `items[cursor]?.ts ?? items[out.length - 1]?.ts ?? Date.now()`——拿
  **输出数组的下标**去索引**输入数组**。前面已经插过注入、末尾又有一条时那个下标越界
  成 `undefined`，回落到「这一页被解析的时刻」。而 `mergeReplayed` 用「转录最后一条的
  `ts`」当分界线切本地条目：分界线被抬到未来，**刚发出去的用户气泡被当成旧条目丢掉**
  ——手动压缩之后最明显（压缩边界那一段带一串注入，最后一条比任何回放行都晚），
  症状是「灰色横幅显现一遍、然后自己的消息被吞掉，刷新才回来」。现在走 `injectAt`，
  连兜底都是 0 而不是 `Date.now()`。
  **`Truncated` 只由硬上限触发**（`maxTranscriptLines` / 16 MB），**不能由 `PageTurns`
  触发**：前者是「更早的永远拿不到」，后者是「还能用 `before` 再要回来」，混用会让
  19 轮的对话第一页同时说「还能加载更早」和「更早的消息已被省略」。
  **轮预览的「回答」必须挡掉 sidechain / meta**：子代理的话写在同一份文件里，
  `setReply` 取最新一条，不挡的话子代理最后那句会盖掉主对话的真实回答。
  它也必须**对窗口外的轮生效**（放在 `stale` 早退之前），否则「还有 N 轮没加载」
  的悬停卡片里只有提问、没有回答。
  回归：`history/paging_test.go` + `lib/transcriptPaging.test.ts`（含「连点 20 次
  走到文件头」这条端到端行为）。
- **转录回放必须保留时间戳**：`applyCLI(items, msg, at)` 的第三参数用于历史行；
  不传则用 `Date.now()`，会让所有旧消息显示成“刚刚”。
- **转录里的内联图片必须外置，判据是「有 ref」不是「data 非空」**：claude 把用户
  发的截图与工具 Read 进来的图片**整份 base64 写进 jsonl**（实测本机 583 份转录里
  453 处、共 103 MB；单条对话里图片能占一半以上）。而 **base64 几乎压不动**——
  6.3 MB 的转录 gzip 后 1.98 MB，把图换成引用只剩 0.67 MB。
  后端回放时（`history/images.go`）把 `source.data` 清空、补 `ccweb_sha256`，字节落到
  **会话旁路目录** `<project>/<session>/images/<sha>`，前端 `<img>` 走
  `GET /api/history/image`（内容寻址 → `immutable` 缓存一年，刷新/重进/翻回去都不再重传）。
  四条都不能省：
  - **递归处理**：工具结果里的图片嵌在 `user → content[i](tool_result) → content[j]`，
    实测 52 张走这条路，只处理顶层会漏一半；
  - **`data` 清空而不是删字段**：前端 `userImagesOf` / `imagesOfContent` 要求 `data` 是
    字符串才继续，删掉会让图片整个消失；
  - **落盘失败保持内联**：宁可多传几 MB，也不能让这条消息在界面上没了；
  - **落在会话旁路目录**：`DeleteTranscript` 会 `RemoveAll` 整棵树、`cloneSidecar` 分叉时
    整份复制，图片自动跟着走，不用另写清理与分叉逻辑。
  前端两份镜像（`normalize/user.ts` 的 `userImagesOf` 与 `normalize/content.ts` 的
  `imagesOfContent`）**判据必须一致**：只认 `data` 的话，刷新之后用户气泡与工具卡片里的
  图会一起消失（实时流里看得见），典型「实时造得出来、回放造不出来」。
  渲染统一走 `lib/imageRef.imageSrcOf`（外置优先、缺会话 id 时不画），别在组件里各写一份三元。
  回归：`history/images_test.go` + `gateway/history_image_test.go` + `lib/imageRef.test.ts`。
- **空对话不要落元数据**：新建后还没首条消息时，后端只在 manager 列表里展示；
  首条 prompt 成功才 `conversation.Touch`。否则后端重启后会出现无法 `--resume` 的幽灵条目。
  **恢复（`POST /api/session {resume}`）也不例外**：以前只要带 `resume` 就 touch，于是
  「重进一次空对话」（页面刷新后 bootstrap 会恢复 active id）就把幽灵条目写进了
  `conversations.json`——APP 重启后前端按它 resume，CLI 回
  `No conversation found with session ID: …`，界面上只有一个永远起不来的对话。
  现在的三段防线：① **没有转录的 id 不走 `--resume`**，改用 `manager.StartFresh`
  （同一个 UUID 作 `--session-id` 新建：id 不变、转录照旧按这个 id 落盘）；
  ② 只有「有转录，或已经有元数据」才 `touchConversation`——**新建的空对话不能落记录**，
  但已经存在的记录（例如用户重命名过的空对话）打开时照常刷新最近活跃；
  ③ `GET /api/conversations` 不展示「没有转录 + 没有标题 + 没在跑」的条目
  （记录保留，转录真出现时会自己回来）。
- **「还没有记录」不是错误，别把它报给前端**：空对话不落元数据，所以任何「按 id
  写记录」的动作在空对话上都会拿到 `conversation.ErrNotFound`。把它当失败回一条
  `error` 事件的话，代价远不止一句话：那条事件进 `items`，「这条是不是空对话」的
  判据（`isNewChat` → `lib/titles`）随即变成 false，「新对话」复用不到它，每点一次
  就多堆一条同名空壳（用户截图：「新对话切换权限会出错，新对话会堆积」）。
  `ws.go` 的 `permission_mode` 分支因此**只吞 `ErrNotFound`**，其余写盘失败照旧要报。
  同理，前端判「本地有没有内容」一律走 `lib/titles` 的 `hasConversationContent` /
  `contentItemCount`（`error` / `system` 是运行时提示，不是谁说过话）；**不要**再写
  `items.length > 0`。
- **删除会真的删掉转录**：`DELETE /api/conversations?id=` 先 `Manager.Close`（等进程退出，
  CLI 收尾时还在往转录里追加），再 `history.DeleteTranscript` 删主 jsonl 与会话目录
  （子代理转录 / 插话记账），最后 `conversation.Delete` 写 `deleted` 墓碑。
  **顺序不能换**：先删文件的话 CLI 会把文件重新建出来，留下一个半截转录。
  删除失败时不写墓碑并回 500——记录留着用户才能重试。
  墓碑仍然要写：它挡住「列表重新扫出这一条」与 `POST /api/session {resume}`
  （那份转录已经不在了，`--resume` 只会让 CLI 直接退出）。
  列表/自动恢复都要跳过 deleted/archived。
  空对话（本来就没有转录）删除照常成功——`ErrTranscriptNotFound` 不算失败。
- **老版本软删除的残骸要在历史记录页底部给一个出口**（`OrphanTranscripts`）：
  升级前删掉的对话只有 `deleted` 墓碑、jsonl 原样留在磁盘上，它们被墓碑挡着、
  侧栏看不到，也就没有任何入口能清掉。`GET /api/conversations/orphans` 列出
  「墓碑在 + 转录也还在」的那些（带体积与消息数，体积含会话目录整棵树），
  `POST /api/conversations/orphans/purge`（`ids` 为空 = 全部）删转录 + `Purge` 掉墓碑。
  **一条都没有时整块不渲染**：新装的人永远不该看到它。**只认 `deleted` 墓碑**
  （归档的还在列表里，不能混进来）；进程还活着的跳过；逐条独立，单条失败不影响别的。
  别把它做成常驻功能，也别顺手让它处理「归档」——那是两件不同的事。
- **列表摘要有缓存**（`history.List` 的 `summaryCache`）：`GET /api/conversations` /
  `GET /api/history` 每次都会列出 projectsDir 下**每一份** jsonl，而旧实现把每份都从头
  解一遍（逐行 `json.Unmarshal`，单份上限 `maxScanLines` = 20000 行）——实测 40 份 ×
  20000 行要 **1.7–2.2s**，而归档/取消归档、打开对话、跨设备同步后面都挂着一次列表重建，
  NAS 上就是「点一下等一秒」。转录只会被追加，所以按 **路径 + mtime + size** 缓存摘要
  （命中 0.6ms），文件没变就不重扫；mtime/size 必须在读文件**之前**取（claude 可能正在
  追加，取晚一步会把偏新的键配上半截内容）。条目随 List 按「本次没见到的」清掉，
  **只清被扫目录下的**（同一进程里 List 会被多个目录调用）。
- **后端不做任何「启动预热」**：`CCWEB_AUTO_START` 与 `main.go` 里那个预热块都已删除。
  它会在每次重启时挑「当前工作区最近一条」对话直接 `mgr.ResumeWithModel` 拉起来——
  重启一次就凭空多一个约 176MB 的常驻进程，占掉一格常驻槽位，而用户可能几小时都不碰
  那条对话（随后还得等空闲回收清掉）。进程只在**发消息**时起（前端 `startSession`）、
  侧栏菜单显式的「重开」、定时任务投递。**不要加回来**，也不要换成 `mgr.Ensure`
  （那会在每次重启时多一条空对话）。
- **分叉要自己复制转录，不能用 CLI 的 `--fork-session`**（这是「分叉出来的对话没有历史
  消息」那类 bug 的根因，实测 2.1.336）：带 `--fork-session` 的进程**只有在分叉会话
  发出第一条 user 消息之后才创建新转录文件**。在那之前 `/api/history/transcript?id=新`
  一直 404，前端打开看到的是「开始新的对话」——历史明明被复制进 CLI 的内存上下文了，
  界面上却是空的一页。
  现在的做法：`history.CloneTranscript` 在**起进程之前**把旧转录逐行复制成新 id
  （替换行内 `sessionId`、丢掉没有换行结尾的残行、连同 `<id>/` 旁路目录一起复制），
  然后用普通的 `--resume 新id` 起进程。三件事都不能省：
  - 逐行换 `sessionId`：CLI 认的是行内字段，不是文件名；
  - 丢掉残行：agent 正在追加时最后一行可能是半截 JSON，复制进去就是永久坏行；
  - 复制旁路目录：主转录里的工具结果只存了 `tool-results/xxx.txt` 这样的相对引用，
    不复制的话分叉出来的对话点开那些卡片是空的。
  附带好处：不再依赖 `--fork-session`（旧版本 CLI 也能分叉），且分叉与普通 resume
  走同一条路径。回归路径：`history.TestCloneTranscript*` 与真 CLI 的
  `TestForkCloneThenResumeE2E`（设 `CCWEB_TEST_CLAUDE_BIN` 才跑）。
- **从某条回答处分叉（`at_seq`）必须在截断处补齐半截工具调用**：截断点几乎总落在一个
  回合中间，而回合里最常见的一段是 `assistant(tool_use)` → `user(tool_result)`。只复制到
  前者，新转录里就留着一个永远等不到结果的调用——模型看到「我调了工具但没有返回」，
  API 也要求每个 `tool_use` 都有配对结果。`closeOpenToolCalls` 补一条 `is_error: true`
  的合成结果，正文照 DSH 的 `forks` 口径写明「结果未知、带副作用的操作不要盲重试」
  （**不要假装成功**，也不要写空串）。
  三个细节，每一个漏了都等于没修：
  - 合成的行写进同一个 `bufio.Writer`，**补完必须再 `Flush` 一次**——忘了就是把唯一
    要补的那一行留在缓冲区里随 `Close` 丢掉，症状与不补一模一样（踩过）；
  - `at_seq` 超过总行数时按「复制整份」处理，且**此时不要补**：那份副本末端本来就
    没有半截调用，补了会给最后一条已经闭合的 `tool_use` 挂一个假的「结果未知」；
  - 行号必须是**磁盘上的物理行号**，不能用 `Item.id` / `Item.seq`，也**不能用回放数组
    的下标**：`id` 是纯前端自增计数器（`normalize/raw.ts` 的 `nextId`）；`seq` 在合并
    回放时会重排（`normalize/transcript.ts` 的 `mergeReplayed`）；而 `tr.lines` 本身
    已经滤掉 sidechain / meta / 非白名单类型——实测一条 3427 行的转录只回放 1443 条，
    同一位置在两套坐标系里差 **2 倍多**（同一条消息：回放下标 271、物理行号 568）。
    拿回放下标当 `at_seq` 传，点「从这条回复分叉」得到的是**文件开头**那一段历史，
    与用户点的那条毫无关系（用户截图报过）。
    所以 `Transcript` 带一个与 `Lines` 一一对应的 `Rows []int`（`scanTranscript` 里
    按**所有**行计数，截断时两片一起剪），前端 `Item.row` 用它。
- **实时条目的行号要在回合结束后补**（`Item.rowKey` + `GET /api/history/rows`）：
  实时帧造出来的条目一开始没有行号（那时内容还没落盘），于是「从这条回复分叉」的
  按钮在回答刚输出完时不出现，要刷新页面（走转录回放才有 `row`）才出现——用户报过。
  补法是拿 `Item.rowKey`（= 那一行的 `uuid`）去换行号：**实测 2.1.336，同一条消息
  在实时帧与转录里的 `uuid` 是同一个值**（只认 `uuid`，`message.id` 会重复——
  同一条消息的多个内容块拆成多行时它是同一个，284/906 行如此）。
  **不要**改成「回合结束重读整份转录再合并」：那条路要重建顺序、时间戳与用量，
  是这套代码最容易出错的部分，而这里只需要几个整数。
  `applyRows` 在没有实际变化时必须**返回原数组**（这个函数一轮跑一次，造新数组会让
  几百条 `MessageRow` 的 props 全变、整条消息流重渲染）。
  没有转录的空对话（400）与已删除的对话（409）仍然必须在**起进程之前**挡掉：
  CLI 的 `--resume` 找不到会话会直接退出，那时我们只会留下一条永远 resume 不了的元数据。
- **「这条是分叉」转录里查不到，只能记在 `conversations.json`**：从旧转录复制出来的
  新 jsonl 与普通转录**结构完全一样**（扫过全部转录，没有任何 fork 相关字段）。
  所以来源记在 `Record.ForkedFrom`、列表带回 `forked_from`，
  写它只有 fork handler 那一处（`SetForkedFrom`）——不加的话刷新/重启之后，侧栏那两条
  同名对话再也分不出谁从谁分出来。原对话后来被归档、`/clear` 换 id（旧记录成墓碑）或
  删除都不改这个字符串，所以前端拿到它**只做展示**（悬浮概览的「分叉自：…」），原对话
  不在列表里就整行不显示，不要拼一句「（已删除）」。
- **「最近更新」排序必须按真实时刻比，不能比字符串**：`last_active` 后端给的是 Go 的
  RFC3339（偏移跟着时间值走，转录解析出来常带 `+08:00`），前端乐观更新写的是
  `new Date().toISOString()`（永远 `Z`）。`localeCompare` 比的是字面量，
  `2026-01-05T10:00:00+08:00` 会排在 `2026-01-05T02:00:00Z` **之后**——同一时刻的两条
  就此定死了一个错误顺序，这就是「排序偶尔不生效」的来源。统一走
  `lib/conversations.timeValue`（`Date.parse`）+ `sortByRecent`，别再手写 `.sort(localeCompare)`；
  侧栏、历史记录页、`store` 里两处「同工作区下一条」都用它。
  **排序用的字段是 `conversationTime()`（`last_message_at`），不是 `last_active`**——
  后者是「最后一次打开」，拿它排序等于按浏览顺序排，见
  [conversations-sync](./conversations-sync.md) 的「三条时间轴」。
- **claude 转录会包含 sidechain / meta / queue-operation 行**：回放只取
  user/assistant/system/result 且跳过 `isSidechain`/`isMeta`，否则子代理和系统提醒会混进主消息流。
- **`<task-notification>` 是 CLI 注入的 user 行，`isMeta` 是 `null` 不是 `true`**：
  后台命令 / 子代理结束时它被当成一条普通用户消息写进转录，顶上的 meta 过滤挡不住。
  **不能渲染成用户气泡**——那就是一坨原始 XML（`<task-id>`、`<output-file>`、英文
  `<note>`）；**但也不能整条丢掉**：它是**新的一轮**（见 [`4.8`](./subagents.md) 的 `WakeItem`，CLI 的
  `turnPosition.turnIndex` 在通知处递增）。前端把它变成一条 `wake`（轮次触发条），
  所以「轮次计数」**确实**会多一格——这是对的，与 CLI 一致；错的是一格都不多。
  前端 `lib/normalize.isTaskNotification` 与后端 `history.isTaskNotification`
  是同一条规则的两份镜像（**两边都要改**），都只认「整条消息就是这一个块」——
  用户正文里贴了这段 XML 时前后还有自己的话，不会命中。
  后端那份管的是**另一件事**：列表的消息计数、会话标题、preview 要跳过它，否则一条
  以「后台命令跑完了」开头的对话在侧栏里会叫 `<task-notification> <task-id>…`
  （后端不往界面上发消息流，所以它那边「跳过」与前端「留一条 wake」不冲突）。
- **`[Image: …]` 附图注解同样是 CLI 注入的 user 行，而且实时流上没有 `isMeta`**：
  用户发图 / 模型 Read 一张图时 CLI 会额外写一行
  `[Image: source: /tmp/…/1.png]`（带 `original 2748x1542, displayed at 2000x1122.
  Multiply coordinates by 1.37 …`）把尺寸与换算系数告诉模型——它是给模型的坐标系说明，
  不是用户说的话。**转录里这一行带 `isMeta: true` + `turnCompanion: true`**（顶上的
  meta 过滤挡得住），但**实时帧上两个字段都没有**（实测 2.1.330：
  `{type:"user", message:{content:[{type:"text", text:"[Image: original 2042x1406, …]"}]}}`）。
  只靠 meta 过滤的话，转录回放正常、**实时流却多一个用户气泡**——用户看到的就是
  「预览图片时，图片突然变成了一串消息」。
  前端 `lib/normalize.isImageAnnotation` 与后端 `history.isImageAnnotation` 是同一份
  规则的两份镜像（**两边都要改**），都只认「整条消息就是这些注解」（多图会连着好几段）；
  用户自己打一句以 `[Image:` 开头的话时后面还有正文，不会命中。
- **实时流上的 `isSynthetic` 就是转录里的 `isMeta`**：CLI 的 stream-json 出口把
  `isMeta` / `isVisibleInTranscriptOnly` / `isCompactSummary` 三个字段统一映射成一个
  `isSynthetic: true`（实测 2.1.337，二进制里就是
  `Ten(e)=e.isMeta||e.isVisibleInTranscriptOnly||e.isCompactSummary||void 0`）。
  所以 `normalize.applyCLI` 的顶部过滤必须**三个都认**（`continuation.isInjectedUserRow`
  已收口成一份），只认转录那几个字段的话，同一条注入行会「实时流里是一个用户气泡、
  刷新之后又消失」。
  这条最典型的受害者是**技能正文**：模型调用 `Skill` 之后，CLI 把整份技能 Markdown 写成
  一条 user 行（转录里 `isMeta: true` + `turnCompanion: true`，实时帧上只有
  `isSynthetic: true`）。不挡的话界面上就是「技能内容被当成用户消息渲染成气泡，
  刷新后会消失」（截图复现过）。
  **别只按文本前缀（`Base directory for this skill: `）去挡**：那是 CLI 的措辞，
  版本一改就失配；`isSynthetic` / `isMeta` 是结构化字段，跟着它走。
  同理，`isSynthetic: false` 是普通消息（CLI 显式写 false 而不是省略），不能当成注入。

## 4.4.2 转录保留期（`cleanupPeriodDays`）与「一次误删 567 条对话」

- **清理我们不做，只是把天数交给 CLI**：claude 自己按 `cleanupPeriodDays`（settings 的
  `cleanup_period_days`，默认 180、范围 1–3650）定期扫 `~/.claude/projects` 删旧转录。
  **没有命令行参数、没有环境变量、也没有 gzip 之类的压缩开关**——只有这一个设置键。
  我们把它写进会话进程的 `--settings`（与命令沙箱**共用同一份** JSON：写成两个
  `--settings` 参数时后者覆盖前者，其中一个静默失效，见
  `process.Options.settingsJSON` 的注释与 `TestArgsCleanupPeriodDays`）。
- **判定依据是 jsonl 的 mtime，不是内容里的 `timestamp`**（实测 2.1.346）：造「内容时间戳
  是 200 天前、mtime 是现在」的文件不会被删，反之会。每条消息追加都会 touch 文件，
  所以**倒计时从「最后一次活动」起算**，不是创建时间。ccweb 打开对话只回放不写入，
  不会给它续命。
- **`--settings` 里的值优先于用户 `settings.json`**（实测：文件写 2、命令行写 180，
  10 天前的转录保留）。所以面板上设多少，ccweb 起的会话就真的是多少。
- **sweep 是全局的，而且每进程每天最多跑一次**（哨兵 `~/.claude/.last-cleanup`，
  记 ISO 时间戳）。它扫的是**所有** project 目录，用「跑 sweep 那个进程」自己那份保留期：
  所以「ccweb 会话带 180 + 终端裸跑 `claude`（无 `--settings`，按 CLI 默认 30）」会互相
  拆台——裸跑那次会把 ccweb 的旧转录一起按 30 天删掉。
  另外**短命进程不跑 sweep**：`claude plugin list` / `--help` / `--version` 跑完不写哨兵，
  ccweb 这些调用是安全的。
- **踩过的坑（代价：567 条真实对话的转录被删，2026-12-13）**：验证「用户 `settings.json`
  里的 `cleanupPeriodDays` 是否生效」时，为了缩小窗口把它临时设成 **5 天**、删掉哨兵、
  跑了个十几秒的 `-p` 会话。那次 sweep 用 5 天窗口扫了**全库**，把 `last_active` 早于
  cutoff 的 567 条对话转录取掉（`conversations.json` 有 682 条记录，只剩 116 份转录）。
  当时只检查了自己造的那两个探针文件，没意识到窗口会扫到真实数据。
  **规则：任何会触发 sweep 的实验，保留期一律给 10 年（3650 天）**——要验证「清理发生
  了」，用**新造的、mtime 明确的探针**，不要靠把窗口调小去撞真实数据。
  这条与「沙箱里跑 `rm` 要限定路径」同一类：**破坏性操作的默认参数取最保守的一档**。
- **恢复不可能**：转录是 CLI 自己删的普通 `unlink`，`~/.claude/backups` 只备份
  `.claude.json`（不含转录），`file-history` 不存对话正文。丢了只能靠文件系统快照，
  而这个部署（btrfs over 飞牛）的 `/vol1/@appdata` 默认没有快照。
- **转录没了之后，`conversations.json` 里的记录会一直留着**，而「取消归档」曾经
  把这些记录放回侧栏：标题还在地显示标题，没标题的显示成「新对话」，点进去才发现
  打不开。根因是**幽灵条目过滤把 `Archived` 与 `Pinned` 并列当成「用户动过就放行」**
  （`conversations_api.go` 第 4 步）——归档只写在元数据里，它**不会**让一条没有转录的
  对话重新可以 `--resume`。清理之后这类条目会成批出现（实测一次清理留下 247 条
  「无标题 + 已归档」），所以这条不是理论问题。
  **判据**：放行只看 `Live` / `withTranscript` / `Messages > 0` / 有标题 / `SupersededBy`
  / `Pinned`；`Archived` 不参与。`Pinned` 保留放行是另一回事——置顶是「我要它排在最前」，
  那是明确意图；而归档只是「收起来」，不该反过来把它重新摆出来。
  有标题的那一类仍然列出（用户认得出是它、只是打不开），**记录一律不删**：
  转录真出现时（或用户改名）要能自己回来。
- **空壳记录有个出口**：历史记录页底部的 `LostConversations`
  （`GET /api/conversations/lost` / `POST …/lost/purge`）列出「有记录、但转录已经
  不在」的那些，让用户自己清掉。
  它与紧挨着的 `OrphanTranscripts` **方向相反，别合并**：那个清的是**文件**
  （老版本软删除的残骸：记录已删、转录还在），这个清的是**记录**（转录已删、记录还在）。
  四条不能省的规矩：
  - **只删记录，绝不碰磁盘**：判据就是「转录不存在」，万一判错了（别的设备刚写出来），
    少一行记录可恢复，删文件不可撤销。所以这里连 `history.DeleteTranscript` 都不调，
    也不写 `deleted` 墓碑（用 `Purge` 而不是 `Delete`）——墓碑只会在
    `conversations.json` 里越攒越多，正是要清掉的东西；
  - **两类来源都要收，这是第一版做窄了的地方**：实测 410 条记录里漏掉 294 条——
    ① 「有标题的」被排除了（160 条）。当时的理由是「用户认得出是它，显示成一条
    打不开的历史比凭空消失好」，但那是**侧栏**的取舍；清理页本来就标着「转录已被
    清理」，留着只让侧栏塞满点不开的行。② 「`deleted` 墓碑 + 转录也没了」（134 条）
    两边都不收：`orphanConversations` 要求「转录还在」才列（它要删文件），所以
    这些**一条都不在那儿出现**。墓碑的唯一职责是「挡住列表重新扫出这条」，
    可它已经没有转录可扫了；
  - **只有两条排除项**：进程还活着（新建的空对话就是这个状态，转录还没写出来）、
    以及 `superseded_by` 非空（`/clear` 换 id 的旧 id 墓碑，它还在挡住「清空前那条
    重新回到侧栏」，删了会让两条并列出现）；
  - **清理那一刻逐条重查**：列表拉到一半、用户点确认之间，对话可能刚被 `--resume`
    写回转录。每一行落盘前再过一次 `history.TranscriptExists`（`history.List` 有
    mtime 缓存，一次请求里两次读也可能隔着一轮 resume），出现的就跳过并回在
    `failed` 里——照着旧列表盲删就是把一条刚开始跑的对话从列表里抹掉。
- **下限是 30 天不是 1**：这个旋钮只增不减才有意义。调小不是「N 天后删」，而是
  「下一次随便哪个 claude 进程启动时，一次删掉一大批还能用的历史」（sweep 每进程
  每天只跑一次）。要腾空间请用逐条删除，不要用这个旋钮。

## 4.4.3 写 claude 用户级 settings.json 的两个键（保留期 / 提交署名）

设置 → CLI 页有两项在**同一个文件**里动手：`cleanupPeriodDays` 与 `attribution`
（`gateway/claude_settings.go` 的 `applyUserRetention` / `applyUserAttribution`）。
两者都是「`--settings` 只管我们起的进程，用户自己在终端里跑 `claude` 看不到它」，
所以必须再写一份到 `$CCWEB_CLAUDE_HOME/.claude/settings.json`。

- **按 `map[string]json.RawMessage` 读改写，绝不反序列化进结构体**：claude 自己还往
  这个文件里写 `theme` / `enabledPlugins` / 未来版本的键，结构体往返会把没声明的
  字段全部抹掉，等于替用户删配置（`TestApplyUserRetentionKeepsOtherKeys` /
  `TestApplyUserAttributionKeepsOtherKeys` 钉着）。
- **文件坏了就不覆盖**：解析失败就返回错误、原样留着。用户可能手写到一半，覆盖
  比「这次没同步上」糟得多。
- **署名必须写对象形态 `{"commit":"","pr":"","sessionUrl":false}`**，不能写
  `"attribution": false`：标量形式要到 **2.1.281** 才被接受，更早的 CLI 会把**整份**
  settings.json 判成坏文件跳过——连带 `cleanupPeriodDays` 失效，于是转录被按 CLI
  默认的 30 天清掉（正是 4.4.2 那 567 条的同类故障）。同理「开启」时**删键**而不是
  写 `true`（写 `true` 同样只有新版认，缺省就是默认署名）。
- **`attribution` 只管 git 提交与 PR 文案**（`Co-Authored-By` 与 PR 描述里的
  `Generated with …`），**管不到模型写进文档正文的徽章**——后者是提示词产物，
  CLI 没有开关。界面文案里别把两件事写成一件。
- 两处写同一份文件，所以**保存时两个补丁要能共存**：`TestPutSettingsSyncsUserAttribution`
  用一份 `{"commit_attribution": false, "cleanup_period_days": 365}` 钉住「一个把
  另一个挤掉」这件事（两个函数各自读改写，顺序错了后写的会丢掉前一个的键——目前
  是按 `applyUserRetention` → `applyUserAttribution` 串行调用，各自重新读盘）。

## WS 重连要补齐断线期间的事件（`sync` / `session.replay`）

- **断开期间 CLI 不会停**：正文、工具结果、回合结束的 `result`（本轮用量、耗时、tok/s
  全在它上面）照常产生，而 hub 只发给**当时**的订阅者。重连后只发一份 `session.snapshot`
  （状态/审批/后台任务）是不够的——消息流是空的，于是「断网时跑完的那一轮」永久缺一段，
  只有整页刷新（重建 store → 整份转录回放）才恢复。曾经就是这个症状。
- **`session.Session` 记一份有界事件缓冲**（`replayMaxEvents` / `replayMaxBytes`，
  变量便于测试调小），每条事件带 `Seq`；`emitData` **在没有订阅者时也要 record**
  （测试、网关未接上都算），否则缓冲里是空的。
- **前端记 `eventSeq[sid]` 水位**，收到 `session.snapshot` 的 `seq`/`epoch` 后决定：
  ① 本地没记过 → 只对齐，不补（消息流刚由转录铺好，补一遍会叠成两份）；
  ② `epoch` 变了（进程被回收/重启后用同一 UUID 又起来，seq 从头开始）→ 整份重放转录；
  ③ 有缺口 → 发 `sync {since, epoch}`。
- **`epoch` 一变，去重集合必须跟着清**（`resetSyncWatermark`）：`appliedSeq` 里装的是
  上一个进程的 1..N，而新进程的序号从 1 重新开始——不清的话新进程的前 N 条事件全部
  命中「已处理」被丢掉，界面上就是「重启之后那一轮只剩后半截」。`syncMissedEvents`
  与 `session.resync` 两条路都要走它（水位、去重集合、对齐窗口、压着的实时事件一起重置）。
- **`session.snapshot` 与 `sync` 都不能省 `epoch`**：只比 seq 会把新进程的前几条当成
  老进程的续集拼上去。`session.resync` 必须回当前 `seq`/`epoch`，否则前端下次重连
  拿同一个过时的 since 来问，来回 resync。
- **补发是一整帧 `session.replay`，不是逐条 SendJSON**：逐条会把补发历史与此刻的
  实时广播交错（两者都只是入队），前端收到的事件顺序就不是产生顺序。
- **前端有「对齐窗口」**（`awaitingReplay`）：sync 已发、replay 未到时到达的实时事件
  先压着，等补发帧到了按 seq 合并应用——否则 result 可能抢在它对应的正文前面。
  1 秒兜底计时器防止没回补发帧时消息一直不动。去重靠 `appliedSeq`（逐条的 seq 集合），
  **不能只按水位跳过**：水位会被抢先到达的实时事件推高，而缺口恰恰在那之前。
- **`session.resync` 之后不能再冲一次对齐窗口**：窗口里压着的那些实时事件，内容已经在
  刚重放的转录里（转录是磁盘上的权威版本，断线期间产生的都写了进去），再应用一遍就是
  同一段正文出现两三遍。resync 只做「整份重放 + 对齐水位」，`pendingLive` 一并丢掉。
- **`session.resync` 的重建是「合并」不是「覆盖」**（`lib/normalize.mergeReplayed`）：
  以转录为主，只接本地 `ts` 晚于转录最后一条的条目（断线时本地插的错误提示等），
  并重排 seq。`settle=true` 顺手收掉本地残留的流式光标——那一轮早就结束了。
- **交界处的去重（`sameReplayed`）要覆盖 `interrupt`，否则界面上是两条「已中断」**：
  中断标记是 CLI 写在转录里的一行，实时帧同时到达浏览器。转录里是写盘时刻、本地是
  到达时刻，本地那条恒晚几十毫秒，于是「本地 ts 晚于转录最后一条」把它当成新条目
  接上去。触发路径实测很常见：**中断一轮 → 重启进程（换档位 / 空闲回收 / 手动重开）
  → 重连的 `session.resync` 整份重放转录**，而转录末尾正是那条标记。判据用
  「标记原文 + 原因 + 5 秒窗」——连按两次 Esc 在 `applyUser` 那边已经折成一条，
  且时间差不会落在窗内。
- **转录回放不能走「CLI 回显去重」**（`applyCLI(..., { replay: true })`）：那套去重
  （`echoAlreadyShown`）的前提是「本地已经乐观插过一条气泡」，只有实时路径成立；而且
  它的轮边界是「上一条 `result`」，**转录里没有 result 行**，边界永远触发不到——整段
  历史都参与比对，用户重复发送的同一句话会被吞（实测一份真实转录里发过 4 次的
  「提交修改」回放后只剩 1 条）。主转录与子代理转录两条回放路径都传这个标记。
- 只有 `/ws?id=` 会话通道有这套东西；系统通道没有会话，`sync` 走不到。


