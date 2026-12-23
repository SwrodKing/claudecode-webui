// Package gateway 是对外唯一入口：路由 + 两条通道（unix socket / TCP 端口）+ 鉴权。
//
// 两条通道提供的页面相同，差别只在路径前缀与凭据：
//   - unix socket：前置网关（nginx / 飞牛网关）按 baseurl 前缀反代，是可信入口，
//     不校验「TCP 访问密码」（CCWEB_AUTH_TOKEN 仍然两条通道都校验）；
//   - TCP 端口：挂在根路径、不注入 baseurl，局域网可达，设置页打开鉴权后要求访问密码。
//
// socket 路径与 baseurl 来自环境变量（见 config 包），TCP 端口来自设置。
package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/attachstore"
	"ccweb/backend/internal/authz"
	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/browserbin"
	"ccweb/backend/internal/config"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/hub"
	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/officebin"
	"ccweb/backend/internal/plugin"
	"ccweb/backend/internal/sandboxbin"
	"ccweb/backend/internal/schedule"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/skills"
	"ccweb/backend/internal/terminal"
	"ccweb/backend/internal/translate"
	"ccweb/backend/internal/usagestat"
	"ccweb/backend/internal/workspace"
)

// WireEvent 是推给前端的事件信封。
type WireEvent struct {
	Kind string          `json:"kind"`
	SID  string          `json:"sid,omitempty"`
	Data json.RawMessage `json:"data,omitempty"`
	// Seq 是会话事件的单调序号（见 session.Event）。前端记住处理过的最大值，
	// 重连时用 sync 命令把断线期间漏掉的事件补回来。
	Seq uint64 `json:"seq,omitempty"`
}

// SessionManager 是网关对 agent 子域的最小依赖。
// 抽成接口是为了让网关可以脱离真实 claude 二进制做单元测试。
type SessionManager interface {
	Binary() string
	// SessionsUsing 返回从该二进制启动、仍在运行的会话 id；部署页据此显示
	// 「几个对话正在用这个版本」。
	SessionsUsing(bin string) []string
	// CloseSessionsUsing 结束这些会话（等进程退出），删除版本目录前用。
	CloseSessionsUsing(bin string) []string
	Create(cwd, model, permissionMode string) (manager.Info, error)
	// CreateWithMode 是带会话模式的新建（mode = manager.ModeStandard / ModeMinimal）。
	// 模式是进程启动参数，只能在创建时给。
	CreateWithMode(cwd, model, permissionMode, mode string) (manager.Info, error)
	// CreateWithModel 按指定的模型设置新建（ref 零值 = 用设置里选中的默认）。
	CreateWithModel(cwd string, ref manager.ModelRef, permissionMode, mode string) (manager.Info, error)
	Resume(id, cwd, model, permissionMode string) (manager.Info, error)
	// ResumeWithMode 用**这条对话原本的模式**恢复，模式记在 conversations.json 里。
	ResumeWithMode(id, cwd, model, permissionMode, mode string) (manager.Info, error)
	// ResumeWithModel 按**这条对话原本的提供商 / 模型 / 推理强度**恢复。
	// 全局 Selected 只决定新建会话用哪个模型，不能拿来重开已有对话。
	ResumeWithModel(id, cwd string, ref manager.ModelRef, permissionMode, mode string) (manager.Info, error)
	// StartFresh 用同一个 id 起全新会话（--session-id）：给「claude 那边没有转录」
	// 的对话用，此时 --resume 必然让 CLI 退出，而 id 又不能换。
	StartFresh(id, cwd, model, permissionMode string) (manager.Info, error)
	StartFreshWithMode(id, cwd, model, permissionMode, mode string) (manager.Info, error)
	StartFreshWithModel(id, cwd string, ref manager.ModelRef, permissionMode, mode string) (manager.Info, error)
	// Fork 从已有对话复制出一个新会话（新 id 由 manager 生成），原会话不受影响。
	Fork(oldID, cwd, model, permissionMode string) (manager.Info, error)
	// ForkWithMode 让分叉出来的对话沿用原对话的模式。
	ForkWithMode(oldID, cwd, model, permissionMode, mode string) (manager.Info, error)
	ForkWithModel(oldID, cwd string, ref manager.ModelRef, permissionMode, mode string, atSeq int) (manager.Info, error)
	// NoteModelSwitch 记录一次运行中的模型热切换，让 Info.Model 跟上进程。
	NoteModelSwitch(id, model string)
	Ensure(cwd, model, permissionMode string) (manager.Info, error)
	Get(id string) (*session.Session, bool)
	List() []manager.Info
	Close(id string) error
}

// Deps 是网关的依赖。
type Deps struct {
	Cfg           config.Config
	Guard         *authz.Guard
	Hub           *hub.Hub
	Manager       SessionManager
	HistoryDir    string
	ProjectsRoot  string
	Settings      *settings.Store
	Workspaces    *workspace.Store
	Conversations *conversation.Store
	// Attachments 是草稿附件字节的内容寻址存储（刷新页面后把图捡回来）；
	// 为 nil 时相关路由返回 503，前端会退化成「刷新就丢附件」。
	Attachments *attachstore.Store
	// Schedules 是自动化任务存储；为 nil 时相关路由返回 503。
	Schedules *schedule.Store
	// Bots 是 IM 机器人（钉钉 / QQ）的配置与聊天绑定；为 nil 时 BOT 页返回 503。
	Bots *bot.Store
	// BotsSupervisor 维持机器人长连接；为 nil 时机器人配置可存但不会连。
	BotsSupervisor *bot.Supervisor
	// Claude 是 claude 版本管理（下载/切换）；为 nil 时部署相关路由返回 503。
	Claude ClaudeDeployer
	// Skills 管理 SKILL.md（个人/项目）；为 nil 时技能路由返回 503。
	Skills *skills.Manager
	// Mcp 管理 MCP server 配置（用户级 .claude.json / 项目级 .mcp.json）；
	// 为 nil 时相关路由返回 503。
	Mcp *mcp.Manager
	// Browser 管理内置浏览器的 playwright 运行时与内核（下载/状态）；
	// 为 nil 时浏览器相关路由返回 503（内置服务的注册与工具不受影响）。
	Browser *browserbin.Manager
	// Runtimes 是托管的 node / Python（internal/runtimebin）：
	// 内置浏览器与 Office 都靠它，而不是靠系统 PATH 里碰巧存在的那一份。
	// 为 nil 时各功能退回系统 PATH（单测装配），生产必须接上。
	Runtimes RuntimeStatus
	// Office 管理内置 Office 的 libreoffice-kit 运行时与引擎（下载/状态）；
	// 为 nil 时 Office 相关路由返回 503（这条服务本身是「装好才注册」，所以
	// 为 nil 时也不会被写进 claude 的配置）。
	Office *officebin.Manager
	// OfficePreview 把 Word / 演示文档用上面那个引擎转成 PDF 给右侧栏预览。
	//
	// 与 Office 分开一路：Office 回答「引擎装没装、怎么装」，这里回答「把这份
	// 文件转出来」。为 nil 或引擎不可用时，/api/fs/office 回 503，前端退回
	// 内置解析器（docx-preview / 自写 pptx）。
	OfficePreview OfficePreviewer
	// Sandbox 管理命令沙箱依赖 bubblewrap 的探测与安装；为 nil 时相关路由返回 503。
	Sandbox *sandboxbin.Manager
	// Usage 是 token 用量账本（internal/usagestat）；为 nil 时用量页返回 503。
	//
	// 它是**离线统计**：定时扫转录、不碰实时流。装配层在启动时也会起一个
	// 后台扫描循环（见 gateway.StartUsageScanLoop），所以这里只负责查询。
	Usage *usagestat.Store
	// Plugins 通过 `claude plugin` 管理插件与 marketplace；为 nil 时相关路由返回 503。
	Plugins *plugin.Manager
	// Dirs 读写飞牛「用户授权目录」（scope trim.file.userAccess）；为 nil 时
	// 「设置 → 目录」显示「本部署没有接飞牛目录接口」。
	Dirs DirAuth
	// DirsProtected 是撤销时一律拒绝的路径（应用自己的安装目录 / 数据目录）：
	// 撤销它们等于让运行中的进程读不到自己的二进制与数据。
	DirsProtected []string
	ClaudeVersion string
	TerminalShell string
	StartedAt     time.Time
}

