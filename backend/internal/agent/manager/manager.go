// Package manager 是 agent 子域的门面：负责创建/查找/回收 claude 会话进程。
//
// 上层（gateway）只和 Manager 打交道，不直接接触 exec.Cmd 或 NDJSON 管道。
package manager

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/agent/process"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/config"
	"ccweb/backend/internal/history"
	"ccweb/backend/internal/settings"
)

// ErrTooMany 表示常驻会话已达上限。
var ErrTooMany = errors.New("manager: 常驻会话数已达上限，请先关闭空闲会话")

// envConversationID 是我们注入给 claude 子进程的「当前对话 id」。
//
// 用途只有一个：`ccweb mcp-ccweb` 子进程靠它知道模型此刻在哪条对话里，从而支持
// 「把当前对话当自动化任务的执行位置」（`schedule_create` 的 target=current）。
// 名字带 CCWEB_ 前缀，是因为它由本应用定义、不属于 CLI 的任何约定。
//
// **读它的地方（cmd/ccweb/mcpccweb.go）只做一件事**：把值原样当对话 id 用。
// 所以这里注入的必须与 `Info.ID` / 转录文件名 / conversations.json 是同一个值——
// 中途 `/clear` 换了 id 的会话，进程里那份是旧的，`mcpccweb` 那边会顺着
// `superseded_by` 墓碑走到新 id；走不到就**明确报错**，不会悄悄退回「新建对话」
// （那等于把用户说的「这个对话」换成另一条）。
const envConversationID = "CCWEB_CONVERSATION_ID"

// envTodoWrite 告诉 `ccweb mcp-ccweb`：这条会话用内置增强 MCP 的 `todo_write`
// 工具维护任务清单。由主进程在 spawn 时注入，只有「时间线没有接管任务清单且
// ccweb MCP 已注册」的会话才带。
//
// 值与 cmd/ccweb/mcpccweb.go 的 envTodoWrite 相同；两条命令各自独立，不互相引用。
const envTodoWrite = "CCWEB_TODO_WRITE"

// envSessionCWD 是我们注入给 claude 子进程的「当前会话工作区」。
//
// `ccweb mcp-image` 子进程靠它把生成的图片默认写到当前工作区（而不是 claude 拉起
// MCP 时的某个未知 cwd），并把 output_path 限制在工作区内。与 CCWEB_CONVERSATION_ID
// 同一条路：由主进程注入到 claude 的环境里，再被 stdio MCP 子进程继承。
const envSessionCWD = "CCWEB_SESSION_CWD"

// 会话模式（对齐 DSH 的「预设」里我们真正要的那两档）。
//
// 它是**进程启动时**的形态，中途改不了：`--bare` 只在 spawn 时生效，CLI 没有能改
// 它的控制请求（与模型 / 推理强度同一条规矩，见根 AGENTS.md）。所以前端只在
// 「新对话页」给这个选择，对话一开始就固定下来；想换模式就新建一条对话。
const (
	// ModeStandard 是全量工具面（默认）。
	ModeStandard = "standard"
	// ModeMinimal 是 claude 的极简模式（`--bare`）：只有 Bash / Edit / Read，
	// 不加载 CLAUDE.md / 技能 / 插件 / hook，不连接任何 MCP 服务。
	ModeMinimal = "minimal"
	// ModeChat 是聊天模式（对齐 DSH 的 chat preset）：一个本地工具都没有，只连
	// 内置搜索这一个 MCP。
	//
	// 启动参数是 `--bare --tools "" --append-system-prompt <说明>`，再加一份只含
	// `ccweb-web` 的 `--mcp-config` 与 `--strict-mcp-config`（见 process.Options.Chat）。
	// `--mcp-config` 那份由装配层给（manager.SetChatMCPConfig）：内置搜索被用户
	// 「停用」时不给它，聊天模式就退化成「零工具」的纯对话。
	//
	// 与极简模式的取舍见根 AGENTS.md 坑库 docs/pitfalls/session-modes.md（4.24）。
	ModeChat = "chat"
)

// NormalizeMode 把外部传入的模式折成已知三档之一。
//
// 空串（老客户端、自动化任务、内部调用）一律按标准模式——这是加入模式之前的行为，
// 也是绝大多数调用方要的。不认识的值同样折回标准，而不是报错：模式是个纯 UI 选择，
// 为一个拼错的值让整个会话起不来不值得。
func NormalizeMode(mode string) string {
	switch strings.TrimSpace(mode) {
	case ModeMinimal:
		return ModeMinimal
	case ModeChat:
		return ModeChat
	}
	return ModeStandard
}

// 权限模式里本项目自己新增的两档（其余是 claude 原生值）。
//
// claude 原生的 default / acceptEdits 在 Bash 上都要逐条审批（实测：acceptEdits
// 只放行文件类操作，`git add` / `npm` / `curl` 照样弹审批），而用户要的是
// 「在工作区里跑就别问」。真正的开关是沙箱的 autoAllowBashIfSandboxed，所以这两档
// 不是 claude 的模式，而是**本项目的组合**：
//
//	ModeWorkspaceEdit = 沙箱 + acceptEdits  → 工作区内 Bash 免审批、越界弹审批
//	ModeReadOnly      = 沙箱 + dontAsk + 只读工作区 → 只能看，写一律失败
//
// 完全权限（bypassPermissions）相反：它要**跳出沙箱**，否则工作区外仍然只读
// （实测 bypass + 沙箱时写工作区外得到 Read-only file system）。
const (
	// ModeDefault 是 CLI 原生的「每步都问」档，也是沙箱关掉之后的回落档。
	//
	// 单列一个常量是为了让「沙箱开关 ⇄ 默认权限」这对耦合在 Go 侧也有一处可读的
	// 名字（见 gateway.handleApplySandbox）：前端 `defaultPermissionMode` 是它的镜像，
	// 两边算出来的必须是同一对值。
	ModeDefault = "default"
	// ModeWorkspaceEdit 是「工作区内修改」：沙箱内 Bash 免审批，越界由用户决定。
	ModeWorkspaceEdit = "workspaceEdit"
	// ModeReadOnly 是「仅查看」：沙箱内只读，写操作一律失败。
	ModeReadOnly = "readOnly"
)

// sandboxFor 按权限模式推导沙箱配置；返回 nil 表示这一档不要沙箱。
//
// workspaceRoot 是会话工作区（只读档要把它的写权限挡掉）。enabled 是设置里的
// 沙箱开关：关掉之后所有档位都不带沙箱，退回逐条审批的旧行为。
//
// 三条口径（都来自实测，见 process.Sandbox 的注释）：
//   - 沙箱的自动放行**只管 Bash**，Write/Edit 仍由权限模式判定 —— 所以只读档
//     必须同时用 dontAsk（它会拒掉 Write），可写档必须用 acceptEdits；
//   - bypassPermissions 不进沙箱：它的语义就是「跳出」，套上沙箱等于让它名不副实；
//   - plan / dontAsk / default 这些原生档保持原样，不注入沙箱 —— 用户选它们
//     要的就是它们本来的语义。
//
// **plan 这一条是它的短板，不是它的优点**：CLI 对 plan 的只读只写在系统提示词里
// （`Plan mode is active … you MUST NOT make any edits`），没有系统调用层的拦截，
// 模型不照做就没人拦。所以界面上**不再提供这一档**（见 lib/permissionModes 的
// PLAN_PERMISSION_MODE）：菜单留着它就是承诺一件进程做不到的事。这里仍然返回 nil，
// 因为「模型自己 EnterPlanMode」这条路径还在，而给 plan 套上 workspaceEdit 那套
// （autoAllowBashIfSandboxed）反而会让只读阶段免审批跑命令。
func sandboxFor(permissionMode, workspaceRoot string, enabled bool) *process.Sandbox {
	if !enabled {
		return nil
	}
	switch permissionMode {
	case ModeWorkspaceEdit:
		return &process.Sandbox{
			AutoAllowBash: true,
			// 越界时允许模型申请 dangerouslyDisableSandbox，那时才弹审批卡。
			// 实测：关掉它模型连申请都发不出去，跨目录的临时命令只能靠切档。
			AllowUnsandboxed: true,
			// 出站默认也要审批（SandboxNetworkAccess）；放开域名是因为
			// 一个「工作区内随便跑」的档位如果连 curl 都问，等于没解决问题。
			AllowedDomains: []string{"*"},
			// 工作区之外再放开临时区。对齐 dsh 的 `workspace-write`：它允许
			// 「工作区根 + 受支持的额外目录 + 后端承诺的临时区域」。
			//
			// 不放开的话，模型写 `/tmp/xxx.sh` 跑一次性脚本会被沙箱拦下、再走
			// 「申请跳出沙箱」的审批——而那类写入本来就不该问人。实测中这是
			// 误报的主要来源（写临时探针、go build 缓存、导出一份中间产物）。
			//
			// 只放这两个：`/tmp` 与 `/dev/shm` 是 Linux 上所有程序的公共临时区，
			// 不含任何用户数据；**不放进 HOME 下的缓存目录**（`~/.cache` / `~/.npm`），
			// 那等于把 claude 自己的状态目录也开放写入，收益不值这个面。
			// 也**不做成设置项**：多一个「额外可写目录」列表就多一处要校验的
			// 路径输入，而真正跨目录的活该用「完全权限」。
			AllowWrite: []string{"/tmp", "/dev/shm"},
			// bwrap 缺失时退回逐条审批，而不是让整个会话起不来。
			FailIfUnavailable: false,
		}
	case ModeReadOnly:
		sb := &process.Sandbox{
			AutoAllowBash:     true,
			AllowUnsandboxed:  false,
			AllowedDomains:    []string{"*"},
			FailIfUnavailable: false,
		}
		if workspaceRoot != "" {
			sb.DenyWrite = []string{workspaceRoot}
		}
		return sb
	}
	return nil
}

