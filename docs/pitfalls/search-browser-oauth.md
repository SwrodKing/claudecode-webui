# 内置搜索 / 远程 MCP OAuth 与官方连接器

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 内置搜索（`internal/search` + `ccweb mcp-web`）

- **走 DeepSeek 的 Search / Fetch API，一次 HTTP，不花模型回合**：`POST {base}/search`
  `{query,count,need_content:false}` → `results[]`（title/url/snippet/summary/date）；
  `POST {base}/fetch {url}` → **JSON 信封** `{"content":"<页面 Markdown>","title":…,"url":…,
  "content_length":…,"content_type":"text/markdown","status_code":200,"truncated":…,
  "context":{…}}`（**不是**裸 Markdown；实测 2026-12 本机 109 条真实结果全是这个形状）。
  `search.Fetch` 必须解出 `content`（`unwrapFetch`），否则整串 JSON 会直接灌给模型与卡片
  （踩过：115 条抓取结果全是 `{"content":…}`，卡片把它当正文读）。解 JSON 失败 / 老网关
  回裸 Markdown 时**原样返回**，不能把正文丢掉（`TestFetchBrokenJSONNotDropped` 钉着）；
  `truncated: true` 补一句「已截断」。base 默认 `https://api.deepseek.com/v1/tools`，
  可填自建网关的完整前缀（含 `/v1/tools`，不含 `/search`）。
- **`web_fetch` 的卡片按两套正文排版**（`frontend/src/lib/webTools.parseFetchResult`）：
  DeepSeek 那一路的 `content` 是 **Markdown**（`**标题**: …`、`#`、`[]()`、围栏代码块），
  卡片走 `Markdown` 组件渲染；直连抓取（`internal/fetch` 的 HTML→文本扫描器）是**纯文本**
  （表格压成 `a | b`、代码压成反引号），仍走 `<pre>` 保住缩进。**旧转录里 DeepSeek 的抓取
  结果仍是 JSON 信封**（后端修好后不会重写历史），卡片必须认出来并解开——不认的话那 115 条
  历史对话永远是一坨花括号。`parseFetchResult` 的 `markdown` 字段就是这两档的开关。
- **`web_search` 有免费兜底，`web_fetch` 没有**（`internal/search/free.go`）：配了密钥走
  DeepSeek，没密钥或它失败就落到 DuckDuckGo（html → lite）→ Bing。抓取只有 DeepSeek 那
  一路，缺密钥时必须明确报「抓取需要密钥」并指向内置浏览器——说成「搜索缺密钥」的话，
  模型会去重试 web_search。

  免费档的三条实测约束（2026-12，本机 NAS 出口，别凭直觉改）：
  - **反爬按出口 IP 打标，不按账号**：DDG html 第一次 200/10 条，后来直接 202。
  - **两个方向都要试，但顺序按引擎定**（`fetchSerp` 的 `preferProxy`）：实测国内家用宽带
    上 DDG 的 `184.72.1.148:443` **直连是 TCP 超时**（被墙），只能走代理；而 Bing 直连
    0.7s 就有结果、走代理反而更容易拿空页或无关缓存页。所以 **DDG 先代理、Bing 先直连**，
    另一个方向作为兜底。只做一个方向，任何部署都会有一半引擎用不了。
    没配代理时 DDG 会撞一次 5s 超时，然后**同站点的 lite 被短路跳过**（同一 CDN，白等
    第二个 5s 拿不到别的结果），Bing 接手——实测无代理 5.5s、有代理 7s 都能出 10 条。
    真正的建议仍然是「去设置里填代理」：全是网络错误时工具结果里会明确这么提示。
  - **Bing 的 `mkt` 必须与 `Accept-Language` 配对**：mkt=zh-CN 配 en 头、mkt=en-US 配 zh 头
    都实测返回 0 条，配对了才有结果。`MarketAcceptLanguage` 就是这条映射，设置页的
    「搜索地区」只填一端（market），语言由它反推。
  - **Bing 会返回完全无关的页面**（不是空页）：实测拿到过腾讯新闻首页的 HTML，0 个
    `b_algo`。所以 `looksRelevant` 是硬要求——没有它，「搜不到」会变成「把垃圾喂给模型」。
    同理，Bing 新版 SERP 的结果链接是 `bing.com/ck/a?!&&p=…` 的 opaque 跳转（不再带
    `u=a1`），解不出真地址，只能从 `<cite>` 取域名填 `Result.Site`。
  - **失败要分类**（`classifySerp`）：反爬才冷却（10 分钟，落盘到
    `CCWEB_DATA_DIR/search-cooldowns.json`），网络错误只换下一个引擎。冷却必须落盘：
    `mcp-web` 是每会话一个子进程，放内存等于每个新对话都重新撞一次墙。
  - **结果必须标明真实生效的引擎**：免费档只有标题/链接/短摘要，没有 DeepSeek 那种
    模型向 summary，模型要靠这句话判断证据够不够。
