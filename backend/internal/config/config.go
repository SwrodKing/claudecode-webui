// Package config 负责把运行期配置从环境变量解析出来。
//
// 约定：本应用有两条入口——unix socket（前置网关按 baseurl 前缀反代）与
// 直连 TCP 端口（端口在设置页里配置，默认 3141，挂在根路径）。
// socket 路径、baseurl 与 TCP 绑定地址都来自环境变量（见下方 Config）。
//
// 唯一的第三条监听是**调试模式**（CCWEB_DEBUG_ADDR / --debug）：只绑回环、
// 端口随机、免访问密码，见 Config.DebugAddr 的注释与 AGENTS.md 约定 1 的例外。
package config

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// EnvPrefix 是所有环境变量的统一前缀。
const EnvPrefix = "CCWEB_"

// Config 是进程启动所需的全部配置。
type Config struct {
	// AdminSock 是唯一访问入口的 unix socket 路径（CCWEB_ADMIN_SOCK）。
	AdminSock string
	// BaseURL 是网关暴露给前端的路径前缀，空表示挂在根路径（CCWEB_BASEURL）。
	BaseURL string
	// AuthToken 非空时要求 Bearer token 鉴权（CCWEB_AUTH_TOKEN）。
	AuthToken string
	// TCPHost 是直连 TCP 端口绑定的地址（CCWEB_TCP_HOST），空表示所有网卡。
	// 端口本身来自设置页（默认 3141），因为要在界面上可改、改完立即换监听。
	TCPHost string
	// DebugAddr 是调试通道的监听地址（CCWEB_DEBUG_ADDR / --debug）。
	//
	// 空串 = 调试模式关闭（默认）。非空时**强制只绑回环**（见 NormalizeDebugAddr）：
	// 这条通道免访问密码，暴露到局域网就等于把整个宿主文件系统探测面与
	// claude 的会话能力交出去（/api/fs/list、/api/fs/mkdir 等不受工作区围栏约束，
	// 见根 AGENTS.md 坑库 docs/pitfalls/fnos-acl.md（4.6.1））。所以「0.0.0.0:0」这类写法会被改写成「127.0.0.1:0」，
	// 而不是报错——它表达的意图（调试模式开、端口随机）是正确的，只是地址不可接受。
	//
	// 端口写 0 表示由内核分配一个空闲端口（启动日志里会打印实际端口）。
	// 它是**独立通道**：不读 TCP 访问密码、也不受「端口访问」开关影响。
	DebugAddr string
	// ProjectsRoot 是「新建会话时可选工作目录」的根（CCWEB_PROJECTS_ROOT）。
	ProjectsRoot string
	// DataDir 存放运行期产生的临时数据（CCWEB_DATA_DIR）。
	DataDir string
	// ClaudeVersions 是托管 claude 的版本目录（CCWEB_CLAUDE_VERSIONS）。
	// 每个版本一个子目录；磁盘紧张时可以直接删掉旧版本目录。
	ClaudeVersions string
	// ClaudeHome 是派给 claude 子进程的 HOME（CCWEB_CLAUDE_HOME）。
	// 默认落在数据目录下，使 claude 的会话转录、登录态与其它持久化文件集中可备份。
	ClaudeHome string
	// HistoryDir 是 claude 的会话转录根目录（`<ClaudeHome>/.claude/projects`）。
	//
	// 由 ClaudeHome 推导，不单独开放环境变量：它必须与子进程看到的 HOME 一致，
	// 否则分叉时复制的转录和 CLI 实际读写的就**不是同一份**（分叉出来的对话会
	// 打开成空页，正是这条不一致的典型症状）。派生而不是双份配置，就没有跑偏的机会。
	HistoryDir string
	// SettingsFile 是持久化配置（含第三方端点与密钥）的路径（CCWEB_SETTINGS_FILE）。
	SettingsFile string
	// WorkspacesFile 是授权目录 / 当前工作区的持久化路径（CCWEB_WORKSPACES_FILE）。
	WorkspacesFile string
	// ConversationsFile 是对话元数据（归档/删除/重命名/最近活跃）的持久化路径
	// （CCWEB_CONVERSATIONS_FILE）。
	ConversationsFile string
	// SchedulesFile 是自动化任务的持久化路径（CCWEB_SCHEDULES_FILE）。
	// MCP 子命令 `ccweb mcp-ccweb` 读的是同一份文件。
	SchedulesFile string
	// BotsFile 是 IM 机器人（钉钉 / QQ）的配置、聊天绑定与去重记录的持久化路径
	// （CCWEB_BOTS_FILE）。
	//
	// 与 settings.json 分开：那份是「本机的全局设置」，机器人配置里有平台密钥
	// （AppSecret / clientSecret），单独一份 0600 文件更容易收紧权限、也更容易
	// 在界面上解释「删掉这个文件等于撤销所有绑定」。
	BotsFile string
	// BrowserDir 是内置浏览器运行时（固定版本 playwright 包 + 内核）的根目录
	// （CCWEB_BROWSER_DIR）。MCP 子命令 `ccweb mcp-browser` 读同一份路径。
	BrowserDir string
	// OfficeDir 是内置 Office 运行时（固定版本 libreoffice-kit + 预编译引擎）的根目录
	// （CCWEB_OFFICE_DIR）。MCP 子命令 `ccweb mcp-office` 读同一份路径。
	OfficeDir string
	// OfficePreviewDir 是右侧栏 Office 预览（引擎转出来的 PDF）的缓存目录
	// （CCWEB_OFFICE_PREVIEW_DIR）。
	//
	// 与 OfficeDir 分开：那边是**装什么引擎**（升级/删除由设置页管），这边是
	// **转出来什么**（可再生、满了自动回收）。混在同一个目录里时，「删掉运行时」
	// 会顺手把用户刚看过的文档缓存一起带走，而「清理缓存」又可能碰到引擎文件。
	OfficePreviewDir string
	// RuntimeDir 是托管语言运行时（Node.js 与 Python）的根目录
	// （CCWEB_RUNTIME_DIR）。内置浏览器、Office 引擎、以及模型写 Office 脚本
	// 用的 python 库都在这里——它们不再依赖系统 PATH 里碰巧存在的那一份。
	RuntimeDir string
	// PermissionMode 是新建会话的默认权限模式（CCWEB_PERMISSION_MODE）。
	PermissionMode string
	// Model 是新建会话的默认模型（CCWEB_MODEL），空表示用 CLI 默认。
	Model string
	// TerminalShell 是右侧栏内置终端使用的 shell（CCWEB_TERMINAL_SHELL）。
	// 空表示依次尝试 $SHELL / bash / sh。
	TerminalShell string
	// TrimSocket 是飞牛应用网关（apiscope）的 unix socket（CCWEB_TRIM_SOCKET）。
	// 默认是平台固定路径；改它只用于测试与联调。
	TrimSocket string
	// TrimAppName 是本应用在飞牛里的 appname（TRIM_APPNAME，飞牛启动 cmd/main 时注入）。
	TrimAppName string
	// TrimToken 现读飞牛注入的 API token（TRIM_API_TOKEN）。
	//
	// 用函数而不是字符串：飞牛会在应用重新注册/重装后换掉 token，缓存一份就会 401，
	// 官方文档也明确要求「每次调用现读、不落盘、不下发前端」。
	TrimToken func() string
	// Version 由 -ldflags 注入。
	Version string
}

