# 会话模式

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 会话模式（标准 / 极简 / 聊天，对齐 DSH 的预设）

- **极简模式 = `--bare`，不是 `CLAUDE_CODE_SIMPLE=1`**。两者实测（2.1.333）工具面与系统
  提示词完全一样——都是 `Bash / Edit / Read` 三个工具 + 170 字符的
  `You are a Claude agent, built on Anthropic's Claude Agent SDK.` + CWD/Date，
  首轮请求体从 ~48 KB 掉到 ~4.5 KB（这是它真正的价值：最小稳定前缀）。
  选命令行参数的理由：它能用 `supportsFlag` 探测（老版本不认识会直接起不来，静默退回标准
  更糟），而环境变量在 `--help` 里看不出来，且两者还有一处实测差异（`--bare` 仍可显式
  `--mcp-config` 带上服务）。
- **它砍掉的是一整套能力面，不只是工具**：不加载 CLAUDE.md / 项目技能 / 斜杠命令 / 插件 /
  hook，**不连接任何 MCP 服务**（用户级 `.claude.json` 里的在 `init` 里根本不出现）。
  所以内置搜索、自动化任务、内置浏览器（三个 `ccweb-*` 服务）在这一档全部不可用。
  **不要为此在对话区挂提示条**（见下面那条），能力面写在胶囊菜单的描述里。
- **不认识的模式值一律折回标准**（`manager.NormalizeMode`）：模式是纯 UI 选择，为一个
  拼错的值让会话起不来不值得。`supportsFlag("--bare")` 不通过时也按标准起，`Info.Mode`
  如实报 `standard`——界面与进程必须一致，不能写着极简却跑着全量工具。
- **别做成 DSH 那种可拼装的预设**：claude 这一侧没有「复制一份预设改改」的能力，
  `--bare` 是一个固定的档（工具集合硬编码）。想加「极简 + Grep」这种组合只能走
  `--tools`，而那**不是**极简模式（系统提示词仍是全量版，只省到 ~15 KB，实测）。
- **PTC（程序化工具调用）在 ccweb 里不可用**：`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`
  对非官方 `ANTHROPIC_BASE_URL` 直接回 `code_mode_refusal: "provider"`，带
  `ANTHROPIC_AUTH_TOKEN` 则是 `credentials`，只在官方直连 + 纯 `API_KEY` 才继续往下走。
  本项目的基础能力就是自定义中继，所以不要接它。
- **任务清单工具加不回来**：`--bare` 的集合是封闭的，`--tools` / `--allowedTools` 都补不进去
  （实测）。`sessionToolRules` 里那份 `TaskCreate` 等照样传，只是没有对应工具，不会报错。
- **审批链路不受影响**：实测 `--bare` 下 Bash 照常发 `can_use_tool`。但**不能去掉
  `--permission-prompt-tool stdio`**——少了它，受限会话里的写操作会变成静默 fail-closed。
- **模式是进程启动参数，对话开始后改不了**：CLI 没有能改它的控制请求（与模型 / 推理强度
  同一条规矩）。所以入口只有两处：新对话页那枚胶囊，以及设置 → CLI 的「默认会话模式」
  （后者只决定下一张新对话页默认选哪一档，只存本机）。想换模式就新建一条对话。
- **两处入口各管一层，不能互相写**：胶囊写 `store.newChatMode`（只管这一次，新建结束
  复位回 `null`），设置页写 `sessionModePref`（本机默认）。让胶囊顺手写 localStorage
  的话，用户在新对话页试一下极简就等于把默认档也改了，而设置页上那个值会莫名其妙地变。
- **极简对话不在正文上方挂提示条**：试过「这条对话运行在极简模式…」那一行，用户明确
  不要——模式是他在新对话页自己选的，再提醒一遍是噪音。要说明能力面就写进胶囊的菜单
  描述（`meta` 那一行）里，那里才是做选择的地方。那一行**只写「仅 Bash 与文件读写」**：
  完整清单（MCP / 技能 / hook / CLAUDE.md）塞进菜单会被截成半句（截图里就是
  「不加载 MCP、技能、hook 与…」），读起来像坏掉的文案；完整版留在按钮的 `title` 悬停里。
- **恢复必须沿用记录里的模式**（`Server.conversationMode`）：记在 `conversations.json` 的
  `mode` 字段里。四条「按同一个 id 重新拉起进程」的路径都要走它——`POST /api/session`
  的 resume、改代理后的批量重启、定时任务投递、MCP 回调。漏一处，那一条路径就会把极简
  对话悄悄换回标准（模型突然能调 MCP，而界面上什么都没变）。
  **不认请求里带的 `mode`**：换个页面重开对话时 bootstrap 的 resume 不带它，前端传个默认值
  也一样，都会让模式漂回去。