- **密钥与对话密钥分开**（`search_api_key`）：搜索按次计费，不能默认复用对话密钥。
  与提供商密钥同样的语义：空串=沿用旧值，清空要 `clear_search_key`。
- **注册形态是用户级 MCP 服务**：`mcpServers["ccweb-web"] = {command: <本二进制绝对路径>,
  args: ["mcp-web"], env: {CCWEB_DATA_DIR, CCWEB_SETTINGS_FILE}}`。不要换成
  Claude Code plugin：那要走 marketplace 与 `claude plugin`，本项目没有这条链。
- **`ccweb mcp-web` 的 stdout 是协议通道**（换行分隔的 JSON-RPC 2.0）：任何日志只能写
  stderr，往 stdout 打一行字就会让 claude 侧解析失败。
- **工具错误作为工具结果返回**（`isError: true` + 可读原因），不要发 JSON-RPC error：
  模型看不见 JSON-RPC 错误，只能干等；而 401 / 「未启用」这类信息它自己就能改。
- **每次工具调用现读 settings.json**：界面上改基地址/密钥不用重开会话（子命令进程还在）。
  但**启用 / 停用要重开会话**——MCP server 是会话启动时连接的。
- 搜索输出必须限长（结果 6k 字符 / 抓取 40k 字符，按 rune 截断）：这是直接进主对话
  上下文的内容，塞满就毁了会话。
- 内置搜索（DeepSeek 那一路）的 HTTP 请求同样要接 `netproxy`（`search.SetProxySource`），
  否则「配了代理但搜索不通」。**`ccweb mcp-web` 这个子命令要自己接**：它是独立进程，
  主进程里那套 `SetProxySource` 不会继承过来（`http.ProxyFromEnvironment` 只读启动时的
  环境变量）。**免费引擎是例外**：它显式直连（`Transport.Proxy = nil`，不看环境变量）、
  网络层失败才用设置里的代理重试一次——理由见上面「反爬按出口 IP 打标」。
- **定位 `settings.json` 复用 `config.Load`**，不要手拼路径、更不要用相对路径兜底：
  子进程的 cwd 是用户的工作区，`data/settings.json` 会去读工作区里那份文件。
- **`initialize` 的 `instructions` 也要写**（`webInstructions`）：MCP 工具的 `description`
  只说得清「单个工具怎么用」，说不清「这个工具顶替了谁」。会话参数里
  `--disallowedTools WebSearch,WebFetch` 把内置那两个抹掉了，模型只看得见「工具没了」，
  看不见原因。现在的三句话是：① 这是替代品；② `web_search` **有免费兜底**（结果里会标
  来源，免费档证据等级更低）；③ `web_fetch` **没有**兜底，缺密钥时改用内置浏览器
  （`ccweb-browser`）。
- **这条服务永远注册，不再看「有没有密钥」**（`EnsureSearchMCP`）：免费兜底之后，
  「没密钥就摘掉服务」会让免费引擎永远用不到。想关掉只有一条路——MCP 页的「停用」
  （`Disabled`，重启后保持）。
  **别把这个条件加回来**：它与 `webInstructions` 是同一个决定的两半，改了注册条件却
  留着「没配密钥 → 用浏览器」的说明，模型会以为搜索不可用而直接不试；反过来只改说明
  不改注册，则说明根本到不了模型那里（服务没连上，`instructions` 不存在）。
- **MCP 工具默认是"延迟加载"的（2.1.325 起）**：默认开着 tool search，MCP 工具**不进**
  请求的 `tools` 数组，只在一条 system-reminder 里**一行一个裸名字**列出来（内置
  `WebSearch`/`WebFetch` 也在同一份名单里，实测 12 个工具 + `ToolSearch` +
  `DeferredToolPlaceholder`）。模型看到的不是「这是个搜索工具」，而是字符串
  `mcp__ccweb-web__web_search`——所以「让模型知道能用搜索」过去只能靠用户 CLAUDE.md 硬写。
  修法：注册时写 **`alwaysLoad: true`**（claude 配置字段，等价 API 的 `defer_loading:false`，
  实测工具带上描述直接进 `tools`，其余内置照旧延迟）。工具**描述**因此要写触发条件，
  不能只写「这是什么」；这是模型唯一的判断依据。