// nativePermissionModes 是 claude CLI 认识的权限模式（`--permission-mode` 的取值）。
//
// 与 session.ClaudePermissionMode 的折算表配套：那边负责把本项目的两个组合档翻成
// 这里的值，这边负责挡掉谁都不认识的值（拼错的档位会让 CLI 直接起不来）。
var nativePermissionModes = map[string]bool{
	"default":           true,
	"acceptEdits":       true,
	"auto":              true,
	"bypassPermissions": true,
	"dontAsk":           true,
	"plan":              true,
}

// normalizePermissionMode 把档位折成「能交给 CLI 的值」。
//
// 三条口径：
//   - 本项目的两个组合档（workspaceEdit / readOnly）**原样保留**——它们不是 CLI 的
//     值，但要在 Info / 元数据里如实记着，折算发生在发往 CLI 的那一层；
//   - 空串折成 `default`（与加沙箱之前的行为一致）；
//   - 其余不认识的（手改配置文件、旧版本留下的别名）一律回落 `default`：权限档位是
//     界面上的选择，为一个拼错的值让会话起不来不值得，而 CLI 对未知取值的反应正是
//     启动失败。
func normalizePermissionMode(mode string) string {
	mode = strings.TrimSpace(mode)
	switch mode {
	case ModeWorkspaceEdit, ModeReadOnly:
		return mode
	case "":
		return "default"
	}
	if nativePermissionModes[mode] {
		return mode
	}
	return "default"
}

// IsValidPermissionMode 报告一个档位值是否是我们或 CLI 认识的。
//
// 网关的 PATCH /api/conversations 用它挡掉拼错的值：档位会落进 conversations.json，
// 而那段记录在下一次拉起进程时直接决定 `--permission-mode` 与沙箱配置——一个
// 认不出的值要么被静默折成 default（用户以为自己选了「仅查看」），要么让会话
// 起不来。挡在写入那一刻，界面还能收到 400 而不是等下一次重开才发现。
func IsValidPermissionMode(mode string) bool {
	return settings.IsValidPermissionMode(mode)
}

// ResolveDefaultPermissionMode 把**某一套集合里**的档位收敛成能用的值。
//
// 规则就是前端 `lib/permissionModes.resolvePermissionMode` 那一条的镜像：
// **当前值在目标那一套集合里就保留，否则回落那一套的默认档**
// （开 → workspaceEdit，关 → default）。判定必须按集合来，不能按「开关一变就换
// 默认值」：两套共有的 `plan` / `bypassPermissions` 是用户显式选过的，切一下沙箱
// 就被换掉等于把他的选择吃掉了（截图报过）。
//
// 反过来，落在另一套里的档位必须换掉：沙箱关掉之后还留着 `workspaceEdit`，就是
// 「工作区内修改却没有沙箱」的怪档——它不在原生那套里，权限菜单只能显示一个回落值，
// 而下次新建会话仍按它起。
//
// **切换沙箱开关时不再调它来改设置**：两份默认现在各存各的（见
// settings.DefaultPermissionMode*），切开关不动任何一份，用户的选择不会被吃掉。
// 它只在读到一份「不属于这一套」的值时才用得上——迁移后的老配置、手改的配置文件。
func ResolveDefaultPermissionMode(current string, sandboxEnabled bool) string {
	mode := normalizePermissionMode(current)
	if sandboxEnabled {
		switch mode {
		case ModeReadOnly, ModeWorkspaceEdit, "plan", "bypassPermissions":
			return mode
		}
		return ModeWorkspaceEdit
	}
	switch mode {
	case "default", "acceptEdits", "plan", "dontAsk", "bypassPermissions":
		return mode
	}
	return ModeDefault
}

// ModelRef 是「按哪一家 / 哪个模型 / 哪个推理强度起进程」。
//
// 零值（Set=false）表示用设置里当前选中的那份——那是**新建会话**的默认值。
// Set=true 表示这条对话自己记着一份（conversations.json 的 provider/model/effort），
// 重开时必须按它起：全局 Selected 只决定新对话用哪个模型，不能回头改已有对话，
// 否则在 A 里换一次模型，列表里每一条的模型都会跟着换（踩过）。
//
// Effort 的空串是**有效值**：默认档，不向 API 声明推理等级。Set=true 时它就是
// 记录里的档位，不能拿全局的 effort 来补。
type ModelRef struct {
	Provider string
	Model    string
	Effort   string
	Set      bool
}

// Info 是会话的对外描述。
type Info struct {
	ID    string `json:"id"`
	Cwd   string `json:"cwd"`
	State string `json:"state"`
	// Provider 是创建该会话时选中的提供商 id，前端据此判断能否热切换模型
	// （跨提供商切换需要重启进程，因为地址与密钥在进程启动时就定死了）。
	Provider string `json:"provider,omitempty"`
	Model    string `json:"model,omitempty"`
	Effort   string `json:"effort,omitempty"`
	// Mode 是这条会话的启动模式（standard / minimal），同样是进程启动时定死的。
	Mode string `json:"mode,omitempty"`
	// PermissionMode 是这条进程**启动时**的权限档位（沙箱配置由它推导，同样是
	// 启动参数）。界面切档只改得了「工具按哪一档判」，改不了沙箱——所以重启之后
	// 要能核对「进程现在到底是哪一档」，而不是只看界面上选的那个。
	PermissionMode string    `json:"permission_mode,omitempty"`
	CreatedAt      time.Time `json:"created_at"`
	LastActive     time.Time `json:"last_active"`
}

// Manager 持有全部常驻会话。
type Manager struct {
	cfg config.Config
	// resolve 每次新建会话时重新解析 claude 路径：设置页切换版本后，
	// 新会话立刻用新版本，已在跑的进程保持原样（二进制已载入内存）。
	resolve func() (string, error)
	store   *settings.Store
	emit    func(sessionID string, ev session.Event)
	// toolRules 返回「本会话该预先允许 / 禁用的工具」，由装配层按内置服务状态与
	// 本会话的权限档位现算（见 SetToolRules）。为 nil 表示不加任何规则。
	toolRules func(permissionMode string) (allow, deny []string)
	// watched 回答「这条会话此刻有没有页面连着」，由装配层按 hub 订阅接上
	// （见 SetWatcher）。为 nil 按「没人看」处理。
	watched func(id string) bool
	// extraPathDirs 返回要插到子进程 PATH 最前面的目录（托管 bwrap 用，
	// 见 SetExtraPathDirs）。为 nil 表示不插。
	extraPathDirs func() []string
	// addDirs 返回要额外授权给模型的目录（`--add-dir`，见 SetAddDirs）。
	// 为 nil 表示不加。
	addDirs func() []string
	// chatMCPConfig 返回聊天模式的内联 `--mcp-config` JSON（只含内置搜索那一条）。
	// 装配层接上（见 SetChatMCPConfig）：搜索被停用时返回空串 → 聊天模式零工具。
	chatMCPConfig func() string
	// envExtra 返回额外注入给 claude 子进程的环境变量（KEY=VALUE）。
	// 目前用于当前对话是群聊机器人绑定时注入 CCWEB_GROUP_HISTORY_KEY。
	envExtra func(sessionID string) []string
	// sessionEnv 是「只给这一次 spawn」的额外环境变量（键是会话 id）。
	// 新对话的绑定要到投递返回后才写回，spawn 时按 id 反查绑定还查不到；由网关在
	// 启动前把群聊 key 放进这里，spawn 消费一次。
	sessionEnv map[string][]string

	// createMu 只保护 creating 这张「正在创建」表，不覆盖 spawn 与握手。
	// 它保证同一个 key（会话 id 或目录）的并发创建共享一次结果：
	// 没有它时后端自动拉起与前端同时到达的 ensure 会各起一个 claude；
	// 而把整段 spawn+握手都放进来（旧行为）会让一个起不来的版本把所有人
	// 排队等满 InitTimeout=30s。
	createMu sync.Mutex
	creating map[string]*pendingCreate

	mu       sync.Mutex
	sessions map[string]*session.Session
	procs    map[string]*process.Proc
	metas    map[string]meta
	// closingSessions 记录正在关闭的会话：关闭要先把进程真的收掉再摘表，
	// 否则并发 Resume 会在「已摘表、进程未死」的窗口里给同一个 id 起第二个进程。
	closingSessions map[string]chan struct{}
	// spawning 是正在 spawn/握手、尚未登记进 sessions 的数量，用于上限判定。
	spawning int

	// capMu/caps 缓存「某个 claude 二进制是否认识某个参数」：面板能切换版本，
	// 给旧版本传未知参数会直接起不来，所以探测一次并缓存。
	//
	// capInflight 让同一个 (二进制, 参数) 的并发探测合并成一次：冷启动时一次点开
	// 6 条对话会各自探测 5 个 flag，不合并就是 30 个 `claude --help` 同时跑。
	capMu       sync.Mutex
	caps        map[string]bool
	capInflight map[string]chan struct{}

	closing chan struct{}
	// closeAllOnce 让 CloseAll 可重入：进程退出有两条路径都会调它——信号处理里
	// 显式一次、main 返回时 `defer mgr.CloseAll()` 又一次。对同一个 channel 关
	// 两次会 panic（close of closed channel），而这两条路径谁先谁后取决于 serve
	// 与信号到达的时序，属竞态。幂等化后无论命中哪条、命中几次都只真正收一次。
	closeAllOnce sync.Once
}