// EnvOr 返回环境变量值，为空时返回默认值。
func EnvOr(key, def string) string {
	if v := os.Getenv(EnvPrefix + key); v != "" {
		return v
	}
	return def
}

// DefaultDebugAddr 是 `--debug`（不带值）时的监听地址：回环 + 内核分配端口。
const DefaultDebugAddr = "127.0.0.1:0"

// IsLoopbackHost 判断主机名是否回环。
//
// **只此一份**：调试通道（免密！）能不能绑在这个地址上全靠它，两处各写一份名单必然
// 漂移——config 那一份负责把非回环地址改写成回环，gateway 那一份负责在真正 listen
// 之前再拒一次。判别标准不一致时，改写放过了、拒收却没放过（或反过来），
// 表现是一个只有特定大小写才能复现的绕过。
//
// 大小写不敏感：`LOCALHOST` 与 `localhost` 是同一个主机。
func IsLoopbackHost(host string) bool {
	switch strings.ToLower(strings.TrimSpace(host)) {
	case "127.0.0.1", "localhost", "::1":
		return true
	}
	return false
}

// NormalizeDebugAddr 把用户给的调试监听地址收敛成「回环地址:端口」。
//
// 规则（任何一条都不做模糊放行，因为放行等于把免密入口开到局域网）：
//   - 空串 → 返回空串（调试模式关闭）；
//   - 只有端口（`3141`）→ `127.0.0.1:3141`；
//   - 主机不是回环（`0.0.0.0` / `192.168.x.x` / 任意域名）→ 改写成 `127.0.0.1:`
//     并保留端口。**改写而不是报错**：用户想表达的是「开调试、端口随机」，
//     地址那一半在这里没有可接受的非回环取值；
//   - 端口非法（非数字 / 越界）→ 返回错误，让启动失败而不是悄悄换成随机端口
//     （那会让人以为自己的配置生效了）。
func NormalizeDebugAddr(raw string) (string, error) {
	v := strings.TrimSpace(raw)
	if v == "" {
		return "", nil
	}
	host, portStr, splitErr := net.SplitHostPort(v)
	if splitErr != nil {
		// 只给了端口（或一个不带冒号的裸值）：当作端口处理。
		p, convErr := strconv.Atoi(v)
		if convErr != nil {
			return "", fmt.Errorf("config: 调试监听地址 %q 既不是 host:port 也不是端口号", raw)
		}
		if !ValidPort(p) {
			return "", fmt.Errorf("config: 调试监听端口 %d 越界（0–65535，0 = 随机）", p)
		}
		return net.JoinHostPort("127.0.0.1", strconv.Itoa(p)), nil
	}
	p, err := strconv.Atoi(portStr)
	if err != nil {
		return "", fmt.Errorf("config: 调试监听端口 %q 不是数字", portStr)
	}
	if !ValidPort(p) {
		return "", fmt.Errorf("config: 调试监听端口 %d 越界（0–65535，0 = 随机）", p)
	}
	if !IsLoopbackHost(host) {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, strconv.Itoa(p)), nil
}