- **会话层的两条工具规则由装配层注入，不改用户的 settings.json**：`--disallowedTools
  WebSearch,WebFetch`（内置那两个在自建中转下走服务端工具通常调不通，却会和 MCP 那条抢
  选择；实测连延迟名单里都会一并消失）+ `--allowedTools mcp__ccweb-web__web_search,…`
  （MCP 工具默认要过 `can_use_tool`，每搜一次弹一次审批之后模型就学会不用它了；代价是
  它会自己花搜索费）。注入口是 `manager.SetToolRules`，规则本身算在
  `gateway.SessionToolRules` 里，**条件必须是「搜索已启用」且「这条 MCP 真的在配置里」**
  ——否则等于把内置搜索挡掉却换不上任何东西，比原来更糟。
  **「在配置里」不等于「出现在 `mcp.Manager.List` 里」**：那个列表把「停用暂存」的条目
  也带出来了（界面要能看到并重新启用），停用的服务已经摘出 claude 的配置、会话根本连不上。
  只按名字匹配的话，用户在 MCP 页停用内置搜索之后就变成「搜索没了、内置 WebSearch/WebFetch
  也被挡了」——一条联网工具都不剩。判定要看 `Server.Disabled`（项目级同名条目也不算：
  `.mcp.json` 里可以有一个命令完全不同的 `ccweb-web`）。
- **`always_load` 只写 true、不写 false**（false 是默认语义）。老版本注册的条目没有这个键，
  现在由 `EnsureSearchMCP` 的逐字段比对在启动/保存时顺手补上——**不要再让用户点一颗
  「重新注册」**：那是把一次性的迁移成本永久留在界面上。`GET /api/search` 因此不再回
  `always_load`（`attached` 只用于「有密钥却不在配置里」这种异常态的补救提示，
  **不要拿它当摘要**——注册不是用户能操作的事）。
- **没有 `search_enabled` 字段，密钥也不再是开关**：密钥现在只是**主路选择**——
  填了走 DeepSeek，清空（`clear_key`）降级到免费引擎，搜索本身照旧可用。
  所以界面上「没配密钥」不是错误态（摘要写「免费引擎兜底」），别把它写成
  「未配置密钥」或把「测试连接」按钮禁用掉：那会让用户以为搜索坏了，去填一个他
  其实不需要的密钥，也永远测不到兜底通不通。
  曾经这个布尔与「有没有密钥」并存，加上界面一颗启停按钮，同一份配置就有了三个入口，
  任意组合都能造出「服务在、密钥在、工具却拒绝执行」——只能翻代码才解释得清。
  要彻底关掉，走 MCP 页的「停用」（暂存语义，重启后保持），不要在这里再造一个开关。
  老配置的迁移见 `settings.retireSearchEnabled`：读到 `false` 且填着密钥就清空密钥
  （语义仍是「用户当时没启用」），读到 `true` 则什么都不做——**不能简单地当成
  「有密钥即启用」**，那会把关掉过的人悄悄打开并开始花搜索费。
  注意：迁移之后「清空密钥」的语义变了（过去=关掉，现在=降级），所以**不要**再用
  `retireSearchEnabled` 那套逻辑去理解新配置。
- **这条服务由本应用维护，界面只有「探测 / 停用」**：`ccweb-web` 与 `ccweb`、
  `ccweb-browser` 同在 `builtinUserMcpServers` 里——`EnsureSearchMCP` 在启动时与每次
  `POST /api/search/config` 之后各同步一次（**无条件写配置**，逐字段比对后只在内容
  变了时才动 `.claude.json`），所以 MCP 页面不给编辑与删除（回 409）。
  **不要再加回 `/api/search/attach|detach` 或面板上的「注册到 Claude / 移除」**：
  同一份用户级配置有两个入口时，MCP 页删掉之后会话规则还放行那两个工具，可服务已经
  不存在——表现是「搜索莫名其妙不能用」，而且没有任何界面提示这两步是同一件事。
- **MCP 页顶部四块内置能力各有分工，不要合并**，渲染顺序就是「搜索 → 浏览器 → 连接器 →
  内置增强」：内置搜索（折叠块：配置表单，摘要报
  「已就绪 / 免费引擎兜底 / 已停用」——**「没密钥」不是第三态而是降级态**）、
  内置浏览器（折叠块：运行时安装与状态）、**官方连接器**（折叠块，`data-mcp-card="connectors"`，
  排在「内置增强」**之前**——用户来这一页最常做的事就是接一个现成的服务，见本文下方
  「远程 MCP 的 OAuth 授权」）、**内置增强**（折叠块，`data-mcp-card="ccweb"`）。
  四块**折叠形态必须一致**（都是默认收起的一行标题 + 摘要，点开才看内容）——同一排里
  混一块常驻展开或另一种卡壳，看起来就像贴错了位置。内置增强那块只有说明，**没有
  actions、没有表单、也没有启停**：它由启动流程维护，要关掉得去用户级列表里「停用」。
  那条服务在下面的用户级列表里照旧出现（探测 / 停用仍可用），卡片只负责解释它。