// Server 是网关实例。
type Server struct {
	d   Deps
	mux *http.ServeMux
	log *log.Logger
	// terminals 管理本进程内的持久终端（PTY、输出缓冲、附着者、空闲回收）。
	// 终端不再随 WebSocket 连接生死：连接只附着，关闭标签页才显式关闭。
	terminals *terminal.Manager
	// loginSem 限制同时进行的密码校验（PBKDF2）数量：限流器按来源计数，
	// 同一来源并发打进来时仍可能有多个请求同时跑 PBKDF2 打满 CPU。
	loginSem chan struct{}
	// logins 是访问密码的登录失败限流（按来源 IP）。
	//
	// 没有它时，`POST /api/auth/login` 每次尝试都跑一次 21 万轮 PBKDF2（几十毫秒
	// CPU）：拿到端口的人既可以爆破密码，也可以用几十个并发请求把 NAS 打满，
	// 后者甚至不需要猜对密码。见 authz.LoginLimiter。
	logins *authz.LoginLimiter
	// notifiedMu/notifiedLatest 记录已推送过的最新版本号，避免每小时把同一条
	// 「有更新」重复推给所有标签页（每次推送前端都会再拉一次 /api/claude/status）。
	notifiedMu     sync.Mutex
	notifiedLatest string

	// usageMu 保护 usageStatus（最近一次用量扫描的状态）。
	//
	// 扫描本身由 usagestat.Store 串行化（它自己的 scanMu），这里只记「上次扫完
	// 是什么结果」，给界面那行「上次统计 N 分钟前」用。
	usageMu     sync.Mutex
	usageStatus usageScanStatus
	// usageScanning 表示已有一轮扫描在跑：定时器与手动「立即统计」可能同时触发，
	// 不去重的话首次全扫会被叠两遍（3.8 秒变成 7.6 秒，且两遍都在算同一批文件）。
	usageScanning bool

	// pluginMu 同时保护下面四个字段：插件变更任务的状态与「可用插件」缓存。
	// 任务同一时刻只有一个（CLI 会读改写同一批配置文件），所以用单槽而不是队列。
	pluginMu        sync.Mutex
	pluginJob       *pluginJobView
	pluginAvail     []pluginAvailable
	pluginAvailAt   time.Time
	pluginAvailNote string
	// pluginAvailLoaded 表示已经尝试读过落盘缓存；pluginAutoTried 表示已经自动
	// 补过一次「可用插件」（每进程只自动一次，失败留给用户手动重试）。
	pluginAvailLoaded bool
	pluginAutoTried   bool

	// mcpAuth 是「刚发起、还没回调」的 MCP 授权，按 CLI 给的 state 索引。
	// 回调页凭 state 找回会话 id —— 授权常常在另一台设备上完成，发起方拿不到它。
	mcpAuth mcpAuthTable

	// runner 是自动化任务的调度循环（装配层创建后接进来）；为 nil 时
	// 「立即执行」返回 503。
	runner *schedule.Runner

	// pendingMu/pendingTurns 记着「这一轮还没跑完、结束后要通知面板刷新列表」的会话。
	// 两个来源：自动化任务投递的（没人打开，标题还要等回合结束补写）与用户新建的
	// 对话（首条消息时转录还没落盘，标题与 live/state 都要等这一轮收尾才定稿）。
	// 不主动说一声，别的设备上那一行就一直停在「新对话 + 转圈」。
	pendingMu    sync.Mutex
	pendingTurns map[string]pendingTurn

	// archiveMu/archiveJobs 是右侧栏「目录打包下载」的异步任务表：扫描阶段带进度、
	// 超预算在写任何字节前失败，就绪后由前端隐藏 iframe 拉 zip 流。任务只在内存里，
	// 过期由 putArchiveJob 顺手清理。
	archiveMu   sync.Mutex
	archiveJobs map[string]*fsArchiveJob

	// turnGitMu/turnGit 记着每条会话「最近一轮开始时的仓库快照」，供轮末改动卡
	// 问 git 要「这一轮到底改了哪些文件」（见 turn_changes.go）。放在网关而不是
	// session 包：它只是展示侧数据，不参与会话状态机。
	turnGitMu sync.Mutex
	turnGit   map[string]*turnGitEntry

	// transcriptProbeMu/transcriptProbes 是「首条消息落盘就广播」的探针去重。
	// 与 pendingTurns 分开：探针只关心转录何时出现（列表标题从转录首条消息算），
	// 不等回合结束——长任务跑几分钟的期间，别的设备不能一直看到「新对话」。
	transcriptProbeMu sync.Mutex
	transcriptProbes  map[string]bool

	// titleMu/titleSeq/titleJobs 串行化「同一条对话的标题生成」。
	//
	// every-prompt 模式下，用户连发两条消息会让两个请求同时在飞；慢的旧请求
	// 回来时必须被丢弃，否则旧标题会盖掉新标题（DSH 的 supersede/revision 同理）。
	titleMu   sync.Mutex
	titleJobs map[string]*titleJob

	// 时间线报告：会话活动只活在内存里，报告落盘在 timeline/reports 文件；
	// busy 防止同一对话的定时扫描重复生成。
	timelineReportMu   sync.Mutex
	timelineActivity   map[string]*timelineActivity
	timelineReportBusy map[string]bool

	// botTurnEndMu/botTurnEnds 是「会话一轮正常结束」的旁路监听。
	// 装配层把 bot.Supervisor 的轮末回复挂上来（见 OnBotTurnEnd / finishPendingTurn）。
	botTurnEndMu sync.Mutex
	botTurnEnds  []func(sessionID string)

	// botStreamMu/botStreams 是每条会话当前这一轮的流式正文累计（见 bots_stream.go）。
	// 只给绑定了飞书聊天、且这一轮有挂起回复的会话建条目；轮末 / 关闭 / `/clear` 清掉。
	botStreamMu sync.Mutex
	botStreams  map[string]*botStreamTracker

	// statsMu/decodeStats 是 host 侧 decode 统计的内存态（见 session_stats.go）。
	// key 是会话当前 id；`/clear` 换 id 时由 NoteSessionReplaced 迁走。
	statsMu     sync.Mutex
	decodeStats map[string]*decodeTracker

	// usageMu/usageStates 是 host 侧用量投影的内存态（见 usage_state.go）：
	// 只从已结算的请求推进，落盘到对话元数据的 usage 字段并推 conversation.usage。
	usageStateMu sync.Mutex
	usageStates  map[string]*usageTracker

	// translation 是思考翻译服务（匿名端点 + 按对话落盘缓存）。
	translation *translate.Service

	// tcp 是直连 TCP 端口的监听状态：端口来自设置，保存后可运行期换端口。
	tcp tcpState
	// tcpOpMu 串行化「改端口/开关 + 落盘」这一整段：两个标签页同时保存时，
	// 不能让监听和 settings.json 各自保留不同请求的结果。
	tcpOpMu sync.Mutex

	// unixLn 是当前 unix socket 的 listener，只用于退出时 Close（触发 unlink）。
	// 见 CloseUnix：不关它的话 socket 文件会留在磁盘上却没人听。
	unixLn net.Listener

	// debug 是调试通道（--debug / CCWEB_DEBUG_ADDR）的监听状态。
	// 它与 tcp 完全独立：开关来自启动参数、只在启动时确定，运行期不改也不关。
	debug debugState
}

