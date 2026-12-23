// Command ccweb 是 Claude Code 的可视化 Web 控制台服务端。
//
// 形态：单二进制（内嵌前端）。两条入口并存：unix socket 由前置网关按 baseurl
// 反代（本机可信入口，免密），直连 TCP 端口默认 3141、挂在根路径，可在设置页
// 改端口并开启访问密码。它自身不实现 agent 逻辑，而是常驻 claude 子进程并通过
// stream-json 协议转发。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/attachstore"
	"ccweb/backend/internal/authz"
	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/browserbin"
	"ccweb/backend/internal/claudebin"
	"ccweb/backend/internal/config"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/envpath"
	"ccweb/backend/internal/gateway"
	"ccweb/backend/internal/gitctl"
	"ccweb/backend/internal/grouphistory"
	"ccweb/backend/internal/history"
	"ccweb/backend/internal/hub"
	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/officebin"
	"ccweb/backend/internal/officefonts"
	"ccweb/backend/internal/officepreview"
	"ccweb/backend/internal/plugin"
	"ccweb/backend/internal/runtimebin"
	"ccweb/backend/internal/sandboxbin"
	"ccweb/backend/internal/schedule"
	"ccweb/backend/internal/search"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/skills"
	"ccweb/backend/internal/trimapi"
	"ccweb/backend/internal/usagestat"
	"ccweb/backend/internal/workspace"
)

// version 由 -ldflags "-X main.version=..." 注入。
var version = "dev"