- **这块的标题不许跟着「当前有哪几个工具」起名**（原来叫「自动化任务」）。同一条
  `ccweb` 服务现在装着自动化任务三个工具 + 交付文件声明（`present_files`），以后还会
  继续往里加通用增强。标题跟着工具名走，就得每加一个改一次，而用户刚学会的位置又换了
  个名字。所以标题只说「这是 ccweb 自己给模型补的能力」，具体有哪几样在展开的正文里
  **逐条列**——加新工具就是往那个列表里加一条 `li`，标题不用动。
  **内置搜索那块同理**：标题写「内置搜索（DeepSeek + 免费引擎）」是因为它现在有两条路，
  不是把厂商名当品牌——只写「DeepSeek」会漏掉「没密钥也能用」这个事实。
- **设置页里这块默认折叠成一行**（`SearchSettings` 用 `common/Collapsible`，`tone="muted"`）：
  它压在 MCP 页最上面、配好之后基本不再动，展开态会把下面的服务列表推出屏幕（手机上
  尤其明显）。折叠式的约定：① 摘要在收起时就说明「配没配好」（状态没读到时留空，
  不要把「不知道」写成「未配置」）；② 摘要只报**用户能改变**的状态——「已就绪 /
  免费引擎兜底 / 已停用」，不报「已注册」（见上面那条）；
  ③ **标题行右侧不放启停按钮**：没有「启用」这件事可放——填不填密钥只决定走哪条路，
  那颗按钮与「保存 / 清除密钥」是同一件事的第三种说法，还会造出「已启用但没密钥」
  这种自相矛盾的状态。

## 4.12.3 网页抓取（`internal/fetch` + `mcp-web` 的 `web_fetch`）

- **两条路：DeepSeek `/fetch` 优先，失败或没密钥才直连抓取**。两条路的差别必须写进
  结果里，因为它决定"这份内容够不够用"：DeepSeek 那路服务端抓取 + 正文抽取；
  直连那路**不执行 JavaScript、不解析 PDF、只认 UTF-8**。结果开头那句「来源：直连抓取
  （静态 HTML，未执行 JavaScript…）」不是装饰——没有它，模型会把「页面上只有骨架」
  当成「这页没有正文」。
- **两条路的正文格式不一样，卡片不能按同一套排**：DeepSeek 那路是 Markdown（`**标题**:`、
  `#`、`[]()`、围栏代码块）→ 前端走 `Markdown` 组件；直连那路是 `internal/fetch` 的
  HTML→文本扫描器（`htmlToText`）：`<h1>`→`#`、`<li>`→`- `、表格压成 `a | b | c` 的行
  （**空单元格会产出大量只有 `|` 的行**——实测 2263 字的人民网首页有 61 行是纯 `|`）、
  `<code>` 留反引号。它是「近似 Markdown 的纯文本」而不是 Markdown（没有闭合语法、表格
  不是表格）→ 前端仍走 `<pre>`，按 Markdown 渲染会把缩进与换行压成一团。
  四种结果形状都要认（`frontend/src/lib/webTools.parseFetchResult`）：
  直连的四行头（`来源：` / `说明：` / `标题：` / `地址：`）、DeepSeek 的 Markdown、
  旧转录里的 DeepSeek JSON 信封（`{"content":…}`）、以及别的端点回的裸 Markdown。
- **拒绝内网是硬约束，不是可配置项**。模型拿到的 URL 常常来自网页内容（不可信），
  而 NAS 上能摸到的内网地址里有路由器管理页、NAS 面板、云元数据 `169.254.169.254`。
  放行它等于给提示注入开一条「把内网页面读进上下文」的路。判据在 `isPublicIP`：
  私网 / 回环 / 链路本地 / `100.64/10` / 文档示例段（192.0.2、198.51.100、203.0.113）/
  **Clash TUN 的 fake-ip `198.18/15`** / `>=224` / IPv6 的 `fc00::/7`、`fe80::/10`、
  `::1`、`::`，以及**内嵌 IPv4 的过渡前缀**：NAT64 `64:ff9b::/96`、6to4 `2002::/16`、
  Teredo `2001::/32`。最后这几条不展开就漏：`http://[64:ff9b::a9fe:a9fe]/` 会以
  「公网 IPv6」的身份通过检查，再经 NAT64 网关落到 `169.254.169.254`。
