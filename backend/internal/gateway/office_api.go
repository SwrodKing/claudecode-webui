// 内置 Office：HTTP 接口 + 按需注册的用户级 MCP 服务。
//
// 与内置搜索 / 自动化任务 / 内置浏览器的分工一样：真正的工具在子命令
// `ccweb mcp-office` 里，运行时（libreoffice-kit + 预编译引擎）由
// internal/officebin 托管下载。**唯一不同的是注册时机**：
//
//	浏览器/搜索/ccweb 都是启动时无条件注册；
//	Office 只在「运行时真的装好」之后才写进 claude 的 mcpServers。
//
// 理由：运行时 260MB 且要装才可用。无条件注册的话，没装的用户每次新开会话都会
// 多一个连不上的服务——MCP 握手失败是有超时的（实测约几百毫秒到几秒），
// 而模型每次都拿到一份「这些工具不可用」的列表。装好之前它根本不该出现在配置里，
// 所以这一条是「MCP 卡里点一下 → 下载 → 装完注册」的三段式，而不是别的服务那种
// 「启动即注册、没装就报一句去装」。
package gateway

import (
	"errors"
	"net/http"

	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/officebin"
	"ccweb/backend/internal/runtimebin"
)

// OfficeMCPServer 是写进 claude 的 mcpServers 的键名（也是工具名前缀）。
const OfficeMCPServer = "ccweb-office"

// officeTools 是内置 Office 暴露给模型的工具（`ccweb mcp-office`）。
//
// 与另几条内置服务同一处理：三个工具只读用户给的文件、只往运行时目录里写临时文件，
// 都不改工作区。不预放行的话每一步渲染都要弹一次审批，用户很快就会切到
// 「跳过权限」——那等于把所有工具一起放开，比只放开这三个更糟。
var officeTools = []string{
	"mcp__" + OfficeMCPServer + "__office_render",
	"mcp__" + OfficeMCPServer + "__office_convert",
	"mcp__" + OfficeMCPServer + "__office_recalculate",
	// 自报家门：报告解释器在哪、库装没装。库没装时模型得能自己发现并让用户去补——
	// 没有它，模型会退回到「用 Bash 装一遍」，那件事实测要 7 分钟且每条命令都弹审批。
	"mcp__" + OfficeMCPServer + "__office_env",
	// 生成：唯一会产出文件的工具。它也预放行——生成一份文档要反复调（改 spec 重试），
	// 每次都弹审批就等于让人放弃用工具、回去手写 Python。
	"mcp__" + OfficeMCPServer + "__office_create",
}

// OfficeToolRules 返回内置 Office 注册后该预先放行的工具名。
func OfficeToolRules() []string { return officeTools }

// EnsureOfficeMCP 把 `ccweb mcp-office` 同步进用户级 MCP 配置（幂等）。
//
// 三条规则：
//   - 运行时**没装** → 从配置里删掉（不是「不写」：用户可能装过又删了运行时）；
//   - 装好了 → 写入（配置没变就不动 .claude.json）；
//   - Mcp 管理器缺席 → 什么都不做。
//
// 这是「条件性存在」的服务；EnsureCcwebMCP / EnsureBrowserMCP 是无条件注册。
// **别拿 EnsureSearchMCP 当先例**：它过去也是「没密钥就摘掉」，免费兜底之后已经
// 改成无条件注册（见 search_api.go 的注释）——两者不再是同一形态。
func (s *Server) EnsureOfficeMCP() error {
	if s.d.Mcp == nil {
		return nil
	}
	// **判定看「有没有东西可用」而不是「引擎在不在」**：只装了 Python 库时
	// office_env 仍然有价值（它能告诉模型去装引擎，也能告诉它生成能不能做），
	// 那时注册这条服务是净收益——一次握手换来一段准确的自述。
	// 什么都没装时才摘掉配置：那时的握手只会换来一句「全都没有」。
	installed := s.d.Office != nil && (s.d.Office.Installed() ||
		(s.d.Runtimes != nil && s.d.Runtimes.VenvInstalled()))
	if !installed {
		if _, err := s.d.Mcp.Find("", mcp.ScopeUser, OfficeMCPServer); err == nil {
			return s.d.Mcp.Delete("", mcp.ScopeUser, OfficeMCPServer)
		}
		return nil
	}
	exe := selfPath()
	if exe == "" {
		return errors.New("无法确定 ccweb 可执行文件路径")
	}
	env := map[string]string{"CCWEB_DATA_DIR": s.d.Cfg.DataDir}
	if s.d.Cfg.OfficeDir != "" {
		env["CCWEB_OFFICE_DIR"] = s.d.Cfg.OfficeDir
	}
	want := mcp.Server{
		Name:    OfficeMCPServer,
		Scope:   mcp.ScopeUser,
		Type:    mcp.TypeStdio,
		Command: exe,
		Args:    []string{"mcp-office"},
		Env:     env,
		// 与另三条内置服务同一理由：延迟加载只把裸名字发给模型，
		// 它认不出 `mcp__ccweb-office__office_render` 是「把文档渲染成图片看看」。
		AlwaysLoad: true,
	}
	if cur, err := s.d.Mcp.Find("", mcp.ScopeUser, OfficeMCPServer); err == nil {
		if cur.Command == want.Command && sameStrings(cur.Args, want.Args) && sameEnv(cur.Env, want.Env) {
			return nil
		}
	}
	_, err := s.d.Mcp.Save("", want)
	return err
}