// New 构造网关。
func New(d Deps, logger *log.Logger) *Server {
	if logger == nil {
		logger = log.New(os.Stdout, "[ccweb] ", log.LstdFlags)
	}
	s := &Server{
		d:                  d,
		mux:                http.NewServeMux(),
		log:                logger,
		terminals:          terminal.NewManager(terminal.Options{MaxTerminals: maxTerminals}),
		loginSem:           make(chan struct{}, maxConcurrentLoginChecks),
		logins:             authz.NewLoginLimiter(0, 0, 0),
		pendingTurns:       make(map[string]pendingTurn),
		turnGit:            make(map[string]*turnGitEntry),
		transcriptProbes:   make(map[string]bool),
		decodeStats:        make(map[string]*decodeTracker),
		usageStates:        make(map[string]*usageTracker),
		timelineActivity:   make(map[string]*timelineActivity),
		timelineReportBusy: make(map[string]bool),
		archiveJobs:        make(map[string]*fsArchiveJob),
	}
	// 思考翻译：缓存按对话落在数据目录下；proxy 每次请求现读「设置 → 加速」。
	cacheDir := ""
	if d.Cfg.DataDir != "" {
		cacheDir = filepath.Join(d.Cfg.DataDir, "thinking-translations")
	}
	var proxy func() string
	if d.Settings != nil {
		proxy = func() string { return d.Settings.Get().ProxyURL }
	}
	s.translation = translate.New(translate.Config{CacheDir: cacheDir, Proxy: proxy})
	// TCP 访问密码存在设置里、可运行期修改，所以把取值函数接到 Guard 上，
	// 而不是启动时快照一份。unix socket 通道本来就不校验它。
	if d.Guard != nil && d.Settings != nil {
		d.Guard.SetPasswordSource(func() string {
			_, hash := d.Settings.TCPAccess()
			return hash
		})
		// 登录有效期同样是设置项（「设置 → 访问」），守卫在签发与校验时现读。
		d.Guard.SetTTLSource(d.Settings.LoginTTL)
	}
	// 会话表落盘：重启进程/升级应用不再把已经登录的设备踢下线。
	// 读失败只记日志（从空会话表起来，用户重登一次），不能挡住启动。
	if d.Guard != nil && d.Cfg.DataDir != "" {
		if err := d.Guard.SetSessionStore(filepath.Join(d.Cfg.DataDir, "access_sessions.json")); err != nil {
			logger.Printf("读取登录会话表失败（本次需要重新登录）: %v", err)
		}
	}
	s.routes()
	return s
}