func main() {
	// 子命令：`ccweb mcp-web` 是内置 MCP 搜索服务（stdio JSON-RPC）。
	// 必须在装配 HTTP 服务之前拦下——它只读 stdin/stdout，不需要 socket、配置或日志。
	// 注意 stdout 是协议通道，这个分支里任何输出都必须走 stderr。
	if len(os.Args) > 1 && os.Args[1] == "mcp-web" {
		os.Exit(runMCPWeb())
	}
	// `ccweb mcp-ccweb` 是 ccweb 自己的通用增强入口：自动化任务三种工具 + 交付文件
	// 声明（schema 与实现都在子命令里）。旧名 `mcp-schedule` 不再接受——旧配置由
	// `EnsureCcwebMCP` 在启动时摘掉，留一个只认旧名的分支就多一条永远测不到的路径。
	if len(os.Args) > 1 && os.Args[1] == "mcp-ccweb" {
		os.Exit(runMCPCcweb())
	}
	// `ccweb mcp-browser` 是内置浏览器的模型入口：MCP 协议在这里，浏览器交给
	// 随包释放的 runner.mjs（node + playwright）驱动，运行时由 browserbin 托管。
	if len(os.Args) > 1 && os.Args[1] == "mcp-browser" {
		os.Exit(runMCPBrowser())
	}
	// `ccweb mcp-office` 是内置 Office 能力的模型入口：渲染 / 转格式 / 重算公式，
	// 引擎（libreoffice-kit）由 officebin 托管下载。与浏览器不同的是它**不默认注册**：
	// 运行时 260MB，没装时每次会话启动都要等一次连接超时，所以在 MCP 卡里按需拉取。
	if len(os.Args) > 1 && os.Args[1] == "mcp-office" {
		os.Exit(runMCPOffice())
	}
	// `ccweb mcp-image` 是内置生图的模型入口：文生图与改图（OpenAI 兼容
	// images/generations 与 images/edits），凭据复用「模型」页已添加的提供商。
	// 服务默认停用，在 MCP 页选了生图模型后由 gateway.EnsureImageMCP 注册。
	if len(os.Args) > 1 && os.Args[1] == "mcp-image" {
		os.Exit(runMCPImage())
	}
	// `ccweb mcp-timeline` 是时间线的模型入口：持久任务树 + 加权进度。
	// 默认停用，设置里打开后由 gateway.EnsureTimelineMCP 注册。
	if len(os.Args) > 1 && os.Args[1] == "mcp-timeline" {
		os.Exit(runMCPTimeline())
	}
	// `ccweb mcp-terminal` 是持久终端的模型入口：terminal_* 工具通过本机 unix
	// socket 调主进程的终端注册表。默认停用，设置里打开后由 EnsureTerminalMCP 注册。
	if len(os.Args) > 1 && os.Args[1] == "mcp-terminal" {
		os.Exit(runMCPTerminal())
	}
	// `--debug[=地址]` 打开调试通道（只绑回环、免访问密码）。要在读配置**之前**
	// 剥掉：它可能带一个地址值，先剥离才不会让后面的参数解析看到它。
	// 地址优先级：命令行 > CCWEB_DEBUG_ADDR（见 debugAddr）。
	debugArg := config.ParseArgsDebug(os.Args[1:])

	logger := log.New(os.Stdout, "[ccweb] ", log.LstdFlags)

	cfg := config.Load(version)
	// 调试地址**两条来源都过同一道规范化**（命令行与 CCWEB_DEBUG_ADDR）。
	//
	// 只在命令行那一支做规范化是不够的：环境变量是部署脚本的入口，同样可能写着
	// `0.0.0.0:8080`。漏掉这一步时表现是「调试模式开了、但绑定被 gateway 拒绝，
	// 只留一条监听失败日志」——用户看不出是配置问题还是代码问题。
	if cfg.DebugAddr != "" {
		addr, err := config.NormalizeDebugAddr(cfg.DebugAddr)
		if err != nil {
			logger.Printf("启动失败: %v", err)
			os.Exit(1)
		}
		cfg.DebugAddr = addr
	}
	if debugArg.Set {
		raw := debugArg.Value
		if raw == "" {
			// 命令行没给值：环境变量已经规范化过了，直接沿用；也没有就用默认。
			raw = cfg.DebugAddr
		}
		if raw == "" {
			raw = config.DefaultDebugAddr
		}
		addr, err := config.NormalizeDebugAddr(raw)
		if err != nil {
			// 配置错误不能悄悄降级成「调试关闭」：用户会以为入口开着，只是一直
			// 连不上。明确报错退出，让他改参数重来。
			logger.Printf("启动失败: %v", err)
			os.Exit(1)
		}
		cfg.DebugAddr = addr
	}

	// 启动器可能用空环境 exec（fnOS 的 fpk 脚本漏写 export PATH 时就是这样）：
	// 进程里没有 PATH，exec.LookPath 会直接失败，git 面板与内置终端全废。
	// 先补一个默认 PATH，再往下装配。这是兜底而不是异常：不检测、不打日志
	// （日志只在失败时输出，见 AGENTS.md 约定 9）。
	envpath.Apply()

	h := hub.New()

	// 持久化配置：第三方端点 / 密钥 / 默认模型。文件落在 CCWEB_DATA_DIR 下。
	store, err := settings.Open(cfg.SettingsFile)
	if err != nil {
		logger.Printf("启动失败: %v", err)
		os.Exit(1)
	}

	// 授权目录 + 当前工作区：首次启动把 CCWEB_PROJECTS_ROOT 作为默认工作区。
	wsStore, err := workspace.Open(cfg.WorkspacesFile, cfg.ProjectsRoot)
	if err != nil {
		logger.Printf("启动失败: %v", err)
		os.Exit(1)
	}

	// 对话元数据：归档/删除/重命名/最近活跃。转录本身由 claude 写盘。
	convStore, err := conversation.Open(cfg.ConversationsFile)
	if err != nil {
		logger.Printf("启动失败: %v", err)
		os.Exit(1)
	}

	// 自动化任务：任务存在数据目录下的 schedules.json，调度循环随进程常驻。
	scheduleStore, err := schedule.Open(cfg.SchedulesFile)
	if err != nil {
		logger.Printf("启动失败: %v", err)
		os.Exit(1)
	}

	// Token 用量账本：定时扫转录、按 UTC 小时 × 模型累计（见 internal/usagestat）。
	//
	// **建不出来不影响启动**：它只是一个统计页，宁可让那一页显示「不可用」，
	// 也不能因为数据目录里某个文件不可写就让整个应用起不来。
	usageStore, usageErr := usagestat.Open(filepath.Join(cfg.DataDir, "usage"))
	if usageErr != nil {
		logger.Printf("用量统计不可用: %v", usageErr)
		usageStore = nil
	} else {
		// 开关从设置里读（服务端持久化、所有设备共享）。默认**关闭**：
		// 扫描要读遍全部转录，应该是用户明确打开的动作。
		if err := usageStore.SetEnabled(store.Get().UsageStatsEnabled); err != nil {
			logger.Printf("用量统计开关初始化失败: %v", err)
		}
	}

	// IM 机器人（钉钉 / QQ）：配置与聊天绑定在数据目录下的 bots.json。
	// **建不出来不影响启动**：BOT 页会显示「不可用」，其余功能照常。
	// 长连接由 supervisor 维持，投递实现是网关（见 gateway.DeliverBotChat）。
	botStore, botErr := bot.Open(cfg.BotsFile)
	if botErr != nil {
		logger.Printf("IM 机器人配置不可用: %v", botErr)
		botStore = nil
	}

	// 附件字节：上传落盘 + 刷新页面之后把输入框里的附件捡回来（见 internal/attachstore）。
	// 目录不存在时第一次写入才创建，所以数据目录只读的部署也能正常启动。
	//
	// **ttl 传 0 = 不自动清理**。理由见 attach_sweep.go 与 attachstore 的包注释：
	// 附件进了消息正文之后与转录同寿，自动删会留下指向不存在路径的指令。
	// 清理交给用户在「设置 → 附件」里做。
	attachStore := attachstore.New(filepath.Join(cfg.DataDir, "attachments"), 0)

	// claude 二进制只来自按版本下载到数据目录的托管版本，由设置页选择生效版本。
	claudeMgr, err := claudebin.Open(cfg.ClaudeVersions)
	if err != nil {
		logger.Printf("启动失败: %v", err)
		os.Exit(1)
	}
	resolveClaude := claudeMgr.BinPath

	// 代理设置要能覆盖三类出站：claude 子进程（manager 注入环境变量）、
	// 面板自己的 HTTP（拉模型/探测/下载 claude）、以及 spawn 出来的 git。
	// 后两者不会自动读设置，必须在装配层把取值函数接进去。
	proxyNow := func() string { return store.Get().ProxyURL }
	settings.SetProxySource(proxyNow)
	claudebin.SetProxySource(proxyNow)
	gitctl.SetProxySource(proxyNow)
	// MCP 探测、内置搜索与浏览器运行时下载都是面板自己发的出站请求，
	// 不会自动继承设置里的代理。
	mcp.SetProxySource(proxyNow)
	search.SetProxySource(proxyNow)
	browserbin.SetProxySource(proxyNow)
	// 内置 Office 的引擎包是经 npm 装的，那一步走的是 npm 自己的环境变量。
	officebin.SetProxySource(proxyNow)
	// 中文字体下载同样是面板自己的出站请求。
	officefonts.SetProxySource(proxyNow)
	// 托管运行时（node / Python）：node 官方与 uv 都在 GitHub / nodejs.org 上，
	// 国内直连常常超时。它没配代理时会回落到环境变量（见 runtimebin.proxySource）。
	runtimebin.SetProxySource(proxyNow)
	// 插件的下载走 CLI 内部的 git：不接代理会直接克隆失败（实测 GnuTLS 报错）。
	plugin.SetProxySource(proxyNow)
	// 沙箱依赖（bwrap）的下载同样是面板自己的出站请求。
	sandboxbin.SetProxySource(proxyNow)
	// IM 机器人里的 Telegram 适配器：`api.telegram.org` 国内不可达，收与发都是同一个
	// 域名，复用全局代理（钉钉 / 飞书 / QQ 是境内平台，不受它影响，见 bot/proxy.go）。
	bot.SetProxySource(proxyNow)

	// 命令沙箱依赖：bwrap 由本应用托管（装在数据目录下），也可以来自系统 PATH。
	// 启动时探测一次——**没有就自动把沙箱关掉**：缺 bwrap 时 claude 会直接拒绝
	// 启动（`Sandbox required but unavailable`），那比「退回逐条审批」糟得多。
	sandboxMgr := sandboxbin.New(filepath.Join(cfg.DataDir, "sandbox"))
	if !sandboxMgr.Available(context.Background()) {
		if store.SandboxEnabled() {
			if _, err := store.Apply(settings.Patch{SandboxEnabled: boolPtr(false)}); err != nil {
				logger.Printf("自动关闭命令沙箱失败: %v", err)
			} else {
				logger.Printf("未找到 bubblewrap，已自动关闭命令沙箱（设置 → 部署 可安装）")
			}
		}
	}

	// MCP 配置：用户级是 claude 子进程 HOME 下的 .claude.json（不是宿主机的
	// ~/.claude.json），项目级按工作区现算；停用暂存放本应用自己的数据目录。
	// 先建出来再交给网关：上面的工具规则也要查同一份配置（「注册了没有」）。
	mcpMgr := mcp.New(
		filepath.Join(cfg.ClaudeHome, ".claude.json"),
		filepath.Join(cfg.DataDir, "mcp-disabled.json"),
	)

	// 内置浏览器的运行时（固定版本 playwright 包 + Chromium/Firefox 内核）：
	// 下载到数据目录，由「设置 → MCP → 内置浏览器」管理，不随包分发。
	browserMgr, err := browserbin.Open(cfg.BrowserDir)
	if err != nil {
		logger.Printf("启动失败: 初始化浏览器运行时目录: %v", err)
		os.Exit(1)
	}

	// 内置 Office 的运行时（libreoffice-kit + 预编译 LibreOffice 引擎）：
	// 同样下载到数据目录。与浏览器不同的是它**不默认注册成 MCP 服务**，
	// 装好之后才写进配置（见 gateway.EnsureOfficeMCP）。
	officeMgr, err := officebin.Open(cfg.OfficeDir)
	if err != nil {
		logger.Printf("启动失败: 初始化 Office 运行时目录: %v", err)
		os.Exit(1)
	}
	// 托管的语言运行时（Node.js + Python）：内置浏览器与 Office 的引擎都要 node，
	// 模型生成 Office 文档要 Python 库。**都不走系统 PATH** —— 应用商店那份
	// nodejs_v24 被卸载就会让这两个功能全残，而系统 python3 在 Debian 12 上是
	// EXTERNALLY-MANAGED（pip 装什么都得 --break-system-packages）。
	runtimeMgr, err := runtimebin.Open(cfg.RuntimeDir)
	if err != nil {
		logger.Printf("启动失败: 初始化托管运行时目录: %v", err)
		os.Exit(1)
	}
	// Office 需要的那几个库由 officebin 定义版本，runtimebin 只负责装进 venv。
	// 两个包不互相 import（会成环），所以这里做一次转换。
	pkgs := officebin.PyPkgs()
	rp := make([]runtimebin.PyPkg, 0, len(pkgs))
	for _, p := range pkgs {
		rp = append(rp, runtimebin.PyPkg{Name: p.Name, Version: p.Version})
	}
	runtimeMgr.SetPyPackages(rp)
	officeMgr.SetRuntimes(runtimeAdapter{runtimeMgr})
	browserMgr.SetRuntimes(runtimeMgr)

	// 内置 Office 要用的中文字体（Noto Serif/Sans CJK SC）：跟着引擎一起装，
	// 装在 OfficeDir 下的 fonts/ 里，由引擎的 `--font-directory` 传给 LibreOffice。
	// 不装的话中文文档整页豆腐块（见 internal/officefonts 的包注释）。
	fontsMgr, err := officefonts.Open(cfg.OfficeDir)
	if err != nil {
		logger.Printf("启动失败: 初始化 Office 字体目录: %v", err)
		os.Exit(1)
	}
	officeMgr.SetFonts(fontsMgr)

	// 右侧栏的 Office 预览：把 Word / 演示文档用同一个引擎转成 PDF。
	// 缓存目录与运行时目录分开（见 config.OfficePreviewDir）：那边是「装什么引擎」，
	// 这边是**可再生**的产物，满了自动回收，删掉只影响下次重转。
	officePreview := officepreview.New(officeMgr, cfg.OfficePreviewDir)
	// 字体版本进预览缓存键：装上中文字体之后，旧的（豆腐块）缓存必须失效。
	officePreview.SetFonts(fontsMgr)
	// 启动时先回收一次：转换成功之后的回收只在「又用了 Office 预览」时才跑，
	// 而失效条目（文件已删/改、引擎升级后的旧键）恰恰产生于「之后不再使用」。
	// 放 goroutine：它要遍历一个可能上千条的目录，不该拖慢启动。
	go officePreview.Trim()

	// 插件与 marketplace：真源是 CLI 自己维护的状态文件，只能 spawn 它来读写。
	pluginMgr := plugin.New(resolveClaude, cfg.ClaudeHome)

	// 会话事件的唯一出口：先广播给这个会话的观察者，再把「回合结束 / 进程结束」
	// 转给网关——自动化任务投递的会话没人打开，只有网关知道那一条要刷新面板。
	// 网关在 manager 之后才建出来（它自己依赖 manager），所以用原子指针接一下。
	//
	// manager 同理用指针间接引用：它的构造要传这个闭包，而闭包里又要调它的 Rename。
	// 转录根目录：manager 的事件闭包（插话记账）与网关都要用，取 config 里派生好的
	// 那一份——它由 ClaudeHome 算出来，与子进程看到的 HOME 一定一致。
	historyDir := cfg.HistoryDir

	// 列表摘要缓存落盘。冷启动首屏卡的就是 `GET /api/conversations` 里的
	// `history.List`（逐份转录整份扫），而摘要缓存以前只在内存里——重启后第一台
	// 打开前端的设备要等几秒到十几秒（「正在连接服务…」），之后其余设备才快。
	// 落到数据目录之后，重启只需要逐份 stat、只重扫变过的那几份。
	// **写盘失败不影响请求**：那只是退化成下次启动重新扫一遍。
	history.SetSummaryCacheFile(filepath.Join(cfg.DataDir, "history-summaries.json"))

	// 启动时在**后台**预热一次列表摘要（同步登记、异步扫描，不等它跑完就开始监听）。
	// 这样冷启动后的第一个 `/api/conversations` 只是**搭车等**这次扫描，不会自己
	// 再发起一遍；有落盘缓存时它读到缓存、只做 stat，通常几毫秒。
	// 只读转录 + 写缓存，不 spawn 任何会话进程。
	history.WarmSummaryCache(historyDir)

	var mgrRef atomic.Pointer[manager.Manager]
	var srvRef atomic.Pointer[gateway.Server]
	mgr := manager.New(cfg, resolveClaude, store, func(sid string, ev session.Event) {
		srv := srvRef.Load()
		if srv != nil {
			srv.ObserveTimelineEvent(sid, ev)
		}
		if srv != nil && ev.Kind == session.KindCLI {
			// host 侧 decode 统计：量每请求的「首 token → message_delta」并落盘
			// （对齐 DSH 的 sessionStats 投影，见 gateway/session_stats.go）。
			srv.ObserveCLIFrame(sid, ev.CLIType, ev.Data, time.Now())
			// 轮末改动卡的文件工具捕获：assistant 帧里带 tool_use 时先把目标文件
			// 复制下来，作为「改前」内容（见 gateway/turn_capture.go）。
			srv.ObserveTurnFrame(sid, ev.CLIType, ev.Data)
			// 飞书回答卡片的流式正文：把实时增量折成当前完整答案喂给 bot.Supervisor
			// （见 gateway/bots_stream.go 与 bot/stream.go）。
			srv.ObserveBotStream(sid, ev.CLIType, ev.Data)
		}
		h.Broadcast(sid, gateway.WireEvent{Kind: ev.Kind, SID: sid, Data: ev.Data, Seq: ev.Seq})
		if srv == nil {
			return
		}
		switch ev.Kind {
		case session.KindSessionState:
			srv.NoteSessionState(sid, ev.Data)
		case session.KindSessionAgents:
			// 「这条对话还有几个后台活在跑」变了：推一条单行到系统通道，没打开这条
			// 对话的设备也能把侧栏那一行对齐（转圈点上 / 收掉）。
			//
			// 少了这一条，侧栏在「主任务已收尾、子代理还在跑」这段时间里显示「空闲」：
			// 那时 `state` 是 ready，而子代理跑在主会话的同一个进程里，`live` 也不变。
			var counts struct {
				Agents int `json:"agents"`
				Jobs   int `json:"jobs"`
			}
			if err := json.Unmarshal(ev.Data, &counts); err == nil {
				srv.BroadcastConversationAgents(sid, counts.Agents, counts.Jobs)
			}
		case session.KindClosed:
			// 进程没了：把还没落盘的 decode 增量收掉并删掉内存态（正常请求在量到
			// 样本时就已 flush，这里兜底回合中途被杀）。
			srv.CloseDecodeStats(sid)
			srv.NoteSessionClosed(sid)
			// 进程没了，挂起的审批一并不成立（`closed` 的会话事件只发给订阅者，
			// 没打开这条对话的标签页收不到）。显式发 0：会话已从 manager 摘掉，
			// 让它自己去查只会查不到而当作「不知道」。
			srv.BroadcastSessionAttention(sid, 0)
		case session.KindPermission, session.KindPermissionResolved:
			// 审批请求到达时 CLI 正停在 can_use_tool 上等回包：此刻拍下文件工具
			// 目标的内容一定是改前状态（不依赖 assistant 帧与执行之间的时间差）。
			if ev.Kind == session.KindPermission {
				srv.NotePermissionTarget(sid, ev.Data)
			}
			// 「这条对话卡在审批上」是会话级事实，但会话通道只发给订阅它的连接。
			// 没打开这条对话的标签页（定时任务投递的、别的设备上新建的）一条都收不到，
			// 而 CLI 会一直挂着等回包——推一条只含条数的轻量事件到系统通道。
			//
			// 条数从会话的挂起表现算，不在这条闭包里自己记账：`permission` 与
			// `permission.resolved` 的先后、以及中断时的批量清除都以那张表为准，
			// 另记一份必然漂移。
			pending := 0
			if m := mgrRef.Load(); m != nil {
				if sess, ok := m.Get(sid); ok {
					pending = len(sess.PendingPermissions())
				}
			}
			srv.BroadcastSessionAttention(sid, pending)
			// IM 侧：这条会话是从某个聊天投出去的，就把审批也通知到那边
			// （群聊只发一句话的提醒，单聊按机器人配置决定发不发按钮，见 bot.Supervisor）。
			// **只在「新出现一条审批」时发**：resolved 不是需要人做的事。
			if ev.Kind == session.KindPermission {
				if n, ok := gateway.BotPermissionNotice(sid, ev.Data); ok {
					go func() {
						if _, err := srv.NotifyBotPermission(context.Background(), n); err != nil {
							logger.Printf("把审批通知到 IM 失败: %v", err)
						}
					}()
				}
			}
		case session.KindInterjection:
			// CLI 回显确认了「这条是我们写过的插话」。转录里区分不出来
			// （`priority=now` 与排队投递的消息字段完全相同，实测 2.1.330），
			// 所以只能在这里记一笔，回放时再取回。见 history.AppendInterjection。
			if uuid := interjectionUUID(ev.Data); uuid != "" {
				if err := history.AppendInterjection(historyDir, sid, uuid); err != nil {
					logger.Printf("记录插话失败（回放时它会被当成新一轮）: %v", err)
				}
			}
		case session.KindSessionTitle:
			// 别处改了会话名（终端 /rename、IDE 插件、--name）：并进对话元数据，
			// 否则这边看不见那次改名，之后再改一次还会把旧标题盖回去。
			srv.NoteSessionTitle(sid, ev.Data)
		case session.KindSessionReplaced:
			// CLI 换了会话 id（`/clear`）：把对话元数据迁到它实际在用的那个 id 上。
			// 不迁的话，重开这条对话会按旧 id `--resume`，把用户刚刚清掉的上下文
			// 又读回来。这里只动 conversations.json —— 转录本来就已经写在新 id 下了。
			//
			// manager 的键也要跟着换（只换键、不动进程）：不然列表里那条会显示
			// `live:false`，后续 prompt 还会打到旧 id 上。
			from, to := sessionReplacedIDs(ev.Data)
			if from == "" {
				return
			}
			if m := mgrRef.Load(); m != nil {
				m.Rename(from, to)
			}
			// 已经连着的页面订阅的是旧 topic，不搬就再也收不到事件。搬完还要
			// 让各条连接记住新 topic：它们断开时按它退订，记着旧的那个等于没退。
			h.Rekey(from, to)
			// 待通知回合也按 id 记账：不搬的话回合结束时按新 id 找不到它，
			// 标题补写与列表刷新都不会发生，还留下一条永不消费的残项。
			if srv != nil {
				srv.NoteSessionReplaced(from, to)
			}
			var notify func()
			if srv != nil {
				notify = srv.BroadcastConversationsChanged
			}
			migrateConversationID(convStore, from, to, notify, logger)
			// 时间线数据文件跟着对话走：MCP 子进程按当前 id 的 superseded 链写到
			// 新 id，这里把旧文件搬过去，重开对话后右侧栏才能读到 /clear 之前
			// 的任务树。
			if srv != nil {
				srv.MigrateTimeline(from, to)
			}
			// 绑定了这条对话的自动化任务也要改指新 id：不改的话它们之后每一轮都去
			// `--resume 旧 id`——那份转录停在 clear 之前，等于把用户刚刚清掉的上下文
			// 重新读进来，而新 id 上真正的对话永远收不到投递。
			if n := scheduleStore.RekeyConversation(from, to); n > 0 {
				logger.Printf("已把 %d 条自动化任务改指到对话 %s", n, to)
			}
			// 绑了这条对话的 IM 聊天同理：不改指的话机器人下一句话会 `--resume 旧 id`，
			// 把用户刚清掉的上下文读回来，而新对话永远收不到消息；审批通知也按绑定
			// 反查聊天，指回旧 id 就再也发不出去。见 bot.Store.RekeyConversation。
			if botStore != nil {
				if n := botStore.RekeyConversation(from, to); n > 0 {
					logger.Printf("已把 %d 条聊天绑定改指到对话 %s", n, to)
				}
			}
		}
	})
	mgrRef.Store(mgr)
	defer mgr.CloseAll()

	// 三条内置服务（搜索 / 自动化任务 / 浏览器）的会话工具规则：只有「配置里真有这条
	// 服务」才放行它的工具、才禁会被它抢选择的原生工具。判定收在
	// `gateway.SessionToolRules` 里（含「停用暂存」不算数，见那里的注释）。
	mgr.SetToolRules(func(permissionMode string) (allow, deny []string) {
		payload, err := mcpMgr.List("")
		if err != nil {
			return nil, nil
		}
		allow, deny = gateway.SessionToolRules(payload.User)
		// 持久终端：决策 2 混合策略——只有终端会在沙箱里跑（workspaceEdit /
		// readOnly + 沙箱开启 + bwrap 可用）时才预放行；否则留给 can_use_tool
		// 逐次审批（dontAsk/readOnly 在无沙箱时会直接拒绝，是 fail-closed）。
		if gateway.TerminalMCPServerRegistered(payload.User) &&
			gateway.TerminalToolsPreAllowed(permissionMode, store.SandboxEnabled(), sandboxMgr.Available(context.Background())) {
			allow = append(allow, gateway.TerminalToolRules()...)
		}
		// 官方连接器（Notion / Linear / 企业微信 / 腾讯会议 / 飞书）也预先放行：
		// 腾讯会议一条就有 36 个工具，逐个弹审批等于让用户放弃这个能力。
		// 只放行目录里登记过、且真的在配置里的用户级服务。
		allow = append(allow, gateway.ConnectorToolRules(payload.User, gateway.OfficialConnectorNames)...)
		// 用户配的 Bash 前缀豁免（设置 → CLI）。它解决的是另一类问题：沙箱的
		// `autoAllowBashIfSandboxed` 只放行静态分析得动的命令，heredoc / 复杂展开
		// 一律走 too-complex 的 ask 出口，而那个出口没有设置能关（见
		// settings.DefaultBashPrefixes 的说明）。命中 allow 规则就根本进不到那个分支。
		//
		// **必须跟沙箱开关联动**：这份豁免的全部正当性来自「命令仍在沙箱里跑」。
		// 沙箱关掉时前缀就成了纯 allow 规则，实测（沙箱关 + `default` 档）：
		// 带 `Bash(python3:*)` 的命令免审批、**并且真的写穿了工作区外**
		// （`open("/tmp/x","w")` 成功落盘），而无规则时同一命令弹审批。
		// 那就是「免审批 + 无隔离」——恰恰是这条豁免不能给出的东西。
		allow = append(allow, settings.BashToolRulesFor(store.SandboxEnabled(), store.BashPrefixes())...)
		return allow, deny
	})

	// 空闲回收要知道「这条会话现在有没有页面连着」：hub 的订阅就是答案（页面按
	// `/ws?id=` 订阅自己的会话，断线 / 关标签页会退订）。没有它，停在一条新对话上
	// 十几分钟的用户会被当成「空闲」把进程收掉，回来只剩一句「连接已关闭」。
	mgr.SetWatcher(func(id string) bool { return h.Count(id) > 0 })

	// 插进 claude 子进程 PATH 的托管目录，按这个顺序：
	//  1. 命令沙箱依赖 bubblewrap（claude 只从 PATH 找它）；
	//  2. 托管 Python 的 bin —— 模型要靠它 `python3 script.py` 跑 python-docx /
	//     openpyxl / python-pptx 生成文档。系统的 python3 在 Debian 12 上是
	//     EXTERNALLY-MANAGED（pip 装什么都得 --break-system-packages），
	//     所以这一条是「能不能生成文档」的分水岭。
	// 每次建会话现算：用户可能刚在设置页装完，下一条新会话就该用上。
	mgr.SetExtraPathDirs(func() []string {
		return append(sandboxMgr.PathDirs(), runtimeMgr.PathDirs()...)
	})

	// 附件目录要额外授权给模型（`--add-dir`）。
	//
	// 文本类附件不再内联进消息，改成给一条路径让模型自己 `Read`（对齐 dsh 的
	// `fileHandleText`）。那条路径在会话 cwd 之外，不 `--add-dir` 的话沙箱会拦下
	// 或每读一次弹一张审批卡——「多读一轮」就变成「多问一轮」。
	//
	// 只加 `attachments/files`（可读别名那一层），不加整个附件根：`blobs/` 里是
	// 裸 sha 文件名的字节，对模型没有意义；`index.json` 里还有别的对话的引用关系。
	mgr.SetAddDirs(func() []string {
		return []string{filepath.Join(attachStore.Root(), "files")}
	})

	// 聊天模式的 `--mcp-config`：只内联内置搜索那一条（用户级配置里真有、且没被
	// 「停用」）。判定与 `SessionToolRules` 同一套口径——停用暂存不算数。
	//
	// 为什么由这里接：内联的那份要与用户级配置里那条服务逐字段一致（command 跟着
	// 当前可执行文件、env 跟着数据目录 / 设置文件），那是 gateway 维护的
	// `EnsureSearchMCP` 那一份；manager 自己拼必然会漂移。srv 在 manager 之后才
	// 建出来，所以用原子指针间接取。
	mgr.SetChatMCPConfig(func() string {
		srv := srvRef.Load()
		if srv == nil || mcpMgr == nil {
			return ""
		}
		payload, err := mcpMgr.List("")
		if err != nil {
			return ""
		}
		// `List` 会把「停用暂存」的条目一起算进 payload.User（`Disabled` 为 true）：
		// 停用的那条已经被摘出 claude 的配置、会话根本连不上，所以必须按 `Disabled`
		// 过滤（与 `gateway.SessionToolRules` 同一口径）。`InlineConfig` 自己也会只
		// 认 `ScopeUser`，这里先判一遍是为了「停用时返回空串 → 聊天模式零工具」。
		for _, srvCfg := range payload.User {
			if srvCfg.Name != gateway.SearchMCPServer || srvCfg.Disabled || srvCfg.Scope != mcp.ScopeUser {
				continue
			}
			inline, err := mcp.InlineConfig(payload.User, gateway.SearchMCPServer)
			if err != nil {
				return ""
			}
			return inline
		}
		return ""
	})

	srv := gateway.New(gateway.Deps{
		Cfg:           cfg,
		Guard:         authz.New(cfg.AuthToken),
		Hub:           h,
		Manager:       mgr,
		HistoryDir:    historyDir,
		Settings:      store,
		Workspaces:    wsStore,
		Conversations: convStore,
		Attachments:   attachStore,
		Schedules:     scheduleStore,
		Bots:          botStore,
		// 个人技能挂在 claude 子进程的 HOME 下：process.CleanEnv 会把 HOME 改成
		// CCWEB_CLAUDE_HOME，所以这里不能用自己的 ~/.claude/skills。
		Skills:  skills.New(filepath.Join(cfg.ClaudeHome, ".claude", "skills")),
		Mcp:     mcpMgr,
		Browser: browserMgr,
		Office:  officeMgr,
		// 右侧栏 Office 预览（引擎 → PDF）。引擎没装时 Enabled() 为假，
		// `/api/fs/office` 回 503，前端退回内置解析器。
		OfficePreview: officePreview,
		Runtimes:      runtimeMgr,
		Usage:         usageStore,
		Sandbox:       sandboxMgr,
		Plugins:       pluginMgr,
		// 飞牛「已授权目录」只能由服务端经 apiscope socket 查/删；
		// token 由飞牛在启动 cmd/main 时注入，这里传函数每次现读。
		Dirs: trimapi.New(cfg.TrimSocket, cfg.TrimAppName, cfg.TrimToken),
		// 应用自己的安装目录 / 数据目录不许撤销授权：授权一撤，运行中的进程连
		// 自己的二进制都读不到（安装包固有目录，界面里也不给撤销按钮）。
		DirsProtected: gateway.ProtectedDirs(cfg.DataDir, cfg.ClaudeHome),
		Claude:        claudeMgr,
		ProjectsRoot:  cfg.ProjectsRoot,
		ClaudeVersion: probeClaudeVersion(mgr.Binary()),
		TerminalShell: cfg.TerminalShell,
		StartedAt:     time.Now(),
	}, logger)
	srvRef.Store(srv)

	// ccweb 自己的通用工具入口（自动化任务 + 交付文件声明）：注册成用户级 MCP 服务
	// （幂等，配置没变就不动 .claude.json；顺带把改名前的 `ccweb-schedule` 摘掉）。
	// 失败只记日志：注册不上不影响面板自己用，最多是模型看不到那几个工具。
	if err := srv.EnsureCcwebMCP(); err != nil {
		logger.Printf("注册内置 ccweb MCP 失败: %v", err)
	}
	// 内置浏览器：同样注册成用户级服务（运行时没装也能注册，工具会提示去设置里安装）。
	if err := srv.EnsureBrowserMCP(); err != nil {
		logger.Printf("注册内置浏览器 MCP 失败: %v", err)
	}
	// 内置 Office：**只在运行时装好时**才注册（没装时这条调用会把它从配置里摘掉）。
	// 与搜索一样是「条件性存在」的服务，区别是它的开关是「引擎在不在磁盘上」。
	if err := srv.EnsureOfficeMCP(); err != nil {
		logger.Printf("同步内置 Office MCP 失败: %v", err)
	}
	// 安装是在后台跑的，网关没有别的时机知道「现在可以注册了」。不接这个钩子，
	// 用户点完「下载并启用」、界面写着「已就绪」，MCP 列表里却还是空的——
	// 得等到下次重启 ccweb 才出现。钩子只报结果：注册失败不能反过来把
	// 一次成功的安装说成失败，那是两件事。
	officeMgr.SetReadyHook(func() {
		if err := srv.EnsureOfficeMCP(); err != nil {
			logger.Printf("内置 Office 安装完成，但同步 MCP 配置失败: %v", err)
		}
	})
	// 内置搜索：启用且填了密钥才注册，否则删掉（界面上的「启用」就是这条服务的开关）。
	if err := srv.EnsureSearchMCP(); err != nil {
		logger.Printf("同步内置搜索 MCP 失败: %v", err)
	}
	// 内置生图：默认停用，只有设置了生图模型才注册（没设时这里会摘掉残留配置）。
	if err := srv.EnsureImageMCP(); err != nil {
		logger.Printf("同步内置生图 MCP 失败: %v", err)
	}
	// 时间线：默认停用，设置里打开才注册（关闭时摘掉残留配置）。
	if err := srv.EnsureTimelineMCP(); err != nil {
		logger.Printf("同步内置时间线 MCP 失败: %v", err)
	}
	// 持久终端：默认停用，设置里打开才注册（关闭时摘掉残留配置）。
	if err := srv.EnsureTerminalMCP(); err != nil {
		logger.Printf("同步内置持久终端 MCP 失败: %v", err)
	}

	// 自动化任务的调度循环：到期投递由 gateway 实现（它才有 manager / 对话元数据 /
	// 工作区围栏）。启动时先跑一次，补投停机期间到期的一次性任务。
	scheduleRunner := schedule.NewRunner(scheduleStore, srv.DeliverScheduledTask, logger)
	srv.SetScheduleRunner(scheduleRunner)

	// IM 机器人长连接：与调度循环同一档「后台常驻、不影响启动」。
	// 投递走 srv.DeliverBotChat，轮末回复挂在 srv 的回合结束旁路上。
	var botSup *bot.Supervisor
	if botStore != nil {
		botSup = bot.NewSupervisor(botStore, botDeliverer{srv}, cfg.HistoryDir, logger)
		// 群聊记录归档：存数据目录下，供对话里的 mcp-ccweb 工具按会话绑定读取。
		botSup.SetGroupHistory(grouphistory.New(filepath.Join(cfg.DataDir, "group-history")))
		mgr.SetEnvExtra(func(id string) []string {
			if botSup == nil {
				return nil
			}
			if key := botSup.GroupHistoryKey(id); key != "" {
				return []string{"CCWEB_GROUP_HISTORY_KEY=" + key}
			}
			return nil
		})
		srv.SetBotSupervisor(botSup)
		botSup.Start()
	}

	// **启动时不预热任何对话**（没有 `CCWEB_AUTO_START` 了）。
	//
	// 以前这里会挑当前工作区「最近一条」对话直接 `mgr.ResumeWithModel` 把进程拉起来，
	// 理由只是「让首屏更快」。代价与「打开历史 = 看，不是跑」直接冲突：重启一次
	// （升级、改配置、NAS 重启）就凭空起一个约 176MB 的常驻进程，占掉一格常驻槽位，
	// 而用户可能几小时都不会碰那条对话——它随后还要靠空闲回收才能清掉。
	// 现在进程只在**发消息**时起（前端 `store.startSession`），或侧栏菜单里显式的
	// 「重开」。首屏只是转录回放，那是磁盘上的 jsonl，本来就不需要进程。
	//
	// 顺带删掉的还有「首次升级收养 claude 已有转录」那条分支：`GET /api/conversations`
	// 本来就会把磁盘上每一份转录列出来（`handleListConversations` 第 1 步），
	// 不需要预热来顺手收养。

	// 后台定时检查 claude 新版本：启动即查一次，之后每小时一次；有新版时
	// 通过系统通道推给打开的面板（侧栏点亮更新提示）。
	watchCtx, stopWatch := context.WithCancel(context.Background())
	defer stopWatch()
	startClaudeUpdateWatch(watchCtx, claudeMgr, srv, claudeUpdateInterval, logger)

	go scheduleRunner.Start(watchCtx)
	// 自动化任务文件的变更监视：覆盖「别的设备改了」与「模型通过 mcp-ccweb 建了任务」
	// 这两类没有经过本进程写接口的变化（见 gateway.StartSchedulesWatchLoop）。
	go srv.StartSchedulesWatchLoop(watchCtx)
	// 用量统计的后台定时扫描（没启用时它自己会立刻返回）。
	go srv.StartUsageScanLoop(watchCtx)
	// 时间线定时报告：按分钟检查活跃会话，用当前对话的提供商/模型生成报告。
	go srv.StartTimelineReportLoop(watchCtx)

	// 收到 TERM/INT 时优雅退出：关掉全部子进程，避免 claude 变孤儿。
	//
	// 退出前必须关 listener：`os.Exit` 不跑 defer，也不等内核回收——
	// net.UnixListener 的 unlink 只发生在 Close 那一刻。不关的话 socket 文件
	// 留在磁盘上，而它已经没有任何进程在听；前置网关连上去必被拒，
	// 用户看到的就是「Bad Gateway」、且只能靠重启应用恢复。
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-stop
		stopWatch()
		if botSup != nil {
			botSup.Stop()
		}
		mgr.CloseAll()
		srv.CloseTerminals()
		srv.CloseUnix()
		os.Exit(0)
	}()

	if err := srv.ListenAndServe(); err != nil {
		logger.Printf("服务退出: %v", err)
		os.Exit(1)
	}
}