// writeOfficeError 把 officebin 的哨兵错误映射成状态码。
func writeOfficeError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, officebin.ErrBusy):
		writeErr(w, "已有安装任务在进行，请等它结束或先取消", http.StatusConflict)
	case errors.Is(err, officebin.ErrUnsupported):
		writeErr(w, "当前平台没有预编译的 Office 引擎（目前只提供 Linux x64 / arm64 的 glibc 构建）", http.StatusBadRequest)
	case errors.Is(err, officebin.ErrNoNode):
		writeErr(w, "找不到 node 运行时：内置 Office 需要 node（本应用安装时依赖 nodejs_v24，如果被卸载请先装回）", http.StatusBadRequest)
	case errors.Is(err, officebin.ErrNoNpm):
		writeErr(w, "找不到 npm：Office 引擎是一棵依赖树，只能经 npm 安装（本应用安装时依赖的 nodejs_v24 自带 npm）", http.StatusBadRequest)
	default:
		writeErr(w, err.Error(), http.StatusInternalServerError)
	}
}

// handleOfficeStatus 返回运行时的完整快照（安装状态 / 引擎后端 / 版本 / 源）。
func (s *Server) handleOfficeStatus(w http.ResponseWriter, r *http.Request) {
	if s.d.Office == nil {
		writeErr(w, "内置 Office 未启用", http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, s.d.Office.Status())
}

// handleOfficeInstall 触发一次安装（后台任务，进度靠轮询 status）。
//
// 装完在这里同步注册一次 MCP 服务：界面在安装结束的那一轮轮询里就应该看到
// 「已启用」，而不是等下一次重启。
func (s *Server) handleOfficeInstall(w http.ResponseWriter, r *http.Request) {
	if s.d.Office == nil {
		writeErr(w, "内置 Office 未启用", http.StatusServiceUnavailable)
		return
	}
	if err := s.d.Office.StartInstall(); err != nil {
		writeOfficeError(w, err)
		return
	}
	writeJSON(w, s.d.Office.Status())
}

// handleOfficeCancel 取消进行中的安装（幂等）。
func (s *Server) handleOfficeCancel(w http.ResponseWriter, r *http.Request) {
	if s.d.Office == nil {
		writeErr(w, "内置 Office 未启用", http.StatusServiceUnavailable)
		return
	}
	if err := s.d.Office.Cancel(); err != nil {
		writeOfficeError(w, err)
		return
	}
	writeJSON(w, s.d.Office.Status())
}

// handleOfficeRemove 删除运行时，并把 MCP 服务从配置里摘掉。
//
// 摘配置这一步放在这里、而不是等下一次启动：删完运行时之后那个服务就永远连不上了，
// 留着它意味着「每次新开会话都多一次握手超时」，而界面上的「已启用」是假的。
func (s *Server) handleOfficeRemove(w http.ResponseWriter, r *http.Request) {
	if s.d.Office == nil {
		writeErr(w, "内置 Office 未启用", http.StatusServiceUnavailable)
		return
	}
	if err := s.d.Office.Remove(); err != nil {
		writeOfficeError(w, err)
		return
	}
	// **连带清空预览缓存**：那些 PDF 只有这个引擎才生成得出来，引擎没了它们只是占地方。
	// 而缓存目录（CCWEB_OFFICE_PREVIEW_DIR）不在 OfficeDir 下，`Remove` 删不到它——
	// 不在这里清，用户看到的就是「我卸载了，怎么还占着几个 G」。
	// 清理失败不影响「已卸载」这个结论：缓存是可再生的，说一声就够。
	if s.d.OfficePreview != nil {
		if err := s.d.OfficePreview.Clear(); err != nil {
			s.log.Printf("清空 Office 预览缓存失败: %v", err)
		}
	}
	if err := s.EnsureOfficeMCP(); err != nil {
		// 运行时已经删掉了，注册状态同步失败要说出来（否则界面写着已启用、
		// 实际每次会话都在连一个不存在的服务）。
		writeErr(w, "运行时已删除，但同步 MCP 配置失败: "+err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, s.d.Office.Status())
}

// handleOfficePrune 删掉升级后留下的旧版本运行时（当前版本保留）。
func (s *Server) handleOfficePrune(w http.ResponseWriter, r *http.Request) {
	if s.d.Office == nil {
		writeErr(w, "内置 Office 未启用", http.StatusServiceUnavailable)
		return
	}
	if _, err := s.d.Office.PruneStale(); err != nil {
		writeOfficeError(w, err)
		return
	}
	writeJSON(w, s.d.Office.Status())
}

// RuntimeStatus 是网关对托管运行时（Node.js / Python）的那几个回答。
//
// 抽成接口：网关单测不该为了「读一个状态」去装 210MB 的 node。
type RuntimeStatus interface {
	Status() runtimebin.Status
	// StartInstall 装**某一步骤**（node / python / libs），steps 各报各的状态。
	// 不收下载源：源固定为阿里（见 runtimebin 的说明）。
	StartInstall(target string) error
	// Cancel 取消安装：target 为空表示全部取消。
	Cancel(target string) error
	// Remove 删掉某一步骤的东西（不带 target 的全删由网关逐项调用）。
	Remove(target string) error
	PruneStale() ([]string, error)
	VenvInstalled() bool
}