// CloseTerminals 停止回收循环并结束本进程持有的全部终端。
func (s *Server) CloseTerminals() {
	if s.terminals != nil {
		s.terminals.CloseAll()
	}
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	// 登录是唯一接受明文密码的接口：它把密码换成随机会话令牌。
	s.mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	s.mux.HandleFunc("POST /api/auth/logout", s.handleLogout)
	s.mux.HandleFunc("GET /api/info", s.authed(s.handleInfo))
	s.mux.HandleFunc("GET /api/sessions", s.authed(s.handleListSessions))
	s.mux.HandleFunc("POST /api/session", s.authed(s.handleCreateSession))
	s.mux.HandleFunc("POST /api/session/ensure", s.authed(s.handleEnsureSession))
	s.mux.HandleFunc("DELETE /api/session", s.authed(s.handleCloseSession))
	s.mux.HandleFunc("GET /api/projects", s.authed(s.handleListProjects))
	s.mux.HandleFunc("GET /api/workspaces", s.authed(s.handleListWorkspaces))
	s.mux.HandleFunc("POST /api/workspaces", s.authed(s.handleAddWorkspace))
	s.mux.HandleFunc("DELETE /api/workspaces", s.authed(s.handleRemoveWorkspace))
	s.mux.HandleFunc("POST /api/workspaces/current", s.authed(s.handleSetCurrentWorkspace))
	s.mux.HandleFunc("POST /api/workspaces/rename", s.authed(s.handleRenameWorkspace))
	// 飞牛「已授权目录」：只查/删，授权由用户在选择器或授权页确认（前端负责）。
	s.mux.HandleFunc("GET /api/dirs", s.authed(s.handleListDirs))
	s.mux.HandleFunc("POST /api/dirs/remove", s.authed(s.handleRemoveDir))
	s.mux.HandleFunc("GET /api/fs/list", s.authed(s.handleBrowseDirs))
	s.mux.HandleFunc("POST /api/fs/mkdir", s.authed(s.handleMkdir))
	s.mux.HandleFunc("POST /api/fs/access", s.authed(s.handleFsAccess))
	s.mux.HandleFunc("POST /api/fs/host-file", s.authed(s.handleFsHostFile))
	// 工作区外文件的**只读预览**（思维链里 `/tmp` 下的临时产物走这条）：
	// 飞牛文件管理器只认存储卷、打不开系统盘上的路径，交宿主那条路在 NAS 上等于
	// 打不开。四条各自与工作区内的对应接口同一口径（白名单 / 沙箱 / 截断），
	// 差别只有「路径是绝对路径、不做工作区围栏」——边界靠 authed 兜（见
	// files_api.go 的 resolveHostFile 与 docs/pitfalls/fnos-acl.md）。
	s.mux.HandleFunc("GET /api/fs/host-stat", s.authed(s.handleFsHostStat))
	s.mux.HandleFunc("GET /api/fs/host-read", s.authed(s.handleFsHostRead))
	s.mux.HandleFunc("GET /api/fs/host-raw", s.authed(s.handleFsHostRaw))
	s.mux.HandleFunc("GET /api/fs/host-blob", s.authed(s.handleFsHostBlob))
	s.mux.HandleFunc("GET /api/fs/host-download", s.authed(s.handleFsHostDownload))
	s.mux.HandleFunc("GET /api/fs/host-office", s.authed(s.handleFsHostOffice))
	s.mux.HandleFunc("GET /api/fs/tree", s.authed(s.handleFsTree))
	s.mux.HandleFunc("GET /api/fs/complete", s.authed(s.handleFsComplete))
	s.mux.HandleFunc("GET /api/fs/search", s.authed(s.handleFsSearch))
	s.mux.HandleFunc("GET /api/fs/file", s.authed(s.handleFsFile))
	// 写回：右侧栏编辑器的保存路径。边界见 handleFsWrite / fsapi.Write。
	s.mux.HandleFunc("POST /api/fs/write", s.authed(s.handleFsWrite))
	s.mux.HandleFunc("GET /api/fs/stat", s.authed(s.handleFsStat))
	s.mux.HandleFunc("GET /api/fs/download", s.authed(s.handleFsDownload))
	// 目录打包下载：POST 创建扫描任务 → GET status 轮询进度 → GET archive 流式拉 zip。
	// 扫描与压缩分两段，前端据此在 toast 里显示进度，超预算在写任何字节前报错。
	s.mux.HandleFunc("POST /api/fs/download/job", s.authed(s.handleFsArchiveCreate))
	s.mux.HandleFunc("GET /api/fs/download/job", s.authed(s.handleFsArchiveStatus))
	s.mux.HandleFunc("GET /api/fs/download/archive", s.authed(s.handleFsArchiveStream))
	s.mux.HandleFunc("GET /api/fs/raw", s.authed(s.handleFsRaw))
	s.mux.HandleFunc("GET /api/fs/blob", s.authed(s.handleFsBlob))
	s.mux.HandleFunc("GET /api/git/repos", s.authed(s.handleGitRepos))
	s.mux.HandleFunc("GET /api/git/status", s.authed(s.handleGitStatus))
	s.mux.HandleFunc("GET /api/git/diff", s.authed(s.handleGitDiff))
	s.mux.HandleFunc("GET /api/git/show", s.authed(s.handleGitShow))
	s.mux.HandleFunc("GET /api/git/log", s.authed(s.handleGitLog))
	s.mux.HandleFunc("GET /api/git/branches", s.authed(s.handleGitBranches))
	s.mux.HandleFunc("POST /api/git/stage", s.authed(s.handleGitStage))
	s.mux.HandleFunc("POST /api/git/unstage", s.authed(s.handleGitUnstage))
	s.mux.HandleFunc("POST /api/git/discard", s.authed(s.handleGitDiscard))
	s.mux.HandleFunc("POST /api/git/commit", s.authed(s.handleGitCommit))
	s.mux.HandleFunc("POST /api/git/checkout", s.authed(s.handleGitCheckout))
	s.mux.HandleFunc("POST /api/git/fetch", s.authed(s.handleGitFetch))
	s.mux.HandleFunc("POST /api/git/pull", s.authed(s.handleGitPull))
	s.mux.HandleFunc("GET /api/history", s.authed(s.handleListHistory))
	s.mux.HandleFunc("GET /api/history/transcript", s.authed(s.handleHistoryTranscript))
	// 转录里被外置的图片字节（内容寻址，可长期缓存）。见 history/images.go。
	s.mux.HandleFunc("GET /api/history/image", s.authed(s.handleHistoryImage))
	s.mux.HandleFunc("GET /api/history/rows", s.authed(s.handleHistoryRows))
	s.mux.HandleFunc("GET /api/history/goal-tail", s.authed(s.handleHistoryGoalTail))
	s.mux.HandleFunc("GET /api/history/injections", s.authed(s.handleHistoryInjections))
	s.mux.HandleFunc("GET /api/history/injection-body", s.authed(s.handleHistoryInjectionBody))
	s.mux.HandleFunc("GET /api/history/subagent", s.authed(s.handleHistorySubagent))
	s.mux.HandleFunc("GET /api/history/subagent-usage", s.authed(s.handleSubagentUsage))
	s.mux.HandleFunc("GET /api/history/export", s.authed(s.handleHistoryExport))
	s.mux.HandleFunc("GET /api/history/preview", s.authed(s.handleHistoryPreview))
	s.mux.HandleFunc("POST /api/session/task", s.authed(s.handleSessionTask))
	// 轮末改动卡的 git 侧数据：这一轮相对开始时的基线改了哪些文件（含 Bash /
	// 子代理 / MCP 改的，以及途中提交掉的；见 turn_changes.go）。
	s.mux.HandleFunc("GET /api/session/turn-changes", s.authed(s.handleSessionTurnChanges))
	// 轮末改动卡的逐文件对比：轮初 ↔ 轮末内容（见 turn_diff.go）。
	s.mux.HandleFunc("GET /api/session/turn-diff", s.authed(s.handleSessionTurnDiff))
	s.mux.HandleFunc("GET /api/timeline", s.authed(s.handleGetTimeline))
	s.mux.HandleFunc("POST /api/timeline/priority", s.authed(s.handleTimelinePriority))
	s.mux.HandleFunc("POST /api/timeline/annotate", s.authed(s.handleTimelineAnnotate))
	s.mux.HandleFunc("POST /api/timeline/control", s.authed(s.handleTimelineControl))
	s.mux.HandleFunc("GET /api/timeline/reports", s.authed(s.handleGetTimelineReports))
	s.mux.HandleFunc("GET /api/conversations", s.authed(s.handleListConversations))
	s.mux.HandleFunc("PATCH /api/conversations", s.authed(s.handlePatchConversation))
	s.mux.HandleFunc("DELETE /api/conversations", s.authed(s.handleDeleteConversation))
	// 老版本软删除留下的残骸（墓碑在、转录也还在）：历史记录页底部列出并清理。
	s.mux.HandleFunc("GET /api/conversations/orphans", s.authed(s.handleListOrphanConversations))
	s.mux.HandleFunc("POST /api/conversations/orphans/purge", s.authed(s.handlePurgeOrphanConversations))
	// 反过来的那一种（记录在、转录已被 claude 的保留期清理掉）：清的是**记录**。
	// 与上面两条方向相反，所以是两个入口、两种确认文案——不要合并成一个「清理」。
	s.mux.HandleFunc("GET /api/conversations/lost", s.authed(s.handleListLostConversations))
	s.mux.HandleFunc("POST /api/conversations/lost/purge", s.authed(s.handlePurgeLostConversations))
	s.mux.HandleFunc("POST /api/conversations/fork", s.authed(s.handleForkConversation))
	// 附件字节（流式上传落盘 + 刷新页面之后把输入框里的附件捡回来）。字节放服务端
	// 是因为 localStorage 装不下 5MB 的截图；草稿正文与附件清单仍在浏览器本地。
	s.mux.HandleFunc("POST /api/attachments/upload", s.authed(s.handleUploadAttachment))
	s.mux.HandleFunc("POST /api/attachments", s.authed(s.handlePutDraftAttachment))
	s.mux.HandleFunc("GET /api/attachments", s.authed(s.handleGetDraftAttachment))
	s.mux.HandleFunc("DELETE /api/attachments", s.authed(s.handleDeleteDraftAttachment))
	s.mux.HandleFunc("POST /api/attachments/rebind", s.authed(s.handleRebindDraftAttachments))
	s.mux.HandleFunc("POST /api/attachments/drop", s.authed(s.handleDropDraftAttachments))
	// 设置 → 附件的列表与删除。**与上面那组是两件事**：上面按草稿键/内容地址
	// 操作单份字节，这里列全部并支持批量删。不自动清理之后，这是唯一的清理入口。
	s.mux.HandleFunc("GET /api/attachments/all", s.authed(s.handleListAttachments))
	s.mux.HandleFunc("POST /api/attachments/delete", s.authed(s.handleDeleteAttachments))
	// 「清理草稿附件」：只删没有任何草稿引用的字节（发出去后释放失败的、草稿被丢掉的）。
	// **有引用的一个都不动**——那是用户明天还想发的图。
	s.mux.HandleFunc("POST /api/attachments/purge", s.authed(s.handlePurgeDraftAttachments))
	// 自动化任务（宿主级调度）：任务列表 / 增删改 / 暂停恢复 / 立即执行 / 运行记录。
	s.mux.HandleFunc("GET /api/schedules", s.authed(s.handleListSchedules))
	s.mux.HandleFunc("POST /api/schedules", s.authed(s.handleCreateSchedule))
	s.mux.HandleFunc("PATCH /api/schedules", s.authed(s.handleUpdateSchedule))
	s.mux.HandleFunc("DELETE /api/schedules", s.authed(s.handleDeleteSchedule))
	s.mux.HandleFunc("POST /api/schedules/action", s.authed(s.handleScheduleAction))
	s.mux.HandleFunc("GET /api/schedules/deliveries", s.authed(s.handleScheduleDeliveries))
	// IM 机器人（BOT 页）：钉钉 Stream / QQ 官方机器人。配置里的密钥只进不出，
	// 列表接口一律脱敏（见 bot.PublicBot）。
	s.mux.HandleFunc("GET /api/bots", s.authed(s.handleListBots))
	s.mux.HandleFunc("POST /api/bots", s.authed(s.handleCreateBot))
	s.mux.HandleFunc("PATCH /api/bots", s.authed(s.handleUpdateBot))
	s.mux.HandleFunc("DELETE /api/bots", s.authed(s.handleDeleteBot))
	s.mux.HandleFunc("POST /api/bots/bind", s.authed(s.handleBindChat))
	s.mux.HandleFunc("DELETE /api/bots/bind", s.authed(s.handleUnbindChat))
	// 微信个人号（iLink 协议）没有 AppID/密钥对：凭据靠扫码登录换 bot_token。
	// start 拿二维码、poll 轮询扫码状态并在 confirmed 时把凭据写回机器人。
	// **bot_token 绝不回给浏览器**（与其它平台的密钥同一条规矩），所以只有这两个。
	s.mux.HandleFunc("POST /api/bots/weixin/login", s.authed(s.handleWeixinLoginStart))
	s.mux.HandleFunc("GET /api/bots/weixin/login", s.authed(s.handleWeixinLoginPoll))
	// QQ 机器人的扫码绑定（q.qq.com 官方 bind-task 协议）：扫完拿到 AppID +
	// client_secret，与手工填的凭据完全等价——扫码只是捷径，手工填照旧可用。
	s.mux.HandleFunc("POST /api/bots/qq/bind", s.authed(s.handleQQBindStart))
	s.mux.HandleFunc("GET /api/bots/qq/bind", s.authed(s.handleQQBindPoll))
	// 钉钉 / 飞书的扫码授权（设备流）：一键创建机器人应用并自动配好权限与事件。
	// 与 QQ 一样是捷径——手工填 Client ID / Secret 那条路照旧可用。
	s.mux.HandleFunc("POST /api/bots/dingtalk/bind", s.authed(s.handleDingtalkBindStart))
	s.mux.HandleFunc("GET /api/bots/dingtalk/bind", s.authed(s.handleDingtalkBindPoll))
	s.mux.HandleFunc("POST /api/bots/lark/bind", s.authed(s.handleLarkBindStart))
	s.mux.HandleFunc("GET /api/bots/lark/bind", s.authed(s.handleLarkBindPoll))
	// 飞书用户身份授权（设备流）：授权后回答用 user_access_token 发送，飞书显示
	// 「智能体代发」标识（应用头像与应用名称）。token 只落盘，不回传浏览器。
	s.mux.HandleFunc("POST /api/bots/lark/user-auth", s.authed(s.handleLarkUserAuthStart))
	s.mux.HandleFunc("GET /api/bots/lark/user-auth", s.authed(s.handleLarkUserAuthPoll))
	s.mux.HandleFunc("PATCH /api/bots/lark/user-auth", s.authed(s.handleLarkUserAuthToggle))
	s.mux.HandleFunc("DELETE /api/bots/lark/user-auth", s.authed(s.handleLarkUserAuthClear))
	s.mux.HandleFunc("GET /api/usage", s.authed(s.handleUsage))
	s.mux.HandleFunc("GET /api/usage/settings", s.authed(s.handleUsageSettings))
	s.mux.HandleFunc("POST /api/usage/settings", s.authed(s.handleUsageSettings))
	s.mux.HandleFunc("POST /api/usage/rescan", s.authed(s.handleUsageRescan))
	s.mux.HandleFunc("GET /api/settings", s.authed(s.handleGetSettings))
	s.mux.HandleFunc("PUT /api/settings", s.authed(s.handlePutSettings))
	// 思考翻译：只接受已开启设置下的片段；Host 按设置解析服务/模型并落盘缓存。
	s.mux.HandleFunc("POST /api/thinking-translation", s.authed(s.handleThinkingTranslation))
	s.mux.HandleFunc("POST /api/settings/test", s.authed(s.handleTestProvider))
	s.mux.HandleFunc("POST /api/settings/models", s.authed(s.handleFetchModels))
	s.mux.HandleFunc("POST /api/settings/verify", s.authed(s.handleVerifyModel))
	s.mux.HandleFunc("POST /api/settings/proxy", s.authed(s.handleApplyProxy))
	s.mux.HandleFunc("GET /api/skills", s.authed(s.handleListSkills))
	s.mux.HandleFunc("GET /api/skills/doc", s.authed(s.handleGetSkill))
	s.mux.HandleFunc("PUT /api/skills/doc", s.authed(s.handleSaveSkill))
	s.mux.HandleFunc("DELETE /api/skills/doc", s.authed(s.handleDeleteSkill))
	s.mux.HandleFunc("POST /api/skills/import", s.authed(s.handleImportSkills))
	s.mux.HandleFunc("GET /api/mcp", s.authed(s.handleListMcp))
	s.mux.HandleFunc("POST /api/mcp", s.authed(s.handleSaveMcp))
	s.mux.HandleFunc("DELETE /api/mcp", s.authed(s.handleDeleteMcp))
	s.mux.HandleFunc("POST /api/mcp/enabled", s.authed(s.handleSetMcpEnabled))
	s.mux.HandleFunc("POST /api/mcp/probe", s.authed(s.handleProbeMcp))
	// 远程 MCP 的 OAuth：发起 / 回调 / 登出 / 查状态。控制请求发给活着的会话，
	// 所以失败最常见的原因是「这条对话没在跑」（409），界面据此提示先打开对话。
	s.mux.HandleFunc("POST /api/mcp/auth", s.authed(s.handleMcpAuth))
	// 回调**不挂 s.authed**：授权常常在另一台设备上完成（手机扫码），那边的浏览器
	// 没有我们的登录令牌，挂上去就是把一次成功的授权拦成 401。
	// 安全性由 state 保证：它由 CLI 生成、一次性、只在本进程内存里存活 15 分钟，
	// 伪造的请求拿不到它（见 mcp_pending.go 与 handleMcpAuthCallback 的校验）。
	s.mux.HandleFunc("POST /api/mcp/auth/callback", s.handleMcpAuthCallback)
	s.mux.HandleFunc("POST /api/mcp/logout", s.authed(s.handleMcpLogout))
	s.mux.HandleFunc("GET /api/mcp/status", s.authed(s.handleMcpStatus))
	// 内置浏览器：运行时（playwright 包 + 两个内核）的下载与状态。
	s.mux.HandleFunc("GET /api/browser", s.authed(s.handleBrowserStatus))
	s.mux.HandleFunc("POST /api/browser/install", s.authed(s.handleBrowserInstall))
	s.mux.HandleFunc("POST /api/browser/cancel", s.authed(s.handleBrowserCancel))
	s.mux.HandleFunc("DELETE /api/browser", s.authed(s.handleBrowserRemove))
	// 清理升级后留下的旧版本目录（当前版本保留）。
	s.mux.HandleFunc("POST /api/browser/prune", s.authed(s.handleBrowserPrune))
	// 托管语言运行时（Node.js + Python）：内置浏览器、Office 引擎与模型生成
	// 文档用的 Python 库都靠它，不再依赖系统 PATH 里碰巧存在的那一份。
	s.mux.HandleFunc("GET /api/runtimes", s.authed(s.handleRuntimesStatus))
	s.mux.HandleFunc("POST /api/runtimes/install", s.authed(s.handleRuntimesInstall))
	s.mux.HandleFunc("POST /api/runtimes/cancel", s.authed(s.handleRuntimesCancel))
	s.mux.HandleFunc("DELETE /api/runtimes", s.authed(s.handleRuntimesRemove))
	// 内置 Office：libreoffice-kit 运行时（渲染 / 转格式 / 重算公式）。
	// 与浏览器那组同一形态，只是**装好之后才注册 MCP 服务**（见 office_api.go）。
	s.mux.HandleFunc("GET /api/office", s.authed(s.handleOfficeStatus))
	s.mux.HandleFunc("POST /api/office/install", s.authed(s.handleOfficeInstall))
	s.mux.HandleFunc("POST /api/office/cancel", s.authed(s.handleOfficeCancel))
	s.mux.HandleFunc("POST /api/office/prune", s.authed(s.handleOfficePrune))
	s.mux.HandleFunc("DELETE /api/office", s.authed(s.handleOfficeRemove))
	// 右侧栏 Office 预览：把工作区里的 Word / 演示文档用引擎转成 PDF。
	// 与 `/api/fs/raw`（图片/PDF 原件）、`/api/fs/blob`（Office 原始字节）并列的
	// 第三条预览通道——它回的是**转出来的 PDF**，前端塞进 iframe。
	// 挂 authed：它读工作区文件，和另两条同一条边界。
	s.mux.HandleFunc("GET /api/fs/office", s.authed(s.handleFsOffice))
	// 命令沙箱依赖（bubblewrap）：状态与安装。沙箱开关本身走
	// `POST /api/sandbox/config`（保存 + 按新配置重启存活会话）——**不要**让它退回
	// `PUT /api/settings`：那条路是所有设置页共用的，绝不能顺手重启会话。
	s.mux.HandleFunc("GET /api/sandbox", s.authed(s.handleSandboxStatus))
	s.mux.HandleFunc("POST /api/sandbox/install", s.authed(s.handleSandboxInstall))
	s.mux.HandleFunc("POST /api/sandbox/config", s.authed(s.handleApplySandbox))
	s.mux.HandleFunc("GET /api/plugins", s.authed(s.handleListPlugins))
	s.mux.HandleFunc("GET /api/plugins/available", s.authed(s.handleAvailablePlugins))
	s.mux.HandleFunc("POST /api/plugins/refresh", s.authed(s.handleRefreshPlugins))
	s.mux.HandleFunc("GET /api/plugins/details", s.authed(s.handlePluginDetails))
	s.mux.HandleFunc("POST /api/plugins/install", s.authed(s.handleInstallPlugin))
	s.mux.HandleFunc("POST /api/plugins/enabled", s.authed(s.handleSetPluginEnabled))
	s.mux.HandleFunc("POST /api/plugins/update", s.authed(s.handleUpdatePlugin))
	s.mux.HandleFunc("POST /api/plugins/uninstall", s.authed(s.handleUninstallPlugin))
	s.mux.HandleFunc("POST /api/plugins/marketplace", s.authed(s.handlePluginMarketplace))
	s.mux.HandleFunc("GET /api/search", s.authed(s.handleGetSearch))
	s.mux.HandleFunc("POST /api/search/config", s.authed(s.handleSaveSearch))
	s.mux.HandleFunc("POST /api/search/test", s.authed(s.handleTestSearch))
	s.mux.HandleFunc("GET /api/claude/status", s.authed(s.handleClaudeStatus))
	s.mux.HandleFunc("POST /api/claude/check", s.authed(s.handleClaudeCheck))
	s.mux.HandleFunc("POST /api/claude/install", s.authed(s.handleClaudeInstall))
	s.mux.HandleFunc("POST /api/claude/cancel", s.authed(s.handleClaudeCancel))
	s.mux.HandleFunc("POST /api/claude/job/clear", s.authed(s.handleClaudeJobClear))
	s.mux.HandleFunc("DELETE /api/claude/version", s.authed(s.handleClaudeDelete))
	s.mux.HandleFunc("POST /api/claude/active", s.authed(s.handleClaudeActive))
	s.mux.HandleFunc("POST /api/claude/source", s.authed(s.handleClaudeSource))
	s.mux.HandleFunc("GET /ws", s.handleWS)
	s.mux.HandleFunc("GET /ws/terminal", s.handleTerminalWS)
	// 持久终端资源面：先创建/附着，关闭标签页显式 DELETE；终端进程不随 WS 断开结束。
	s.mux.HandleFunc("POST /api/terminals", s.authed(s.handleCreateTerminal))
	s.mux.HandleFunc("GET /api/terminals", s.authed(s.handleListTerminals))
	s.mux.HandleFunc("GET /api/terminals/{id}", s.authed(s.handleGetTerminal))
	s.mux.HandleFunc("DELETE /api/terminals/{id}", s.authed(s.handleDeleteTerminal))
	s.mux.HandleFunc("POST /api/terminals/{id}/conversation", s.authed(s.handleSetTerminalConversation))
	s.mux.HandleFunc("POST /api/terminals/{id}/handback", s.authed(s.handleTerminalHandBack))
	// 内置持久终端的内部 RPC（只接受 unix socket 通道；MCP 子命令走本机 socket）。
	s.mux.HandleFunc("POST /api/internal/terminals/open", s.authed(s.handleInternalTerminalOpen))
	s.mux.HandleFunc("POST /api/internal/terminals/send", s.authed(s.handleInternalTerminalSend))
	s.mux.HandleFunc("POST /api/internal/terminals/read", s.authed(s.handleInternalTerminalRead))
	s.mux.HandleFunc("POST /api/internal/terminals/list", s.authed(s.handleInternalTerminalList))
	s.mux.HandleFunc("POST /api/internal/terminals/close", s.authed(s.handleInternalTerminalClose))
	// 内置终端的占用情况：前端建连前先查，满了就给出可读提示（WS 握手失败的
	// 响应体浏览器拿不到，见 handleTerminalSlots 的注释）。
	s.mux.HandleFunc("GET /api/terminal/slots", s.authed(s.handleTerminalSlots))
	s.mux.HandleFunc("/", s.handleSPA)
}