- **`Info.Mode` 描述的是当前这个进程，`conversations.json` 里的 `mode` 才是用户的选择**：
  列表接口（`conversationEntry.Mode`）以元数据为准，只有元数据里没有（老对话、还没落元数据
  的空对话）才回落到进程报的那份。
- **换模式不复用空壳**：`createSession` 发现同工作区的空对话与本机当前选择不一致时，把它当
  「别处的空壳」收掉并在目标目录新建。复用等于「进了那条按另一个模式起的对话」——用户在新
  对话页选的档位被静默忽略。
- **胶囊上换档要立刻落到进程上**（`applyBlankChatMode`），不能等发第一条消息：新对话页几乎
  总已经站着一条空壳——首屏 bootstrap 与点「+」都按「设置里那一档」把进程起好了。改档只写
  `newChatMode`，而把 `mode` 发给后端的只有 `createSession`，那时它根本不会再跑一次，发消息
  走的是那条**已经在跑的进程**。于是界面写着「极简模式」，模型却能调 MCP（截图复现过）。
  - 用 `restartSession`（**同一 id**）而不是 `createSession`：后者会把这条空壳当「别处的空壳」
    收掉再新建一条，id 就变了——而草稿此刻正按这个 id 存（`draftKeyFor(activeId, …)`），
    换 id 等于把用户刚打完的那段话弄丢。空对话没有任何内容可丢，同 id 重开是干净的。
  - **不做二次确认弹窗**：与切提供商 / 推理等级不同，这里判据是 `isNewChat`——只在空对话上
    生效，没有任何一轮会被中断、也没有上下文可丢；而用户点的是自己刚点的单选菜单项，
    再问一遍「你确定吗」是噪音。
  - **收敛而不是「重开一次就完事」**：`restartSession` 按 id 去重，快速点「极简 → 标准」时
    第二次拿到的是第一次那份**在途**任务（它起的是极简）。所以 `applyBlankChatMode` 是单条
    串行循环，每轮开头重新读 `newChatMode`，直到进程报的模式与界面一致为止。
  - **重开成功后还要核对进程实际报的那一份**：`Info.Mode` 才是事实，胶囊上的选择只是意图。
    对不上时**只陈述观察到的事实**（「未能切换到极简模式，进程仍按标准运行」），不要断言
    原因——至少有两条路径会这样，前端分辨不出来：老版本 claude 不认识 `--bare`（manager
    按标准起，见 `supportsFlag`）；或者这条对话在 `conversations.json` 里已有记录，而后端
    resume 时**记录里的模式优先于请求里的**（见 `handleCreateSession`）。猜错原因比不说更糟：
    用户会去升级 claude，然后发现还是不行。


## 页头那枚只读模式标签

- **已有对话的页头（`TopBar` 标题右侧）显示「标准模式 / 极简模式」**，对齐 DSH。它回答的是
  「这条对话现在跑在哪一档」——`conversations.json` 里的 `mode` 优先，没有记录才落到进程
  报的 `Info.Mode`，与列表接口、`/` 指令过滤同一套口径。
- **只读，是 `span` 不是 `button`**：模式是 `--bare` 启动参数，CLI 没有能改它的控制请求。
  摆一颗点了没反应的按钮（或者点开提示「请新建对话」的菜单）比不摆更糟。
- **新对话页不给这枚标签**：那里已经有 `ModePicker`（用户的**选择**），页头再写一份就是
  两处来源，而它们此刻正好可能不同（胶囊刚改档、进程还没重开）。`ChatPane` 只在
  `!newChat` 时把 `mode` 传给 `TopBar`；不传就整枚不渲染。