// New 构造 Manager。resolve 提供当前要启动的 claude 路径（通常是
// claudebin 的当前版本）；store 提供第三方端点/密钥/默认模型等运行期配置。
//
// 这里不再做「找不到 claude 就启动失败」：二进制改成运行期从界面安装，
// 未安装时服务必须照常起来，否则用户没有入口去装。
func New(cfg config.Config, resolve func() (string, error), store *settings.Store, emit func(string, session.Event)) *Manager {
	m := &Manager{
		cfg:             cfg,
		resolve:         resolve,
		store:           store,
		emit:            emit,
		sessions:        make(map[string]*session.Session),
		procs:           make(map[string]*process.Proc),
		metas:           make(map[string]meta),
		caps:            make(map[string]bool),
		creating:        make(map[string]*pendingCreate),
		sessionEnv:      make(map[string][]string),
		closingSessions: make(map[string]chan struct{}),
		closing:         make(chan struct{}),
	}
	go m.reapLoop()
	return m
}

// taskToolNames 是 CLI 自带的任务清单工具（见下面 sessionToolRules 的说明）。
//
// 名字与 claude 的 Tasks API 一致；老版本没有这些工具时，--allowedTools 里多列几个
// 不存在的名字没有副作用。
var taskToolNames = []string{"TaskCreate", "TaskGet", "TaskList", "TaskUpdate"}

