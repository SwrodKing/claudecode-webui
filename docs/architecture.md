# 架构与功能说明

> 本文件是根 `AGENTS.md` 第 1 节（项目功能总览）的完整版。主文件只留一句话摘要。

## 1. 这是什么

把本地 `claude` CLI 包装成可视化 Web 控制台：

- **单 Go 二进制**，前端产物用 `go:embed` 打进去；
- **两条入口**：unix socket（前置网关注入 baseurl 前缀反代，本机可信）与直连 TCP 端口
  （默认**关闭**，开启后端口 3141、挂在根路径、不需要 baseurl，必须用访问密码登录）。
  开关/端口/密码在「设置 → 访问」里配，密码只存 PBKDF2 摘要；unix socket 入口不校验该密码；
- 后端**常驻 claude 子进程**，通过 `--input-format stream-json --output-format stream-json`
  双向 NDJSON 通信；
- 主对话区**不做终端模拟**，全部结构化渲染：消息流、thinking、工具卡片、diff、审批面板；
  一轮里的**最终回答前面有一条分隔线**（`lib/process.replyDividerIds`）：
  模型常先说「我先看一下这个文件」、跑完思考与工具后再说真正的结论，两者之间
  没有任何边界时读起来像同一段话被截成两截，也看不出后半截才是结论。
  **只给最后一段画、而且只画一条**——过程收起之后，一轮里的过渡正文全部连在一起
  （思考与工具被折成了上面那一行「已完成」），逐段加线就是满屏横线，那是噪音不是
  分界。只有一段正文时不画（纯问答不需要边界）；最后一段之前没跨过过程（思考或
  工具）时也不画（上游把一条回复拆成多个 text 块很常见，凭空多一道线会显得像另起
  了一轮）。被「仅最终回答」藏掉的回复不参与判断——那一档下过渡正文随过程一起收起，
  所以收起态只剩一段正文、一条线都不画；**点开收起行之后过渡正文跟着回来**，那时才重新
  按同一套规则算出那一条（「收没收起」必须只有一份判据，见 `lib/process.collapsedTurns`，
  渲染与隐藏共用它，两边各算一遍就会点开之后只剩过程、过渡正文仍不出现）；
  **这一轮还没结束就一条都不画**（`TurnSpan.finished` → `replyDividerIds` 的第三个参数）：
  跑到一半时最后一段正文只是「此刻说到哪」，模型还会接着说下去，按它画线的话线先挂在
  过渡正文上（截图里那道压在思考过程上方的横线），等真正的结论来了又跳下去。最终回答
  只在轮次收尾之后才成立；
  **它和「已完成」下面那条线都用主题色**（`border-brand/60`）：两条线是同一类边界
  （过程与结论的分界），灰细线在正文里几乎看不见，读起来像排版失误；
- 右侧栏（桌面停靠 / 移动端全屏）是标签页：文件、Git、**轨迹**、以及每个终端各占一个标签
  （开始页的卡片叫「执行轨迹」，标签条上简写成「轨迹」），`+` 回到开始页；
  **标签可以拖动换顺序**，顺序与宽度都按工作区记在本机；桌面还能**全屏**（铺满视口）与
  **分两栏**（两栏各自一排标签，对齐 DSH 的 Split / Fullscreen），移动端抽屉不提供这两项。
  文件页顶部显示**完整
  工作区路径**（宽度不够从开头省略），并带一个工作区范围的名称/路径搜索
  （300ms 防抖，目录命中会在树里展开定位）。终端是真正跑在 Linux PTY 上的 bash，
  `xterm.js` 只做渲染；
- **授权目录 = 工作区**，持久化在 `workspaces.json`；对话列表来自 claude 转录 +
  `conversations.json` 元数据，启动时恢复上次对话（`--resume`）而不是新建；
- 左侧栏的工作区行（对齐 DSH）**只有图标 + 名字**，不显示对话计数：平时是文件夹，
  收起与展开用**两张不同的文件夹图**（`IconFolder` / `IconFolderOpen`），悬停/聚焦时
  同一图标位换成展开方向箭头（触屏没有 hover，开没开着只能靠那两张图）；
  组里有当前对话时图标带主题色。一个工作区的会话超过 5 条只露最近更新的那 5 条，
  其余折成一行「展开其余 N 个会话」（`sidebarView.SESSION_GROUP_LIMIT`，收起工作区时
  复位；搜索时全露）。折叠的是**排好序之后的尾部**，所以「最近更新」在收起状态下也成立；