// Handler 返回 unix socket 通道的根 handler：带 baseurl 前缀剥离，
// 鉴权只认环境变量令牌（TCP 访问密码不适用于本机 socket）。
func (s *Server) Handler() http.Handler {
	return s.channelHandler(authz.ChannelUnix, s.d.Cfg.BaseURL)
}

// TCPHandler 返回直连 TCP 端口用的根 handler：挂在根路径（不注入 baseurl），
// 并且启用鉴权时要求 TCP 访问密码。
func (s *Server) TCPHandler() http.Handler {
	return s.channelHandler(authz.ChannelTCP, "")
}

// DebugHandler 返回调试通道的根 handler：根路径、不注入 baseurl、**不要求访问密码**
// （但 CCWEB_AUTH_TOKEN 仍然校验，见 authz.Guard.Required）。
//
// 与 TCPHandler 唯一的差别是通道标记：鉴权按通道判定，所以这里只要不把请求标成
// ChannelTCP 就不会走密码那一支。单独一个方法而不是 `TCPHandler(insecure bool)`：
// 让「哪条通道免密」在调用点一眼可见。
func (s *Server) DebugHandler() http.Handler {
	return s.channelHandler(authz.ChannelDebug, "")
}

// channelHandler 把通道与本次请求的有效 baseurl 放进 context。
//
// baseurl 必须跟着请求走而不是全局读配置：同一个进程里 unix 通道可能挂在
// /app/ccweb 下，TCP 通道则始终是根路径；SPA 注入 <base>、/api/info 的
// base_url 都由它决定。
func (s *Server) channelHandler(ch authz.Channel, base string) http.Handler {
	base = strings.TrimRight(base, "/")
	// 压缩包在**最外层**（`withBaseURL` 之外）：它与通道、前缀无关，三路入口
	// （unix / TCP / debug）都要。端口通道前面没有 nginx，少了这层，同一个应用
	// 走局域网进来时转录与入口 JS 是裸着过去的。见 compress.go 的文件头。
	h := withResponseCompression(withBaseURL(base, s.mux))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 跨源围栏只对 TCP 与调试通道生效：TCP 直连没有前置网关，调试通道免密
		// 且浏览器能直接访问回环地址，二者都必须靠 Origin + Host 挡 CSRF / DNS rebinding。
		// **unix 通道不做**：它由前置网关完成认证，Host 会被网关改写（回环、
		// 局域网 IP、或只带 X-Forwarded-Host），按 Origin/Host 猜同源只会把正常
		// 请求判成 403；能直连 unix socket 的本机进程也不受这套限制。
		if ch == authz.ChannelTCP && !originAllowed(r) {
			writeErr(w, "跨源请求被拒绝", http.StatusForbidden)
			return
		}
		if ch == authz.ChannelDebug && (!originAllowed(r) || !debugHostAllowed(r)) {
			writeErr(w, "跨源请求被拒绝", http.StatusForbidden)
			return
		}
		ctx := context.WithValue(r.Context(), channelKey{}, ch)
		ctx = context.WithValue(ctx, baseKey{}, base)
		h.ServeHTTP(w, r.WithContext(ctx))
	})
}