// builtinTaskToolNames 是整套 CLI 内置任务清单工具（含旧的 TodoWrite）。
// 用 ccweb MCP 的 todo_write 替代它们时，这些名字要进 --disallowedTools，
// 避免「整份快照」与「增量任务」两套清单同时被模型使用。
var builtinTaskToolNames = []string{"TodoWrite", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate"}

// mcpTodoWriteTool 是内置增强 MCP（`ccweb`）为任务清单提供的 alwaysLoad 工具。
// 只在网关侧 ccweb 服务真的处于启用状态时才会出现在 allow 里。
const mcpTodoWriteTool = "mcp__ccweb__todo_write"

// sessionToolRules 合并装配层的 allow / deny，并决定本会话的任务清单走哪一套：
//
//  1. 时间线已接管（装配层 deny 了 Todo / Tasks）：原样返回，不碰任务清单工具。
//  2. 时间线未接管、且 ccweb MCP 的 todo_write 在 allow 里：由它替代 CLI 内置任务
//     工具——内置那一套是 deferred 的，模型基本不会用，所以把它们加进 deny。
//     第三个返回值 mcpTodo=true，调用方据此注入 CCWEB_TODO_WRITE。
//  3. ccweb MCP 不在（被用户停用 / 注册失败）：回退旧行为，放行 CLI 内置任务工具。
//
// 返回的切片都是新分配的，不改写 rules() 交回来的底层数组。
func sessionToolRules(rules func(permissionMode string) (allow, deny []string), permissionMode string) (allow, deny []string, mcpTodo bool) {
	if rules != nil {
		allow, deny = rules(permissionMode)
	}
	blocked := taskToolsBlocked(deny)
	outAllow := make([]string, 0, len(allow)+len(taskToolNames))
	outAllow = append(outAllow, allow...)
	outDeny := make([]string, 0, len(deny)+len(builtinTaskToolNames))
	outDeny = append(outDeny, deny...)
	if blocked {
		return outAllow, outDeny, false
	}
	if slices.Contains(allow, mcpTodoWriteTool) {
		outDeny = append(outDeny, builtinTaskToolNames...)
		return outAllow, outDeny, true
	}
	outAllow = append(outAllow, taskToolNames...)
	return outAllow, outDeny, false
}

// taskToolsBlocked 报告装配层是否要求禁掉内置任务清单工具。
func taskToolsBlocked(deny []string) bool {
	for _, name := range deny {
		if name == "TodoWrite" {
			return true
		}
		for _, task := range taskToolNames {
			if name == task {
				return true
			}
		}
	}
	return false
}

// SetToolRules 接上「本会话的工具规则」取值函数。
//
// 规则只在会话启动时生效（--allowedTools / --disallowedTools 是命令行参数），
// 所以它在装配层按「内置搜索已启用且已注册」现算，而不在这里缓存。
// 只在装配阶段调用一次，之后不再改动（否则与 create 里的读取构成竞争）。
func (m *Manager) SetToolRules(fn func(permissionMode string) (allow, deny []string)) {
	m.toolRules = fn
}

// SetExtraPathDirs 接上「要插到子进程 PATH 最前面」的目录（托管 bwrap 用）。
//
// 为什么必须走 PATH：claude 的 `sandbox.bwrapPath` 只认 managed settings
// （用户级 settings 与 `--settings` 都不生效，实测 2.1.325），而托管目录是我们
// 自己的，改不了系统的 managed settings。实测把目录放进子进程 PATH 就够了。
//
// 每次建会话现调：用户可能在设置页刚装完 bwrap，那时已经在跑的会话不需要重启，
// 但下一条新建的会话应该立刻用上。
func (m *Manager) SetExtraPathDirs(fn func() []string) {
	m.extraPathDirs = fn
}

// SetWatcher 接上「这条会话此刻有没有页面连着」的判定（装配层按 hub 的订阅数回答）。
//
// 空闲回收只认 I/O 时间，看不出「有人正盯着这一页」：用户停在一条对话上、一句话
// 都没发，`LastActive` 就停在打开那一刻，到点把进程收掉，他回来只会看到「连接已
// 关闭」。判定交给订阅——WS 断开会退订（上行的 ping 停了，`readIdleTimeout` 两分钟
// 内连接就结束），所以「没人看」是即时且可信的，空对话不必为此永久豁免。
//
// 与 SetToolRules 一样只在装配阶段调用一次，之后不再改动。
func (m *Manager) SetWatcher(fn func(id string) bool) {
	m.watched = fn
}

// SetAddDirs 接上「要额外授权给模型的目录」（`--add-dir`）。
//
// 目前只有一处：**附件目录**。文本类附件不再内联进消息，改成给模型一条路径让它
// 自己 `Read`（对齐 dsh 的 `fileHandleText`），而那条路径在会话 cwd 之外——不
// `--add-dir` 的话模型要么读不到（沙箱拦下），要么每读一次弹一张审批卡。
//
// 每次建会话现调（与 SetExtraPathDirs 同一个理由：设置页改完不必重启进程）。
func (m *Manager) SetAddDirs(fn func() []string) {
	m.addDirs = fn
}

// SetChatMCPConfig 接上聊天模式的内联 `--mcp-config` JSON（只含内置搜索那一条）。
//
// 为什么由装配层给、而不是 manager 自己拼：内联的那份要与用户级配置里那条服务
// 逐字段一致（command / args / env 跟当前可执行文件与设置路径，见
// gateway.EnsureSearchMCP），而且**用户停用搜索时不该给**——那么聊天模式就是
// 零工具的纯对话。判定收在 `gateway.SessionToolRules` 同一套口径里（停用暂存
// 不算数）。
//
// 每次建会话现调：设置页改完、停用/启用之后，下一次新建就生效（与 SetToolRules
// 同一理由，都只在装配阶段调用一次）。
func (m *Manager) SetChatMCPConfig(fn func() string) {
	m.chatMCPConfig = fn
}

// SetEnvExtra 接上额外环境变量来源（装配层按对话 id 返回 KEY=VALUE 列表）。
func (m *Manager) SetEnvExtra(fn func(sessionID string) []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.envExtra = fn
}

// SetSessionEnv 预置某个会话下一次 spawn 才注入的环境变量（spawn 时消费一次）。
// 用于新会话：绑定还没写回时按对话 id 反查不到，必须由调用方直接把值交过来。
func (m *Manager) SetSessionEnv(id string, env []string) {
	if id == "" || len(env) == 0 {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sessionEnv == nil {
		m.sessionEnv = make(map[string][]string)
	}
	m.sessionEnv[id] = append([]string(nil), env...)
}

func (m *Manager) takeSessionEnv(id string) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	env := m.sessionEnv[id]
	delete(m.sessionEnv, id)
	return env
}

// chatMCP 返回本次建会话要内联的 MCP 配置（空串 = 不给，聊天模式零工具）。
func (m *Manager) chatMCP() string {
	if m.chatMCPConfig == nil {
		return ""
	}
	return strings.TrimSpace(m.chatMCPConfig())
}

// extraDirs 返回本次建会话要追加的目录。
func (m *Manager) extraDirs() []string {
	if m.addDirs == nil {
		return nil
	}
	return m.addDirs()
}

// isWatched 报告某条会话此刻有没有页面连着。没接 watcher（单测装配）时按「没人看」。
func (m *Manager) isWatched(id string) bool {
	if m.watched == nil {
		return false
	}
	return m.watched(id)
}

// Binary 返回当前生效的 claude 路径；未安装时返回空串（/api/info 只做展示）。
func (m *Manager) Binary() string {
	if m.resolve == nil {
		return ""
	}
	p, err := m.resolve()
	if err != nil {
		return ""
	}
	return p
}

// pendingCreate 是一次正在进行的创建；同一 key 的并发调用共享它的结果。
type pendingCreate struct {
	done chan struct{}
	info Info
	err  error
}

// Rename 把一条会话在 manager 里的键从 oldID 换到 newID（`/clear` 之后用）。
//
// claude 换了会话 id 之后，进程本身没变（还是同一个 PID、同一条 stdin），但我们
// 按 id 登记它：迁移前它挂在旧 id 下，而对话列表与前端都已经切到新 id——不换键的话
// 列表里那条会显示 `live:false`（找不到活进程），而后续 prompt 还会打到旧 id 上。
//
// **只换键，不动进程**：不能 Close + Resume，那会杀掉正在跑的会话、丢掉它内存里的
// 上下文，正是 `/clear` 之后用户还要继续用东西的部分。
//
// oldID 不存在时返回 false（例如进程已经被回收，或者这条对话压根没起过进程）。
func (m *Manager) Rename(oldID, newID string) bool {
	oldID = strings.TrimSpace(oldID)
	newID = strings.TrimSpace(newID)
	if oldID == "" || newID == "" || oldID == newID {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[oldID]
	if !ok {
		return false
	}
	// 目标 id 上已经有会话：不动。那说明用户真的在同一个 id 上又起了一个进程，
	// 覆盖会把那个进程从表里摘掉（之后谁也关不掉它）。
	if _, taken := m.sessions[newID]; taken {
		return false
	}
	// 会话对象自己的 id 由它持锁维护（CurrentID / noteCLISession），这里**不改**它：
	// 直接写 sess.ID 是跨 goroutine 的无锁写（读循环与写入循环都在读它），
	// `-race` 下会报数据竞争，而且会在「事件已经按新 id 发出去、对象还停在旧 id」
	// 的窗口里让快照与事件对不上。Rename 只负责换 manager 自己的键。
	delete(m.sessions, oldID)
	m.sessions[newID] = sess
	if p, ok := m.procs[oldID]; ok {
		delete(m.procs, oldID)
		m.procs[newID] = p
	}
	if mt, ok := m.metas[oldID]; ok {
		delete(m.metas, oldID)
		m.metas[newID] = mt
	}
	return true
}

// createOnce 让同一个 key（会话 id 或目录）的并发创建共享一次结果。
// createOnce 让同一个 key（会话 id 或目录）的并发创建共享一次结果。
//
// **清理必须在 defer 里做**：`fn` 可能 panic（`process.Args` 里的 mustMarshal、
// 将来的 nil 解引用都算）。以前 delete 与 close(done) 都写在 fn() 之后，panic 展开
// 时两者都不执行 → `m.creating[key]` 永久残留 → 之后所有同 id / 同 cwd 的
// Resume / StartFresh / Ensure 都卡在 `<-prev.done` 上（没有超时），HTTP 请求永久
// 挂起，该 id 再也起不来进程，只能重启 ccweb。
//
// panic 本身照旧向上抛（那是编程错误，不该被吞），但走到这里的等待者会被放行、
// 拿到零值 Info 与 errCreatePanicked。
func (m *Manager) createOnce(key string, fn func() (Info, error)) (Info, error) {
	m.createMu.Lock()
	if prev, ok := m.creating[key]; ok {
		m.createMu.Unlock()
		<-prev.done
		return prev.info, prev.err
	}
	cur := &pendingCreate{done: make(chan struct{})}
	m.creating[key] = cur
	m.createMu.Unlock()

	func() {
		defer func() {
			if r := recover(); r != nil {
				cur.info, cur.err = Info{}, fmt.Errorf("manager: 创建会话时发生 panic: %v", r)
			}
			m.createMu.Lock()
			delete(m.creating, key)
			m.createMu.Unlock()
			close(cur.done)
		}()
		cur.info, cur.err = fn()
	}()
	return cur.info, cur.err
}

// Create 新建一个会话并完成握手。
//
// 会话 id 同时作为 claude 的 --session-id：这样转录文件名、应用侧记录和
// 前端 active id 是同一个 UUID，重启后可以用 --resume 精确恢复。
func (m *Manager) Create(cwd, model, permissionMode string) (Info, error) {
	return m.CreateWithMode(cwd, model, permissionMode, ModeStandard)
}

// CreateWithMode 是带会话模式的新建（见 ModeStandard / ModeMinimal）。
//
// 模式是进程启动参数，所以它必须走创建入口；已经在跑的会话不会被改。
func (m *Manager) CreateWithMode(cwd, model, permissionMode, mode string) (Info, error) {
	return m.CreateWithModel(cwd, ModelRef{Model: model}, permissionMode, mode)
}

// CreateWithModel 按指定的模型设置新建会话（ref 零值 = 用设置里选中的那份）。
func (m *Manager) CreateWithModel(cwd string, ref ModelRef, permissionMode, mode string) (Info, error) {
	abs, err := normalizeCwd(cwd)
	if err != nil {
		return Info{}, err
	}
	id, err := newUUID()
	if err != nil {
		return Info{}, fmt.Errorf("manager: 生成会话 id: %w", err)
	}
	return m.createOnce("id:"+id, func() (Info, error) {
		return m.create(abs, id, "", ref, permissionMode, mode)
	})
}

// Resume 用已有对话 id 恢复一个 claude 进程。
//
// 同 id 已经在运行就直接返回现有会话；否则以 --resume 启动，并沿用原 id，
// 这样前后端所有引用（transcript、active id、对话元数据）保持稳定。
func (m *Manager) Resume(id, cwd, model, permissionMode string) (Info, error) {
	return m.ResumeWithMode(id, cwd, model, permissionMode, ModeStandard)
}

// ResumeWithMode 是带会话模式的恢复。
//
// **恢复时的模式必须由调用方按这条对话创建时的模式传进来**：`--bare` 只影响本次
// 进程，用标准模式恢复一条极简对话是允许的（实测可行，工具面跟着这一次的启动参数走），
// 但那等于把用户选定的模式悄悄换掉——界面上写着「极简」而模型突然能调 MCP 了。
// 所以模式记在 conversations.json 里，恢复时原样传回来。
func (m *Manager) ResumeWithMode(id, cwd, model, permissionMode, mode string) (Info, error) {
	return m.ResumeWithModel(id, cwd, ModelRef{Model: model}, permissionMode, mode)
}

// ResumeWithModel 按这条对话自己记着的模型设置恢复（ref 零值 = 用全局默认）。
//
// **恢复已有对话必须传记录里的那份**（conversations.json 的 provider/model/effort）：
// 全局 Selected 只决定新建会话用哪个模型，按它重开会把用户刚在别处换的模型
// 悄悄盖到每一条对话上。
func (m *Manager) ResumeWithModel(id, cwd string, ref ModelRef, permissionMode, mode string) (Info, error) {
	id = strings.TrimSpace(id)
	if !validUUID(id) {
		return Info{}, errors.New("manager: 非法的对话 id")
	}
	abs, err := normalizeCwd(cwd)
	if err != nil {
		return Info{}, err
	}
	return m.createOnce("id:"+id, func() (Info, error) {
		// 正在关闭的旧进程必须先消失：否则 --resume 会与它同时往同一份
		// 转录里追加，Info.ID 也会同时对应两个活进程。
		m.waitClosed(id)
		if info, ok := m.infoByID(id); ok {
			if filepath.Clean(info.Cwd) != abs {
				return Info{}, errors.New("manager: 该对话属于其它工作目录")
			}
			return info, nil
		}
		return m.create(abs, id, id, ref, permissionMode, mode)
	})
}

// StartFresh 用**指定 id** 起一个全新的 claude 会话（`--session-id <id>`）。
//
// 给「claude 那边根本没有转录的对话」用（刚点「新对话」还没发过消息就退出、
// 转录被删）：`--resume` 会让 CLI 直接退出（stderr: No conversation found with
// session ID: …），而对话 id 不能换——转录文件名、conversations.json、前端
// activeId 都按它对齐（见根 AGENTS.md「对话 id 必须稳定」）。同 id 新建之后，
// 首条消息照旧写进这个 id 的转录，界面也不用重新指向另一个会话。
func (m *Manager) StartFresh(id, cwd, model, permissionMode string) (Info, error) {
	return m.StartFreshWithMode(id, cwd, model, permissionMode, ModeStandard)
}

// StartFreshWithMode 是带会话模式的 StartFresh。
func (m *Manager) StartFreshWithMode(id, cwd, model, permissionMode, mode string) (Info, error) {
	return m.StartFreshWithModel(id, cwd, ModelRef{Model: model}, permissionMode, mode)
}

// StartFreshWithModel 按指定的模型设置用同一个 id 起全新会话。
func (m *Manager) StartFreshWithModel(id, cwd string, ref ModelRef, permissionMode, mode string) (Info, error) {
	id = strings.TrimSpace(id)
	if !validUUID(id) {
		return Info{}, errors.New("manager: 非法的对话 id")
	}
	abs, err := normalizeCwd(cwd)
	if err != nil {
		return Info{}, err
	}
	// key 与 Resume 相同：同一个 id 的并发请求共享一次创建结果，不会起两个进程。
	return m.createOnce("id:"+id, func() (Info, error) {
		m.waitClosed(id)
		// 进程已经在跑就直接复用：fork 之后转录可能还没落盘，此时按「没有转录」
		// 走到这里，但那个进程正拿着同一份历史在跑——再起一个会把两份输出写进
		// 同一份转录。
		if info, ok := m.infoByID(id); ok {
			if filepath.Clean(info.Cwd) != abs {
				return Info{}, errors.New("manager: 该对话属于其它工作目录")
			}
			return info, nil
		}
		return m.create(abs, id, "", ref, permissionMode, mode)
	})
}

// ErrForkUnsupported 保留给旧调用方；分叉现在自己复制转录，不再依赖 CLI 的
// `--fork-session`，所以不会再返回它。
//
// Deprecated: 保留常量以免破坏既有引用，实际已无返回路径。
var ErrForkUnsupported = errors.New("manager: 当前 claude 版本不支持分叉会话（需要 --fork-session），请先在「设置 → 部署」升级")

// Fork 从已有对话复制出一个新会话：历史留在新 id 下，原会话完全不受影响。
func (m *Manager) Fork(oldID, cwd, model, permissionMode string) (Info, error) {
	return m.ForkWithMode(oldID, cwd, model, permissionMode, ModeStandard)
}

// ForkWithMode 是带会话模式的分叉（模式跟着原对话走）。
func (m *Manager) ForkWithMode(oldID, cwd, model, permissionMode, mode string) (Info, error) {
	return m.ForkWithModel(oldID, cwd, ModelRef{Model: model}, permissionMode, mode, 0)
}

// ForkWithModel 是带模型设置的分叉：分叉出来的对话沿用原对话的模型。
//
// atSeq > 0 表示「从某条回答处分叉」：只把原转录的前 atSeq 条行复制过去
// （含），由 `history.CloneTranscript` 补齐截断处那半截工具调用。
// 0 表示复制整份（侧栏菜单的「分叉会话」）。
//
// **转录由我们自己复制，不用 CLI 的 `--fork-session`**（实测 2.1.336）：
// 带 `--fork-session` 的进程在分叉出来的会话**发出第一条 user 消息之前不写转录文件**，
// 于是 `/api/history/transcript?id=新` 一直 404，前端打开分叉出来的对话看到的是
// 「开始新的对话」——历史其实已经复制进去，界面上却是空的（用户截图报过）。
//
// 现在的做法：`history.CloneTranscript` 逐行换 id 复制（连同旁路目录），然后用
// 普通的 `--resume 新` 起进程。好处有三：
//   - 打开即能回放历史，不依赖「用户先发一句话」这个永远不会自己发生的状态；
//   - 不再依赖 `--fork-session` 这个较新的 flag，老版本 CLI 也能分叉；
//   - 语义更直白：新会话就是「一份独立的转录」，与普通 resume 走同一条路径。
//
// 原会话仍在跑也没关系——只读它的转录；代价是复制到的结尾可能比此刻早一两条。
func (m *Manager) ForkWithModel(oldID, cwd string, ref ModelRef, permissionMode, mode string, atSeq int) (Info, error) {
	oldID = strings.TrimSpace(oldID)
	if !validUUID(oldID) {
		return Info{}, errors.New("manager: 非法的对话 id")
	}
	abs, err := normalizeCwd(cwd)
	if err != nil {
		return Info{}, err
	}
	if _, err := m.resolve(); err != nil {
		return Info{}, fmt.Errorf("manager: %w；请在「设置 → 部署」里安装 claude", err)
	}
	id, err := newUUID()
	if err != nil {
		return Info{}, fmt.Errorf("manager: 生成会话 id: %w", err)
	}
	return m.createOnce("id:"+id, func() (Info, error) {
		if err := m.cloneForFork(oldID, id, atSeq); err != nil {
			return Info{}, err
		}
		// resumeID 填新 id：分叉出来的对话就是「这份已复制好的转录」的恢复，
		// 走与打开旧对话完全相同的路径（不让 CLI 再做一次 fork）。
		return m.createWith(abs, id, id, ref, permissionMode, mode, false)
	})
}

// cloneForFork 把旧转录复制成新 id 的一份。抽出来是为了单测能替换掉它。
func (m *Manager) cloneForFork(oldID, newID string, atSeq int) error {
	if m.cfg.HistoryDir == "" {
		return errors.New("manager: 未配置转录目录，无法分叉")
	}
	if _, err := history.CloneTranscript(m.cfg.HistoryDir, oldID, newID, atSeq); err != nil {
		return fmt.Errorf("manager: 复制转录: %w", err)
	}
	return nil
}

// Info 按 id 返回会话描述。
func (m *Manager) Info(id string) (Info, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	if !ok {
		return Info{}, false
	}
	return m.infoWithMeta(id, s), true
}

// NoteModelSwitch 记下一次**运行中**的模型热切换（WS 的 `model` 控制请求）。
//
// `set_model` 只改 CLI 进程，manager 的 meta 不会自己变；不补这一下，前端
// refreshSessions 拿到的还是旧模型，菜单会退回去（多设备也会各说各话）。
// 推理强度不在热切换范围里（CLI 没有 set_effort），所以这里只动 Model。
func (m *Manager) NoteModelSwitch(id, model string) {
	model = strings.TrimSpace(model)
	if model == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	mt, ok := m.metas[id]
	if !ok {
		return
	}
	mt.Model = model
	m.metas[id] = mt
}

// Ensure 返回 cwd 下已存在的会话；没有则新建。
//
// 「APP 启动自动拉起」与「切换工作区」都走这里：同一目录的并发调用会共享
// 一次创建，前端即便在自动启动完成前也发了一次 ensure，也不会多起 claude。
func (m *Manager) Ensure(cwd, model, permissionMode string) (Info, error) {
	abs, err := normalizeCwd(cwd)
	if err != nil {
		return Info{}, err
	}
	return m.createOnce("cwd:"+abs, func() (Info, error) {
		if info, ok := m.findByCwd(abs); ok {
			return info, nil
		}
		id, err := newUUID()
		if err != nil {
			return Info{}, fmt.Errorf("manager: 生成会话 id: %w", err)
		}
		return m.create(abs, id, "", ModelRef{Model: model}, permissionMode, ModeStandard)
	})
}

// infoByID 返回某个 id 的存活会话描述；已退出的会话视为不存在，
// 这样 Resume 会重新拉起进程而不是返回一个 closed 的壳。
func (m *Manager) infoByID(id string) (Info, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	if !ok || s.State() == session.StateClosed {
		return Info{}, false
	}
	return m.infoWithMeta(id, s), true
}

// findByCwd 返回该目录下最近活跃的存活会话。
func (m *Manager) findByCwd(abs string) (Info, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var best *session.Session
	for _, s := range m.sessions {
		if filepath.Clean(s.Cwd) != abs || s.State() == session.StateClosed {
			continue
		}
		if best == nil || s.LastActive().After(best.LastActive()) {
			best = s
		}
	}
	if best == nil {
		return Info{}, false
	}
	info := infoOf(best)
	if mt, ok := m.metas[best.ID]; ok {
		info.Provider = mt.Provider
		info.Model = mt.Model
	}
	return info, true
}

// normalizeCwd 校验并归一化工作目录。
func normalizeCwd(cwd string) (string, error) {
	if cwd == "" {
		return "", errors.New("manager: cwd 不能为空")
	}
	abs, err := filepath.Abs(cwd)
	if err != nil {
		return "", fmt.Errorf("manager: 解析 cwd: %w", err)
	}
	st, err := os.Stat(abs)
	if err != nil {
		return "", fmt.Errorf("manager: 工作目录不可用: %w", err)
	}
	if !st.IsDir() {
		return "", fmt.Errorf("manager: %s 不是目录", abs)
	}
	return abs, nil
}

// create 启动会话并完成握手。sessionID 是应用侧 / CLI 共用的 id；
// resumeID 非空时走 --resume。调用方通过 createOnce 去重，这里不再持 createMu。
func (m *Manager) create(abs, sessionID, resumeID string, ref ModelRef, permissionMode, mode string) (Info, error) {
	return m.createWith(abs, sessionID, resumeID, ref, permissionMode, mode, false)
}

// createWith 是 create 的完整形态：fork=true 时把 resumeID 的历史复制到 sessionID
// （--resume 旧 --fork-session --session-id 新），并允许两者同时出现。
func (m *Manager) createWith(abs, sessionID, resumeID string, ref ModelRef, permissionMode, mode string, fork bool) (Info, error) {
	mode = NormalizeMode(mode)
	m.reapIdle()
	m.pruneClosed()

	// 并发创建各自 spawn，上限必须把「正在 spawn、还没登记进 sessions」的算进来，
	// 否则两个请求可以同时通过检查、各起一个进程。
	//
	// **`m.spawning` 只计尚未登记进 m.sessions 的在途创建**：登记那一刻就在同一把
	// m.mu 里把它减掉（见下面 registered）。否则两个并发创建在登记前的窗口里都看到
	// 同一个旧 sessions 数、各放行一条，上限 6 / 已有 5 条时能超出到 7 条。
	//
	// 上限在锁外先读：settings.Store 有自己的锁，别在 m.mu 里嵌一层。
	limit := m.maxSessions()
	m.mu.Lock()
	if slotsExhausted(len(m.sessions), m.spawning, limit) {
		m.mu.Unlock()
		return Info{}, fmt.Errorf("%w（当前上限 %d）", ErrTooMany, limit)
	}
	m.spawning++
	m.mu.Unlock()
	registered := false
	defer func() {
		if registered {
			return
		}
		m.mu.Lock()
		m.spawning--
		m.mu.Unlock()
	}()

	// 运行期设置优先：设置页选中的模型就是**新建会话**的默认模型。
	// store 为 nil 只出现在单测装配里（maxSessions/idleTimeout 同样兜底），
	// 这里也别直接解引用——那会让「无 store 装配」变成一句空话。
	var cfgSet settings.Settings
	if m.store != nil {
		cfgSet = m.store.Get()
	}
	// ref.Set 表示这条对话自带一份模型设置（conversations.json 的记录）：
	// 提供商 / 模型 / 推理档位都按它算，全局 Selected 不参与。**这是「换模型只影响
	// 新建对话」的落点**——重开已有对话读全局的话，列表里每一条都会被一次切换带走。
	//
	// 提供商已被删除（或模型为空）时**整份回落到全局选中**：不能保留旧模型名却拿
	// 新提供商的地址与密钥去请求（半套来源会打错上游、元数据也记错）。
	cfgSet, model := resolveCreateSelection(cfgSet, ref, m.cfg.Model)
	// 沙箱开关每次新建都现读：改完对下一次新建生效，与常驻会话数 / 空闲回收同一条规矩。
	//
	// **要在挑权限档位之前读**：默认权限现在沙箱开一份、关一份（见
	// settings.DefaultPermissionModeFor），按哪一份起进程取决于这个开关。
	sandboxEnabled := settings.DefaultSandboxEnabled
	if m.store != nil {
		sandboxEnabled = m.store.SandboxEnabled()
	}
	// 转录保留期同样是每次新建现读：它是 `--settings` 里的一个键，只在新进程上生效。
	// store 为 nil（单测装配）时不带这个键，CLI 用自己的默认值。
	cleanupDays := 0
	if m.store != nil {
		cleanupDays = m.store.CleanupPeriodDays()
	}
	// 署名开关同理：也是 `--settings` 里的一个键，只对新进程生效。
	// store 为 nil 时不表态（nil），交给 CLI 自己的默认。
	var attribution *bool
	if m.store != nil {
		v := m.store.CommitAttribution()
		attribution = &v
	}
	if permissionMode == "" {
		// 两份默认各管一边，用哪一份跟着沙箱开关走（见 settings.DefaultPermissionMode*）。
		permissionMode = cfgSet.StoredDefaultPermissionMode(sandboxEnabled)
	}
	if permissionMode == "" {
		// 设置里从没设过：还有 `CCWEB_PERMISSION_MODE` 这一层（README 里列着它），
		// 再没有才落到该套的内置默认。
		permissionMode = m.cfg.PermissionMode
	}
	if permissionMode == "" {
		// 全新部署：沙箱开着 → 「工作区内修改」（这正是加沙箱的用意：工作区内别问），
		// 关掉 → CLI 原生的「默认模式」（每步都问）。
		// **不能落到 CLI 的 default 就算完**：沙箱那套里 `default` 不可用，
		// 界面下拉会显示一个回落值，而进程按「每条命令都问」跑。
		permissionMode = settings.DefaultPermissionMode(sandboxEnabled)
	}
	// 本项目的两个档位（workspaceEdit / readOnly）原样保留，空串与不认识的值折成
	// CLI 的 default，与加沙箱之前的行为一致。
	permissionMode = normalizePermissionMode(permissionMode)
	effort := cfgSet.DefaultEffort()
	// 先解析二进制：参数里的能力开关要按版本探测，不能盲加。
	bin, err := m.resolve()
	if err != nil {
		return Info{}, fmt.Errorf("manager: %w；请在「设置 → 部署」里安装 claude", err)
	}
	allowTools, denyTools, mcpTodoWrite := sessionToolRules(m.toolRules, permissionMode)
	// 极简 / 聊天模式都建立在 `--bare` 上：老版本不认识这个参数会直接起不来，那比
	// 「退回标准模式」糟得多。探测不通过就按标准模式起（界面上的 Info.Mode 也会
	// 如实报 standard，见下面写 meta 那一段）。
	//
	// 聊天模式还要 `--tools ""`（实测 2.1.337：`--bare` 单独给 Bash/Edit/Read，
	// `--bare --tools ""` 才是空集）。两个 flag 都要探测。
	minimal := mode == ModeMinimal && m.supportsFlag(bin, "--bare")
	chat := mode == ModeChat && m.supportsFlag(bin, "--bare") && m.supportsFlag(bin, "--tools")
	var chatToolSet *string
	var chatMCP string
	var chatPrompt string
	if chat {
		empty := ""
		chatToolSet = &empty
		chatMCP = m.chatMCP()
		// `--bare` 下 MCP 的 instructions 不会并进系统提示词（实测：非 bare 有
		// `# MCP Server Instructions` 一段，bare 整段消失），webInstructions 说的
		// 「顶替了内置 WebSearch / 免费档证据等级」会一起丢。用 `--append-system-prompt`
		// 补回来（实测 bare 下生效，接在 CWD/Date 之后）。
		chatPrompt = process.ChatSystemPrompt
	}
	args := process.Args(process.Options{
		Model: model,
		// 传给 CLI 的是折算后的值：workspaceEdit → acceptEdits、readOnly → dontAsk。
		// 原始档位仍保留在 Info / 会话元数据里，界面据此显示「工作区内修改」。
		PermissionMode: session.ClaudePermissionMode(permissionMode),
		Effort:         effort,
		Resume:         resumeID,
		SessionID: func() string {
			// 普通 resume 不能再传 --session-id（id 已经由 --resume 指定）；
			// fork 恰恰要传：新会话的 id 必须是我们生成的这个 UUID。
			if resumeID == "" || fork {
				return sessionID
			}
			return ""
		}(),
		Fork:                   fork,
		IncludePartialMessages: true,
		ForwardSubagentText:    m.supportsFlag(bin, "--forward-subagent-text"),
		// hook 的生命周期帧：不带的话 hook 失败的原因（只在 stderr 里）与「hook 正在跑」
		// 这条状态都拿不到，界面会把 hook 的几十秒误报成「上游没有响应」。
		IncludeHookEvents:  m.supportsFlag(bin, "--include-hook-events"),
		ReplayUserMessages: m.supportsFlag(bin, "--replay-user-messages"),
		// 「跳过权限」要在会话里切得动，启动时就得带上这个能力开关；
		// 它不会让会话以 bypass 启动（实测带 + --permission-mode default 时首轮照常审批）。
		AllowBypassPermissions: m.supportsFlag(bin, "--allow-dangerously-skip-permissions"),
		AllowedTools:           allowTools,
		DisallowedTools:        denyTools,
		// 极简模式：工具面 / 系统提示词 / MCP / 技能 / hook 一起关掉（见 process.Options.Minimal）。
		Minimal: minimal,
		// 聊天模式：`--bare` + 空工具集 + 只连内置搜索那一条 MCP（见 process.Options.Chat）。
		Chat:               chat,
		ToolSet:            chatToolSet,
		AppendSystemPrompt: chatPrompt,
		MCPConfig:          chatMCP,
		// 严格模式只在给了 mcp-config 时才带：没有它 `--strict-mcp-config` 会把
		// 用户级配置整个挡掉，零工具的状态与 `--bare` 本来一样（都不连）。
		StrictMCPConfig: chat && chatMCP != "",
		// 命令沙箱：按权限档位推导，设置里关掉就一律不注入。
		// 注意完全权限（bypassPermissions）返回 nil —— 它要跳出沙箱才有意义。
		Sandbox: sandboxFor(permissionMode, abs, sandboxEnabled),
		// 转录保留期：与沙箱同一份 `--settings`（见 process.Options.CleanupPeriodDays）。
		// 转录保留期：与沙箱同一份 `--settings`（见 process.Options.CleanupPeriodDays）。
		// 它**同时**会被写进 claude 的用户级 settings.json（gateway 的
		// applyUserRetention）：这里带一份是为了让「面板上的值」对这条会话立刻算数，
		// 而那份文件管的是「用户自己开终端跑 claude」的进程。
		CleanupPeriodDays: cleanupDays,
		// 提交 / PR 署名：与保留期同一份 `--settings`。关掉时写
		// `attribution: {"commit":"","pr":"","sessionUrl":false}`，开时不带这个键。
		CommitAttribution: attribution,
		// 附件目录：文本类附件在消息里只给路径（对齐 dsh），模型要能 Read 到它。
		// 不加的话，那条路径在会话 cwd 之外——沙箱拦下或每读一次弹审批。
		// 聊天模式没有文件工具、附件走内联，不需要授权附件目录。
		AddDirs: func() []string {
			if chat {
				return nil
			}
			return m.extraDirs()
		}(),
	})
	switch {
	case chat:
		mode = ModeChat
	case minimal:
		mode = ModeMinimal
	default:
		mode = ModeStandard
	}
	// 先净化继承环境，再追加设置里的 ANTHROPIC_*（后者生效，从而覆盖宿主机同名变量）。
	env := process.CleanEnv(os.Environ(), m.cfg.ClaudeHome, abs)
	env = append(env, cfgSet.Env()...)
	// 托管 bwrap 的目录插到 PATH 最前面：claude 只从 PATH 找它（`sandbox.bwrapPath`
	// 只认 managed settings，实测用户级与 --settings 都不生效）。
	if m.extraPathDirs != nil {
		env = process.PrependPath(env, m.extraPathDirs()...)
	}
	// 任务清单：优先用内置增强 MCP 的 alwaysLoad `todo_write`（CLI 内置的 Tasks API
	// 是延迟加载的，模型只看到裸名字、几乎不会主动用；那一套已被 sessionToolRules
	// 放进 deny，避免两套清单并存）。ccweb MCP 不可用时才回退 CLI 内置任务工具：
	// `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` 只开能力、不改行为，旧版本不认识它会忽略。
	if mcpTodoWrite {
		env = append(env, envTodoWrite+"=1")
	} else if !taskToolsBlocked(denyTools) {
		env = append(env, "CLAUDE_CODE_ENABLE_TODO_TOOLS=1")
	}
	// 这条会话的对话 id，给 `ccweb mcp-ccweb` 子进程认「当前对话」用：
	// 自动化任务要支持「把当前对话当执行位置」，而模型调 schedule_create 时
	// 只有它知道自己在哪条对话里。
	//
	// 不靠 CLI 注入的 `CLAUDE_CODE_SESSION_ID`：那是 CLI 自己的变量（实测有，但
	// 它是给 CLI 内部用的、语义随时可能变），而且 `--resume` 时值来自转录、
	// 与我们的对话 id 只在这一处「恰好相同」。自己注入一份，值就永远是我们认的那个。
	env = append(env, envConversationID+"="+sessionID)
	env = append(env, envSessionCWD+"="+abs)
	if m.envExtra != nil {
		env = append(env, m.envExtra(sessionID)...)
	}
	env = append(env, m.takeSessionEnv(sessionID)...)

	proc, err := process.Spawn(bin, args, abs, env)
	if err != nil {
		return Info{}, err
	}

	id := sessionID
	// 先声明再赋值：emit 闭包要读「当前 id」，而 id 就挂在 sess 自己身上（`/clear`
	// 之后 CurrentID 会变）。闭包在会话开始产出事件后才被调用，那时 sess 一定就绪。
	var sess *session.Session
	sess = session.New(id, abs, proc, func(ev session.Event) {
		if m.emit == nil {
			return
		}
		// **路由 id 必须在事件产生时现读，不能捕获创建时的 id**：`/clear` 之后
		// CLI 换了会话 id，hub 的订阅与对话列表都已经跟到新 id 上（见 Rename），
		// 再按旧 id 广播就没人订阅那个 topic——用户发消息后界面上什么都不动，
		// 看起来像会话冻结，直到整页刷新。
		//
		// 例外是事件自己指定了 Topic（`session.replaced`，见 session.Event.Topic）：
		// 那一条必须送到旧 topic，订阅是收到它之后才搬的。
		topic := ev.Topic
		if topic == "" && sess != nil {
			topic = sess.CurrentID()
		}
		if topic == "" {
			topic = id
		}
		m.emit(topic, ev)
	})

	// 没有 `--resume` 的进程在 CLI 那边还没有转录：记成「新对话」，空闲回收不碰它，
	// 直到第一条消息写进 stdin（见 session.IsBlank / Reclaimable）。fork 除外——
	// 它虽然也是新 id，但历史已经复制过去了。
	if resumeID == "" && !fork {
		sess.MarkFresh()
	}
	// 把「启动时用的是哪一档」告诉会话：`resolveReportedMode` 靠它把 CLI 报回来的
	// 原生值折回项目档位。不告诉的话，进程按「仅查看」（--permission-mode dontAsk）
	// 起来、首回合 init 报 dontAsk，网关会把原生值写进 conversations.json，下一次
	// 重开就没有沙箱了——而界面仍显示「仅查看」（见 NoteLaunchMode 的注释）。
	sess.NoteLaunchMode(permissionMode)

	m.mu.Lock()
	m.sessions[id] = sess
	m.procs[id] = proc
	m.metas[id] = meta{Provider: cfgSet.Selected.Provider, Model: model, Effort: effort, Mode: mode, PermissionMode: permissionMode}
	// 已登记进 sessions：从「未登记在途」里摘掉，避免与 sessions 重复计数。
	m.spawning--
	registered = true
	m.mu.Unlock()

	if err := sess.Start(); err != nil {
		m.mu.Lock()
		delete(m.sessions, id)
		delete(m.procs, id)
		delete(m.metas, id)
		m.mu.Unlock()
		tail := proc.StderrTail()
		_ = proc.Close()
		if tail != "" {
			return Info{}, fmt.Errorf("%w；stderr: %s", err, tail)
		}
		return Info{}, err
	}

	// 返回值也要带 meta：fork 的网关路径靠 `info.PermissionMode` 把档位落进新对话的
	// 记录（见 handleForkConversation），这里漏了它，分叉出来的「仅查看」对话下一次
	// 被拉起就回落全局默认——无沙箱、可写，而界面上仍写着只读。
	return m.infoWithMeta(id, sess), nil
}

// SessionsUsing 返回从 bin 启动、仍在运行的会话 id（按字典序，便于比对）。
//
// 已经 closed 但还没被 pruneClosed 摘掉的会话不算：它不再持有进程，删掉它的
// 二进制也不会影响任何东西。
func (m *Manager) SessionsUsing(bin string) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, 2)
	for id, proc := range m.procs {
		if proc.Bin() != bin {
			continue
		}
		if s, ok := m.sessions[id]; ok && s.State() == session.StateClosed {
			continue
		}
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// CloseSessionsUsing 结束从 bin 启动的全部会话，返回真正关掉的 id。
//
// 删除某个版本目录前必须走这一趟：切换版本只影响新会话，旧进程会把一份已经
// 被删掉的二进制继续跑在内存里——事后既说不清它跑的是哪个版本，进程本身也可能
// 因为再也找不到自己的文件而行为异常。Close 内部等进程真正退出（SIGTERM →
// 2 秒 → SIGKILL → Wait），所以返回之后不会再有进程引用这个二进制。
func (m *Manager) CloseSessionsUsing(bin string) []string {
	ids := m.SessionsUsing(bin)
	closed := make([]string, 0, len(ids))
	for _, id := range ids {
		if err := m.Close(id); err != nil {
			continue
		}
		closed = append(closed, id)
	}
	return closed
}

// Get 按 id 取会话。
//
// **口径与 `List` / `infoByID` 不同：这里连已退出的会话也返回**（它只查 map，
// 不看 State）。这是刻意的——`Get` 的调用方多数是「我要对这个会话对象做一件事」
// （回审批、停任务、读挂起表、归档活动清单），进程刚退出但对象还在的那一刻，
// 那些操作要么无害、要么能给出更准确的原因；而 `List` / `infoByID` 回答的是
// 「这条对话现在活着吗」，必须把 closed 当不存在。
//
// 新增调用方前先想清楚要哪一个：要「活着吗」用 `infoByID`，要「这个对象」用 `Get`。
func (m *Manager) Get(id string) (*session.Session, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	return s, ok
}

// List 返回全部会话，按创建时间倒序。
//
// **已退出的会话不列**：进程自己退出（OOM / 被 kill / CLI fatal）后记录要等到
// 下一次 `createWith` 里的 pruneClosed 才被摘掉，中间这段时间它一直躺在这张表里。
// 网关的 `handleListConversations` 会把 List 里每一条都标成 `live:true`，于是侧栏那
// 一行看起来和「活着但空闲」一模一样（连灰点都没有），行菜单还给出「重启 / 结束」。
// 更要命的是 `handleCreateSession` 用 conversationInfo（= List）判断 wasLive，
// 命中就会吞掉「进程被拉起来」那次广播（AGENTS 4.18 ④）。
//
// 口径与 infoByID 保持一致：那里早就把 closed 当不存在。`pruneClosed` 仍然要留着——
// 它负责把记录真正摘掉、腾出常驻会话槽位，这里只是不再对外报告。
func (m *Manager) List() []Info {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Info, 0, len(m.sessions))
	for id, s := range m.sessions {
		if s.State() == session.StateClosed {
			continue
		}
		out = append(out, m.infoWithMeta(id, s))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out
}

// pruneClosed 清理已经退出但还占着槽位的会话。
func (m *Manager) pruneClosed() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, s := range m.sessions {
		if s.State() != session.StateClosed {
			continue
		}
		delete(m.sessions, id)
		delete(m.procs, id)
		delete(m.metas, id)
	}
}

// Close 关闭并移除一个会话。
//
// 顺序是「标记 closing → 收掉进程 → 摘表」：旧实现先摘表再 kill，中间那段窗口里
// 并发的 Resume 会判定「不存在」，于是以同一个 uuid 再 spawn 一个进程，两个进程
// 同时往同一份转录追加。
func (m *Manager) Close(id string) error {
	m.mu.Lock()
	if ch, ok := m.closingSessions[id]; ok {
		// 已经有人在关，等它收完即可（幂等）。
		m.mu.Unlock()
		<-ch
		return nil
	}
	sess, ok := m.sessions[id]
	proc := m.procs[id]
	var done chan struct{}
	if ok {
		done = make(chan struct{})
		m.closingSessions[id] = done
	}
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("manager: 会话 %s 不存在", id)
	}

	err := sess.Close()
	if proc != nil {
		_ = proc.Close()
	}

	m.mu.Lock()
	delete(m.sessions, id)
	delete(m.procs, id)
	delete(m.metas, id)
	delete(m.closingSessions, id)
	m.mu.Unlock()
	close(done)
	return err
}