// ValidPort 判断端口是否可用；0 表示「由内核分配」，也算合法。
func ValidPort(p int) bool {
	return p >= 0 && p <= 65535
}

// trimEnvOr 读飞牛平台注入的环境变量（它们不带 CCWEB_ 前缀）。
func trimEnvOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

// defaultDataDir 返回默认的可写数据目录。
func defaultDataDir() string {
	return filepath.Join(os.TempDir(), "ccweb")
}

// debugAddrFromEnv 读 CCWEB_DEBUG_ADDR。
//
// 解析失败时**向上返回空串而不是吞掉**：这里不做错误处理，因为地址格式错误属于
// 配置错误，应该在启动时明确报出来（由装配层调用 NormalizeDebugAddr 得到错误）。
// 所以这里只做「原样透传」，规范化与校验统一在 NormalizeDebugAddr 里做一次。
func debugAddrFromEnv() string {
	return strings.TrimSpace(os.Getenv(EnvPrefix + "DEBUG_ADDR"))
}

// argsDebug 是 --debug / -debug 的解析结果。
//
// 三种写法：`--debug`（默认回环随机端口）、`--debug=127.0.0.1:8080`、
// `--debug 127.0.0.1:8080`（空格形式：只在下一位不像别的参数时才吞）。
type DebugArg struct {
	// Set 表示命令行上出现了 --debug。
	Set bool
	// Value 是命令行给的地址；空表示「用默认值」。
	Value string
	// Rest 是剥掉 --debug 之后剩下的参数。
	Rest []string
}