// context key 用私有类型，避免和别的包撞键。
type channelKey struct{}
type baseKey struct{}

// channelOf 返回请求到达的通道；未标注时按 unix socket 处理。
func channelOf(r *http.Request) authz.Channel {
	if v, ok := r.Context().Value(channelKey{}).(authz.Channel); ok {
		return v
	}
	return authz.ChannelUnix
}

// channelName 把通道转成 /api/info 里的字符串。
//
// 前端靠它区分「走的是哪一种入口」：`debug` 会显示在访问设置页与诊断信息里，
// 让人一眼看出这条会话是免密调试通道（而不是以为密码没生效）。
func channelName(ch authz.Channel) string {
	switch ch {
	case authz.ChannelTCP:
		return "tcp"
	case authz.ChannelDebug:
		return "debug"
	default:
		return "unix"
	}
}

// baseOf 返回本次请求的有效 baseurl（TCP 通道为空串）。
// 没经过 channelHandler 的调用（单测直接打 mux）退回配置里的 baseurl。
func (s *Server) baseOf(r *http.Request) string {
	if v, ok := r.Context().Value(baseKey{}).(string); ok {
		return v
	}
	return strings.TrimRight(s.d.Cfg.BaseURL, "/")
}

// withBaseURL 负责剥离网关配置的前缀；前缀不匹配的请求一律 404，
// 避免把裸路径暴露给外部扫描。
func withBaseURL(base string, h http.Handler) http.Handler {
	base = strings.TrimRight(base, "/")
	if base == "" {
		return h
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == base {
			// 裸前缀直接当根处理，**不要**重定向到 base+"/"。
			// 飞牛网关（trim_http_cgi）会把会话凭据放在 query 上（?token=…），
			// 301 会把它丢掉：随后那次请求没有任何凭据，网关直接回 13 字节的
			// "invalid token"（HTTP 200、text/plain），而应用根本收不到请求。
			// 而且 301 会被浏览器/webview 长期缓存，凭据再也不会被带上。
			// 相对资源本来就靠 index.html 里注入的 <base href="{base}/"> 解析，
			// 所以裸前缀不需要尾斜杠也能正确加载。
			r2 := r.Clone(r.Context())
			r2.URL.Path = "/"
			h.ServeHTTP(w, r2)
			return
		}
		if !strings.HasPrefix(p, base+"/") {
			http.NotFound(w, r)
			return
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path = strings.TrimPrefix(p, base)
		h.ServeHTTP(w, r2)
	})
}