// waitClosed 等待某个 id 的关闭流程结束（可能连续多轮）。
func (m *Manager) waitClosed(id string) {
	for {
		m.mu.Lock()
		ch, ok := m.closingSessions[id]
		m.mu.Unlock()
		if !ok {
			return
		}
		<-ch
	}
}

// CloseAll 关闭全部会话（进程退出时调用）。可重入：见 closeAllOnce。
func (m *Manager) CloseAll() {
	m.closeAllOnce.Do(func() {
		close(m.closing)
		m.mu.Lock()
		ids := make([]string, 0, len(m.sessions))
		for id := range m.sessions {
			ids = append(ids, id)
		}
		m.mu.Unlock()
		for _, id := range ids {
			_ = m.Close(id)
		}
	})
}

// reapLoop 周期性回收空闲会话，避免 NAS 上常驻进程无限堆积。
func (m *Manager) reapLoop() {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-m.closing:
			return
		case <-t.C:
			m.reapIdle()
		}
	}
}

// slotsExhausted 判断常驻槽位是否已满。
//
// `sessions` 是已登记的会话数，`spawning` 是**尚未登记进 sessions** 的在途创建数
// （登记那一刻就在同一把锁里从 spawning 减掉，见 createWith），两者相加每个会话
// 恰好计一次：登记前只在 spawning，登记后只在 sessions。
func slotsExhausted(sessions, spawning, limit int) bool {
	return sessions+spawning >= limit
}