- **校验与连接必须是同一批 IP**（`resolvePublic`）。只校验解析结果、再让 `Transport`
  自己解析一次，就是 DNS rebinding 的经典缺口（第一次公网、第二次内网）。所以
  `DialContext` 自己解析、自己校验、**连的也是校验过的那一个地址**；一个域名同时有
  公网 A 与内网 AAAA 时，**全部**必须公网（只校验第一个会导致「连到哪个地址看运气」）。
- **走代理时那条 DialContext 不生效**，所以初始 URL 与每一跳重定向都要单独
  `checkHost`。残余风险要如实记着：**代理会自己再解析一次域名**，理论上代理侧仍可能
  被 rebinding 影响。可接受的理由是代理就是用户自己填的本机服务（Clash/mihomo），
  不是不可信第三方——换成公共代理就要重新评估这一条。
- **重定向允许跨源**（短链、CDN 跳转太常见），但每一跳都重新做 URL 校验 + 内网校验，
  并设跳数上限（5）。「公网地址 302 到 `127.0.0.1`」是 SSRF 最常见的绕过方式。
  DSH 的 `dsh-web-fetch-http` 选择「跨源直接拒、要新调用」，这里**不照抄**——那条
  会让不少链接抓不到；安全靠每跳校验，不靠拒绝跨源。
- 上限与 DSH 同量级：5MB 字节（声明长度超限直接拒，流中超限截断）、100k 字符
  （按 rune 截断并带「已截断」说明）、20s 超时（`mcp-web` 传的；包里默认 30s）、
  URL ≤2048、禁止 URL 里带 credentials。**不要用 `http.ProxyFromEnvironment`**：
  子命令进程会继承主进程注入的代理变量，与设置项打架（同 `internal/netproxy` 的原则）。
- **content-type 白名单而不是黑名单**：没见过的 `application/*` 大概率是二进制附件。
  PDF 单独一句文案，指出改用浏览器 / 下载后 Read——模型据此换路，而不是重试同一个 URL。
- **只认 UTF-8，GBK 明确报错**（`ErrUnsupportedCS`）。不引编码库是取舍：为少数老站点
  加一个依赖不划算，而**乱码比报错更糟**——模型会把乱码当正文引用。判据两条：
  声明（header 优先，其次前 4KB 里的 `<meta charset=`）+ 内容本身不是合法 UTF-8。
  报错文案必须指向内置浏览器（它按站点声明解码，本来就是对的）。
- **HTML→文本用标签扫描器，不用正则也不用 DOM**：正则处理 `<a title="a>b">` 会切错，
  而 `golang.org/x/net/html` 是一个新依赖。扫描器只需认 `<` / `>` / 引号。三条实现细节
  （都踩过）：
  - **`head` 不在 `skipTags` 里**：畸形页面常缺 `</head>`，整段跳过会一路吃到文档末尾、
    整页变空。head 里的 meta/link 不产生文本，无害。
  - `<article>` / `<main>` 优先，但**太短（<200 字符）要退回整页**：有些站把侧栏也包在
    main 里，选错就只剩几个字。
  - 表格压成 `a | b | c` 的行、代码块留反引号；`tidy` 会折掉 `<pre>` 的缩进，这是取舍
    （读者是模型，几百行空白比缩进更贵）。
- 测试口径：内网判据是**表驱动**（每个用例写「为什么」），端到端用 `httptest` 抓本机
  服务器——因此 `resolvePublic` 是变量、测试替换它放行回环。**别把这条当成"可以放开
  内网"的口子**：生产代码里它只指向 `resolvePublicAddrs`。
  另一个真踩过的坑：`TestGetTimesOut` 里 `srv.Close()` 会等 handler 返回，而 handler
  在等 channel —— defer 顺序写反就是测试永久挂起。

## MCP 页的页头动作（`McpSettings` 自己渲染 `PageShell`）

- **「添加」在页头右侧，不在正文顶部**：这一页正文有好几块（内置搜索 / 内置浏览器 /
  自动化任务 / 用户级 / 项目级），
  随时会长过一屏；动作钉在正文顶部就是「滚下去之后要一路翻回来才能加一条」。
  与模型页的保存同一个位置、同一个理由（`PageShell` 的 `actions`），
  `FeaturePage` 因此**不再给 MCP 页套外壳**（套两层会出现两个标题、两倍内边距），
  它的 `view === "mcp"` 分支和 `models` 一样直接渲染页面自己。
  新增这类「页头有整体动作」的页时照此办理：页面自己渲染 `PageShell`，
  `FeaturePage` 只留一条直通分支。
- 正文里**不再写「MCP 服务」标题**：页头已经给了一份（与模型页同一条规矩）。
  说明文字留着，它是「MCP 是什么」的入门一句话，不要跟着标题一起删。