// authed 是 HTTP 侧的鉴权中间件（凭据要求跟着通道走）。
func (s *Server) authed(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.d.Guard.Check(channelOf(r), r.Header.Get("Authorization"), r.URL.Query().Get("token")) {
			writeErr(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

// unixProbeTimeout 是「启动前探测 socket 是否已被别人监听」的等待上限。
//
// 只为区分死文件与活 listener：本地 unix connect 要么立刻成功，要么立刻被拒，
// 给 timeout 只是防一个半死不活的 listener 把启动卡住。
const unixProbeTimeout = 2 * time.Second

// isStaleSockErr 判断探测失败是否属于「文件在、但没人听」。
//
// 这两种才是可以安全 Remove 的死文件。其它错误（权限不足、父目录不可达）必须
// 直接报出去：把它们当死文件去删，只会让真正的配置问题变成一句误导性的
// 「监听 xxx 失败」。
func isStaleSockErr(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ENOENT)
}

// pidFileRel 是守卫 PID 文件名，落到数据目录下。
//
// 与飞牛(fnOS)应用包的启动闸 `cmd/main` 约定同一路径：那个脚本的 status()
// 读 `${TRIM_PKGVAR}/app.pid` 里那一个 pid 做 `kill -0` 判活，而 TRIM_PKGVAR
// 即 CCWEB_DATA_DIR（= Cfg.DataDir）。
//
// 这张 pid 只影响**启动闸脚本自身**的 start 幂等判断，不影响 fnOS 应用中心的
// 「启用/停用」界面状态（真机实测：删掉 app.pid 后 `trim-cli app status` 仍报
// running——UI 状态另有来源，不读这个文件）。
//
// 那为什么还要写：启动闸用 fork 后的 shell `$!` 落盘；若 `$!` 指向的中间进程先退，
// 真身仍在服务，但启动闸脚本 `status()` 判「没运行」→ 每当有人点「启用」，脚本就
// 再拉起一个新实例 → 新实例撞上「socket 已被监听」秒退（退出码 1），在日志里刷屏。
// 让服务拿到 socket 后自报真身，时间上后写覆盖启动闸先写的错值，脚本层的幂等即恢复。
const pidFileRel = "app.pid"

// writePidFile 把当前进程 pid 写进数据目录的 app.pid，供飞牛启动闸脚本判活。
//
// 失败只记日志不退出：pidfile 写不下不该让能服务的进程起不来。
func (s *Server) writePidFile() {
	dir := s.d.Cfg.DataDir
	if dir == "" {
		return // 未配置数据目录（部分单测装配）时跳过，不写错地方。
	}
	path := filepath.Join(dir, pidFileRel)
	if err := os.WriteFile(path, []byte(strconv.Itoa(os.Getpid())), 0o644); err != nil {
		s.log.Printf("写 pidfile %s 失败: %v", path, err)
	}
}

// removePidFile 在退出时删掉 app.pid——但它只删「确实是自己」的那一份：
// 若文件里已是别的 pid（新实例已经接管），删它就等于删掉新实例的门牌。
func (s *Server) removePidFile() {
	dir := s.d.Cfg.DataDir
	if dir == "" {
		return
	}
	path := filepath.Join(dir, pidFileRel)
	if b, err := os.ReadFile(path); err == nil {
		if pid, _ := strconv.Atoi(strings.TrimSpace(string(b))); pid != os.Getpid() {
			return
		}
	}
	_ = os.Remove(path)
}

// setUnixListener 记下 unix listener，供退出时 Close。
func (s *Server) setUnixListener(ln net.Listener) {
	s.tcp.mu.Lock()
	s.unixLn = ln
	s.tcp.mu.Unlock()
}

// CloseUnix 关闭 unix socket 并让内核 unlink 文件。
//
// 必须在 `os.Exit` **之前**调用：`os.Exit` 不执行 defer，listener 来不及关，
// 文件就留在磁盘上——它没有主人，任何 connect 都被拒（ECONNREFUSED），
// 前置网关的 /app/ClaudeCode 因此一路 502，直到下次成功启动把它覆盖掉。
//
// Close 之后的 unlink 是 net.UnixListener 的默认行为（SetUnlinkOnClose 未显式
// 关掉）。所以这里只需 Close，不要额外 `os.Remove`：那会删掉可能已经属于
// 新实例的文件。
func (s *Server) CloseUnix() {
	// 先收门牌，再关 listener。
	//
	// 顺序不能反：关 listener 会让阻塞在 Serve 的主 goroutine 立即返回、进而在
	// 进程退出那条路上跑完——若把删 pidfile 放在 ln.Close() 之后，进程很可能
	// 在那行之前就没了，留下一个指向死 pid 的 app.pid。死 pid 虽会被飞牛启动闸
	// 的 status() 自愈（kill -0 失败即删），但退一步留脏文件总不如退干净。
	s.removePidFile()
	s.tcp.mu.Lock()
	ln := s.unixLn
	s.unixLn = nil
	s.tcp.mu.Unlock()
	if ln != nil {
		_ = ln.Close()
	}
}

// ListenAndServe 先起 unix socket（阻塞），再起 TCP 端口（后台）。
//
// TCP 监听失败不退出进程：那样用户连设置页都进不去改端口。失败只记日志，
// 端口写进 /api/info 的状态，设置页保存一次即重试。
func (s *Server) ListenAndServe() error {
	sock := s.d.Cfg.AdminSock
	if err := os.MkdirAll(filepath.Dir(sock), 0o700); err != nil {
		return fmt.Errorf("gateway: 创建 socket 目录: %w", err)
	}
	// 先探活再决定要不要删：文件存在 ≠ 没人听。
	//
	// 不能无条件 `os.Remove`：那个文件可能是**另一个还活着的进程**的 listener。
	// 删掉它之后对方的 Close 会把新文件一起 unlink（net.UnixListener 默认
	// SetUnlinkOnClose），两条入口同时指向空路径，前置网关拿到 ECONNREFUSED
	// → 用户看到 502，且只能靠重启恢复。
	if c, err := net.DialTimeout("unix", sock, unixProbeTimeout); err == nil {
		_ = c.Close()
		return fmt.Errorf("gateway: %s 已被其他进程监听（同一数据目录只允许一个实例）", sock)
	} else if !isStaleSockErr(err) {
		return fmt.Errorf("gateway: 探测 %s: %w", sock, err)
	}
	// 走到这里说明是死文件（上次进程被 SIGKILL、或退出时没 unlink），清掉重建。
	if err := os.Remove(sock); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("gateway: 清理旧 socket: %w", err)
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		return fmt.Errorf("gateway: 监听 %s: %w", sock, err)
	}
	if err := os.Chmod(sock, 0o660); err != nil {
		s.log.Printf("chmod socket 失败: %v", err)
	}
	s.setUnixListener(ln)
	// 拿到 socket 就自报真身，让飞牛启动闸的 status() 看到真 pid（见 pidFileRel）。
	// 放在 setUnixListener 之后、起 TCP/调试通道之前：能走到这里的进程就是唯一
	// 持锁的那一个，此时写 pid 才是对「谁在服务」的准确声明。
	s.writePidFile()
	// 端口访问默认关闭；开启后才监听。绑定失败不退出进程：用户还要进设置页改端口。
	if s.d.Settings != nil {
		if enabled, _ := s.d.Settings.TCPAccess(); enabled {
			if err := s.ListenTCP(s.configuredTCPPort()); err != nil {
				s.log.Printf("TCP 访问端口 %d 监听失败（可在「设置 → 访问」里改端口后重试）: %v", s.configuredTCPPort(), err)
			}
		}
	}
	// 调试通道：只在显式给了 --debug / CCWEB_DEBUG_ADDR 时开，只绑回环、免访问密码。
	// 地址已经在装配层规范化过（见 config.NormalizeDebugAddr）。
	//
	// 它在这里起而不是在 unix 之前：**必须等 unix socket 已经在听**，否则调试入口
	// 先通了、主入口还没就绪，用户会以为应用已经起来了。
	if s.d.Cfg.DebugAddr != "" {
		if err := s.ListenDebug(s.d.Cfg.DebugAddr); err != nil {
			// 调试入口绑不上不影响主入口（与 TCP 同一条取舍），但必须留下原因：
			// 用户开着调试模式却拿不到端口时，唯一能查的就是这行日志。
			s.log.Printf("调试通道 %s 监听失败: %v", s.d.Cfg.DebugAddr, err)
		} else {
			s.logDebugBanner()
		}
	}
	srv := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	err = srv.Serve(ln)
	// CloseUnix 关掉 listener 之后 Serve 会以 ErrClosed 返回。那是正常退出
	// （信号处理里先 CloseUnix 再 os.Exit），不是故障：把它当错误报出去会让
	// 每次优雅退出都多一条「服务退出: use of closed network connection」、
	// 并且以退出码 1 结束，掩盖真正的启动失败。
	if errors.Is(err, net.ErrClosed) || errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, msg string, code int) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}