- **显隐是实测宽度，不是容器查询阈值**：第一版写的 `@max-[20rem]:hidden`（这一格 < 320px
  就藏）错得很典型——用户的窗口里标题格只有 ~190px，标签 64px 明明放得下，却被整枚挡掉
  （截图报过）。容器查询是**事先写死**的分界，而这一行要放的东西每次都不一样：标题长短、
  语言（英文文案更长）、根字号可调、右侧按钮个数也会变。
  现在的判据（`TopBar` 的 `tagFits`）：`这一格实测宽度 ≥ 标签实测宽度 + 8 + min(标题自然宽, 72)`。
  - 量的是 `scrollWidth`（标题的**自然宽度**），不是 `clientWidth`：带着 `truncate` 时后者
    只剩可用宽度，读不出「这段字本来要多宽」。
  - 标签被上一次判定藏起来时宽度是 0，量之前先摘掉 `hidden`，在同一个 layout effect 里量完
    再放回（浏览器不会画出中间态）。
  - **标题长不构成收起标签的理由**：长标题本来就该截断，拿它当理由等于「标题长的对话永远
    看不到模式」。所以取 `min(自然宽, 72)` 当下限，不跟着标题一起涨。
  - 观察的是**这一格**（`ResizeObserver`）而不是视口：右侧按钮出现/消失、两侧栏抽屉、
    分屏都会改它，而视口可能一点没变。
- **它不承担告知能力面的职责**：极简模式下「MCP / 技能 / hook 用不了」那句仍在胶囊菜单的
  `meta` 与按钮 `title` 里（见上面「不在正文上方挂提示条」那条），别挪到这里。


## 聊天模式（chat，对齐 DSH 的 chat preset）

- **它是组合参数，不是新机制**：`--bare` + `--tools ""` + 只连内置搜索的
  `--mcp-config <内联 JSON>` + `--strict-mcp-config` + `--append-system-prompt`。
  目标是对齐 DSH 的 `chat` 预设：**一个本地工具都没有，只有联网搜索**（那边是
  `web_search` / `web_fetch` 两个工具 + 一句人设）。实测 2.1.337 首轮请求体
  ~1.2 KB（极简 ~4.5 KB、标准 ~48 KB），工具表就 `mcp__ccweb-web__web_search` 与
  `mcp__ccweb-web__web_fetch` 两条。`--bare` 单独存在时仍给 Bash/Edit/Read，
  **`--tools ""` 才是空集**；`--tools` 在 `--bare` 下生效。
- **`--bare` 下 MCP 的 `instructions` 不会并进系统提示词**（实测：非 bare 的请求体
  里有 `# MCP Server Instructions` 一段、bare 整段消失）。`ccweb-web` 的
  `webInstructions`（顶替了内置 WebSearch、免费档证据等级、抓不动怎么办）会一起丢
  ——所以 `--append-system-prompt` 必须带，那段文案在 `process.ChatSystemPrompt`。
- **`--mcp-config` 由装配层给、不自己拼**（`gateway` 的 `SessionToolRules` 同一套
  口径）：内置搜索**被用户停用**时不给它 → 聊天模式退化成零工具的纯对话。内联的
  那份要与用户级配置里那条服务逐字段一致（command 跟当前可执行文件、env 跟数据
  目录 / 设置文件），见 `mcp.InlineConfig` 与 `main.go` 的 `SetChatMCPConfig`。
- **聊天模式没有文件工具，附件必须内联**：`readableAttachmentPath` 在聊天模式返回
  空串（不建路径、不 Pin），`protocol.UserMessageWith` 于是把文本 / PDF 就地内联
  （`<file name=…>` / document block），图片也不附路径旁注。判据走
  `conversationIsChat`（记录优先、没有记录才落到进程报的 `Info.Mode`；空对话还
  没落元数据时就是靠后者）。**不走路径引用**：`fileHandleText` 那句「Read that
  path with your file tools」在聊天模式是一条不可能执行的指令（DSH 现在就是这个
  缝）。同理 `@` 文件引用在聊天模式**禁用**（`useMention` 的 `disabled`）——菜单
  能选、发出去却读不了，比不弹菜单更糟。
- **没加 Read 是刻意的**：加了 Read 就能读工作区里的任意文件（`--allowedTools` 是
  预放行、不是围栏），「只对话、不碰工作区」这个承诺就破了。要多一个「只读」档
  应该是第四个模式（`--bare --tools "Read,Grep,Glob"`），不是把 Read 塞进聊天模式。
- **`supportsFlag` 两个都要探测**：`--bare` 与 `--tools`，任一不过就按标准起、
  `Info.Mode` 如实报 `standard`（与极简同一条降级）。
- **聊天模式不授权附件目录**（`--add-dir` 不给）：没有文件工具，授权了也没人读。
- **`schedule` / `bot` 的 `TaskSettings.Mode` / `BotDefaults.Mode` 白名单要认得
  `chat`**（原来只认 `minimal`，不认识的一律清空为「跟随全局」）。`mcp-ccweb` 的
  `schedule_create` / `schedule_edit` 的 `mode` enum 同样要加，否则模型建的聊天
  定时任务会被静默折回标准。