// resolveCreateSelection 决定新建/恢复进程实际使用的模型设置。
//
// ref.Set 时按对话自己的 provider/model/effort 走；若 provider 已不在设置里（或
// 模型为空），**整份**回落到全局 Selected——不能出现「模型名取旧记录、地址与密钥
// 取全局」的混搭。非 Set（老接口只传 model 字符串）保持原语义：model 非空就优先。
func resolveCreateSelection(cfgSet settings.Settings, ref ModelRef, fallbackModel string) (settings.Settings, string) {
	model := ref.Model
	if ref.Set {
		if _, ok := cfgSet.Provider(ref.Provider); ok && ref.Model != "" {
			cfgSet = cfgSet.WithSelection(ref.Provider, ref.Model, ref.Effort)
		} else {
			model = ""
		}
	}
	if model == "" {
		model = cfgSet.DefaultModel()
	}
	if model == "" {
		model = fallbackModel
	}
	return cfgSet, model
}

// maxSessions 返回当前允许的常驻会话数。
//
// 唯一来源是设置项（设置 → CLI 的「常驻会话数」），每次新建会话现读：改完下一次创建就
// 生效，降下限不会踢掉已经在跑的会话，只是新建会拿到 ErrTooMany。
// `store` 为 nil 只会出现在单测装配里，那时才回落到默认值——**不要**再加环境变量：
// 「端口 = 设置项，不是环境变量」是同一条规矩，两处都配只会让人猜哪个先生效。
func (m *Manager) maxSessions() int {
	if m.store == nil {
		return settings.DefaultMaxSessions
	}
	return m.store.MaxSessions()
}