- 设置页分「通用 / CLI / 目录 / 加速 / 部署 / 访问 / 关于」：通用放主题、
  语言、字号、会话标题节奏、过程展示与收起时机、**繁忙时的发送行为**（排队发送 / 插话发送，
  Enter 与发送按钮共用一档、Ctrl/⌘+Enter 用另一档，只存本机），以及最底部的「自定义」
  （计时行那一句文案，显示宽度 6–12、汉字算 2，只存本机，见
  [frontend/docs/pitfalls/styles.md](../frontend/docs/pitfalls/styles.md) 第 6 节末尾那条）；
  CLI 页（第二页）
  自上而下是：默认会话模式 → **默认权限**（新建会话用哪一档；沙箱开 / 关各存一份，
  切换开关不互相覆盖）与**命令沙箱开关**（见 [`4.27`](./pitfalls/sandbox.md)）
  这两行**紧挨着**（档位集合由沙箱开关决定，分开放会让人在一个页签里找不到另一半）→
  常驻会话数（默认 8，范围 6–12，步进 2，`manager` 新建时现读）→ 空闲回收（分钟）→
  子代理限制（并发上限默认 10、递归深度默认 1 = 关闭嵌套）→ **最末一项是免审批命令前缀**
  （见 [`4.27`](./pitfalls/sandbox.md)；沙箱关掉时整份失效）。
  子代理那两项：它们只是交给 claude 子进程的环境变量（`settings.Env()` 注入
  `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` / `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`，
  只在会话启动时生效），与「这条对话现在怎么跑」无关，日常最少动。
  **页头那句说明别简化成「只有子代理要新建会话」**：默认会话模式（`--bare` 启动参数）
  与默认权限（建会话时那一档）同样只作用于新建的会话，只是它们的位置被「默认权限紧挨着
  命令沙箱」那条约束钉住了，不能跟着挪到底部；
  另外四页各管一件事：**加速**（HTTP 代理 + 注入 claude 的 npm 镜像源，两项都是进程启动
  环境变量，保存走 `POST /api/settings/proxy` 重开全部会话）、**部署**（claude 版本的下载源 /
  安装 / 切换，以及命令沙箱依赖 bubblewrap）、**目录**（飞牛已授权目录的查看/添加/撤销）、
  **访问**（端口访问开关、TCP 端口、访问密码〔单密码，无用户名〕与**登录有效期**——12–72 小时、
  步进 12、默认 24；会话落盘，重启进程不掉登录，见 [`4.15`](./pitfalls/access-auth.md)）；
  **模型页不在这里**（见下面那条功能区）；
- 左侧栏功能区（对齐 DSH）是**整页视图**，不是弹窗：模型 / 插件 / MCP / 技能中心 / 自动化任务 /
  历史记录打开后接管「左侧栏以外的剩余区域」（移动端铺满视口），入口在原地高亮，再点一次
  回到对话；每一行右侧的图钉可取消固定，被取消的入口移入「更多」（点条目照样进入，
  行尾图钉可固定回来），固定状态只缓存浏览器（`ccweb-sidebar-feature-hidden`），
  不进 `settings.json`；模型页（每个提供商的推理强度/图片能力/上下文窗口/最大输出/子代理模型）排第一，
  原来在设置页签里的「模型」已整页搬过来，设置抽屉里不再有它；
- 侧栏底部只有「设置」（需要时再加更新提示 / 退出登录）：**对话连接状态不显示**，
  它既不能点也不改变任何行为，那颗绿点只是噪音（进行中 / 待审批已经由会话行的 `StateDot` 表达）；
- **会话模式（标准 / 极简）是进程启动参数，对话一开始就固定**：新对话页在工作区选择器
  右侧有一枚模式胶囊（`WorkspacePicker.tsx` 的 `ModePicker`），选中的档位随
  `POST /api/session {mode}` 发给后端，落进 `conversations.json` 的 `mode`；设置 → CLI 页
  顶部是**默认档位**，只存本机（`ccweb-session-mode`，与主题同一类，不进 `settings.json`）。
  **胶囊只改「这一次新建」**（`store.newChatMode`，`null` = 没选过、用默认档；
  新建结束复位回 `null`），绝不写回本机偏好——那是设置页的事，在胶囊上随手选一次
  不等于改了全局默认。存 `null` 而不是把偏好抄一份，设置页改完默认档之后正开着的
  新对话页才会立刻跟上。
  极简模式 = `--bare`（见 [`4.24`](./pitfalls/session-modes.md)），不是 `CLAUDE_CODE_SIMPLE` 环境变量（理由也在 4.24）。
  **恢复 / 重启一律沿用记录里的模式**，不认请求里带的（`Server.conversationMode`）：
  按请求来的话，换个页面重开对话、改代理重启、定时任务投递都会把极简悄悄换回标准。
  复用同工作区的空壳时若模式与当前选择不一致，**不收那条空壳当新对话**——照「换工作区」
  那条逻辑把它收掉、在目标目录新建，否则用户在新对话页选的档位会被静默忽略；