// interjectionUUID 解析 `session.interjection` 的 `{uuid}`。
func interjectionUUID(data json.RawMessage) string {
	var ev struct {
		UUID string `json:"uuid"`
	}
	if err := json.Unmarshal(data, &ev); err != nil {
		return ""
	}
	return strings.TrimSpace(ev.UUID)
}

// sessionReplacedIDs 解析 `session.replaced` 的 `{from, to}`。
func sessionReplacedIDs(data json.RawMessage) (string, string) {
	var ev struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if err := json.Unmarshal(data, &ev); err != nil {
		return "", ""
	}
	if ev.From == "" || ev.To == "" || ev.From == ev.To {
		return "", ""
	}
	return ev.From, ev.To
}

// migrateConversationID 把对话元数据从 CLI 的旧会话 id 迁到新 id（`/clear` 之后）。
//
// **为什么必须迁**：`/clear` 让 claude 新开一份转录，后续轮次全写在新 id 下，旧转录
// 停在 clear 之前。我们若继续按旧 id 记录对话，进程被回收后重新 `--resume 旧 id`
// 会把用户**自己刚刚清掉**的上下文读回来——「清空」这个动作在重开之后失效了。
//
// **只迁应用自己的元数据，不动转录**：转录本来就已经在新 id 下，复制或改名都会造出
// 两份历史。这也让「id 必须稳定」那条约定在实现上仍然成立——变的不是我们造的 id，
// 而是跟着 claude 实际在用的那个走（见 conversation.Rekey 的注释）。
//
// 失败只记日志：迁移不上最多是重开对话时回到清空前的内容，不值得打断正在跑的会话。
func migrateConversationID(conv *conversation.Store, from, to string, notify func(), logger *log.Logger) {
	if conv == nil || from == "" || to == "" || from == to {
		return
	}
	if err := conv.Rekey(from, to); err != nil {
		// ErrNotFound 是常态：这条对话可能压根没登记过元数据（还没发过消息）。
		// 其余情况（目标 id 已被占用）说明新 id 上已经有一条独立对话，也不该覆盖。
		if !errors.Is(err, conversation.ErrNotFound) {
			logger.Printf("迁移对话 id 失败（%s → %s）: %v", from, to, err)
		}
		return
	}
	// 列表里那条对话的 id 变了：推一条让各端重拉，否则侧栏还挂着旧 id，
	// 点进去会去 resume 一份用户已经清空的转录。
	if notify != nil {
		notify()
	}
}