// idleTimeout 返回当前的回收阈值。
//
// 唯一来源是设置项（设置 → 通用的「空闲回收」，单位分钟），改完下一次扫描就生效。
// store 为 nil 只会出现在单测装配里，那时才回落到默认值——**不要**再加环境变量：
// 「端口 = 设置项，不是环境变量」是同一条规矩，两处都配只会让人猜哪个先生效。
func (m *Manager) idleTimeout() time.Duration {
	if m.store == nil {
		return settings.DefaultIdleMinutes * time.Minute
	}
	return time.Duration(m.store.IdleMinutes()) * time.Minute
}

// reapIdle 回收空闲超时的会话。
//
// 判定整个交给 `session.Reclaimable`：状态、闲置时间，以及「空对话」的两条例外。
// 例外不能漏——新建的对话在 CLI 那边没有转录，收掉之后没有「下次打开重新接上」
// 这回事，用户回来只会看到「连接已关闭」，而那一页正是他马上要打字的地方。
//
// 会话表先在锁内收集、再在锁外判定与关闭：`watched` 要走 hub 的锁，session 的
// 关停会等进程退出，两者都不该压在 `m.mu` 上（见 backend/AGENTS.md 第 2 节）。
func (m *Manager) reapIdle() {
	timeout := m.idleTimeout()
	if timeout <= 0 {
		return
	}
	now := time.Now()
	type candidate struct {
		id string
		s  *session.Session
	}
	m.mu.Lock()
	all := make([]candidate, 0, len(m.sessions))
	for id, s := range m.sessions {
		all = append(all, candidate{id, s})
	}
	m.mu.Unlock()
	var victims []string
	for _, it := range all {
		if it.s.Reclaimable(now, timeout, m.isWatched(it.id)) {
			victims = append(victims, it.id)
		}
	}
	for _, id := range victims {
		_ = m.Close(id)
	}
}