## 远程 MCP 的 OAuth 授权（`mcp_authenticate` + 官方连接器）

- **OAuth 由 claude 做，我们只转发**：`mcp_authenticate` / `mcp_oauth_callback_url` /
  `mcp_clear_auth` / `mcp_reconnect` / `mcp_status` 五个控制请求（2.1.333 实测）。
  动态客户端注册、PKCE、资源指示器（RFC 8707）、授权服务器元数据发现全在 CLI 里，
  凭据落在 `$HOME/.claude/.credentials.json` 的 `mcpOAuth` 下。**不要自己实现**：
  四个 RFC 的实现细节会随各家授权服务器行为漂移，而 ccweb 不该维护第二套。
  我们不读也不写那个凭据文件。
- **回调必须走我们自己的 SPA**（`redirectUri` + `redirectUriOnly:true`）：不给
  `redirectUri` 时 CLI 会自己监 `http://localhost:<port>/callback`——NAS 上
  `localhost` 指的是 NAS 本身，用户浏览器在另一台机器，一条回调都收不到。
  给了之后 CLI 原样把它放进 authorize URL，`redirectScheme` 回 `"custom"`。
- **各家对 redirect_uri 的限制不一样（实测 2026-12）**，这直接决定了哪些能接：
  - Notion / Linear：接受任意 https（`https://nas.example.com/app/…` 在 DCR 上注册成功）；
  - 飞书 / 腾讯文档 / **钉钉**：**只认 localhost 或自家域名**。钉钉逐项实测
    （`mcp-gw2.dingtalk.com/oauth/register`）：`http://localhost:8080/…` 与
    `http://127.0.0.1:8080/…` 通过；`https://*.dingtalk.com`（含多级子域）通过；
    NAS 域名、任意公网域名（`alibaba.com`）、`http://192.168.x.x`、
    `ccweb://` 自定义 scheme **全部被拒**（报
    `redirect_uri host is not in the whitelist` / `http:// redirect_uri is only
    allowed for loopback addresses`）。带 `resource` / `scope`、换 `client_name`、
    `token_endpoint_auth_method: none` 四种 DCR 变体都一样被拒——**没有绕过余地**。
    **这条白名单是给「跑在用户自己电脑上」的客户端写的**（mcporter / OpenClaw 那类
    本地 CLI，回调落在本机 localhost）；我们的 claude 进程跑在 NAS 上、浏览器在
    另一台机器，`localhost` 指的是用户自己那台，回调永远收不到。所以飞书改走
    `X-Lark-MCP-TAT` 请求头，腾讯文档与**钉钉（12 个服务）不收录**。
  - 教训：**「能拉到 authorize URL」不等于「能完成授权」**。钉钉当初是照
    「DCR 接受任意 https」收进来的，实测发现那句话对它是错的——授权要等到 DCR
    真正跑过一遍才算数（前端表现是点了「连接」之后报
    `Dynamic Client Registration rejected (HTTP 400)`）。
- **回调页不挂应用壳层**（`main.tsx` 按 `isMcpCallbackPath` 分流到 `McpCallbackPage`）：
  授权常在**另一台设备**上完成（手机扫码），那边的浏览器没有我们的登录态，
  令牌门会把一次成功的授权拦成「请输入访问密码」。
- **回调页凭 state 找回会话**（`gateway/mcp_pending.go`）：它只知道回调地址，不知道
  是哪个请求发起的。发起时把 CLI 回包里的 `state` 记进一张内存表（15 分钟 TTL），
  回调按 state 反查会话 id。**不要让前端传 id**：跨设备时前端根本没有那个值；
  也不要自己造随机串——state 是 CLI 生成的，拿它当键才不会与 CLI 自己的校验脱节
  （传错 state 时 CLI 回 `belongs to a different sign-in attempt`，那一轮授权还在等）。
- **`/api/mcp/auth/callback` 是全项目唯一不挂 `s.authed` 的 MCP 路由**：授权常在手机上
  完成，那边的浏览器没有我们的登录令牌，挂上就是把一次成功的授权拦成 401。安全性由
  state 承担（CLI 生成、一次性、只在本进程内存里活 15 分钟）。**其余 MCP 路由一条都
  不能少鉴权**，`TestMcpRoutesExceptCallbackRequireAuth` 钉住这一点。
  **登出仍然要求活会话**（它也是控制请求，而这里是用户主动点的，回 409 他能立刻照做）：
  界面上按钮在没有活跃对话时是**禁用**状态，不是点了没反应。