// ParseArgsDebug 从参数里剥出调试开关。
//
// 之所以单独认命令行参数而不只留环境变量：调试模式是「临时开一次、拿到端口就用」
// 的东西，改环境变量要动部署脚本或重启应用；而 fpk 启动的进程改不了启动环境。
// `--` 之后的参数一律原样保留（约定俗成：那是给子命令的）。
func ParseArgsDebug(args []string) DebugArg {
	out := DebugArg{Rest: make([]string, 0, len(args))}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			out.Rest = append(out.Rest, args[i:]...)
			break
		}
		switch {
		case a == "--debug" || a == "-debug":
			out.Set = true
			// 空格形式：下一个参数不是另一个开关时才当地址。
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				out.Value = args[i+1]
				i++
			}
		case strings.HasPrefix(a, "--debug=") || strings.HasPrefix(a, "-debug="):
			out.Set = true
			out.Value = a[strings.Index(a, "=")+1:]
		default:
			out.Rest = append(out.Rest, a)
		}
	}
	return out
}

// Load 解析环境变量并返回配置。version 由调用方注入。
func Load(version string) Config {
	home := os.Getenv("HOME")
	if home == "" {
		home = "/root"
	}
	dataDir := EnvOr("DATA_DIR", defaultDataDir())
	// 兼容旧变量 CCWEB_HOME：显式给了就优先，否则统一落到数据目录下的 claude/。
	claudeHome := EnvOr("CLAUDE_HOME", EnvOr("HOME", filepath.Join(dataDir, "claude")))

	baseURL := EnvOr("BASEURL", "")
	if baseURL != "" && !strings.HasPrefix(baseURL, "/") {
		baseURL = "/" + baseURL
	}
	baseURL = strings.TrimRight(baseURL, "/")

	return Config{
		AdminSock:         EnvOr("ADMIN_SOCK", filepath.Join(dataDir, "ccweb.sock")),
		BaseURL:           baseURL,
		AuthToken:         EnvOr("AUTH_TOKEN", ""),
		TCPHost:           EnvOr("TCP_HOST", ""),
		DebugAddr:         debugAddrFromEnv(),
		ProjectsRoot:      EnvOr("PROJECTS_ROOT", home),
		DataDir:           dataDir,
		ClaudeHome:        claudeHome,
		HistoryDir:        filepath.Join(claudeHome, ".claude", "projects"),
		ClaudeVersions:    EnvOr("CLAUDE_VERSIONS", filepath.Join(dataDir, "claude", "versions")),
		SettingsFile:      EnvOr("SETTINGS_FILE", filepath.Join(dataDir, "settings.json")),
		WorkspacesFile:    EnvOr("WORKSPACES_FILE", filepath.Join(dataDir, "workspaces.json")),
		ConversationsFile: EnvOr("CONVERSATIONS_FILE", filepath.Join(dataDir, "conversations.json")),
		SchedulesFile:     EnvOr("SCHEDULES_FILE", filepath.Join(dataDir, "schedules.json")),
		BotsFile:          EnvOr("BOTS_FILE", filepath.Join(dataDir, "bots.json")),
		BrowserDir:        EnvOr("BROWSER_DIR", filepath.Join(dataDir, "browser")),
		OfficeDir:         EnvOr("OFFICE_DIR", filepath.Join(dataDir, "office")),
		OfficePreviewDir:  EnvOr("OFFICE_PREVIEW_DIR", filepath.Join(dataDir, "office-preview")),
		RuntimeDir:        EnvOr("RUNTIME_DIR", filepath.Join(dataDir, "runtime")),
		PermissionMode:    EnvOr("PERMISSION_MODE", ""),
		Model:             EnvOr("MODEL", ""),
		TerminalShell:     EnvOr("TERMINAL_SHELL", ""),
		TrimSocket:        trimEnvOr("CCWEB_TRIM_SOCKET", "/var/run/trim_open_gateway_apiscope.socket"),
		TrimAppName:       trimEnvOr("TRIM_APPNAME", "ClaudeCode"),
		TrimToken:         func() string { return os.Getenv("TRIM_API_TOKEN") },
		Version:           version,
	}
}