// meta 记录会话创建时的提供商与模型（session 本身不关心这些）。
type meta struct {
	Provider string
	Model    string
	Effort   string
	// Mode 是这条进程的启动模式（standard / minimal）。它只描述**当前这个进程**：
	// 进程被回收后用别的模式重开，这里会跟着换，界面上「这条对话是什么模式」以
	// conversations.json 里记的那份为准（那条是用户的选择，不会被一次重启改掉）。
	Mode string
	// PermissionMode 同样只描述当前进程（见 Info.PermissionMode）。
	PermissionMode string
}

func infoOf(s *session.Session) Info {
	return Info{
		// 用 CurrentID 而不是 s.ID：`/clear` 之后这条会话对外叫新 id（Rename 也把
		// manager 的键换到新 id 上了），继续报启动时那个旧 id 会让列表里那一行
		// 与真正的对话对不上。
		ID:         s.CurrentID(),
		Cwd:        s.Cwd,
		State:      s.State(),
		CreatedAt:  s.CreatedAt,
		LastActive: s.LastActive(),
	}
}

// infoWithMeta 在 infoOf 之上补 meta 里的启动参数。调用方必须持 m.mu。
//
// **四个出口必须共用它**：Info / infoByID / List / createWith 以前各写一遍
// 「Provider/Model/Effort/Mode」，于是 `PermissionMode` 在 createWith、infoByID、
// List 里都漏了。后果不是显示问题：网关 `handleForkConversation` 拿
// `info.PermissionMode` 落盘，那个字段恒为空 → 分叉出来的「仅查看」对话重开时
// 回落全局默认（无沙箱、可写）。新增 meta 字段时只改这一处，四个出口自动一致。
func (m *Manager) infoWithMeta(id string, s *session.Session) Info {
	info := infoOf(s)
	if mt, ok := m.metas[id]; ok {
		info.Provider = mt.Provider
		info.Model = mt.Model
		info.Effort = mt.Effort
		info.Mode = mt.Mode
		info.PermissionMode = mt.PermissionMode
	}
	return info
}

// newUUID 生成 RFC 4122 v4 UUID；claude 的 --session-id 要求这个格式。
// NewUUID 生成一个会话 id（自动化任务在网关侧新建对话时也要用同一种 id）。
func NewUUID() (string, error) { return newUUID() }

func newUUID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%s-%s-%s-%s-%s",
		hex.EncodeToString(b[0:4]),
		hex.EncodeToString(b[4:6]),
		hex.EncodeToString(b[6:8]),
		hex.EncodeToString(b[8:10]),
		hex.EncodeToString(b[10:16]),
	), nil
}

func validUUID(id string) bool {
	if len(id) != 36 {
		return false
	}
	for i, r := range id {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if r != '-' {
				return false
			}
			continue
		}
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') && (r < 'A' || r > 'F') {
			return false
		}
	}
	return true
}