- **授权成功之后必须 `mcp_reconnect`**：`mcp_status` 是连接时算出来的，拿到新 token
  不会自动重连（实测授权后状态仍是 `needs-auth`，reconnect 之后才 `connected` 并列出
  工具）。重连失败要降级成一句 note——token 已经存下了，不该把整次授权报成失败。
- **回调页只提交一次**（`submitted` ref）：授权码是一次性的，dev 下的 StrictMode 会把
  effect 跑两遍，第二次必然 `invalid_grant` 并覆盖掉第一次的成功结果——页面显示
  「授权没有完成」，而其实已经成功了。
- **授权页在新窗口里打开，用户常常直接关掉它**：那时本窗口从来没失去过焦点，
  `focus` / `visibilitychange` 都不触发，状态会永远停在「需要授权」。所以点过「连接」
  之后**加一个 20 秒的短时轮询（最多 2 分钟）**，只在 `authPending` 期间跑，不是常驻
  ——每个连接器各挂一个常驻 setInterval 是 NAS 上的噪音。
- **开新窗口必须同步发生在点击那一刻，不能等请求回来**：`auth_url` 是
  `POST /api/mcp/auth` 的返回值，而「安装」还要先 `await save`——等两个请求回来再
  `window.open`，那次调用已经不算用户手势，Chrome / Safari 直接返回 null，
  **什么都不发生、也不报错**（钉钉那 12 张卡当初全是这个症状）。做法是点击时先
  `window.open("about:blank")` 占位，拿到地址后再把那张窗口导航过去。
- **占位窗口上「先导航、后切断 opener」，顺序不能反**：先写 `win.opener = null` 再
  给 `win.location` 赋值，那张窗口的代理立刻被当成跨域，Gecko / 部分 WebView 上
  赋值直接抛 `SecurityError`；外层 catch 到再 `close()`，用户看到的就是
  **「新窗口闪一下就没了」**（Firefox 上实测，社区同款 bug 的根因也是这一条）。
  切断失败只当没做成，**绝不动那个窗口**——导航已经发生，用户在授权页上。
  导航本身用 `location.replace`：占位那张 `about:blank` 不该留在浏览历史里。
- **前置条件不满足时一个窗口都别开**：没有活跃对话时先占窗再 `close()`，同样是
  「闪一下就没了」。检查放在 `window.open` 之前。
- **授权失败的原因必须写在这一行**：连接器在页面下方，全页共用的错误条在
  视口之外，滚到这儿点「安装」的人只看到「点了一下、什么都没发生」。所以
  `ConnectorRow` 自己有一份 `authError`（与 store 的 `error` 同一个值）。
- **飞牛 App 的 WebView 里 `window.open` 连手势都不认**，一律返回 null —— 那时退回
  「把地址渲染成一条 `<a target=_blank>`」（`manualAuthUrl`），让用户自己点那一下，
  那是真手势。不要赌第二次 `window.open`。
- **连接器卡片的展开/收起按钮判据是 `saved || open || 有表单`，不是 `saved`**：
  ① 未添加的 Header 卡只有这一颗按钮，`setOpen(true)` 之后没有开关能收起来；
  ② 展开状态下点「移除」，`saved` 变 undefined 而 `open` 还是 true，按 `saved` 渲染
  的话按钮整颗消失、表单留在展开状态再也收不起来。OAuth 未添加的卡没有表单，不给。
- **控制请求只能发给活着的会话**：它走那个 claude 子进程的 stdin。没有活跃对话时
  `/api/mcp/auth` 回 409，界面据此提示「先打开一条对话」。**不做「临时起一个会话」**：
  那会多占一个常驻槽位，还会在侧栏凭空多一条对话。
- **但回调路径要把被回收的会话拉起来**（`mcpSessionForAuth`）：授权页开着的时候那条
  会话可能已经被空闲回收（默认 10 分钟，而 `mcpAuthTTL` 是 15 分钟）——用户在手机上
  慢慢扫码，回来时进程早没了。这时回 409 是错的：他刚点的「同意」是有效的，只是换
  token 那一步没了收件人。所以回调走 `--resume 同一个 id`（cwd 从 `conversations.json`
  取，`Manager.List()` 回收后已经没有这条了），**不能 StartFresh**（那会把有转录的
  对话当新空壳，丢掉上下文）。理由的不对称：发起授权是用户主动点的，他能立刻重来；
  回调落在另一台设备上，他没机会重来。