// probeClaudeVersion 取一次 `claude --version` 用于 /api/info 展示；失败不阻塞启动。
func probeClaudeVersion(bin string) string {
	if bin == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--version").Output()
	if err != nil {
		return ""
	}
	return trimNewline(string(out))
}

func trimNewline(s string) string {
	for len(s) > 0 && (s[len(s)-1] == '\n' || s[len(s)-1] == '\r') {
		s = s[:len(s)-1]
	}
	return s
}

// boolPtr 是「显式给一个布尔值」的小工具（设置补丁用指针区分「不改」与「改成 false」）。
func boolPtr(v bool) *bool { return &v }

// runtimeAdapter 把 runtimebin.Manager 适配成 officebin.RuntimeProvider。
//
// 存在的唯一理由是避免两个包互相 import（runtimebin 不该知道 Office，
// officebin 不该知道 node 从哪来）。转换只发生在装配层，别的代码看不到它。
type runtimeAdapter struct{ m *runtimebin.Manager }

func (a runtimeAdapter) NodeBin() string     { return a.m.NodeBin() }
func (a runtimeAdapter) NpmBin() string      { return a.m.NpmBin() }
func (a runtimeAdapter) NodeInstalled() bool { return a.m.NodeInstalled() }
func (a runtimeAdapter) VenvPython() string  { return a.m.VenvPython() }
func (a runtimeAdapter) VenvInstalled() bool { return a.m.VenvInstalled() }
func (a runtimeAdapter) PathDirs() []string  { return a.m.PathDirs() }