- 输入框 `+` 是添加菜单（对齐 DSH）：本地文件/图片、从飞牛选择、以及 claude 的 `/` 指令；
  输入 `@` 打开工作区文件引用（Tab 进目录、Enter 引用，菜单里也能调起飞牛选择器，见 [`4.16`](./pitfalls/mention-tasks.md)）；
  附件随 prompt 发送，其中图片在用户气泡里直接显示并可点开大图（粘贴截图也走这条路）。模型与推理等级是 DSH 风格的两级菜单（按提供商分组，不显示图片标记；
  档位是「默认（不向 API 声明）+ 模型声明的档位」，默认选中「默认」；**切换档位要重启进程，
  确认即重开**（`--effort` 只在启动时固定，CLI 没有 `set_effort`）——不要做成「等这一轮
  结束再自动重开」：延迟重开是逐会话状态，而档位是逐对话的设置，两者一叠加，在 A 里改完
  档位之后 B 的底栏也会挂上一条「将在重开会话后生效」，而那条对话的进程根本不是在那个档位
  下起的。所以和跨提供商一样先 `askConfirm`（重启会中断正在进行的一轮），不确认就什么都不改；
  **模型 / 提供商 / 推理档位都是逐对话的**：设置里的 `selected` 只是**新建对话的默认值**，
  在一条已有对话里选模型只改这一条（先 `PATCH /api/conversations {provider,model,effort}`
  落进记录，再热切换或重开），并顺手把 `selected` 更新成这一份——那是「下一张新对话页
  默认用哪一档」，**不会回头改别的已有对话**（它们各读自己的记录）。旧行为是重开任何
  对话都读全局，于是列表里每一条都跟着换（用户报的「切换模型时所有对话的模型都同步
  切换」）。重开任何已有对话（resume / 空闲回收 / 改代理 / 定时投递 / 分叉）都必须读
  `conversations.json` 里记的那份（`manager.ModelRef`），不能回落到全局 `selected`；
  （**没有「启动预热」这个来源**：`CCWEB_AUTO_START` 与 `main.go` 那个预热块都已删除，
  重启进程不会拉起任何对话，见 [`4.4`](./pitfalls/persistence-replay.md)。）
  只有新建会话与「记录里还没有模型」的老对话才用全局。**跨提供商切换模型要重启进程、但不新建对话**：地址与密钥是进程启动时的
  环境变量，CLI 没有能改它们的控制请求；所以按同一 id `close` → `POST /api/session {resume}`
  （空对话由后端 `StartFresh` 同 id 新建），界面先 `askConfirm`——重启会中断正在进行的一轮。
  **不要 close + create 新对话**：那会丢掉当前上下文，并在侧栏堆出一串「新对话」；
- 左侧栏品牌图标使用 `frontend/src/assets/claude-code.svg`；鉴权页（TokenGate）复用同一个
  `BrandMark`（不套色块：logo 本身就是陶土色）；浏览器标签页图标（`index.html` 的
  `<link rel="icon">`）也指向这一份 SVG，不要另放一份 favicon 让两处图标各自漂移；
  前端不允许呼吸灯/无限 pulse 动画。

部署约定：**只部署 `ccweb` 本身**。`claude` 不随包分发、也不回退 PATH、也不接受环境变量覆盖：
只能由「设置 → 部署」从 npm 平台包按版本下载到
`CCWEB_DATA_DIR/claude/versions/<版本>/claude`，面板里切换生效版本。


## 2. 分层架构

```
浏览器 (React)
   │  WebSocket /ws?id=<session>
   ▼
gateway（unix socket，网关前缀 baseurl；TCP 端口 3141，根路径）
   │  订阅/广播
   ▼
hub ── manager ── session ── process ── claude (NDJSON)
                                         │
                     history ← ~/.claude/projects/**/*.jsonl

右侧栏：gateway ── fsapi（文件树/预览）
                 ── gitctl（系统 git CLI）
                 ── terminal（PTY + /ws/terminal）

对话：gateway ── conversation（conversations.json）
              ── history（claude jsonl 摘要 + transcript 回放）
              ── manager.ResumeWithModel（--resume <uuid>）
                          │ 空对话没有转录时走 StartFreshWithModel（同一个 UUID）
                          ▼ 去重在 createOnce 的 "id:"+id 键上
```

分层职责（**不要跨层调用**）：

| 层 | 可以依赖 | 禁止 |
|---|---|---|
| `gateway` | manager 接口、history、project、workspace、authz、hub、fsapi、gitctl、terminal | 直接操作 `exec.Cmd`、直接读 claude 输出 |
| `fsapi` | 标准库 | HTTP / 鉴权（由 gateway 负责） |
| `gitctl` | 标准库、系统 `git`、`netproxy`（只拿代理环境变量） | shell 拼接、HTTP |
| `terminal` | 标准库、Linux PTY ioctl | HTTP / WS 帧（由 gateway 负责） |
| `conversation` | 标准库 | claude 转录解析（由 history 负责） |
| `agent/manager` | `agent/session`、`agent/process`、config、settings | 处理 HTTP / WS |
| `agent/session` | `agent/protocol` | 知道文件系统布局、知道前端协议 |
| `agent/process` | 标准库 | 启动会话、解析 NDJSON |
| `claudebin` | 标准库 | 启动 claude、决定会话参数 |
| `trimapi` | 标准库 | 知道 HTTP 路由 / 前端协议（只经飞牛 apiscope socket 出站） |
| `schedule` | 标准库 | 起会话 / 发消息 / 建对话（只算时间、存任务、调 deliver 回调） |
| `agent/protocol` | 标准库 | I/O、状态机 |

`gateway` 对 manager 只依赖 `SessionManager` 接口（见 `gateway.go`），
这样网关可以在没有 claude 二进制的机器上跑单测。