- **凭据不只是请求头，URL 的 query 里也有**（`gateway.mcp_api.go` 的 `maskMcpHeaders`
  与 `maskURLSecrets`）：腾讯会议的 token、飞书的 TAT 在 `headers` 里，而**企业微信的
  apikey 在 URL 的 query 里**（官方给的配置就是整条 URL）。两处都要掩，只掩一处等于
  换个位置泄漏。query 按**参数名白名单**（`urlSecretKeys`）掩，不按「看起来像密码」猜——
  `?transport=sse`、`?mcpId=1050` 被掩掉的话用户认不出这是哪个服务。
  掩码是**双向**约定——列表回掩码，保存时值仍等于掩码就沿用旧值、空值表示删掉这一项；
  **列表、保存回包两条路径都要掩**（回包带着刚写下去的真值）。
  **掩码本身必须是 URL 安全的纯字母**（`redacted`）：它也会进 query，而那一段会被
  编码——圆点变 `%E2%80%A2…`、星号变 `%2A%2A…`，用户看到的是一串转义而不是「这里有
  个被藏起来的值」。
  **query 的改写必须逐段做**（`rawQueryReplace`），不能用 `url.Values` 读改写：
  `Encode()` 会重排参数顺序、还会把 `%20` 改写成 `+`（实测 `?apikey=k&z=%20a` →
  `?apikey=redacted&z=+a`）。而这条 URL 会被前端原样回填进编辑框、下一次保存再原样
  写回配置——用户只是看了一眼列表，他自己填的那段 query 就被改写了。回归用例见
  `TestURLSecretRewriteKeepsOtherParamsByteExact`。
  与 settings「密钥只回是否设置」同一条规矩。
- **官方连接器不是新概念，是内置能力那一排的第四块**（`ConnectorSettings`）：
  与内置搜索 / 内置浏览器 / 自动化任务同样的折叠形态（默认收起、一行标题 + 摘要），
  压在「用户级」列表上面。**不要给它单独开一个区块或一页**——那几个入口已经在那里了。
- **连接器的工具要预先放行**（`gateway.ConnectorToolRules`）：腾讯会议一条就有 36 个
  工具，逐个弹审批的话两三个回合之后模型就学会不碰它们了。放行用的是
  `mcp__<服务>__*` 通配（server 级匹配）而不是逐个列工具名——工具集会随厂商版本增删。
  **只放行目录里登记过的名字**（`gateway/connectors.go` 的 `OfficialConnectorNames`，
  是 `frontend/src/lib/mcpConnectors.ts` 的镜像，**两边都要改**）：用户手填的服务地址是
  他自己写的，我们不知道它会做什么，仍然逐次审批。
- **目录只收实测过、且 NAS 上真能用的**。摆一个点了必然失败的条目比没有这个条目更糟——
  腾讯文档就是这么被排除的（界面上**不要写这段话**：「没收录 XX」是内部决策，用户读到的
  只是「为什么这里少一个」，而他本来也不知道该有）。同样地，飞书的
  `X-Lark-MCP-Allowed-Tools` **必填**：不给这个头 `tools/list` 返回空，一个工具都发现不了
  （官方文档：「如果未提供此头，AI 将无法发现和调用任何工具」）。
- **钉钉的 12 个服务曾经在目录里，现已整组移除**（`dingtalk-calendar` / `-doc` /
  `-todo` / `-contact` / `-aitable` / `-sheet` / `-group` / `-conference` / `-oa` /
  `-mail` / `-drive` / `-report`）。当初的收录理由只验证到「能 `mcp_authenticate`
  拿到 authorize URL」——而真正的门槛在 DCR：钉钉只放行 loopback 与 `*.dingtalk.com`
  （逐项实测见本节开头那条），NAS 部署下**必然**报
  `Dynamic Client Registration rejected (HTTP 400): redirect_uri host is not in the
  whitelist`。按「不摆一个点了必然失败的条目」的规矩，它们和腾讯文档同一下场。
  **后端 `gateway.OfficialConnectorNames` 同步删了这 12 个名字**（漏删的后果不是报错，
  而是那条服务从此要逐次审批——反正也装不上，但别留半份名单）。
  **`connectorGroups` 与 `McpConnector.group` 这套分组能力保留**：它是「一个厂商多个
  独立服务」的通用形态，重新收录同类厂商时直接用（单测已改成显式传一份带 group 的
  列表来钉住分段与顺序，不再依赖目录里有没有分组项）。
- **`parsePairs` 的键名规则分两套**（`frontend/src/lib/mcpForm.ts`）：环境变量是
  `[A-Za-z_][A-Za-z0-9_]*`，请求头是 RFC 7230 的 token 字符集。曾经两处共用环境变量
  那条，于是 `X-Tencent-Meeting-Token`、`X-Lark-MCP-TAT` 这些真实存在的头名被判成
  非法——那两家的凭据在界面上根本填不进去，只能手改 `.claude.json`。后端一直没这个
  限制（`envKeyRE` 只校验 env）。