func (a runtimeAdapter) PyPkgs() []officebin.PyPkgRef {
	raw := a.m.PyPkgList()
	out := make([]officebin.PyPkgRef, 0, len(raw))
	for _, p := range raw {
		out = append(out, officebin.PyPkgRef{Name: p.Name, Version: p.Version})
	}
	return out
}

// botDeliverer 把网关的投递能力接给 bot.Supervisor。
//
// 存在理由与 runtimeAdapter 相同：bot 包不该 import gateway（那会成环），
// 而投递需要网关才知道的东西（对话记录、工作区围栏、manager 的启动参数折算）。
type botDeliverer struct{ srv *gateway.Server }

func (d botDeliverer) DeliverToChat(ctx context.Context, req bot.DeliverRequest) (bot.DeliverResult, error) {
	return d.srv.DeliverBotChat(ctx, req)
}

func (d botDeliverer) OnTurnEnd(fn func(sessionID string)) {
	d.srv.SetBotTurnEnd(fn)
}

// StopBotChat / BotChatStatus 让 botDeliverer 同时实现 bot.ChatController：supervisor
// 在构造时按接口断言拿到网关的命令控制能力（/stop /status）。
func (d botDeliverer) StopBotChat(ctx context.Context, req bot.ChatControlRequest) (bot.ChatControlResult, error) {
	return d.srv.StopBotChat(ctx, req)
}

func (d botDeliverer) BotChatStatus(ctx context.Context, req bot.ChatControlRequest) (bot.ChatControlResult, error) {
	return d.srv.BotChatStatus(ctx, req)
}
